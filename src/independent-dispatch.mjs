import {prepareValidationPlan} from './target-validation.mjs';
import {validateTargetAuthorization,verifyTargetIdentity} from './target-candidate.mjs';

const reject=()=>{throw Error('Independent validation dispatch rejected');};
const sha=x=>typeof x==='string'&&/^[a-f0-9]{40}$/.test(x);
const positive=x=>Number.isSafeInteger(x)&&x>0;

// All values here come from the trusted maintainer/controller. No model,
// issue-comment or target-code value may authorize a dispatch.
export function prepareIndependentDispatch({authorization, candidate, plan, identity,
 currentWorkerSha,actor}){
 validateTargetAuthorization(authorization);
 verifyTargetIdentity(authorization,identity);
 if(actor!=='parsfilo'||!sha(currentWorkerSha)||!plan||typeof plan!=='object')reject();
 const p=prepareValidationPlan({authorization,candidate,
  independentRun:plan.independentRun,contract:plan.contract});
 if(JSON.stringify(p)!==JSON.stringify(plan)||
    plan.independentRun.workflowSha!==currentWorkerSha)reject();
 const inputs={
  validation_key:plan.independentRun.key,
  model_run_id:String(plan.modelRunId),
  target_repository:plan.repository,
  target_sha:plan.headSha,
  plan_json:JSON.stringify(plan),
  authorization_json:JSON.stringify(authorization)
 };
 if(Object.values(inputs).some(v=>typeof v!=='string')||
    Buffer.byteLength(JSON.stringify(inputs))>60000)reject();
 return {workflow:'independent-target-validation.yml',ref:'main',inputs,
  expectedWorkflowSha:currentWorkerSha,expectedTargetSha:plan.headSha,
  expectedKey:plan.independentRun.key,publishable:false};
}

export function selectIndependentDispatchRun(plan,runs){
 if(!plan?.independentRun?.key||!sha(plan.independentRun.workflowSha)||
    !Array.isArray(runs)||runs.length>100)reject();
 const title='Independent validation '+plan.independentRun.key;
 const found=runs.filter(r=>r?.displayTitle===title);
 if(found.length!==1)reject();
 const r=found[0];
 if(!positive(r.databaseId)||r.workflowName!=='Independent target validation'||
    r.event!=='workflow_dispatch'||r.headSha!==plan.independentRun.workflowSha||
    r.attempt!==1||r.url!=='https://github.com/parsfilo/oc-worker/actions/runs/'+r.databaseId||
    !['queued','in_progress','completed','waiting','pending','requested'].includes(r.status))reject();
 return {runId:r.databaseId,runUrl:r.url,key:plan.independentRun.key,
  workflowSha:plan.independentRun.workflowSha,publishable:false};
}

export function rejectExistingDispatch(plan,runs){
 if(!Array.isArray(runs)||runs.length>100||!plan?.independentRun?.key)reject();
 if(runs.some(r=>r?.displayTitle==='Independent validation '+plan.independentRun.key))reject();
 return true;
}

// Only trusted injected GitHub readers and a GH CLI dispatcher may be
// supplied. This function never obtains credentials from target code or
// retries a submitted workflow when its run identity is ambiguous.
export async function coordinateIndependentDispatch({
 authorization,candidate,plan,actor,observeIdentity,observeWorkerSha,
 listRuns,submit,delay,getRunMetadata,mode='dispatch'
}){
 if(!['dry-run','dispatch'].includes(mode)||
    ![observeIdentity,observeWorkerSha,listRuns,submit,delay,getRunMetadata].every(x=>typeof x==='function'))reject();
 const workerSha=await observeWorkerSha();
 const identity=await observeIdentity();
 const prepared=prepareIndependentDispatch({authorization,candidate,plan,identity,
  currentWorkerSha:workerSha,actor});
 rejectExistingDispatch(plan,await listRuns());
 if(mode==='dry-run')return {state:'ready_for_explicit_dispatch',
  planSha256:plan.planSha256,tree:plan.tree,key:prepared.expectedKey,publishable:false};
 // Recheck immediately before creating the GitHub event, without borrowing
 // the repository owner's bypass privileges or changing active gh accounts.
 if(await observeWorkerSha()!==workerSha)reject();
 verifyTargetIdentity(authorization,await observeIdentity());
 await submit(prepared);
 // Submission may have succeeded even if subsequent observations fail.
 // Never automatically submit this key twice.
 if(await observeWorkerSha()!==workerSha)reject();
 verifyTargetIdentity(authorization,await observeIdentity());
 for(let attempt=0;attempt<9;attempt++){
  const runs=await listRuns();
  const matches=runs.filter(r=>r?.displayTitle==='Independent validation '+prepared.expectedKey);
  if(matches.length){
   const selected=selectIndependentDispatchRun(plan,matches);
   verifyDispatchedRunMetadata(plan,selected.runId,await getRunMetadata(selected.runId));
   return {state:'dispatched_verified',...selected};
  }
  if(attempt<8)await delay(1500);
 }
 reject();
}

export function verifyDispatchedRunMetadata(plan,runId,m){
 if(!plan?.independentRun?.key||!Number.isSafeInteger(runId)||runId<1||
    m?.id!==runId||m.event!=='workflow_dispatch'||m.run_attempt!==1||
    m.head_branch!=='main'||m.head_sha!==plan.independentRun.workflowSha||
    m.display_title!=='Independent validation '+plan.independentRun.key||
    m.path!=='.github/workflows/independent-target-validation.yml'||
    m.actor?.login!=='parsfilo'||m.triggering_actor?.login!=='parsfilo'||
    m.repository?.id!==1498154603||m.repository?.full_name!=='parsfilo/oc-worker'||
    m.head_repository?.id!==1498154603)reject();
 return true;
}
