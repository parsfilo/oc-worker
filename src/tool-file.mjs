import {posix} from 'node:path';
// A tool's file is shown only as a plain path inside the checkout. Commands, patterns and contents stay out of the public record.
// Keep this rule identical to progressFile in the platform's src/task-progress.ts.
export function safeFile(value){
  if(typeof value!=='string'||value.length>160||!/^[A-Za-z0-9_@.][A-Za-z0-9_@.+()[\]/-]*$/.test(value)||
    /gh[pousr]_|github_pat_|mul_[a-zA-Z0-9]{12}|doppler_/i.test(value))return undefined;
  return value.split('/').some(part=>['','.','..','.git'].includes(part))?undefined:value;
}
export function toolFile(input,base){
  if(!input||typeof input!=='object')return undefined;
  const raw=typeof input.path==='string'?input.path:
    typeof input.patchText==='string'?/^\*\*\* (?:Add|Update|Delete) File: (.+)$/m.exec(input.patchText)?.[1].trim():undefined;
  if(!raw||raw.length>1000||(posix.isAbsolute(raw)&&!base))return undefined;
  return safeFile(posix.isAbsolute(raw)?posix.relative(base,raw):posix.normalize(raw));
}
