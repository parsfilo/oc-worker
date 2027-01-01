import {setTimeout as delay} from 'node:timers/promises';
import {clean} from './feed.mjs';

// Preparing a computer takes minutes. When no model answers from here, all of that is for nothing, so this is asked first.
/** The model cannot go on but another one may. */
export const modelTrouble=/^provider\.(?:rate-limit|free-limit|quota|no-route|internal|timeout|invalid-output|overloaded|unavailable|auth|authentication|unauthorized|forbidden|model-not-found|not-found|transport|connection)$/;
export const quotaFailure=why=>/^provider\.(?:rate-limit|free-limit|quota)$/.test(why??'');
export const failureCode=why=>modelTrouble.test(why??'')?why:why==='timeout'||why==='silent'?'provider.timeout':'unknown';
const maxRetryMs=86400_000;
export const retryHint=(at,now)=>Number.isFinite(at)&&Number.isSafeInteger(now)&&at>now&&Math.ceil(at)<=now+maxRetryMs?Math.ceil(at):undefined;
// OpenCode's structured provider error reports a *duration* on terminal and retry events.
// Only a retry-scheduled event has an absolute timestamp. Keep the later valid observation.
export function retryEventHint(event,now,prior){
  const d=event.data??{},ms=d.error?.retryAfterMs;
  if(!modelTrouble.test(d.error?.type??''))return prior;
  const duration=Number.isFinite(ms)&&ms>0&&ms<=maxRetryMs?retryHint(now+ms,now):undefined;
  const scheduled=event.type==='session.retry.scheduled'?retryHint(d.at,now):undefined;
  return Math.max(prior??0,duration??0,scheduled??0)||undefined;
}
export const failureStatus=failures=>failures.length&&failures.every(x=>quotaFailure(x.why))?'model_limit':'provider_unavailable';

const question='Answer with the single word: ready';
/**
 * Ask one model after the other for one word, until one answers.
 * `model` is the first that did, `refused` are those that said no. Silence and unknown trouble decide nothing.
 */
export async function probeModels({models,start,stopped=()=>false,beat=async()=>{},refusal=()=>{},each=45_000,tick=250,now=Date.now}){
  const refused=[],heard=new Map(),reasons=new Map(),hints=new Map();let over=false;
  const server=await start();
  const reading=(async()=>{
    for await(const e of server.events()){
      if(over)return;
      const d=e.data??{},say=v=>{if(d.sessionID&&!heard.has(d.sessionID)){heard.set(d.sessionID,v);reasons.set(d.sessionID,failureCode(d.error?.type))}};
      if(d.sessionID&&!heard.has(d.sessionID)&&(e.type==='session.execution.failed'||e.type==='session.retry.scheduled')){
        const hint=retryEventHint(e,now(),hints.get(d.sessionID));if(hint!==undefined)hints.set(d.sessionID,hint);
      }
      if(e.type==='session.execution.succeeded')say('ok');
      else if(e.type==='session.execution.failed')say('refused');
      else if(e.type==='session.retry.scheduled'&&modelTrouble.test(d.error?.type??'')&&(d.attempt>=2||d.at-now()>10_000))say('refused');
    }
  })().catch(()=>{});
  try{
    for(const model of models){
      if(stopped())break;
      const id=await server.create(model),until=now()+each;
      await server.say(id,question);
      while(!heard.has(id)&&now()<until&&!stopped()){await beat();await delay(tick)}
      const said=heard.get(id);
      if(said==='ok')return {model,refused};
      if(!stopped()){
        refused.push(model);refusal(model,said==='refused'?reasons.get(id):'provider.timeout',hints.get(id));
      }
      // A discarded session may have a retry scheduled. Interrupt it before moving on.
      await server.interrupt(id).catch(()=>{});
    }
    return {refused};
  }finally{over=true;server.stop();void reading}
}
/** The order in which the work itself uses the models: who answered first, who refused last. */
export function inOrder(models,{model,refused}){
  const place=m=>m===model?0:1;
  return models.filter(m=>!refused.includes(m)).toSorted((a,b)=>place(a)-place(b));
}
export const trouble=refused=>clean('No model answers from this computer: '+refused.join(', '),300);
