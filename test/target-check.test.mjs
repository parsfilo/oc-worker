import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {planTargetCheck,runTargetCheck} from '../src/target-check.mjs';

const files=names=>name=>names.includes(name);
const pin='pnpm@11.11.0+sha512.'+'a'.repeat(64);

test('a package without a test script has nothing to run',()=>{
  assert.deepEqual(planTargetCheck({scripts:{}},files([])),{validation:'no_test_script'});
  assert.deepEqual(planTargetCheck({scripts:{test:''}},files([])),{validation:'no_test_script'});
  assert.deepEqual(planTargetCheck(null,files([])),{validation:'no_test_script'});
});

test('a pnpm project installs from its frozen lockfile with scripts disabled',()=>{
  const plan=planTargetCheck({scripts:{test:'vitest run'},devDependencies:{vitest:'^4'},packageManager:pin},files(['pnpm-lock.yaml']));
  assert.deepEqual(plan.install,{command:'npx',args:['--yes','pnpm@11.11.0','install','--frozen-lockfile','--ignore-scripts']});
  assert.deepEqual(plan.test,{command:'npx',args:['--yes','pnpm@11.11.0','test']});
});

test('only an exact pnpm pin is executed',()=>{
  for(const packageManager of ['pnpm@latest','pnpm@^11','pnpm@11.11.0;rm -rf /','yarn@4.0.0','pnpm@11.11.0+sha512.zz',undefined]){
    const plan=planTargetCheck({scripts:{test:'x'},devDependencies:{a:'1'},packageManager},files(['pnpm-lock.yaml']));
    assert.equal(plan.install,undefined,String(packageManager));
    assert.deepEqual(plan.test,{command:'npm',args:['test']});
  }
});

test('an npm project with a lockfile uses npm ci without lifecycle scripts',()=>{
  const plan=planTargetCheck({scripts:{test:'node --test'},dependencies:{a:'1'}},files(['package-lock.json']));
  assert.deepEqual(plan.install,{command:'npm',args:['ci','--ignore-scripts']});
  assert.deepEqual(plan.test,{command:'npm',args:['test']});
});

test('mixed or missing lockfiles do not install',()=>{
  for(const present of [[],['package-lock.json','yarn.lock'],['package-lock.json','pnpm-lock.yaml'],['yarn.lock']]){
    const plan=planTargetCheck({scripts:{test:'x'},dependencies:{a:'1'}},files(present));
    assert.equal(plan.install,undefined,present.join());
  }
});

test('a project without dependencies runs the test directly',()=>{
  const plan=planTargetCheck({scripts:{test:'node --test'}},files(['package-lock.json']));
  assert.equal(plan.install,undefined);
  assert.deepEqual(plan.test,{command:'npm',args:['test']});
});

function target(pkg,names=[]){
  const dir=mkdtempSync(join(tmpdir(),'oc-target-check-'));
  if(pkg)writeFileSync(join(dir,'package.json'),JSON.stringify(pkg));
  for(const name of names)writeFileSync(join(dir,name),'');
  return dir;
}
function recorder(statuses){
  const calls=[];
  const run=(command,args,options)=>{calls.push({command,args,options});return {status:statuses.shift()??0};};
  return {calls,run};
}

test('no manifest is reported without running anything',()=>{
  const dir=mkdtempSync(join(tmpdir(),'oc-target-check-'));
  const {calls,run}=recorder([]);
  try{assert.equal(runTargetCheck(dir,run),'no_package_json');assert.equal(calls.length,0);}
  finally{rmSync(dir,{recursive:true,force:true});}
});

test('install runs before the test and credentials are blanked for both',()=>{
  const dir=target({scripts:{test:'vitest run'},devDependencies:{vitest:'^4'},packageManager:pin},['pnpm-lock.yaml']);
  const {calls,run}=recorder([0,0]);
  process.env.GITHUB_TOKEN='must-not-leak';
  try{
    assert.equal(runTargetCheck(dir,run),'passed');
    assert.equal(calls.length,2);
    assert.ok(calls[0].args.includes('install'));
    assert.equal(calls[1].args.at(-1),'test');
    for(const call of calls){
      assert.equal(call.options.cwd,dir);
      assert.equal(call.options.env.GITHUB_TOKEN,'');
      assert.equal(call.options.env.DOPPLER_TOKEN,'');
    }
    assert.ok(calls[0].options.timeout>calls[1].options.timeout);
  }finally{delete process.env.GITHUB_TOKEN;rmSync(dir,{recursive:true,force:true});}
});

test('a failed install fails the check without running the test',()=>{
  const dir=target({scripts:{test:'x'},dependencies:{a:'1'}},['package-lock.json']);
  const {calls,run}=recorder([1]);
  try{assert.equal(runTargetCheck(dir,run),'failed');assert.equal(calls.length,1);}
  finally{rmSync(dir,{recursive:true,force:true});}
});

test('a failing test is reported as failed and a passing one as passed',()=>{
  for(const [status,expected] of [[1,'failed'],[0,'passed']]){
    const dir=target({scripts:{test:'node --test'}});
    mkdirSync(join(dir,'test'));
    const {calls,run}=recorder([status]);
    try{assert.equal(runTargetCheck(dir,run),expected);assert.equal(calls.length,1);}
    finally{rmSync(dir,{recursive:true,force:true});}
  }
});
