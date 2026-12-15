import test from 'node:test';
import assert from 'node:assert/strict';
import {liveHighlight,createNoticePublisher} from '../src/live-events.mjs';
const at='2026-12-15T20:00:00.000Z';
test('live notice uses fixed tool identifiers without raw data',()=>{
 const actual=liveHighlight({kind:'tool_use',tool:'chrome-devtools_click',toolStatus:'completed',at,privateInput:'SECRET'},3);
 assert.equal(actual.message,'oc-event-v1 3 chrome-devtools_click completed '+at);
 assert.doesNotMatch(actual.message,/SECRET/);
 assert.equal(liveHighlight({kind:'tool_use',tool:'unknown-secret',toolStatus:'completed',at},4),null);
 assert.equal(liveHighlight({kind:'text',at,text:'PRIVATE'},5),null);
 assert.equal(liveHighlight({kind:'step_start',at:'bad'},1),null);
});
test('notice budget reserves browser highlights and caps all output below platform limit',()=>{
 const logs=[];const send=createNoticePublisher({log:s=>logs.push(s)});
 for(let i=1;i<=20;i++)send({kind:'step_start',at},i);
 for(let i=21;i<=40;i++)send({kind:'tool_use',tool:'chrome_devtools_click',toolStatus:'completed',at},i);
 assert.equal(logs.length,9);
 assert.equal(logs.filter(s=>s.includes('chrome-devtools_click')).length,6);
 assert.ok(logs.every(s=>s.startsWith('::notice title=OC worker telemetry::oc-event-v1 ')));
});
