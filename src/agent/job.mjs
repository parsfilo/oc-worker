// Private job contract validation and minimal opaque runner identity validation.
import {safeRelPath} from './files.mjs';
import {validateJointEvidence} from './joint-evidence.mjs';
import {DATA_CLASSES,enforceRuntimeBoundary,hasCredential,parseControlUrl,RUNTIME_CLASSES,WorkerError} from './privacy.mjs';

export const limits={text:400000,prompt:60000,maxInputs:100,maxOutputs:20,maxSetup:12,maxChecks:12,maxSkills:30};

const repository=/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const commit=/^[a-f0-9]{40}$/;
const sha256=/^[a-f0-9]{64}$/;
const modelName=/^opencode\/[a-z0-9._-]{1,80}$/;
const name=/^[a-z0-9][a-z0-9_-]{0,47}$/;
const launchRefPattern=/^[A-Za-z0-9][A-Za-z0-9._-]{15,127}$/;
const artifactIdPattern=/^[A-Za-z0-9][A-Za-z0-9._-]{1,127}$/;

function need(ok,what){
  if(!ok)throw new WorkerError('invalid_job','Invalid job: '+what);
}
const text=(v,max,what)=>{need(typeof v==='string'&&v.length<=max&&!v.includes('\0'),what);return v};
const list=(v,max,what)=>{if(v===undefined)return [];need(Array.isArray(v)&&v.length<=max,what);return v};
const minutes=(v,max,fallback,what)=>{if(v===undefined)return fallback;need(Number.isInteger(v)&&v>=1&&v<=max,what);return v};

function validateWorkspace(raw){
  if(raw===undefined||raw===null)return {mode:'none'};
  need(typeof raw==='object'&&!Array.isArray(raw),'workspace');
  const mode=raw.mode??'none';
  if(mode==='none')return {mode:'none'};
  need(mode==='git','workspace mode');
  need(repository.test(raw.repository??'')&&!raw.repository.split('/').includes('..'),'workspace repository');
  need(commit.test(raw.sha??''),'workspace sha');
  if(raw.base!==undefined)need(commit.test(raw.base),'workspace base');
  const visibility=raw.visibility??'public';
  need(visibility==='public'||visibility==='private','workspace visibility');
  if(raw.bundleArtifactId!==undefined||raw.bundleSha256!==undefined){
    need(artifactIdPattern.test(raw.bundleArtifactId??'')&&sha256.test(raw.bundleSha256??''),'workspace bundle');
  }
  if(raw.token!==undefined){
    need(typeof raw.token==='string'&&raw.token.length>=16&&raw.token.length<=512&&!/\s/.test(raw.token),'workspace token');
  }
  return {
    mode:'git',
    repository:raw.repository,
    sha:raw.sha,
    visibility,
    ...(raw.base?{base:raw.base}:{}),
    ...(raw.bundleArtifactId?{bundleArtifactId:raw.bundleArtifactId,bundleSha256:raw.bundleSha256}:{}),
    ...(raw.token?{token:raw.token}:{})
  };
}

function validateInputFile(item,runtimeClass){
  need(item&&typeof item==='object'&&!Array.isArray(item),'inputFile');
  need(artifactIdPattern.test(item.id??''),'inputFile id');
  const rel=safeRelPath(item.path??'');
  need(Boolean(rel),'inputFile path');
  need(sha256.test(item.sha256??''),'inputFile sha256');
  const bytes=item.bytes===undefined?undefined:(need(Number.isInteger(item.bytes)&&item.bytes>=0&&item.bytes<=50*1024*1024,'inputFile bytes'),item.bytes);
  const dataClass=item.dataClass??'public';
  enforceRuntimeBoundary({runtimeClass,dataClass});
  let sourceUrl;
  if(item.sourceUrl!==undefined){
    need(typeof item.sourceUrl==='string'&&item.sourceUrl.length<=2048,'inputFile sourceUrl');
    try{const url=new URL(item.sourceUrl);need(url.protocol==='https:'&&url.hostname&&!url.username&&!url.password&&!url.hash,'inputFile sourceUrl');sourceUrl=url.href}
    catch{need(false,'inputFile sourceUrl')}
  }
  return {id:item.id,path:rel,sha256:item.sha256,dataClass,...(bytes!==undefined?{bytes}:{}),...(sourceUrl?{sourceUrl}:{})};
}

/**
 * Validate a private job delivered over the authenticated control channel.
 * Enforces approved free OpenCode model policy, credential exclusion, repo-free support,
 * dynamic tools/MCP/skills, and runtime confidentiality boundaries.
 */
export function validateJob(raw,{runtimeClass='public'}={}){
  need(raw&&typeof raw==='object'&&!Array.isArray(raw)&&(raw.v===1||raw.v===2),'version');
  const workspace=validateWorkspace(raw.workspace);
  const inferredClass=workspace.mode==='git'&&workspace.visibility==='private'?'private':'public';
  const dataClass=raw.dataClass===undefined?inferredClass:raw.dataClass;
  if(!DATA_CLASSES.has(dataClass))throw new WorkerError('runtime_boundary_violation','unknown dataClass');
  enforceRuntimeBoundary({runtimeClass,dataClass,workspace});

  // Never allow secrets/credentials/tokens in model prompts, setup, checks, skills, or config.
  const withoutWorkspaceToken={...raw,workspace:workspace.mode==='git'?{...workspace,token:undefined}:workspace};
  need(!hasCredential(withoutWorkspaceToken),'credential in job payload');

  const models=list(raw.models,6,'models').map(m=>{need(typeof m==='string'&&modelName.test(m),'model');return m});
  const prompt=text(raw.prompt??'',limits.prompt,'prompt');
  need(!prompt||models.length>0,'a prompt needs a model');

  const setup=list(raw.setup,limits.maxSetup,'setup').map(s=>{
    need(s&&typeof s.name==='string'&&name.test(s.name),'setup name');
    return {name:s.name,run:text(s.run,20000,'setup script'),minutes:minutes(s.minutes,60,15,'setup minutes')};
  });
  const checks=list(raw.checks,limits.maxChecks,'checks').map(c=>text(c,2000,'check'));
  const skills=list(raw.skills,limits.maxSkills,'skills').map(s=>{
    need(s&&typeof s==='object'&&!Array.isArray(s),'skill');
    if(s.content!==undefined){
      need(name.test(s.name??''),'skill name');
      return {name:s.name,content:text(s.content,40000,'skill text')};
    }
    if(s.artifactId!==undefined){
      need(name.test(s.name??'')&&artifactIdPattern.test(s.artifactId)&&sha256.test(s.sha256??''),'skill artifact');
      return {name:s.name,artifactId:s.artifactId,sha256:s.sha256};
    }
    need(repository.test(s.repo??'')&&/^[A-Za-z0-9._\/-]{1,200}$/.test(s.path??'.')&&!(s.path??'').split('/').includes('..')&&
      (s.ref===undefined||(/^[A-Za-z0-9._\/-]{1,120}$/.test(s.ref)&&!s.ref.startsWith('-'))),'skill source');
    return {repo:s.repo,path:s.path??'.',...(s.ref?{ref:s.ref}:{})};
  });

  const kit=raw.kit;
  if(kit!==undefined){
    need(kit&&typeof kit==='object'&&!Array.isArray(kit)&&name.test(kit.name??'')&&sha256.test(kit.sha256??'')&&
      artifactIdPattern.test(kit.artifactId??''),'kit');
  }

  let inputFiles=list(raw.inputFiles,limits.maxInputs,'inputFiles').map(f=>validateInputFile(f,runtimeClass));
  let jointEvidence;
  if(raw.jointEvidence!==undefined){
    need(runtimeClass==='public'&&['public','synthetic'].includes(dataClass)&&workspace.mode==='none'&&!inputFiles.length&&!raw.patch&&!raw.terminalAllowed,'joint evidence boundary');
    jointEvidence=validateJointEvidence(raw.jointEvidence);
    inputFiles=jointEvidence.members.map(f=>validateInputFile(f,runtimeClass));
  }
  if(dataClass!=='owner_source'&&inputFiles.some(f=>f.dataClass==='owner_source'))throw new WorkerError('runtime_boundary_violation','owner source input in another job');
  const plugins=list(raw.plugins,10,'plugins').map(p=>text(p,200,'plugin'));
  const mcp=raw.mcp??{};
  need(typeof mcp==='object'&&!Array.isArray(mcp)&&Object.keys(mcp).length<=16&&Object.keys(mcp).every(k=>name.test(k)),'mcp');
  const config=raw.config??{};
  need(typeof config==='object'&&!Array.isArray(config),'config');
  need(raw.effort===undefined||/^[a-z]{1,12}$/.test(raw.effort),'effort');
  need(raw.workspaceKey===undefined||(typeof raw.workspaceKey==='string'&&/^[a-f0-9]{16,64}$/.test(raw.workspaceKey)),'workspace key');

  if(jointEvidence)need(Array.isArray(raw.outputs)&&raw.outputs.length===1&&raw.outputs[0]==='verdict.json','joint evidence review outputs');
  const wanted=list(raw.outputs,limits.maxOutputs,'outputs').map(o=>{
    const rel=safeRelPath(o);
    need(Boolean(rel),'output');
    return rel;
  });

  if(raw.diagnosticBundle!==undefined)need(raw.diagnosticBundle===true&&runtimeClass==='public'&&['public','synthetic'].includes(dataClass)&&workspace.mode==='none'&&!jointEvidence&&!raw.terminalAllowed&&wanted.includes('report.md')&&!wanted.some(p=>p==='diagnostics.json'||p.startsWith('scratch/')),'diagnostic bundle boundary');
  if(raw.nativeModelDiagnostic!==undefined)need(raw.nativeModelDiagnostic==='native-model-diagnostic-v1'&&raw.v===2&&runtimeClass==='public'&&dataClass==='synthetic'&&workspace.mode==='none'&&!prompt&&models.length===1&&!setup.length&&!checks.length&&!skills.length&&!inputFiles.length&&!plugins.length&&!Object.keys(mcp).length&&!Object.keys(config).length&&!wanted.length&&!raw.patch&&!raw.jointEvidence&&!raw.diagnosticBundle&&!raw.rawRepack&&!raw.terminalAllowed&&!raw.carry&&!raw.carryArtifact&&!kit&&!raw.effort&&raw.rounds===1&&raw.minutes===5,'fixed native model diagnostic boundary');
  let rawRepack;
  if(raw.rawRepack!==undefined){
    const p=raw.rawRepack;
    need(p&&typeof p==='object'&&Object.keys(p).sort().join(',')==='digest,inputs,prior,recipe'&&p.recipe==='raw-xz-repack-v1'&&sha256.test(p.digest)&&Array.isArray(p.inputs)&&p.inputs.length===2&&p.prior,'fixed repack plan');
    need(runtimeClass==='public'&&['public','synthetic'].includes(dataClass)&&workspace.mode==='none'&&!prompt&&!models.length&&!setup.length&&!checks.length&&!skills.length&&!plugins.length&&!Object.keys(mcp).length&&!Object.keys(config).length&&!raw.patch&&!raw.jointEvidence&&!raw.diagnosticBundle&&!raw.terminalAllowed&&!raw.carry&&!raw.carryArtifact&&!kit&&wanted.length===1&&wanted[0]==='report.md'&&raw.minutes===5,'fixed repack runtime boundary');
    const refs=[...p.inputs,p.prior];
    need(inputFiles.length===3&&new Set(refs.map(x=>x?.id)).size===3&&new Set(refs.map(x=>x?.path)).size===3&&refs.every((x,i)=>x&&Object.keys(x).sort().join(',')==='bytes,id,path,sha256'&&/^art-[a-f0-9]{32}$/.test(x.id)&&sha256.test(x.sha256)&&Number.isInteger(x.bytes)&&x.bytes>0&&x.bytes<=400000&&(i===2?x.path==='prior-report.md':/^[A-Za-z0-9_-]{1,100}\.csv$/.test(x.path))&&x.id===inputFiles[i].id&&x.path===inputFiles[i].path&&x.sha256===inputFiles[i].sha256&&x.bytes===inputFiles[i].bytes&&['public','synthetic'].includes(inputFiles[i].dataClass))&&p.inputs.reduce((n,x)=>n+x.bytes,0)<=4*1024*1024-2048,'fixed repack exact inputs');
    rawRepack=p;
  }
  const defaultPatch=workspace.mode==='git';
  const patch=raw.patch===undefined?defaultPatch:Boolean(raw.patch);
  if(patch)need(workspace.mode==='git','patch requires git workspace');

  let carryArtifact;
  if(raw.carryArtifact!==undefined){
    need(raw.carryArtifact&&typeof raw.carryArtifact==='object'&&artifactIdPattern.test(raw.carryArtifact.artifactId??'')&&
      sha256.test(raw.carryArtifact.sha256??''),'carryArtifact');
    carryArtifact={artifactId:raw.carryArtifact.artifactId,sha256:raw.carryArtifact.sha256};
  }

  return {
    v:2,
    ...(raw.terminalAllowed===true&&!prompt&&workspace.mode==='none'&&!inputFiles.length&&!raw.carry&&!raw.carryArtifact&&!kit&&['public','synthetic'].includes(dataClass)?{terminalAllowed:true}:{}),
    ...(raw.desktopAllowed===true&&raw.terminalAllowed===true&&!prompt&&workspace.mode==='none'&&!inputFiles.length&&!raw.carry&&!raw.carryArtifact&&!kit&&['public','synthetic'].includes(dataClass)?{desktopAllowed:true}:{}),
    dataClass,
    workspace,
    prompt,
    models,
    setup,
    checks,
    skills,
    inputFiles,
    ...(jointEvidence?{jointEvidence}:{}),
    plugins,
    mcp,
    config,
    outputs:wanted,
    ...(raw.diagnosticBundle===true?{diagnosticBundle:true}:{}),
    ...(rawRepack?{rawRepack}:{}),
    ...(raw.nativeModelDiagnostic?{nativeModelDiagnostic:raw.nativeModelDiagnostic}:{}),
    patch,
    rounds:raw.rounds===undefined?2:(need(Number.isInteger(raw.rounds)&&raw.rounds>=0&&raw.rounds<=5,'rounds'),raw.rounds),
    minutes:minutes(raw.minutes,330,45,'minutes'),
    ...(raw.effort?{effort:raw.effort}:{}),
    ...(raw.workspaceKey?{workspaceKey:raw.workspaceKey}:{}),
    ...(kit?{kit:{name:kit.name,artifactId:kit.artifactId,sha256:kit.sha256}}:{}),
    ...(raw.carry?{carry:text(raw.carry,limits.text,'carried change')}:{}),
    ...(carryArtifact?{carryArtifact}:{})
  };
}

/**
 * Minimal runner launch identity from GitHub Actions environment + opaque launch reference.
 * No target repository, target SHA, task prompt, or job payload exists on the public launch surface.
 */
export function identity(env,{allowLocal=false}={}){
  const run=env.GITHUB_RUN_ID??'',repo=env.GITHUB_REPOSITORY??'',sha=env.GITHUB_SHA??'';
  const actor=env.GITHUB_ACTOR??'',triggering=env.GITHUB_TRIGGERING_ACTOR??'';
  const launchRef=env.OC_LAUNCH_REF??'';
  const runtimeClass=(env.OC_RUNTIME_CLASS||'public').trim();
  const ok=env.GITHUB_ACTIONS==='true'&&env.GITHUB_EVENT_NAME==='workflow_dispatch'&&env.GITHUB_REF==='refs/heads/main'&&
    env.GITHUB_RUN_ATTEMPT==='1'&&/^[1-9]\d{0,15}$/.test(run)&&repository.test(repo)&&commit.test(sha)&&
    actor===repo.split('/')[0]&&triggering===actor;
  if(!ok)throw new WorkerError('invalid_environment','runner identity check failed');
  if(!launchRefPattern.test(launchRef))throw new WorkerError('invalid_environment','invalid launch_ref');
  if(!RUNTIME_CLASSES.has(runtimeClass))throw new WorkerError('runtime_boundary_violation','invalid runtime class');
  const controlUrl=parseControlUrl(env.OC_CONTROL_URL,{allowLocal});
  const oidcAudience=(env.OC_OIDC_AUDIENCE||controlUrl).trim();
  if(!oidcAudience||oidcAudience.length>512)throw new WorkerError('invalid_environment','invalid oidc audience');
  return {
    run,
    attempt:1,
    repo,
    sha,
    actor,
    workflowRef:env.GITHUB_WORKFLOW_REF??'',
    launchRef,
    controlUrl,
    oidcAudience,
    runtimeClass
  };
}
