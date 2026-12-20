import {createManagedLoop} from './loop.mjs';
import {setTimeout as delay} from 'node:timers/promises';

const propagated=new Set(['session.execution.started','session.execution.failed','session.execution.interrupted',
  'session.execution.succeeded','session.step.started','session.step.ended','session.step.failed','session.text.started']);

export async function runManagedTask({id,post,events,readCommands,publish,approved,timeoutMs=520000,pause=delay,now=Date.now}){
  if(!Number.isSafeInteger(timeoutMs)||timeoutMs<=0||timeoutMs>540000)throw Error('Invalid managed task deadline');
  let terminal,ack=0,ready=false;
  const early=[];
  const loop=createManagedLoop({id,post,approved,publish:e=>{ack=e.ack;publish(e)}});
  const notify=event=>publish({event,ack});
  const receive=async()=>{
    try{
      for await(const e of events){
        if(e?.sessionID!==id||!propagated.has(e.type))continue;
        if(ready)notify(e.type);else if(early.length<50)early.push(e.type);
        if(e.type==='session.execution.succeeded')terminal='succeeded';
        if(e.type==='session.execution.failed')terminal='model_error';
        if(terminal)break;
      }
      if(!terminal)terminal='stream_closed';
    }catch{terminal??='stream_closed'}
  };
  void receive();
  try{
    await loop.begin();ready=true;
    for(const event of early)notify(event);
    const deadline=now()+timeoutMs;
    while(!terminal&&loop.active()&&now()<deadline){
      const entries=await readCommands();
      if(terminal)break;
      if(entries)await loop.deliver(entries);
      if(!terminal&&loop.active())await pause(1000);
    }
    const outcome=terminal??(loop.phase()==='finished'?'cancelled':'timeout');
    loop.finish();notify('task.'+outcome);
    return outcome;
  }catch{
    loop.finish();notify('task.held');
    return 'held';
  }
}
