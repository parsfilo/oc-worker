import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
const repo='parsfilo/oc-worker';
const sha=x=>typeof x==='string'&&/^[a-f0-9]{40}$/.test(x);
const uuid=x=>typeof x==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(x);
const issue=x=>typeof x==='string'&&/^[A-Z][A-Z0-9]+-[1-9][0-9]*$/.test(x);
const timestamp=x=>typeof x==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,7})?Z$/.test(x)&&Number.isFinite(Date.parse(x));
const states=new Set(['queued','ready','blocked','expired','closed']);
const phases=new Set(['intent','running','publishing','published','stopped']);
const pending=new Set(['intent','running','publishing']);
const allowedPath=x=>typeof x==='string'&&x.length<=120&&(x==='src/worker.mjs'||/^test\/[A-Za-z0-9_-]+\.test\.mjs$/.test(x));
export function validateQueue(queue,workspace,project){
 if(!uuid(workspace)||!uuid(project)||queue?.version!==1||queue.repository!==repo||
    queue.workspace!==workspace||queue.project!==project||!Array.isArray(queue.entries)||queue.entries.length>20)
   throw new Error('Invalid repair queue envelope');
 const numbers=new Set(),issues=new Set();
 for(const e of queue.entries){
   if(!e||!Number.isSafeInteger(e.number)||e.number<1||!sha(e.expectedHead)||
      !/^(?:worker|repair)\/[A-Za-z0-9][A-Za-z0-9_-]{0,80}$/.test(e.branch??'')||
      !allowedPath(e.allowedPath)||!issue(e.issue)||!uuid(e.issueUuid)||!states.has(e.state)||
      e.model!=='opencode/deepseek-v4.1-flash-free'||!timestamp(e.createdAt)||!timestamp(e.expiresAt)||
      (e.lastPolledAt!==undefined&&(!timestamp(e.lastPolledAt)||Date.parse(e.lastPolledAt)<Date.parse(e.createdAt)||Date.parse(e.lastPolledAt)>=Date.parse(e.expiresAt)))||
      Date.parse(e.expiresAt)<=Date.parse(e.createdAt)||Date.parse(e.expiresAt)-Date.parse(e.createdAt)>24*60*60*1000||
      numbers.has(e.number)||issues.has(e.issueUuid))throw new Error('Invalid or duplicate queue entry');
   numbers.add(e.number);issues.add(e.issueUuid);
 }
 const queued=queue.entries.filter(e=>e.state==='queued');
 if(queued.length>4||new Set(queued.map(e=>e.branch)).size!==queued.length)throw new Error('Repair queue capacity exceeded or duplicate active branch');
 return queue;
}
export function selectRepair({queue,workspace,project,journals=[],now}){
 validateQueue(queue,workspace,project);
 if(!timestamp(now)||!Array.isArray(journals)||journals.length>100)throw new Error('Invalid repair scheduling evidence');
 const seen=new Set(),active=[];
 for(const j of journals){
   if(j?.version!==1||j.repository!==repo||!Number.isSafeInteger(j.number)||j.number<1||
      !sha(j.initialHead)||!sha(j.currentHead)||!Array.isArray(j.attempts)||j.attempts.length>2||seen.has(j.number)||
      j.attempts.some(a=>!sha(a?.headSha)||!phases.has(a.phase))||
      new Set(j.attempts.map(a=>a.headSha)).size!==j.attempts.length)throw new Error('Invalid repair journal');
   seen.add(j.number);
   const live=j.attempts.filter(a=>pending.has(a.phase));
   if(live.length>1)throw new Error('Multiple pending attempts');
   if(live.length)active.push(j);
 }
 const available=queue.entries.filter(e=>e.state==='queued');
 if(available.some(e=>Date.parse(e.createdAt)>Date.parse(now)||(e.lastPolledAt&&Date.parse(e.lastPolledAt)>Date.parse(now))))throw new Error('Queue clock moved backwards');
 if(active.length>1)return {state:'waiting',reason:'repair_capacity_occupied'};
 if(active.length){
   const j=active[0],e=available.find(x=>x.number===j.number);
   if(!e)return {state:'waiting',reason:'unregistered_pending_repair'};
   if(e.expectedHead!==j.initialHead||e.branch!==j.branch||e.allowedPath!==j.allowedPath||
      e.issue!==j.issue||e.model!==j.model||workspace!==j.workspace||project!==j.project)throw new Error('Pending repair scope mismatch');
   if(Date.parse(e.expiresAt)<=Date.parse(now))return {state:'expired',number:e.number,reason:'pending_repair_expired'};
   return {state:'selected',number:e.number,reason:'resume_pending_repair'};
 }
 const expired=available.find(e=>Date.parse(e.expiresAt)<=Date.parse(now));
 if(expired)return {state:'expired',number:expired.number,reason:'authorization_expired'};
 // Unpolled entries first, then least recently served. Pending journals
 // always retain priority, so rotation never starts a second repair.
 const next=available.sort((a,b)=>(a.lastPolledAt?Date.parse(a.lastPolledAt):0)-(b.lastPolledAt?Date.parse(b.lastPolledAt):0)||Date.parse(a.createdAt)-Date.parse(b.createdAt)||a.number-b.number)[0];
 return next?{state:'selected',number:next.number,reason:'next_authorized_repair'}:{state:'idle',reason:'no_authorized_repair'};
}
export function resumeRepair({queue,workspace,project,journals,now,requested}){
 validateQueue(queue,workspace,project);
 const e=queue.entries.find(x=>x.number===requested?.number);
 if(!e||e.state!=='blocked'||e.expectedHead!==requested.expectedHead||e.branch!==requested.branch||
    e.allowedPath!==requested.allowedPath||e.issue!==requested.issue||e.issueUuid!==requested.issueUuid)
   throw new Error('Resume scope mismatch');
 const j=journals.find(x=>x.number===e.number);
 if(!j||!Array.isArray(j.attempts)||!j.attempts.some(a=>pending.has(a.phase)))
   throw new Error('Resume requires an existing pending attempt');
 const copy={...queue,entries:queue.entries.map(x=>x.number===e.number?{...x,state:'queued'}:x)};
 const result=selectRepair({queue:copy,workspace,project,journals,now});
 if(result.state!=='selected'||result.number!==e.number||result.reason!=='resume_pending_repair')
   throw new Error('Pending attempt cannot be resumed');
 return {state:'resumed',number:e.number};
}
export function recoverDispatch({attempt,response,now}){
 if(attempt?.phase!=='intent'||!sha(attempt.workflowSha)||!sha(attempt.headSha)||
    typeof attempt.dispatchKey!=='string'||!/^repair-[a-f0-9]{32}$/.test(attempt.dispatchKey)||
    !timestamp(attempt.dispatchedAt)||!timestamp(now)||Date.parse(now)<Date.parse(attempt.dispatchedAt))
   throw new Error('Invalid dispatch intent');
 if(!Number.isSafeInteger(response?.total_count)||response.total_count<0||response.total_count>100||
    !Array.isArray(response.workflow_runs)||response.workflow_runs.length!==response.total_count)
   throw new Error('Incomplete workflow evidence');
 const title='Remote worker '+attempt.dispatchKey;
 const matches=response.workflow_runs.filter(r=>r?.display_title===title);
 if(matches.length>1)throw new Error('Ambiguous dispatch identity');
 if(!matches.length)return Date.parse(now)-Date.parse(attempt.dispatchedAt)>10*60*1000?
   {state:'blocked',reason:'dispatch_not_confirmed'}:{state:'waiting',reason:'dispatch_not_visible'};
 const r=matches[0],id=String(r.id);
 if(!/^[1-9][0-9]{0,15}$/.test(id)||r.actor!=='parsfilo'||r.triggering_actor!=='parsfilo'||
    r.repository!==repo||r.path!=='.github/workflows/remote-worker.yml'||r.head_sha!==attempt.workflowSha||
    r.head_branch!=='main'||r.event!=='workflow_dispatch'||r.run_attempt!==1||
    r.html_url!=='https://github.com/'+repo+'/actions/runs/'+id||!timestamp(r.created_at)||
    Date.parse(r.created_at)<Date.parse(attempt.dispatchedAt)-120000||Date.parse(r.created_at)>Date.parse(now)+120000)
   throw new Error('Dispatch identity mismatch');
 return {state:'recovered',runId:id};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 try{
  const input=JSON.parse(readFileSync(0,'utf8'));
  const result=process.argv[2]==='recover'?recoverDispatch(input):process.argv[2]==='resume'?resumeRepair(input):process.argv[2]==='validate'?validateQueue(input.queue,input.workspace,input.project):selectRepair(input);
  console.log(JSON.stringify(result));
 }catch(error){console.error(error.message);process.exitCode=1;}
}
