// Explicit opt-in only: bounded exact text diagnostics, never acceptance evidence.
import {createHash} from 'node:crypto';
import {readdirSync,lstatSync} from 'node:fs';
import {join} from 'node:path';
import {readWorkspaceFile} from './files.mjs';
export const DIAGNOSTIC_FEATURE='declared-diagnostic-v1';
const limit=3*1024*1024, envelope=5*1024*1024;
const names=/^[A-Za-z0-9_][A-Za-z0-9._/-]{0,199}$/;
export function bundleDiagnostics(root,declared){
  const st=lstatSync(root);if(!st.isDirectory()||st.isSymbolicLink())throw new Error('Unsafe diagnostic output root');
  const finals=[],scratch=[],unexpected=[];let entries=0;
  const walk=(dir,prefix='')=>{
    for(const entry of readdirSync(dir,{withFileTypes:true}).sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0)){
      if(++entries>200||prefix.split('/').length>12)throw new Error('Diagnostic output tree exceeds bounded entry/depth limit');
      const path=prefix+entry.name;
      if(!names.test(path)||path.includes('..')||path.split('/').some(x=>x.startsWith('.'))||entry.isSymbolicLink()||(!entry.isFile()&&!entry.isDirectory()))throw new Error('Unsafe output path: '+path.slice(0,200));
      if(entry.isDirectory()){walk(join(dir,entry.name),path+'/');continue}
      if(path.startsWith('scratch/'))scratch.push(path);
      else if(declared.includes(path))finals.push(path);
      else unexpected.push(path);
      if(finals.length+scratch.length+unexpected.length>50)throw new Error('Too many output files; place bounded text diagnostics under scratch/');
    }
  };
  walk(root);
  if(scratch.length>20)throw new Error('Diagnostic file count exceeds 20');
  let total=0;
  const files=scratch.map(path=>{
    const data=readWorkspaceFile(root,path,limit);
    total+=data.length;if(total>limit)throw new Error('Diagnostics exceed 3 MiB total');
    const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(data);
    if(!Buffer.from(text,'utf8').equals(data))throw new Error('Diagnostic bytes not lossless UTF-8');
    return {path,bytes:data.length,sha256:createHash('sha256').update(data).digest('hex'),text};
  });
  const raw=files.length?Buffer.from(JSON.stringify({version:1,files}),'utf8'):null;
  if(raw&&raw.length>envelope)throw new Error('Diagnostic envelope exceeds 5 MiB');
  return {finals,unexpected,raw};
}
