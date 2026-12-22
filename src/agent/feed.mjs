// What the agent does, in order, cut to a size a board can show.
const hide=/gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY[\s\S]*?(?:-----END [A-Z ]*-----|$)/g;
export const clean=(v,max,tail=false)=>{
  const s=String(v??'').replace(hide,'[hidden]').replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g,'').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g,'');
  return s.length<=max?s:tail?'…'+s.slice(-max+1):s.slice(0,max-1)+'…';
};
export function createFeed(now=Date.now){
  let seq=0,sent=0,queue=[],urgent=false;
  return {
    add(kind,fields={},soon=false){
      if(seq>=20000)return;
      queue.push({n:++seq,at:now(),k:kind,...fields});
      urgent||=soon;
    },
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
    /** Put a frame back that could not be uploaded. */
    restore(frame){queue=[...frame.events,...queue];sent-=frame.events.length}
  };
}
