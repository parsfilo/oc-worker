const opsWithMessage=new Set(['queue','steer','resume']);
const publicOnly=/(github_pat_|gh[pousr]_|dp\.[a-z]+\.|bearer\s|sk-|-----BEGIN|password|secret|token\s*[=:]|@|https?:|[\x00-\x1f])/i;

export function managedPrompt(approved,operator){
  return approved+'\nKeep the original task scope and repository. Do not commit, push, or change permissions.\n'+
    (operator?'Operator follow-up (within the original task scope only): '+operator:'');
}

export async function managedCommand(command,{post,id,approved,paused}){
  if(!/^ses_[A-Za-z0-9]+$/.test(id)||typeof approved!=='string'||!approved)throw Error('Invalid managed task scope');
  const op=command?.op,message=command?.message;
  if(typeof message!=='string'||message.length>600||publicOnly.test(message)||
    Boolean(message.trim())!==opsWithMessage.has(op))return 'rejected';
  if(op==='interrupt'){
    const response=await post('session/'+id+'/interrupt?resume=false',{});
    if(typeof response?.interrupted!=='boolean')throw Error('Unverified interrupt response');
    return response.interrupted?'interrupted':'idle';
  }
  if(op==='stop')return 'stop';
  if(!opsWithMessage.has(op)||op!=='queue'&&((op==='resume')!==paused))return 'rejected';
  const start=op!=='queue';
  const reply=await post('session/'+id+'/prompt',{text:managedPrompt(approved,message),delivery:start?'steer':'queue',resume:start});
  if(reply?.data?.sessionID!==id)throw Error('Unverified session acknowledgement');
  return op;
}
