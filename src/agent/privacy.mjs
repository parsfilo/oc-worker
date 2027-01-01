// Universal privacy helpers, origin validation, trust-boundary checks and deny-by-default public logging.
import {isIP} from 'node:net';

export const CREDENTIAL_PATTERN=/gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|dp\.[a-z]{2,8}\.[A-Za-z0-9._-]{16,}|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)|AKIA[0-9A-Z]{16}|xox[abpr]-[A-Za-z0-9-]{10,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|(?:^|[\s"'=:])sk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}/;
const CREDENTIAL_GLOBAL=new RegExp(CREDENTIAL_PATTERN.source,'g');

export const RUNTIME_CLASSES=new Set(['public','private']);
export const DATA_CLASSES=new Set(['public','synthetic','owner_source','private','confidential']);

const PUBLIC_STATES=new Set(['starting','preflight','bootstrapping','connected','preparing','running','finalizing','finished','failed','cleaned']);
const PUBLIC_STATUSES=new Set(['done','stopped','cancelled','timeout','model_limit','provider_unavailable','checks_failed','missing_output','question','crashed','error']);
const PUBLIC_CODES=new Set([
  'ok','invalid_environment','invalid_control_url','oidc_failed','bootstrap_rejected','bootstrap_failed',
  'runtime_boundary_violation','invalid_job','transport_rejected','transport_failed','workspace_failed',
  'artifact_rejected','artifact_integrity_failed','upload_rejected','upload_failed','execution_error','cancelled'
]);

export class WorkerError extends Error{
  constructor(code,detail=''){
    const safeCode=PUBLIC_CODES.has(code)?code:'execution_error';
    super(safeCode);
    this.name='WorkerError';
    this.code=safeCode;
    // Never logged to public stdout/stderr; available only to in-process handlers and tests.
    Object.defineProperty(this,'detail',{value:String(detail||''),enumerable:false});
  }
}

export const hasCredential=value=>CREDENTIAL_PATTERN.test(typeof value==='string'?value:JSON.stringify(value??''));

export const scrubSecrets=value=>String(value??'').replace(CREDENTIAL_GLOBAL,'[redacted]');

/**
 * Deny-by-default public logger. Only allowlisted state names, statuses, error codes and counters may appear
 * on public CI stdout/stderr. Arbitrary strings, paths, URLs, prompts and errors are structurally impossible.
 */
export function publicLog(state,fields={},write=line=>process.stdout.write(line+'\n')){
  const parts=['[worker]','state='+(PUBLIC_STATES.has(state)?state:'unknown')];
  if(fields.status!==undefined&&PUBLIC_STATUSES.has(fields.status))parts.push('status='+fields.status);
  if(fields.code!==undefined&&PUBLIC_CODES.has(fields.code))parts.push('code='+fields.code);
  if(Number.isInteger(fields.httpStatus)&&fields.httpStatus>=100&&fields.httpStatus<=599)parts.push('http='+fields.httpStatus);
  if(Number.isInteger(fields.events)&&fields.events>=0)parts.push('events='+fields.events);
  if(Number.isInteger(fields.files)&&fields.files>=0)parts.push('files='+fields.files);
  if(typeof fields.minutes==='number'&&Number.isFinite(fields.minutes)&&fields.minutes>=0)parts.push('minutes='+Math.round(fields.minutes*10)/10);
  write(parts.join(' '));
}

export function safeErrorCode(err){
  if(err instanceof WorkerError&&PUBLIC_CODES.has(err.code))return err.code;
  return 'execution_error';
}

function isLocalHost(hostname){
  return hostname==='localhost'||hostname==='127.0.0.1'||hostname==='[::1]'||hostname==='::1';
}

function isDisallowedProdHost(hostname){
  const host=hostname.replace(/^\[|\]$/g,'').toLowerCase();
  if(!host||isIP(host)!==0)return true;
  if(host==='localhost'||host.endsWith('.local')||host.endsWith('.internal')||host.endsWith('.localhost'))return true;
  return !host.includes('.');
}

/** Validate the control-plane origin URL. Production requires HTTPS with a public DNS hostname and no credentials/query. */
export function parseControlUrl(raw,{allowLocal=false}={}){
  if(typeof raw!=='string'||!raw.trim()||raw.length>512)throw new WorkerError('invalid_control_url','missing control url');
  let url;
  try{url=new URL(raw.trim())}catch{throw new WorkerError('invalid_control_url','malformed url')}
  if(url.username||url.password||url.search||url.hash)throw new WorkerError('invalid_control_url','credentials or query in url');
  if(url.pathname&&url.pathname!=='/')throw new WorkerError('invalid_control_url','unexpected base path');
  const local=isLocalHost(url.hostname);
  if(allowLocal&&local){
    if(url.protocol!=='https:'&&url.protocol!=='http:')throw new WorkerError('invalid_control_url','bad local protocol');
  }else{
    if(url.protocol!=='https:')throw new WorkerError('invalid_control_url','https required');
    if(isDisallowedProdHost(url.hostname))throw new WorkerError('invalid_control_url','disallowed control host');
  }
  return url.origin;
}

/** Ensure server-provided wsUrl / filesUrl stay on the exact same origin and never embed tokens or queries. */
export function assertSameOriginUrl(controlOrigin,candidate,{protocols,allowLocal=false}={}){
  const base=new URL(parseControlUrl(controlOrigin,{allowLocal}));
  if(typeof candidate!=='string'||!candidate.trim()||candidate.length>1024)throw new WorkerError('invalid_control_url','missing endpoint url');
  let url;
  try{url=new URL(candidate.trim())}catch{throw new WorkerError('invalid_control_url','malformed endpoint url')}
  if(url.username||url.password||url.search||url.hash)throw new WorkerError('invalid_control_url','endpoint must not contain credentials or query');
  if(!protocols.includes(url.protocol))throw new WorkerError('invalid_control_url','disallowed endpoint protocol');
  if(url.host!==base.host)throw new WorkerError('invalid_control_url','endpoint origin mismatch');
  if(!url.pathname.startsWith('/worker/'))throw new WorkerError('invalid_control_url','endpoint outside /worker/');
  return url.href;
}

/**
 * Enforce execution confidentiality boundary (#173, #178, #179, #183).
 * Unknown data classes fail closed. Public runtimes reject private/confidential data and private repos.
 * `owner_source` is source its owner released for these runtimes: it comes only as a bundle the control plane
 * has filtered, never with a repository credential.
 */
export function enforceRuntimeBoundary({runtimeClass,dataClass,workspace}={}){
  if(!RUNTIME_CLASSES.has(runtimeClass))throw new WorkerError('runtime_boundary_violation','unknown runtime class');
  if(!DATA_CLASSES.has(dataClass))throw new WorkerError('runtime_boundary_violation','unknown data class');
  if(runtimeClass==='public'){
    if(dataClass==='owner_source'){
      if(workspace&&(workspace.mode!=='git'||workspace.visibility!=='private'||!workspace.bundleArtifactId||workspace.token)){
        throw new WorkerError('runtime_boundary_violation','owner source without a filtered bundle');
      }
      return {runtimeClass,dataClass};
    }
    if(dataClass!=='public'&&dataClass!=='synthetic'){
      throw new WorkerError('runtime_boundary_violation','confidential data on public runtime');
    }
    if(workspace&&workspace.mode==='git'){
      if(workspace.visibility!=='public')throw new WorkerError('runtime_boundary_violation','private repo on public runtime');
      if(workspace.token)throw new WorkerError('runtime_boundary_violation','repo credential on public runtime');
    }
  }
  return {runtimeClass,dataClass};
}

/** Return encoded variants of a canary string for negative leak testing. */
export function canaryVariants(canary){
  const buf=Buffer.from(canary,'utf8');
  return [
    canary,
    buf.toString('base64'),
    buf.toString('base64url'),
    buf.toString('hex'),
    encodeURIComponent(canary)
  ];
}

/**
 * A crash nobody caught would print its message, and with it pieces of the job, to the public log.
 * Only a fixed code is written instead, and warnings of the runtime stay silent.
 */
export function quietCrashes(proc=process,log=publicLog){
  proc.removeAllListeners('warning');
  for(const event of ['uncaughtException','unhandledRejection'])proc.on(event,()=>{
    try{log('failed',{code:'execution_error'})}finally{proc.exit(1)}
  });
}
