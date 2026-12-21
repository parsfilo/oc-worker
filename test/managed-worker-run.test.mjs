import test from 'node:test';
import assert from 'node:assert/strict';
import {runManagedTask} from '../src/managed-worker/run.mjs';

// A stand-in for the OpenCode session: each prompt starts the next scripted execution.
function session(script){
  const queue=[];let wake=()=>{},closed=false;
  const posts=[],published=[],tools=[];
  const emit=e=>{queue.push({sessionID:'ses_a',...e});wake()};
  const post=async(path,body)=>{
    posts.push([path.replace('session/ses_a/',''),body]);
    if(path.endsWith('/prompt')){const events=script.shift()??[];for(const e of events)emit(e);return {data:{sessionID:'ses_a'}}}
    if(path.includes('/interrupt'))return {interrupted:true};
    return null;
  };
  async function* events(){while(true){while(queue.length)yield queue.shift();if(closed)return;await new Promise(r=>{wake=r})}}
  return {posts,published,tools,options:{id:'ses_a',post,events:events(),approved:'Do the task',readCommands:async()=>null,
    publish:e=>published.push(e.event),onTool:e=>tools.push(e),pause:()=>new Promise(r=>setImmediate(r))},close(){closed=true;wake()}};
}
const started={type:'session.execution.started'},ok={type:'session.execution.succeeded'};
const failed=type=>({type:'session.execution.failed',error:type});
const prompts=s=>s.posts.filter(p=>p[0]==='prompt').map(p=>p[1].text);

test('a rejected result continues in the same session until the follow-up has nothing left',async()=>{
  const s=session([[started,ok],[started,ok]]);let calls=0;
  const outcome=await runManagedTask({...s.options,followUp:async()=>calls++?null:{prompt:'Tests failed: X',timeoutMs:60000}});
  assert.equal(outcome,'succeeded');assert.equal(calls,2);
  assert.match(prompts(s)[1],/^Do the task[\s\S]*Tests failed: X/);
  assert.deepEqual(s.published.filter(e=>e.startsWith('task.')),['task.succeeded']);
  s.close();
});
test('a model limit moves the same session to the next model',async()=>{
  const s=session([[started,failed('provider.free-limit')],[started,ok]]);const asked=[];
  const outcome=await runManagedTask({...s.options,nextModel:type=>{asked.push(type);return 'opencode/bbb-free'}});
  assert.equal(outcome,'succeeded');assert.deepEqual(asked,['provider.free-limit']);
  assert.deepEqual(s.posts[1],['model',{model:{providerID:'opencode',id:'bbb-free'}}]);
  assert.match(prompts(s)[1],/Continue the original task/);
  s.close();
});
test('a long provider wait switches early after stopping the waiting call',async()=>{
  const s=session([[started,{type:'session.retry.scheduled',error:'provider.rate-limit',attempt:2,at:600000}],[started,ok]]);
  const outcome=await runManagedTask({...s.options,now:()=>1000,nextModel:()=>'opencode/bbb-free'});
  assert.equal(outcome,'succeeded');
  assert.deepEqual(s.posts.map(p=>p[0]),['prompt','interrupt?resume=false','model','prompt']);
  s.close();
});
test('a short wait, and a wait with no other model, are left to OpenCode',async()=>{
  for(const [wait,nextModel] of [[{attempt:2,at:3000},()=>'opencode/bbb-free'],[{attempt:9,at:900000},()=>null]]){
    const s=session([[started,{type:'session.retry.scheduled',error:'provider.rate-limit',...wait},ok]]);
    assert.equal(await runManagedTask({...s.options,now:()=>1000,nextModel}),'succeeded');
    assert.deepEqual(s.posts.map(p=>p[0]),['prompt']);s.close();
  }
});
test('account, policy and request failures never change the model',async()=>{
  for(const type of ['provider.auth','provider.content-filter','provider.invalid-request','provider.budget-limit','provider.quota','provider.transport','unknown',undefined]){
    const s=session([[started,failed(type)]]);
    assert.equal(await runManagedTask({...s.options,nextModel:()=>assert.fail('must not switch')}),'model_error');s.close();
  }
});
test('a late event of the replaced call cannot end the new one',async()=>{
  const s=session([[started,failed('provider.rate-limit')],[failed('provider.rate-limit'),started,ok]]);let n=0;
  assert.equal(await runManagedTask({...s.options,nextModel:()=>n++?null:'opencode/bbb-free'}),'succeeded');assert.equal(n,1);s.close();
});
test('tool activity reaches the live record but not the command proof',async()=>{
  const s=session([[started,{type:'session.tool.success',tool:'edit',file:'src/a.mjs'},{type:'session.tool.failed',tool:'shell'},ok]]);
  await runManagedTask(s.options);
  assert.deepEqual(s.tools,[{tool:'edit',toolStatus:'completed',file:'src/a.mjs'},{tool:'shell',toolStatus:'error'}]);
  assert.ok(s.published.every(e=>!e.includes('tool')));s.close();
});
