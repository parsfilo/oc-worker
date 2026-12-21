import {spawnSync} from 'node:child_process';
import {mkdtempSync,rmSync,lstatSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {buildIsolatedInvocation} from './isolated-validation.mjs';
import {runIndependentValidation} from './target-validation.mjs';
import {startDisposablePostgres} from './disposable-postgres.mjs';

const reject=()=>{throw Error('Disposable Docker validation rejected');};
const identity=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const maxInstalledBytes=1536*1024*1024;
export function verifiedInstalledBytes(output){
 const m=typeof output==='string'&&/^([1-9][0-9]*)\t\/workspace\/node_modules\r?\n?$/.exec(output);
 if(!m||!Number.isSafeInteger(Number(m[1]))||Number(m[1])>maxInstalledBytes)reject();
 return Number(m[1]);
}
function execDocker(args,env,timeoutMs){
 const r=spawnSync('/usr/bin/docker',args,{env,encoding:'utf8',windowsHide:true,
  timeout:timeoutMs,maxBuffer:2097152,stdio:['ignore','pipe','pipe']});
 return {exitCode:Number.isSafeInteger(r.status)?r.status:1,
  timedOut:r.error?.code==='ETIMEDOUT',stdout:r.stdout??'',stderr:r.stderr??''};
}
// Only a trusted Linux runner may use this. No provider credentials, model
// text, Docker socket, remote daemon config or target code enters the host.
// A disposable container retains node_modules between distinct, observed
// install and test steps; shell-free docker exec preserves CLI exit status.
// These boundaries reduce risk, but do not make Docker an OS security proof.
export async function runDisposableValidation({plan,runId,snapshotPath,image,observe,cachePath}){
 if(process.platform!=='linux'||typeof observe!=='function'||!plan||
    !Number.isSafeInteger(runId)||runId<1)reject();
 const i=buildIsolatedInvocation({policy:plan.policy,image,snapshotPath,planSha256:plan.planSha256,
  tree:plan.tree,runId,cacheMounted:cachePath!==undefined});
 const end=i.args.indexOf('--entrypoint');
 if(end<0||i.args[0]!=='run'||!i.args.includes('--rm'))reject();
 const opts=i.args.slice(1,end).filter(x=>x!=='--rm');
 if(cachePath!==undefined){
  if(!['npm-ci-test','npm-ci-postgres16','pnpm-frozen-test'].includes(plan.policy)||typeof cachePath!=='string'||resolve(cachePath)!==cachePath||
     /[\r\n\0,]/.test(cachePath)||!lstatSync(cachePath).isDirectory())reject();
  opts.push('--mount','type=bind,source='+cachePath+',target=/approved-cache,readonly');
 }
 const home=mkdtempSync(join(tmpdir(),'oc-docker-validation-'));
 const env={PATH:'/usr/bin:/bin',HOME:home,DOCKER_CONFIG:home,LANG:'C'};
 let container=null,postgres=null,cleanupOk=true,receipt;
 const call=(args,timeoutMs=30000)=>execDocker(args,env,timeoutMs);
 try{
  const local=call(['image','inspect','--format','{{json .RepoDigests}}',image]);
  let digests;
  try{digests=JSON.parse(local.stdout.trim());}catch{reject();}
  const digest=image.slice(image.indexOf('@sha256:'));
  if(local.exitCode!==0||local.timedOut||!Array.isArray(digests)||
     !digests.some(d=>typeof d==='string'&&d.endsWith(digest)))reject();
  if(plan.policy==='npm-ci-postgres16'){
   if(cachePath===undefined)reject();
   postgres=await startDisposablePostgres({runId,planSha256:plan.planSha256,call});
   const netIndex=opts.indexOf('--network');
   if(netIndex<0||opts[netIndex+1]!=='none')reject();
   opts[netIndex+1]=postgres.network;
   opts.push(...postgres.env);
  }
  const created=call(['create',...opts,'--entrypoint','/bin/sh',image,
   '-c','while :; do sleep 60; done']);
  if(created.exitCode!==0||created.timedOut)reject();
  // On success Docker has created exactly this container, even if the
  // output was malformed; safely remove our unique name in that case.
  container=identity(created.stdout.trim())?created.stdout.trim():i.name;
  if(!identity(created.stdout.trim()))reject();
  const started=call(['start',container]);
  if(started.exitCode!==0||started.timedOut||started.stdout.trim()!==container)reject();
  // The npm tmpfs is mode 1777; no root setup is required.
  receipt=await runIndependentValidation(plan,{runId,observe,
   execute:step=>{
    const outcome=call(['exec','--user','65534:65534',container,step.command,...step.args],
     step.timeoutMs);
    if(['npm-ci-test','npm-ci-postgres16','pnpm-frozen-test'].includes(plan.policy)&&step.id==='install'&&
       outcome.exitCode===0&&!outcome.timedOut){
     const size=call(['exec','--user','65534:65534',container,
      '/usr/bin/du','-sb','/workspace/node_modules'],20000);
     try{
      if(size.exitCode!==0||size.timedOut)reject();
      verifiedInstalledBytes(size.stdout);
     }catch{return {exitCode:1,timedOut:false,stdout:'',stderr:''};}
    }
    return outcome;
   }});

 }finally{
  if(container){
   const removed=call(['rm','-f','-v',container],20000);
   cleanupOk=removed.exitCode===0&&!removed.timedOut;
  }
  if(postgres){
   const removed=call(['rm','-f','-v',postgres.containerId],20000);
   cleanupOk=cleanupOk&&removed.exitCode===0&&!removed.timedOut;
  }
  rmSync(home,{recursive:true,force:true});
 }
 if(!cleanupOk)reject();
 return receipt;
}
