import {createManagedLoop} from './loop.mjs';
import {setTimeout as delay} from 'node:timers/promises';

const propagated=new Set(['session.execution.started','session.execution.failed','session.execution.interrupted',
  'session.execution.succeeded','session.step.started','session.step.ended','session.step.failed','session.text.started']);
// The chosen model cannot continue but another one may. Account, policy, request and network failures are not in this list.
const modelFailures=new Set(['provider.rate-limit','provider.free-limit','provider.no-route','provider.internal','provider.timeout','provider.invalid-output']);
const waitAttempts=4,waitMs=20000;

/**
 * followUp runs after a finished turn and returns the next prompt, or null when the result stands.
 * nextModel names another model after a model failure, or null when there is none.
 */
export async function runManagedTask({id,post,events,readCommands,publish,approved,timeoutMs=520000,pause=delay,now=Date.now,
  followUp=async()=>null,nextModel=()=>null,onTool=()=>{}}){
  if(!Number.isSafeInteger(timeoutMs)||timeoutMs<=0||timeoutMs>540000)throw Error('Invalid managed task deadline');
  let terminal,failure,waiting,closed=false,ack=0,ready=false;
  let armed=true; // After a new prompt, an end event counts only once the new execution has started.
  const early=[];
  const loop=createManagedLoop({id,post,approved,publish:e=>{ack=e.ack;publish(e)}});
  const notify=event=>publish({event,ack});
  const receive=async()=>{
    try{
      for await(const e of events){
        if(e?.sessionID!==id)continue;
        if(e.type==='session.tool.success'||e.type==='session.tool.failed'){
          onTool({tool:e.tool,toolStatus:e.type.endsWith('.success')?'completed':'error',...(e.file?{file:e.file}:{})});
          continue;
        }
        if(e.type==='session.retry.scheduled'){
          if(modelFailures.has(e.error)&&(e.attempt>=waitAttempts||e.at-now()>waitMs))waiting=e.error;
          continue;
        }
        if(!propagated.has(e.type))continue;
        if(ready)notify(e.type);else if(early.length<50)early.push(e.type);
        if(e.type==='session.execution.started')armed=true;
        if(!armed)continue;
        if(e.type==='session.execution.succeeded')terminal='succeeded';
        if(e.type==='session.execution.failed'){terminal='model_error';failure=e.error}
      }
    }catch{}
    closed=true;
  };
  void receive();
  async function follow(text){
    armed=false;terminal=undefined;failure=undefined;waiting=undefined;
    await loop.follow(text);
  }
  async function switchModel(type,running){
    const model=modelFailures.has(type)?nextModel(type):null;
    if(!model)return false;
    if(running){
      const stopped=await post('session/'+id+'/interrupt?resume=false',{});
      if(typeof stopped?.interrupted!=='boolean')throw Error('Unverified interrupt response');
    }
    const [providerID,name]=model.split('/');
    await post('session/'+id+'/model',{model:{providerID,id:name}});
    await follow('The previous model stopped at a provider limit. Continue the original task from the current state of the files.\n');
    return true;
  }
  try{
    await loop.begin();ready=true;
    for(const event of early)notify(event);
    let deadline=now()+timeoutMs;
    while(true){
      while(!terminal&&!waiting&&!closed&&loop.active()&&now()<deadline){
        const entries=await readCommands();
        if(terminal)break;
        if(entries)await loop.deliver(entries);
        if(!terminal&&loop.active())await pause(1000);
      }
      if(!loop.active())break;
      if(terminal==='succeeded'){
        const next=await followUp();
        if(!next||closed)break;
        deadline=now()+next.timeoutMs;
        await follow(next.prompt);
      }else if(terminal==='model_error'){
        if(closed||!await switchModel(failure,false))break;
      }else if(waiting){
        // Without another model OpenCode keeps its own backoff.
        const type=waiting;waiting=undefined;
        await switchModel(type,true);
      }else break;
    }
    const outcome=terminal??(loop.phase()==='finished'?'cancelled':closed?'stream_closed':'timeout');
    loop.finish();notify('task.'+outcome);
    return outcome;
  }catch{
    loop.finish();notify('task.held');
    return 'held';
  }
}
