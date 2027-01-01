// The change an agent leaves behind, as plain text against the commit it started from.
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';

const GIT_BIN=process.platform==='win32'?'git':'/usr/bin/git';
const litter=['node_modules','.venv','venv','__pycache__','.pytest_cache','.gradle','.opencode','.playwright-mcp'];
const git=(cwd,args,input)=>execFileSync(GIT_BIN,args,{cwd,input,maxBuffer:64_000_000,stdio:['pipe','pipe','pipe'],
  env:{...process.env,GIT_CONFIG_NOSYSTEM:'1',GIT_ATTR_NOSYSTEM:'1',GIT_OPTIONAL_LOCKS:'0'}}).toString();
const safe=['-c','core.hooksPath=/dev/null','-c','core.autocrlf=false','-c','core.quotePath=false'];
/** Files preparation left in the project. They belong to this computer and not to the change. */
export const untracked=cwd=>git(cwd,[...safe,'ls-files','--others','--exclude-standard','-z']).split('\0').filter(Boolean);
export function collectChange(cwd,base,left=[]){
  git(cwd,[...safe,'reset','--quiet','--mixed',base]);
  // OpenCode writes a settings file of its own into a project that has none.
  const own=git(cwd,[...safe,'ls-tree',base,'--','opencode.json'])?[]:['opencode.json'];
  git(cwd,[...safe,'add','-A','--','.',...litter.map(d=>':(exclude,glob)**/'+d+'/**'),...[...own,...left].slice(0,2000).map(f=>':(exclude,literal)'+f)]);
  const skipped=[];
  for(const row of git(cwd,[...safe,'diff','--cached','--numstat','--no-renames','-z',base]).split('\0').filter(Boolean)){
    const [added,,path]=row.split('\t');
    if(added==='-')skipped.push(path);
  }
  for(const row of git(cwd,[...safe,'diff','--cached','--raw','--no-renames','-z',base]).split(/\0(?=:|$)/).filter(Boolean)){
    const [meta,path]=row.split('\0');
    const modes=meta.slice(1).split(' ').slice(0,2);
    // Links and submodules are not text.
    if(path&&modes.some(m=>['120000','160000'].includes(m))&&!skipped.includes(path))skipped.push(path);
  }
  for(const path of skipped)git(cwd,[...safe,'reset','--quiet',base,'--',path]);
  const patch=git(cwd,[...safe,'diff','--cached','--no-color','--no-ext-diff','--no-textconv','--no-renames','--full-index',base]);
  return {patch,skipped:skipped.slice(0,40),sha256:createHash('sha256').update(patch).digest('hex')};
}
/** Bring an earlier unfinished change back: 'clean', 'conflict' (markers are left for the agent) or 'no'. */
export function applyCarried(cwd,patch,dir){
  const file=join(dir,'carried.diff');writeFileSync(file,patch);
  try{git(cwd,[...safe,'apply','--3way','--whitespace=nowarn',file]);return 'clean'}
  catch{try{return /^(?:UU|AA|DU|UD) /m.test(git(cwd,['status','--porcelain']))?'conflict':'no'}catch{return 'no'}}
}
