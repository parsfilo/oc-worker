import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {validateScope} from './target-quality.mjs';

const sha=x=>typeof x==='string'&&/^[a-f0-9]{40}$/.test(x);
const positive=x=>Number.isSafeInteger(x)&&x>0;
const exact=(o,keys)=>o&&typeof o==='object'&&!Array.isArray(o)&&Object.keys(o).length===keys.length&&keys.every(k=>Object.hasOwn(o,k));
const reject=()=>{throw new Error('Target candidate evidence rejected');};
const branch=x=>typeof x==='string'&&x.length<=120&&x.split('/').every(p=>
 /^[A-Za-z0-9][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*$/.test(p)&&!p.endsWith('.lock'));
const sourcePath=x=>typeof x==='string'&&x.length<=240&&x.split('/').every(p=>
 /^(?:[A-Za-z0-9_][A-Za-z0-9_.-]*|\([A-Za-z0-9_-]+\)|\[[A-Za-z0-9_-]+\])$/.test(p)&&!p.includes('..')&&!p.endsWith('.')&&
 !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p))&&
 !/(?:^|\/)(?:tests?|__tests__|fixtures|scripts|workflows|node_modules|vendor|dist|build)(?:\/|$)/i.test(x)&&
 !/(?:^|\/)(?:test[_-]|conftest\.)|(?:\.test|\.spec|_test|config|setup)\./i.test(x)&&
 /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|cs|c|cc|cpp|h|hpp|rb|php|swift|vue|svelte|css|scss|html)$/i.test(x);
const digest=b=>createHash('sha256').update(b).digest('hex');
const workerRepo='parsfilo/oc-worker';
const policies=new Set(['npm-ci-test','npm-ci-postgres16','pnpm-frozen-test','python-unittest']);
const modelOutcomes=new Set(['succeeded','provider_limit','rate_limit','model_error']);
const workerValidations=new Set(['passed','failed','no_test_script','no_package_json']);

// This is a controller-owned task record, not an authorization token. Never
// construct it from model output or accept it as proof of owner permission.
export function validateTargetAuthorization(a){
 if(!exact(a,['version','scope','baseSha','headBranch','validationPolicy','dispatch'])||a.version!==1||
    !sha(a.baseSha)||!branch(a.headBranch)||!policies.has(a.validationPolicy))reject();
 const s=validateScope(a.scope);
 if(!['oaslananka','parsfilo'].includes(s.account)||(!s.sonar&&!s.codacy)||!branch(s.baseBranch)||
    a.baseSha===s.headSha||a.headBranch===s.baseBranch||
    /^(?:main|master|trunk|develop|development|release|releases|production|prod|staging)(?:\/|$)/i.test(a.headBranch)||
    s.paths.length>8||!s.paths.every(sourcePath)||new Set(s.paths.map(x=>x.toLowerCase())).size!==s.paths.length)reject();
 const d=a.dispatch;
 if(!exact(d,['runId','workflowSha','key'])||!positive(d.runId)||!sha(d.workflowSha)||
    typeof d.key!=='string'||!/^repair-[a-f0-9]{32}$/.test(d.key))reject();
 return a;
}
function sameRepo(repo,s){
 return repo?.id===s.repositoryId&&repo.full_name===s.repository&&repo.owner?.login===s.account&&
  repo.private===false&&repo.archived===false;
}
// Both observations must come from the trusted controller, not the artifact.
// Deliberately exclude forks, bot PRs, drafts and non-owner head branches.
export function verifyTargetIdentity(a,{account,repository,pr,branch:headBranch}){
 validateTargetAuthorization(a);
 const s=a.scope;
 if(account?.login!==s.account||!sameRepo(repository,s)||repository.permissions?.push!==true||
    pr?.number!==s.number||pr.state!=='open'||pr.draft!==false||pr.user?.login!==s.account||
    pr.user?.type!=='User'||pr.html_url!=='https://github.com/'+s.repository+'/pull/'+s.number||
    pr.head?.sha!==s.headSha||pr.head?.ref!==a.headBranch||!sameRepo(pr.head.repo,s)||
    pr.base?.sha!==a.baseSha||pr.base?.ref!==s.baseBranch||!sameRepo(pr.base.repo,s)||
    a.headBranch===repository.default_branch||headBranch?.name!==a.headBranch||headBranch.protected!==false||headBranch.commit?.sha!==s.headSha)reject();
 return true;
}
export function verifyTargetRun(a,run){
 validateTargetAuthorization(a);
 const d=a.dispatch;
 if(run?.databaseId!==d.runId||run.workflowName!=='Remote worker'||run.event!=='workflow_dispatch'||
    run.headSha!==d.workflowSha||run.displayTitle!=='Remote worker '+d.key||run.attempt!==1||
    run.url!=='https://github.com/'+workerRepo+'/actions/runs/'+d.runId||run.status!=='completed'||
    !Array.isArray(run.jobs)||run.jobs.length!==1||run.jobs[0].status!=='completed'||
    !['success','failure'].includes(run.conclusion)||run.jobs[0].conclusion!==run.conclusion)reject();
 return true;
}
export function verifyArtifact(a,run,receipt,patch){
 verifyTargetRun(a,run);
 const s=a.scope;
 if(receipt?.version!==1||receipt.mode!=='task'||receipt.profile!=='developer'||
    receipt.repository!==s.repository||receipt.sha!==s.headSha||receipt.patchAvailable!==true||
    receipt.modelExecuted!==true||!modelOutcomes.has(receipt.modelOutcome)||!workerValidations.has(receipt.validation)||
    !['succeeded','patch_needs_review'].includes(receipt.status)||
    (receipt.status==='succeeded'&&(receipt.modelOutcome!=='succeeded'||receipt.validation!=='passed'||run.conclusion!=='success'))||
    (receipt.status==='patch_needs_review'&&run.conclusion!=='failure'))reject();
 if(!Buffer.isBuffer(patch)||patch.length===0||patch.length>2*1024*1024||
    patch.includes(0)||receipt.patchSha256!==digest(patch))reject();
 let text;
 try{text=new TextDecoder('utf-8',{fatal:true}).decode(patch);}catch{reject();}
 if(!text.startsWith('diff --git a/')||/(?:^|\n)(?:GIT binary patch|Binary files .* differ|old mode |new mode |new file mode |deleted file mode |rename from |rename to |copy from |copy to )/.test(text))reject();
 return receipt.patchSha256;
}
function git(root,args,env,input){
 const r=spawnSync('git',['-C',root,'-c','core.hooksPath='+env.OC_EMPTY_HOOKS,
  '-c','core.fsmonitor=false',...args],{env,input,encoding:'utf8',stdio:['pipe','pipe','pipe'],
  windowsHide:true,timeout:15000,maxBuffer:4*1024*1024});
 if(r.error||r.status!==0)reject();
 return r.stdout;
}
function parseChanges(raw,scope){
 const parts=raw.split('\0');
 if(parts.pop()!=='')reject();
 // Git raw -z terminates each metadata and pathname with NUL.
 if(parts.length===0||parts.length%2!==0||parts.length/2>scope.paths.length)reject();
 const paths=[];
 for(let i=0;i<parts.length;i+=2){
  if(!/^:100644 100644 [a-f0-9]{40} [a-f0-9]{40} M$/.test(parts[i])||
     !scope.paths.includes(parts[i+1])||paths.includes(parts[i+1]))reject();
  paths.push(parts[i+1]);
 }
 return paths.sort();
}
// No checkout, tests, commit, network push or model execution on the controller.
// Only a temporary index and local Git objects are written. The caller must
// freshly observe the target before/after from GitHub and keep credentials here.
export function prepareTargetCandidate({authorization:a,identityBefore,observeIdentity,run,receipt,patch,root}){
 validateTargetAuthorization(a);
 verifyTargetIdentity(a,identityBefore);
 if(typeof observeIdentity!=='function')reject();
 const patchSha256=verifyArtifact(a,run,receipt,patch);
 if(typeof root!=='string'||!root||process.env.GIT_DIR||process.env.GIT_WORK_TREE||process.env.GIT_INDEX_FILE)reject();
 const s=a.scope,remote='https://github.com/'+s.repository+'.git';
 const temp=mkdtempSync(join(tmpdir(),'oc-target-candidate-'));
 try{
  // Drop inherited Git overrides and credentials; this stage needs no network.
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^GIT_/i.test(k)&&
   !/^(?:GH_TOKEN|GITHUB_TOKEN|DOPPLER_TOKEN|MULTICA_TOKEN)$/i.test(k)));
  const empty=join(temp,'empty-config');writeFileSync(empty,'');
  Object.assign(env,{GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:empty,GIT_TERMINAL_PROMPT:'0',GIT_NO_REPLACE_OBJECTS:'1',GIT_NO_LAZY_FETCH:'1',
   GIT_INDEX_FILE:join(temp,'index'),OC_EMPTY_HOOKS:temp});
  for(const args of [['remote','get-url','origin'],['remote','get-url','--push','origin']])
   if(git(root,args,env).trim()!==remote)reject();
  if(git(root,['rev-parse','--verify',s.headSha+'^{commit}'],env).trim()!==s.headSha||
     git(root,['rev-parse','--verify',a.baseSha+'^{commit}'],env).trim()!==a.baseSha)reject();
  git(root,['read-tree',s.headSha],env);
  git(root,['apply','--cached','--check','--whitespace=error-all','-'],env,patch);
  git(root,['apply','--cached','--whitespace=error-all','-'],env,patch);
  const diff=['diff','--cached','--no-ext-diff','--no-textconv','--no-renames'];
  const paths=parseChanges(git(root,[...diff,'--raw','--no-abbrev','-z',s.headSha,'--'],env),s);
  const stats=git(root,[...diff,'--numstat','-z',s.headSha,'--'],env).split('\0');
  if(stats.pop()!==''||stats.length!==paths.length)reject();
  let lines=0;
  for(const stat of stats){
   const m=/^(\d+)\t(\d+)\t(.+)$/.exec(stat);
   if(!m||!paths.includes(m[3]))reject();
   lines+=Number(m[1])+Number(m[2]);
  }
  if(!Number.isSafeInteger(lines)||lines<1||lines>400)reject();
  git(root,[...diff,'--check',s.headSha,'--'],env);
  const tree=git(root,['write-tree'],env).trim();
  if(!sha(tree)||tree===git(root,['rev-parse',s.headSha+'^{tree}'],env).trim())reject();
  verifyTargetIdentity(a,observeIdentity());
  return {version:1,state:'pending_independent_validation',repository:s.repository,repositoryId:s.repositoryId,
   number:s.number,headSha:s.headSha,baseSha:a.baseSha,headBranch:a.headBranch,tree,
   patchSha256,changedPaths:paths,validationPolicy:a.validationPolicy,runId:a.dispatch.runId,
   publishable:false};
 }finally{rmSync(temp,{recursive:true,force:true});}
}
