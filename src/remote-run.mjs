import {verifyProfile} from './profile-verify.mjs';
import {createCandidate} from './candidate.mjs';
import {runBounded} from './target-check.mjs';
import {verifyTaskRuntime,selectTaskRuntime} from './runtime-selection.mjs';
import {manage,liveEnvelope,derive,decode,readMail} from './live-session.mjs';
import {workerManaged} from './managed-worker/worker.mjs';
import {installationScope,defaultScope} from './installation.mjs';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import { getProfile,validateProfile } from './profiles.mjs';
import { fetchCatalog,freeCatalog } from './catalog.mjs';
import { createTelemetrySink, streamOpenCode } from './telemetry.mjs';
import {decodeEnvelope} from './public-quality.mjs';
import {createQualitySession} from './quality-live-mcp.mjs';

export function requireDeveloperRules(report,profile='developer',mcp=[],plugins=null){
  if(report?.version!==1||report.profile!==profile||report.policyVersion!==1||
    report.rulesVerified!==true||report.runtimeRegistrationVerified!==true||
    JSON.stringify(report.connectedMcp)!==JSON.stringify(mcp)||(plugins?.length&&JSON.stringify(report.loadedPlugins)!==JSON.stringify(plugins))||
    !Array.isArray(report.warnings)||report.warnings.length)
    throw new Error('Developer profile rules were not verified');
}
export function validateTask(raw,scope=defaultScope) {
  const mode=raw.mode??'bootstrap';
  if(!['bootstrap','smoke','task','telemetry-probe'].includes(mode)) throw new TypeError('Invalid run mode');
  const profile=validateProfile(getProfile(raw.profile??'developer'));
  const repository=raw.repository??'parsfilo/oc-worker';
  const match=/^([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9][A-Za-z0-9_.-]*)$/.exec(repository);
  if(!match || (!scope.owners.has(match[1])&&!scope.repositories.has(repository))) throw new TypeError('Target owner is not authorized');
  if(raw.sha && !/^[a-f0-9]{40}$/.test(raw.sha)) throw new TypeError('Target ref must be a full SHA');
  const rawPrompt=raw.prompt??'';
  if(typeof rawPrompt!=='string'||rawPrompt.length>1800)throw new TypeError('Invalid public task description');
  const managed=/^oc-task-v1:([a-zA-Z0-9_-]{43}):([\s\S]+)$/.exec(rawPrompt);
  if(rawPrompt.startsWith('oc-task-v1:')&&!managed)throw new TypeError('Invalid managed task');
  const prompt=managed?managed[2]:rawPrompt;
  if(managed&&(mode!=='task'||!['developer','maintenance'].includes(profile.name)||raw.qualityEnvelope||prompt.startsWith('oc-live-v1:')))
    throw new TypeError('Invalid managed task scope');
  if(typeof prompt!=='string' || prompt.length>1800 || /gh[pousr]_|github_pat_|mul_[a-zA-Z0-9]{12}|-----BEGIN|doppler_[A-Za-z0-9]+/i.test(prompt))
    throw new TypeError('Invalid public task description');
  if(mode==='task' && (!raw.sha || !prompt.trim() || (profile.mode!=='edit'&&!(profile.name==='review'&&raw.runtimeDigest))))
    throw new TypeError('Editing requires a public task, exact SHA and editing profile');
  if(mode==='smoke' && prompt) throw new TypeError('Smoke prompt is fixed');
  if(mode==='telemetry-probe' && (prompt || repository!=='parsfilo/oc-worker' || !raw.sha || profile.name!=='developer')) throw new TypeError('Invalid telemetry probe scope');
  const workflows=raw.workflows===true||raw.workflows==='true';
  if(raw.workflows&&!workflows&&raw.workflows!=='false')throw new TypeError('Invalid workflow edit flag');
  if(workflows&&(mode!=='task'||profile.name!=='developer'||raw.qualityEnvelope||managed||prompt.startsWith('oc-live-v1:')||raw.runtimeDigest))
    throw new TypeError('Workflow edits need a plain developer task');
  const model=raw.model??'auto';
  if(model!=='auto' && !/^opencode\/[a-z0-9][a-z0-9._-]*$/.test(model)) throw new TypeError('Invalid model ID');
  const qualityEnvelope=raw.qualityEnvelope??'';
  if(prompt.startsWith('oc-live-v1:')){
    const request=liveEnvelope(prompt);
    if(mode!=='task'||!raw.sha||!scope.workers.has(repository)||
      profile.name!=='developer'||qualityEnvelope||(request.mode==='offline'&&model!=='auto'))
      throw new TypeError('Invalid live scope');
  }
  if(qualityEnvelope){
    const v=decodeEnvelope(qualityEnvelope);
    if(!['task','bootstrap'].includes(mode)||profile.name!=='developer'||v.scope.repository!==repository||v.scope.headSha!==raw.sha||
       (mode==='task'?!v.findings.length:v.findings.length!==0||prompt!==''))
      throw new TypeError('Quality scope does not match task');
  }else if(typeof qualityEnvelope!=='string')throw new TypeError('Invalid quality envelope');
  const runtimeDigest=raw.runtimeDigest??'';
  if(profile.name==='maintenance'&&!runtimeDigest)throw new TypeError('Maintenance requires an attested runtime');
  if(typeof runtimeDigest!=='string'||(runtimeDigest&&(!/^[a-f0-9]{64}$/.test(runtimeDigest)||mode!=='task'||
    !['developer','maintenance','review'].includes(profile.name)||qualityEnvelope||prompt.startsWith('oc-live-v1:'))))
    throw new TypeError('Invalid selected task runtime');
  return {mode,profile:profile.name,repository,sha:raw.sha??'',prompt,model,...(runtimeDigest?{runtimeDigest}:{}),...(managed?{managedPeer:managed[1]}:{}),...(qualityEnvelope?{qualityEnvelope}:{})};
}
// A generic 429, another model, partial output or any ambiguous error ends the run.
export function canRetryModel(result,model){
  if(result.status!==1||String(result.stderr??'').trim())return false;
  let error;
  for(const line of String(result.stdout??'').split(/\r?\n/)){
    if(!line.trim())continue;
    let event;
    try{event=JSON.parse(line)}catch{return false}
    if(event?.type==='step_start')continue;
    if(event?.type!=='error'||error||!event.error)return false;
    error=event.error;
  }
  if(!error||error.scope!=='model'||error.model!==model||
    /free usage limit|provider[.]free-limit|FreeUsageLimitError|billing|payment|account|quota/i.test(JSON.stringify(error)))return false;
  return (error.name==='ModelRateLimitError'&&error.code==='model_rate_limit_exceeded')||
    (error.name==='ModelNotFoundError'&&error.code==='model_not_found');
}
export function classifyModelOutput(result, expectedSmoke=false) {
  let answer='', errors=[];
  for(const line of String(result.stdout??'').split(/\r?\n/)){
    try {
      const item=JSON.parse(line);
      if(item.type==='text' && typeof item.part?.text==='string') answer+=item.part.text;
      if(item.type==='error') errors.push(JSON.stringify(item.error??item));
    }catch{}
  }
  // Normal model text, tool output and code may discuss rate limits.
  // Only structured error events or stderr of an unsuccessful process can signal one.
  const failure=errors.join('\n')+(result.status!==0?'\n'+String(result.stderr??''):'');
  if(/FreeUsageLimitError|provider\.free-limit|free usage limit/i.test(failure))return {status:'provider_limit'};
  if(/rate.limit|rate limit|too many requests|\b429\b/i.test(failure))return {status:'rate_limit'};
  if(result.status!==0 || errors.length)return {status:'model_error'};
  if(expectedSmoke)return {status:answer.trim()==='330'?'succeeded':'unexpected_answer'};
  return {status:'succeeded'};
}
export function selectModel(catalog,available, requested='auto', image=false, excluded=[]) {
  const choices=freeCatalog(catalog,{cliIds:available,image}).filter(model=>!excluded.includes(model.id));
  if(requested!=='auto'){
    const match=choices.find(m=>m.id===requested);
    if(!match)throw new Error('Requested model is not verified free and available');
    return match.id;
  }
  // Deterministic preference based on declared capability, not speculative quota.
  const preference=['opencode/deepseek-v4.1-flash-free','opencode/hy4-flash-free',
    'opencode/muse-ember-1.1-free','opencode/flint-v1.1-free','opencode/big-pickle'];
  const sorted=[...choices].sort((a,b)=>{
    const x=preference.indexOf(a.id),y=preference.indexOf(b.id);
    return (x<0?100:x)-(y<0?100:y) || a.id.localeCompare(b.id);
  });
  if(!sorted.length)throw new Error('No compatible free model');
  return sorted[0].id;
}
const managedStatus=type=>type==='provider.free-limit'?'provider_limit':type==='provider.rate-limit'?'rate_limit':'model_error';
function exec(command,args,options={}) {
  return spawnSync(command,args,{encoding:'utf8',timeout:240000,maxBuffer:8*1024*1024,windowsHide:true,...options});
}
const probeReasons=new Set(['http_401','http_403','http_404','http_429','http_4xx','http_5xx','http_other',
 'network','response_size','response_json','revision_changed','deadline','scope_expired','query_budget_or_cooldown',
 'public_quality_unavailable_or_revision_changed','codacy_public_query_unavailable','sonar_public_query_unavailable',
 'sonar_projects_incomplete','sonar_mapping_unverified','sonar_analysis_changed','codacy_analysis_changed',
 'sonar_pr_analysis_missing','sonar_revision_unverified','sonar_project_unverified','sonar_incomplete_analysis',
 'finding_scope_changed','codacy_revision_or_analysis_unverified','codacy_incomplete_or_ambiguous_findings']);
const safeProbeReason=reason=>probeReasons.has(reason)?reason:'evidence_unverified';
export function summarizeQualityProbe(reply,envelope){
 try{
  const e=JSON.parse(reply.content[0].text);
  if(reply.isError)return {verified:false,reason:safeProbeReason(e.reason),providers:[]};
  const s=envelope.scope,expected=[...(s.codacy?['codacy']:[]),...(s.sonar?['sonar']:[])];
  if(e.version!==1||e.repository!==s.repository||e.repositoryId!==s.repositoryId||e.number!==s.number||
    e.headSha!==s.headSha||e.baseSha!==envelope.baseSha||!e.providers||
    Object.keys(e.providers).length!==expected.length)return {verified:false,reason:'evidence_unverified',providers:[]};
  const providers=expected.map(name=>{
   const p=e.providers[name];
   if(p?.state==='verified'&&p.revision===s.headSha&&['pass','fail'].includes(p.gate))return {name,state:'verified',gate:p.gate};
   return {name,state:'unverified',reason:safeProbeReason(p?.reason),...(name==='sonar'&&Array.isArray(p?.projects)?
    {projectReasons:p.projects.slice(0,4).map(x=>x.state==='verified'?'verified':safeProbeReason(x.reason))}:{})};
  });
  return {verified:providers.length>0&&providers.every(p=>p.state==='verified'),providers};
 }catch{return {verified:false,reason:'evidence_unverified',providers:[]};}
}
export async function runTask(task,{root=resolve('.'),target=resolve('target'),home=process.env.OC_WORKER_HOME,run=exec,runCheck=run===exec?runBounded:run,
  catalog=fetchCatalog, runModel=streamOpenCode,runManaged=workerManaged, sinkFactory=createTelemetrySink,pause=delay,scope=defaultScope}={}) {
  const validated=validateTask(task,scope);
  if(!home)throw new TypeError('Missing private worker home');
  const output=join(root,'output');
  mkdirSync(output,{recursive:true});
  const runtimeSelection=selectTaskRuntime(validated.runtimeDigest,{worker:process.env.GITHUB_REPOSITORY,
    workerSha:process.env.GITHUB_SHA,target:validated.repository,targetSha:validated.sha,
    profile:validated.profile,root,checkout:target,home});
  const runtimeDigest=runtimeSelection?.digest;
  if(runtimeSelection){
    const report=JSON.parse(readFileSync(join(output,'profile-check.json'),'utf8'));
    requireDeveloperRules(report,validated.profile,runtimeSelection.mcp,runtimeSelection.plugins);
    for(const field of ['discoveredSkills','installedSkillIds']){
      if(JSON.stringify(report[field])!==JSON.stringify(runtimeSelection.ids))
        throw Error('Registered skill bundle did not match the reviewed plan');
    }
  }
  const expectedProfile=validateProfile(getProfile(validated.profile));
  if(validated.qualityEnvelope)expectedProfile.mcp.push('quality-live');
  if((validated.mode==='task'||validated.qualityEnvelope) && expectedProfile.mcp.length){
    const evidenceFile=join(output,'profile-check.json');
    if(!existsSync(evidenceFile))throw new Error('Required MCP profile evidence missing');
    const evidence=JSON.parse(readFileSync(evidenceFile,'utf8'));
    if(evidence.profile!==validated.profile || expectedProfile.mcp.some(id=>!evidence.connectedMcp?.includes(id)))
      throw new Error('Required MCP tools not connected for editing task');
  }
  const version=JSON.parse(readFileSync(join(root,'runtime','profiles.json'),'utf8')).openCodeVersion;
  const versionResult=run('opencode',['--version'],{env:{...process.env,HOME:home}});
  if(versionResult.status!==0 || !new RegExp('(?:^|\\s)v?'+version.replace(/\./g,'\\.')+'(?:$|\\s)').test(String(versionResult.stdout).trim()))
    throw new Error('Pinned OpenCode version mismatch');
  const result={version:1,mode:validated.mode,profile:validated.profile,
    repository:validated.repository,sha:validated.sha||null,model:null,
    status:'bootstrap_verified',modelExecuted:false,patchAvailable:false,
    modelOutcome:null,patchSha256:null,validation:'not_run',...(runtimeDigest?{runtimeDigest}:{})};
  if(validated.prompt.startsWith('oc-live-v1:')){
    const {mode}=liveEnvelope(validated.prompt);
    let model=null;
    if(mode==='review'||mode==='test'||mode==='edit'||mode==='bundle'){
      const listed=run('opencode',['models'],{env:{PATH:process.env.PATH,HOME:home}});
      if(listed.status!==0)throw Error('No model catalog');
      const ids=listed.stdout.trim().split(/\s+/).filter(x=>/^opencode\/[a-z0-9._-]+-free$/.test(x));
      model=selectModel(await catalog(),ids,validated.model);
    }
    return manage(validated,model);
  }
  if(validated.mode==='bootstrap'){
    if(validated.qualityEnvelope){
      const envelope=decodeEnvelope(validated.qualityEnvelope);
      const current=run('git',['-C',target,'rev-parse','HEAD']);
      if(current.status!==0||current.stdout.trim()!==validated.sha)throw new Error('Quality probe target revision mismatch');
      const reply=await createQualitySession(envelope)('refresh');
      result.qualityProbe=summarizeQualityProbe(reply,envelope);
      if(!result.qualityProbe.verified)result.status='quality_probe_unverified';
    }
    return result;
  }
  if(validated.mode==='telemetry-probe'){
    const sink=sinkFactory(output);
    // Synthetic transport acceptance, never a model invocation.
    sink.onLine(JSON.stringify({type:'session_start'}));
    await pause(22000);
    sink.onLine(JSON.stringify({type:'step_start'}));
    await pause(22000);
    sink.onLine(JSON.stringify({type:'step_finish'}));
    await pause(22000);
    sink.onLine(JSON.stringify({type:'session_end'}));
    return {...result,status:'telemetry_probe_verified'};
  }
  if(validated.mode==='task'){
    const before=run('git',['-C',target,'rev-parse','HEAD']);
    const dirty=run('git',['-C',target,'status','--porcelain','--untracked-files=all']);
    if(before.status!==0 || before.stdout.trim()!==validated.sha || dirty.status!==0 || dirty.stdout.trim())
      throw new Error('Target checkout must start clean at exact SHA');
  }
  const listed=run('opencode',['models'],{env:{...process.env,HOME:home}});
  if(listed.status!==0)throw new Error('Unable to list runtime models');
  const ids=String(listed.stdout).split(/\r?\n/).filter(x=>/^opencode\/[a-z0-9._-]+$/.test(x));
  const modelCatalog=await catalog();
  const sink=sinkFactory(output,{base:target});
  const readOnly=runtimeSelection?.mode==='read';
  const restricted=((validated.profile==='developer'||runtimeSelection)&&!validated.qualityEnvelope)||readOnly;
  const prompt=validated.mode==='smoke'?
    'Synthetic arithmetic check. Do not use tools or inspect files. Reply only with the decimal result of 17 * 19 + 7.':
    validated.prompt+'\nDo not create commits, publish, or change git remotes. Keep modifications within this checkout.'+
      (readOnly?' Read only. Report concise source-backed findings with file paths; do not edit, run shell commands, or publish.':
      restricted?' Edit files directly. The runner executes tests after your edit.':' Run relevant tests.')+
      (runtimeSelection?.mcp.length?' Use the repo-scope current tool if you need to confirm the exact task revision.':'');
  const candidate=validated.mode==='task'&&!readOnly?createCandidate({root,target,output,sha:validated.sha,run,runCheck}):null;
  const attempts=[];
  const maxAttempts=validated.managedPeer?1:validated.model==='auto'?3:1;
  for(let n=0;n<maxAttempts;n++){
    let model=selectModel(modelCatalog,ids,validated.model,false,attempts.map(x=>x.model)),limit;
    const cmd=text=>['run','--standalone','--model',model,'--agent',validated.mode==='smoke'||readOnly?'plan':'build',
      '--format','json',...(validated.mode==='task'&&!restricted?['--auto']:[]),text];
    const plain=(text,options)=>runModel('opencode',cmd(text),{cwd:target,env:{...process.env,HOME:home,XDG_CONFIG_HOME:join(home,'.config'),OPENCODE_CONFIG_DIR:join(home,'.config','opencode'),
      GITHUB_TOKEN:'',GH_TOKEN:'',MULTICA_TOKEN:'',DOPPLER_TOKEN:''}},line=>sink.onLine(line),options);
    // Steerable tasks keep one session, so a model limit moves that session on. Plain runs keep the stricter rule in canRetryModel.
    const nextModel=type=>{
      limit=managedStatus(type);
      const tried=[...attempts.map(x=>x.model),model];
      if(validated.model!=='auto'||tried.length>=3)return null;
      let next;
      try{next=selectModel(modelCatalog,ids,'auto',false,tried)}catch{return null}
      attempts.push({model,status:limit});
      model=next;limit=undefined;
      return model;
    };
    const generated=validated.managedPeer?
        await runManaged({peer:validated.managedPeer,approved:prompt,model,target,output,env:{...process.env,HOME:home},
          protocol:{derive,decode,readMail},nextModel,followUp:async()=>{await candidate.verify(true);return candidate.followUp()},
          ...((runtimeSelection?.plugins.length||runtimeSelection?.mcp.length)?{verifyRuntime:({url,password})=>{
            const report=verifyProfile(validated.profile,{home,cwd:target,root,serverUrl:url,managedModel:model,attempts:5,
              deadline:Date.now()+25000,env:{...process.env,OPENCODE_PASSWORD:password}});
            requireDeveloperRules(report,validated.profile,runtimeSelection.mcp,runtimeSelection.plugins);
            for(const field of ['discoveredSkills','installedSkillIds']){
              if(JSON.stringify(report[field])!==JSON.stringify(runtimeSelection.ids))throw Error('Managed runtime skill mismatch');
            }
            writeFileSync(join(output,'profile-check.json'),JSON.stringify({...report,runtimeInstance:'managed'}),{mode:0o600});
          }}:{})}):
        await plain(prompt);
    const outcome=classifyModelOutput(generated,validated.mode==='smoke');
    if(validated.managedPeer&&generated.managedOutcome==='model_error'&&limit)outcome.status=limit;
    if(candidate&&!validated.managedPeer&&outcome.status==='succeeded'){
      await candidate.verify(true);
      for(let next;(next=await candidate.followUp());){
        const corrected=await plain(prompt+'\n'+next.prompt,{timeoutMs:next.timeoutMs});
        // A correction that does not finish leaves the earlier, complete patch as the result.
        if(classifyModelOutput(corrected).status!=='succeeded')break;
        await candidate.verify(true);
      }
    }
    attempts.push({model,status:outcome.status});
    result.model=model;
    result.modelExecuted=true;
    result.status=outcome.status;
    result.modelOutcome=outcome.status;
    if(readOnly&&outcome.status==='succeeded'){
      let review='';
      for(const line of String(generated.stdout??'').split(/\r?\n/)){
        try{
          const item=JSON.parse(line);
          if(item.type==='text'&&typeof item.part?.text==='string')review=(review+item.part.text).slice(0,6000);
        }catch{}
      }
      review=review.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g,'').trim();
      if(review&&!/gh[pousr]_|github_pat_|mul_[a-zA-Z0-9]{12}|-----BEGIN|doppler_[A-Za-z0-9]+/i.test(review))result.review=review;
      else result.status='review_unavailable';
    }
    if(validated.model!=='auto' || n===maxAttempts-1 || !canRetryModel(generated,model))
      break;
    if(validated.mode==='task'){
      const status=run('git',['-C',target,'status','--porcelain','--untracked-files=all']);
      if(status.status!==0)throw new Error('Unable to check working tree after model limit');
      if(status.stdout.trim())break; // Preserve a partial edit instead of repeating on top of it.
    }
    const remaining=freeCatalog(modelCatalog,{cliIds:ids}).filter(m=>!attempts.some(a=>a.model===m.id));
    if(!remaining.length)break;
  }
  result.attempts=attempts;
  if(readOnly){
    const head=run('git',['-C',target,'rev-parse','HEAD']);
    const status=run('git',['-C',target,'status','--porcelain','--untracked-files=all']);
    if(head.status!==0||head.stdout.trim()!==validated.sha||status.status!==0||status.stdout.trim())
      throw Error('Read-only review altered the target checkout');
    if(result.status==='succeeded')result.status='review_completed';
    return result;
  }
  if(candidate){
    // Already verified after a finished turn. Otherwise capture what an interrupted model left behind.
    if(!candidate.verified)await candidate.verify(result.status==='succeeded');
    if(candidate.patch){
      result.patchAvailable=true;
      result.patchSha256=candidate.sha256;
      result.validation=candidate.validation;
      if(candidate.repair)result.repair=candidate.repair;
      // A provider limit or interrupted model cannot erase already-edited files.
      // A patch remains reviewable but never counts as a completed agent task.
      if(result.status!=='succeeded')result.status='patch_needs_review';
      // A repository without a root package.json has nothing this runner can execute (Gradle, Python, Go and so on).
      // A completed change there stays succeeded and says so; the platform keeps it a draft and the repository's own checks decide.
      const unchecked=result.validation==='no_package_json'&&result.status==='succeeded';
      if(!['passed','docs_only'].includes(result.validation)&&!unchecked)result.status='patch_needs_review';
    }else if(result.status==='succeeded')result.status='no_changes';
  }
  return result;
}
export function workerExitCode({mode,profile,status}){
  if(mode==='task'&&profile==='review'&&status==='review_completed')return 0;
  return mode==='live'||['bootstrap_verified','telemetry_probe_verified','succeeded','no_changes'].includes(status)?0:2;
}
if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  const args=process.argv.slice(2);
  try{
    const scope=process.env.GITHUB_ACTIONS==='true'?installationScope(process.env):defaultScope;
    if(args[0]==='validate'){
      const task=validateTask({mode:process.env.OC_MODE,profile:process.env.OC_PROFILE,
        repository:process.env.OC_TARGET_REPO,sha:process.env.OC_TARGET_SHA,
        prompt:process.env.OC_PROMPT,model:process.env.OC_MODEL,runtimeDigest:process.env.OC_RUNTIME_DIGEST,qualityEnvelope:process.env.OC_QUALITY_ENVELOPE,workflows:process.env.OC_WORKFLOWS},scope);
      verifyTaskRuntime(task.runtimeDigest,{worker:process.env.GITHUB_REPOSITORY,workerSha:process.env.GITHUB_SHA,
        target:task.repository,targetSha:task.sha,profile:task.profile,root:resolve('.')});
      console.log(JSON.stringify({valid:true,mode:task.mode,profile:task.profile}));
    }else if(args[0]==='run'){
      const output=resolve('output');
      mkdirSync(output,{recursive:true});
      if(process.env.OC_PROFILE==='developer'&&!process.env.OC_QUALITY_ENVELOPE&&!process.env.OC_RUNTIME_DIGEST){
        const report=JSON.parse(readFileSync(join(output,'profile-check.json'),'utf8'));
        requireDeveloperRules(report);
      }
      const result=await runTask({mode:process.env.OC_MODE,profile:process.env.OC_PROFILE,
        repository:process.env.OC_TARGET_REPO,sha:process.env.OC_TARGET_SHA,
        prompt:process.env.OC_PROMPT,model:process.env.OC_MODEL,runtimeDigest:process.env.OC_RUNTIME_DIGEST,qualityEnvelope:process.env.OC_QUALITY_ENVELOPE,workflows:process.env.OC_WORKFLOWS},{scope});
      writeFileSync(join(output,'result.json'),JSON.stringify(result,null,2)+'\n');
      console.log(JSON.stringify({status:result.status,model:result.model,patchAvailable:result.patchAvailable}));
      process.exitCode=workerExitCode(result);
    }else throw new TypeError('Usage: node src/remote-run.mjs validate|run');
  }catch(error){console.error('Worker failed: '+error.message);process.exitCode=1;}
}
