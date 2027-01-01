// GitHub Actions OIDC identity acquisition and direct session bootstrap/refresh.
import {setTimeout as delay} from 'node:timers/promises';
import {assertSameOriginUrl,parseControlUrl,RUNTIME_CLASSES,WorkerError} from './privacy.mjs';

const JWT_PATTERN=/^[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}$/;
const SESSION_ID_PATTERN=/^[A-Za-z0-9][A-Za-z0-9._-]{7,127}$/;

export function isJwt(value){
  return typeof value==='string'&&value.length<=16384&&JWT_PATTERN.test(value);
}

/** Request a short-lived GitHub Actions OIDC JWT bound to the control-plane audience. */
export async function requestOidcToken({env=process.env,audience,fetchImpl=fetch,timeoutMs=15000,allowLocal=false}={}){
  const rawUrl=env.ACTIONS_ID_TOKEN_REQUEST_URL??'';
  const reqToken=env.ACTIONS_ID_TOKEN_REQUEST_TOKEN??'';
  if(!rawUrl||!reqToken||/\s/.test(reqToken))throw new WorkerError('oidc_failed','missing oidc request env');
  let url;
  try{url=new URL(rawUrl)}catch{throw new WorkerError('oidc_failed','invalid oidc request url')}
  const local=url.hostname==='127.0.0.1'||url.hostname==='localhost';
  if(!(url.protocol==='https:'||(allowLocal&&local&&url.protocol==='http:'))){
    throw new WorkerError('oidc_failed','insecure oidc request url');
  }
  if(audience){
    if(typeof audience!=='string'||audience.length>512)throw new WorkerError('oidc_failed','invalid audience');
    url.searchParams.set('audience',audience);
  }
  let res;
  try{
    res=await fetchImpl(url.href,{
      method:'GET',
      redirect:'error',
      headers:{accept:'application/json',authorization:'Bearer '+reqToken,'user-agent':'oc-worker'},
      signal:AbortSignal.timeout(timeoutMs)
    });
  }catch{throw new WorkerError('oidc_failed','oidc network error')}
  if(!res.ok)throw new WorkerError('oidc_failed','oidc http '+res.status);
  let body;
  try{body=await res.json()}catch{throw new WorkerError('oidc_failed','invalid oidc json')}
  if(!isJwt(body?.value))throw new WorkerError('oidc_failed','invalid oidc jwt');
  return body.value;
}

function validateSessionPayload(raw,controlOrigin,expectedRuntimeClass,allowLocal){
  if(!raw||typeof raw!=='object'||Array.isArray(raw)||raw.v!==1)throw new WorkerError('bootstrap_rejected','bad version');
  if(typeof raw.sessionId!=='string'||!SESSION_ID_PATTERN.test(raw.sessionId))throw new WorkerError('bootstrap_rejected','bad sessionId');
  if(typeof raw.sessionToken!=='string'||raw.sessionToken.length<16||raw.sessionToken.length>4096||/\s/.test(raw.sessionToken)){
    throw new WorkerError('bootstrap_rejected','bad sessionToken');
  }
  const expiresAt=typeof raw.expiresAt==='number'?raw.expiresAt:Date.parse(raw.expiresAt??'');
  if(!Number.isFinite(expiresAt)||expiresAt<=Date.now())throw new WorkerError('bootstrap_rejected','expired session');
  const wsUrl=assertSameOriginUrl(controlOrigin,raw.wsUrl,{protocols:allowLocal?['wss:','ws:']:['wss:'],allowLocal});
  const filesUrl=assertSameOriginUrl(controlOrigin,raw.filesUrl,{protocols:allowLocal?['https:','http:']:['https:'],allowLocal});
  const runtimeClass=raw.runtimeClass??expectedRuntimeClass;
  if(!RUNTIME_CLASSES.has(runtimeClass))throw new WorkerError('runtime_boundary_violation','unknown server runtimeClass');
  // A public runner can never be escalated into claiming a private runtime boundary by the server payload.
  if(expectedRuntimeClass==='public'&&runtimeClass!=='public'){
    throw new WorkerError('runtime_boundary_violation','cannot escalate public runtime');
  }
  if(!raw.job||typeof raw.job!=='object'||Array.isArray(raw.job))throw new WorkerError('invalid_job','missing job');
  const clampInt=(v,min,max,def)=>Number.isInteger(v)&&v>=min&&v<=max?v:def;
  return {
    v:1,
    sessionId:raw.sessionId,
    sessionToken:raw.sessionToken,
    expiresAt,
    wsUrl,
    filesUrl,
    runtimeClass,
    heartbeatMs:clampInt(raw.heartbeatMs,1000,120000,15000),
    ackTimeoutMs:clampInt(raw.ackTimeoutMs,1000,120000,15000),
    maxFrameBytes:clampInt(raw.maxFrameBytes,16384,4*1024*1024,262144),
    maxFileBytes:clampInt(raw.maxFileBytes,1024,256*1024*1024,50*1024*1024),
    chunkedFiles:raw.chunkedFiles===true,
    job:raw.job
  };
}

/**
 * Exchange the GitHub OIDC JWT + opaque launch reference for a short-lived job-scoped session and private job payload.
 * Fail-closed immediately on 4xx (invalid OIDC, replay, wrong workflow/actor, expired launch); bounded retry on pending launch (409), transient 5xx/network.
 */
export async function bootstrapSession({
  controlUrl,oidcToken,identity,capabilities={},fetchImpl=fetch,timeoutMs=20000,maxAttempts=6,baseBackoffMs=1000,allowLocal=false
}){
  const origin=parseControlUrl(controlUrl,{allowLocal});
  if(!isJwt(oidcToken))throw new WorkerError('oidc_failed','invalid oidc jwt');
  const advertised={
    protocol:1,
    node:process.version,
    platform:process.platform,
    arch:process.arch,
    features:['wss','https-files','repo-free','dynamic-tools','desktop','browser','mcp','artifacts','joint-evidence-v1','joint-proof-v1','declared-diagnostic-v1','inputs-100-v1',...(process.platform==='linux'?['raw-xz-repack-v1','native-model-diagnostic-v1']:[])],
    ...capabilities
  };
  // No override can advertise the Linux-only bounded native recipe on another OS.
  if(process.platform!=='linux'&&Array.isArray(advertised.features))advertised.features=advertised.features.filter(f=>!['raw-xz-repack-v1','native-model-diagnostic-v1'].includes(f));
  const payload=JSON.stringify({
    v:1,
    launchRef:identity.launchRef,
    runId:identity.run,
    runAttempt:identity.attempt??1,
    repository:identity.repo,
    workflowRef:identity.workflowRef??'',
    sha:identity.sha,
    actor:identity.actor??'',
    runtimeClass:identity.runtimeClass??'public',
    capabilities:advertised
  });
  let lastErr;
  for(let attempt=1;attempt<=maxAttempts;attempt++){
    try{
      const res=await fetchImpl(origin+'/worker/v1/bootstrap',{
        method:'POST',
        redirect:'error',
        headers:{
          'content-type':'application/json',
          accept:'application/json',
          authorization:'Bearer '+oidcToken,
          'x-oc-worker-protocol':'1',
          'user-agent':'oc-worker'
        },
        body:payload,
        signal:AbortSignal.timeout(timeoutMs)
      });
      if(res.status>=400&&res.status<500&&res.status!==409){
        throw new WorkerError('bootstrap_rejected','http '+res.status);
      }
      if(!res.ok){
        lastErr=new WorkerError('bootstrap_failed','http '+res.status);
      }else{
        let body;
        try{body=await res.json()}catch{throw new WorkerError('bootstrap_rejected','malformed json')}
        return validateSessionPayload(body,origin,identity.runtimeClass??'public',allowLocal);
      }
    }catch(err){
      if(err instanceof WorkerError&&(err.code==='bootstrap_rejected'||err.code==='runtime_boundary_violation'||err.code==='invalid_job'||err.code==='invalid_control_url')){
        throw err;
      }
      lastErr=err instanceof WorkerError?err:new WorkerError('bootstrap_failed','network error');
    }
    if(attempt<maxAttempts){
      const jitter=Math.floor(Math.random()*Math.max(10,Math.floor(baseBackoffMs/2)));
      await delay(Math.min(8000,baseBackoffMs*(2**(attempt-1)))+jitter);
    }
  }
  throw lastErr??new WorkerError('bootstrap_failed','exhausted');
}

/** Renew a short-lived session token during long-running jobs. */
export async function refreshSession({controlUrl,sessionId,sessionToken,oidcToken,fetchImpl=fetch,timeoutMs=15000,allowLocal=false}){
  const origin=parseControlUrl(controlUrl,{allowLocal});
  if(!SESSION_ID_PATTERN.test(sessionId??'')||!sessionToken)throw new WorkerError('bootstrap_rejected','missing session');
  let res;
  try{
    res=await fetchImpl(origin+'/worker/v1/session/refresh',{
      method:'POST',
      redirect:'error',
      headers:{
        'content-type':'application/json',
        accept:'application/json',
        authorization:'Bearer '+sessionToken,
        'x-oc-session-id':sessionId,
        'x-oc-worker-protocol':'1',
        'user-agent':'oc-worker'
      },
      body:JSON.stringify({v:1,sessionId,...(oidcToken?{oidcToken}:{})}),
      signal:AbortSignal.timeout(timeoutMs)
    });
  }catch{throw new WorkerError('bootstrap_failed','refresh network error')}
  if(res.status>=400&&res.status<500)throw new WorkerError('bootstrap_rejected','refresh http '+res.status);
  if(!res.ok)throw new WorkerError('bootstrap_failed','refresh http '+res.status);
  let body;
  try{body=await res.json()}catch{throw new WorkerError('bootstrap_rejected','refresh bad json')}
  const expiresAt=typeof body?.expiresAt==='number'?body.expiresAt:Date.parse(body?.expiresAt??'');
  if(typeof body?.sessionToken!=='string'||body.sessionToken.length<16||/\s/.test(body.sessionToken)||!Number.isFinite(expiresAt)||expiresAt<=Date.now()){
    throw new WorkerError('bootstrap_rejected','invalid refresh response');
  }
  return {sessionToken:body.sessionToken,expiresAt};
}
