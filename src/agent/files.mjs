// Authenticated private HTTPS file transfer and integrity-verified archive extraction.
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {closeSync,constants,fstatSync,lstatSync,mkdirSync,openSync,readSync,realpathSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {assertSameOriginUrl,parseControlUrl,WorkerError} from './privacy.mjs';

const ARTIFACT_ID_PATTERN=/^[A-Za-z0-9][A-Za-z0-9._-]{1,127}$/;
const SHA256_PATTERN=/^[a-f0-9]{64}$/;
const FILE_KIND_PATTERN=/^[a-z][a-z0-9_-]{0,31}$/;
const TAR_BIN=process.platform==='win32'?'tar':'/usr/bin/tar';
const CHUNK_BYTES=2*1024*1024;

/** Validate a relative file path (no absolute paths, no drive letters, no traversal, no NUL). */
export function safeRelPath(raw){
  if(typeof raw!=='string'||!raw||raw.length>240||raw.includes('\0')||raw.includes('\\'))return null;
  if(raw.startsWith('/')||/^[A-Za-z]:/.test(raw))return null;
  const parts=raw.split('/');
  if(parts.some(p=>!p||p==='.'||p==='..'||/[\r\n]/.test(p)))return null;
  return parts.join('/');
}

/** Output and evidence may be agent-created. Never carry a symlink, hardlink or device into private evidence. */
export function workspaceFile(root,raw,maxBytes){
  const rel=safeRelPath(raw);
  if(!rel)return null;
  try{
    let path=resolve(root);
    const base=lstatSync(path);
    if(!base.isDirectory()||base.isSymbolicLink())return null;
    const parts=rel.split('/');
    for(let i=0;i<parts.length;i++){
      path=join(path,parts[i]);
      const st=lstatSync(path);
      if(st.isSymbolicLink())return null;
      if(i<parts.length-1){if(!st.isDirectory())return null;continue}
      if(!st.isFile()||st.nlink!==1||st.size>maxBytes)return null;
      return {path,stat:st};
    }
  }catch{}
  return null;
}

export function readWorkspaceFile(root,rel,maxBytes){
  const item=workspaceFile(root,rel,maxBytes);
  if(!item)throw new WorkerError('upload_rejected','unsafe or missing output file');
  let fd;
  try{
    fd=openSync(item.path,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
    const opened=fstatSync(fd);
    if(!opened.isFile()||opened.nlink!==1||opened.dev!==item.stat.dev||opened.ino!==item.stat.ino||opened.size>maxBytes)throw Error('changed file');
    // Linux can prove the opened descriptor still lies at the exact workspace-relative path.
    if(process.platform==='linux'&&realpathSync('/proc/self/fd/'+fd)!==realpathSync(item.path))throw Error('changed path');
    const again=workspaceFile(root,rel,maxBytes);
    if(!again||again.stat.dev!==opened.dev||again.stat.ino!==opened.ino)throw Error('changed file');
    const bytes=Buffer.alloc(opened.size);let off=0;
    while(off<bytes.length){const count=readSync(fd,bytes,off,bytes.length-off,null);if(!count)throw Error('file shrank');off+=count}
    if(readSync(fd,Buffer.alloc(1),0,1,null)!==0||fstatSync(fd).size!==opened.size)throw Error('file grew');
    return bytes;
  }catch{throw new WorkerError('upload_rejected','unsafe or changed output file')}
  finally{if(fd!==undefined)closeSync(fd)}
}


/** Create an input exclusively under the session input directory; never overwrite agent-created paths. */
export function writeWorkspaceFile(root,raw,data){
  const rel=safeRelPath(raw);
  if(!rel)throw new WorkerError('artifact_rejected','unsafe input path');
  let fd;
  try{
    let parent=resolve(root);
    if(process.platform==='linux'){
      fd=openSync(parent,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
      parent='/proc/self/fd/'+fd;
    }else{
      const base=lstatSync(parent);
      if(!base.isDirectory()||base.isSymbolicLink())throw Error('unsafe root');
    }
    const parts=rel.split('/');
    for(const part of parts.slice(0,-1)){
      const next=join(parent,part);
      try{mkdirSync(next,{mode:0o700})}catch(err){if(err.code!=='EEXIST')throw err}
      if(process.platform==='linux'){
        const n=openSync(next,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
        closeSync(fd);fd=n;parent='/proc/self/fd/'+fd;
      }else{
        const st=lstatSync(next);
        if(!st.isDirectory()||st.isSymbolicLink())throw Error('unsafe directory');
        parent=next;
      }
    }
    writeFileSync(join(parent,parts.at(-1)),data,{mode:0o600,flag:'wx'});
  }catch{throw new WorkerError('artifact_rejected','unsafe or existing input path')}
  finally{if(fd!==undefined)closeSync(fd)}
}

async function readBoundedBuffer(res,maxBytes){
  const lenHeader=res.headers.get('content-length');
  if(lenHeader!==null){
    const declared=Number(lenHeader);
    if(Number.isFinite(declared)&&declared>maxBytes){
      await res.body?.cancel().catch(()=>{});
      throw new WorkerError('artifact_rejected','content-length exceeds max');
    }
  }
  if(!res.body){
    const buf=Buffer.from(await res.arrayBuffer());
    if(buf.length>maxBytes)throw new WorkerError('artifact_rejected','body exceeds max');
    return buf;
  }
  const chunks=[];
  let total=0;
  for await(const chunk of res.body){
    const buf=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk);
    total+=buf.length;
    if(total>maxBytes){
      await res.body.cancel().catch(()=>{});
      throw new WorkerError('artifact_rejected','stream exceeds max');
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks,total);
}

/** Verify tar archive entries before extracting: reject traversal, absolute paths, symlinks, hardlinks, devices. */
export function inspectTarEntries(archiveBuffer,{maxEntries=5000,tarBin=TAR_BIN}={}){
  let listing;
  try{
    listing=execFileSync(tarBin,['-tvzf','-'],{input:archiveBuffer,maxBuffer:8*1024*1024,stdio:['pipe','pipe','pipe']}).toString('utf8');
  }catch{
    throw new WorkerError('artifact_integrity_failed','archive listing failed');
  }
  const lines=listing.split(/\r?\n/).filter(Boolean);
  if(lines.length>maxEntries)throw new WorkerError('artifact_rejected','archive entry count exceeded');
  const entries=[];
  for(const line of lines){
    const typeChar=line[0];
    // Allow only regular files ('-') and directories ('d'). Reject symlinks ('l'), hardlinks ('h'), devices ('b','c','p').
    if(typeChar!=='-'&&typeChar!=='d')throw new WorkerError('artifact_rejected','disallowed archive entry type');
    // Match the path after the timestamp field in GNU/BSD tar -tv output.
    const match=/\s\d{2}:\d{2}(?::\d{2})?\s+(.+)$/.exec(line);
    const rawName=(match?.[1]??'').trim().replace(/^\.\//,'').replace(/\/$/,'');
    if(!rawName||rawName==='.')continue;
    if(rawName.includes(' -> ')||rawName.includes(' link to '))throw new WorkerError('artifact_rejected','link entry');
    const clean=safeRelPath(rawName);
    if(!clean)throw new WorkerError('artifact_rejected','unsafe archive path');
    entries.push(clean);
  }
  return entries;
}

/** A busy or slow server has not refused anything: the same request may pass a moment later. */
const busy=status=>status===408||status===429;
/** The server's short code for a refusal, when it sends one. */
async function refusal(res){
  let code;
  try{code=(await res.json())?.error}catch{}
  return typeof code==='string'&&/^[a-z_]{1,40}$/.test(code)?code:'http_'+res.status;
}

export function createFileClient({
  controlUrl,filesUrl,sessionId,sessionToken,maxFileBytes=50*1024*1024,chunkedFiles=false,
  fetchImpl=fetch,timeoutMs=60000,maxAttempts=3,baseBackoffMs=500,allowLocal=false,tarBin=TAR_BIN
}){
  const origin=parseControlUrl(controlUrl,{allowLocal});
  const endpoint=assertSameOriginUrl(origin,filesUrl,{protocols:allowLocal?['https:','http:']:['https:'],allowLocal}).replace(/\/+$/,'');
  let token=sessionToken;

  const authHeaders=(extra={})=>({
    authorization:'Bearer '+token,
    'x-oc-session-id':sessionId,
    'x-oc-worker-protocol':'1',
    'user-agent':'oc-worker',
    ...extra
  });

  async function withRetry(fn,rejectCode,failCode){
    let lastErr;
    for(let attempt=1;attempt<=maxAttempts;attempt++){
      try{
        return await fn();
      }catch(err){
        if(err instanceof WorkerError&&err.code===rejectCode)throw err;
        if(err instanceof WorkerError&&err.code==='artifact_integrity_failed')throw err;
        lastErr=err instanceof WorkerError?err:new WorkerError(failCode,'network error');
      }
      if(attempt<maxAttempts){
        await delay(baseBackoffMs*(2**(attempt-1)));
      }
    }
    throw lastErr??new WorkerError(failCode,'exhausted');
  }

  return {
    updateToken(nextToken){
      if(typeof nextToken==='string'&&nextToken.length>=16&&!/\s/.test(nextToken))token=nextToken;
    },

    /** Upload a private file/artifact to OC Platform over authenticated HTTPS and verify returned digest. */
    async uploadFile({name,kind='output',data,contentType='application/octet-stream',idempotencyKey}){
      const safeName=safeRelPath(name);
      if(!safeName)throw new WorkerError('upload_rejected','unsafe file name');
      if(!FILE_KIND_PATTERN.test(kind))throw new WorkerError('upload_rejected','invalid file kind');
      const body=Buffer.isBuffer(data)?data:Buffer.from(String(data??''),'utf8');
      if(body.length>maxFileBytes)throw new WorkerError('upload_rejected','file exceeds maxFileBytes');
      const sha256=createHash('sha256').update(body).digest('hex');
      const proposedKey=`${sessionId}:${kind}:${safeName}:${sha256.slice(0,16)}`;
      const key=idempotencyKey||(proposedKey.length<=200?proposedKey:`${sessionId}:${createHash('sha256').update(proposedKey).digest('hex')}`);
      const details={
        'content-type':contentType,accept:'application/json','x-oc-file-name':safeName,
        'x-oc-file-kind':kind,'x-oc-sha256':sha256,'idempotency-key':key
      };
      const post=async(chunk,partHeaders={})=>{
        const res=await fetchImpl(endpoint,{
          method:'POST',redirect:'error',headers:authHeaders({...details,...partHeaders}),
          body:chunk,signal:AbortSignal.timeout(timeoutMs)
        });
        if(res.status>=400&&res.status<500&&!busy(res.status))throw new WorkerError('upload_rejected',await refusal(res));
        if(!res.ok)throw new WorkerError('upload_failed','http_'+res.status);
        let meta;
        try{meta=await res.json()}catch{throw new WorkerError('upload_failed','bad json')}
        return {status:res.status,meta};
      };
      const receipt=meta=>{
        if(!meta||typeof meta.artifactId!=='string'||!ARTIFACT_ID_PATTERN.test(meta.artifactId))throw new WorkerError('upload_failed','missing artifactId');
        if(meta.sha256!==sha256||meta.bytes!==body.length)throw new WorkerError('upload_failed','digest or size mismatch');
        return {artifactId:meta.artifactId,name:safeName,kind,sha256,bytes:body.length};
      };
      if(!chunkedFiles||body.length<=CHUNK_BYTES){
        return withRetry(async()=>receipt((await post(body)).meta),'upload_rejected','upload_failed');
      }
      const count=Math.ceil(body.length/CHUNK_BYTES);
      // A lost HTTP reply resends only that part. If the platform restarted and
      // forgot earlier parts, a bounded second pass recreates the missing data.
      for(let pass=0;pass<2;pass++){
        for(let index=0;index<count;index++){
          const piece=body.subarray(index*CHUNK_BYTES,(index+1)*CHUNK_BYTES);
          const headers={'x-oc-chunk-index':String(index),'x-oc-chunk-count':String(count),
            'x-oc-total-bytes':String(body.length),'x-oc-chunk-sha256':createHash('sha256').update(piece).digest('hex')};
          const result=await withRetry(async()=>{
            const {status,meta}=await post(piece,headers);
            if(status===201)return receipt(meta);
            if(status!==202||meta?.part!==index)throw new WorkerError('upload_failed','invalid part acknowledgement');
            return null;
          },'upload_rejected','upload_failed');
          if(result)return result;
        }
      }
      throw new WorkerError('upload_failed','incomplete chunk transfer');
    },

    /** Download a private file/artifact over authenticated HTTPS and verify exact SHA-256 and size cap. */
    async downloadFile({artifactId,expectedSha256,maxBytes=maxFileBytes,deadlineAt}){
      if(typeof artifactId!=='string'||!ARTIFACT_ID_PATTERN.test(artifactId)){
        throw new WorkerError('artifact_rejected','invalid artifactId');
      }
      if(typeof expectedSha256!=='string'||!SHA256_PATTERN.test(expectedSha256)){
        throw new WorkerError('artifact_rejected','invalid expectedSha256');
      }
      const cap=Math.min(maxBytes,maxFileBytes);
      return withRetry(async()=>{
        const remaining=deadlineAt===undefined?timeoutMs:Math.min(timeoutMs,deadlineAt-Date.now());
        if(!Number.isFinite(remaining)||remaining<=0)throw new WorkerError('artifact_rejected','bounded input preparation deadline');
        const res=await fetchImpl(endpoint+'/'+encodeURIComponent(artifactId),{
          method:'GET',
          redirect:'error',
          headers:authHeaders({accept:'application/octet-stream'}),
          signal:AbortSignal.timeout(remaining)
        });
        if(res.status>=400&&res.status<500)throw new WorkerError('artifact_rejected','http '+res.status);
        if(!res.ok)throw new WorkerError('upload_failed','download http '+res.status);
        const buf=await readBoundedBuffer(res,cap);
        if(deadlineAt!==undefined&&Date.now()>deadlineAt)throw new WorkerError('artifact_rejected','bounded input preparation deadline');
        const actual=createHash('sha256').update(buf).digest('hex');
        if(actual!==expectedSha256)throw new WorkerError('artifact_integrity_failed','sha256 mismatch');
        return buf;
      },'artifact_rejected','upload_failed');
    },

    /** Download a tar.gz archive, verify SHA-256 and tar entry safety, then extract to destDir. */
    async downloadAndExtractArchive({artifactId,expectedSha256,destDir,maxBytes=maxFileBytes}){
      const buf=await this.downloadFile({artifactId,expectedSha256,maxBytes});
      inspectTarEntries(buf,{tarBin});
      mkdirSync(destDir,{recursive:true,mode:0o700});
      const args=process.platform==='win32'?['-xzf','-']:['-xzf','-','--no-same-owner','--no-same-permissions'];
      try{
        execFileSync(tarBin,args,{cwd:destDir,input:buf,stdio:['pipe','pipe','pipe']});
      }catch{
        throw new WorkerError('artifact_integrity_failed','archive extract failed');
      }
      return destDir;
    },

    /** Authenticated HTTPS fallback for final result delivery if WSS cannot reconnect before shutdown. */
    async uploadResultFallback({result,idempotencyKey}){
      const body=JSON.stringify({v:1,sessionId,result});
      const key=idempotencyKey||`${sessionId}:result`;
      return withRetry(async()=>{
        const res=await fetchImpl(origin+'/worker/v1/result',{
          method:'POST',
          redirect:'error',
          headers:authHeaders({
            'content-type':'application/json',
            accept:'application/json',
            'idempotency-key':key
          }),
          body,
          signal:AbortSignal.timeout(timeoutMs)
        });
        if(res.status>=400&&res.status<500&&!busy(res.status))throw new WorkerError('upload_rejected','result fallback http '+res.status);
        if(!res.ok)throw new WorkerError('upload_failed','result fallback http '+res.status);
        return true;
      },'upload_rejected','upload_failed');
    }
  };
}
