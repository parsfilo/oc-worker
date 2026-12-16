import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const states=new Set(['queued','in_progress','completed','skipped','waiting','requested','pending']);
const conclusions=new Set(['success','failure','cancelled','skipped','timed_out','action_required','neutral','stale','startup_failure']);
const stepKey=/^step-[1-9][0-9]{0,15}-[1-9][0-9]{0,2}-(?:queued|in_progress|completed|skipped|waiting|requested)$/;
const names=new Set([
 'Set up job','Checkout worker','Set up Node.js','Validate public task envelope','Checkout target','Unit tests',
 'Install pinned OpenCode','Resolve ephemeral runner HOME','Prepare isolated profile','Verify runtime skill and MCP registrations',
 'Execute public pilot','Await public pilot','Preserve result','Post Checkout target','Post Set up Node.js','Post Checkout worker','Complete job'
]);
function safeTime(value){return typeof value==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,7})?Z$/.test(value)&&Number.isFinite(Date.parse(value))?value:'unknown';}
function digest(keys){return createHash('sha256').update(keys.join(',')).digest('hex').slice(0,24);}
export function observedKeys(comments,runUrl){
 if(!Array.isArray(comments)||comments.length>2000||!/^https:\/\/github\.com\/parsfilo\/oc-worker\/actions\/runs\/[1-9][0-9]{0,15}$/.test(runUrl))throw new Error('Invalid observation scope');
 const seen=new Set();
 for(const comment of comments){
  const body=comment?.content;
  if(typeof body!=='string'||body.length>65536||!body.trimEnd().endsWith(' | '+runUrl)&&!body.trimEnd().endsWith(' '+runUrl))continue;
  const m=/^\[worker telemetry\] ([a-zA-Z0-9.:_-]+) /.exec(body);
  if(!m)continue;
  if(!m[1].startsWith('workflow-')){seen.add(m[1]);continue;}
  const batch=/^\[worker telemetry\] workflow-([a-f0-9]{24}) steps=([a-z0-9_,-]+) \|/.exec(body);
  if(!batch)continue;
  const keys=batch[2].split(',');
  if(keys.length<=35&&new Set(keys).size===keys.length&&keys.every(k=>stepKey.test(k))&&digest(keys)===batch[1]){
   seen.add(m[1]);
   keys.forEach(k=>seen.add(k));
  }
 }
 return [...seen];
}
export function summarizeWorkflow(run,seen=[]){
 if(!Array.isArray(run?.jobs)||run.jobs.length>4||!Array.isArray(seen)||seen.length>3000)throw new Error('Invalid workflow evidence');
 const known=new Set(seen),items=[],all=new Set();
 for(const job of run.jobs){
  const id=String(job?.databaseId);
  if(!/^[1-9][0-9]{0,15}$/.test(id)||!Array.isArray(job.steps)||job.steps.length>100)throw new Error('Invalid workflow job');
  for(const step of job.steps){
   if(step?.status==='pending'||/^Live progress [0-9]+$/.test(step?.name??''))continue;
   if(!step||!states.has(step.status)||!Number.isInteger(step.number)||step.number<1||step.number>999)throw new Error('Invalid workflow step');
   const key='step-'+id+'-'+step.number+'-'+step.status;
   if(!stepKey.test(key)||all.has(key))throw new Error('Invalid or duplicate workflow step');
   all.add(key);
   if(known.has(key))continue;
   const name=names.has(step.name)?step.name:'Unknown workflow step';
   const conclusion=conclusions.has(step.conclusion)?step.conclusion:'none';
   const time=safeTime(step.status==='completed'?step.completedAt:step.startedAt);
   items.push({key,line:name+' '+step.status+(conclusion==='none'?'':' ('+conclusion+')')+' @ '+time});
  }
 }
 if(all.size>35)throw new Error('Unexpected workflow step count');
 if(!items.length)return null;
 const covered=items.map(x=>x.key);
 return {key:'workflow-'+digest(covered),covered,count:covered.length,
  message:'steps='+covered.join(',')+' | '+items.length+' workflow updates | '+items.map(x=>x.line).join('; ')};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 try{
  const input=JSON.parse(readFileSync(0,'utf8'));
  const result=process.argv[2]==='seen'?observedKeys(input.comments,input.runUrl):summarizeWorkflow(input.run,input.seen);
  console.log(JSON.stringify(result));
 }catch{console.error('Workflow observation rejected');process.exitCode=1;}
}
