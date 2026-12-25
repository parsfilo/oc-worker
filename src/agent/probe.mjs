import {setTimeout as delay} from 'node:timers/promises';
import {clean} from './feed.mjs';

// Preparing a computer takes minutes. When no model answers from here, all of that is for nothing, so this is asked first.
/** The model cannot go on but another one may. */
export const modelTrouble=/^provider\.(?:rate-limit|free-limit|quota|no-route|internal|timeout|invalid-output|overloaded|unavailable)$/;
const question='Answer with the single word: ready';
/**
 * Ask one model after the other for one word, until one answers.
 * `model` is the first that did, `refused` are those that said no. Silence and unknown trouble decide nothing.
 */
export async function probeModels({models,start,stopped=()=>false,beat=async()=>{},each=45_000,tick=250,now=Date.now}){
  const refused=[],heard=new Map();let over=false;
  const server=await start();
  const reading=(async()=>{
    for await(const e of server.events()){
      if(over)return;
      const d=e.data??{},say=v=>{if(d.sessionID&&!heard.has(d.sessionID))heard.set(d.sessionID,v)};
      if(e.type==='session.execution.succeeded')say('ok');
      else if(e.type==='session.execution.failed')say(modelTrouble.test(d.error?.type??'')?'refused':'unknown');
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
      if(said==='refused')refused.push(model);
      else await server.interrupt(id).catch(()=>{});
    }
    return {refused};
  }finally{over=true;server.stop();void reading}
}
/** The order in which the work itself uses the models: who answered first, who refused last. */
export function inOrder(models,{model,refused}){
  const place=m=>m===model?0:refused.includes(m)?2:1;
  return models.toSorted((a,b)=>place(a)-place(b));
}
export const trouble=refused=>clean('No model answers from this computer: '+refused.join(', '),300);
