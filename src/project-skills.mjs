import {configuredTaskRuntime} from './runtime-selection.mjs';
import {copyFileSync,existsSync,lstatSync,mkdirSync,readFileSync,appendFileSync,writeFileSync} from 'node:fs';
import {join,resolve,relative} from 'node:path';
import {pathToFileURL} from 'node:url';
import {execFileSync} from 'node:child_process';
import {getProfile,validateProfile} from './profiles.mjs';
export function stageProjectSkills(profileName,{target=resolve('target'),root=resolve('.'),home=process.env.OC_WORKER_HOME??process.env.HOME,env=process.env}={}){
 if(typeof home!=='string' || !home)throw new Error('Isolated worker HOME required');
 const p=validateProfile(getProfile(profileName));
 const selection=configuredTaskRuntime(p,root,env);
 const skillIds=selection?.ids??p.skills;
 const checkout=resolve(target);
 const gitDir=join(checkout,'.git');
 if(!existsSync(gitDir)||!lstatSync(gitDir).isDirectory() || lstatSync(checkout).isSymbolicLink())
   throw new Error('Expected an isolated standard git checkout');
 for(const segment of ['.opencode',join('.opencode','skills')]){
   const path=join(checkout,segment);
   if(existsSync(path)&&!lstatSync(path).isDirectory())throw new Error('Project skill path is not a directory');
 }
 if(selection){
   const blocked=['opencode.json','opencode.jsonc','.opencode/opencode.jsonc','.opencode/plugins','.opencode/plugin','.opencode/agents','.opencode/agent'];
   for(const name of blocked){
     try{lstatSync(join(checkout,name));throw new Error('Repository OpenCode config is not permitted with a selected runtime');}
     catch(error){if(error.code!=='ENOENT')throw error;}
   }
 }
 const base=join(checkout,'.opencode','skills','worker');
 const projectConfig=join(checkout,'.opencode','opencode.json');
 if(existsSync(base)||existsSync(projectConfig))throw new Error('Reserved worker configuration already exists');
 for(const id of skillIds){
   const from=join(resolve(root),'runtime','skills',id,'SKILL.md');
   if(!existsSync(from) || !readFileSync(from,'utf8').includes('description:'))
     throw new Error('Missing approved skill source: '+id);
 }
 // Ephemeral checkout only. Do not add these operational skills to the target PR.
 const exclude=join(gitDir,'info','exclude');
 mkdirSync(join(gitDir,'info'),{recursive:true});
 const entries=['/.opencode/skills/worker/','/.opencode/opencode.json'];
 const prev=existsSync(exclude)?readFileSync(exclude,'utf8'):'';
 const append=entries.filter(line=>!prev.split(/\r?\n/).includes(line));
 if(append.length)appendFileSync(exclude,(prev&&!prev.endsWith('\n')?'\n':'')+append.join('\n')+'\n');
 mkdirSync(base,{recursive:true});
 const globalConfig=JSON.parse(readFileSync(join(resolve(home),'.config','opencode','opencode.json'),'utf8'));
 const config={...globalConfig,skills:[base],
   instructions:skillIds.map(id=>join(base,id,'SKILL.md'))};
 writeFileSync(projectConfig,JSON.stringify(config,null,2)+'\n',{mode:0o600});
 for(const id of skillIds){
   const to=join(base,id);
   mkdirSync(to,{recursive:true});
   copyFileSync(join(resolve(root),'runtime','skills',id,'SKILL.md'),join(to,'SKILL.md'));
 }
 const status=execFileSync('git',['-C',checkout,'status','--porcelain','--untracked-files=all'],{encoding:'utf8',timeout:10000});
 if(status.trim())throw new Error('Profile skills unexpectedly modify target git status');
 return {profile:profileName,registeredPaths:skillIds.map(id=>relative(checkout,join(base,id,'SKILL.md')).replaceAll('\\','/'))};
}

if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  try{
    const [name,...extra]=process.argv.slice(2);
    if(!name || extra.length)throw new TypeError('Usage: node src/project-skills.mjs PROFILE');
    console.log(JSON.stringify(stageProjectSkills(name)));
  }catch(error){console.error(error.message);process.exitCode=1;}
}
