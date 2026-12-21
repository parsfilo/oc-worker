import {configuredTaskRuntime,scopeMcpConfig} from './runtime-selection.mjs';
import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { getProfile, validateProfile } from './profiles.mjs';
import {decodeEnvelope} from './public-quality.mjs';

// Ordinary developer tasks edit files. Validation belongs to the runner.
// Workflow files are closed to the model unless the manager asked for them in the plan (OC_WORKFLOWS).
export function developerRules(selection,workflows=false){
  const rule=(action,resource='*',effect='allow')=>({action,resource,effect});
  return [
    rule('*','*','deny'),
    rule('read'),rule('glob'),rule('grep'),
    ...(selection?.mode==='read'?[]:[rule('edit')]),
    ...(selection?.ids??['quality-feedback','repo-assurance']).map(id=>rule('skill',id)),
    ...(selection?.mode==='read'?[]:[rule('shell','git status --short'),rule('shell','git diff --stat')]),
    ...(selection?.mcp?.length?[rule('repo-scope_current')]:[]),
    ...['.git/*',...workflows?[]:['.github/workflows/*'],'.opencode/*','opencode.json','opencode.jsonc',
      '.env','.env.*','*/.env','*/.env.*'].flatMap(path=>[rule('edit',path,'deny'),rule('read',path,'deny')]),
    rule('external_directory','*','deny')
  ];
}
export const toolSpecs = Object.freeze({
  git:{check:['git','--version']},
  node:{check:['node','--version']},
  playwright:{install:['npm','install','--global','@playwright/cli@0.1.26'],check:['playwright-cli','--version']},
  actionlint:{install:['go','install','github.com/rhysd/actionlint/cmd/actionlint@v1.7.12'],check:['actionlint','--version']},
  zizmor:{install:['python3','-m','venv','<isolated-zizmor>'],check:['zizmor','--version']},
  'osv-scanner':{install:['go','install','github.com/google/osv-scanner/v2/cmd/osv-scanner@v2.7.1'],check:['osv-scanner','--version']}
});
export const mcpSpecs=Object.freeze({
  'chrome-devtools':{install:['npm','install','--global','chrome-devtools-mcp@1.16.0'],
    config:{type:'local',codemode:false,command:['chrome-devtools-mcp','--headless']}}
});
export function buildPlan(name) {
  const profile=validateProfile(getProfile(name));
  const commands=[];
  for(const tool of profile.tools) {
    const spec=toolSpecs[tool];
    if(!spec) throw new TypeError('Unknown tool '+tool);
    commands.push({kind:'tool',name:tool,install:spec.install??null,check:spec.check});
  }
  for(const server of profile.mcp) {
    const spec=mcpSpecs[server];
    if(!spec) throw new TypeError('Unknown MCP '+server);
    commands.push({kind:'mcp',name:server,install:spec.install});
  }
  return {name,profile,commands};
}
function run(argv, env) {
  const result=spawnSync(argv[0],argv.slice(1),{encoding:'utf8',env,timeout:240000,
    windowsHide:true,maxBuffer:2*1024*1024});
  return !result.error && result.status===0;
}
export function prepareProfile(name, {home, root, execute=run, env=process.env}={}) {
  if(typeof home!=='string' || !home || typeof root!=='string' || !root)
    throw new TypeError('Missing isolated home or source root');
  const {profile,commands}=buildPlan(name);
  const selection=configuredTaskRuntime(profile,root,env);
  const skillIds=selection?.ids??profile.skills;
  const isolated=resolve(home);
  const cfg=join(isolated,'.config','opencode');
  if(selection&&existsSync(cfg)&&readdirSync(cfg).length)throw Error('Selected runtime requires a fresh OpenCode configuration directory');
  mkdirSync(join(cfg,'skills'),{recursive:true,mode:0o700});
  for(const id of selection?.plugins??[]){
    const dest=join(cfg,'plugins',id);
    mkdirSync(dest,{recursive:true,mode:0o700});
    copyFileSync(join(resolve(root),'runtime','plugins',id,'index.ts'),join(dest,'index.ts'));
  }
  const runtimeEnv={...env,HOME:isolated,PATH:[
    join(isolated,'.venvs','zizmor','bin'),join(isolated,'go','bin'),env.PATH??''].join(process.platform==='win32'?';':':')};
  const tools=[];
  for(const command of commands) {
    if(command.kind==='tool') {
      if(!execute(command.check,runtimeEnv)) {
        if(command.name==='zizmor') {
          const venv=join(isolated,'.venvs','zizmor');
          if(!execute(['python3','-m','venv',venv],runtimeEnv) ||
             !execute([join(venv,'bin','pip'),'install','--disable-pip-version-check','zizmor==1.33.1'],runtimeEnv) ||
             !execute(command.check,runtimeEnv)) throw new Error('Required tool unavailable: zizmor');
        } else if(!command.install || !execute(command.install,runtimeEnv) || !execute(command.check,runtimeEnv))
          throw new Error('Required tool unavailable: '+command.name);
      }
      tools.push(command.name);
    } else {
      if(!execute(command.install,runtimeEnv)) throw new Error('MCP package install failed: '+command.name);
    }
  }
  const skills=[];
  for(const id of skillIds) {
    const source=join(resolve(root),'runtime','skills',id,'SKILL.md');
    if(!existsSync(source) || !readFileSync(source,'utf8').includes('description:'))
      throw new Error('Missing source skill: '+id);
    const dest=join(isolated,'.config','opencode','skills',id);
    mkdirSync(dest,{recursive:true,mode:0o700});
    copyFileSync(source,join(dest,'SKILL.md'));
    skills.push(id);
  }
  const mcp={};
  for(const id of profile.mcp) mcp[id]=mcpSpecs[id].config;
  if(selection?.mcp.length)mcp['repo-scope']=scopeMcpConfig(resolve(root),selection.target,name);
  if(env.OC_QUALITY_ENVELOPE){
    decodeEnvelope(env.OC_QUALITY_ENVELOPE);
    if(name!=='developer')throw new Error('Quality scope requires developer profile');
    mcp['quality-live']={type:'local',codemode:false,command:[process.execPath,join(resolve(root),'src','quality-live-mcp.mjs'),env.OC_QUALITY_ENVELOPE],timeout:50000};
  }
  const config={...Object.keys(mcp).length?{mcp:{servers:mcp}}:{},skills:[join(isolated,'.config','opencode','skills')],permissions:[{action:'external_directory',resource:'*',effect:'deny'}]};
  if((name==='developer'||selection)&&!env.OC_QUALITY_ENVELOPE)config.permissions=developerRules(selection,env.OC_WORKFLOWS==='true');
  const location=join(isolated,'.config','opencode','opencode.json');
  writeFileSync(location,JSON.stringify(config,null,2)+'\n',{mode:0o600});
  return {name,agent:profile.agent,mode:profile.mode,home:isolated,tools,skills,
    mcpConfigured:Object.keys(mcp),profileReady:true,modelExecuted:false};
}
if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [name,...rest]=process.argv.slice(2);
    if(rest.length || !name) throw new TypeError('Usage: node src/bootstrap.mjs PROFILE');
    const result=prepareProfile(name,{home:process.env.OC_WORKER_HOME,root:resolve('.')});
    console.log(JSON.stringify(result));
  }catch(error){console.error(error.message);process.exitCode=1;}
}
