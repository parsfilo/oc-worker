import test from 'node:test';
import assert from 'node:assert/strict';
import {validateTask,selectModel,classifyModelOutput} from '../src/remote-run.mjs';
const model={name:'Example',cost:{input:0,output:0},tool_call:true,modalities:{input:['text','image']},limit:{context:200000,output:1000}};
test('bootstrap accepts authorized target',()=>assert.equal(validateTask({mode:'bootstrap',profile:'developer'}).profile,'developer'));
test('task requires exact revision and editing profile',()=>{assert.throws(()=>validateTask({mode:'task',profile:'developer',prompt:'Edit'}));assert.throws(()=>validateTask({mode:'task',profile:'review',sha:'a'.repeat(40),prompt:'Edit'}));});
test('task rejects non-hex target SHA',()=>assert.throws(()=>validateTask({mode:'task',profile:'developer',sha:'g'.repeat(40),prompt:'Edit'}),/full SHA/));
test('rejects unexpected owners and model strings',()=>{assert.throws(()=>validateTask({repository:'untrusted/repo'}));assert.throws(()=>validateTask({model:'openai/paid'}));});
test('rejects common accidental secret exposure',()=>{assert.throws(()=>validateTask({mode:'task',profile:'developer',sha:'a'.repeat(40),prompt:'github_pat_123456789012345'}));});
test('smoke forbids custom prompt',()=>assert.throws(()=>validateTask({mode:'smoke',prompt:'anything'})));
test('model selection uses only runtime-listed free catalog candidates',()=>{const c={opencode:{models:{free:model,paid:{...model,cost:{input:1,output:0}}}}};assert.equal(selectModel(c,['opencode/free'],'auto'),'opencode/free');assert.throws(()=>selectModel(c,['opencode/paid']));});
test('explicit model must match verified free candidate',()=>{const c={opencode:{models:{free:model}}};assert.throws(()=>selectModel(c,['opencode/free'],'opencode/missing'));});
test('model failures not classified as success',()=>{for(const err of [{status:1,stderr:'error'}, {status:0,stdout:'{"type":"error","error":"Oops"}'}, {status:1,stderr:'provider.free-limit'}])assert.notEqual(classifyModelOutput(err).status,'succeeded');});
test('smoke verifies answer',()=>{const item=x=>JSON.stringify({type:'text',part:{text:x}});assert.equal(classifyModelOutput({status:0,stdout:item('330')},true).status,'succeeded');assert.equal(classifyModelOutput({status:0,stdout:item('333')},true).status,'unexpected_answer');});
import {runTask} from '../src/remote-run.mjs';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
test('smoke records sanitized telemetry and confirms actual model response',async()=>{
 const home=mkdtempSync(join(tmpdir(),'oc-telemetry-'));
 const captured=[];
 const fakeRun=(_command,args)=>{
  if(args.includes('--version'))return {status:0,stdout:'opencode v2.5.1'};
  if(args.includes('models'))return {status:0,stdout:'opencode/muse-ember-1.1-free\n'};
  throw new Error('Unexpected sync call');
 };
 const model={name:'Muse',cost:{input:0,output:0},tool_call:true,modalities:{input:['text']},limit:{context:200000,output:1000}};
 try{
  const result=await runTask({mode:'smoke',profile:'review',model:'opencode/muse-ember-1.1-free'},{
   home,root:resolve('.'),target:resolve('.'),run:fakeRun,catalog:async()=>({opencode:{models:{'muse-ember-1.1-free':model}}}),
   runModel:async(_cmd,_args,_options,onLine)=>{
     const line=JSON.stringify({type:'text',part:{text:'330'}});
     onLine(line);return {status:0,stdout:line+'\n',stderr:''};
   },
   sinkFactory:()=>({onLine:line=>captured.push(line)})
  });
  assert.equal(result.status,'succeeded');assert.equal(result.modelExecuted,true);
  assert.equal(captured.length,1);
 }finally{rmSync(home,{recursive:true,force:true});}
});
test('telemetry probe is bounded to the worker repo and never invokes a model',async()=>{
 const home=mkdtempSync(join(tmpdir(),'oc-probe-'));
 const events=[];const pauses=[];
 const task={mode:'telemetry-probe',repository:'parsfilo/oc-worker',sha:'a'.repeat(40),profile:'developer'};
 try{
  assert.throws(()=>validateTask({...task,repository:'oaslananka/other'}));
  assert.throws(()=>validateTask({...task,prompt:'not allowed'}));
  assert.throws(()=>validateTask({...task,sha:''}));
  const result=await runTask(task,{home,root:resolve('.'),target:resolve('.'),
   run:(_command,args)=>{assert.deepEqual(args,['--version']);return {status:0,stdout:'opencode v2.5.1'};},
   runModel:()=>{throw new Error('model not allowed');},
   sinkFactory:()=>({onLine:line=>events.push(JSON.parse(line).type)}),
   pause:async ms=>pauses.push(ms)});
  assert.equal(result.status,'telemetry_probe_verified');
  assert.equal(result.modelExecuted,false);
  assert.deepEqual(events,['session_start','step_start','step_finish','session_end']);
  assert.deepEqual(pauses,[22000,22000,22000]);
 }finally{rmSync(home,{recursive:true,force:true});}
});

test('model text and tool output mentioning provider errors are not actual limits',()=>{
 const stdout=[{type:'text',part:{text:'Handle FreeUsageLimitError and 429'}},{type:'tool_use',part:{state:{output:'provider.free-limit'}}}].map(JSON.stringify).join('\n');
 assert.equal(classifyModelOutput({status:0,stdout,stderr:'test rate limit warning'}).status,'succeeded');
 assert.equal(classifyModelOutput({status:1,stdout,stderr:'unrelated error'}).status,'model_error');
 assert.equal(classifyModelOutput({status:0,stdout:JSON.stringify({type:'error',error:{name:'FreeUsageLimitError'}})}).status,'provider_limit');
 assert.equal(classifyModelOutput({status:1,stderr:'HTTP 429 Too Many Requests'}).status,'rate_limit');
});

test('a completed read-only review exits successfully without a patch',async()=>{
 const worker=await import('../src/remote-run.mjs');
 assert.equal(typeof worker.workerExitCode,'function','the CLI exit classifier must cover successful read-only tasks');
 assert.equal(worker.workerExitCode({mode:'task',profile:'review',status:'review_completed'}),0);
 assert.equal(worker.workerExitCode({mode:'task',profile:'review',status:'model_error'}),2);
 assert.equal(worker.workerExitCode({mode:'task',profile:'developer',status:'patch_needs_review'}),2);
 assert.equal(worker.workerExitCode({mode:'task',profile:'developer',status:'review_completed'}),2);
});
test('workflow edits are accepted only for a plain developer task',()=>{
  const base={mode:'task',profile:'developer',repository:'parsfilo/oc-worker',sha:'a'.repeat(40),prompt:'Bump an action pin',model:'auto'};
  assert.equal(validateTask({...base,workflows:'true'}).mode,'task');
  assert.equal(validateTask({...base,workflows:''}).mode,'task');
  assert.throws(()=>validateTask({...base,workflows:'yes'}),/Invalid workflow edit flag/);
  assert.throws(()=>validateTask({...base,mode:'smoke',prompt:'',workflows:'true'}),/Workflow edits need a plain developer task/);
  assert.throws(()=>validateTask({...base,runtimeDigest:'b'.repeat(64),workflows:'true'}),/Workflow edits need a plain developer task|Invalid selected task runtime/);
});
