// Fixed one-turn synthetic native CLI diagnostic. No user-defined code, tools,
// provider override, session reuse, credentials, or request/response interception.
import {spawn} from 'node:child_process';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {failureCode,retryHint} from './probe.mjs';

export const NATIVE_DIAGNOSTIC_FEATURE='native-model-diagnostic-v1';
export const NATIVE_DIAGNOSTIC_AGENT='oc-native-diagnostic';
export const NATIVE_DIAGNOSTIC_PROMPT='Answer with the single word: ready';
export const nativeDiagnosticPlugin=`export default {id:'oc-diagnostic-veto',async setup(ctx){
  await ctx.session.hook('retry',event=>{event.decision={retry:false}});
  await ctx.agent.transform(editor=>editor.update('${NATIVE_DIAGNOSTIC_AGENT}',agent=>{
    agent.mode='primary';agent.steps=1;agent.description='Fixed synthetic diagnostic';
  }));
}};`;
const approvedVersion=JSON.parse(readFileSync(new URL('../../.github/actions/agent/package.json',import.meta.url),'utf8')).dependencies['@opencode/cli'];
export const nativeDiagnosticSettings=(model,plugin)=>({
  model,update:'disable',share:'disabled',snapshots:false,automations:false,warming:false,
  compaction:{auto:false,background:false},permissions:[{action:'*',resource:'*',effect:'deny'}],plugins:[plugin]
});
const versionPattern=/^\d+\.\d+\.\d+$/;
const safeModel=/^opencode\/[a-zA-Z0-9_.-]{1,100}$/;
const eventTypes=new Set(['step_start','text','step_finish','error','tool_use','retry']);
const noUsage={input:0,cached:0,output:0,reasoning:0,steps:0};

export function nativeProcessOnce(command,args,{env,cwd,signal,timeoutMs}){
  return new Promise(resolve=>{
    if(signal?.aborted)return resolve({code:null,stdout:'',interrupted:true});
    const child=spawn(command,args,{env,cwd,stdio:['ignore','pipe','pipe'],detached:true});
    let stdout='',bytes=0,interrupted=false,finished=false;
    const cleanupGroup=()=>{if(child.pid)try{process.kill(-child.pid,'SIGKILL')}catch{}};
    const kill=()=>{interrupted=true;cleanupGroup()};
    const timer=setTimeout(kill,timeoutMs);signal?.addEventListener('abort',kill,{once:true});
    const take=(chunk,keep)=>{bytes+=chunk.length;if(bytes>262144)kill();else if(keep)stdout+=chunk.toString('utf8')};
    child.stdout.on('data',chunk=>take(chunk,true));child.stderr.on('data',chunk=>take(chunk,false));
    const done=code=>{if(finished)return;finished=true;clearTimeout(timer);signal?.removeEventListener('abort',kill);
      resolve({code,stdout,interrupted})};
    // A plugin host may retain an inherited pipe after the standalone parent
    // exits; terminate only this owned process group, then drain remaining bytes.
    child.once('exit',cleanupGroup);child.once('error',()=>done(null));child.once('close',code=>done(code));
  });
}

/** Bounded structured evidence only. Arbitrary model text/error response body is
 * deliberately not retained. A tool, retry, extra step or malformed output is
 * never a successful comparison even if the native executable exits zero. */
export function assessNativeCli(model,version,raw,now=Date.now()){
  const base={recipe:NATIVE_DIAGNOSTIC_FEATURE,model,version,versionVerified:true,observedAt:now,exitCode:Number.isInteger(raw.code)?raw.code:null};
  if(raw.interrupted)return {...base,status:'interrupted',events:[],usage:{...noUsage}};
  let events;
  try{events=raw.stdout.trim().split('\n').filter(Boolean).map(line=>JSON.parse(line))}catch{return {...base,status:'invalid',events:[],usage:{...noUsage}}}
  const kinds=events.map(e=>e?.type);
  const invalid=()=>({...base,status:'invalid',events:kinds.length<=20&&kinds.every(k=>eventTypes.has(k))?kinds:[],usage:{...noUsage}});
  if(!events.length||events.length>20||kinds.some(k=>!eventTypes.has(k))||kinds.includes('retry')||kinds.includes('tool_use'))return invalid();
  if(raw.code===0&&kinds.join(',')==='step_start,text,step_finish'&&events[1].part?.text?.trim().toLowerCase()==='ready'&&events[2].part?.reason==='stop'){
    const t=events[2].part.tokens??{},usage={input:t.input,cached:t.cache?.read,output:t.output,reasoning:t.reasoning,steps:1};
    if(Object.values(usage).every(n=>Number.isSafeInteger(n)&&n>=0))return {...base,status:'ready',events:kinds,usage};
    return invalid();
  }
  if(raw.code===1&&kinds.join(',')==='step_start,error'){
    const e=events[1].error??{},why=['provider.invalid-request','provider.content-filter'].includes(e.type)?e.type:failureCode(e.type);
    const retryAfterMs=Number.isSafeInteger(e.retryAfterMs)&&e.retryAfterMs>0&&e.retryAfterMs<=86400_000?e.retryAfterMs:undefined;
    const retryAt=retryAfterMs===undefined?undefined:retryHint(now+retryAfterMs,now);
    if(why!=='unknown')return {...base,status:'refused',events:kinds,usage:{...noUsage},why,...(Number.isInteger(e.status)&&e.status>=400&&e.status<=599?{httpStatus:e.status}:{}),...(retryAt?{retryAfterMs,retryAt}: {})};
  }
  return invalid();
}

export async function runNativeModelDiagnostic(model,dir,env,signal,{command='opencode',invoke=nativeProcessOnce,now=Date.now,deadlineAt=now()+60000}={}){
  const invalid={recipe:NATIVE_DIAGNOSTIC_FEATURE,model,version:approvedVersion,versionVerified:false,observedAt:now(),exitCode:null,status:'invalid',events:[],usage:{...noUsage}};
  // Do not silently change a configured network route or use a different runtime.
  if(signal?.aborted||!Number.isFinite(deadlineAt)||now()>=deadlineAt||process.platform!=='linux'||!safeModel.test(model)||!versionPattern.test(approvedVersion)||Object.keys(env).some(k=>/^(?:https?_proxy|all_proxy)$/i.test(k)&&env[k]))return invalid;
  const root=mkdtempSync(join(dir,'native-diagnostic-'));
  try{
    const home=join(root,'home'),cwd=join(root,'work'),plugin=join(root,'plugin');
    for(const p of [home,cwd,plugin])mkdirSync(p,{mode:0o700});
    writeFileSync(join(plugin,'server.js'),nativeDiagnosticPlugin,{mode:0o600,flag:'wx'});
    const clean={PATH:env.PATH,HOME:home,XDG_CONFIG_HOME:join(home,'config'),XDG_DATA_HOME:join(home,'data'),XDG_CACHE_HOME:join(home,'cache'),
      LANG:'C.UTF-8',NO_COLOR:'1',CI:'true'};
    const version=await invoke(command,['--version'],{cwd,env:clean,signal,timeoutMs:Math.max(1,Math.min(10000,deadlineAt-now()))});
    if(signal?.aborted||now()>=deadlineAt||version.interrupted||version.code!==0||version.stdout.trim()!==`opencode v${approvedVersion}`)return invalid;
    const raw=await invoke(command,['run','--standalone','--format','json','--title','Work','--agent',NATIVE_DIAGNOSTIC_AGENT,'--model',model,NATIVE_DIAGNOSTIC_PROMPT],
      {cwd,env:{...clean,OPENCODE_CONFIG_CONTENT:JSON.stringify(nativeDiagnosticSettings(model,plugin))},signal,timeoutMs:Math.max(1,Math.min(60000,deadlineAt-now()))});
    return assessNativeCli(model,approvedVersion,raw,now());
  }finally{rmSync(root,{recursive:true,force:true})}
}
