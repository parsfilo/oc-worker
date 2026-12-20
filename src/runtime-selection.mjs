import {createHash} from 'node:crypto';
import {readFileSync,lstatSync} from 'node:fs';
import {join} from 'node:path';
import {getProfile,validateProfile} from './profiles.mjs';

const repoPattern=/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/;
const sha=/^[a-f0-9]{40}$/;
const hex=/^[a-f0-9]{64}$/;
const hash=x=>createHash('sha256').update(x).digest('hex');
function pin(repo,revision){
  if(typeof repo!=='string'||typeof revision!=='string'||!repoPattern.test(repo)||!sha.test(revision))
    throw Error('Invalid runtime repository pin');
  return {repo,sha:revision};
}
function skillBytes(root,id){
  const p=join(root,id,'SKILL.md');
  const stat=lstatSync(p);
  if(!stat.isFile()||stat.size>20000)throw Error('Invalid runtime skill file');
  return readFileSync(p);
}
const mcpId='repo-scope';
const pluginId='review-checklist';
const reviewedProfiles=Object.freeze({
  developer:{agent:'build',mode:'edit',tools:['git','node'],mandatory:['quality-feedback','repo-assurance'],optional:['web-design-guidelines']},
  maintenance:{agent:'build',mode:'edit',tools:['git','node'],mandatory:['quality-feedback','repo-assurance','repository-audit'],optional:[]},
  review:{agent:'plan',mode:'read',tools:['git'],mandatory:['pr-code-review','quality-feedback','repository-audit'],optional:[]}
});
function component(root,path,id){
  const p=join(root,path), stat=lstatSync(p);
  if(!stat.isFile()||stat.size>20000)throw Error('Invalid runtime component file');
  return {id,sha256:hash(readFileSync(p))};
}
export function scopeMcpConfig(root,{repo,sha},profile){
 return {type:'local',codemode:false,command:[process.execPath,join(root,'runtime','mcp','repo-scope.mjs'),repo,sha,profile],
   timeout:{startup:5000,catalog:5000,execution:5000}};
}
export function selectTaskRuntime(expected,{worker,workerSha,target,targetSha,profile,root,checkout,home}){
  if(!expected)return undefined;
  if(typeof expected!=='string'||!hex.test(expected)||!Object.hasOwn(reviewedProfiles,profile))throw Error('Invalid runtime digest or profile');
  const p=validateProfile(getProfile(profile));
  const spec=reviewedProfiles[profile],{mandatory,optional}=spec;
  if(p.mode!==spec.mode||p.agent!==spec.agent||p.runtime.openCodeVersion!=='2.5.1'||p.mcp.length||
    JSON.stringify(p.tools)!==JSON.stringify(spec.tools)||JSON.stringify([...p.skills].sort())!==JSON.stringify(mandatory))
    throw Error('Unsupported hosted profile capabilities');
  const pinnedWorker=pin(worker,workerSha), pinnedTarget=pin(target,targetSha);
  const variants=optional.length?[mandatory,[...mandatory,...optional]]:[mandatory];
  for(const ids of variants)for(const useMcp of [false,true])for(const usePlugin of profile!=='developer'?[false,true]:[false]){
    const skills=ids.map(id=>({id,sha256:hash(skillBytes(join(root,'runtime','skills'),id))}));
    const mcp=useMcp?[component(root,'runtime/mcp/repo-scope.mjs',mcpId)]:[];
    const plugins=usePlugin?[component(root,'runtime/plugins/review-checklist/index.ts',pluginId)]:[];
    const frozen={version:1,worker:pinnedWorker,target:pinnedTarget,profile,runtime:p.runtime.openCodeVersion,
      mode:p.mode,skills,plugins,mcp,tools:p.tools};
    const actual=hash(JSON.stringify(frozen));
    if(actual!==expected)continue;
    for(const {id,sha256} of skills){
      if(checkout&&hash(skillBytes(join(checkout,'.opencode','skills','worker'),id))!==sha256)
        throw Error('Staged runtime skill did not match the reviewed contents');
      if(home&&hash(skillBytes(join(home,'.config','opencode','skills'),id))!==sha256)
        throw Error('Installed runtime skill did not match the reviewed contents');
    }
    if(home&&plugins.some(x=>component(home,'.config/opencode/plugins/'+x.id+'/index.ts',x.id).sha256!==x.sha256))
      throw Error('Installed runtime plugin did not match the reviewed contents');
    return {digest:actual,ids,mode:p.mode,mcp:mcp.map(x=>x.id),plugins:plugins.map(x=>x.id),target:pinnedTarget};
  }
  throw Error('Runtime digest did not match the reviewed plan');
}
export function verifyTaskRuntime(expected,context){
  return selectTaskRuntime(expected,context)?.digest;
}
export function configuredTaskRuntime(profile,root,env=process.env){
  return selectTaskRuntime(env.OC_RUNTIME_DIGEST,{worker:env.GITHUB_REPOSITORY,workerSha:env.GITHUB_SHA,
    target:env.OC_TARGET_REPO,targetSha:env.OC_TARGET_SHA,profile:profile.name,root});
}
export function configuredSkillIds(profile,root,env=process.env){
  return configuredTaskRuntime(profile,root,env)?.ids??profile.skills;
}
