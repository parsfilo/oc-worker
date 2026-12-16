import test from 'node:test';
import assert from 'node:assert/strict';
import {prepareValidationPlan} from '../src/target-validation.mjs';
import {prepareIndependentDispatch,selectIndependentDispatchRun,rejectExistingDispatch,coordinateIndependentDispatch,verifyDispatchedRunMetadata} from '../src/independent-dispatch.mjs';

const head='a'.repeat(40),base='b'.repeat(40),worker='c'.repeat(40),digest='d'.repeat(64);
function fixture(){
 const scope={repository:'oaslananka/example',repositoryId:123,account:'oaslananka',
  number:42,headSha:head,baseBranch:'main',paths:['lib/example.ts'],sonar:null,codacy:true};
 const authorization={version:1,scope,baseSha:base,headBranch:'fix/issue42',
  validationPolicy:'npm-ci-test',
  dispatch:{runId:17,workflowSha:'e'.repeat(40),key:'repair-'+'0'.repeat(32)}};
 const repository={id:123,full_name:scope.repository,owner:{login:scope.account},
  private:false,archived:false,default_branch:'main',permissions:{push:true}};
 const identity={account:{login:scope.account},repository,branch:{name:authorization.headBranch,protected:false,commit:{sha:head}},
  pr:{number:42,state:'open',draft:false,user:{login:scope.account,type:'User'},
   html_url:'https://github.com/'+scope.repository+'/pull/42',
   head:{sha:head,ref:authorization.headBranch,repo:repository},
   base:{sha:base,ref:'main',repo:repository}}};
 const candidate={version:1,state:'pending_independent_validation',
  repository:scope.repository,repositoryId:123,number:42,headSha:head,baseSha:base,
  headBranch:authorization.headBranch,tree:'f'.repeat(40),patchSha256:digest,
  changedPaths:['lib/example.ts'],validationPolicy:'npm-ci-test',
  runId:17,publishable:false};
 const independentRun={workflowSha:worker,key:'validate-'+'1'.repeat(32)};
 const contract={files:['package.json','package-lock.json','tests/spec.test.mjs']
  .map(path=>({path,sha256:digest})),minimumTests:2};
 const plan=prepareValidationPlan({authorization,candidate,independentRun,contract});
 const args={authorization,candidate,plan,identity,currentWorkerSha:worker,actor:'parsfilo'};
 const run={databaseId:29,workflowName:'Independent target validation',
  displayTitle:'Independent validation '+independentRun.key,headSha:worker,
  attempt:1,event:'workflow_dispatch',status:'queued',
  url:'https://github.com/parsfilo/oc-worker/actions/runs/29'};
 return {args,run};
}
test('builds exact public workflow input from controller verified plan only',()=>{
 const {args}=fixture(),p=prepareIndependentDispatch(args);
 assert.equal(p.ref,'main');
 assert.equal(p.workflow,'independent-target-validation.yml');
 assert.equal(p.expectedWorkflowSha,worker);
 assert.equal(p.publishable,false);
 assert.equal(p.inputs.model_run_id,'17');
 assert.equal(p.inputs.validation_key,args.plan.independentRun.key);
 assert.equal(JSON.parse(p.inputs.plan_json).planSha256,args.plan.planSha256);
 assert.deepEqual(JSON.parse(p.inputs.authorization_json),args.authorization);
});
test('refuses stale worker revision, actor, target PR, candidate and tampered plan',()=>{
 const {args}=fixture();
 const invalid=[
  {actor:'oaslananka'},
  {currentWorkerSha:head},
  {identity:{...args.identity,pr:{...args.identity.pr,draft:true}}},
  {identity:{...args.identity,pr:{...args.identity.pr,head:{...args.identity.pr.head,sha:base}}}},
  {identity:{...args.identity,repository:{...args.identity.repository,permissions:{push:false}}}},
  {candidate:{...args.candidate,patchSha256:'0'.repeat(64)}},
  {plan:{...args.plan,contract:{...args.plan.contract,minimumTests:1}}},
  {plan:{...args.plan,planSha256:'0'.repeat(64)}},
  {plan:{...args.plan,independentRun:{...args.plan.independentRun,workflowSha:base}}}
 ];
 for(const v of invalid)assert.throws(()=>prepareIndependentDispatch({...args,...v}));
});
test('one correlation key maps to exactly one legitimate hosted run; refuses ambiguous or stale runs',()=>{
 const {args,run}=fixture();
 assert.equal(rejectExistingDispatch(args.plan,[]),true);
 assert.equal(selectIndependentDispatchRun(args.plan,[run]).runId,29);
 for(const bad of [
  {...run,headSha:head},{...run,event:'push'},{...run,attempt:2},
  {...run,workflowName:'Remote worker'},{...run,url:'https://invalid.example'},
  {...run,databaseId:0},{...run,status:'future_state'},
  {...run,url:'https://github.com/parsfilo/oc-worker/actions/runs/30'}
 ])assert.throws(()=>selectIndependentDispatchRun(args.plan,[bad]));
 assert.throws(()=>selectIndependentDispatchRun(args.plan,[]));
 assert.throws(()=>selectIndependentDispatchRun(args.plan,[run,run]));
 assert.throws(()=>rejectExistingDispatch(args.plan,[run]));
});

test('coordinates a single safe dispatch with before and after target/worker checks',async()=>{
 const {args,run}=fixture();let submits=0,checks=0,reads=0;
 const result=await coordinateIndependentDispatch({...args,
  observeIdentity:async()=>{checks++;return args.identity;},
  observeWorkerSha:async()=>worker,
  listRuns:async()=>++reads<3?[]:[run],
  submit:async p=>{submits++;assert.equal(p.inputs.target_sha,head);},
  getRunMetadata:async()=>metadataFixture(args,29),
  delay:async()=>{}
 });
 assert.equal(result.state,'dispatched_verified');
 assert.equal(result.runId,29);
 assert.equal(submits,1);
 assert.ok(checks>=3);
});
test('dry run never dispatches; rejects duplicate key and changed PR before mutation',async()=>{
 const {args,run}=fixture();let submitted=0;
 const common={...args,observeIdentity:async()=>args.identity,
  observeWorkerSha:async()=>worker,listRuns:async()=>[],
  submit:async()=>{submitted++;},getRunMetadata:async()=>metadataFixture(args,29),delay:async()=>{}};
 const r=await coordinateIndependentDispatch({...common,mode:'dry-run'});
 assert.equal(r.state,'ready_for_explicit_dispatch');assert.equal(submitted,0);
 await assert.rejects(()=>coordinateIndependentDispatch({...common,listRuns:async()=>[run]}));
 let checks=0;
 await assert.rejects(()=>coordinateIndependentDispatch({...common,observeIdentity:async()=>
  ++checks>1?{...args.identity,pr:{...args.identity.pr,draft:true}}:args.identity}));
 assert.equal(submitted,0);
});
test('never repeats a submitted dispatch if its run cannot be identified',async()=>{
 const {args,run}=fixture();let submitted=0;
 const baseOptions={...args,observeIdentity:async()=>args.identity,observeWorkerSha:async()=>worker,
  listRuns:async()=>[],submit:async()=>{submitted++;},getRunMetadata:async()=>metadataFixture(args,29),delay:async()=>{}};
 await assert.rejects(()=>coordinateIndependentDispatch(baseOptions));
 assert.equal(submitted,1);
 // An ambiguous duplicate run identity remains unverified after submission.
 let calls=0;
 await assert.rejects(()=>coordinateIndependentDispatch({...baseOptions,
  listRuns:async()=>++calls<2?[]:[run,run]}));
 assert.equal(submitted,2);
});

function metadataFixture(args,id){
 return {id,event:'workflow_dispatch',run_attempt:1,
  head_branch:'main',head_sha:args.plan.independentRun.workflowSha,
  display_title:'Independent validation '+args.plan.independentRun.key,
  path:'.github/workflows/independent-target-validation.yml',
  actor:{login:'parsfilo'},triggering_actor:{login:'parsfilo'},
  repository:{id:1498154603,full_name:'parsfilo/oc-worker'},
  head_repository:{id:1498154603,full_name:'parsfilo/oc-worker'}};
}
test('hosted dispatch must be attributed to exact ParsFilo workflow and original run attempt',()=>{
 const {args}=fixture(),meta=metadataFixture(args,29);
 assert.equal(verifyDispatchedRunMetadata(args.plan,29,meta),true);
 for(const bad of [
  {actor:{login:'oaslananka'}},
  {triggering_actor:{login:'someone'}},
  {event:'push'},{run_attempt:2},{head_branch:'dev'},
  {head_sha:head},{id:30},
  {path:'.github/workflows/remote-worker.yml'},
  {repository:{id:999,full_name:'parsfilo/oc-worker'}},
  {head_repository:{id:999}}
 ])assert.throws(()=>verifyDispatchedRunMetadata(args.plan,29,{...meta,...bad}));
});
