import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runTask} from '../src/remote-run.mjs';
import {runBounded} from '../src/target-check.mjs';

const sha='a'.repeat(40);
const free={name:'Free',cost:{input:0,output:0},tool_call:true,modalities:{input:['text']},limit:{context:200000,output:1000}};
const models={'aaa-free':free,'bbb-free':free,'ccc-free':free,'ddd-free':free};
// The checkout is reduced to one revision number; `passes` says which revisions the target's own tests accept.
function fixture(t,passes){
  const root=mkdtempSync(join(tmpdir(),'oc-repair-')),target=join(root,'target');
  mkdirSync(join(root,'runtime'));mkdirSync(target);
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  writeFileSync(join(root,'runtime','profiles.json'),JSON.stringify({openCodeVersion:'2.5.1'}));
  writeFileSync(join(target,'package.json'),JSON.stringify({scripts:{test:'node --test'}}));
  const state={edit:0,tested:0,head:sha};
  const run=(cmd,args)=>{
    if(cmd==='opencode')return {status:0,stdout:args.includes('--version')?'2.5.1':Object.keys(models).map(id=>'opencode/'+id).join('\n')};
    if(cmd==='npm')return passes.includes(state.tested)?{status:0,stdout:'ok'}:{status:1,stdout:'revision '+state.tested+' broke the build'};
    if(args.includes('rev-parse'))return {status:0,stdout:state.head};
    if(args.includes('apply')){state.tested=0;return {status:0,stdout:''}}
    if(args.includes('--name-status'))return {status:0,stdout:'M\tsrc/a.mjs\n'};
    if(args.includes('diff')){state.tested=state.edit;return {status:0,stdout:state.edit?'diff revision '+state.edit+'\n':''}}
    return {status:0,stdout:''};
  };
  const base={mode:'task',repository:'parsfilo/oc-worker',sha,profile:'developer',model:'auto'};
  return {state,options:{root,target,home:root,run,catalog:async()=>({opencode:{models}}),sinkFactory:()=>({onLine(){}})},
    plain:{...base,prompt:'Fix it'},managed:{...base,prompt:'oc-task-v1:'+'b'.repeat(43)+':Fix it'}};
}
const done={status:0,stdout:'{"type":"text","part":{"text":"done"}}\n',stderr:''};

test('a plain run hands the failure back and delivers the corrected patch',async t=>{
  const f=fixture(t,[0,2]),prompts=[];
  const result=await runTask(f.plain,{...f.options,runModel:async(_c,args,_o,_l,limits)=>{f.state.edit++;prompts.push([args.at(-1),limits]);return done}});
  assert.equal(result.status,'succeeded');assert.equal(result.validation,'passed');
  assert.deepEqual(result.repair,{rounds:1,baseline:'passed'});
  assert.equal(prompts.length,2);assert.match(prompts[1][0],/^Fix it[\s\S]*revision 1 broke the build/);
  assert.ok(prompts[1][1].timeoutMs<=240000);
});
test('a correction that never finishes keeps the earlier patch for review',async t=>{
  const f=fixture(t,[0]);let n=0;
  const result=await runTask(f.plain,{...f.options,runModel:async()=>{f.state.edit++;return n++?{status:124,stdout:'',stderr:''}:done}});
  assert.equal(result.status,'patch_needs_review');assert.equal(result.validation,'failed');assert.equal(result.patchAvailable,true);
  assert.equal(result.patchSha256,(await import('node:crypto')).createHash('sha256').update('diff revision 1\n').digest('hex'));
});
test('a managed run is checked between turns and reports each model it used',async t=>{
  const f=fixture(t,[0,2]);
  const result=await runTask(f.managed,{...f.options,runManaged:async({model,nextModel,followUp})=>{
    assert.equal(model,'opencode/aaa-free');
    assert.equal(nextModel('provider.free-limit'),'opencode/bbb-free');
    f.state.edit=1;assert.match((await followUp()).prompt,/revision 1 broke/);
    f.state.edit=2;assert.equal(await followUp(),null);
    return {status:0,stdout:'',stderr:'',managedOutcome:'succeeded'};
  }});
  assert.equal(result.status,'succeeded');assert.equal(result.model,'opencode/bbb-free');
  assert.deepEqual(result.attempts,[{model:'opencode/aaa-free',status:'provider_limit'},{model:'opencode/bbb-free',status:'succeeded'}]);
});
test('a managed run stops after three models, and never replaces an explicit choice',async t=>{
  const f=fixture(t,[0]);
  const runManaged=async({nextModel})=>{
    const seen=[nextModel('provider.rate-limit'),nextModel('provider.rate-limit'),nextModel('provider.rate-limit')];
    f.seen=seen;return {status:2,stdout:'',stderr:'',managedOutcome:'model_error'};
  };
  const auto=await runTask(f.managed,{...f.options,runManaged});
  assert.deepEqual(f.seen,['opencode/bbb-free','opencode/ccc-free',null]);
  assert.equal(auto.status,'rate_limit');assert.equal(auto.attempts.length,3);
  const fixed=await runTask({...f.managed,model:'opencode/aaa-free'},{...f.options,runManaged});
  assert.deepEqual(f.seen,[null,null,null]);assert.equal(fixed.model,'opencode/aaa-free');
});
test('a managed run whose HEAD moved is refused, not reported as empty',async t=>{
  const f=fixture(t,[0]);
  await assert.rejects(runTask(f.managed,{...f.options,runManaged:async({followUp})=>{
    f.state.edit=1;f.state.head='c'.repeat(40);await followUp().catch(()=>{});return {status:2,stdout:'',managedOutcome:'held'};
  }}),/Target HEAD changed/);
});
test('the check runner keeps the end of the output and stops an overdue run',async()=>{
  const env=process.env,cwd=process.cwd();
  const long=await runBounded(process.execPath,['-e','console.log("x".repeat(200000));console.error("LAST");process.exitCode=3'],{cwd,env,timeout:20000});
  assert.equal(long.status,3);assert.match(long.stdout,/LAST/);assert.ok(long.stdout.length<=65536);
  const slow=await runBounded(process.execPath,['-e','setInterval(()=>{},1000)'],{cwd,env,timeout:500});
  assert.equal(slow.status,124);assert.equal(slow.timedOut,true);
  assert.equal((await runBounded('no-such-command-here',[],{cwd,env,timeout:5000})).status,127);
});
