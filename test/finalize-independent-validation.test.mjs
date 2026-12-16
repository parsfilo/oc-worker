import test from 'node:test';
import assert from 'node:assert/strict';
import {prepareValidationPlan} from '../src/target-validation.mjs';
import {verifyIndependentFinalizationBinding,finalizeIndependentValidation} from '../src/finalize-independent-validation.mjs';

const head='a'.repeat(40),base='b'.repeat(40),worker='c'.repeat(40),hash='d'.repeat(64);
function fixture(){
 const scope={repository:'oaslananka/example',repositoryId:123,account:'oaslananka',
  number:42,headSha:head,baseBranch:'main',paths:['src/code.ts'],sonar:null,codacy:true};
 const authorization={version:1,scope,baseSha:base,headBranch:'fix/quality',
  validationPolicy:'npm-ci-test',
  dispatch:{runId:17,workflowSha:'e'.repeat(40),key:'repair-'+'f'.repeat(32)}};
 const repo={id:123,full_name:scope.repository,owner:{login:'oaslananka'},
  private:false,archived:false,default_branch:'main',permissions:{push:true}};
 const identity={account:{login:'oaslananka'},repository:repo,
  pr:{number:42,state:'open',draft:false,user:{login:'oaslananka',type:'User'},
   html_url:'https://github.com/oaslananka/example/pull/42',
   head:{sha:head,ref:'fix/quality',repo},
   base:{sha:base,ref:'main',repo}},
  branch:{name:'fix/quality',protected:false,commit:{sha:head}}};
 const candidate={version:1,state:'pending_independent_validation',
  repository:scope.repository,repositoryId:123,number:42,
  headSha:head,baseSha:base,headBranch:'fix/quality',
  tree:'f'.repeat(40),patchSha256:hash,changedPaths:['src/code.ts'],
  validationPolicy:'npm-ci-test',runId:17,publishable:false};
 const plan=prepareValidationPlan({authorization,candidate,
  independentRun:{workflowSha:worker,key:'validate-'+'1'.repeat(32)},
  contract:{files:['package.json','package-lock.json','tests/core.test.mjs'].map(path=>({path,sha256:hash})),minimumTests:5}});
 const runId=58;
 const evidence={state:'independent_validation_verified',tree:plan.tree,
  headSha:plan.headSha,baseSha:plan.baseSha,planSha256:plan.planSha256,
  testCount:9,artifactId:44,archiveSha256:'sha256:'+hash,publishable:false};
 return {authorization,plan,identity,runId,evidence};
}
const adapters=(f,overrides={})=>({
 authorization:f.authorization,plan:f.plan,runId:f.runId,
 observeWorkerSha:async()=>worker,observeIdentity:async()=>f.identity,
 collectEvidence:async()=>f.evidence,...overrides
});
test('verified hosted receipt plus fresh unchanged PR yields nonpublishable review record',async()=>{
 const f=fixture();let identityReads=0,shaReads=0,collections=0;
 const result=await finalizeIndependentValidation(adapters(f,{
  observeIdentity:async()=>{identityReads++;return f.identity;},
  observeWorkerSha:async()=>{shaReads++;return worker;},
  collectEvidence:async(p,id)=>{collections++;assert.equal(p,f.plan);assert.equal(id,f.runId);return f.evidence;}
 }));
 assert.equal(identityReads,2);assert.equal(shaReads,2);assert.equal(collections,1);
 assert.deepEqual(result,{version:1,state:'independent_validation_verified',
  repository:'oaslananka/example',number:42,headSha:head,tree:f.plan.tree,
  planSha256:f.plan.planSha256,runId:f.runId,artifactId:44,
  archiveSha256:'sha256:'+hash,testCount:9,publishable:false,reviewRequired:true});
});
test('stored plan must match original trusted authorization and immutable plan digest',()=>{
 const f=fixture();assert.equal(verifyIndependentFinalizationBinding(f.authorization,f.plan),true);
 for(const [auth,plan] of [
  [{...f.authorization,baseSha:'4'.repeat(40)},f.plan],
  [{...f.authorization,scope:{...f.authorization.scope,headSha:base}},f.plan],
  [f.authorization,{...f.plan,planSha256:'0'.repeat(64)}],
  [f.authorization,{...f.plan,contract:{...f.plan.contract,minimumTests:1}}],
  [f.authorization,{...f.plan,modelRunId:18}],
  [f.authorization,{...f.plan,unexpected:true}]
 ])assert.throws(()=>verifyIndependentFinalizationBinding(auth,plan));
});
test('stale or draft target PR before collection rejects without reading hosted artifact',async()=>{
 const f=fixture();let collected=0;
 const invalid=[{...f.identity,pr:{...f.identity.pr,draft:true}},
  {...f.identity,pr:{...f.identity.pr,head:{...f.identity.pr.head,sha:base}}}];
 for(const identity of invalid){
  await assert.rejects(finalizeIndependentValidation(adapters(f,{
   observeIdentity:async()=>identity,
   collectEvidence:async()=>{collected++;return f.evidence;}
  })));
 }
 assert.equal(collected,0);
});
test('rejects PR or worker revision changed during download, after evidence collection',async()=>{
 const f=fixture();
 let reads=0;
 await assert.rejects(finalizeIndependentValidation(adapters(f,{
  observeIdentity:async()=>++reads===1?f.identity:
   {...f.identity,pr:{...f.identity.pr,state:'closed'}}
 })));
 let shaReads=0;
 await assert.rejects(finalizeIndependentValidation(adapters(f,{
  observeWorkerSha:async()=>++shaReads===1?worker:head
 })));
});
test('rejects invented, incomplete, failed or publishable hosted evidence',async()=>{
 const f=fixture();
 for(const bad of [
  {state:'independent_tests_passed'},{publishable:true},
  {planSha256:'0'.repeat(64)},{tree:head},{baseSha:head},
  {testCount:0},{testCount:4},{artifactId:-2},
  {archiveSha256:'sha256:bad'}
 ]){
  await assert.rejects(finalizeIndependentValidation(adapters(f,{
   collectEvidence:async()=>({...f.evidence,...bad})
  })));
 }
 await assert.rejects(finalizeIndependentValidation(adapters(f,{runId:17})));
});
