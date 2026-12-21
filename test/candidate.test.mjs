import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,mkdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createCandidate,repairLimits} from '../src/candidate.mjs';

const git=(cwd,...args)=>execFileSync('git',['-C',cwd,'-c','user.name=t','-c','user.email=t@example.invalid',...args],{encoding:'utf8'});
const run=(command,args,options={})=>spawnSync(command,args,{encoding:'utf8',...options});
// A real checkout. The fake check runner reads the copy it is given, so it reports what a test run would see.
function fixture(t,{base='ok',verdict,clock}={}){
  const root=mkdtempSync(join(tmpdir(),'oc-candidate-')),target=join(root,'target'),output=join(root,'output');
  mkdirSync(target);mkdirSync(output);
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  git(target,'init','--quiet');git(target,'config','core.autocrlf','false');
  writeFileSync(join(target,'package.json'),JSON.stringify({scripts:{test:'node --test'}}));
  writeFileSync(join(target,'a.txt'),base+'\n');writeFileSync(join(target,'README.md'),'x\n');
  git(target,'add','.');git(target,'commit','--quiet','-m','base');
  const sha=git(target,'rev-parse','HEAD').trim(),checks=[];
  const time={value:0};
  const runCheck=async(command,args,options)=>{
    assert.notEqual(options.cwd,target,'the check must not run in the model checkout');
    const seen=readFileSync(join(options.cwd,'a.txt'),'utf8').trim();
    checks.push(seen);time.value+=clock??1000;
    writeFileSync(join(options.cwd,'coverage.out'),'left by the test run');
    const status=verdict(seen);
    return {status,stdout:status?'\u001b[31mnot ok 1 - expected good, saw '+seen+'\u001b[0m\n':'ok\n',stderr:''};
  };
  const candidate=createCandidate({root,target,output,sha,run,runCheck,now:()=>time.value});
  return {root,target,output,candidate,checks,time,edit:text=>writeFileSync(join(target,'a.txt'),text+'\n')};
}
const goodOnly=seen=>['ok','good'].includes(seen)?0:1;

test('a rejected edit returns the test output to the model, and the corrected edit is the one kept',async t=>{
  const f=fixture(t,{verdict:goodOnly});
  f.edit('bad');await f.candidate.verify(true);
  assert.equal(f.candidate.validation,'failed');
  const next=await f.candidate.followUp();
  assert.match(next.prompt,/not ok 1 - expected good, saw bad/);
  assert.doesNotMatch(next.prompt,/\u001b/);
  assert.match(next.prompt,/Do not delete, skip or weaken tests/);
  assert.ok(next.timeoutMs>=repairLimits.minTurnMs&&next.timeoutMs<=repairLimits.maxTurnMs);
  assert.deepEqual(f.checks,['bad','ok'],'the unchanged code is tested once before asking for a correction');
  f.edit('good');await f.candidate.verify(true);
  assert.equal(f.candidate.validation,'passed');
  assert.equal(await f.candidate.followUp(),null);
  assert.match(readFileSync(join(f.output,'patch.diff'),'utf8'),/\+good/);
  assert.equal(existsSync(join(f.target,'coverage.out')),false);
  assert.doesNotMatch(f.candidate.patch,/coverage/);
  assert.deepEqual(f.candidate.repair,{rounds:1,baseline:'passed'});
});
test('tests that already fail without the edit are not handed to the model',async t=>{
  const f=fixture(t,{verdict:()=>1});
  f.edit('bad');await f.candidate.verify(true);
  assert.equal(await f.candidate.followUp(),null);
  assert.deepEqual(f.candidate.repair,{rounds:0,baseline:'failed'});
  assert.equal(f.candidate.validation,'failed');
});
test('corrections stop after two rounds',async t=>{
  const f=fixture(t,{verdict:goodOnly});
  f.edit('bad1');await f.candidate.verify(true);assert.ok(await f.candidate.followUp());
  f.edit('bad2');await f.candidate.verify(true);assert.ok(await f.candidate.followUp());
  f.edit('bad3');await f.candidate.verify(true);assert.equal(await f.candidate.followUp(),null);
  assert.equal(f.candidate.repair.rounds,2);
  assert.match(f.candidate.patch,/bad3/);
});
test('a round that changes nothing is not tested again and ends the loop',async t=>{
  const f=fixture(t,{verdict:goodOnly});
  f.edit('bad');await f.candidate.verify(true);await f.candidate.followUp();
  const before=f.checks.length;
  await f.candidate.verify(true);
  assert.equal(f.checks.length,before);
  assert.equal(await f.candidate.followUp(),null);
});
test('undoing the whole edit keeps the last real patch',async t=>{
  const f=fixture(t,{verdict:goodOnly});
  f.edit('bad');await f.candidate.verify(true);await f.candidate.followUp();
  f.edit('ok');await f.candidate.verify(true);
  assert.match(f.candidate.patch,/\+bad/);assert.equal(f.candidate.validation,'failed');
  assert.equal(await f.candidate.followUp(),null);
});
test('no correction starts when the job would run out of time',async t=>{
  const f=fixture(t,{verdict:goodOnly,clock:repairLimits.budgetMs/2});
  f.edit('bad');await f.candidate.verify(true);
  assert.equal(await f.candidate.followUp(),null);
  assert.deepEqual(f.checks,['bad']);
});
test('documentation is still not tested, and an unchanged checkout has no patch',async t=>{
  const f=fixture(t,{verdict:()=>1});
  await f.candidate.verify(true);assert.equal(f.candidate.patch,'');
  writeFileSync(join(f.target,'README.md'),'y\n');await f.candidate.verify(true);
  assert.equal(f.candidate.validation,'docs_only');assert.deepEqual(f.checks,[]);
  assert.equal(await f.candidate.followUp(),null);
});
test('an interrupted edit is checked but never sent back for correction',async t=>{
  const f=fixture(t,{verdict:goodOnly});
  f.edit('bad');await f.candidate.verify(false);
  assert.equal(f.candidate.validation,'failed');
  assert.equal(await f.candidate.followUp(),null);
});
test('a moved HEAD is refused',async t=>{
  const f=fixture(t,{verdict:goodOnly});
  f.edit('bad');git(f.target,'commit','--quiet','-am','sneaky');
  await assert.rejects(f.candidate.verify(true),/Target HEAD changed/);
});
