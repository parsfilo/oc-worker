import test from 'node:test';
import assert from 'node:assert/strict';
import {summarizeOpenCodeEvent,createTelemetrySink} from '../src/telemetry.mjs';
test('OpenCode telemetry preserves phase without leaking text or tool arguments',()=>{
 const source=JSON.stringify({type:'tool',part:{tool:'bash',state:{status:'completed',input:{command:'echo PRIVATE_SECRET'}}}});
 const safe=summarizeOpenCodeEvent(source,'2026-12-15T00:00:00Z');
 assert.equal(safe.tool,'bash');assert.equal(safe.toolStatus,'completed');
 assert.doesNotMatch(JSON.stringify(safe),/PRIVATE_SECRET|echo|input/);
});
test('model text becomes only a character count',()=>{
 const source=JSON.stringify({type:'text',part:{text:'PRIVATE_TOKEN and repository content'}});
 const safe=summarizeOpenCodeEvent(source);
 assert.equal(safe.kind,'text');assert.equal(safe.characters,36);
 assert.doesNotMatch(JSON.stringify(safe),/PRIVATE_TOKEN/);
});
test('invalid JSON and unknown events are ignored',()=>{
 assert.equal(summarizeOpenCodeEvent('bad'),null);
 assert.equal(summarizeOpenCodeEvent('{"type":"internal_secrets"}'),null);
});
test('sink persists sanitized JSONL with bounded event descriptions',()=>{
 let written='';const logs=[];
 const sink=createTelemetrySink('output',{write:(_f,data)=>written+=data,log:s=>logs.push(s),now:()=> '2026-12-15T01:02:03Z'});
 sink.onLine('{"type":"step_start","part":{"text":"secret message"}}');
 sink.onLine('unparseable');
 assert.equal(sink.count,1);assert.equal(logs.length,1);
 assert.doesNotMatch(written,/secret message/);
 assert.equal(JSON.parse(written).kind,'step_start');
});
test('direct Chrome DevTools calls preserve exact tool identity and hide results',()=>{
 const event=summarizeOpenCodeEvent(JSON.stringify({type:'tool_use',part:{tool:'chrome-devtools_click',state:{status:'completed',input:{uid:'PRIVATE'},output:'PRIVATE'}}}));
 assert.equal(event.tool,'chrome-devtools_click');
 assert.equal(event.toolStatus,'completed');
 assert.doesNotMatch(JSON.stringify(event),/PRIVATE|input|output/);
});
