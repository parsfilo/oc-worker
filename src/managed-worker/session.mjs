import {createInterface} from 'node:readline';
import {Readable} from 'node:stream';
import {setTimeout as sleep} from 'node:timers/promises';
import {toolFile} from '../tool-file.mjs';

const reason=error=>typeof error?.type==='string'&&/^[a-z.-]{1,60}$/.test(error.type)?error.type:undefined;

export async function openManagedSession({endpoint,headers,request=fetch,attempts=40,pause=sleep,base}){
  const url=new URL(endpoint);
  if(url.protocol!=='http:'||url.hostname!=='127.0.0.1'||!url.port||url.pathname!=='/api/'||
    url.username||url.password||url.search||url.hash)throw Error('Invalid local OpenCode address');
  const lifetime=new AbortController();
  let stream;
  try{
    for(let i=0;i<attempts;i++){
      try{
        stream=await request(new URL('event',url),{headers,redirect:'error',
          signal:AbortSignal.any([lifetime.signal,AbortSignal.timeout(1000000)])});
        if(stream.ok&&stream.body)break;
        await stream.body?.cancel();stream=undefined;
      }catch{}
      if(i+1<attempts)await pause(250);
    }
    if(!stream?.body)throw Error('OpenCode event stream unavailable');
    const post=async(path,body)=>{
      if(path!=='session'&&!/^session\/ses_[a-zA-Z0-9]+\/(prompt|model|interrupt\?resume=false)$/.test(path))
        throw Error('Invalid managed OpenCode route');
      const response=await request(new URL(path,url),{headers,method:'POST',redirect:'error',body:JSON.stringify(body),
        signal:AbortSignal.any([lifetime.signal,AbortSignal.timeout(10000)])});
      if(!response.ok)throw Error('OpenCode did not accept the request');
      return response.status===204?null:response.json();
    };
    const result=await post('session',{title:'OC Platform task'});
    const id=result?.data?.id;
    if(!/^ses_[a-zA-Z0-9]+$/.test(id??''))throw Error('OpenCode session was not verified');
    const feed=Readable.fromWeb(stream.body),lines=createInterface({input:feed});
    let closing=false,streamFailure;
    // A deliberate stop can abort SSE after its iterator has already returned.
    feed.on('error',error=>{if(!closing)streamFailure=error;lines.close()});
    const calls=new Map();
    // Names, files and failure types only. Tool input, output and error text never leave this function.
    function describe(type,data){
      if(type==='session.tool.input.started'){if(calls.size<5000)calls.set(data.id,{tool:data.name});return null}
      if(type==='session.tool.called'){const call=calls.get(data.id);if(call)call.file=toolFile(data.input,base);return null}
      if(type==='session.tool.success'||type==='session.tool.failed'){
        const {tool,file}=calls.get(data.id)??{};calls.delete(data.id);
        return {type,tool:typeof tool==='string'&&/^[a-zA-Z0-9_.-]{1,80}$/.test(tool)?tool:'unknown',...(file?{file}:{})};
      }
      if(type==='session.retry.scheduled')return {type,error:reason(data.error),attempt:data.attempt,at:data.at};
      if(type==='session.execution.failed'&&reason(data.error))return {type,error:reason(data.error)};
      return {type};
    }
    async function* events(){
      for await(const row of lines){
        if(!row.startsWith('data: ')||row.length>262144)continue;
        const event=JSON.parse(row.slice(6));
        const seen=event?.data?.sessionID===id?describe(event.type,event.data):null;
        if(seen)yield {sessionID:id,...seen};
      }
      if(streamFailure)throw streamFailure;
    }
    return {id,post,events:events(),close(){closing=true;lines.close();feed.destroy();lifetime.abort()}};
  }catch(e){lifetime.abort();throw e}
}
