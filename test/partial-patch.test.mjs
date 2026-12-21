import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,mkdirSync,writeFileSync,readFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {runTask} from '../src/remote-run.mjs';
const sha='a'.repeat(40);
const model={name:'Test free model',cost:{input:0,output:0},tool_call:true,modalities:{input:['text']},limit:{context:200000,output:1000}};
const task={mode:'task',profile:'developer',repository:'parsfilo/oc-worker',
  sha,prompt:'Add one focused regression test',model:'opencode/model-free'};
function fixture({modelError='provider.free-limit',testCode=0,changes='diff --git a/test/a.mjs b/test/a.mjs\n+test("x",()=>{});\n',dirty=false,actualSha=sha,names='',manifest=true}={}){
  const root=mkdtempSync(join(tmpdir(),'oc-partial-patch-'));
  const target=join(root,'target');
  mkdirSync(join(root,'runtime'));mkdirSync(target);
  writeFileSync(join(root,'runtime','profiles.json'),JSON.stringify({openCodeVersion:'2.5.1'}));
  if(manifest)writeFileSync(join(target,'package.json'),JSON.stringify({scripts:{test:'node --test'}}));
  const commands=[];
  const run=(cmd,args)=>{
    commands.push([cmd,...args]);
    if(cmd==='opencode' && args.includes('--version'))return {status:0,stdout:'opencode v2.5.1'};
    if(cmd==='opencode' && args.includes('models'))return {status:0,stdout:'opencode/model-free\n'};
    if(cmd==='git' && args.includes('rev-parse'))return {status:0,stdout:actualSha+'\n'};
    if(cmd==='git' && args.includes('status'))return {status:0,stdout:dirty?' M test/a.mjs\n':''};
    if(cmd==='git' && args.includes('add'))return {status:0,stdout:''};
    if(cmd==='git' && args.includes('--name-status'))return {status:0,stdout:names};
    if(cmd==='git' && args.includes('diff'))return {status:0,stdout:changes};
    // The unedited code cannot be rebuilt from this stand-in, so no correction round starts.
    if(cmd==='git' && args.includes('apply'))return {status:1,stdout:''};
    if(cmd==='npm' && args[0]==='test')return {status:testCode,stdout:''};
    throw new Error('Unexpected command '+cmd+' '+args.join(' '));
  };
  const options={root,target,home:root,run,catalog:async()=>({opencode:{models:{'model-free':model}}}),
    runModel:async()=>modelError?{status:1,stdout:'',stderr:modelError}:{status:0,stdout:'{"type":"text","part":{"text":"done"}}\n',stderr:''},
    sinkFactory:()=>({onLine(){}})};
  return {root,options,commands,cleanup(){rmSync(root,{recursive:true,force:true});}};
}
test('preserves an AI-generated partial patch after provider limit',async()=>{
  const f=fixture();
  try{
    const result=await runTask(task,f.options);
    assert.equal(result.status,'patch_needs_review');
    assert.equal(result.modelOutcome,'provider_limit');
    assert.equal(result.patchAvailable,true);
    assert.equal(result.validation,'passed');
    const bytes=readFileSync(join(f.root,'output','patch.diff'),'utf8');
    assert.equal(result.patchSha256,createHash('sha256').update(bytes).digest('hex'));
    assert.ok(f.commands.some(cmd=>cmd[0]==='npm'&&cmd[1]==='test'));
  }finally{f.cleanup();}
});
test('provider limit without changes remains an incomplete task',async()=>{
  const f=fixture({changes:''});
  try{
    const result=await runTask(task,f.options);
    assert.equal(result.status,'provider_limit');assert.equal(result.patchAvailable,false);
    assert.ok(!existsSync(join(f.root,'output','patch.diff')));
  }finally{f.cleanup();}
});
test('even a successful model must pass independent tests',async()=>{
  const f=fixture({modelError:'',testCode:1});
  try{
    const result=await runTask(task,f.options);
    assert.equal(result.status,'patch_needs_review');
    assert.equal(result.validation,'failed');
    assert.equal(result.patchAvailable,true);
  }finally{f.cleanup();}
});
test('a completed documentation-only change skips the target suite and stays succeeded',async()=>{
  const f=fixture({modelError:'',testCode:1,names:'M\tdocs/compatibility.yaml\nM\tdocs/support-matrix.md\n',
    changes:'diff --git a/docs/support-matrix.md b/docs/support-matrix.md\n+x\n'});
  try{
    const result=await runTask(task,f.options);
    assert.equal(result.status,'succeeded');assert.equal(result.validation,'docs_only');assert.equal(result.patchAvailable,true);
    assert.ok(!f.commands.some(cmd=>cmd[0]==='npm'&&cmd[1]==='test'));
  }finally{f.cleanup();}
});
test('documentation edits from an interrupted model or mixed with source are still tested',async()=>{
  const partial=fixture({names:'M\tREADME.md\n',testCode:0});
  const mixed=fixture({modelError:'',testCode:1,names:'M\tREADME.md\nM\tsrc/a.js\n'});
  try{
    const a=await runTask(task,partial.options);
    assert.equal(a.status,'patch_needs_review');assert.equal(a.validation,'passed');
    assert.ok(partial.commands.some(cmd=>cmd[0]==='npm'&&cmd[1]==='test'));
    const b=await runTask(task,mixed.options);
    assert.equal(b.status,'patch_needs_review');assert.equal(b.validation,'failed');
  }finally{partial.cleanup();mixed.cleanup();}
});
test('a changed HEAD is rejected before model execution',async()=>{
  const f=fixture({actualSha:'b'.repeat(40)});
  try{
    await assert.rejects(runTask(task,f.options),/start clean at exact SHA/);
    assert.ok(!f.commands.some(cmd=>cmd[0]==='opencode'&&cmd[1]==='run'));
  }finally{f.cleanup();}
});
test('existing checkout edits are rejected before model execution',async()=>{
  const f=fixture({dirty:true});
  try{await assert.rejects(runTask(task,f.options),/start clean at exact SHA/);}
  finally{f.cleanup();}
});

test('an UI task cannot run without verified MCP server evidence',async()=>{
 const f=fixture();
 try{
  await assert.rejects(runTask({...task,profile:'ui'},f.options),/MCP profile evidence missing/);
 }finally{f.cleanup();}
});
test('a completed change in a repository without a root package.json stays succeeded and is not tested here',async()=>{
  const f=fixture({modelError:'',manifest:false,names:'M\tbuild.gradle.kts\n',
    changes:'diff --git a/build.gradle.kts b/build.gradle.kts\n+x\n'});
  try{
    const result=await runTask(task,f.options);
    assert.equal(result.status,'succeeded');assert.equal(result.validation,'no_package_json');assert.equal(result.patchAvailable,true);
    assert.ok(!f.commands.some(cmd=>cmd[0]==='npm'));
  }finally{f.cleanup();}
});
test('an interrupted model without a root package.json still needs review',async()=>{
  const f=fixture({manifest:false,names:'M\tbuild.gradle.kts\n',changes:'diff --git a/build.gradle.kts b/build.gradle.kts\n+x\n'});
  try{
    const result=await runTask(task,f.options);
    assert.equal(result.status,'patch_needs_review');assert.equal(result.validation,'no_package_json');
  }finally{f.cleanup();}
});
