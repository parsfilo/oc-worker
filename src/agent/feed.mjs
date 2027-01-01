// Bounded, secret-scrubbed event feed that can buffer locally or stream directly to the WSS control transport.
import {scrubSecrets} from './privacy.mjs';

export const clean=(v,max,tail=false)=>{
  const s=scrubSecrets(v??'').replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g,'').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g,'');
  return s.length<=max?s:tail?'…'+s.slice(-max+1):s.slice(0,max-1)+'…';
};

export function createFeed(now=Date.now,sink=null){
  let seq=0,sent=0,queue=[],urgent=false;
  return {
    add(kind,fields={},soon=false){
      if(seq>=20000)return;
      const entry={n:++seq,at:now(),k:kind,...fields};
      if(sink){
        sink(kind,fields,soon);
        return;
      }
      queue.push(entry);
      urgent||=soon;
    },
    get count(){return seq},
    get pending(){return queue.length},
    get urgent(){return urgent},
    /** The next frame, at most `max` characters of events. */
    take(max=180000){
      const events=[];let size=0;
      while(queue.length){
        const length=JSON.stringify(queue[0]).length;
        if(events.length&&size+length>max)break;
        size+=length;events.push(queue.shift());
      }
      urgent=queue.length>0;
      const frame={from:sent+1,events};
      sent+=events.length;
      return frame;
    },
    /** Put a frame back that could not be delivered. */
    restore(frame){queue=[...frame.events,...queue];sent-=frame.events.length}
  };
}
