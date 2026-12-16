import {spawnSync} from 'node:child_process';
import {lstatSync,readFileSync} from 'node:fs';
import {collectVerifiedModelEvidence} from '../src/model-run-artifact.mjs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {prepareTargetCandidate,validateTargetAuthorization,verifyTargetIdentity} from '../src/target-candidate.mjs';

import {prepareValidationPlan,readValidationContract} from '../src/target-validation.mjs';

const worker='parsfilo/oc-worker';
const reject=()=>{throw new Error('Target candidate collection rejected');};
function boundedFile(path,max){
 const st=lstatSync(path);
 if(!st.isFile()||st.isSymbolicLink()||st.size<1||st.size>max)reject();
 return readFileSync(path);
}
function ghBytes(args,maxBuffer=2097152,token=process.env.GH_TOKEN){
 const r=spawnSync('gh',args,{stdio:['ignore','pipe','pipe'],windowsHide:true,
  env:{...process.env,GH_TOKEN:token,GH_HOST:'github.com',GH_PROMPT_DISABLED:'1',GIT_TERMINAL_PROMPT:'0'},
  timeout:60000,maxBuffer});
 if(r.error||r.status!==0||!Buffer.isBuffer(r.stdout))reject();
 return r.stdout;
}
function gh(args,token){return new TextDecoder('utf-8',{fatal:true}).decode(ghBytes(args,2097152,token));}
function api(path,token){return JSON.parse(gh(['api','--hostname','github.com',path],token));}
function runDetails(id,token){
 return JSON.parse(gh(['run','view',String(id),'--repo','github.com/'+worker,'--json',
  'databaseId,workflowName,event,headSha,displayTitle,status,conclusion,jobs,url,attempt'],token));
}
function identity(a,token){
 const s=a.scope,endpoint='repos/'+s.repository;
 return {account:api('user',token),repository:api(endpoint,token),pr:api(endpoint+'/pulls/'+s.number,token),
  branch:api(endpoint+'/branches/'+encodeURIComponent(a.headBranch),token)};
}
// Authorization and checkout are selected by the trusted controller,
// never from a model, target source, issue body or artifact.
export async function collectCandidate(authorizationFile,targetRoot,validationSpecFile,{ghToken=process.env.GH_TOKEN}={}){
 if(typeof ghToken!=='string'||ghToken.length<10||ghToken.length>4096)reject();
 const a=validateTargetAuthorization(JSON.parse(boundedFile(authorizationFile,16384).toString('utf8')));
 const before=identity(a,ghToken);verifyTargetIdentity(a,before);
 const {run,receipt,patch}=await collectVerifiedModelEvidence(a,{
  getRun:n=>runDetails(n,ghToken),
  getMetadata:n=>api('repos/'+worker+'/actions/runs/'+n,ghToken),
  getListing:n=>api('repos/'+worker+'/actions/runs/'+n+'/artifacts?per_page=100',ghToken),
  getArchive:n=>ghBytes(['api','--hostname','github.com',
   'repos/'+worker+'/actions/artifacts/'+n+'/zip'],4194304,ghToken)
 });
 // The artifact ZIP is verified in memory, and run identity reobserved.
 const candidate=prepareTargetCandidate({authorization:a,identityBefore:before,
  observeIdentity:()=>identity(a,ghToken),run,receipt,patch,root:targetRoot});
 if(!validationSpecFile)return candidate;
 // Only the trusted maintainer selects the contract and validation run key.
 const spec=JSON.parse(boundedFile(validationSpecFile,32768).toString('utf8'));
 if(!spec||typeof spec!=='object'||Array.isArray(spec)||
     Object.keys(spec).length!==3||!['filePaths','minimumTests','independentRun'].every(k=>Object.hasOwn(spec,k)))reject();
 const contract=readValidationContract({root:targetRoot,headSha:candidate.headSha,tree:candidate.tree,
   filePaths:spec.filePaths,minimumTests:spec.minimumTests,policy:candidate.validationPolicy,changedPaths:candidate.changedPaths});
 const plan=prepareValidationPlan({authorization:a,candidate,independentRun:spec.independentRun,contract});
 verifyTargetIdentity(a,identity(a,ghToken));
 return {candidate,plan,publishable:false};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 try{
  if(![4,5].includes(process.argv.length))reject();
  console.log(JSON.stringify(await collectCandidate(process.argv[2],process.argv[3],process.argv[4])));
 }catch{console.error('Target candidate collection rejected');process.exitCode=1;}
}
