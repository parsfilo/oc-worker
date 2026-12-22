// One OpenCode server on this computer, and one session in it.
import {randomBytes,randomInt} from 'node:crypto';
import {spawn} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';

const plain=v=>v&&typeof v==='object'&&!Array.isArray(v);
/** Settings for this run. The job may add agents, commands and rules; it never turns sharing or updates on. */
export function settings(job,skillDirs){
  const extra=job.config;
  return {...extra,update:'disable',share:'disabled',snapshots:false,
    ...(job.models[0]?{model:job.models[0]}:{}),
    permissions:[{action:'*',resource:'*',effect:'allow'},...(Array.isArray(extra.permissions)?extra.permissions:[]),
      // Nobody sits at this computer. A question ends the run through a file instead.
      {action:'question',resource:'*',effect:'deny'}],
    ...(skillDirs.length||extra.skills?{skills:[...(Array.isArray(extra.skills)?extra.skills:[]),...skillDirs]}:{}),
    ...(job.plugins.length?{plugins:job.plugins}:{}),
    ...(Object.keys(job.mcp).length?{mcp:{servers:job.mcp}}:{}),
    ...(plain(extra.agents)?{agents:extra.agents}:{})};
}
export async function startOpenCode(job,{cwd,env,skillDirs,log,command='opencode',spawnServer=spawn}){
  const port=randomInt(26000,44000),password=randomBytes(24).toString('hex');
  const child=spawnServer(command,['serve','--hostname','127.0.0.1','--port',String(port)],
    {cwd,env:{...env,OPENCODE_SERVER_PASSWORD:password,
      // Inline settings outrank whatever the project itself configures.
      OPENCODE_CONFIG_CONTENT:JSON.stringify(settings(job,skillDirs))},stdio:['ignore','pipe','pipe']});
  let dead=false,why='',said='';
  child.on('error',e=>{dead=true;why=e.message});child.on('exit',(code,signal)=>{dead=true;why='exit '+(signal??code)});
  child.stdout?.on('data',()=>{});child.stderr?.on('data',d=>{said=(said+d).slice(-600);log?.(d.toString())});
  const connection=connect('http://127.0.0.1:'+port+'/api/',password,()=>dead);
  await connection.open();
  return {...connection,why:()=>dead?(why+' '+said).trim():'',stop(){connection.close();child.kill('SIGKILL')}};
}
export function connect(base,password,dead=()=>false){
  const headers={'content-type':'application/json',authorization:'Basic '+Buffer.from('opencode:'+password).toString('base64')};
  const life=new AbortController();
  let stream;
  async function call(method,path,body){
    const r=await fetch(base+path,{method,headers,redirect:'error',...(body===undefined?{}:{body:JSON.stringify(body)}),
      signal:AbortSignal.any([life.signal,AbortSignal.timeout(20000)])});
    if(!r.ok)throw new Error('OpenCode refused '+path.split('/')[0]+' ('+r.status+')');
    return r.status===204?null:r.json();
  }
  async function open(){
    for(let i=0;i<160&&!dead();i++){
      try{
        const r=await fetch(base+'event',{headers,signal:life.signal});
        // Read from here on: a body nobody reads is cancelled when its response is cleaned from memory.
        if(r.ok&&r.body){stream=r.body.values();return}
        await r.body?.cancel();
      }catch{}
      await delay(250);
    }
    throw new Error('OpenCode did not start');
  }
  async function* events(){
    const decoder=new TextDecoder();let buffer='';
    for await(const chunk of stream){
      buffer+=decoder.decode(chunk,{stream:true});
      let at;
      while((at=buffer.indexOf('\n'))>=0){
        const line=buffer.slice(0,at);buffer=buffer.slice(at+1);
        if(!line.startsWith('data: '))continue;
        try{yield JSON.parse(line.slice(6))}catch{}
      }
      if(buffer.length>20_000_000)buffer='';
    }
  }
  const ref=(model,effort)=>({providerID:'opencode',id:model.slice(9),...(effort?{variant:effort}:{})});
  return {open,events,close:()=>life.abort(),
    /** The effort level only where the model offers it. The list fills a moment after the start. */
    async effort(model,wanted){
      if(!wanted)return undefined;
      for(let i=0;i<20;i++){
        const found=(await call('GET','model')).data?.find(m=>m.providerID==='opencode'&&m.id===model.slice(9));
        if(found)return found.variants?.some(v=>v.id===wanted)?wanted:undefined;
        await delay(500);
      }
      return undefined;
    },
    create:async(model,effort)=>(await call('POST','session',{title:'Work',model:ref(model,effort)})).data.id,
    use:(id,model,effort)=>call('POST','session/'+id+'/model',{model:ref(model,effort)}),
    say:(id,text)=>call('POST','session/'+id+'/prompt',{text,delivery:'steer',resume:true}),
    interrupt:id=>call('POST','session/'+id+'/interrupt?resume=false',{}),
    allow:(id,request)=>call('POST','session/'+id+'/permission/'+request+'/reply',{decision:'once'}),
    mcp:async()=>(await call('GET','mcp')).data};
}
