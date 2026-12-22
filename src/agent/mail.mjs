// Messages for one run. They arrive as encrypted commit messages on a branch only the account can write to.
import {createCipheriv,createDecipheriv,createPublicKey,diffieHellman,generateKeyPairSync,hkdfSync,randomBytes} from 'node:crypto';
import {execFile} from 'node:child_process';

const prefix='oc-agent-v1 ';
const ops=new Set(['say','exec','stop']);
export function openBox(peer,scope){
  const keys=generateKeyPairSync('x25519');
  return {peer:keys.publicKey.export({format:'jwk'}).x,key:derive(keys.privateKey,peer,scope),scope};
}
export function derive(privateKey,peer,scope){
  const publicKey=createPublicKey({key:{kty:'OKP',crv:'X25519',x:peer},format:'jwk'});
  return Buffer.from(hkdfSync('sha256',diffieHellman({privateKey,publicKey}),Buffer.from(scope),Buffer.from('oc-agent-v1'),32));
}
/** `purpose` is part of what is proven, so one kind of packet never passes for another. */
export function sealBytes(key,purpose,bytes){
  const nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,nonce,{authTagLength:16});
  cipher.setAAD(Buffer.from(purpose));
  return Buffer.concat([nonce,cipher.update(bytes),cipher.final(),cipher.getAuthTag()]);
}
export function openBytes(key,purpose,bytes){
  try{
    const d=createDecipheriv('aes-256-gcm',key,bytes.subarray(0,12),{authTagLength:16});
    d.setAAD(Buffer.from(purpose));d.setAuthTag(bytes.subarray(-16));
    return Buffer.concat([d.update(bytes.subarray(12,-16)),d.final()]);
  }catch{return null}
}
export const sealMail=(key,scope,rows)=>prefix+sealBytes(key,scope,Buffer.from(JSON.stringify(rows))).toString('base64url');
/** Rows newer than `after`, in order. A gap means a message was lost, so nothing after it is delivered. */
export function openMail(key,scope,packet,after){
  if(typeof packet!=='string'||!packet.startsWith(prefix)||packet.length>62000)return [];
  let rows;
  try{rows=JSON.parse(openBytes(key,scope,Buffer.from(packet.slice(prefix.length),'base64url')).toString())}catch{return []}
  if(!Array.isArray(rows))return [];
  const out=[];
  for(const r of rows){
    if(!Number.isInteger(r?.seq)||!ops.has(r.op)||typeof (r.text??'')!=='string'||(r.text??'').length>16000)return [];
    if(r.seq<=after)continue;
    if(r.seq!==after+out.length+1)break;
    out.push({seq:r.seq,op:r.op,text:r.text??'',...(Number.isInteger(r.minutes)?{minutes:Math.min(Math.max(r.minutes,1),60)}:{})});
  }
  return out;
}
const git=(args,options={})=>new Promise(done=>execFile('/usr/bin/git',args,{timeout:9000,maxBuffer:200000,...options,
  env:{PATH:process.env.PATH,GIT_TERMINAL_PROMPT:'0',GIT_CONFIG_NOSYSTEM:'1',HOME:'/nonexistent'}},(error,stdout)=>done(error?null:stdout)));
const fetchBranch=(dir,repo,run,options)=>git(['-C',dir,'fetch','--quiet','--no-tags','--depth=1','https://github.com/'+repo+'.git','+refs/heads/oc-live/'+run+':refs/oc/mail'],options);
/** Read a commit message only. Nothing is checked out. */
export async function readBranch(dir,repo,run){
  if(await fetchBranch(dir,repo,run)===null)return null;
  return (await git(['-C',dir,'show','-s','--format=%B','refs/oc/mail']))?.trim()??null;
}
/** The kit lies on the same branch, as one encrypted file. */
export async function readKit(dir,repo,run){
  if(await fetchBranch(dir,repo,run,{timeout:30000})===null)return null;
  return git(['-C',dir,'show','refs/oc/mail:oc-kit'],{maxBuffer:4_000_000,encoding:'buffer'});
}
export const prepareBranch=dir=>git(['init','--quiet','--bare',dir]);
