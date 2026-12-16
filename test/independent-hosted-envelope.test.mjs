import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {prepareValidationPlan} from '../src/target-validation.mjs';
import {verifyHostedEnvelope} from '../scripts/run-independent-target.mjs';
function fixture(policy='npm-ci-test'){
 const head='a'.repeat(40),base='b'.repeat(40),workflow='c'.repeat(40),digest='d'.repeat(64);
 const authorization={version:1,scope:{repository:'oaslananka/example',repositoryId:123,
  account:'oaslananka',number:42,headSha:head,baseBranch:'main',paths:['src/a.ts'],
  sonar:null,codacy:true},baseSha:base,headBranch:'fix/quality',
  validationPolicy:policy,dispatch:{runId:11,workflowSha:workflow,key:'repair-'+'e'.repeat(32)}};
 const candidate={version:1,state:'pending_independent_validation',repository:'oaslananka/example',
  repositoryId:123,number:42,headSha:head,baseSha:base,headBranch:'fix/quality',
  tree:'f'.repeat(40),patchSha256:digest,changedPaths:['src/a.ts'],
  validationPolicy:policy,runId:11,publishable:false};
 const plan=prepareValidationPlan({authorization,candidate,independentRun:{workflowSha:workflow,
  key:'validate-'+'f'.repeat(32)},contract:{files:['package.json','package-lock.json','tests/a.test.mjs']
  .map(path=>({path,sha256:digest})),minimumTests:2}});
 const env={GITHUB_REPOSITORY:'parsfilo/oc-worker',GITHUB_REPOSITORY_ID:'1498154603',
  GITHUB_EVENT_NAME:'workflow_dispatch',GITHUB_REF:'refs/heads/main',GITHUB_ACTOR:'parsfilo',
  GITHUB_TRIGGERING_ACTOR:'parsfilo',GITHUB_WORKFLOW:'Independent target validation',
  GITHUB_RUN_ATTEMPT:'1',GITHUB_RUN_ID:'12',GITHUB_SHA:workflow,GH_TOKEN:'dummy-local-test',
  OC_AUTH_JSON:JSON.stringify(authorization),OC_PLAN_JSON:JSON.stringify(plan),
  OC_VALIDATION_KEY:plan.independentRun.key,OC_MODEL_RUN_ID:'11',
  OC_TARGET_REPO:plan.repository,OC_TARGET_SHA:head};
 return {authorization,plan,env};
}
test('independent hosted envelope binds immutable plan and account/sha/run IDs',()=>{
 const x=fixture(),result=verifyHostedEnvelope(x.env);
 assert.equal(result.plan.planSha256,x.plan.planSha256);
 assert.equal(result.runId,12);
 assert.equal(result.authorization.dispatch.runId,11);
 assert.equal(result.image.startsWith('docker.io/library/node@sha256:'),true);
});
test('rejects nonowner, branch drift, workflow key drift and duplicate model run',()=>{
 const {env}=fixture();
 for(const patch of [{GITHUB_ACTOR:'unknown'},{GITHUB_TRIGGERING_ACTOR:'unknown'},
  {GITHUB_REF:'refs/heads/dev'},{GITHUB_SHA:'0'.repeat(40)},{GITHUB_RUN_ATTEMPT:'2'},
  {OC_MODEL_RUN_ID:'12'},{OC_VALIDATION_KEY:'validate-'+'0'.repeat(32)},
  {OC_TARGET_REPO:'someone/fork'},{GH_TOKEN:''},{GITHUB_REPOSITORY_ID:'1'}])
  assert.throws(()=>verifyHostedEnvelope({...env,...patch}));
});
test('rejects tampered self-asserted plan even if caller changes run inputs',()=>{
 const {env,plan}=fixture();
 const updated={...plan,headSha:'0'.repeat(40)};
 assert.throws(()=>verifyHostedEnvelope({...env,OC_PLAN_JSON:JSON.stringify(updated),
  OC_TARGET_SHA:updated.headSha}));
 const unexpected={...plan,unknown:true};
 assert.throws(()=>verifyHostedEnvelope({...env,OC_PLAN_JSON:JSON.stringify(unexpected)}));
 assert.throws(()=>verifyHostedEnvelope({...env,GITHUB_RUN_ID:'0'}));
});
test('hosted plan binds the PostgreSQL profile to the same owner-approved scope',()=>{
 const f=fixture('npm-ci-postgres16'),result=verifyHostedEnvelope(f.env);
 assert.equal(result.plan.policy,'npm-ci-postgres16');
 assert.equal(result.plan.planSha256,f.plan.planSha256);
 assert.equal(result.image,
  'docker.io/library/node@sha256:8607a9064d4a571140998ae9e52a3b3fcf9cff361d04642d5971e6cd76d39e27');
 const tampered={...f.plan,policy:'npm-ci-test'};
 assert.throws(()=>verifyHostedEnvelope({...f.env,OC_PLAN_JSON:JSON.stringify(tampered)}));
});
test('hosted runner preserves minimal nonpublishable rejection evidence when preflight fails',()=>{
 const root=mkdtempSync(join(tmpdir(),'oc-hosted-reject-'));
 try{
  const script=resolve('scripts/run-independent-target.mjs');
  const secret='unit-only-fake-auth-value-should-not-appear';
  const env={...process.env,GH_TOKEN:secret,OC_AUTH_JSON:secret,
   GITHUB_REPOSITORY:'unapproved/example',GITHUB_EVENT_NAME:'workflow_dispatch'};
  const first=spawnSync(process.execPath,[script],{
   cwd:root,env,encoding:'utf8',timeout:12000
  });
  assert.equal(first.status,1);
  assert.match(first.stderr,/Independent target runner rejected/);
  const path=join(root,'output','validation.json');
  const receipt=readFileSync(path,'utf8');
  assert.deepEqual(JSON.parse(receipt),{
   version:1,state:'independent_validation_rejected',publishable:false
  });
  assert.ok(!receipt.includes(secret));
  // An existing detailed failed test receipt must never be overwritten.
  const existing='{"version":1,"state":"tests_failed","publishable":false}\n';
  writeFileSync(path,existing);
  const again=spawnSync(process.execPath,[script],{
   cwd:root,env,encoding:'utf8',timeout:12000
  });
  assert.equal(again.status,1);
  assert.equal(readFileSync(path,'utf8'),existing);
 }finally{rmSync(root,{recursive:true,force:true});}
});
test('workflow preflight CLI verifies valid dispatch and safely preserves rejected dispatch receipt',()=>{
 const root=mkdtempSync(join(tmpdir(),'oc-preflight-'));
 try{
  const script=resolve('scripts/run-independent-target.mjs');
  const workflow=readFileSync(resolve('.github/workflows/independent-target-validation.yml'),'utf8');
  assert.match(workflow,/node scripts\/run-independent-target\.mjs preflight/);
  assert.match(workflow,/if-no-files-found: error/);
  const valid=spawnSync(process.execPath,[script,'preflight'],{
   cwd:root,env:{...process.env,...fixture().env},encoding:'utf8',timeout:12000
  });
  assert.equal(valid.status,0);
  assert.match(valid.stdout,/Independent validation envelope verified/);
  const secret='do-not-log-this-sensitive-input';
  const badEnv={...process.env,...fixture().env,OC_AUTH_JSON:secret};
  const failed=spawnSync(process.execPath,[script,'preflight'],{
   cwd:root,env:badEnv,encoding:'utf8',timeout:12000
  });
  assert.equal(failed.status,1);
  assert.match(failed.stderr,/Independent target runner rejected/);
  const path=join(root,'output','validation.json');
  const bytes=readFileSync(path,'utf8');
  assert.deepEqual(JSON.parse(bytes),{
   version:1,state:'independent_validation_rejected',publishable:false
  });
  assert.ok(!bytes.includes(secret));
  const second=spawnSync(process.execPath,[script,'preflight'],{
   cwd:root,env:badEnv,encoding:'utf8',timeout:12000
  });
  assert.equal(second.status,1);
  assert.equal(readFileSync(path,'utf8'),bytes);
 }finally{rmSync(root,{recursive:true,force:true});}
});
