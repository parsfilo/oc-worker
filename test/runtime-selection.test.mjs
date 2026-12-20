import {test} from 'node:test';
import assert from 'node:assert/strict';
import {copyFileSync,mkdirSync,mkdtempSync,rmSync,writeFileSync,readFileSync,existsSync,cpSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';
import {join,resolve} from 'node:path';
import {verifyTaskRuntime} from '../src/runtime-selection.mjs';
import {execFileSync} from 'node:child_process';
import {prepareProfile} from '../src/bootstrap.mjs';
import {stageProjectSkills} from '../src/project-skills.mjs';
import {verifyProfile} from '../src/profile-verify.mjs';
import {validateTask,runTask} from '../src/remote-run.mjs';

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

test('review uses read-only OpenCode plan, pinned MCP and native plugin, no patch or publication',async()=>{
 const base=mkdtempSync(join(tmpdir(),'oc-runtime-review-'));
 const original={GITHUB_REPOSITORY:process.env.GITHUB_REPOSITORY,GITHUB_SHA:process.env.GITHUB_SHA};
 try{
  Object.assign(process.env,{GITHUB_REPOSITORY:input.worker,GITHUB_SHA:input.workerSha});
  const digest='bbf4883dadd393a94600cf88fa9e5ffceadc6de508103137e544dfc7134a00a3';
  const home=join(base,'home'),checkout=join(base,'target'),workerRoot=join(base,'worker');
  for(const dir of [checkout,workerRoot])mkdirSync(dir);
  cpSync(join(root,'runtime'),join(workerRoot,'runtime'),{recursive:true});
  execFileSync('git',['-C',checkout,'init','--quiet']);
  const env={...process.env,OC_RUNTIME_DIGEST:digest,OC_TARGET_REPO:input.target,OC_TARGET_SHA:input.targetSha};
  const prepared=prepareProfile('review',{home,root:workerRoot,env,execute:()=>true});
  assert.deepEqual(prepared.tools,['git']);assert.deepEqual(prepared.mcpConfigured,['repo-scope']);
  mkdirSync(join(checkout,'.opencode','plugins'),{recursive:true});
  assert.throws(()=>stageProjectSkills('review',{home,root:workerRoot,target:checkout,env}),/Repository OpenCode config/);
  rmSync(join(checkout,'.opencode'),{recursive:true});
  stageProjectSkills('review',{home,root:workerRoot,target:checkout,env});
  const project=join(checkout,'.opencode','opencode.json'), global=join(home,'.config','opencode','opencode.json');
  const info=path=>JSON.parse(readFileSync(path,'utf8'));
  assert(!info(project).permissions.some(x=>x.effect==='allow'&&['edit','shell','write'].includes(x.action)));
  const command=info(project).mcp.servers['repo-scope'].command;
  const requests=['initialize','tools/list','tools/call','tools/call'].map((method,id)=>({jsonrpc:'2.0',id,method,
    ...(id>=2?{params:{name:'current',arguments:id===2?{}:{otherRepo:'somewhere/else'}}}:{})}));
  const [init,list,call,escape]=execFileSync(command[0],command.slice(1),{encoding:'utf8',env:{},
    input:requests.map(x=>JSON.stringify(x)).join('\n')+'\n'}).trim().split('\n').map(x=>JSON.parse(x));
  assert.equal(init.result.serverInfo.name,'repo-scope');
  assert.deepEqual(list.result.tools.map(x=>x.name),['current']);
  assert.equal(call.result.structuredContent.revision,input.targetSha);
  assert.equal(call.result.structuredContent.repositoryWrites,'denied');
  assert.equal(escape.error.code,-32602);
  const plugin=join(home,'.config','opencode','plugins','review-checklist','index.ts');
  const {default:definition}=await import(pathToFileURL(plugin).href);
  const event={system:[]};
  await definition.setup({session:{hook:(name,handler)=>{assert.equal(name,'context');handler(event)}}});
  assert.match(event.system[0].text,/Separate assumptions from confirmed evidence/);
  const run=(_exe,args)=>({status:0,stdout:args.includes('plugin')?'ID  VERSION SOURCE\nreview-checklist   local  '+join(plugin,'..'):
    args.includes('mcp')?'repo-scope connected':
    JSON.stringify(args.includes('skill.list')?prepared.skills.map(id=>({id})):[project,global].map(path=>({type:'document',path,info:info(path)})))});
  const report=verifyProfile('review',{home,root:workerRoot,cwd:checkout,env,run});
  assert.equal(report.runtimeRegistrationVerified,true);
  assert.deepEqual(report.loadedPlugins,['review-checklist']);
  mkdirSync(join(workerRoot,'output'));
  writeFileSync(join(workerRoot,'output','profile-check.json'),JSON.stringify(report));
  let ran=false;
  const task={mode:'task',profile:'review',repository:input.target,sha:input.targetSha,prompt:'Review public docs',runtimeDigest:digest,model:'opencode/test-free'};
  const options={root:workerRoot,target:checkout,home,
    catalog:async()=>({opencode:{models:{'test-free':{status:'stable',tool_call:true,modalities:{input:['text']},
      cost:{input:0,output:0},limit:{context:100,output:100}}}}}),
    run:(_exe,args)=>({status:0,stdout:args.includes('--version')?'2.5.1':args.includes('rev-parse')?input.targetSha:args.includes('models')?'opencode/test-free':''}),
    runModel:async(_exe,cmd)=>{ran=true;assert.equal(cmd[cmd.indexOf('--agent')+1],'plan');assert(!cmd.includes('--auto'));
      return {status:0,stdout:JSON.stringify({type:'text',part:{text:'README.md: Missing install instructions.'}})}}
  };
  const result=await runTask(task,options);
  assert.equal(ran,true);assert.equal(result.status,'review_completed');assert.equal(result.patchAvailable,false);
  assert.equal(result.review,'README.md: Missing install instructions.');
  assert.equal(existsSync(join(workerRoot,'output','patch.diff')),false);
  let checks=0;
  await assert.rejects(runTask(task,{...options,run:(exe,args)=>
    args.includes('--porcelain')&&++checks===2?{status:0,stdout:' M README.md'}:options.run(exe,args)}),/Read-only review altered/);
  writeFileSync(plugin,'tampered');
  ran=false;
  await assert.rejects(runTask(task,options),/Installed runtime plugin did not match/);
  assert.equal(ran,false);
 }finally{
  for(const [key,value] of Object.entries(original))if(value===undefined)delete process.env[key];else process.env[key]=value;
  rmSync(base,{recursive:true,force:true});
 }
});

test('attested maintenance keeps managed steering with reviewed skills, plugin and MCP',async()=>{
 const base=mkdtempSync(join(tmpdir(),'oc-runtime-maintenance-'));
 const original={GITHUB_REPOSITORY:process.env.GITHUB_REPOSITORY,GITHUB_SHA:process.env.GITHUB_SHA};
 try{
  Object.assign(process.env,{GITHUB_REPOSITORY:input.worker,GITHUB_SHA:input.workerSha});
  const digest='490e5c116f411d83e7538128603a4d7d2e06ccde3492b026cfa632f7226c936a';
  const home=join(base,'home'),checkout=join(base,'target'),workerRoot=join(base,'worker');
  for(const dir of [checkout,workerRoot])mkdirSync(dir);
  cpSync(join(root,'runtime'),join(workerRoot,'runtime'),{recursive:true});
  execFileSync('git',['-C',checkout,'init','--quiet']);
  const env={...process.env,OC_RUNTIME_DIGEST:digest,OC_TARGET_REPO:input.target,OC_TARGET_SHA:input.targetSha};
  const prepared=prepareProfile('maintenance',{home,root:workerRoot,env,execute:()=>true});
  assert.deepEqual(prepared.tools,['git','node']);assert.deepEqual(prepared.mcpConfigured,['repo-scope']);
  stageProjectSkills('maintenance',{home,root:workerRoot,target:checkout,env});
  mkdirSync(join(workerRoot,'output'));
  writeFileSync(join(workerRoot,'output','profile-check.json'),JSON.stringify({
    version:1, profile:'maintenance', policyVersion:1,rulesVerified:true,runtimeRegistrationVerified:true, warnings:[],
    connectedMcp:['repo-scope'],loadedPlugins:['review-checklist'],discoveredSkills:prepared.skills,installedSkillIds:prepared.skills
  }));
  const task={mode:'task',profile:'maintenance',repository:input.target,sha:input.targetSha,prompt:'oc-task-v1:'+'a'.repeat(43)+':Edit public docs',runtimeDigest:digest,model:'opencode/test-free'};
  assert.throws(()=>validateTask({...task,runtimeDigest:''}),/attested runtime/);
  let managed=false;
  const result=await runTask(task,{root:workerRoot,target:checkout,home,
    catalog:async()=>({opencode:{models:{'test-free':{status:'stable',tool_call:true,modalities:{input:['text']},
      cost:{input:0,output:0},limit:{context:100,output:100}}}}}),
    run:(_exe,args)=>({status:0,stdout:args.includes('--version')?'2.5.1':args.includes('rev-parse')?input.targetSha:args.includes('models')?'opencode/test-free':''}),
    runModel:async()=>{throw Error('must use managed entrypoint')},
    runManaged:async({peer,approved,env:runtimeEnv,verifyRuntime})=>{
      managed=true;
      assert.equal(peer,'a'.repeat(43));
      assert.equal(runtimeEnv.HOME,home);
      assert.equal(typeof verifyRuntime,'function');
      assert.match(approved,/Edit files directly.+repo-scope/);
      return {status:0,stdout:''};
    }
  });
  assert.equal(managed,true);
  assert.equal(result.status,'no_changes');
  assert.equal(result.runtimeDigest,digest);
 }finally{
  for(const [key,value] of Object.entries(original))if(value===undefined)delete process.env[key];else process.env[key]=value;
  rmSync(base,{recursive:true,force:true});
 }
});
