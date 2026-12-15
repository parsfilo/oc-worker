import {appendFileSync, mkdirSync} from 'node:fs';
import {spawn} from 'node:child_process';
import {join} from 'node:path';
import {createNoticePublisher} from './live-events.mjs';
const types=new Set(['step_start','step_finish','tool_use','tool_result','tool','text','reasoning','error','session_start','session_end']);
function identifier(value){
  const input=typeof value==='string'?value:'';
  return /^[a-zA-Z0-9_.-]{1,80}$/.test(input)?input:'unknown';
}
export function summarizeOpenCodeEvent(line,at=new Date().toISOString()){
  let data;
  try {data=JSON.parse(line);} catch {return null;}
  if(!data || typeof data!=='object' || !types.has(data.type))return null;
  const part=data.part&&typeof data.part==='object'?data.part:{};
  const state=part.state&&typeof part.state==='object'?part.state:{};
  const event={version:1,at,kind:identifier(data.type)};
  if(data.type==='tool' || data.type==='tool_use' || data.type==='tool_result'){
    event.tool=identifier(part.tool??data.tool);
    event.toolStatus=identifier(state.status??data.status);
  }
  if(data.type==='text'){
    event.characters=typeof part.text==='string'?Math.min(part.text.length,100000):0;
  }
  return event;
}
export function createTelemetrySink(directory,{write=appendFileSync,log=console.log,now=()=>new Date().toISOString()}={}){
  mkdirSync(directory,{recursive:true});
  const filepath=join(directory,'events.jsonl');
  let events=0;
  const publish=process.env.GITHUB_ACTIONS==="true" && process.env.OC_LIVE_NOTICES==="true"?createNoticePublisher({log}):()=>{};
  return {onLine(line){
    const safe=summarizeOpenCodeEvent(line,now());
    if(!safe)return;
    if(events++>=2000)return;
    write(filepath,JSON.stringify(safe)+'\n',{encoding:'utf8',mode:0o600});
    log('[worker:event] '+safe.kind+(safe.tool?' '+safe.tool+' '+safe.toolStatus:'')+' @ '+safe.at);
    publish(safe,events);
  },get count(){return Math.min(events,2000);}};
}
export function streamOpenCode(command,args,options,onLine,{spawnFn=spawn,timeoutMs=240000}={}){
  return new Promise(resolve=>{
    let child;
    try {child=spawnFn(command,args,{cwd:options.cwd,env:options.env,
      stdio:['ignore','pipe','pipe'],windowsHide:true});}
    catch(error){resolve({status:1,stdout:'',stderr:'Spawn failed'});return;}
    let stdout='',stderr='',buffer='',terminated=false;
    const bound=8*1024*1024;
    function over(){terminated=true;child.kill('SIGTERM');}
    child.stdout.on('data',chunk=>{
      const text=String(chunk);
      if(stdout.length+text.length>bound){over();return;}
      stdout+=text;buffer+=text;
      const lines=buffer.split(/\r?\n/);
      buffer=lines.pop()??'';
      for(const line of lines)onLine(line);
    });
    child.stderr.on('data',chunk=>{
      const text=String(chunk);
      if(stderr.length+text.length>bound){over();return;}
      stderr+=text;
    });
    const timer=setTimeout(()=>over(),timeoutMs);
    child.on('error',()=>{});
    child.on('close',status=>{
      clearTimeout(timer);
      if(buffer)onLine(buffer);
      resolve({status:terminated?124:status??1,stdout,stderr});
    });
  });
}
