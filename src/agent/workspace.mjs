// Ephemeral workspace preparation (repo-free, public git, or authorized private bundle/repo) and guaranteed cleanup.
import {execFileSync} from 'node:child_process';
import {existsSync,mkdirSync,rmSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {safeRelPath,readWorkspaceFile,writeWorkspaceFile} from './files.mjs';
import {enforceRuntimeBoundary,WorkerError} from './privacy.mjs';

const GIT_BIN=process.platform==='win32'?'git':'/usr/bin/git';

function gitExec(args,{cwd,env,timeout=180_000,gitBin=GIT_BIN}={}){
  return execFileSync(gitBin,args,{
    cwd,
    timeout,
    maxBuffer:16*1024*1024,
    stdio:['ignore','pipe','pipe'],
    env:{
      PATH:process.env.PATH,
      HOME:env?.HOME||'/nonexistent',
      GIT_TERMINAL_PROMPT:'0',
      GIT_CONFIG_NOSYSTEM:'1',
      GIT_ATTR_NOSYSTEM:'1',
      ...(env||{})
    }
  }).toString('utf8').trim();
}

/** Create isolated per-run directories and prepare either an empty repo-free workspace or a verified git checkout. */
export async function prepareWorkspace({workspace,dirs,fileClient,runtimeClass='public',gitBin=GIT_BIN}){
  mkdirSync(dirs.state,{recursive:true,mode:0o700});
  mkdirSync(dirs.out,{recursive:true,mode:0o700});
  mkdirSync(dirs.inputs,{recursive:true,mode:0o700});
  mkdirSync(dirs.target,{recursive:true,mode:0o700});

  if(!workspace||workspace.mode==='none'){
    return {mode:'none',targetSha:null};
  }
  enforceRuntimeBoundary({runtimeClass,dataClass:workspace.visibility!=='private'?'public':runtimeClass==='public'?'owner_source':'private',workspace});

  if(workspace.bundleArtifactId){
    if(!fileClient)throw new WorkerError('workspace_failed','missing file client for bundle');
    await fileClient.downloadAndExtractArchive({
      artifactId:workspace.bundleArtifactId,
      expectedSha256:workspace.bundleSha256,
      destDir:dirs.target
    });
    let head=null;
    try{head=gitExec(['rev-parse','HEAD'],{cwd:dirs.target,gitBin})}catch{}
    if(!existsSync(join(dirs.target,'.git'))||head!==workspace.sha)throw new WorkerError('workspace_failed','bundle head missing or mismatch');
    return {mode:'git',targetSha:workspace.sha};
  }

  const remoteUrl='https://github.com/'+workspace.repository+'.git';
  let askpassPath=null;
  const extraEnv={};
  try{
    if(workspace.token){
      if(runtimeClass!=='private')throw new WorkerError('runtime_boundary_violation','token disallowed on public runtime');
      // Ephemeral askpass script deleted immediately in finally; credential never appears in argv or .git/config.
      askpassPath=join(dirs.state,'.askpass'+(process.platform==='win32'?'.cmd':''));
      const script=process.platform==='win32'
        ?'@echo off\r\nif "%~1"=="" exit /b 0\r\necho %OC_GIT_CRED%\r\n'
        :'#!/bin/sh\ncase "$1" in\n  *Username*) printf "x-access-token\\n" ;;\n  *) printf "%s\\n" "$OC_GIT_CRED" ;;\nesac\n';
      writeFileSync(askpassPath,script,{mode:0o700});
      extraEnv.GIT_ASKPASS=askpassPath;
      extraEnv.OC_GIT_CRED=workspace.token;
    }

    gitExec(['init','--quiet'],{cwd:dirs.target,env:extraEnv,gitBin});
    gitExec(['remote','add','origin',remoteUrl],{cwd:dirs.target,env:extraEnv,gitBin});
    gitExec(['fetch','--quiet','--no-tags','--depth=1','origin',workspace.sha],{cwd:dirs.target,env:extraEnv,gitBin});
    gitExec(['checkout','--quiet','--detach','FETCH_HEAD'],{cwd:dirs.target,env:extraEnv,gitBin});
    if(workspace.base){
      gitExec(['fetch','--quiet','--no-tags','--depth=1','origin',workspace.base],{cwd:dirs.target,env:extraEnv,gitBin});
    }
    // Remove remote URL after checkout so no target repository reference remains in local git metadata.
    gitExec(['remote','remove','origin'],{cwd:dirs.target,env:extraEnv,gitBin});
    const head=gitExec(['rev-parse','HEAD'],{cwd:dirs.target,gitBin});
    if(head!==workspace.sha)throw new WorkerError('workspace_failed','checked out sha mismatch');
    return {mode:'git',targetSha:head};
  }catch(err){
    if(err instanceof WorkerError)throw err;
    throw new WorkerError('workspace_failed','git workspace preparation failed');
  }finally{
    if(askpassPath){
      try{rmSync(askpassPath,{force:true})}catch{}
    }
  }
}

/**
 * The sha256 of each given input file as it is now, on this computer; null when it is no longer a file there.
 * The platform compares it with what was given: this is the computer's word, not the agent's.
 */
export function measureInputs(placed,inputsDir){
  return [...new Set(placed.map(item=>item.path))].map(path=>{
    let sha256=null;
    try{
      sha256=createHash('sha256').update(readWorkspaceFile(inputsDir,path,64*1024*1024)).digest('hex');
    }catch{/* removed or unreadable */}
    return {path,sha256};
  });
}

/** Download verified session input artifacts into dirs.inputs (read-only data, never instructions). */
export async function downloadInputFiles({inputFiles=[],dirs,fileClient,runtimeClass='public',deadlineAt,checkActive}){
  const placed=[];
  if(!inputFiles.length)return placed;
  if(!fileClient)throw new WorkerError('artifact_rejected','missing file client');
  for(const item of inputFiles){
    checkActive?.();
    if(deadlineAt!==undefined&&Date.now()>=deadlineAt)throw new WorkerError('artifact_rejected','bounded input preparation deadline');
    enforceRuntimeBoundary({runtimeClass,dataClass:item.dataClass??'public'});
    const rel=safeRelPath(item.path);
    if(!rel)throw new WorkerError('artifact_rejected','unsafe input path');
    const data=await fileClient.downloadFile({
      artifactId:item.id,
      expectedSha256:item.sha256,
      ...(item.bytes!==undefined?{maxBytes:item.bytes}:{}),...(deadlineAt!==undefined?{deadlineAt}:{})
    });
    checkActive?.();
    if(deadlineAt!==undefined&&Date.now()>deadlineAt)throw new WorkerError('artifact_rejected','bounded input preparation deadline');
    if(createHash('sha256').update(data).digest('hex')!==item.sha256)throw new WorkerError('artifact_integrity_failed','input hash mismatch');
    if(item.bytes!==undefined&&data.length!==item.bytes){
      throw new WorkerError('artifact_integrity_failed','input size mismatch');
    }
    writeWorkspaceFile(dirs.inputs,rel,data);
    placed.push({id:item.id,path:rel,sha256:item.sha256,bytes:data.length,dataClass:item.dataClass??'public'});
  }
  return placed;
}

/** Remove all ephemeral workspace, state, input and output directories unconditionally. */
export function cleanupWorkspace(paths){
  for(const p of paths){
    if(!p)continue;
    try{rmSync(p,{recursive:true,force:true})}catch{}
  }
}
