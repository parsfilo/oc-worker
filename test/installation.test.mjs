import test from 'node:test';
import assert from 'node:assert/strict';
import {authorizeInstallation} from '../src/installation.mjs';
import {validateTask} from '../src/remote-run.mjs';

const sha='a'.repeat(40);
const env=(owner,id,project)=>({
  GITHUB_REPOSITORY:owner+'/oc-worker',GITHUB_REPOSITORY_ID:project,GITHUB_REPOSITORY_OWNER_ID:id,
  GITHUB_ACTOR:owner,GITHUB_TRIGGERING_ACTOR:owner,GITHUB_ACTOR_ID:id,GITHUB_EVENT_NAME:'workflow_dispatch',
  GITHUB_REF:'refs/heads/main',GITHUB_SHA:sha,OC_TARGET_REPO:owner+'/oc-worker',OC_TARGET_SHA:sha,
  OC_PROFILE:'developer',OC_MODE:'bootstrap'
});
const primary=env('parsfilo','64752841','1498154603');
const secondary=env('MakerParsDev','287206929','1500253011');
test('each installation must match its own owner, actor and repository',()=>{
  for(const own of [primary,secondary]){
    assert.equal(authorizeInstallation(own),own.GITHUB_REPOSITORY);
    const other=own===primary?secondary:primary;
    for(const key of ['GITHUB_REPOSITORY','GITHUB_REPOSITORY_ID','GITHUB_REPOSITORY_OWNER_ID',
      'GITHUB_ACTOR','GITHUB_TRIGGERING_ACTOR','GITHUB_ACTOR_ID','OC_TARGET_REPO']){
      assert.throws(()=>authorizeInstallation({...own,[key]:other[key]}));
      assert.throws(()=>authorizeInstallation({...own,[key]:undefined}));
    }
  }
  assert.doesNotThrow(()=>authorizeInstallation({...primary,OC_TARGET_REPO:'oaslananka/example'}));
});
test('secondary worker is pinned to its own revision without external quality access',()=>{
  for(const patch of [{OC_TARGET_REPO:'oaslananka/example'},{OC_TARGET_SHA:'b'.repeat(40)},
    {OC_PROFILE:'ci'},{OC_MODE:'telemetry-probe'},{OC_QUALITY_ENVELOPE:'other'},
    {GITHUB_REF:'refs/heads/other'},{GITHUB_SHA:undefined},{GITHUB_EVENT_NAME:'push'}])
    assert.throws(()=>authorizeInstallation({...secondary,...patch}));
  const raw={mode:'task',repository:secondary.OC_TARGET_REPO,sha,prompt:'Check the test suite'};
  assert.equal(validateTask(raw).repository,secondary.OC_TARGET_REPO);
  assert.throws(()=>validateTask({...raw,repository:'MakerParsDev/another'}));
});
