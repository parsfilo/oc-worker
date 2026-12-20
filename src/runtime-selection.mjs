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
export function selectTaskRuntime(expected,{worker,workerSha,target,targetSha,profile,root,checkout,home}){
  if(!expected)return undefined;
  if(typeof expected!=='string'||!hex.test(expected)||profile!=='developer')throw Error('Invalid runtime digest or profile');
  const p=validateProfile(getProfile(profile));
  const mandatory=['quality-feedback','repo-assurance'];
  if(p.mode!=='edit'||p.runtime.openCodeVersion!=='2.5.1'||p.mcp.length||JSON.stringify(p.tools)!=='["git","node"]'||
    JSON.stringify([...p.skills].sort())!==JSON.stringify(mandatory))
    throw Error('Unsupported hosted profile capabilities');
  const pinnedWorker=pin(worker,workerSha), pinnedTarget=pin(target,targetSha);
  for(const ids of [mandatory,[...mandatory,'web-design-guidelines']]){
    const skills=ids.map(id=>({id,sha256:hash(skillBytes(join(root,'runtime','skills'),id))}));
    const frozen={version:1,worker:pinnedWorker,target:pinnedTarget,profile,runtime:p.runtime.openCodeVersion,
      mode:p.mode,skills,plugins:[],mcp:[],tools:p.tools};
    const actual=hash(JSON.stringify(frozen));
    if(actual!==expected)continue;
    for(const {id,sha256} of skills){
      if(checkout&&hash(skillBytes(join(checkout,'.opencode','skills','worker'),id))!==sha256)
        throw Error('Staged runtime skill did not match the reviewed contents');
      if(home&&hash(skillBytes(join(home,'.config','opencode','skills'),id))!==sha256)
        throw Error('Installed runtime skill did not match the reviewed contents');
    }
    return {digest:actual,ids};
  }
  throw Error('Runtime digest did not match the reviewed plan');
}
export function verifyTaskRuntime(expected,context){
  return selectTaskRuntime(expected,context)?.digest;
}
export function configuredSkillIds(profile,root,env=process.env){
  return selectTaskRuntime(env.OC_RUNTIME_DIGEST,{worker:env.GITHUB_REPOSITORY,workerSha:env.GITHUB_SHA,
    target:env.OC_TARGET_REPO,targetSha:env.OC_TARGET_SHA,profile:profile.name,root})?.ids??profile.skills;
}
