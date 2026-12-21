import {managedCommand,managedPrompt} from './commands.mjs';

export function createManagedLoop({id,approved,post,publish}){
  if(!/^ses_[A-Za-z0-9]+$/.test(id)||typeof approved!=='string'||!approved||typeof publish!=='function')
    throw Error('Invalid managed task setup');
  let phase='new',paused=false,busy=false;
  const history=[];
  const emit=event=>publish({event,ack:history.length});
  async function begin(){
    if(phase!=='new')throw Error('Managed task already started');
    phase='starting';
    try{
      const reply=await post('session/'+id+'/prompt',{text:managedPrompt(approved,''),delivery:'steer',resume:true});
      if(reply?.data?.sessionID!==id||phase!=='starting')throw Error('Unverified initial task delivery');
      phase='active';emit('ready');
    }catch(e){phase='held';throw e}
  }
  async function deliver(entries){
    if(phase!=='active'||busy)throw Error('Managed task is not active');
    if(!Array.isArray(entries)||entries.length<history.length||entries.length>16||
      entries.some((c,i)=>c?.seq!==i+1||(i<history.length&&JSON.stringify(c)!==history[i])))
      throw Error('Command history changed');
    busy=true;
    try{
      for(const entry of entries.slice(history.length)){
        if(phase!=='active')break;
        let ack;
        try{ack=await managedCommand(entry,{post,id,approved,paused})}
        catch(e){phase='held';emit('command.unknown');throw e}
        if(ack==='interrupted')paused=true;
        if(ack==='steer'||ack==='resume')paused=false;
        history.push(JSON.stringify(entry));emit('ack.'+ack);
        if(ack==='stop')phase='finished';
      }
    }finally{busy=false}
  }
  // The runner's own next turn in the same session. It carries the approved task again and is not an operator command.
  async function follow(text){
    if(phase!=='active'||busy)throw Error('Managed task is not active');
    const reply=await post('session/'+id+'/prompt',{text:managedPrompt(approved,'')+text,delivery:'steer',resume:true});
    if(reply?.data?.sessionID!==id)throw Error('Unverified follow-up delivery');
    paused=false;
  }
  return {begin,deliver,follow,finish(){phase='finished'},active(){return phase==='active'},phase:()=>phase};
}
