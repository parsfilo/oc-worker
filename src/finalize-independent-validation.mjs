import {prepareValidationPlan} from './target-validation.mjs';
import {validateTargetAuthorization,verifyTargetIdentity} from './target-candidate.mjs';

const reject=()=>{throw Error('Independent acceptance rejected');};
const positive=x=>Number.isSafeInteger(x)&&x>0;
const digest=x=>typeof x==='string'&&/^sha256:[a-f0-9]{64}$/.test(x);

// Rebind a disk-stored plan to the *original*, trusted authorization.
// A plan hash is a checksum, not a signature or delegated PR permission.
export function verifyIndependentFinalizationBinding(authorization,plan){
 validateTargetAuthorization(authorization);
 if(!plan||typeof plan!=='object'||Array.isArray(plan))reject();
 const c={version:1,state:'pending_independent_validation',
  repository:plan.repository,repositoryId:plan.repositoryId,
  number:plan.number,headSha:plan.headSha,baseSha:plan.baseSha,
  headBranch:plan.headBranch,tree:plan.tree,patchSha256:plan.patchSha256,
  changedPaths:plan.changedPaths,validationPolicy:plan.policy,
  runId:plan.modelRunId,publishable:false};
 let expected;
 try{expected=prepareValidationPlan({authorization,candidate:c,
  independentRun:plan.independentRun,contract:plan.contract});}
 catch{reject();}
 if(JSON.stringify(expected)!==JSON.stringify(plan))reject();
 return true;
}

// Pure, fail-closed final acceptance: independently verified GitHub result
// MUST be accompanied by a *fresh* identical target PR and worker main.
// Never publishes, comments, updates target code or claims provider repair.
export async function finalizeIndependentValidation({
 authorization,plan,runId,observeIdentity,observeWorkerSha,collectEvidence
}){
 verifyIndependentFinalizationBinding(authorization,plan);
 if(!positive(runId)||runId===plan.modelRunId||
    ![observeIdentity,observeWorkerSha,collectEvidence].every(f=>typeof f==='function'))reject();
 const verifyFresh=async()=>{
  const [currentSha,identity]=await Promise.all([observeWorkerSha(),observeIdentity()]);
  if(currentSha!==plan.independentRun.workflowSha)reject();
  verifyTargetIdentity(authorization,identity);
 };
 await verifyFresh();
 const evidence=await collectEvidence(plan,runId);
 if(!evidence||evidence.state!=='independent_validation_verified'||
    evidence.publishable!==false||evidence.planSha256!==plan.planSha256||
    evidence.tree!==plan.tree||evidence.headSha!==plan.headSha||
    evidence.baseSha!==plan.baseSha||!positive(evidence.testCount)||
    evidence.testCount<plan.contract.minimumTests||!positive(evidence.artifactId)||
    !digest(evidence.archiveSha256))reject();
 await verifyFresh();
 return {version:1,state:'independent_validation_verified',
  repository:plan.repository,number:plan.number,headSha:plan.headSha,
  tree:plan.tree,planSha256:plan.planSha256,runId,
  artifactId:evidence.artifactId,archiveSha256:evidence.archiveSha256,
  testCount:evidence.testCount,publishable:false,reviewRequired:true};
}
