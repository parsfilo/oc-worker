import {spawnSync} from 'node:child_process';
import {lstatSync,mkdirSync,writeFileSync,readFileSync} from 'node:fs';
import {resolve,join,isAbsolute} from 'node:path';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {collectCandidate} from './prepare-target-candidate.mjs';
import {validateTargetAuthorization} from '../src/target-candidate.mjs';
import {coordinateIndependentDispatch} from '../src/independent-dispatch.mjs';
import {claimIndependentDispatch} from '../src/dispatch-claim.mjs';

const reject=()=>{throw Error('Independent dispatch controller rejected');};
const worker='parsfilo/oc-worker',workflow='independent-target-validation.yml';
function gh(args,input,token){
 if(typeof token!=='string'||token.length<10||token.length>4096)reject();
 const r=spawnSync('gh',args,{input,encoding:'utf8',windowsHide:true,
  env:{...process.env,GH_TOKEN:token,GH_HOST:'github.com',GH_PROMPT_DISABLED:'1',
   GIT_TERMINAL_PROMPT:'0'},timeout:60000,maxBuffer:4194304,
  stdio:['pipe','pipe','pipe']});
 if(r.error||r.status!==0||typeof r.stdout!=='string')reject();
 return r.stdout;
}
function readJson(args,token){
 try{return JSON.parse(gh(args,undefined,token));}catch{reject();}
}
export const api=(path,token)=>readJson(['api','--hostname','github.com',path],token);
export function storedToken(account){
 if(!['oaslananka','parsfilo'].includes(account))reject();
 const env={...process.env};
 delete env.GH_TOKEN;
 delete env.GITHUB_TOKEN;
 const r=spawnSync('gh',['auth','token','--hostname','github.com','--user',account],
  {encoding:'utf8',env:{...env,GH_PROMPT_DISABLED:'1'},timeout:12000,
   windowsHide:true,stdio:['ignore','pipe','pipe'],maxBuffer:8192});
 if(r.error||r.status!==0||typeof r.stdout!=='string')reject();
 const token=r.stdout.trim();
 if(token.length<10||token.length>4096||/\s/.test(token))reject();
 return token;
}
export function liveIdentity(a,token){
 const s=a.scope,r='repos/'+s.repository;
 return {account:api('user',token),repository:api(r,token),
  pr:api(r+'/pulls/'+s.number,token),
  branch:api(r+'/branches/'+encodeURIComponent(a.headBranch),token)};
}
export const liveWorkerSha=token=>{
 const x=api('repos/'+worker+'/commits/main',token);
 if(!x?.sha||typeof x.sha!=='string')reject();
 return x.sha;
};
function recentRuns(token){
 const runs=readJson(['run','list','--repo','github.com/'+worker,
  '--workflow',workflow,'--limit','100','--json',
  'attempt,databaseId,displayTitle,event,headSha,status,url,workflowName'],token);
 if(!Array.isArray(runs)||runs.length>100)reject();
 return runs;
}
function persistPlan(directory,plan){
 if(!isAbsolute(directory))reject();
 mkdirSync(directory,{recursive:false,mode:0o700});
 const meta=lstatSync(directory);
 if(!meta.isDirectory()||meta.isSymbolicLink())reject();
 const path=join(directory,'plan.json');
 writeFileSync(path,JSON.stringify(plan)+'\n',{flag:'wx',mode:0o600});
 return path;
}
// Only the trusted controller accesses authenticated GitHub data. A model,
// target repository, or issue body is never allowed to choose credentials.
// Each account is selected from existing explicit gh logins, not by switching
// the global active account. An ambiguous submission is never retried.
export async function runIndependentDispatchCli(args){
 if(!Array.isArray(args)||args.length!==5||!['dry-run','dispatch'].includes(args[0]))reject();
 const [mode,authorizationFile,targetRoot,specFile,outputDirectory]=args;
 const st=lstatSync(authorizationFile);
 if(!st.isFile()||st.isSymbolicLink()||st.size<1||st.size>16384)reject();
 const authorization=JSON.parse(readFileSync(authorizationFile,'utf8'));
 validateTargetAuthorization(authorization);
 const targetToken=storedToken(authorization.scope.account);
 const workerToken=storedToken('parsfilo');
 if(api('user',targetToken)?.login!==authorization.scope.account||
    api('user',workerToken)?.login!=='parsfilo')reject();
 const prepared=await collectCandidate(authorizationFile,targetRoot,specFile,
  {ghToken:targetToken});
 const {candidate,plan}=prepared;
 if(!candidate||!plan||prepared.publishable!==false)reject();
 const result=await coordinateIndependentDispatch({
  authorization,candidate,plan,actor:'parsfilo',mode,
  observeIdentity:()=>liveIdentity(authorization,targetToken),
  observeWorkerSha:()=>liveWorkerSha(workerToken),
  listRuns:()=>recentRuns(workerToken),
  getRunMetadata:id=>api('repos/'+worker+'/actions/runs/'+id,workerToken),delay,
  submit:async request=>{
   persistPlan(outputDirectory,plan);
   // Claim this correlation key atomically before any remote workflow write.
   // Never automatically clear it after an ambiguous/failed submission.
   claimIndependentDispatch({key:request.expectedKey,
    planSha256:plan.planSha256,workflowSha:request.expectedWorkflowSha});
   // JSON over stdin, never shell interpolation and never credentials
   // inside workflow inputs. The authorization is a public scope record.
   gh(['workflow','run',request.workflow,'--repo','github.com/'+worker,
    '--ref',request.ref,'--json'],JSON.stringify(request.inputs),workerToken);
  }
 });
 if(mode==='dry-run')return result;
 return {...result,planFile:join(outputDirectory,'plan.json')};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 try{
  const r=await runIndependentDispatchCli(process.argv.slice(2));
  process.stdout.write(JSON.stringify(r)+'\n');
 }catch{
  process.stderr.write('Independent dispatch controller rejected; if submitted, inspect existing run key before retry\n');
  process.exitCode=1;
 }
}
