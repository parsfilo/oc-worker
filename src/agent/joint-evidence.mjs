// Exact controller-authenticated manifest bundle. No zip/tar, no extraction, no new URLs.
import {createHash} from 'node:crypto';
import {chmodSync,lstatSync,opendirSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {safeRelPath} from './files.mjs';
import {WorkerError} from './privacy.mjs';
export const JOINT_EVIDENCE_FEATURE='joint-evidence-v1';
export const JOINT_MAX_FILES=100,JOINT_MAX_BYTES=100*1024*1024,JOINT_MAX_FILE_BYTES=50*1024*1024,JOINT_PREPARE_MS=5*60*1000;
const fail=()=>{throw new WorkerError('invalid_job','Invalid joint evidence manifest')};
const exact=(o,keys)=>o&&typeof o==='object'&&!Array.isArray(o)&&Object.keys(o).length===keys.length&&keys.every(k=>Object.prototype.hasOwnProperty.call(o,k));
export function validateJointEvidence(raw){
  if(!exact(raw,['v','digest','members'])||raw.v!==1||!/^[a-f0-9]{64}$/.test(raw.digest??'')||!Array.isArray(raw.members)||raw.members.length<1||raw.members.length>JOINT_MAX_FILES)fail();
  const paths=[],members=[];let bytes=0;
  for(const x of raw.members){
    if(!exact(x,['id','path','version','sha256','bytes','dataClass','role'])||!/^[A-Za-z0-9][A-Za-z0-9._-]{1,127}$/.test(x.id??'')||
       !/^[A-Za-z0-9_][A-Za-z0-9._/-]{0,239}$/.test(x.path??'')||!safeRelPath(x.path)||!Number.isSafeInteger(x.version)||x.version<1||
       !/^[a-f0-9]{64}$/.test(x.sha256??'')||!Number.isSafeInteger(x.bytes)||x.bytes<0||x.bytes>JOINT_MAX_FILE_BYTES||
       !['public','synthetic'].includes(x.dataClass)||!['current','historical'].includes(x.role))fail();
    const path=x.path.toLowerCase();
    if(paths.some(p=>p===path||p.startsWith(path+'/')||path.startsWith(p+'/'))||members.at(-1)?.path>=x.path)fail();
    paths.push(path);bytes+=x.bytes;if(bytes>JOINT_MAX_BYTES)fail();
    members.push({id:x.id,path:x.path,version:x.version,sha256:x.sha256,bytes:x.bytes,dataClass:x.dataClass,role:x.role});
  }
  if(createHash('sha256').update(JSON.stringify(members)).digest('hex')!==raw.digest)fail();
  return {v:1,digest:raw.digest,members};
}
// Exact directory contents at the end: missing, substituted, additional, linked or special files fail.
export function jointEvidenceReceipt(manifest,root,measured){
  const expected=new Set(manifest.members.map(m=>m.path)),dirs=new Set();
  for(const p of expected){const segments=p.split('/');for(let i=1;i<segments.length;i++)dirs.add(segments.slice(0,i).join('/'))}
  let complete=false;
  try{
    const seen=new Set(),walk=(dir,prefix='')=>{
      const st=lstatSync(dir);if(!st.isDirectory()||st.isSymbolicLink())fail();
      const entries=opendirSync(dir);
      try{for(let entry;(entry=entries.readSync());){
        const name=entry.name,p=prefix?prefix+'/'+name:name,path=join(dir,name),s=lstatSync(path);
        if(s.isSymbolicLink())fail();
        if(s.isDirectory()){if(!dirs.has(p))fail();walk(path,p)}
        else if(!s.isFile()||s.nlink!==1||!expected.has(p)||seen.has(p))fail();
        else seen.add(p);
      }}finally{entries.closeSync()}
    };
    walk(root);
    const map=new Map(measured.map(m=>[m.path,m.sha256]));
    complete=seen.size===expected.size&&measured.length===expected.size&&map.size===expected.size&&manifest.members.every(m=>map.get(m.path)===m.sha256);
  }catch{/* fail closed; measured details remain available */}
  return {digest:manifest.digest,complete};
}

// Protect against inadvertent test caches or modifications. This is not a
// sandbox against the same OS user; the final complete measurement remains mandatory.
export function protectJointInputs(manifest,root){
  const dirs=new Set([root]);
  for(const m of manifest.members){
    const path=join(root,m.path),st=lstatSync(path);
    if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1)fail();
    chmodSync(path,0o444);
    const parts=m.path.split('/');
    for(let i=1;i<parts.length;i++)dirs.add(join(root,...parts.slice(0,i)));
  }
  for(const dir of [...dirs].sort((a,b)=>b.length-a.length)){
    const st=lstatSync(dir);if(!st.isDirectory()||st.isSymbolicLink())fail();
    chmodSync(dir,0o555);
  }
}
// Only the manifest's known directories, never symlinks or arbitrary paths.
export function releaseJointInputs(manifest,root){
  const dirs=new Set([root]);
  for(const m of manifest.members){const parts=m.path.split('/');for(let i=1;i<parts.length;i++)dirs.add(join(root,...parts.slice(0,i)))}
  const safe=new Set();
  for(const dir of [...dirs].sort((a,b)=>a.length-b.length)){
    if(dir!==root&&!safe.has(dirname(dir)))continue;
    try{const st=lstatSync(dir);if(st.isDirectory()&&!st.isSymbolicLink()){chmodSync(dir,0o700);safe.add(dir)}}catch{}
  }
}
