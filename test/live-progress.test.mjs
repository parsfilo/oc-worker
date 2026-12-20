import test from 'node:test';
import assert from 'node:assert/strict';
import {createSnapshot,summarizeSnapshot} from '../src/live-progress.mjs';
const id={runId:'123456',attempt:1,headSha:'a'.repeat(40),batch:1};
const at='2026-12-15T20:00:00.000Z';
const event=(kind,extra={})=>JSON.stringify({version:1,at,kind,...extra})+'\n';
test('captures only complete new records with stable cursor',()=>{
 const source=event('step_start')+event('tool_use',{tool:'chrome-devtools_click',toolStatus:'completed'})+'{"partial":';
 const first=createSnapshot(source,id,0);
 assert.equal(first.through,2);assert.equal(first.from,1);assert.equal(first.events.length,2);
 assert.equal(createSnapshot(source,{...id,batch:2},2),null);
 const next=createSnapshot(source.slice(0,-11)+event('text',{characters:7}),{...id,batch:2},2);
 assert.equal(next.from,3);assert.equal(next.through,3);
});
test('publisher and reader both redact arbitrary names and content',()=>{
 const snap=createSnapshot(event('tool_use',{tool:'secret_token123',toolStatus:'PRIVATE',input:'SECRET'})+event('text',{characters:10,text:'SECRET'}),id);
 assert.equal(snap.events[0].tool,'unknown');
 assert.doesNotMatch(JSON.stringify(snap),/SECRET|PRIVATE|secret_token/);
 snap.events[0].tool='unexpected_secret';snap.events[0].output='SECRET';
 assert.doesNotMatch(JSON.stringify(summarizeSnapshot(snap,id)),/SECRET|unexpected_secret/);
});
test('reader refuses wrong run, attempt, SHA, batch or cursor',()=>{
 const snap=createSnapshot(event('step_start'),id);
 for(const bad of [{...id,runId:'9'},{...id,attempt:2},{...id,headSha:'b'.repeat(40)},{...id,batch:2}])assert.throws(()=>summarizeSnapshot(snap,bad));
 assert.throws(()=>summarizeSnapshot({...snap,through:4},id));
 assert.throws(()=>createSnapshot(event('step_start'),id,2));
 assert.throws(()=>createSnapshot(event('step_start'),{...id,batch:37}));
});
test('invalid or oversized source and invalid timestamps fail closed',()=>{
 assert.throws(()=>createSnapshot('x'.repeat(600000),id));
 assert.throws(()=>createSnapshot('invalid\n',id));
 assert.throws(()=>createSnapshot(event('step_start',{at:'unknown'}),id));
});

test('approved repository scope tool keeps a safe name but no tool input',()=>{
 const snap=createSnapshot(event('tool_use',{tool:'repo-scope_current',toolStatus:'completed',input:'sensitive'}),id);
 assert.equal(snap.events[0].tool,'repo-scope_current');
 assert.equal('input' in snap.events[0],false);
});
