import {createHash} from 'node:crypto';
import {get} from 'node:https';
import {createWriteStream,readFileSync,lstatSync,mkdtempSync,mkdirSync,chmodSync,
 rmSync,readdirSync,statSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';

const fail=()=>{throw Error('Public lock cache preparation rejected');};
const sha256=b=>createHash('sha256').update(b).digest('hex');
const maxItems=1000,maxTotal=256*1024*1024,maxTarball=48*1024*1024;
const isText=x=>typeof x==='string'&&x.length>0&&x.length<600;
const platformMatches=(list,wanted)=>{
 if(list===undefined)return true;
 if(!Array.isArray(list)||!list.length||list.some(s=>typeof s!=='string'||!/^[!a-z0-9._-]+$/.test(s)))fail();
 return !list.includes('!'+wanted)&&(!list.some(s=>!s.startsWith('!'))||list.includes(wanted));
};
export function inspectPublicLock(bytes,expectedSha256){
 if(!Buffer.isBuffer(bytes)||bytes.length<50||bytes.length>1048576||
    !/^[a-f0-9]{64}$/.test(expectedSha256)||sha256(bytes)!==expectedSha256)fail();
 let lock;
 try{lock=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}catch{fail();}
 if(!lock||lock.lockfileVersion!==3||!lock.packages||
    typeof lock.packages!=='object'||Array.isArray(lock.packages)||!lock.packages[''])fail();
 const out=[],names=new Set();
 const entries=Object.entries(lock.packages);
 if(entries.length>maxItems+1||entries.length<2)fail();
 for(const [path,p] of entries){
  if(!path)continue;
  if(!/^node_modules\/(?:@[\w.-]+\/)?[\w.-]+(?:\/node_modules\/(?:@[\w.-]+\/)?[\w.-]+)*$/.test(path)||
     names.has(path.toLowerCase())||!p||typeof p!=='object'||Array.isArray(p))fail();
  names.add(path.toLowerCase());
  if(!isText(p.resolved)||!isText(p.integrity)||!/^(?:sha512)-[A-Za-z0-9+/]{86}==$/.test(p.integrity))fail();
  let url;
  try{url=new URL(p.resolved);}catch{fail();}
  if(url.protocol!=='https:'||url.host!=='registry.npmjs.org'||url.username||url.password||
    url.search||url.hash||url.pathname.length>500||!url.pathname.includes('/-/')||
    !url.pathname.endsWith('.tgz'))fail();
  const applicable=platformMatches(p.os,'linux')&&platformMatches(p.cpu,'x64')&&
   platformMatches(p.libc,'glibc');
  if(!applicable&&!p.optional)fail();
  if(applicable)out.push({path,url:url.href,integrity:p.integrity});
 }
 if(!out.length||out.length>maxItems)return fail();
 return out;
}
async function downloadOne(item,file,deadline,signal){
 const url=new URL(item.url);
 if(Date.now()>deadline)fail();
 const maxTime=Math.min(20000,deadline-Date.now());
 const response=await new Promise((res,rej)=>{
  const req=get(url,{timeout:maxTime,signal,headers:{Accept:'application/octet-stream','Accept-Encoding':'identity'}},res);
  req.on('timeout',()=>req.destroy(Error('timeout')));req.on('error',rej);
 });
 if(response.statusCode!==200){response.destroy();fail();}
 const size=Number(response.headers['content-length']);
 if(Number.isFinite(size)&&size>maxTarball)fail();
 const hash=createHash('sha512'),parts=[];let bytes=0;
 for await(const part of response){
  bytes+=part.length;
  if(bytes>maxTarball||Date.now()>deadline){response.destroy();fail();}
  hash.update(part);parts.push(part);
 }
 if(!bytes||hash.digest('base64')!==item.integrity.slice(7))fail();
 const data=Buffer.concat(parts);
 const fs=await import('node:fs');
 fs.writeFileSync(file,data,{flag:'wx',mode:0o600});
 return bytes;
}
// Fetch ONLY exact pinned public-registry tarballs, verify SHA512 before
// adding local tarballs to the isolated npm content cache. No lifecycle
// scripts, no Git credentials, no target code, no persistent shared cache.
export async function preparePublicNpmCache({snapshotPath,contract}){
 if(process.platform!=='linux'||typeof snapshotPath!=='string'||!snapshotPath||
    resolve(snapshotPath)!==snapshotPath||!contract||!Array.isArray(contract.files))fail();
 const allowed=contract.files.find(x=>x.path==='package-lock.json');
 if(!allowed||typeof allowed.sha256!=='string')fail();
 const src=join(snapshotPath,'package-lock.json');
 if(!lstatSync(src).isFile())fail();
 const items=inspectPublicLock(readFileSync(src),allowed.sha256);
 const root=mkdtempSync(join(tmpdir(),'oc-public-cache-'));
 const tarballs=join(root,'tarballs'),cache=join(root,'cache');
 const deadline=Date.now()+240000;
 try{
  mkdirSync(tarballs,{mode:0o700});mkdirSync(cache,{mode:0o755});
  let cursor=0,total=0;
  const saved=new Array(items.length);
  // Fail one -> abort the other in-flight requests, then await ALL
  // workers before removing any temporary files. A plain Promise.all
  // rejects early and can race with cleanup/writers still running.
  const cancel=new AbortController();
  const threads=Array.from({length:Math.min(8,items.length)},async()=>{
   try{
    for(;;){
     if(cancel.signal.aborted)return;
     const n=cursor++;
     if(n>=items.length)return;
     const file=join(tarballs,String(n)+'.tgz');
     const size=await downloadOne(items[n],file,deadline,cancel.signal);
     total+=size;if(total>maxTotal)fail();
     saved[n]=file;
    }
   }catch(error){
    cancel.abort();
    throw error;
   }
  });
  const settled=await Promise.allSettled(threads);
  if(settled.some(result=>result.status==='rejected')||saved.some(file=>!file))fail();
  const env={PATH:process.env.PATH||'/usr/local/bin:/usr/bin:/bin',HOME:root,
   npm_config_cache:cache,npm_config_userconfig:join(root,'user.npmrc'),
   npm_config_globalconfig:join(root,'global.npmrc'),npm_config_offline:'true',
   npm_config_update_notifier:'false',CI:'true'};
  const r=spawnSync('npm',['cache','add',...saved,'--offline','--ignore-scripts','--no-audit','--no-fund'],
   {env,stdio:['ignore','pipe','pipe'],timeout:60000,maxBuffer:65536});
  if(r.error||r.status!==0)fail();
  rmSync(tarballs,{recursive:true,force:true});
  chmodSync(root,0o755);chmodSync(cache,0o755);
  function readable(dir){
   for(const name of readdirSync(dir)){
    const path=join(dir,name),st=lstatSync(path);
    if(st.isSymbolicLink())fail();
    if(st.isDirectory()){chmodSync(path,0o755);readable(path);}
    else if(st.isFile())chmodSync(path,0o644);
    else fail();
   }
  }
  readable(cache);
  return {cachePath:cache,packageCount:items.length,tarballBytes:total,
   cleanup:()=>rmSync(root,{recursive:true,force:true})};
 }catch{rmSync(root,{recursive:true,force:true});fail();}
}
