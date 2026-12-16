import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
const repo='parsfilo/oc-worker';
const sha=x=>typeof x==='string'&&/^[a-f0-9]{40}$/.test(x);
const uuid=x=>typeof x==='string'&&/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(x);
const terminal=new Set(['success','failure','cancelled','timed_out','action_required','neutral','skipped','stale','startup_failure']);
const hash=x=>createHash('sha256').update(x).digest('hex');
const fail=()=>{throw new Error('Retirement evidence incomplete or scope mismatch');};
export function planRetirement({number,workspace,project,entry,journal,pr,issue,runs,now}){
 if(!Number.isSafeInteger(number)||number<1||!uuid(workspace)||!uuid(project)||
    !Number.isFinite(Date.parse(now))||(!entry&&!journal))fail();
 const scope=entry??journal;
 if(pr?.number!==number||!['MERGED','CLOSED'].includes(pr.state)||pr.author?.login!=='parsfilo'||
    pr.headRepository?.nameWithOwner!==repo||pr.isCrossRepository!==false||pr.baseRefName!=='main'||
    pr.headRefName!==scope.branch||!sha(pr.headRefOid)||
    issue?.identifier!==scope.issue||!uuid(issue.id)||issue.workspace_id!==workspace||
    issue.project_id!==project||!['done','cancelled'].includes(issue.status)||issue.assignee_id)fail();
 if(entry&&(entry.number!==number||!['ready','blocked','expired','closed'].includes(entry.state)||
    entry.issueUuid!==issue.id||!sha(entry.expectedHead)))fail();
 if(!journal){
   if(pr.headRefOid!==entry.expectedHead||!Array.isArray(runs)||runs.length!==0)fail();
   return {state:'retire',reason:'closed_without_attempt',head:pr.headRefOid};
 }
 if(journal.version!==1||journal.repository!==repo||journal.number!==number||journal.workspace!==workspace||
    journal.project!==project||journal.issue!==scope.issue||journal.branch!==scope.branch||
    !sha(journal.initialHead)||!sha(journal.currentHead)||pr.headRefOid!==journal.currentHead||
    (entry&&(entry.expectedHead!==journal.initialHead||entry.allowedPath!==journal.allowedPath||entry.model!==journal.model))||
    !Array.isArray(journal.attempts)||journal.attempts.length>2||!Array.isArray(runs)||runs.length!==journal.attempts.length)fail();
 const ids=new Set();
 let head=journal.initialHead;
 for(let i=0;i<journal.attempts.length;i++){
   const a=journal.attempts[i],r=runs[i],id=String(r?.id);
   if(a?.headSha!==head||!sha(a.workflowSha)||!/^[1-9][0-9]{0,15}$/.test(id)||id!==a.runId||ids.has(id)||
      r.head_sha!==a.workflowSha||r.repository?.full_name!==repo||r.actor?.login!=='parsfilo'||
      r.triggering_actor?.login!=='parsfilo'||r.head_branch!=='main'||r.path!=='.github/workflows/remote-worker.yml'||
      r.event!=='workflow_dispatch'||r.run_attempt!==1||r.status!=='completed'||!terminal.has(r.conclusion)||
      r.html_url!=='https://github.com/'+repo+'/actions/runs/'+id||
      r.display_title!==('Remote worker'+(a.dispatchKey?' '+a.dispatchKey:''))||
      (a.dispatchKey&&!/^repair-[a-f0-9]{32}$/.test(a.dispatchKey)))fail();
   ids.add(id);
   if(a.phase==='published'){
     if(r.conclusion!=='success'||!sha(a.newHead)||a.newHead===head)fail();
     head=a.newHead;
   }else if(a.phase==='stopped'){
     if(a.newHead||r.conclusion==='success'||i!==journal.attempts.length-1)fail();
   }else if(a.phase==='running'){
     // Only expired, closed work with a known terminal run and no prepared
     // commit can be retired. An unknown dispatch or ambiguous push cannot.
     if(!entry||entry.state!=='expired'||Date.parse(entry.expiresAt)>Date.parse(now)||
       !Number.isFinite(Date.parse(entry.expiresAt))||a.newHead||a.pushCount!==undefined||
       i!==journal.attempts.length-1)fail();
   }else fail();
 }
 if(head!==journal.currentHead)fail();
 return {state:'retire',reason:journal.attempts.some(a=>a.phase==='running')?'expired_terminal_unpublished':'closed_terminal',head};
}
export function archiveIdentity({archive,number,workspace,project,entry,journalText,issueUuid}){
 if(!archive||archive.version!==1||archive.repository!==repo||archive.number!==number||
    archive.workspace!==workspace||archive.project!==project||archive.issueUuid!==issueUuid||
    !uuid(issueUuid)||!archive.proof||archive.proof.state!=='retire'||!sha(archive.proof.head)||
    typeof archive.journalText!=='string'||archive.journalText.length>131072||
    archive.journalHash!==hash(archive.journalText)||typeof archive.entryText!=='string'||
    archive.entryText.length>8192||archive.entryHash!==hash(archive.entryText))fail();
 // The archive is written first. A later retry may observe one or both
 // live records already absent, but must never remove changed records.
 if(entry&&hash(JSON.stringify(entry))!==archive.entryHash)fail();
 if(journalText!==null&&hash(journalText)!==archive.journalHash)fail();
 return {state:'verified'};
}
export function createArchive(input){
 const proof=planRetirement(input);
 const journalText=input.journalText??'';
 if(typeof journalText!=='string'||journalText.length>131072||
    (input.journal&&JSON.stringify(JSON.parse(journalText))!==JSON.stringify(input.journal))||
    (!input.journal&&journalText))fail();
 const entryText=input.entry?JSON.stringify(input.entry):'';
 const archive={version:1,repository:repo,number:input.number,workspace:input.workspace,project:input.project,
    issue:input.issue.identifier,issueUuid:input.issue.id,retiredAt:input.now,proof,entryText,entryHash:hash(entryText),
    journalText,journalHash:hash(journalText),remote:{prState:input.pr.state,runIds:input.runs.map(r=>String(r.id)),issueStatus:input.issue.status}};
 archiveIdentity({...input,archive,issueUuid:input.issue.id});
 return archive;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 try{
  const input=JSON.parse(readFileSync(0,'utf8'));
  console.log(JSON.stringify(process.argv[2]==='verify'?archiveIdentity(input):createArchive(input)));
 }catch{console.error('Retirement rejected; records retained');process.exitCode=1;}
}
