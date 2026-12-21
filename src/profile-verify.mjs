import {configuredTaskRuntime,scopeMcpConfig} from './runtime-selection.mjs';
import {isDeepStrictEqual} from 'node:util';
import {developerRules} from './bootstrap.mjs';
import {spawn,spawnSync} from 'node:child_process';
import {createServer} from 'node:net';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {setTimeout as sleep} from 'node:timers/promises';
import {resolve,join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {getProfile,validateProfile} from './profiles.mjs';
function clean(text) {return String(text??'').replace(/\x1b\[[0-9;]*m/g,'');}
export function verifySkillOutput(output, skills){
  const text=clean(output);
  if(!text.trim())throw new Error('OpenCode returned no discoverable skills');
  let parsed;
  try {parsed=JSON.parse(text);}
  catch {throw new Error('Invalid OpenCode skill registry JSON');}
  const rows=Array.isArray(parsed)?parsed:parsed?.data;
  if(!Array.isArray(rows))throw new Error('Invalid OpenCode skill registry shape');
  const listed=new Set(rows.map(row=>row?.id).filter(id=>typeof id==='string'));
  for(const skill of skills){
    if(!listed.has(skill))throw new Error('Required OpenCode skill not discovered: '+skill);
  }
  return skills;
}
export function verifyMcpOutput(output, servers){
  const lines=clean(output).split(/\r?\n/);
  for(const id of servers){
    const line=lines.find(line=>new RegExp('(^|\\s)'+id+'(\\s|$)').test(line));
    if(!line || !/\bconnected\b/i.test(line) || /\b(disconnected|not connected|failed|error|needs authentication|pending)\b/i.test(line))
      throw new Error('Required MCP server not connected: '+id);
  }
  return servers;
}
function exec(command,args,options={}){
  return spawnSync(command,args,{encoding:'utf8',timeout:50000,maxBuffer:8*1024*1024,windowsHide:true,...options});
}
function profileEnv(home, env=process.env){
  return {...env,HOME:home,XDG_CONFIG_HOME:join(home,'.config'),
    OPENCODE_CONFIG_DIR:join(home,'.config','opencode'),
    GITHUB_TOKEN:'',GH_TOKEN:'',MULTICA_TOKEN:'',DOPPLER_TOKEN:''};
}
function poll(run,args,{env,cwd,attempts,pause,deadline},check){
  let unavailable=true;
  for(let i=0;i<attempts && Date.now()<deadline;i++){
    const output=run('opencode',args,{env,cwd,timeout:Math.max(1,Math.min(5000,deadline-Date.now()))});
    if(output.status===0 && !output.error){
      unavailable=false;
      try{return {value:check(output.stdout),unavailable:false};}catch{}
    }
    if(i+1<attempts && Date.now()<deadline)pause(Math.min(1000,deadline-Date.now()));
  }
  return {value:[],unavailable};
}
const pauseSync=ms=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,Math.max(0,ms));
export function verifyProfile(name,{home=process.env.OC_WORKER_HOME,run=exec,cwd=resolve('target'),
  serverUrl,managedModel,root=resolve('.'),env:baseEnv=process.env,attempts=1,pause=pauseSync,deadline=Date.now()+60000}={}){
  if(typeof home!=='string' || !home)throw new Error('Worker home missing');
  const profile=validateProfile(getProfile(name));
  const selection=configuredTaskRuntime(profile,root,baseEnv);
  const skillIds=selection?.ids??profile.skills;
  if(selection?.mcp.length)profile.mcp.push(...selection.mcp);
  if(baseEnv.OC_QUALITY_ENVELOPE){if(name!=='developer')throw new Error('Unexpected quality scope');profile.mcp.push('quality-live');}
  const env=profileEnv(home,baseEnv);
  const flags=serverUrl?['--server',serverUrl]:['--standalone'];
  const options={env,cwd,attempts,pause,deadline};
  const warnings=[];
  const restricted=(name==='developer'||selection)&&!baseEnv.OC_QUALITY_ENVELOPE;
  let rulesVerified=false;
  let connectedMcp=[];
  if(profile.mcp.length){
    const servers=poll(run,['mcp','list',...flags],options,
      output=>verifyMcpOutput(output,profile.mcp));
    connectedMcp=servers.value;
    if(connectedMcp.length!==profile.mcp.length)
      warnings.push(servers.unavailable?'mcp_probe_unavailable':'mcp_disconnected');
  }
  const registeredPlugins=selection?.plugins??[];
  let loadedPlugins=[];
  if(registeredPlugins.length){
    const result=poll(run,['plugin','list',...flags],options,output=>{
      const listed=clean(output).trim().split(/\r?\n/).filter(x=>!/^[\s]*ID\s+VERSION\s+SOURCE/.test(x));
      const wanted=registeredPlugins.map(id=>[id,'local',join(home,'.config','opencode','plugins',id)]);
      if(listed.length!==wanted.length||!wanted.every(row=>listed.some(line=>line.trim().split(/\s+/,2).join(' ')===row.slice(0,2).join(' ')&&line.trimEnd().endsWith(' '+row[2]))))
        throw Error('Pinned plugin registration mismatch');
      return registeredPlugins;
    });
    loadedPlugins=result.value;
    if(loadedPlugins.length!==registeredPlugins.length)warnings.push('plugin_registry_unverified');
  }
  const skills=poll(run,['api',...flags,'skill.list','--param',
    'location[directory]='+cwd],options,output=>verifySkillOutput(output,skillIds));
  const discoveredSkills=skills.value;
  if(discoveredSkills.length!==skillIds.length)
    warnings.push(skills.unavailable?'skill_api_unavailable':'skill_registry_unverified');
  const inspect=run('opencode',['api',...flags,'config.get','--param',
    'location[directory]='+cwd],{env,cwd,timeout:5000});
  const configEvidence={loaded:false,sourceCount:0,projectLoaded:false,
    globalLoaded:false,hasMcpConfig:false,skillsConfigured:false,instructionsConfigured:false};
  if(inspect.status===0 && !inspect.error){
    try{
      // config.get returns an array of configuration sources, not a merged config object.
      const parsed=JSON.parse(inspect.stdout);
      const sources=Array.isArray(parsed)?parsed:[];
      configEvidence.loaded=true;
      configEvidence.sourceCount=sources.length;
      const projectPath=resolve(join(cwd,'.opencode','opencode.json'));
      const globalPath=resolve(join(home,'.config','opencode','opencode.json'));
      const exact=path=>sources.find(item=>item?.type==='document' &&
        typeof item.path==='string' && resolve(item.path)===path);
      const project=exact(projectPath);
      configEvidence.projectLoaded=Boolean(project);
      configEvidence.globalLoaded=Boolean(exact(globalPath));
      if(restricted){
        const expected=developerRules(selection,env.OC_WORKFLOWS==='true');
        const servers=selection?.mcp.length?{'repo-scope':scopeMcpConfig(resolve(root),selection.target,name)}:{};
        const documents=sources.filter(item=>item?.type==='document');
        rulesVerified=[globalPath,projectPath].every(path=>isDeepStrictEqual(exact(path)?.info?.permissions,expected))&&
          documents.every(item=>{
            const info=item.info??{};
            const pinnedTitle=typeof managedModel==='string'&&/^opencode\/[a-z0-9._-]+$/.test(managedModel)&&item.path==null&&
              isDeepStrictEqual(info.agents,{title:{model:{providerID:'opencode',model:managedModel.slice(9)}}});
            return isDeepStrictEqual(info.mcp?.servers??{},[globalPath,projectPath].includes(resolve(item.path??'.'))?servers:{})&&
              (pinnedTitle||!Object.keys(info.agents??{}).length)&&!info.plugins?.length&&!info.plugin?.length&&
              (!info.permissions?.length||isDeepStrictEqual(info.permissions,expected));
          });
      }
      if(project){
        const info=project.info??{};
        configEvidence.hasMcpConfig=profile.mcp.every(id=>Object.hasOwn(info.mcp?.servers??{},id));
        configEvidence.skillsConfigured=Array.isArray(info.skills) && info.skills.length>0;
        configEvidence.instructionsConfigured=Array.isArray(info.instructions) &&
          (baseEnv.OC_RUNTIME_DIGEST?
            isDeepStrictEqual(info.instructions,skillIds.map(id=>join(cwd,'.opencode','skills','worker',id,'SKILL.md'))):
            info.instructions.length>=skillIds.length);
      }
    }catch{warnings.push('config_probe_invalid');}
  }else warnings.push('config_api_unavailable');
  if(restricted&&!rulesVerified)warnings.push('developer_rules_unverified');
  const runtimeRegistrationVerified=(!restricted||rulesVerified)&&discoveredSkills.length===skillIds.length &&
    connectedMcp.length===profile.mcp.length && loadedPlugins.length===registeredPlugins.length && configEvidence.projectLoaded &&
    configEvidence.hasMcpConfig && configEvidence.skillsConfigured &&
    configEvidence.instructionsConfigured;
  return {version:1,profile:name,discoveredSkills,connectedMcp,
    installedSkillIds:skillIds,
    expectedMcp:profile.mcp,...(selection?{loadedPlugins}:{}),runtimeRegistrationVerified,
    registrationStatus:runtimeRegistrationVerified?'verified':'partial',
    ...(restricted?{policyVersion:1,rulesVerified}:{}),
    configEvidence,warnings,modelExecuted:false};
}
// A fresh standalone CLI invocation can query an empty registry while the
// location initializes. Reuse one private loopback server for the bounded
// readiness probe; never attach to the user's existing service.
async function freePort(){
  const listener=createServer();
  listener.listen(0,'127.0.0.1');
  await once(listener,'listening');
  const port=listener.address().port;
  await new Promise((resolve,reject)=>listener.close(error=>error?reject(error):resolve()));
  return port;
}
export async function verifyLiveProfile(name,{home=process.env.OC_WORKER_HOME,cwd=resolve('target')}={}){
  if(typeof home!=='string' || !home)throw new Error('Worker home missing');
  validateProfile(getProfile(name));
  const port=await freePort();
  const env={...profileEnv(home),OPENCODE_PASSWORD:randomBytes(32).toString('hex')};
  const child=spawn('opencode',['serve','--hostname','127.0.0.1','--port',String(port)],
    {cwd,env,stdio:'ignore',windowsHide:true});
  try{
    await once(child,'spawn');
    return verifyProfile(name,{home,cwd,env,serverUrl:'http://127.0.0.1:'+port,attempts:8});
  }finally{
    if(child.pid && child.exitCode===null && child.signalCode===null){
      const exited=once(child,'exit').then(()=>true,()=>true);
      child.kill();
      if(!await Promise.race([exited,sleep(3000,false,{ref:false})])){
        child.kill('SIGKILL');
        await Promise.race([exited,sleep(3000,false,{ref:false})]);
      }
    }
  }
}
if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  try{
    const [profile,...rest]=process.argv.slice(2);
    if(!profile || rest.length)throw new TypeError('Usage: node src/profile-verify.mjs PROFILE');
    console.log(JSON.stringify(await verifyLiveProfile(profile)));
  }catch(error){console.error(error.message);process.exitCode=1;}
}
