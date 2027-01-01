// Skills travel in the private job as text, HTTPS-verified archives, or public repositories.
import {execFile} from 'node:child_process';
import {cpSync,existsSync,mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';

const GIT_BIN=process.platform==='win32'?'git':'/usr/bin/git';
const git=args=>new Promise(done=>execFile(GIT_BIN,args,{timeout:90000,maxBuffer:1_000_000,
  env:{PATH:process.env.PATH,GIT_TERMINAL_PROMPT:'0',GIT_CONFIG_NOSYSTEM:'1',HOME:'/nonexistent'}},error=>done(!error)));

export async function placeSkills(skills,dir,report=()=>{},source=repo=>'https://github.com/'+repo+'.git',fileClient=null){
  if(!skills.length)return [];
  const own=join(dir,'skills'),dirs=new Set(),cloned=new Map();
  for(const s of skills){
    if(s.content!==undefined){
      const text=s.content.startsWith('---')?s.content:'---\nname: '+s.name+'\ndescription: '+JSON.stringify(s.content.trim().split('\n')[0].replace(/^#+ /,'').slice(0,200))+'\n---\n\n'+s.content;
      mkdirSync(join(own,s.name),{recursive:true});writeFileSync(join(own,s.name,'SKILL.md'),text);
      dirs.add(own);report(s.name,true);continue;
    }
    if(s.artifactId!==undefined){
      if(!fileClient){report(s.name,false);continue}
      try{
        const dest=join(dir,'skill-kit-'+s.name);
        await fileClient.downloadAndExtractArchive({artifactId:s.artifactId,expectedSha256:s.sha256,destDir:dest});
        dirs.add(dest);report(s.name,true);
      }catch{report(s.name,false)}
      continue;
    }
    const at=s.repo+'@'+(s.ref??''),label=s.repo+(s.path==='.'?'':'/'+s.path);
    if(!cloned.has(at)){
      const to=join(dir,'skill-source-'+cloned.size);
      const ok=await git(['clone','--quiet','--depth=1',...(s.ref?['--branch',s.ref]:[]),source(s.repo),to]);
      cloned.set(at,ok?to:null);
    }
    const from=cloned.get(at)&&join(cloned.get(at),s.path);
    if(!from||!existsSync(from)){report(label,false);continue}
    // One skill, or a folder of them.
    if(existsSync(join(from,'SKILL.md'))){
      const name=(s.path==='.'?s.repo.split('/')[1]:s.path.split('/').filter(Boolean).at(-1)).toLowerCase();
      cpSync(from,join(own,name),{recursive:true,filter:p=>!/[\\/]\.git(?:[\\/]|$)/.test(p)});dirs.add(own);
    }else dirs.add(from);
    report(label,true);
  }
  return [...dirs];
}
