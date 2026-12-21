import {spawnSync} from 'node:child_process';
import {readFileSync,writeFileSync,lstatSync,mkdtempSync,rmSync,chmodSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {validateTargetAuthorization} from '../src/target-candidate.mjs';
import {prepareValidationPlan} from '../src/target-validation.mjs';
import {collectVerifiedModelEvidence} from '../src/model-run-artifact.mjs';
import {rebuildValidationTree,materializeValidationTree,observeValidationSnapshot} from '../src/validation-snapshot.mjs';
import {preparePublicNpmCache} from '../src/locked-npm-cache.mjs';
import {preparePublicPnpmCache} from '../src/locked-pnpm-cache.mjs';
import {runDisposableValidation} from '../src/disposable-validator.mjs';
import {disposablePostgresImage} from '../src/disposable-postgres.mjs';

const fail=()=>{throw Error('Independent target runner rejected');};
const image={
 'npm-ci-test':'docker.io/library/node@sha256:8607a9064d4a571140998ae9e52a3b3fcf9cff361d04642d5971e6cd76d39e27',
 'npm-ci-postgres16':'docker.io/library/node@sha256:8607a9064d4a571140998ae9e52a3b3fcf9cff361d04642d5971e6cd76d39e27',
 'pnpm-frozen-test':'docker.io/library/node@sha256:8607a9064d4a571140998ae9e52a3b3fcf9cff361d04642d5971e6cd76d39e27',
 'python-unittest':'docker.io/library/python@sha256:fdf871d39d588d384e803adde1436664fd3edef1edee65e75385d6336ab6f55b'
};
const number=s=>typeof s==='string'&&/^[1-9]\d{0,14}$/.test(s)?Number(s):Number.NaN;
function parse(s,max=32768){
 if(typeof s!=='string'||!s||Buffer.byteLength(s)>max)fail();
 try{return JSON.parse(s);}catch{fail();}
}
export function verifyHostedEnvelope(e){
 if(!e||e.GITHUB_REPOSITORY!=='parsfilo/oc-worker'||e.GITHUB_REPOSITORY_ID!=='1498154603'||
    e.GITHUB_EVENT_NAME!=='workflow_dispatch'||e.GITHUB_REF!=='refs/heads/main'||
    e.GITHUB_ACTOR!=='parsfilo'||e.GITHUB_TRIGGERING_ACTOR!=='parsfilo'||
    e.GITHUB_WORKFLOW!=='Independent target validation'||e.GITHUB_RUN_ATTEMPT!=='1'||
    !Number.isSafeInteger(number(e.GITHUB_RUN_ID))||!e.GH_TOKEN)fail();
 const a=validateTargetAuthorization(parse(e.OC_AUTH_JSON,16384));
 const plan=parse(e.OC_PLAN_JSON,32768);
 if(plan?.independentRun?.workflowSha!==e.GITHUB_SHA||!image[plan?.policy]||
    e.OC_VALIDATION_KEY!==plan.independentRun?.key||
    e.OC_TARGET_REPO!==plan.repository||e.OC_TARGET_SHA!==plan.headSha||
    number(e.OC_MODEL_RUN_ID)!==plan.modelRunId||
    plan.modelRunId!==a.dispatch.runId||
    plan.repository!==a.scope.repository||plan.number!==a.scope.number)fail();
 const candidate={version:1,state:'pending_independent_validation',
  repository:plan.repository,repositoryId:plan.repositoryId,number:plan.number,
  headSha:plan.headSha,baseSha:plan.baseSha,headBranch:plan.headBranch,
  tree:plan.tree,patchSha256:plan.patchSha256,changedPaths:plan.changedPaths,
  validationPolicy:plan.policy,runId:plan.modelRunId,publishable:false};
 const expected=prepareValidationPlan({authorization:a,candidate,
  independentRun:plan.independentRun,contract:plan.contract});
 if(JSON.stringify(expected)!==JSON.stringify(plan))fail();
 return {authorization:a,plan,runId:number(e.GITHUB_RUN_ID),image:image[plan.policy]};
}
function gh(args,limit=2097152){
 if(!process.env.GH_TOKEN)fail();
 const r=spawnSync('gh',args,{env:{PATH:process.env.PATH||'/usr/local/bin:/usr/bin:/bin',
  HOME:process.env.HOME||'/tmp',GH_TOKEN:process.env.GH_TOKEN,GH_HOST:'github.com',
  GH_PROMPT_DISABLED:'1',GIT_TERMINAL_PROMPT:'0'},
  stdio:['ignore','pipe','pipe'],timeout:60000,maxBuffer:limit,windowsHide:true});
 if(r.error||r.status!==0||!Buffer.isBuffer(r.stdout))fail();
 return r.stdout;
}
function json(b){
 try{return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(b));}
 catch{fail();}
}
const api=path=>json(gh(['api','--hostname','github.com',path]));
const modelRun=id=>json(gh(['run','view',String(id),'--repo','github.com/parsfilo/oc-worker',
 '--json','databaseId,workflowName,event,headSha,displayTitle,status,conclusion,jobs,url,attempt']));
const modelMetadata=id=>api('repos/parsfilo/oc-worker/actions/runs/'+id);
const artifacts=id=>api('repos/parsfilo/oc-worker/actions/runs/'+id+'/artifacts?per_page=100');
function publicPr(a){
 const scope=a.scope,repo=api('repos/'+scope.repository);
 const pr=api('repos/'+scope.repository+'/pulls/'+scope.number);
 if(repo.id!==scope.repositoryId||repo.full_name!==scope.repository||repo.private!==false||
    repo.archived!==false||pr.number!==scope.number||pr.state!=='open'||pr.draft!==false||
    pr.head?.sha!==scope.headSha||pr.head?.ref!==a.headBranch||
    pr.head?.repo?.id!==scope.repositoryId||pr.base?.sha!==a.baseSha||
    pr.base?.ref!==scope.baseBranch||pr.base?.repo?.id!==scope.repositoryId||
    pr.user?.login!==scope.account||pr.user?.type!=='User')fail();
 return {id:repo.id,head:pr.head.sha,base:pr.base.sha,branch:pr.head.ref};
}
async function checkedModel(a){
 return collectVerifiedModelEvidence(a,{
  getRun:modelRun,
  getMetadata:modelMetadata,
  getListing:artifacts,
  getArchive:n=>gh(['api','--hostname','github.com',
   'repos/parsfilo/oc-worker/actions/artifacts/'+n+'/zip'],4194304)
 });
}function localGit(root,args){
 const r=spawnSync('git',['-C',root,...args],{env:{PATH:process.env.PATH||'/usr/bin:/bin',
  HOME:process.env.HOME||'/tmp',GIT_NO_REPLACE_OBJECTS:'1',GIT_NO_LAZY_FETCH:'1',
  GIT_TERMINAL_PROMPT:'0',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null'},
  stdio:['ignore','pipe','pipe'],timeout:10000,maxBuffer:16384});
 if(r.error||r.status!==0)fail();
 return r.stdout.toString('utf8').trim();
}
function pullPinned(pinned){
 const env={PATH:process.env.PATH||'/usr/bin:/bin',HOME:'/tmp',DOCKER_CONFIG:'/tmp'};
 const r=spawnSync('/usr/bin/docker',['pull','--platform','linux/amd64',pinned],
  {env,stdio:['ignore','pipe','pipe'],timeout:120000,maxBuffer:16384});
 if(r.error||r.status!==0)fail();
}
// A one-shot GitHub-hosted, read-only workflow. Public source executes only
// inside the networkless, unprivileged Docker container, not on the host.
// The controller still must separately validate the completed hosted receipt
// and PR identity before considering any separate publication decision.
export async function runIndependentHosted(env=process.env){
 if(process.platform!=='linux')fail();
 const checked=verifyHostedEnvelope(env);
 const {authorization:a,plan,runId}=checked;
 const target=resolve('target');
 const remote=localGit(target,['remote','get-url','origin']);
 if(localGit(target,['rev-parse','HEAD'])!==plan.headSha||
    !['https://github.com/'+plan.repository,'https://github.com/'+plan.repository+'.git'].includes(remote))fail();
 const before=publicPr(a);
 const model=await checkedModel(a);
 if(model.receipt.patchSha256!==plan.patchSha256)fail();
 rebuildValidationTree({root:target,authorization:a,plan,patch:model.patch});
 const directory=mkdtempSync(join(tmpdir(),'oc-hosted-validation-'));
 chmodSync(directory,0o755);
 let cache=null;
 try{
  const snapshotPath=join(directory,'snapshot');
  const snapshot=materializeValidationTree({root:target,tree:plan.tree,
   destination:snapshotPath,policy:plan.policy});
  const observe=()=>observeValidationSnapshot(snapshotPath,snapshot,plan.contract);
  if(['npm-ci-test','npm-ci-postgres16'].includes(plan.policy)){
   cache=await preparePublicNpmCache({snapshotPath,contract:plan.contract});
  }else if(plan.policy==='pnpm-frozen-test'){
   cache=await preparePublicPnpmCache({snapshotPath,contract:plan.contract});
  }
  pullPinned(checked.image);
  if(plan.policy==='npm-ci-postgres16')pullPinned(disposablePostgresImage);
  if(JSON.stringify(before)!==JSON.stringify(publicPr(a)))fail();
  const result=await runDisposableValidation({plan,runId,snapshotPath,image:checked.image,
   observe,cachePath:cache?.cachePath});
  if(JSON.stringify(before)!==JSON.stringify(publicPr(a)))fail();
  const output=resolve('output/validation.json');
  writeFileSync(output,JSON.stringify(result)+'\n',{flag:'wx',mode:0o600});
  if(result.state!=='independent_tests_passed')fail();
  return {state:result.state,testCount:result.testCount,runId:result.runId,publishable:false};
 }finally{cache?.cleanup();rmSync(directory,{recursive:true,force:true});}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 try{
  // The workflow's first envelope-check step uses the same fail-closed
  // result writer as the full runner. Rejected dispatches get a minimal,
  // nonpublishable artifact before the target checkout can start.
  if(process.argv.length===3&&process.argv[2]==='preflight'){
   verifyHostedEnvelope(process.env);
   process.stdout.write('Independent validation envelope verified\n');
  }else{
   if(process.argv.length!==2)fail();
   const outcome=await runIndependentHosted();
   process.stdout.write(JSON.stringify(outcome)+'\n');
  }
 }catch{
  // Preserve a small, non-publishable failure artifact even when early
  // envelope or repository checks reject the job before tests start.
  // Never include authorization, tokens, model content, or target paths.
  // If validation already wrote its detailed failed result, leave it intact.
  try{
   const output=resolve('output');
   mkdirSync(output,{recursive:true,mode:0o700});
   const stat=lstatSync(output);
   if(!stat.isDirectory()||stat.isSymbolicLink())fail();
   writeFileSync(join(output,'validation.json'),
    JSON.stringify({version:1,state:'independent_validation_rejected',
     publishable:false})+'\n',{flag:'wx',mode:0o600});
  }catch{
   // Existing detailed receipts remain authoritative; never overwrite.
  }
  process.stderr.write('Independent target runner rejected\n');
  process.exitCode=1;
 }
}
