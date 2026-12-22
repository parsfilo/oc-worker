import {gunzipSync,gzipSync} from 'node:zlib';

// One job description. Everything a run does is named here; the workflow itself knows nothing about cards or projects.
export const limits={packed:60000,text:400000,frames:380};
const repository=/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const commit=/^[a-f0-9]{40}$/;
const modelName=/^opencode\/[a-z0-9._-]{1,80}$/;
const name=/^[a-z0-9][a-z0-9_-]{0,47}$/;
const outputs=new Set(['report.md','verdict.json','cards.json']);
// The job text is public. A credential in it is a mistake, so the run refuses to start.
const credential=/gh[pousr]_[A-Za-z0-9]{20}|github_pat_[A-Za-z0-9_]{20}|dp\.[a-z]{2,8}\.[A-Za-z0-9]{20}|-----BEGIN [A-Z ]*PRIVATE KEY|AKIA[0-9A-Z]{16}|xox[abpr]-[A-Za-z0-9-]{10}/;
function need(ok,what){if(!ok)throw new Error('Invalid job: '+what)}
const text=(v,max,what)=>{need(typeof v==='string'&&v.length<=max&&!v.includes('\0'),what);return v};
const list=(v,max,what)=>{if(v===undefined)return [];need(Array.isArray(v)&&v.length<=max,what);return v};
const minutes=(v,max,fallback,what)=>{if(v===undefined)return fallback;need(Number.isInteger(v)&&v>=1&&v<=max,what);return v};

export function validateJob(raw){
  need(raw&&typeof raw==='object'&&!Array.isArray(raw)&&raw.v===1,'version');
  need(!credential.test(JSON.stringify(raw)),'credential in public text');
  const models=list(raw.models,6,'models').map(m=>{need(typeof m==='string'&&modelName.test(m),'model');return m});
  const prompt=text(raw.prompt??'',60000,'prompt');
  need(!prompt||models.length>0,'a prompt needs a model');
  const setup=list(raw.setup,12,'setup').map(s=>{
    need(s&&typeof s.name==='string'&&name.test(s.name),'setup name');
    return {name:s.name,run:text(s.run,20000,'setup script'),minutes:minutes(s.minutes,60,15,'setup minutes')};
  });
  const checks=list(raw.checks,12,'checks').map(c=>text(c,2000,'check'));
  const skills=list(raw.skills,30,'skills').map(s=>{
    need(s&&typeof s==='object','skill');
    if(s.content!==undefined){need(name.test(s.name??''),'skill name');return {name:s.name,content:text(s.content,40000,'skill text')}}
    need(repository.test(s.repo??'')&&/^[A-Za-z0-9._\/-]{1,200}$/.test(s.path??'.')&&!(s.path??'').split('/').includes('..')&&
      (s.ref===undefined||/^[A-Za-z0-9._\/-]{1,120}$/.test(s.ref)&&!s.ref.startsWith('-')),'skill source');
    return {repo:s.repo,path:s.path??'.',...(s.ref?{ref:s.ref}:{})};
  });
  const kit=raw.kit;
  need(kit===undefined||kit&&typeof kit==='object'&&name.test(kit.name??'')&&/^[a-f0-9]{64}$/.test(kit.sha256??''),'kit');
  const plugins=list(raw.plugins,10,'plugins').map(p=>text(p,200,'plugin'));
  const mcp=raw.mcp??{};
  need(typeof mcp==='object'&&!Array.isArray(mcp)&&Object.keys(mcp).length<=10&&Object.keys(mcp).every(k=>name.test(k)),'mcp');
  const config=raw.config??{};
  need(typeof config==='object'&&!Array.isArray(config),'config');
  need(raw.base===undefined||commit.test(raw.base),'base');
  need(/^[A-Za-z0-9_-]{43}$/.test(raw.peer??''),'peer');
  need(raw.effort===undefined||/^[a-z]{1,12}$/.test(raw.effort),'effort');
  const wanted=list(raw.outputs,3,'outputs').map(o=>{need(outputs.has(o),'output');return o});
  return {v:1,prompt,models,setup,checks,skills,plugins,mcp,config,peer:raw.peer,outputs:wanted,patch:raw.patch!==false,
    rounds:raw.rounds===undefined?2:(need(Number.isInteger(raw.rounds)&&raw.rounds>=0&&raw.rounds<=5,'rounds'),raw.rounds),
    minutes:minutes(raw.minutes,330,45,'minutes'),...(raw.effort?{effort:raw.effort}:{}),...(kit?{kit:{name:kit.name,sha256:kit.sha256}}:{}),
    ...(raw.base?{base:raw.base}:{}),...(raw.carry?{carry:text(raw.carry,limits.text,'carried change')}:{})};
}
export const packJob=job=>gzipSync(Buffer.from(JSON.stringify(job)),{level:9}).toString('base64url');
export function unpackJob(packed){
  need(typeof packed==='string'&&packed.length<=limits.packed&&/^[A-Za-z0-9_-]+$/.test(packed),'encoding');
  let raw;
  try{raw=JSON.parse(gunzipSync(Buffer.from(packed,'base64url'),{maxOutputLength:2_000_000}).toString())}catch{throw new Error('Invalid job: encoding')}
  return validateJob(raw);
}
/** Which run this is. Taken from GitHub's own variables and never from the job. */
export function identity(env){
  const run=env.GITHUB_RUN_ID??'',repo=env.GITHUB_REPOSITORY??'',sha=env.GITHUB_SHA??'';
  const target=env.OC_TARGET_REPO??'',targetSha=env.OC_TARGET_SHA??'';
  need(env.GITHUB_ACTIONS==='true'&&env.GITHUB_EVENT_NAME==='workflow_dispatch'&&env.GITHUB_REF==='refs/heads/main'&&
    env.GITHUB_RUN_ATTEMPT==='1'&&/^[1-9]\d{0,15}$/.test(run)&&repository.test(repo)&&commit.test(sha),'run identity');
  need(env.GITHUB_ACTOR===repo.split('/')[0]&&env.GITHUB_TRIGGERING_ACTOR===env.GITHUB_ACTOR,'only the owner starts agents');
  need(repository.test(target)&&!target.split('/').includes('..')&&commit.test(targetSha),'target');
  need(/^repair-[a-f0-9]{32}$/.test(env.OC_DISPATCH_KEY??''),'dispatch key');
  return {run,repo,sha,target,targetSha,key:env.OC_DISPATCH_KEY};
}
