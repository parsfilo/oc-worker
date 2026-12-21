import test from 'node:test';
import assert from 'node:assert/strict';
import {prepareValidationPlan,runIndependentValidation,verifyValidationReceipt} from '../src/target-validation.mjs';
const h='a'.repeat(40),b='b'.repeat(40),tree='c'.repeat(40),d='d'.repeat(64);
function fixture(policy='npm-ci-test'){
 const scope={repository:'oaslananka/example',repositoryId:123,account:'oaslananka',number:42,
  headSha:h,baseBranch:'main',paths:['src/a.ts'],sonar:null,codacy:true};
 const authorization={version:1,scope,baseSha:b,headBranch:'fix/quality',validationPolicy:policy,
  dispatch:{runId:11,workflowSha:h,key:'repair-'+'e'.repeat(32)}};
 const candidate={version:1,state:'pending_independent_validation',repository:scope.repository,
  repositoryId:123,number:42,headSha:h,baseSha:b,headBranch:'fix/quality',tree,patchSha256:d,
  changedPaths:['src/a.ts'],validationPolicy:policy,runId:11,publishable:false};
 const independentRun={workflowSha:b,key:'validate-'+'f'.repeat(32)};
 const files=(policy==='pnpm-frozen-test'?['package.json','pnpm-lock.yaml','test/a.test.mjs']:
  policy!=='python-unittest'?['package.json','package-lock.json','test/a.test.mjs']:['tests/test_a.py'])
  .map(path=>({path,sha256:d}));
 const contract={files,minimumTests:2};
 const args={authorization,candidate,independentRun,contract};
 const plan=prepareValidationPlan(args);
 const observe=()=>({tree,files});
 const run={databaseId:12,workflowName:'Independent target validation',displayTitle:'Independent validation '+independentRun.key,
  headSha:b,event:'workflow_dispatch',attempt:1,status:'completed',conclusion:'success',
  url:'https://github.com/parsfilo/oc-worker/actions/runs/12',jobs:[{name:'validate',status:'completed',conclusion:'success'}]};
 return {args,plan,observe,run};
}
const tap='# tests 2\n# pass 2\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n';
const ok=stdout=>({exitCode:0,timedOut:false,stdout,stderr:''});
test('approved npm policy executes only fixed commands and binds successful independent evidence',async()=>{
 const f=fixture();const calls=[];
 const receipt=await runIndependentValidation(f.plan,{runId:12,observe:f.observe,execute:s=>{calls.push(s);return ok(s.id==='test'?tap:'');}});
 assert.deepEqual(calls.map(x=>[x.command,...x.args]),[
  ['npm','ci','--offline','--ignore-scripts','--no-audit','--no-fund'],['npm','--offline','--ignore-scripts','test']]);
 assert.equal(receipt.testCount,2);assert.equal(receipt.state,'independent_tests_passed');assert.equal(receipt.publishable,false);
 const v=verifyValidationReceipt(f.plan,{expectedRunId:12,run:f.run,receipt});
 assert.equal(v.state,'independent_validation_verified');assert.equal(v.tree,tree);assert.equal(v.publishable,false);
});
test('standard Python unittest policy requires nonzero successful test count',async()=>{
 const f=fixture('python-unittest');
 const receipt=await runIndependentValidation(f.plan,{runId:12,observe:f.observe,execute:s=>{
  assert.deepEqual([s.command,...s.args],['python3','-B','-m','unittest','discover','-s','tests','-p','test_*.py']);
  return {exitCode:0,timedOut:false,stdout:'',stderr:'..\nRan 2 tests in 0.001s\n\nOK\n'};
 }});
 assert.equal(receipt.state,'independent_tests_passed');
 assert.equal(verifyValidationReceipt(f.plan,{expectedRunId:12,run:f.run,receipt}).testCount,2);
});
test('rejects wrong candidate scope, same model run, unapproved contracts and policy drift',()=>{
 const f=fixture(),a=f.args;
 for(const change of [{tree:'bad'},{headSha:b},{baseSha:h},{repositoryId:124},{publishable:true},{changedPaths:['src/x.ts']},{validationPolicy:'python-unittest'}])
  assert.throws(()=>prepareValidationPlan({...a,candidate:{...a.candidate,...change}}));
 assert.throws(()=>prepareValidationPlan({...a,independentRun:{...a.independentRun,key:'wrong'}}));
 for(const files of [[],[{path:'package.json',sha256:d}],a.contract.files.concat({path:'src/a.ts',sha256:d}),a.contract.files.concat({path:'PACKAGE.JSON',sha256:d})])
  assert.throws(()=>prepareValidationPlan({...a,contract:{...a.contract,files}}));
 assert.throws(()=>prepareValidationPlan({...a,contract:{...a.contract,minimumTests:0}}));
});
test('stale tree or contract stops before or after executing the next command',async()=>{
 const f=fixture();let calls=0;
 const execute=()=>{calls++;return ok(tap);};
 for(const observe of [()=>({...f.observe(),tree:b}),()=>({...f.observe(),files:[]})]){
  const v=await runIndependentValidation(f.plan,{runId:12,observe,execute});
  assert.equal(v.state,'tree_or_contract_changed');assert.equal(calls,0);
 }
 let observations=0;
 const v=await runIndependentValidation(f.plan,{runId:12,observe:()=>++observations===2?{...f.observe(),tree:b}:f.observe(),execute});
 assert.equal(v.state,'tree_or_contract_changed');assert.equal(calls,1);
});
test('failure, timeout, missing status and skipped or empty tests never pass',async()=>{
 const f=fixture();
 for(const [out,state] of [
  [{exitCode:1,timedOut:false},'tests_failed'],[{exitCode:1,timedOut:true},'tests_failed'],
  [{},'execution_unverified'],[ok('no tests'),'test_evidence_unverified'],
  [ok(tap.replace('# skipped 0','# skipped 1')),'test_evidence_unverified'],
  [ok(tap.replace('# tests 2','# tests 0')),'test_evidence_unverified'],
  [ok(tap+tap),'test_evidence_unverified']]){
  const v=await runIndependentValidation(f.plan,{runId:12,observe:f.observe,execute:s=>s.id==='install'?ok(''):out});
  assert.equal(v.state,state);assert.equal(v.publishable,false);
 }
 const p=fixture('python-unittest');
 for(const stdout of ['Ran 0 tests in 0.001s\nOK\n','Ran 2 tests in 0.001s\nOK (skipped=2)\n']){
  assert.equal((await runIndependentValidation(p.plan,{runId:12,observe:p.observe,execute:()=>ok(stdout)})).state,'test_evidence_unverified');
 }
});
test('tampered plan, stale receipt, wrong workflow and incomplete jobs are rejected',async()=>{
 const f=fixture();
 const receipt=await runIndependentValidation(f.plan,{runId:12,observe:f.observe,execute:s=>ok(s.id==='test'?tap:'')});
 await assert.rejects(runIndependentValidation({...f.plan,tree:b},{runId:12,observe:f.observe,execute:()=>ok(tap)}));
 await assert.rejects(runIndependentValidation(f.plan,{runId:11,observe:f.observe,execute:()=>ok(tap)}));
 assert.throws(()=>verifyValidationReceipt(f.plan,{expectedRunId:11,run:f.run,receipt}));
 for(const patch of [{runId:11},{tree:b},{patchSha256:'e'.repeat(64)},{testCount:0},{steps:[]},{publishable:true}])
  assert.throws(()=>verifyValidationReceipt(f.plan,{expectedRunId:12,run:f.run,receipt:{...receipt,...patch}}));
 for(const patch of [{databaseId:11},{attempt:2},{headSha:h},{workflowName:'Remote worker'},{conclusion:'failure'},{jobs:[]}])
  assert.throws(()=>verifyValidationReceipt(f.plan,{expectedRunId:12,run:{...f.run,...patch},receipt}));
});

test('runs real locked npm fixture and verifies the exact tracked tree and test contract',async t=>{
 const {spawnSync}=await import('node:child_process');
 const {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync}=await import('node:fs');
 const {tmpdir}=await import('node:os');
 const {join}=await import('node:path');
 const {createHash}=await import('node:crypto');
 const root=mkdtempSync(join(tmpdir(),'oc-validation-fixture-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const npm=process.env.npm_execpath;
 assert.ok(npm,'Run the complete suite through npm test');
 const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(?:PATH|PATHEXT|SystemRoot|WINDIR|COMSPEC|TEMP|TMP|LANG)$/i.test(k)));
 Object.assign(env,{HOME:root,USERPROFILE:root,npm_config_cache:join(root,'cache'),
  npm_config_userconfig:join(root,'empty.npmrc'),npm_config_globalconfig:join(root,'empty-global.npmrc'),
  npm_config_offline:'true',npm_config_update_notifier:'false',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(root,'empty.gitconfig')});
 const proc=(cmd,args,options={})=>spawnSync(cmd,args,{cwd:root,env,encoding:'utf8',windowsHide:true,timeout:30000,maxBuffer:2097152,...options});
 const git=(...args)=>{const r=proc('git',args);assert.equal(r.status,0,r.stderr);return r.stdout.trim();};
 mkdirSync(join(root,'src'));mkdirSync(join(root,'test'));
 writeFileSync(join(root,'package.json'),JSON.stringify({name:'fixture',version:'1.0.0',type:'module',scripts:{test:'node --test test/a.test.mjs'}}));
 writeFileSync(join(root,'package-lock.json'),JSON.stringify({name:'fixture',version:'1.0.0',lockfileVersion:3,requires:true,packages:{'':{name:'fixture',version:'1.0.0'}}}));
 writeFileSync(join(root,'src','a.ts'),'export const add=(a:number,b:number)=>a+b;\n');
 writeFileSync(join(root,'test','a.test.mjs'),"import test from 'node:test';import assert from 'node:assert/strict';import {add} from '../src/a.ts';test('positive',()=>assert.equal(add(1,2),3));test('negative',()=>assert.equal(add(-1,-2),-3));\n");
 git('init','-q');git('add','--','package.json','package-lock.json','src/a.ts','test/a.test.mjs');
 const f=fixture(),treeId=git('write-tree');
 const files=f.args.contract.files.map(({path})=>({path,sha256:createHash('sha256').update(readFileSync(join(root,path))).digest('hex')}));
 const plan=prepareValidationPlan({...f.args,candidate:{...f.args.candidate,tree:treeId},contract:{files,minimumTests:2}});
 const observe=()=>({tree:proc('git',['diff','--quiet','--']).status===0?git('write-tree'):null,
  files:files.map(({path})=>({path,sha256:createHash('sha256').update(readFileSync(join(root,path))).digest('hex')}))});
 const receipt=await runIndependentValidation(plan,{runId:12,observe,execute:step=>{
  assert.equal(step.command,'npm');
  const r=proc(process.execPath,[npm,...step.args],{timeout:Math.min(step.timeoutMs,30000)});
  return {exitCode:r.status??-1,timedOut:r.error?.code==='ETIMEDOUT',stdout:r.stdout??'',stderr:r.stderr??''};
 }});
 assert.equal(receipt.state,'independent_tests_passed');
 assert.equal(receipt.testCount,2);assert.equal(receipt.tree,treeId);
 assert.equal(receipt.publishable,false);
});

test('real Python unittest fixture derives unchanged contract from Git and rejects drift',async t=>{
 const {spawnSync}=await import('node:child_process');
 const {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync}=await import('node:fs');
 const {tmpdir}=await import('node:os');
 const {join}=await import('node:path');
 const {createHash}=await import('node:crypto');
 const {readValidationContract}=await import('../src/target-validation.mjs');
 const root=mkdtempSync(join(tmpdir(),'oc-python-fixture-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(?:PATH|PATHEXT|SystemRoot|WINDIR|COMSPEC|TEMP|TMP|LANG)$/i.test(k)));
 Object.assign(env,{HOME:root,USERPROFILE:root,PYTHONNOUSERSITE:'1',PYTHONDONTWRITEBYTECODE:'1',
  GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(root,'empty.gitconfig')});
 const proc=(cmd,args)=>spawnSync(cmd,args,{cwd:root,env,encoding:'utf8',windowsHide:true,timeout:15000,maxBuffer:2097152});
 const git=(...args)=>{const r=proc('git',args);assert.equal(r.status,0,r.stderr);return r.stdout.trim();};
 const python=process.platform==='win32'?'python.exe':'python3';
 mkdirSync(join(root,'src'));mkdirSync(join(root,'tests'));
 const testPath='tests/test_a.py',source='src/a.py';
 const fixtureText="import unittest\nfrom src.a import add\nclass AdditionTests(unittest.TestCase):\n    def test_positive(self):\n        self.assertEqual(add(1, 2), 3)\n    def test_negative(self):\n        self.assertEqual(add(-1, -2), -3)\n";
 writeFileSync(join(root,testPath),fixtureText);
 writeFileSync(join(root,source),'def add(a, b):\n    return a - b\n');
 git('init','-q');git('config','core.autocrlf','false');
 git('config','user.name','Fixture');git('config','user.email','fixture@example.invalid');
 git('config','commit.gpgsign','false');git('add','--',source,testPath);git('commit','-qm','fixture base');
 const original=git('rev-parse','HEAD');
 const initial=git('write-tree');
 writeFileSync(join(root,source),'def add(a, b):\n    return a + b\n');
 git('add','--',source);
 const candidateTree=git('write-tree');
 assert.notEqual(candidateTree,initial);
 const input={root,headSha:original,tree:candidateTree,filePaths:[testPath],minimumTests:2,
  policy:'python-unittest',changedPaths:[source]};
 const contract=readValidationContract(input);
 assert.deepEqual(contract,{files:[{path:testPath,sha256:createHash('sha256').update(fixtureText).digest('hex')}],minimumTests:2});
 const f=fixture('python-unittest');
 const plan=prepareValidationPlan({...f.args,
  authorization:{...f.args.authorization,scope:{...f.args.authorization.scope,headSha:original,paths:[source]}},
  candidate:{...f.args.candidate,headSha:original,tree:candidateTree,changedPaths:[source]},contract});
 const observe=()=>({tree:proc('git',['diff','--quiet','--']).status===0?git('write-tree'):null,
  files:contract.files.map(({path})=>({path,sha256:createHash('sha256').update(readFileSync(join(root,path))).digest('hex')}))});
 const receipt=await runIndependentValidation(plan,{runId:12,observe,execute:step=>{
  assert.equal(step.command,'python3');
  const r=proc(python,step.args);
  return {exitCode:r.status??-1,timedOut:r.error?.code==='ETIMEDOUT',stdout:r.stdout??'',stderr:r.stderr??''};
 }});
 assert.equal(receipt.state,'independent_tests_passed');assert.equal(receipt.testCount,2);
 assert.equal(receipt.tree,candidateTree);assert.equal(receipt.publishable,false);
 writeFileSync(join(root,testPath),fixtureText+'\n# modified contract\n');git('add','--',testPath);
 assert.throws(()=>readValidationContract({...input,tree:git('write-tree')}));
 assert.throws(()=>readValidationContract({...input,filePaths:['tests/missing.py']}));
 assert.throws(()=>readValidationContract({...input,changedPaths:[testPath]}));
 assert.throws(()=>readValidationContract({...input,headSha:initial}));
 assert.throws(()=>readValidationContract({...input,filePaths:['../outside.py']}));
});

test('observation failure is a nonpublishable rejection and adapter cannot change the bound plan',async()=>{
 const f=fixture();
 let executed=0;
 const failed=await runIndependentValidation(f.plan,{runId:12,observe:()=>{throw Error('fixture observer unavailable');},
  execute:()=>{executed++;return ok(tap);}});
 assert.equal(failed.state,'tree_or_contract_changed');assert.equal(failed.publishable,false);assert.equal(executed,0);
 const original=f.plan.planSha256;
 const receipt=await runIndependentValidation(f.plan,{runId:12,observe:f.observe,execute:s=>{
  f.plan.tree=b;f.plan.contract.minimumTests=1;
  return ok(s.id==='test'?tap:'');
 }});
 assert.equal(receipt.tree,tree);assert.equal(receipt.planSha256,original);assert.equal(receipt.testCount,2);
});
test('conflicting or nonterminal Python test summaries are not accepted',async()=>{
 const f=fixture('python-unittest');
 for(const output of ['OK\nRan 2 tests in 0.001s\nFAILED (failures=1)\n',
  'Ran 2 tests in 0.001s\nOK (skipped=1)\nOK\n',
  'Ran 2 tests in 0.001s\nOK\nunexpected trailing output\n']){
  const v=await runIndependentValidation(f.plan,{runId:12,observe:f.observe,execute:()=>ok(output)});
  assert.equal(v.state,'test_evidence_unverified');assert.equal(v.publishable,false);
 }
});
test('canonical plan binds supported Next.js route components without relaxing traversal limits',()=>{
 const f=fixture(),route='app/(site)/articles/[slug]/page.tsx';
 const authorization={...f.args.authorization,
  scope:{...f.args.authorization.scope,paths:[route]}};
 const candidate={...f.args.candidate,changedPaths:[route]};
 const plan=prepareValidationPlan({...f.args,authorization,candidate});
 assert.deepEqual(plan.changedPaths,[route]);
 assert.equal(plan.publishable,undefined);
 const bad='app/(site)/[slug]*.tsx';
 assert.throws(()=>prepareValidationPlan({...f.args,authorization:{
  ...authorization,scope:{...authorization.scope,paths:[bad]}
 },candidate:{...candidate,changedPaths:[bad]}}));
});
test('PostgreSQL 16 profile binds install, isolated migration and complete unskipped test receipts',async()=>{
 const f=fixture('npm-ci-postgres16'),calls=[];
 const receipt=await runIndependentValidation(f.plan,{runId:12,observe:f.observe,
  execute:step=>{calls.push(step);return ok(step.id==='test'?tap:'');}});
 assert.deepEqual(calls.map(x=>x.id),['install','migrate','test']);
 assert.deepEqual(calls[1].args,['--offline','--ignore-scripts','run','db:migrate']);
 assert.equal(receipt.state,'independent_tests_passed');
 assert.equal(receipt.testCount,2);
 assert.equal(receipt.publishable,false);
 assert.equal(verifyValidationReceipt(f.plan,{expectedRunId:12,run:f.run,receipt}).state,
  'independent_validation_verified');
 const migrationFails=await runIndependentValidation(f.plan,{runId:12,observe:f.observe,
  execute:step=>step.id==='migrate'?{exitCode:1,timedOut:false,stdout:'',stderr:''}:ok('')});
 assert.equal(migrationFails.state,'tests_failed');
 assert.deepEqual(migrationFails.steps.map(x=>x.state),['passed','failed']);
 const skipped=await runIndependentValidation(f.plan,{runId:12,observe:f.observe,
  execute:step=>ok(step.id==='test'?tap.replace('# skipped 0','# skipped 1'):'')});
 assert.equal(skipped.state,'test_evidence_unverified');
});

test('pnpm policy runs fixed offline commands and counts only an all-passed vitest summary',async()=>{
 const f=fixture('pnpm-frozen-test');const calls=[];
 const vitest=' Test Files  1 passed (1)\n      Tests  3 passed (3)\n';
 const receipt=await runIndependentValidation(f.plan,{runId:12,observe:f.observe,execute:s=>{calls.push(s);return ok(s.id==='test'?vitest:'');}});
 assert.equal(calls[0].command,'/bin/sh');
 assert.match(calls[0].args[1],/pnpm\.cjs install --offline --frozen-lockfile --ignore-scripts --package-import-method=copy --store-dir \/pnpm-store/);
 assert.deepEqual([calls[1].command,...calls[1].args],['node','/approved-cache/pnpm/bin/pnpm.cjs','run','test']);
 assert.equal(receipt.state,'independent_tests_passed');assert.equal(receipt.testCount,3);
 assert.equal(verifyValidationReceipt(f.plan,{expectedRunId:12,run:f.run,receipt}).testCount,3);
 for(const out of [' Tests  1 failed | 2 passed (3)\n',' Tests  2 passed | 1 skipped (3)\n',' Tests  1 passed (1)\n Tests  2 passed (2)\n','no summary\n',' Tests  1 passed (1)\n']){
  const r=await runIndependentValidation(f.plan,{runId:12,observe:f.observe,execute:s=>ok(s.id==='test'?out:'')});
  assert.notEqual(r.state,'independent_tests_passed',out);
 }
});
test('pnpm contract needs the manifest, the pnpm lockfile and a test file',()=>{
 const a=fixture('pnpm-frozen-test').args;
 for(const drop of ['package.json','pnpm-lock.yaml','test/a.test.mjs'])
  assert.throws(()=>prepareValidationPlan({...a,contract:{...a.contract,files:a.contract.files.filter(x=>x.path!==drop)}}));
 assert.throws(()=>prepareValidationPlan({...a,contract:{...a.contract,files:a.contract.files.map(x=>x.path==='pnpm-lock.yaml'?{...x,path:'package-lock.json'}:x)}}));
});
