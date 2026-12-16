import {lstatSync,readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {validateTargetAuthorization} from '../src/target-candidate.mjs';
import {verifyIndependentFinalizationBinding,finalizeIndependentValidation} from
 '../src/finalize-independent-validation.mjs';
import {collectFromGitHub} from './collect-independent-validation.mjs';
import {storedToken,api,liveIdentity,liveWorkerSha} from './dispatch-independent-target.mjs';

const reject=()=>{throw Error('Independent acceptance rejected');};
function readBoundedJson(path,limit){
 const stat=lstatSync(path);
 if(!stat.isFile()||stat.isSymbolicLink()||stat.size<1||stat.size>limit)reject();
 const bytes=readFileSync(path);
 try{return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}
 catch{reject();}
}
// Read-only: never dispatches a workflow, applies a model patch, comments on
// PRs or overrides another maintainer's access decisions. The final status
// remains explicitly nonpublishable even when every evidence gate passes.
export async function finalizeFromGitHub(authorizationFile,planFile,runId){
 if(typeof authorizationFile!=='string'||!authorizationFile||
    typeof planFile!=='string'||!planFile||
    !Number.isSafeInteger(runId)||runId<1)reject();
 const authorization=readBoundedJson(authorizationFile,16384);
 const plan=readBoundedJson(planFile,32768);
 validateTargetAuthorization(authorization);
 verifyIndependentFinalizationBinding(authorization,plan);
 const targetToken=storedToken(authorization.scope.account);
 const workerToken=storedToken('parsfilo');
 if(api('user',targetToken)?.login!==authorization.scope.account||
    api('user',workerToken)?.login!=='parsfilo')reject();
 return finalizeIndependentValidation({authorization,plan,runId,
  observeIdentity:()=>liveIdentity(authorization,targetToken),
  observeWorkerSha:()=>liveWorkerSha(workerToken),
  collectEvidence:async(_plan,id)=>
   collectFromGitHub(planFile,id,{ghToken:workerToken})
 });
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 try{
  if(process.argv.length!==5||!/^[1-9]\d{0,14}$/.test(process.argv[4]))reject();
  const verdict=await finalizeFromGitHub(process.argv[2],process.argv[3],Number(process.argv[4]));
  process.stdout.write(JSON.stringify(verdict)+'\n');
 }catch{
  process.stderr.write('Independent acceptance rejected\n');
  process.exitCode=1;
 }
}
