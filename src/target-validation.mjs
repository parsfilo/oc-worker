import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {validateTargetAuthorization} from './target-candidate.mjs';

const reject=()=>{throw Error('Independent target validation rejected');};
const sha=x=>typeof x==='string'&&/^[a-f0-9]{40}$/.test(x);
const digest=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const positive=x=>Number.isSafeInteger(x)&&x>0;
const exact=(o,keys)=>o&&typeof o==='object'&&!Array.isArray(o)&&Object.keys(o).length===keys.length&&keys.every(k=>Object.hasOwn(o,k));
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const pathOk=x=>typeof x==='string'&&x.length<=240&&x.split('/').every(p=>/^(?:[A-Za-z0-9_][A-Za-z0-9_.-]*|\([A-Za-z0-9_-]+\)|\[[A-Za-z0-9_-]+\])$/.test(p)&&!p.includes('..'));
const candidateKeys=['version','state','repository','repositoryId','number','headSha','baseSha','headBranch','tree',
 'patchSha256','changedPaths','validationPolicy','runId','publishable'];
const policies={
 'npm-ci-test':[
  {id:'install',command:'npm',args:['ci','--offline','--ignore-scripts','--no-audit','--no-fund'],timeoutMs:180000},
  {id:'test',command:'npm',args:['--offline','--ignore-scripts','test'],timeoutMs:120000}
 ],
 'npm-ci-postgres16':[
  {id:'install',command:'npm',args:['ci','--offline','--ignore-scripts','--no-audit','--no-fund'],timeoutMs:180000},
  {id:'migrate',command:'npm',args:['--offline','--ignore-scripts','run','db:migrate'],timeoutMs:120000},
  {id:'test',command:'npm',args:['--offline','--ignore-scripts','test'],timeoutMs:120000}
 ],
 'pnpm-frozen-test':[
  // The approved cache holds the hash-pinned pnpm release and a store fetched
  // from the locked manifest. The store is copied to a size-limited tmpfs
  // because pnpm 11 keeps its index in a database it must open for writing.
  {id:'install',command:'/bin/sh',args:['-ec','cp -R /approved-cache/store/. /pnpm-store/ && exec node /approved-cache/pnpm/bin/pnpm.cjs install --offline --frozen-lockfile --ignore-scripts --package-import-method=copy --store-dir /pnpm-store --reporter=append-only'],timeoutMs:180000},
  {id:'test',command:'node',args:['/approved-cache/pnpm/bin/pnpm.cjs','run','test'],timeoutMs:120000}
 ],
 'python-unittest':[
  {id:'test',command:'python3',args:['-B','-m','unittest','discover','-s','tests','-p','test_*.py'],timeoutMs:120000}
 ]
};
function validContract(contract,policy,changedPaths){
 if(!exact(contract,['files','minimumTests'])||!positive(contract.minimumTests)||contract.minimumTests>100000||
    !Array.isArray(contract.files)||contract.files.length<1||contract.files.length>200)reject();
 const seen=new Set();
 const files=contract.files.map(f=>{
  if(!exact(f,['path','sha256'])||!pathOk(f.path)||!digest(f.sha256)||seen.has(f.path.toLowerCase())||
     changedPaths.some(p=>p.toLowerCase()===f.path.toLowerCase()))reject();
  seen.add(f.path.toLowerCase());return {path:f.path,sha256:f.sha256};
 }).sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
 const names=files.map(x=>x.path);
 if(['npm-ci-test','npm-ci-postgres16'].includes(policy)&&(!names.includes('package.json')||!names.includes('package-lock.json')||
    !names.some(p=>/(?:^|\/)(?:tests?|__tests__)\//.test(p)||/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(p))))reject();
 if(policy==='pnpm-frozen-test'&&(!names.includes('package.json')||!names.includes('pnpm-lock.yaml')||
    !names.some(p=>/(?:^|\/)(?:tests?|__tests__)\//.test(p)||/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(p))))reject();
 if(policy==='python-unittest'&&!names.some(p=>/^tests\/(?:[A-Za-z0-9_-]+\/)*test_[A-Za-z0-9_-]+\.py$/.test(p)))reject();
 return {files,minimumTests:contract.minimumTests};
}
// The contract is selected and hashed by a trusted maintainer from the
// approved pre-repair revision, never supplied by an agent or artifact.
// The test runner must be a separate disposable environment without
// publishing credentials. This module is NOT a sandbox or dispatch API.
export function prepareValidationPlan({authorization:a,candidate:c,independentRun:r,contract}){
 validateTargetAuthorization(a);
 const s=a.scope;
 if(!exact(c,candidateKeys)||c.version!==1||c.state!=='pending_independent_validation'||c.publishable!==false||
    c.repository!==s.repository||c.repositoryId!==s.repositoryId||c.number!==s.number||c.headSha!==s.headSha||
    c.baseSha!==a.baseSha||c.headBranch!==a.headBranch||c.validationPolicy!==a.validationPolicy||
    c.runId!==a.dispatch.runId||!sha(c.tree)||!digest(c.patchSha256)||!Array.isArray(c.changedPaths)||
    !c.changedPaths.length||c.changedPaths.some(p=>!s.paths.includes(p))||
    new Set(c.changedPaths).size!==c.changedPaths.length)reject();
 if(!exact(r,['workflowSha','key'])||!sha(r.workflowSha)||
    typeof r.key!=='string'||!/^validate-[a-f0-9]{32}$/.test(r.key))reject();
 const binding={version:1,repository:c.repository,repositoryId:c.repositoryId,number:c.number,
  headSha:c.headSha,baseSha:c.baseSha,headBranch:c.headBranch,tree:c.tree,patchSha256:c.patchSha256,
  changedPaths:[...c.changedPaths].sort(),policy:c.validationPolicy,modelRunId:c.runId,
  independentRun:{workflowSha:r.workflowSha,key:r.key},
  contract:validContract(contract,c.validationPolicy,c.changedPaths)};
 return {...binding,planSha256:hash(binding)};
}
function validPlan(plan){
 if(!exact(plan,['version','repository','repositoryId','number','headSha','baseSha','headBranch','tree','patchSha256',
  'changedPaths','policy','modelRunId','independentRun','contract','planSha256'])||
    plan.version!==1||typeof plan.repository!=='string'||!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(plan.repository)||
    !positive(plan.repositoryId)||!positive(plan.number)||!sha(plan.headSha)||!sha(plan.baseSha)||!sha(plan.tree)||
    !digest(plan.patchSha256)||typeof plan.headBranch!=='string'||!plan.headBranch||!positive(plan.modelRunId)||
    !Object.hasOwn(policies,plan.policy)||!digest(plan.planSha256)||
    !Array.isArray(plan.changedPaths)||!plan.changedPaths.length||plan.changedPaths.length>8||
    !plan.changedPaths.every(pathOk)||new Set(plan.changedPaths.map(p=>p.toLowerCase())).size!==plan.changedPaths.length||
    !exact(plan.independentRun,['workflowSha','key'])||!sha(plan.independentRun.workflowSha)||
    typeof plan.independentRun.key!=='string'||!/^validate-[a-f0-9]{32}$/.test(plan.independentRun.key))reject();
 const {planSha256,...binding}=plan;
 if(hash(binding)!==planSha256||JSON.stringify(validContract(plan.contract,plan.policy,plan.changedPaths))!==JSON.stringify(plan.contract))reject();
 return structuredClone(plan);
}
function matchesObservation(plan,o){
 if(!exact(o,['tree','files'])||o.tree!==plan.tree||!Array.isArray(o.files)||
    o.files.length!==plan.contract.files.length)return false;
 const observed=new Map();
 for(const f of o.files){
  if(!exact(f,['path','sha256'])||!pathOk(f.path)||!digest(f.sha256)||observed.has(f.path))return false;
  observed.set(f.path,f.sha256);
 }
 return plan.contract.files.every(f=>observed.get(f.path)===f.sha256);
}
function countTests(policy,output){
 // Unknown output formats require independent review, not a guessed pass.
 if(typeof output!=='string'||output.length>2097152)return null;
 if(policy==='python-unittest'){
  const totals=[...output.matchAll(/^Ran (\d+) tests? in [0-9.]+s\s*$/gm)];
  const final=output.trimEnd().split(/\r?\n/).at(-1);
  const statuses=[...output.matchAll(/^(?:OK(?: \([^)]*\))?|FAILED(?: \([^)]*\))?)\s*$/gm)];
  if(totals.length!==1||statuses.length!==1||final!=='OK')return null;
  const n=Number(totals[0][1]);return positive(n)?n:null;
 }
 if(policy==='pnpm-frozen-test'){
  // Accept only an unambiguous all-passed vitest summary, such as
  // "Tests  12 passed (12)". Failed, skipped, todo or ambiguous output is unverified.
  const rows=[...output.matchAll(/^\s*Tests\s+(\d+) passed \((\d+)\)\s*$/gm)];
  if(rows.length===1){const n=Number(rows[0][1]);return positive(n)&&n===Number(rows[0][2])?n:null;}
  if(rows.length>1)return null;
 }
 const read=name=>{
  const rows=[...output.matchAll(new RegExp('^(?:#|\\u2139) '+name+' (\\d+)\\s*$','gm'))];
  return rows.length===1?Number(rows[0][1]):null;
 };
 const n=read('tests'),p=read('pass'),f=read('fail'),skipped=read('skipped'),cancelled=read('cancelled'),todo=read('todo');
 return positive(n)&&p===n&&f===0&&skipped===0&&cancelled===0&&todo===0?n:null;
}
// execute and observe must be trusted runner adapters. No shell strings,
// inherited environment or model-provided commands are accepted here.
// Never execute target tests on the credentialed controller host.
export async function runIndependentValidation(plan,{runId,execute,observe}){
 plan=validPlan(plan);
 if(!positive(runId)||runId===plan.modelRunId||typeof execute!=='function'||typeof observe!=='function')reject();
 const steps=[];let count=0;
 const observed=async()=>{try{return matchesObservation(plan,await observe());}catch{return false;}};
 const result=state=>({version:1,planSha256:plan.planSha256,runId,
  tree:plan.tree,patchSha256:plan.patchSha256,state,steps,testCount:count,publishable:false});
 for(const step of policies[plan.policy]){
  if(!await observed())return result('tree_or_contract_changed');
  let out;
  try{out=await execute({id:step.id,command:step.command,args:[...step.args],timeoutMs:step.timeoutMs});}
  catch{return result('execution_unverified');}
  if(!out||typeof out.timedOut!=='boolean'||!Number.isSafeInteger(out.exitCode))return result('execution_unverified');
  if(out.timedOut||out.exitCode!==0){steps.push({id:step.id,state:out.timedOut?'timeout':'failed'});return result('tests_failed');}
  if(!await observed())return result('tree_or_contract_changed');
  if(step.id==='test'){
   if(typeof out.stdout!=='string'||typeof out.stderr!=='string'||out.stdout.length+out.stderr.length>2097152)
    return result('test_evidence_unverified');
   count=countTests(plan.policy,out.stdout+'\n'+out.stderr)??0;
   if(count<plan.contract.minimumTests)return result('test_evidence_unverified');
  }
  steps.push({id:step.id,state:'passed'});
 }
 return result('independent_tests_passed');
}
// Controller reads workflow metadata and artifact independently. The plan
// digest is not a signature; caller must retain the controller-created plan.
// Evidence binding alone never authorizes publication.
export function verifyValidationReceipt(plan,{expectedRunId,run,receipt}){
 plan=validPlan(plan);
 const r=plan.independentRun;
 if(!positive(expectedRunId)||expectedRunId===plan.modelRunId||run?.databaseId!==expectedRunId||run.workflowName!=='Independent target validation'||
    run.displayTitle!=='Independent validation '+r.key||run.headSha!==r.workflowSha||
    run.event!=='workflow_dispatch'||run.attempt!==1||run.status!=='completed'||run.conclusion!=='success'||
    run.url!=='https://github.com/parsfilo/oc-worker/actions/runs/'+expectedRunId||
    !Array.isArray(run.jobs)||run.jobs.length!==1||run.jobs[0].name!=='validate'||
    run.jobs[0].status!=='completed'||run.jobs[0].conclusion!=='success')reject();
 if(!exact(receipt,['version','planSha256','runId','tree','patchSha256','state','steps','testCount','publishable'])||
    receipt.version!==1||receipt.planSha256!==plan.planSha256||receipt.runId!==expectedRunId||
    receipt.tree!==plan.tree||receipt.patchSha256!==plan.patchSha256||receipt.state!=='independent_tests_passed'||
    receipt.publishable!==false||!positive(receipt.testCount)||receipt.testCount<plan.contract.minimumTests||
    !Array.isArray(receipt.steps)||receipt.steps.length!==policies[plan.policy].length||
    receipt.steps.some((x,i)=>!exact(x,['id','state'])||x.id!==policies[plan.policy][i].id||x.state!=='passed'))reject();
 return {state:'independent_validation_verified',tree:plan.tree,headSha:plan.headSha,baseSha:plan.baseSha,
  planSha256:plan.planSha256,testCount:receipt.testCount,publishable:false};
}

// Read approved test and manifest blobs without checking out or executing
// target code. The pre-repair commit and candidate tree must agree exactly.
export function readValidationContract({root,headSha,tree,filePaths,minimumTests,policy,changedPaths}){
 if(typeof root!=='string'||!root||!sha(headSha)||!sha(tree)||!Object.hasOwn(policies,policy)||
    !Array.isArray(filePaths)||!filePaths.length||filePaths.length>200||!filePaths.every(pathOk)||
    new Set(filePaths.map(p=>p.toLowerCase())).size!==filePaths.length||!Array.isArray(changedPaths)||
    process.env.GIT_DIR||process.env.GIT_WORK_TREE||process.env.GIT_INDEX_FILE)reject();
 const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^GIT_/i.test(k)&&
  !/^(?:GH_TOKEN|GITHUB_TOKEN|DOPPLER_TOKEN|MULTICA_TOKEN)$/i.test(k)));
 Object.assign(env,{GIT_NO_REPLACE_OBJECTS:'1',GIT_NO_LAZY_FETCH:'1',GIT_TERMINAL_PROMPT:'0',
  GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:process.platform==='win32'?'NUL':'/dev/null'});
 const started=Date.now();let total=0;
 const git=(args,maxBuffer=4194304)=>{
  const remaining=20000-(Date.now()-started);
  if(remaining<=0)reject();
  const r=spawnSync('git',['-C',root,'-c','core.fsmonitor=false',...args],
   {env,stdio:['ignore','pipe','pipe'],windowsHide:true,timeout:Math.min(remaining,3000),maxBuffer});
  if(r.error||r.status!==0||!Buffer.isBuffer(r.stdout))reject();
  return r.stdout;
 };
 if(git(['cat-file','-t',headSha],1024).toString().trim()!=='commit'||
    git(['cat-file','-t',tree],1024).toString().trim()!=='tree')reject();
 const blob=(ref,path)=>{
  const raw=git(['ls-tree','-z',ref,'--',path],4096).toString('utf8');
  const m=/^100644 blob ([a-f0-9]{40})\t([^\0]+)\0$/.exec(raw);
  if(!m||m[2]!==path)reject();
  return m[1];
 };
 const files=filePaths.map(path=>{
  const id=blob(headSha,path);
  if(blob(tree,path)!==id)reject();
  const bytes=git(['cat-file','blob',id]);
  total+=bytes.length;
  if(total>16777216)reject();
  return {path,sha256:createHash('sha256').update(bytes).digest('hex')};
 });
 return validContract({files,minimumTests},policy,changedPaths);
}
