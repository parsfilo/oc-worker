// Bidirectional WSS control plane client with handshake, sequence/ack, deduplication, bounded queues and reconnect/resume.
import {assertSameOriginUrl,parseControlUrl,WorkerError} from './privacy.mjs';

const NON_RETRYABLE_CLOSE=new Set([4401,4403,4404,4409,4410]);
const LOW_PRIORITY_KINDS=new Set(['think','log','tool']);
const SUPPORTED_OPS=new Set(['say','exec','stop','cancel','capability','artifact_attach','ping']);

function addBounded(set,value,limit){
  set.add(value);
  if(set.size>limit){
    const oldest=set.values().next().value;
    set.delete(oldest);
  }
}

function setBounded(map,key,value,limit){
  map.set(key,value);
  if(map.size>limit){
    const oldest=map.keys().next().value;
    map.delete(oldest);
  }
}

export function createControlTransport({
  controlUrl,
  wsUrl,
  sessionId,
  sessionToken,
  launchRef,
  heartbeatMs=15000,
  ackTimeoutMs=15000,
  handshakeTimeoutMs=15000,
  maxFrameBytes=262144,
  maxQueueEvents=1000,
  maxQueueBytes=4*1024*1024,
  maxOutOfOrder=64,
  maxReadyCommands=64,
  reconnectBaseMs=500,
  reconnectMaxMs=15000,
  reconnectMaxWaitMs=120000,
  WebSocketImpl=globalThis.WebSocket,
  allowLocal=false,
  now=Date.now,
  onCommand=async()=>({ok:true}),
  onTerminal, onDesktop, onDisconnect=()=>{},
  onFatal=()=>{}
}){
  const origin=parseControlUrl(controlUrl,{allowLocal});
  const endpoint=assertSameOriginUrl(origin,wsUrl,{protocols:allowLocal?['wss:','ws:']:['wss:'],allowLocal});
  if(typeof WebSocketImpl!=='function')throw new WorkerError('transport_failed','WebSocket unavailable');

  let token=sessionToken;
  let ws=null;
  let ready=false;
  let closed=false;
  let fatalCode=null;
  let phase='starting';
  const startedAt=now();

  // Outbound reliable ordered queue (unacked events kept for replay on reconnect).
  let nextEventSeq=0;
  let ackedEventSeq=0;
  const queue=[]; // { seq, id, bytes, priority, raw, urgent }
  let queueBytes=0;
  let droppedEvents=0;
  const ackWaiters=[]; // { targetSeq, resolve, reject, timer }

  // Inbound ordered command deduplication.
  let lastCommandSeq=0;
  const seenCommandIds=new Set();
  const ackCache=new Map(); // cmdSeq -> ack frame string
  const outOfOrder=new Map(); // seq -> cmd
  let processingCommands=false;
  const readyCommands=[];

  // Timers and reconnect state.
  let heartbeatTimer=null;
  let reconnectTimer=null;
  let handshakeTimer=null;
  let reconnectAttempts=0;
  let disconnectedSince=null;
  let lastServerActivity=now();
  let connectResolve=null;
  let connectReject=null;

  function clearTimers(){
    if(heartbeatTimer){clearInterval(heartbeatTimer);heartbeatTimer=null}
    if(handshakeTimer){clearTimeout(handshakeTimer);handshakeTimer=null}
  }

  function rawSend(objOrText){
    if(!ws||ws.readyState!==1)return false;
    const text=typeof objOrText==='string'?objOrText:JSON.stringify(objOrText);
    if(Buffer.byteLength(text)>maxFrameBytes)return false;
    try{ws.send(text);return true}catch{return false}
  }

  function settleAckWaiters(){
    for(let i=ackWaiters.length-1;i>=0;i--){
      if(ackedEventSeq>=ackWaiters[i].targetSeq){
        const w=ackWaiters.splice(i,1)[0];
        clearTimeout(w.timer);
        w.resolve(true);
      }
    }
  }

  function rejectAllAckWaiters(err){
    while(ackWaiters.length){
      const w=ackWaiters.shift();
      clearTimeout(w.timer);
      w.reject(err);
    }
  }

  function pruneAcked(upToSeq){
    if(!Number.isInteger(upToSeq)||upToSeq<=ackedEventSeq)return;
    ackedEventSeq=upToSeq;
    while(queue.length&&queue[0].seq<=ackedEventSeq){
      const item=queue.shift();
      queueBytes-=item.bytes;
    }
    settleAckWaiters();
  }

  function makeRoom(neededBytes,incomingPriority){
    while(queue.length&&(queue.length>=maxQueueEvents||queueBytes+neededBytes>maxQueueBytes)){
      const lowIdx=queue.findIndex(item=>item.priority==='low');
      if(lowIdx>=0){
        const [removed]=queue.splice(lowIdx,1);
        queueBytes-=removed.bytes;
        droppedEvents++;
        continue;
      }
      if(incomingPriority==='low'){
        droppedEvents++;
        return false;
      }
      // Critical incoming frame and queue is all-critical: drop oldest non-result entry only if strictly needed.
      const evictIdx=queue.findIndex(item=>item.priority!=='result');
      if(evictIdx<0)return false;
      const [removed]=queue.splice(evictIdx,1);
      queueBytes-=removed.bytes;
      droppedEvents++;
    }
    return true;
  }

  function flushQueue(){
    if(!ready||!ws||ws.readyState!==1)return;
    for(const item of queue){
      if(!item.sent){
        if(!rawSend(item.raw))break;
        item.sent=true;
      }
    }
  }

  function replayUnacked(){
    for(const item of queue)item.sent=false;
    flushQueue();
  }

  function enqueueFrame(frame,{priority='critical',urgent=false}={}){
    const raw=JSON.stringify(frame);
    const bytes=Buffer.byteLength(raw);
    if(bytes>maxFrameBytes){
      droppedEvents++;
      return {seq:frame.seq,queued:false};
    }
    if(!makeRoom(bytes,priority))return {seq:frame.seq,queued:false};
    const entry={seq:frame.seq,id:frame.id,bytes,priority,raw,urgent,sent:false};
    queue.push(entry);
    queueBytes+=bytes;
    flushQueue();
    return {seq:frame.seq,queued:true};
  }

  function sendAckFrame(cmdSeq,cmdId,op,ok,extra={}){
    const frame={v:1,type:'ack',sessionId,cmdSeq,cmdId,op,ok:Boolean(ok),at:now(),...extra};
    const raw=JSON.stringify(frame);
    setBounded(ackCache,cmdSeq,raw,256);
    rawSend(raw);
  }

  async function drainCommands(){
    if(processingCommands)return;
    processingCommands=true;
    try{
      while(readyCommands.length&&!closed){
        const cmd=readyCommands.shift();
        let outcome={ok:true};
        const answer=o=>sendAckFrame(cmd.seq,cmd.id,cmd.op,o.ok,o.status?{status:o.status}:{});
        try{
          if(!SUPPORTED_OPS.has(cmd.op)){
            outcome={ok:false,status:'unsupported_op'};
          }else if(cmd.op==='ping'){
            rawSend({v:1,type:'pong',sessionId,nonce:cmd.nonce??null,at:now()});
            outcome={ok:true};
          }else{
            const res=await onCommand(cmd);
            // Held back until it can be applied: nothing is claimed before, and later commands are not held up.
            if(res?.later){void res.later.then(o=>answer({ok:o?.ok!==false,status:o?.status}),()=>answer({ok:false,status:'command_failed'}));continue}
            outcome=res&&typeof res==='object'?{ok:res.ok!==false,...res}:{ok:true};
          }
        }catch{
          outcome={ok:false,status:'command_failed'};
        }
        answer(outcome);
      }
    }finally{
      processingCommands=false;
    }
  }

  function handleCommand(msg){
    const seq=msg.seq;
    const id=typeof msg.id==='string'&&msg.id.length<=128?msg.id:`cmd:${seq}`;
    const op=typeof msg.op==='string'?msg.op:'';
    if(!Number.isInteger(seq)||seq<1)return;
    // Duplicate ID or already-applied sequence -> idempotent re-ack only, never re-execute.
    if(seq<=lastCommandSeq){
      const cached=ackCache.get(seq);
      if(cached)rawSend(cached);
      // A command queued or executing does not have an outcome yet. Never fabricate success.
      return;
    }
    if(seq>lastCommandSeq+1){
      if(outOfOrder.size<maxOutOfOrder&&!outOfOrder.has(seq)){
        outOfOrder.set(seq,{...msg,id,op});
      }
      return;
    }
    // Deliver seq and any contiguous buffered successors.
    let current={...msg,id,op};
    for(;;){
      lastCommandSeq=current.seq;
      if(seenCommandIds.has(current.id)){
        sendAckFrame(current.seq,current.id,current.op,false,{status:'duplicate_id'});
      }else{
        addBounded(seenCommandIds,current.id,2048);
        if(readyCommands.length>=maxReadyCommands){
          failFatal('transport_failed');
          return;
        }
        readyCommands.push(current);
      }
      const next=outOfOrder.get(lastCommandSeq+1);
      if(!next)break;
      outOfOrder.delete(lastCommandSeq+1);
      current=next;
    }
    void drainCommands();
  }

  function handleMessage(rawData){
    lastServerActivity=now();
    const text=typeof rawData==='string'?rawData:Buffer.from(rawData).toString('utf8');
    if(Buffer.byteLength(text)>maxFrameBytes)return;
    let msg;
    try{msg=JSON.parse(text)}catch{return}
    if(!msg||typeof msg!=='object'||msg.v!==1)return;
    if(msg.sessionId&&msg.sessionId!==sessionId)return;

    if(msg.type==='welcome'){
      if(handshakeTimer){clearTimeout(handshakeTimer);handshakeTimer=null}
      ready=true;
      reconnectAttempts=0;
      disconnectedSince=null;
      if(Number.isInteger(msg.ackedEventSeq))pruneAcked(msg.ackedEventSeq);
      replayUnacked();
      // An outcome that was written while the line was down is said again; the platform takes it once.
      for(const raw of ackCache.values())rawSend(raw);
      if(connectResolve){const r=connectResolve;connectResolve=null;connectReject=null;r()}
      return;
    }
    if(msg.type==='ack'){
      if(Number.isInteger(msg.eventSeq))pruneAcked(msg.eventSeq);
      return;
    }
    if(msg.type==='pong'){
      return;
    }
    if(msg.type==='ping'){
      rawSend({v:1,type:'pong',sessionId,nonce:msg.nonce??null,at:now()});
      return;
    }
    if(msg.type==='terminal'&&ready&&onTerminal){onTerminal(msg);return}
    if(msg.type==='desktop'&&ready&&onDesktop){onDesktop(msg);return}
    if(msg.type==='command'){
      handleCommand(msg);
    }
  }

  function failFatal(code){
    if(fatalCode)return;
    fatalCode=code;
    onDisconnect();
    closed=true;
    ready=false;
    clearTimers();
    if(reconnectTimer){clearTimeout(reconnectTimer);reconnectTimer=null}
    const err=new WorkerError(code,'transport fatal');
    if(connectReject){const r=connectReject;connectResolve=null;connectReject=null;r(err)}
    rejectAllAckWaiters(err);
    readyCommands.length=0;
    outOfOrder.clear();
    if(ws){try{ws.close(1000,'closed')}catch{} ws=null;}
    onFatal(err);
  }

  function scheduleReconnect(){
    if(closed||reconnectTimer)return;
    if(disconnectedSince===null)disconnectedSince=now();
    if(now()-disconnectedSince>=reconnectMaxWaitMs){
      failFatal('transport_failed');
      return;
    }
    const base=Math.min(reconnectMaxMs,reconnectBaseMs*(2**Math.min(reconnectAttempts,6)));
    const jitter=Math.floor(Math.random()*Math.max(50,Math.floor(base/3)));
    reconnectAttempts++;
    reconnectTimer=setTimeout(()=>{
      reconnectTimer=null;
      if(!closed)openSocket();
    },base+jitter);
  }

  function startHeartbeat(){
    if(heartbeatTimer)clearInterval(heartbeatTimer);
    heartbeatTimer=setInterval(()=>{
      if(closed)return;
      if(ready&&ws&&ws.readyState===1){
        if(now()-lastServerActivity>heartbeatMs*3){
          // Watchdog detected dead link: force close to trigger reconnect/resume.
          try{ws.close(4000,'heartbeat_timeout')}catch{}
          return;
        }
        rawSend({
          v:1,
          type:'heartbeat',
          sessionId,
          at:now(),
          phase,
          lastEventSeq:nextEventSeq,
          ackedEventSeq,
          lastCommandSeq,
          queueDepth:queue.length,
          droppedEvents,
          uptimeMs:Math.max(0,now()-startedAt)
        });
      }
    },heartbeatMs);
  }

  function openSocket(){
    if(closed)return;
    clearTimers();
    ready=false;
    let socket;
    try{
      socket=new WebSocketImpl(endpoint,{
        headers:{
          authorization:'Bearer '+token,
          'x-oc-session-id':sessionId,
          'x-oc-worker-protocol':'1',
          'user-agent':'oc-worker'
        }
      });
    }catch{
      scheduleReconnect();
      return;
    }
    ws=socket;

    handshakeTimer=setTimeout(()=>{
      if(!ready&&ws===socket){
        try{socket.close(4001,'handshake_timeout')}catch{}
      }
    },handshakeTimeoutMs);

    socket.addEventListener('open',()=>{
      if(ws!==socket||closed)return;
      lastServerActivity=now();
      rawSend({
        v:1,
        type:'hello',
        sessionId,
        launchRef,
        resumeFromEventSeq:ackedEventSeq,
        lastCommandSeq,
        capabilities:[...SUPPORTED_OPS,...(onTerminal?['terminal-v1']:[]),...(onDesktop?['desktop-v1']:[])]
      });
      startHeartbeat();
    });

    socket.addEventListener('message',ev=>{
      if(ws!==socket)return;
      handleMessage(ev.data);
    });

    socket.addEventListener('error',()=>{
      // Close event handles reconnect/fail-closed transition.
    });

    socket.addEventListener('close',ev=>{
      if(ws!==socket)return;
      clearTimers();
      ready=false;
      ws=null;
      onDisconnect();
      const code=Number(ev?.code??1006);
      if(closed)return;
      if(NON_RETRYABLE_CLOSE.has(code)){
        failFatal('transport_rejected');
        return;
      }
      scheduleReconnect();
    });
  }

  function waitForAck(targetSeq,timeoutMs=ackTimeoutMs){
    if(ackedEventSeq>=targetSeq)return Promise.resolve(true);
    if(closed)return Promise.resolve(false);
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{
        const idx=ackWaiters.findIndex(w=>w.timer===timer);
        if(idx>=0)ackWaiters.splice(idx,1);
        resolve(false);
      },timeoutMs);
      ackWaiters.push({targetSeq,resolve,reject,timer});
    });
  }

  return {
    connect(){
      if(closed)return Promise.reject(new WorkerError(fatalCode||'transport_failed','closed'));
      return new Promise((resolve,reject)=>{
        connectResolve=resolve;
        connectReject=reject;
        openSocket();
      });
    },
    updateToken(nextToken){
      if(typeof nextToken==='string'&&nextToken.length>=16&&!/\s/.test(nextToken))token=nextToken;
    },
    setPhase(nextPhase){
      if(typeof nextPhase==='string'&&nextPhase.length<=40)phase=nextPhase;
    },
    sendDesktop(frame){
      if(!ready||!ws||ws.readyState!==1||ws.bufferedAmount>256*1024)return false;
      return rawSend({v:1,type:'desktop',sessionId,...frame});
    },
    // The screen of a desktop goes on a channel of its own, so that it never delays a heartbeat or an event.
    openDesktop(desktopId){
      const url=new URL(String(endpoint));
      url.pathname='/worker/v1/desktop';
      const socket=new WebSocketImpl(url.href,{headers:{authorization:'Bearer '+token,'x-oc-session-id':sessionId,'x-oc-desktop-id':desktopId,'user-agent':'oc-worker'}});
      socket.binaryType='arraybuffer';
      return socket;
    },
    sendTerminal(frame){
      if(!ready||!ws||ws.bufferedAmount>256*1024)return false;
      return rawSend(JSON.stringify({v:1,type:'terminal',sessionId,...frame}));
    },
    sendEvent(kind,data={},urgent=false){
      if(kind==='phase'&&typeof data.phase==='string')phase=data.phase;
      const seq=++nextEventSeq;
      const id=`${sessionId}:e:${seq}`;
      const priority=LOW_PRIORITY_KINDS.has(kind)?'low':'critical';
      return enqueueFrame({v:1,type:'event',sessionId,seq,id,at:now(),kind,data},{priority,urgent});
    },
    async sendResult(result,timeoutMs=ackTimeoutMs){
      const seq=++nextEventSeq;
      const id=`${sessionId}:r:${seq}`;
      const enq=enqueueFrame({v:1,type:'result',sessionId,seq,id,at:now(),result},{priority:'result',urgent:true});
      if(!enq.queued)return {acked:false,seq};
      try{
        const acked=await waitForAck(seq,timeoutMs);
        return {acked,seq};
      }catch{
        return {acked:false,seq};
      }
    },
    flushAck(timeoutMs=ackTimeoutMs){
      return waitForAck(nextEventSeq,timeoutMs);
    },
    stats(){
      return {
        ready,
        closed,
        fatalCode,
        nextEventSeq,
        ackedEventSeq,
        lastCommandSeq,
        queueDepth:queue.length,
        queueBytes,
        droppedEvents,
        reconnectAttempts
      };
    },
    close(){
      if(closed)return;
      onDisconnect();
      closed=true;
      ready=false;
      clearTimers();
      if(reconnectTimer){clearTimeout(reconnectTimer);reconnectTimer=null}
      rejectAllAckWaiters(new WorkerError('cancelled','closed'));
      if(ws){
        try{ws.close(1000,'normal_closure')}catch{}
        ws=null;
      }
    }
  };
}
