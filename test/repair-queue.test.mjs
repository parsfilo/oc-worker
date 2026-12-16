import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {validateQueue,selectRepair,recoverDispatch,resumeRepair} from '../src/repair-queue.mjs';
const workspace='11111111-1111-1111-1111-111111111111',project='22222222-2222-2222-2222-222222222222';
const repo='parsfilo/oc-worker',head='a'.repeat(40),workflow='b'.repeat(40);
const now='2026-12-16T00:01:00.000Z',createdAt='2026-12-16T00:00:00.000Z',expiresAt='2026-12-16T06:00:00.000Z';
const entry={number:10,expectedHead:head,branch:'repair/pilot',allowedPath:'src/worker.mjs',issue:'OASL-24',issueUuid:'33333333-3333-3333-3333-333333333333',model:'opencode/deepseek-v4.1-flash-free',createdAt,expiresAt,state:'queued'};
const queue={version:1,repository:repo,workspace,project,entries:[entry]};
const input={queue,workspace,project,now,journals:[]};
const journal={version:1,repository:repo,number:10,initialHead:head,currentHead:head,branch:entry.branch,allowedPath:entry.allowedPath,issue:entry.issue,model:entry.model,workspace,project,attempts:[{headSha:head,phase:'running'}]};
test('only explicit, valid local queue entries may be selected',()=>{
 assert.equal(validateQueue(queue,workspace,project),queue);
 assert.deepEqual(selectRepair(input),{state:'selected',number:10,reason:'next_authorized_repair'});
 assert.equal(selectRepair({...input,queue:{...queue,entries:[]}}).state,'idle');
 for(const patch of [{number:0},{expectedHead:'main'},{branch:'main'},{allowedPath:'src/remote-run.mjs'},{model:'paid/model'},{issueUuid:'bad'},{expiresAt:'2026-12-18T00:00:00Z'}])
   assert.throws(()=>validateQueue({...queue,entries:[{...entry,...patch}]},workspace,project));
 assert.throws(()=>validateQueue({...queue,entries:[entry,entry]},workspace,project));
 assert.throws(()=>validateQueue(queue,'44444444-4444-4444-4444-444444444444',project));
});
test('pending journal is resumed instead of dispatching another task',()=>{
 const other={...entry,number:11,branch:'repair/other',issue:'OASL-25',issueUuid:'44444444-4444-4444-4444-444444444444'};
 const q={...queue,entries:[other,entry]};
 assert.deepEqual(selectRepair({...input,queue:q,journals:[journal]}),{state:'selected',number:10,reason:'resume_pending_repair'});
 assert.equal(selectRepair({...input,journals:[{...journal,number:99}]}).reason,'unregistered_pending_repair');
 assert.equal(selectRepair({...input,journals:[journal,{...journal,number:99}]}).reason,'repair_capacity_occupied');
 assert.throws(()=>selectRepair({...input,journals:[{...journal,branch:'repair/other'}]}));
 assert.throws(()=>selectRepair({...input,journals:[{...journal,attempts:[{headSha:head,phase:'intent'},{headSha:'c'.repeat(40),phase:'running'}]}]}));
});
test('expiration, terminal states and stopped journals prevent duplicate admission',()=>{
 assert.equal(selectRepair({...input,now:'2026-12-16T07:00:00Z'}).state,'expired');
 assert.equal(selectRepair({...input,journals:[journal],now:'2026-12-16T07:00:00Z'}).reason,'pending_repair_expired');
 for(const state of ['ready','blocked','closed','expired'])assert.equal(selectRepair({...input,queue:{...queue,entries:[{...entry,state}]}}).state,'idle');
 assert.throws(()=>selectRepair({...input,journals:[{...journal,attempts:[{headSha:head,phase:'bogus'}]}]}));
});
const attempt={phase:'intent',headSha:head,workflowSha:workflow,dispatchKey:'repair-'+'c'.repeat(32),dispatchedAt:createdAt};
const run={id:123,display_title:'Remote worker '+attempt.dispatchKey,actor:'parsfilo',triggering_actor:'parsfilo',repository:repo,path:'.github/workflows/remote-worker.yml',head_sha:workflow,head_branch:'main',event:'workflow_dispatch',run_attempt:1,html_url:'https://github.com/'+repo+'/actions/runs/123',created_at:'2026-12-16T00:00:01Z'};
const recovery={attempt,response:{total_count:1,workflow_runs:[run]},now};
test('recover dispatch from one exact correlated workflow run without retrying',()=>{
 assert.deepEqual(recoverDispatch(recovery),{state:'recovered',runId:'123'});
 const response={total_count:0,workflow_runs:[]};
 assert.equal(recoverDispatch({...recovery,response}).state,'waiting');
 assert.equal(recoverDispatch({...recovery,response,now:'2026-12-16T00:11:00Z'}).state,'blocked');
 assert.throws(()=>recoverDispatch({...recovery,response:{total_count:2,workflow_runs:[run,run]}}));
 assert.throws(()=>recoverDispatch({...recovery,response:{total_count:101,workflow_runs:[run]}}));
});
test('correlation rejects unexpected actor, ref, workflow, SHA, timestamp and attempt',()=>{
 for(const patch of [{actor:'other'},{triggering_actor:'other'},{head_sha:head},{head_branch:'feature'},{path:'.github/workflows/other.yml'},{repository:'other/repo'},{event:'push'},{run_attempt:2},{html_url:'https://example.org'},{created_at:'2026-12-15T00:00:00Z'}])
  assert.throws(()=>recoverDispatch({...recovery,response:{total_count:1,workflow_runs:[{...run,...patch}]}}));
 assert.throws(()=>recoverDispatch({...recovery,attempt:{...attempt,dispatchKey:'bad'}}));
});
test('scheduler calls only one registered controller step and does not merge or complete issue',()=>{
 const script=readFileSync(new URL('../scripts/repair-queue.ps1',import.meta.url),'utf8');
 const controller=readFileSync(new URL('../scripts/repair-pr.ps1',import.meta.url),'utf8');
 const workflow=readFileSync(new URL('../.github/workflows/remote-worker.yml',import.meta.url),'utf8');
 assert.match(script,/oc-repair-queue\.json/);assert.match(script,/REPAIR_QUEUE_DISABLED/);
 assert.match(script,/'-MaxPolls','1'/);assert.match(script,/issue status \$entry\.issue in_review/);
 assert.doesNotMatch(script,/gh pr merge|issue status \$entry\.issue done|gh workflow run/);
 assert.match(controller,/Resolve-Dispatch \$attempt/);assert.match(controller,/dispatch_key=\x27\+\$attempt\.dispatchKey/);
 assert.match(workflow,/run-name:.*inputs\.dispatch_key/);assert.match(workflow,/\^repair-\[a-f0-9\]\{32\}\$/);
});

test('explicit resume can only continue an already pending scoped attempt',()=>{
 const q={...queue,entries:[{...entry,state:'blocked'}]};
 const args={...input,queue:q,journals:[journal],requested:entry};
 assert.deepEqual(resumeRepair(args),{state:'resumed',number:10});
 for(const patch of [{journals:[]},{journals:[{...journal,attempts:[{headSha:head,phase:'stopped'}]}]},{requested:{...entry,allowedPath:'test/worker.test.mjs'}},{requested:{...entry,issueUuid:'44444444-4444-4444-4444-444444444444'}},{now:'2026-12-16T07:00:00Z'},{journals:[journal,{...journal,number:99}]}])
  assert.throws(()=>resumeRepair({...args,...patch}));
});
test('dispatch binding failures retain the already recorded run for the next tick',()=>{
 const controller=readFileSync(new URL('../scripts/repair-pr.ps1',import.meta.url),'utf8');
 assert.match(controller,/phase='running';Save-State\s+\/\*|phase='running';Save-State\s+#/);
 assert.match(controller,/catch\{Write-Output \('REPAIR_BIND_PENDING/);
});

test('waiting entries rotate fairly while a pending journal retains exclusive priority',()=>{
 const other={...entry,number:11,branch:'repair/other',issue:'OASL-25',issueUuid:'44444444-4444-4444-4444-444444444444'};
 const first={...entry,lastPolledAt:'2026-12-16T00:00:30.000Z'};
 const q={...queue,entries:[first,other]};
 assert.deepEqual(selectRepair({...input,queue:q}),{state:'selected',number:11,reason:'next_authorized_repair'});
 const rotated={...q,entries:[first,{...other,lastPolledAt:'2026-12-16T00:00:50.000Z'}]};
 assert.equal(selectRepair({...input,queue:rotated}).number,10);
 assert.equal(selectRepair({...input,queue:q,journals:[journal]}).number,10);
 assert.throws(()=>validateQueue({...q,entries:[first,{...other,branch:first.branch}]},workspace,project));
 for(const lastPolledAt of ['bad','2026-12-15T23:59:59.000Z',expiresAt])assert.throws(()=>validateQueue({...queue,entries:[{...entry,lastPolledAt}]},workspace,project));
 assert.throws(()=>selectRepair({...input,queue:{...queue,entries:[{...entry,lastPolledAt:'2026-12-16T00:02:00.000Z'}]}}));
});
test('queue passes deadline and persists fairness before controller execution',()=>{
 const queueScript=readFileSync(new URL('../scripts/repair-queue.ps1',import.meta.url),'utf8');
 const controller=readFileSync(new URL('../scripts/repair-pr.ps1',import.meta.url),'utf8');
 assert.match(queueScript,/'-AuthorizationExpiresAt',\$entry\.expiresAt/);
 assert.match(queueScript,/lastPolledAt[^\n]+\n  Save-Queue\s+\$issue=Read-Issue/);
 assert.match(controller,/Assert-Authorization\s+\$output=gh workflow run/);
 assert.match(controller,/Assert-Authorization\s+\$raw=node .*git-publication\.mjs/);
 assert.match(controller,/if\(!\(Test-HostedCapacity\)\)/);
 assert.match(controller,/'queued','in_progress','waiting','requested','pending'/);
});
