import {createInterface} from 'node:readline';
import {Readable} from 'node:stream';
import {setTimeout as sleep} from 'node:timers/promises';

export async function openManagedSession({endpoint,headers,request=fetch,attempts=40,pause=sleep}){
  const url=new URL(endpoint);
  if(url.protocol!=='http:'||url.hostname!=='127.0.0.1'||!url.port||url.pathname!=='/api/'||
    url.username||url.password||url.search||url.hash)throw Error('Invalid local OpenCode address');
  const lifetime=new AbortController();
  let stream;
  try{
    for(let i=0;i<attempts;i++){
      try{
        stream=await request(new URL('event',url),{headers,redirect:'error',
          signal:AbortSignal.any([lifetime.signal,AbortSignal.timeout(550000)])});
        if(stream.ok&&stream.body)break;
        await stream.body?.cancel();stream=undefined;
      }catch{}
      if(i+1<attempts)await pause(250);
    }
    if(!stream?.body)throw Error('OpenCode event stream unavailable');
    const post=async(path,body)=>{
      if(path!=='session'&&!/^session\/ses_[a-zA-Z0-9]+\/(prompt|interrupt\?resume=false)$/.test(path))
        throw Error('Invalid managed OpenCode route');
      const response=await request(new URL(path,url),{headers,method:'POST',redirect:'error',body:JSON.stringify(body),
        signal:AbortSignal.any([lifetime.signal,AbortSignal.timeout(10000)])});
      if(!response.ok)throw Error('OpenCode did not accept the request');
      return response.json();
    };
    const result=await post('session',{title:'OC Platform task'});
    const id=result?.data?.id;
    if(!/^ses_[a-zA-Z0-9]+$/.test(id??''))throw Error('OpenCode session was not verified');
    const feed=Readable.fromWeb(stream.body),lines=createInterface({input:feed});
    let closing=false,streamFailure;
    // A deliberate stop can abort SSE after its iterator has already returned.
    feed.on('error',error=>{if(!closing)streamFailure=error;lines.close()});
    async function* events(){
      for await(const row of lines){
        if(!row.startsWith('data: ')||row.length>262144)continue;
        const event=JSON.parse(row.slice(6));
        if(event?.data?.sessionID===id)yield {sessionID:id,type:event.type};
      }
      if(streamFailure)throw streamFailure;
    }
    return {id,post,events:events(),close(){closing=true;lines.close();feed.destroy();lifetime.abort()}};
  }catch(e){lifetime.abort();throw e}
}
