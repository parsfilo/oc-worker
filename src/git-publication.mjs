import {spawnSync} from 'node:child_process';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
const sha=x=>typeof x==='string'&&/^[a-f0-9]{40}$/.test(x);
const branchName=x=>typeof x==='string'&&/^(?:worker|repair)\/[A-Za-z0-9][A-Za-z0-9_-]{0,80}$/.test(x);
const origin='https://github.com/parsfilo/oc-worker.git';
export function classifyPush({status,error,stdout='',stderr=''}){
 if(status===0&&!error)return {state:'accepted',code:0};
 const code=Number.isInteger(status)?status:null;
 // No remote-provided text, URLs, tokens or command arguments leave this boundary.
 if(error?.code==='ETIMEDOUT')return {state:'timeout',code};
 const diagnostic=String(stdout)+'\n'+String(stderr);
 if(/stale info|non-fast-forward|fetch first|failed to update ref|cannot lock ref|\[rejected\]/i.test(diagnostic))return {state:'lease_or_refusal',code};
 if(/authentication failed|could not read (?:username|password)|permission denied|access denied|repository not found|returned error: (?:401|403)|terminal prompts disabled/i.test(diagnostic))return {state:'authentication_or_permission',code};
 if(/could not resolve host|failed to connect|connection (?:reset|timed out|closed)|operation timed out|unexpected disconnect|remote end hung up|http 50[0234]|returned error: 50[0234]/i.test(diagnostic))return {state:'transport',code};
 if(error||/cannot spawn|unable to spawn|cannot run|invalid handle|not a git repository/i.test(diagnostic))return {state:'local_process',code};
 return {state:'unknown_failure',code};
}
export function publicationAction({phase,oldHead,newHead,remoteHead,prHead,pushCount,pushOutcome}){
 if(phase!=='publishing'||!sha(oldHead)||!sha(newHead)||oldHead===newHead||
    ![oldHead,newHead].includes(remoteHead)||![oldHead,newHead].includes(prHead))throw new Error('Invalid publication evidence');
 if(remoteHead===newHead&&prHead===newHead)return 'reconcile';
 if(remoteHead!==oldHead||prHead!==oldHead)return 'waiting';
 if(!Number.isSafeInteger(pushCount)||pushCount<0||pushCount>2)return 'blocked';
 if(pushCount===0&&pushOutcome==='prepared')return 'push';
 if(pushCount===1&&['in_flight','timeout','transport'].includes(pushOutcome))return 'push';
 if(pushOutcome==='accepted')return 'waiting';
 return 'blocked';
}
function runGit(root,args,{timeout=15000}={}){
 return spawnSync('git',['-C',root,...args],{encoding:'utf8',stdio:['ignore','pipe','pipe'],windowsHide:true,timeout,maxBuffer:1024*1024,
   env:{...process.env,GIT_TERMINAL_PROMPT:'0',GCM_INTERACTIVE:'Never',GH_PROMPT_DISABLED:'1'}});
}
export function publishCommit(root,branch,oldHead,newHead){
 if(!branchName(branch)||!sha(oldHead)||!sha(newHead)||oldHead===newHead)throw new Error('Invalid publication scope');
 if(process.env.GIT_DIR||process.env.GIT_WORK_TREE||process.env.GIT_INDEX_FILE)throw new Error('Unexpected Git environment');
 if(!process.env.GH_TOKEN)throw new Error('Scoped GitHub authentication required');
 for(const args of [['remote','get-url','origin'],['remote','get-url','--push','origin']]){
  const r=runGit(root,args);
  if(r.status!==0||r.stdout.trim()!==origin)throw new Error('Untrusted publication remote');
 }
 const parents=runGit(root,['rev-list','--parents','-n','1',newHead]);
 if(parents.status!==0||parents.stdout.trim()!==newHead+' '+oldHead)throw new Error('Publication must be direct descendant');
 const hooks=mkdtempSync(join(tmpdir(),'oc-push-hooks-'));
 try{
  const ref='refs/heads/'+branch;
  return classifyPush(runGit(root,['-c','credential.helper=','-c','credential.helper=!gh auth git-credential','-c','core.hooksPath='+hooks,
   'push','--porcelain','--force-with-lease='+ref+':'+oldHead,'origin',newHead+':'+ref],{timeout:60000}));
 }finally{rmSync(hooks,{recursive:true,force:true});}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 try{
  if(process.argv[2]==='decide'){console.log(JSON.stringify(publicationAction(JSON.parse(readFileSync(0,'utf8')))));process.exit(0);}
  const [root,branch,oldHead,newHead]=process.argv.slice(2);
  console.log(JSON.stringify(publishCommit(root,branch,oldHead,newHead)));
 }catch{console.error('Publication preflight rejected');process.exitCode=1;}
}
