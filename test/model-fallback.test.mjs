import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runTask,selectModel,canRetryModel} from '../src/remote-run.mjs';
const sha='a'.repeat(40);
const model={name:'Free',cost:{input:0,output:0},tool_call:true,modalities:{input:['text']},limit:{context:200000,output:1000}};
const models={'aaa-free':model,'bbb-free':model,'ccc-free':model,'ddd-free':model};
function fixture({requested='auto',scoped=false,limitCount=1,dirtyAfterFirst=false,producePatch=true}={}){
 const root=mkdtempSync(join(tmpdir(),'oc-fallback-'));
 const target=join(root,'target');mkdirSync(join(root,'runtime'));mkdirSync(target);
 writeFileSync(join(root,'runtime','profiles.json'),JSON.stringify({openCodeVersion:'2.5.1'}));
 writeFileSync(join(target,'package.json'),JSON.stringify({scripts:{test:'node --test'}}));
 const modelCalls=[];
 let dirty=false;
 const run=(cmd,args)=>{
   if(cmd==='opencode' && args.includes('--version'))return {status:0,stdout:'opencode v2.5.1'};
   if(cmd==='opencode' && args.includes('models'))return {status:0,stdout:Object.keys(models).map(id=>'opencode/'+id).join('\n')};
   if(cmd==='git' && args.includes('rev-parse'))return {status:0,stdout:sha};
   if(cmd==='git' && args.includes('status'))return {status:0,stdout:dirty?' M test/a.test.mjs':''};
   if(cmd==='git' && args.includes('add'))return {status:0,stdout:''};
   if(cmd==='git' && args.includes('diff'))return {status:0,stdout:producePatch?'diff --git a/test/a.test.mjs b/test/a.test.mjs\n+test("x",()=>{});\n':''};
   if(cmd==='npm' && args.includes('test'))return {status:0,stdout:'pass'};
   throw new Error('Unexpected command '+cmd);
 };
 const options={root,target,home:root,run,catalog:async()=>({opencode:{models}}),
  runModel:async(_cmd,args)=>{
    modelCalls.push(args[args.indexOf('--model')+1]);
    if(dirtyAfterFirst)dirty=true;
    if(scoped&&modelCalls.length<=limitCount)return {status:1,stderr:'',stdout:JSON.stringify({
      type:'error',error:{scope:'model',name:'ModelRateLimitError',code:'model_rate_limit_exceeded',model:modelCalls.at(-1)}})};
    return modelCalls.length<=limitCount?{status:1,stderr:'provider.free-limit',stdout:''}:
      {status:0,stdout:'{"type":"text","part":{"text":"done"}}\n',stderr:''};
  },sinkFactory:()=>({onLine(){}})};
 const task={mode:'task',repository:'parsfilo/oc-worker',sha,profile:'developer',prompt:'Add regression test',model:requested};
 return {options,task,modelCalls,cleanup(){rmSync(root,{recursive:true,force:true});}};
}
test('auto model selection falls back once on a scoped model error with no output',async()=>{
 const f=fixture({limitCount:1,scoped:true});
 try{
  const result=await runTask(f.task,f.options);
  assert.equal(result.status,'succeeded');assert.equal(result.patchAvailable,true);
  assert.deepEqual(f.modelCalls,['opencode/aaa-free','opencode/bbb-free']);
  assert.equal(result.attempts.length,2);
  assert.equal(result.attempts[0].status,'rate_limit');
 }finally{f.cleanup();}
});
test('explicit model is not changed',async()=>{
 const f=fixture({requested:'opencode/aaa-free',limitCount:4,producePatch:false});
 try{
  const result=await runTask(f.task,f.options);
  assert.equal(result.status,'provider_limit');assert.deepEqual(f.modelCalls,['opencode/aaa-free']);
 }finally{f.cleanup();}
});
test('a partially edited checkout stops fallback and preserves patch',async()=>{
 const f=fixture({dirtyAfterFirst:true,scoped:true,limitCount:4});
 try{
  const result=await runTask(f.task,f.options);
  assert.equal(result.status,'patch_needs_review');
  assert.equal(result.patchAvailable,true);assert.equal(f.modelCalls.length,1);
 }finally{f.cleanup();}
});
test('automatic fallback never exceeds three attempts',async()=>{
 const f=fixture({scoped:true,limitCount:4,producePatch:false});
 try{
  const result=await runTask(f.task,f.options);
  assert.equal(result.status,'rate_limit');assert.equal(result.attempts.length,3);
  assert.equal(f.modelCalls.length,3);
 }finally{f.cleanup();}
});
test('excluded model cannot be auto-selected again',()=>{
 assert.equal(selectModel({opencode:{models}},Object.keys(models).map(x=>'opencode/'+x),'auto',false,['opencode/aaa-free']),'opencode/bbb-free');
});

test('auto stops immediately at a provider limit even with several eligible models',async()=>{
 const f=fixture({producePatch:false});
 try{
   const result=await runTask(f.task,f.options);
   assert.equal(result.status,'provider_limit');
   assert.deepEqual(f.modelCalls,['opencode/aaa-free']);
 }finally{f.cleanup()}
});
test('fallback requires one matching, clearly scoped rejection before any output',()=>{
 const model='opencode/aaa-free';
 const event={type:'error',error:{scope:'model',model,name:'ModelNotFoundError',code:'model_not_found'}};
 const run={status:1,stdout:JSON.stringify(event)};
 assert.equal(canRetryModel(run,model),true);
 for(const diff of [{scope:'account'},{model:'opencode/other'},{code:'429'},{message:'Free usage limit reached'}])
   assert.equal(canRetryModel({...run,stdout:JSON.stringify({...event,error:{...event.error,...diff}})},model),false);
 for(const extra of ['bad json',run.stdout,'{"type":"text"}','{"type":"tool_use"}'])
   assert.equal(canRetryModel({...run,stdout:extra+'\\n'+run.stdout},model),false);
 for(const failure of [{status:124},{status:0},{stderr:'HTTP 429'},{stdout:'{"type":"error","error":"429"}'}])
   assert.equal(canRetryModel({...run,...failure},model),false);
});
