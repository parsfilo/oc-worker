import {bundleDiagnostics} from './diagnostic-bundle.mjs';
import {jointEvidenceReceipt,protectJointInputs,releaseJointInputs,JOINT_PREPARE_MS} from './joint-evidence.mjs';
// End-to-end direct worker runtime: OIDC bootstrap -> WSS control plane -> isolated run -> HTTPS private files -> cleanup.
import {mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {createFeed} from './feed.mjs';
import {createFileClient,readWorkspaceFile} from './files.mjs';
import {identity,validateJob} from './job.mjs';
import {bootstrapSession,refreshSession,requestOidcToken} from './oidc.mjs';
import {startOpenCode} from './opencode.mjs';
import {publicLog,safeErrorCode,WorkerError} from './privacy.mjs';
import {probeModels} from './probe.mjs';
import {checkSearch} from './web.mjs';
import {runJob} from './run.mjs';
import {cleanEnv} from './shell.mjs';
import {placeSkills} from './skills.mjs';
import {createControlTransport} from './transport.mjs';
import {createPtyTerminal,eligibleTerminal} from './terminal.mjs';
import {createDesktop,eligibleDesktop} from './desktop.mjs';
import {cleanupWorkspace,downloadInputFiles,measureInputs,prepareWorkspace} from './workspace.mjs';

/**
 * Execute one ephemeral worker run using direct OIDC + WSS + HTTPS transport.
 * All public stdout/stderr output passes strictly through `publicLog` (deny-by-default).
 * Every sensitive input, event, artifact and result stays exclusively on the authenticated channel.
 */
export async function executeWorkerRun({
  env=process.env,
  fetchImpl=fetch,
  WebSocketImpl=globalThis.WebSocket,
  log=(state,fields)=>publicLog(state,fields),
  startAgent,
  probeAgent,
  allowLocal=false,
  now=Date.now,
  tick=1500
}={}){
  const root=env.OC_ROOT;
  let dirs=null;
  let transport=null;
  let refreshTimer=null,terminal=null,desktop=null,terminalReady=false;

  let protectedJoint;
  try{
    log('starting');
    if(!root||typeof root!=='string')throw new WorkerError('invalid_environment','OC_ROOT missing');
    const id=identity(env,{allowLocal});

    // Created here and only for this user. A folder that already exists is not ours, so the run stops.
    mkdirSync(root,{mode:0o700});
    dirs={root,out:join(root,'out'),state:join(root,'state'),inputs:join(root,'inputs'),target:join(root,'project')};

    log('bootstrapping');
    const oidcToken=await requestOidcToken({env,audience:id.oidcAudience,fetchImpl,allowLocal});
    const session=await bootstrapSession({
      controlUrl:id.controlUrl,
      oidcToken,
      identity:id,
      fetchImpl,
      allowLocal
    });

    const job=validateJob(session.job,{runtimeClass:session.runtimeClass});
    // OpenCode names a folder without Git after its path, and that name goes to the model provider. Every computer
    // used the same path, so unrelated tasks counted as one project there. Each card gets its own folder.
    if(job.workspaceKey&&job.workspace.mode==='none')dirs.target=join(root,'project-'+job.workspaceKey);
    const fileClient=createFileClient({
      controlUrl:id.controlUrl,
      filesUrl:session.filesUrl,
      sessionId:session.sessionId,
      sessionToken:session.sessionToken,
      maxFileBytes:session.maxFileBytes,
      chunkedFiles:session.chunkedFiles,
      fetchImpl,
      allowLocal
    });

    let commandHandler=null;
    // Messages and commands that arrived before there is a runtime to take them.
    const held=[];
    const settle=fn=>{for(const h of held.splice(0))fn(h)};
    let earlyStop=null;
    let fatalTransportError=null;
    const ensureActive=()=>{
      if(fatalTransportError)throw fatalTransportError;
      if(earlyStop)throw new WorkerError('cancelled','stopped before runtime was ready');
    };

    const canTerminal=eligibleTerminal(job)&&process.platform==='linux';
    if(canTerminal)terminal=createPtyTerminal(frame=>transport?.sendTerminal(frame)??false);
    const canDesktop=canTerminal&&eligibleDesktop(job);
    if(canDesktop)desktop=createDesktop({send:frame=>transport?.sendDesktop(frame)??false,connect:desktopId=>transport.openDesktop(desktopId)});
    transport=createControlTransport({
      controlUrl:id.controlUrl,
      wsUrl:session.wsUrl,
      sessionId:session.sessionId,
      sessionToken:session.sessionToken,
      launchRef:id.launchRef,
      heartbeatMs:session.heartbeatMs,
      ackTimeoutMs:session.ackTimeoutMs,
      maxFrameBytes:session.maxFrameBytes,
      WebSocketImpl,
      allowLocal,
      now,
      ...(canTerminal?{onTerminal(msg){if(terminalReady)terminal.frame(msg);else transport.sendTerminal({terminalId:msg.terminalId,op:'error'})},onDisconnect(){terminal.close();desktop?.detach()}}:{}),
      ...(canDesktop?{onDesktop(msg){if(terminalReady)desktop.frame(msg);else transport.sendDesktop({desktopId:msg.desktopId,op:'error'})}}:{}),
      async onCommand(cmd){
        if(fatalTransportError||earlyStop)return {ok:false,status:'stopping'};
        if(commandHandler)return commandHandler(cmd);
        // During preparation, only stop/cancel can be applied immediately. Work commands wait for the
        // runtime and are acknowledged when it has taken them, never before.
        if(cmd.op==='stop'||cmd.op==='cancel'){earlyStop=cmd.op;settle(h=>h.done({ok:false,status:'stopping'}));return {ok:true};}
        if(held.length>=64)return {ok:false,status:'not_ready'};
        return {later:new Promise(done=>held.push({cmd,done}))};
      },
      onFatal(err){
        fatalTransportError=err;
        if(commandHandler){
          void commandHandler({seq:0,op:'cancel',reason:'transport_fatal'}).catch(()=>{});
        }
      }
    });

    await transport.connect();
    ensureActive();
    log('connected');

    // Proactive short-lived session token renewal before expiry for long runs.
    const scheduleRefresh=()=>{
      const msLeft=session.expiresAt-Date.now();
      const waitMs=Math.max(30_000,Math.floor(msLeft*0.75));
      if(msLeft<=30_000)return;
      refreshTimer=setTimeout(async()=>{
        try{
          const nextOidc=await requestOidcToken({env,audience:id.oidcAudience,fetchImpl,allowLocal}).catch(()=>undefined);
          const renewed=await refreshSession({
            controlUrl:id.controlUrl,
            sessionId:session.sessionId,
            sessionToken:session.sessionToken,
            oidcToken:nextOidc,
            fetchImpl,
            allowLocal
          });
          session.sessionToken=renewed.sessionToken;
          session.expiresAt=renewed.expiresAt;
          fileClient.updateToken(renewed.sessionToken);
          transport.updateToken(renewed.sessionToken);
          scheduleRefresh();
        }catch{
          // Token refresh failure will surface via auth close code if session expires.
        }
      },waitMs);
      refreshTimer.unref?.();
    };
    scheduleRefresh();

    const feed=createFeed(now,(kind,fields,urgent)=>{
      transport.sendEvent(kind,fields,urgent);
    });
    feed.add('phase',{phase:'start',minutes:job.minutes,runtimeClass:session.runtimeClass},true);

    log('preparing');
    await prepareWorkspace({workspace:job.workspace,dirs,fileClient,runtimeClass:session.runtimeClass});
    ensureActive();
    const given=await downloadInputFiles({inputFiles:job.inputFiles,dirs,fileClient,runtimeClass:session.runtimeClass,checkActive:ensureActive,...(job.jointEvidence?{deadlineAt:Date.now()+JOINT_PREPARE_MS}:{})});
    ensureActive();
    if(job.jointEvidence){protectedJoint=job.jointEvidence;protectJointInputs(protectedJoint,dirs.inputs)}

    if(job.carryArtifact&&!job.carry){
      const carriedBuf=await fileClient.downloadFile({
        artifactId:job.carryArtifact.artifactId,
        expectedSha256:job.carryArtifact.sha256
      });
      ensureActive();
      job.carry=carriedBuf.toString('utf8');
    }

    const sanitizedEnv=cleanEnv(env);
    const skillDirs=await placeSkills(job.skills,dirs.state,(name,ok)=>feed.add('skill',{name,ok}),undefined,fileClient);
    ensureActive();
    if(job.kit){
      try{
        const kitDest=join(dirs.state,'kit-'+job.kit.name);
        await fileClient.downloadAndExtractArchive({
          artifactId:job.kit.artifactId,
          expectedSha256:job.kit.sha256,
          destDir:kitDest
        });
        skillDirs.push(kitDest);
        feed.add('skill',{name:job.kit.name,ok:true},true);
      }catch{
        feed.add('skill',{name:job.kit.name,ok:false},true);
      }
    }

    ensureActive();
    const start=startAgent??(async({env:runEnv})=>{
      const web=await checkSearch();
      for(const x of web.checks)if(!x.ok)feed.add('trouble',{text:'web search '+x.id+': '+x.cause},true);
      return startOpenCode(job,{cwd:dirs.target,env:runEnv,skillDirs,search:web.provider});
    });
    const probe=probeAgent??(({env:runEnv,...x})=>probeModels({
      ...x,
      start:()=>{
        // The same applies to the one-word question before preparation, which runs outside the project.
        const cwd=job.workspaceKey?join(dirs.state,'probe-'+job.workspaceKey):dirs.state;
        mkdirSync(cwd,{recursive:true,mode:0o700});
        return startOpenCode({...job,mcp:{},plugins:[],config:{}},{cwd,env:runEnv,skillDirs:[]});
      }
    }));

    const attachArtifact=async cmd=>{
      if(cmd.dataClass==='owner_source'&&job.dataClass!=='owner_source')throw new WorkerError('runtime_boundary_violation','owner source input in another job');
      const [placed]=await downloadInputFiles({
        inputFiles:[{
          id:cmd.artifactId,
          path:cmd.path,
          sha256:cmd.sha256,
          bytes:cmd.bytes,
          dataClass:cmd.dataClass??job.dataClass
        }],
        dirs,
        fileClient,
        runtimeClass:session.runtimeClass
      });
      given.push(placed);
      return placed;
    };

    ensureActive();
    log('running');
    const result=await runJob({
      job,
      id:{...id,sessionId:session.sessionId,targetSha:job.workspace.mode==='git'?job.workspace.sha:null},
      dirs,
      env:sanitizedEnv,
      feed,
      start,
      probe,
      attachArtifact,
      terminalState(ready){terminalReady=ready;if(!ready){terminal?.close();desktop?.close()}},
      registerCommandHandler(fn){
        commandHandler=fn;
        if(fatalTransportError||earlyStop){
          void fn({seq:0,op:'cancel',reason:'runtime_stopping'}).catch(()=>{});
        }
        settle(h=>void Promise.resolve(fn(h.cmd)).then(h.done,()=>h.done({ok:false,status:'command_failed'})));
      },
      now,
      tick,
      nativeDiagnosticDeadline:session.expiresAt
    });

    if(fatalTransportError)throw fatalTransportError;

    ensureActive();
    log('finalizing');
    const measured=measureInputs(given,dirs.inputs);
    const uploadedFiles=[];
    if(result.patch&&result.diff){
      ensureActive();
      const uploadedPatch=await fileClient.uploadFile({
        name:'patch.diff',
        kind:'patch',
        data:Buffer.from(result.diff,'utf8'),
        contentType:'text/x-diff'
      });
      result.patch={...result.patch,artifactId:uploadedPatch.artifactId};
      uploadedFiles.push(uploadedPatch);
    }

    // One file that cannot be delivered must not cost the report and the rest of the work.
    const rejected=[];
    const spare=async(name,upload,failures=rejected)=>{
      try{return await upload()}catch(err){
        if(err?.code!=='upload_rejected'&&err?.code!=='upload_failed')throw err;
        failures.push({name,reason:err.detail||err.code});
      }
    };
    let diagnosticRef;
    if(job.diagnosticBundle){
      try{
        const bundle=bundleDiagnostics(dirs.out,[...job.outputs,'pdf-sources.json','question.md','lesson.md']);
        // Explicit unknown outputs remain ordinary evidence where possible,
        // but they are never allowed to imply successful declared delivery.
        for(const name of bundle.unexpected)rejected.push({name,reason:'undeclared_output'});
        result.outputFiles=[...bundle.finals,...bundle.unexpected].map(path=>({path}));
        if(bundle.raw)diagnosticRef=await spare('diagnostics.json',()=>fileClient.uploadFile({name:'diagnostics.json',kind:'diagnostic',data:bundle.raw,contentType:'application/json'}));
      }catch(err){
        rejected.push({name:'diagnostics.json',reason:'diagnostic_bundle_invalid'});
        // Preserve ordinary declared outputs; never upload partial scratch.
        result.outputFiles=result.outputFiles.filter(f=>!f.path.startsWith('scratch/'));
      }
    }
    for(const outFile of result.outputFiles){
      ensureActive();
      const uploaded=await spare(outFile.path,()=>fileClient.uploadFile({name:outFile.path,kind:'output',data:readWorkspaceFile(dirs.out,outFile.path,50*1024*1024)}));
      if(uploaded)uploadedFiles.push(uploaded);
    }

    const finalMeasured=job.jointEvidence?measureInputs(given,dirs.inputs):measured;
    const finalPayload={
      // The given files as the computer found them after the agent finished.
      inputs:finalMeasured,
      ...(job.jointEvidence?{jointEvidence:jointEvidenceReceipt(job.jointEvidence,dirs.inputs,finalMeasured)}:{}),
      v:2,
      run:result.run,
      sessionId:session.sessionId,
      status:result.status,
      ...(result.error?{error:result.error}:{}),
      model:result.model,
      tried:result.tried,
      refused:result.refused,
      checks:result.checks,
      summary:result.summary,
      files:result.files,
      artifacts:uploadedFiles,
      ...(diagnosticRef?{diagnostics:diagnosticRef}:{}),
      ...(result.rawRepack?{rawRepack:result.rawRepack}:{}),
      ...(result.nativeModelDiagnostic?{nativeModelDiagnostic:result.nativeModelDiagnostic}:{}),
      ...(rejected.length?{rejected}:{}),
      patch:result.patch,
      setup:result.setup,
      usage:result.usage,
      resources:result.resources,
      minutes:result.minutes,
      transport:transport.stats()
    };

    ensureActive();
    // Persist canonical result.json privately over HTTPS as well.
    // The copy is extra evidence; the result frame below is what delivers the work.
    const persistResult=()=>spare('result.json',()=>fileClient.uploadFile({
      name:'result.json',
      kind:'result',
      data:Buffer.from(JSON.stringify(finalPayload),'utf8'),
      contentType:'application/json'
    }),[]);
    // An empty provider refusal is already recorded by the authenticated terminal
    // result. Do not consume a review evidence slot merely to duplicate it. If WS
    // cannot confirm receipt, retain the existing artifact and HTTPS fallback.
    const emptyProviderRefusal=result.status==='model_limit'&&result.usage.steps===0&&!result.summary.trim()&&
      !result.outputFiles.length&&!result.diff&&!Object.keys(result.files).length;
    if(!emptyProviderRefusal&&!job.rawRepack&&!job.nativeModelDiagnostic)await persistResult();

    // Deliver explicit final result frame over WSS; fall back ONLY to authenticated HTTPS if WSS cannot ack.
    ensureActive();
    const {acked}=await transport.sendResult(finalPayload,session.ackTimeoutMs);
    ensureActive();
    if(!acked){
      if(emptyProviderRefusal&&!job.nativeModelDiagnostic)await persistResult();
      await fileClient.uploadResultFallback({result:finalPayload});
    }

    log('finished',{status:result.status,minutes:result.minutes,events:feed.count,files:uploadedFiles.length});
    return {ok:true,status:result.status,code:'ok',result:finalPayload};
  }catch(err){
    const code=safeErrorCode(err);
    log('failed',{code});
    return {ok:false,status:'error',code};
  }finally{
    terminal?.close();
    desktop?.close();
    if(refreshTimer)clearTimeout(refreshTimer);
    try{transport?.close()}catch{}
    if(dirs){
      if(protectedJoint)releaseJointInputs(protectedJoint,dirs.inputs);
      cleanupWorkspace([dirs.root]);
      log('cleaned');
    }
  }
}
