import {test} from 'node:test';
import assert from 'node:assert/strict';
import {copyFileSync,mkdirSync,mkdtempSync,rmSync,writeFileSync,readFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {verifyTaskRuntime} from '../src/runtime-selection.mjs';
import {execFileSync} from 'node:child_process';
import {prepareProfile} from '../src/bootstrap.mjs';
import {stageProjectSkills} from '../src/project-skills.mjs';
import {verifyProfile} from '../src/profile-verify.mjs';
import {validateTask} from '../src/remote-run.mjs';

const root=resolve('.');
const expected='105c59014a49fb60de96ff04dc94317a1f2ed35d32834b01c8b90d481c002b5c';
const input={worker:'parsfilo/oc-worker',workerSha:'a'.repeat(40),target:'oaslananka/boardreadyops',
 targetSha:'b'.repeat(40),profile:'developer',root};
test('worker digest agrees with the controller canonical manifest and binds actual staged bytes',()=>{
 const checkout=mkdtempSync(join(tmpdir(),'oc-runtime-selection-'));
 try{
  for(const id of ['quality-feedback','repo-assurance']){
   const dir=join(checkout,'.opencode','skills','worker',id);
   mkdirSync(dir,{recursive:true});
   copyFileSync(join(root,'runtime','skills',id,'SKILL.md'),join(dir,'SKILL.md'));
  }
  assert.equal(verifyTaskRuntime(expected,input),expected);
  assert.equal(verifyTaskRuntime(expected,{...input,checkout}),expected);
  writeFileSync(join(checkout,'.opencode','skills','worker','repo-assurance','SKILL.md'),'changed staged skill');
  assert.throws(()=>verifyTaskRuntime(expected,{...input,checkout}),/staged runtime skill/i);
  assert.throws(()=>verifyTaskRuntime(expected,{...input,targetSha:'e'.repeat(40)}),/did not match/);
  assert.throws(()=>verifyTaskRuntime(expected,{...input,workerSha:'f'.repeat(40)}),/did not match/);
  assert.equal(verifyTaskRuntime(undefined,input),undefined);
 }finally{rmSync(checkout,{recursive:true,force:true})}
});
test('a pinned runtime cannot switch mode, profile or quality scope',()=>{
 const x={mode:'task',repository:'oaslananka/boardreadyops',sha:'b'.repeat(40),
 profile:'developer',prompt:'Update public tests',runtimeDigest:expected};
 assert.equal(validateTask(x).runtimeDigest,expected);
 assert.throws(()=>validateTask({...x,runtimeDigest:'x'}),/selected task runtime/);
 assert.throws(()=>validateTask({...x,mode:'bootstrap',prompt:''}),/selected task runtime/);
 assert.throws(()=>validateTask({...x,profile:'ci'}),/selected task runtime/);
});

test('reviewed design skill is injected in the actual project instruction set without increasing worker rights',()=>{
 const base=mkdtempSync(join(tmpdir(),'oc-runtime-stage-'));
 try{
  const digest='8c34e1314ab90898ebb816539f1145e74a000958401c871cd9406b519e1e74b1';
  const wants=['quality-feedback','repo-assurance','web-design-guidelines'];
  const home=join(base,'home'),checkout=join(base,'target');
  mkdirSync(checkout);
  execFileSync('git',['-C',checkout,'init','--quiet']);
  const env={...process.env,OC_RUNTIME_DIGEST:digest,GITHUB_REPOSITORY:input.worker,
    GITHUB_SHA:input.workerSha,OC_TARGET_REPO:input.target,OC_TARGET_SHA:input.targetSha};
  const prepared=prepareProfile(input.profile,{home,root,env,execute:()=>true});
  assert.deepEqual(prepared.skills,wants);
  assert.deepEqual(prepared.tools,['git','node']);
  assert.deepEqual(prepared.mcpConfigured,[]);
  const staged=stageProjectSkills(input.profile,{home,root,target:checkout,env});
  assert.match(staged.registeredPaths[2],/web-design-guidelines/);
  assert.equal(verifyTaskRuntime(digest,{...input,checkout,home}),digest);
  const project=join(checkout,'.opencode','opencode.json');
  const global=join(home,'.config','opencode','opencode.json');
  const info=path=>JSON.parse(readFileSync(path,'utf8'));
  assert.match(info(project).instructions[2],/web-design-guidelines/);
  assert.deepEqual(info(project).permissions,info(global).permissions);
  assert.equal(existsSync(join(checkout,'.opencode','skills','worker','product-acceptance')),false);
  const run=(_exe,args)=>({status:0,stdout:JSON.stringify(args.includes('skill.list')
    ? wants.map(id=>({id}))
    : [project,global].map(path=>({type:'document',path,info:info(path)})))});
  const report=verifyProfile(input.profile,{home,root,cwd:checkout,env,run});
  assert.equal(report.runtimeRegistrationVerified,true);
  writeFileSync(project,JSON.stringify({...info(project),instructions:info(project).instructions.slice(0,2)}));
  assert.equal(verifyProfile(input.profile,{home,root,cwd:checkout,env,run}).runtimeRegistrationVerified,false);
  assert.equal(execFileSync('git',['-C',checkout,'status','--porcelain'],{encoding:'utf8'}),'');
  writeFileSync(join(home,'.config','opencode','skills','web-design-guidelines','SKILL.md'),'tampered');
  assert.throws(()=>verifyTaskRuntime(digest,{...input,checkout,home}),/installed runtime skill/i);
 }finally{rmSync(base,{recursive:true,force:true})}
});
