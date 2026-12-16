import test from 'node:test';
import assert from 'node:assert/strict';
import {summarizeWorkflow,observedKeys} from '../src/workflow-observation.mjs';
const url='https://github.com/parsfilo/oc-worker/actions/runs/123456';
const stamp='2026-12-16T00:10:00Z';
const step=(number,name,status='completed')=>({number,name,status,conclusion:status==='completed'?'success':null,completedAt:stamp,startedAt:stamp});
const run={jobs:[{databaseId:123,steps:[step(1,'Set up job'),step(2,'Checkout worker'),step(3,'Live progress 1'),step(4,'Execute public pilot','in_progress'),step(5,'Preserve result','pending')]}]};
test('one batch covers all unseen workflow states and omits live snapshot infrastructure',()=>{
 const batch=summarizeWorkflow(run);
 assert.equal(batch.count,3);
 assert.deepEqual(batch.covered,['step-123-1-completed','step-123-2-completed','step-123-4-in_progress']);
 assert.match(batch.message,/Checkout worker completed \(success\)/);
 assert.doesNotMatch(batch.message,/Live progress|Preserve result/);
 assert.equal(summarizeWorkflow(run,batch.covered),null);
 assert.deepEqual(summarizeWorkflow(run),batch);
});
test('legacy and batched observation markers avoid duplicate states on restart',()=>{
 const legacy={content:'[worker telemetry] step-123-1-completed status=completed | '+url};
 const batch=summarizeWorkflow(run,observedKeys([legacy],url));
 const comment={content:'[worker telemetry] '+batch.key+' '+batch.message+' | '+url};
 const seen=observedKeys([legacy,comment],url);
 assert.equal(summarizeWorkflow(run,seen),null);
 const later={jobs:[{databaseId:123,steps:[...run.jobs[0].steps.slice(0,3),step(4,'Execute public pilot'),step(5,'Preserve result')]}]};
 const update=summarizeWorkflow(later,seen);
 assert.equal(update.count,2);
 assert.match(update.message,/Execute public pilot completed/);
 assert.match(update.message,/Preserve result completed/);
});
test('other run comments and invalid coverage cannot suppress actual evidence',()=>{
 const batch=summarizeWorkflow(run);
 const message='[worker telemetry] '+batch.key+' '+batch.message+' | ';
 assert.deepEqual(observedKeys([{content:message+url.replace('123456','123457')}],url),[]);
 const invalid={content:message.replace('step-123-1-completed','step-123-7-completed')+url};
 assert.deepEqual(observedKeys([invalid],url),[]);
 assert.equal(summarizeWorkflow(run,observedKeys([invalid],url)).count,3);
});
test('untrusted metadata is not echoed and malformed or oversized evidence is rejected',()=>{
 const unsafe={jobs:[{databaseId:123,steps:[{...step(1,'SECRET_DATA'),conclusion:'SECRET_DATA',completedAt:'SECRET_DATA'}]}]};
 assert.doesNotMatch(JSON.stringify(summarizeWorkflow(unsafe)),/SECRET_DATA/);
 assert.match(summarizeWorkflow(unsafe).message,/Unknown workflow step completed @ unknown/);
 for(const bad of [{jobs:[{databaseId:'bad',steps:[]}]},{jobs:[{databaseId:123,steps:[step(1,'Set up job'),step(1,'Set up job')]}]},{jobs:[{databaseId:123,steps:Array.from({length:36},(_,i)=>step(i+1,'Set up job'))}]}])assert.throws(()=>summarizeWorkflow(bad));
});
