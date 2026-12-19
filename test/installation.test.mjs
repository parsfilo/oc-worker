import test from 'node:test';
import assert from 'node:assert/strict';
import {authorizeInstallation,installationScope,defaultScope} from '../src/installation.mjs';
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
// A new account needs no change in this repository: its identity is checked for consistency
// and the platform verifies the repository before it is ever used.
const third=env('acme-dev','5000','3000');
test('an unlisted account runs only its own pinned revision by default',()=>{
  assert.equal(authorizeInstallation(third),'acme-dev/oc-worker');
  const scope=installationScope(third);
  assert.equal(validateTask({mode:'task',repository:'acme-dev/oc-worker',sha,prompt:'Check'},scope).repository,'acme-dev/oc-worker');
  for(const other of ['acme-dev/another','parsfilo/oc-worker','oaslananka/example','MakerParsDev/oc-worker'])
    assert.throws(()=>validateTask({mode:'task',repository:other,sha,prompt:'Check'},scope),/not authorized/);
  for(const patch of [{OC_TARGET_REPO:'acme-dev/another'},{OC_TARGET_REPO:'oaslananka/example'},{OC_TARGET_SHA:'b'.repeat(40)},
    {OC_PROFILE:'ci'},{OC_MODE:'telemetry-probe'},{OC_QUALITY_ENVELOPE:'other'},{GITHUB_REF:'refs/heads/other'},
    {GITHUB_SHA:undefined},{GITHUB_EVENT_NAME:'push'},{GITHUB_ACTOR:'someone'},{GITHUB_TRIGGERING_ACTOR:'someone'},
    {GITHUB_ACTOR_ID:'1'},{GITHUB_REPOSITORY_ID:'x'},{GITHUB_REPOSITORY_OWNER_ID:undefined},{GITHUB_REPOSITORY:'acme-dev/other-repo'},
    {GITHUB_REPOSITORY:'acme-dev/oc-worker/extra'}])
    assert.throws(()=>authorizeInstallation({...third,...patch}),undefined,JSON.stringify(patch));
});
test('an account may add target owners only through its own list',()=>{
  const foreign={...third,OC_TARGET_REPO:'friend/app',OC_TARGET_SHA:'c'.repeat(40)};
  assert.throws(()=>authorizeInstallation(foreign));
  assert.throws(()=>authorizeInstallation({...foreign,OC_TARGET_OWNERS:'stranger'}));
  const listed={...foreign,OC_TARGET_OWNERS:'friend, acme-dev'};
  assert.equal(authorizeInstallation(listed),'acme-dev/oc-worker');
  const scope=installationScope(listed);
  assert.equal(validateTask({mode:'task',repository:'friend/app',sha:'c'.repeat(40),prompt:'Check'},scope).repository,'friend/app');
  assert.throws(()=>validateTask({mode:'task',repository:'stranger/app',sha:'c'.repeat(40),prompt:'Check'},scope));
  // A listed owner still needs a full target revision, the developer profile and no quality access.
  for(const patch of [{OC_TARGET_SHA:''},{OC_TARGET_SHA:'main'},{OC_PROFILE:'ci'},{OC_QUALITY_ENVELOPE:'other'},{OC_MODE:'telemetry-probe'}])
    assert.throws(()=>authorizeInstallation({...listed,...patch}),undefined,JSON.stringify(patch));
  for(const bad of ['../x','a'.repeat(40),'-bad','bad-','a/b',Array.from({length:21},(_,i)=>'o'+i).join(',')])
    assert.throws(()=>authorizeInstallation({...listed,OC_TARGET_OWNERS:bad}),/Invalid target owner list/,bad);
  // Live progress is only for the account's own repository.
  const live={mode:'task',repository:'friend/app',sha:'c'.repeat(40),prompt:'oc-live-v1:offline:'+'a'.repeat(64)};
  assert.throws(()=>validateTask(live,scope));
});
test('reviewed accounts keep their numeric identifiers and the primary keeps its scope',()=>{
  for(const [own,wrong] of [[primary,{GITHUB_REPOSITORY_ID:'3000',GITHUB_REPOSITORY_OWNER_ID:'5000',GITHUB_ACTOR_ID:'5000'}],
    [secondary,{GITHUB_REPOSITORY_ID:'3000',GITHUB_REPOSITORY_OWNER_ID:'5000',GITHUB_ACTOR_ID:'5000'}]])
    assert.throws(()=>authorizeInstallation({...own,...wrong}));
  const scope=installationScope({...primary,OC_TARGET_REPO:'oaslananka/example'});
  assert.equal(validateTask({mode:'bootstrap',repository:'oaslananka/example'},scope).repository,'oaslananka/example');
  assert.throws(()=>validateTask({mode:'bootstrap',repository:'MakerParsDev/oc-worker'},scope));
  assert.throws(()=>authorizeInstallation({...primary,OC_TARGET_REPO:'acme-dev/app'}));
  // Without an installation (local tools) only the two reviewed accounts are known.
  assert.equal(validateTask({mode:'bootstrap',repository:'MakerParsDev/oc-worker'},defaultScope).repository,'MakerParsDev/oc-worker');
  assert.throws(()=>validateTask({mode:'bootstrap',repository:'acme-dev/oc-worker'},defaultScope));
});
