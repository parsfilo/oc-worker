import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {execFileSync} from 'node:child_process';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createFileClient} from '../src/agent/files.mjs';
import {bootstrapSession,refreshSession,requestOidcToken} from '../src/agent/oidc.mjs';
import {createControlTransport} from '../src/agent/transport.mjs';
import {executeWorkerRun} from '../src/agent/worker-runtime.mjs';
import {measureInputs} from '../src/agent/workspace.mjs';

// Minimal RFC 6455 WebSocket server frame encoder/decoder for zero-dependency local tests.
function encodeWsFrame(opcode,payloadBuf){
  const len=payloadBuf.length;
  let header;
  if(len<126){
    header=Buffer.from([0x80|opcode,len]);
  }else if(len<65536){
    header=Buffer.alloc(4);header[0]=0x80|opcode;header[1]=126;header.writeUInt16BE(len,2);
  }else{
    header=Buffer.alloc(10);header[0]=0x80|opcode;header[1]=127;header.writeBigUInt64BE(BigInt(len),2);
  }
  return Buffer.concat([header,payloadBuf]);
}
function sendWsJson(socket,obj){
  if(!socket.destroyed)socket.write(encodeWsFrame(0x1,Buffer.from(JSON.stringify(obj),'utf8')));
}
function closeWs(socket,code=1000,reason=''){
  if(socket.destroyed)return;
  const r=Buffer.from(reason,'utf8');
  const buf=Buffer.alloc(2+r.length);
  buf.writeUInt16BE(code,0);r.copy(buf,2);
  socket.write(encodeWsFrame(0x8,buf));
  socket.end();
}
function attachWsReader(socket,onJson,onClose){
  let buf=Buffer.alloc(0);
  socket.on('data',chunk=>{
    buf=Buffer.concat([buf,chunk]);
    while(buf.length>=2&&!socket.destroyed){
      const opcode=buf[0]&0x0f;
      const masked=(buf[1]&0x80)!==0;
      let len=buf[1]&0x7f,off=2;
      if(len===126){if(buf.length<4)return;len=buf.readUInt16BE(2);off=4}
      else if(len===127){if(buf.length<10)return;len=Number(buf.readBigUInt64BE(2));off=10}
      const need=off+(masked?4:0)+len;
      if(buf.length<need)return;
      let payload=buf.subarray(off+(masked?4:0),need);
      if(masked){
        const mask=buf.subarray(off,off+4);
        payload=Buffer.from(payload);
        for(let i=0;i<payload.length;i++)payload[i]^=mask[i%4];
      }
      buf=buf.subarray(need);
      if(opcode===0x8){onClose?.();socket.end();return}
      if(opcode===0x9){socket.write(encodeWsFrame(0xA,payload));continue}
      if(opcode===0x1){
        try{onJson(JSON.parse(payload.toString('utf8')))}catch{}
      }
    }
  });
  socket.on('close',()=>onClose?.());
}

/** Local mock OIDC + control-plane HTTPS/WSS server. */
async function startMockPlatform({
  bootstrapHandler,
  diagnosticBundle=false,
  wsHandler,
  autoAck=true,
  onUpload,
  refuse,
  files=new Map(),
  expectedToken='ses_tok_0123456789abcdef',
  expectedOidc=['eyJhbGciOiJSUzI1NiJ9','eyJzdWIiOiJyZXBvOm1lL29jLXdvcmtlciJ9','c2lnbmF0dXJlMTIzNA'].join('.')
}={}){
  const uploaded=new Map();
  const receivedEvents=[];
  const receivedAcks=[];
  const fallbackResults=[];
  const wsSockets=new Set();
  let highestSeq=0;
  let resultReceived=null;

  const server=createServer(async(req,res)=>{
    const url=new URL(req.url,'http://127.0.0.1');
    const chunks=[];
    for await(const c of req)chunks.push(c);
    const bodyBuf=Buffer.concat(chunks);

    if(url.pathname==='/oidc'){
      if(req.headers.authorization!=='Bearer oidc-req-secret'){res.writeHead(401);res.end();return}
      res.writeHead(200,{'content-type':'application/json'});
      res.end(JSON.stringify({value:expectedOidc}));
      return;
    }

    if(url.pathname==='/worker/v1/bootstrap'&&req.method==='POST'){
      if(bootstrapHandler){
        await bootstrapHandler(req,res,JSON.parse(bodyBuf.toString('utf8')),origin);
        return;
      }
      if(req.headers.authorization!=='Bearer '+expectedOidc){
        res.writeHead(401,{'content-type':'application/json'});
        res.end(JSON.stringify({error:'invalid_oidc'}));
        return;
      }
      const reqJson=JSON.parse(bodyBuf.toString('utf8'));
      res.writeHead(200,{'content-type':'application/json'});
      res.end(JSON.stringify({
        v:1,
        sessionId:'ses_test_0001',
        sessionToken:expectedToken,
        expiresAt:Date.now()+600_000,
        wsUrl:`ws://127.0.0.1:${port}/worker/v1/ws`,
        filesUrl:`http://127.0.0.1:${port}/worker/v1/files`,
        runtimeClass:reqJson.runtimeClass,
        heartbeatMs:200,
        ackTimeoutMs:2000,
        job:{v:2,dataClass:'public',workspace:{mode:'none'},prompt:'Run task',models:['opencode/free-1'],outputs:['report.md'],minutes:1,...(diagnosticBundle?{diagnosticBundle:true}:{})}
      }));
      return;
    }

    if(url.pathname==='/worker/v1/session/refresh'&&req.method==='POST'){
      if(req.headers.authorization!=='Bearer '+expectedToken){res.writeHead(401);res.end();return}
      expectedToken='ses_tok_refreshed_999999';
      res.writeHead(200,{'content-type':'application/json'});
      res.end(JSON.stringify({sessionToken:expectedToken,expiresAt:Date.now()+600_000}));
      return;
    }

    if(url.pathname==='/worker/v1/files'&&req.method==='POST'){
      if(req.headers.authorization!=='Bearer '+expectedToken){res.writeHead(401);res.end();return}
      const name=req.headers['x-oc-file-name'];
      const kind=req.headers['x-oc-file-kind'];
      const sha=createHash('sha256').update(bodyBuf).digest('hex');
      if(req.headers['x-oc-sha256']!==sha){res.writeHead(400);res.end();return}
      const refusal=refuse?.(name);
      if(refusal){res.writeHead(refusal.status,{'content-type':'application/json'});res.end(JSON.stringify({error:refusal.error}));return}
      const artifactId='art_'+sha.slice(0,12);
      const record={artifactId,name,kind,sha256:sha,bytes:bodyBuf.length,data:bodyBuf};
      uploaded.set(name,record);
      onUpload?.(record);
      res.writeHead(201,{'content-type':'application/json'});
      res.end(JSON.stringify({v:1,artifactId,sha256:sha,bytes:bodyBuf.length}));
      return;
    }

    if(url.pathname.startsWith('/worker/v1/files/')&&req.method==='GET'){
      if(req.headers.authorization!=='Bearer '+expectedToken){res.writeHead(401);res.end();return}
      const id=decodeURIComponent(url.pathname.slice('/worker/v1/files/'.length));
      if(!files.has(id)){res.writeHead(404);res.end();return}
      const data=files.get(id);
      res.writeHead(200,{'content-type':'application/octet-stream','content-length':String(data.length)});
      res.end(data);
      return;
    }

    if(url.pathname==='/worker/v1/result'&&req.method==='POST'){
      if(req.headers.authorization!=='Bearer '+expectedToken){res.writeHead(401);res.end();return}
      const parsed=JSON.parse(bodyBuf.toString('utf8'));
      fallbackResults.push(parsed);
      res.writeHead(200,{'content-type':'application/json'});
      res.end(JSON.stringify({ok:true}));
      return;
    }

    res.writeHead(404);res.end();
  });

  server.on('upgrade',(req,socket)=>{
    const key=req.headers['sec-websocket-key'];
    if(!key||req.headers.authorization!=='Bearer '+expectedToken){
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    const accept=createHash('sha1').update(key+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: '+accept+'\r\n\r\n');
    wsSockets.add(socket);

    attachWsReader(socket,msg=>{
      if(wsHandler){
        const handled=wsHandler(msg,socket,{send:o=>sendWsJson(socket,o),close:(c,r)=>closeWs(socket,c,r),highestSeq});
        if(handled===true)return;
      }
      if(msg.type==='hello'){
        sendWsJson(socket,{v:1,type:'welcome',sessionId:msg.sessionId,ackedEventSeq:highestSeq,nextCommandSeq:1,heartbeatMs:200,serverTime:Date.now()});
        return;
      }
      if(msg.type==='event'){
        receivedEvents.push(msg);
        if(msg.seq>highestSeq)highestSeq=msg.seq;
        if(autoAck)sendWsJson(socket,{v:1,type:'ack',sessionId:msg.sessionId,eventSeq:highestSeq});
        return;
      }
      if(msg.type==='result'){
        resultReceived=msg.result;
        if(msg.seq>highestSeq)highestSeq=msg.seq;
        if(autoAck)sendWsJson(socket,{v:1,type:'ack',sessionId:msg.sessionId,eventSeq:highestSeq});
        return;
      }
      if(msg.type==='ack'){
        receivedAcks.push(msg);
        return;
      }
      if(msg.type==='heartbeat'){
        sendWsJson(socket,{v:1,type:'pong',sessionId:msg.sessionId});
      }
    },()=>wsSockets.delete(socket));
  });

  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const port=server.address().port;
  const origin=`http://127.0.0.1:${port}`;

  return {
    origin,
    wsUrl:`ws://127.0.0.1:${port}/worker/v1/ws`,
    filesUrl:`http://127.0.0.1:${port}/worker/v1/files`,
    oidcUrl:`http://127.0.0.1:${port}/oidc`,
    uploaded,
    receivedEvents,
    receivedAcks,
    fallbackResults,
    wsSockets,
    getResult:()=>resultReceived,
    sendCommand:(cmd)=>{for(const s of wsSockets)sendWsJson(s,cmd)},
    dropAllSockets:()=>{for(const s of wsSockets)s.destroy()},
    async close(){
      for(const s of wsSockets)s.destroy();
      server.closeAllConnections();
      server.close();
    }
  };
}

function fakeAgent(script){
  const queue=[];let wake=()=>{},n=0;
  const emit=(type,data={})=>{queue.push({type,data:{sessionID:'s1',...data}});wake()};
  return {
    async *events(){for(;;){while(queue.length)yield queue.shift();await new Promise(r=>{wake=r})}},
    effort:async()=>undefined,
    mcp:async()=>({desktop:{status:'connected'}}),
    create:async()=>'s1',
    use:async()=>{},
    interrupt:async()=>{emit('session.execution.interrupted')},
    allow:async()=>{},
    say:async(id,text)=>{emit('session.execution.started');await script({text,n:n++,emit})},
    stop(){}
  };
}

function baseRunnerEnv(mock,rootDir){
  return {
    PATH:process.env.PATH,
    HOME:process.env.HOME||process.env.USERPROFILE||tmpdir(),
    GITHUB_ACTIONS:'true',
    GITHUB_EVENT_NAME:'workflow_dispatch',
    GITHUB_REF:'refs/heads/main',
    GITHUB_RUN_ATTEMPT:'1',
    GITHUB_RUN_ID:'987654',
    GITHUB_REPOSITORY:'example/oc-worker',
    GITHUB_WORKFLOW_REF:'example/oc-worker/.github/workflows/agent.yml@refs/heads/main',
    GITHUB_SHA:'a'.repeat(40),
    GITHUB_ACTOR:'example',
    GITHUB_TRIGGERING_ACTOR:'example',
    OC_LAUNCH_REF:'lch_0123456789abcdef0123456789abcdef',
    OC_CONTROL_URL:mock.origin,
    OC_ROOT:rootDir,
    ACTIONS_ID_TOKEN_REQUEST_URL:mock.oidcUrl,
    ACTIONS_ID_TOKEN_REQUEST_TOKEN:'oidc-req-secret'
  };
}

test('full direct worker lifecycle: OIDC -> bootstrap -> WSS -> HTTPS input/output files -> cleanup',async()=>{
  const inputPayload=Buffer.from('{"dataset":[1,2,3]}','utf8');
  const inputSha=createHash('sha256').update(inputPayload).digest('hex');
  const kitSrc=mkdtempSync(join(tmpdir(),'oc-kit-src-'));
  mkdirSync(join(kitSrc,'audit'));
  writeFileSync(join(kitSrc,'audit','SKILL.md'),'---\nname: audit\n---\nCheck everything.');
  const kitTar=execFileSync('tar',['-czf','-','audit'],{cwd:kitSrc});
  const kitSha=createHash('sha256').update(kitTar).digest('hex');

  const files=new Map([['art_input_1',inputPayload],['art_kit_1',kitTar]]);
  let sentMidCommand=false,askedEarly=false;
  const heard=[];

  const mock=await startMockPlatform({
    files,
    bootstrapHandler(req,res,body,origin){
      assert.equal(body.launchRef,'lch_0123456789abcdef0123456789abcdef');
      assert.equal(body.runId,'987654');
      res.writeHead(200,{'content-type':'application/json'});
      res.end(JSON.stringify({
        v:1,
        sessionId:'ses_e2e_0001',
        sessionToken:'ses_tok_0123456789abcdef',
        expiresAt:Date.now()+600_000,
        wsUrl:origin.replace('http:','ws:')+'/worker/v1/ws',
        filesUrl:origin+'/worker/v1/files',
        runtimeClass:'public',
        heartbeatMs:200,
        ackTimeoutMs:2000,
        job:{
          v:2,
          dataClass:'synthetic',
          workspace:{mode:'none'},
          workspaceKey:'0123456789abcdef',
          prompt:'Analyze attached data',
          models:['opencode/free-1'],
          kit:{name:'audit',artifactId:'art_kit_1',sha256:kitSha},
          inputFiles:[{id:'art_input_1',path:'evidence/input.json',sha256:inputSha,bytes:inputPayload.length,dataClass:'synthetic'}],
          outputs:['report.md','preview.png'],
          minutes:2
        }
      }));
    }
  });

  const runRoot=join(mkdtempSync(join(tmpdir(),'oc-e2e-')),'run');
  const publicLogs=[];
  try{
    const out=await executeWorkerRun({
      env:baseRunnerEnv(mock,runRoot),
      allowLocal:true,
      tick:20,
      log:(state,fields)=>publicLogs.push({state,fields}),
      probeAgent:async()=>({model:'opencode/free-1',refused:[]}),
      // A message that arrives while the computer is still being prepared.
      fetchImpl:async(url,options)=>{
        if(!askedEarly&&String(url).endsWith('/worker/v1/files/art_input_1')){
          askedEarly=true;
          mock.sendCommand({v:1,type:'command',sessionId:'ses_e2e_0001',seq:1,id:'cmd-early',op:'say',text:'Said during preparation'});
          await delay(100);
          assert.equal(mock.receivedAcks.length,0);
        }
        return fetch(url,options);
      },
      startAgent:async({env})=>{
        // Verify input file was downloaded and OIDC/control env vars were stripped!
        assert.equal(env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,undefined);
        assert.equal(env.OC_CONTROL_URL,undefined);
        // A card's own folder, so tasks are not one project to the model provider.
        assert.equal(env.OC_PROJECT,join(env.OC_STATE,'..','project-0123456789abcdef'));
        assert.equal(existsSync(env.OC_PROJECT),true);
        assert.equal(readFileSync(join(env.OC_INPUTS,'evidence/input.json'),'utf8'),'{"dataset":[1,2,3]}');
        return fakeAgent(async({text,n,emit})=>{
          heard.push(text);
          if(n===0&&!sentMidCommand){
            sentMidCommand=true;
            mock.sendCommand({v:1,type:'command',sessionId:'ses_e2e_0001',seq:2,id:'cmd-1',op:'say',text:'Include summary'});
            return;
          }
          writeFileSync(join(env.OC_OUT,'report.md'),'# Final Report\nVerified.\n');
          writeFileSync(join(env.OC_OUT,'preview.png'),Buffer.from([0x89,0x50,0x4e,0x47]));
          emit('session.text.ended',{text:'Report written.'});
          emit('session.execution.succeeded');
        });
      }
    });

    assert.equal(out.ok,true);
    assert.equal(out.status,'done');
    assert.ok(mock.uploaded.has('report.md'));
    assert.ok(mock.uploaded.has('preview.png'));
    assert.ok(mock.uploaded.has('result.json'));
    assert.equal(mock.getResult().status,'done');
    // What the computer itself found under inputs/ after the agent finished.
    assert.deepEqual(mock.getResult().inputs,[{path:'evidence/input.json',sha256:inputSha}]);
    assert.ok(mock.receivedAcks.some(a=>a.cmdSeq===1&&a.ok===true));
    assert.ok(mock.receivedAcks.some(a=>a.cmdSeq===2&&a.ok===true));
    assert.match(heard[0],/Said during preparation/);
    // Workspace must be cleaned up unconditionally.
    assert.equal(existsSync(runRoot),false);
    assert.ok(publicLogs.some(l=>l.state==='finished'&&l.fields.status==='done'));
    assert.ok(publicLogs.some(l=>l.state==='cleaned'));
  }finally{
    await mock.close();
  }
});

test('input files are measured as they are at the end: changed, removed and replaced ones show',()=>{
  const dir=mkdtempSync(join(tmpdir(),'oc-measure-')),sha=data=>createHash('sha256').update(data).digest('hex');
  mkdirSync(join(dir,'card-1'));
  writeFileSync(join(dir,'card-1','kept.txt'),'kept');writeFileSync(join(dir,'card-1','changed.txt'),'new text');
  mkdirSync(join(dir,'card-1','folder.txt'));
  const placed=['kept.txt','changed.txt','gone.txt','folder.txt'].map(name=>({path:'card-1/'+name,sha256:sha(name==='kept.txt'?'kept':'old text')}));
  assert.deepEqual(measureInputs(placed,dir),[
    {path:'card-1/kept.txt',sha256:sha('kept')},{path:'card-1/changed.txt',sha256:sha('new text')},
    {path:'card-1/gone.txt',sha256:null},{path:'card-1/folder.txt',sha256:null}]);
});

test('WSS reconnect/resume replays unacked events with identical seq/id and deduplicates commands',async()=>{
  let serverAckedSeq=0;
  let dropOnce=true;
  const seenEventSeqs=[];
  const seenEventIds=[];

  const mock=await startMockPlatform({
    wsHandler(msg,socket,{send}){
      if(msg.type==='hello'){
        send({v:1,type:'welcome',sessionId:msg.sessionId,ackedEventSeq:serverAckedSeq,nextCommandSeq:1,heartbeatMs:500});
        return true;
      }
      if(msg.type==='event'){
        seenEventSeqs.push(msg.seq);
        seenEventIds.push(msg.id);
        if(msg.seq===1){
          serverAckedSeq=1;
          send({v:1,type:'ack',sessionId:msg.sessionId,eventSeq:1});
        }else if(msg.seq===2&&dropOnce){
          // Simulate sudden server restart BEFORE acking seq 2!
          dropOnce=false;
          socket.destroy();
        }else{
          serverAckedSeq=Math.max(serverAckedSeq,msg.seq);
          send({v:1,type:'ack',sessionId:msg.sessionId,eventSeq:serverAckedSeq});
        }
        return true;
      }
      return false;
    }
  });

  const executed=[];
  const transport=createControlTransport({
    controlUrl:mock.origin,
    wsUrl:mock.wsUrl,
    sessionId:'ses_rec_01',
    sessionToken:'ses_tok_0123456789abcdef',
    launchRef:'lch_0123456789abcdef0123456789abcdef',
    heartbeatMs:500,
    ackTimeoutMs:3000,
    reconnectBaseMs:40,
    reconnectMaxMs:80,
    allowLocal:true,
    onCommand:async cmd=>{executed.push([cmd.seq,cmd.id,cmd.op]);return {ok:true}}
  });

  try{
    await transport.connect();
    transport.sendEvent('phase',{phase:'one'},true);
    transport.sendEvent('phase',{phase:'two'},true);
    transport.sendEvent('phase',{phase:'three'},true);

    const flushed=await transport.flushAck(4000);
    assert.equal(flushed,true);
    // Seq 2 must have been replayed after reconnect with the EXACT same id!
    const seq2Indices=seenEventSeqs.map((s,i)=>s===2?i:-1).filter(i=>i>=0);
    assert.ok(seq2Indices.length>=2,'seq 2 should be replayed on reconnect');
    assert.equal(seenEventIds[seq2Indices[0]],seenEventIds[seq2Indices[1]]);
    assert.equal(transport.stats().ackedEventSeq,3);

    // Send commands out-of-order (seq 2 before seq 1) + duplicate seq 1 & duplicate id.
    mock.sendCommand({v:1,type:'command',sessionId:'ses_rec_01',seq:2,id:'c2',op:'say',text:'second'});
    mock.sendCommand({v:1,type:'command',sessionId:'ses_rec_01',seq:1,id:'c1',op:'say',text:'first'});
    mock.sendCommand({v:1,type:'command',sessionId:'ses_rec_01',seq:1,id:'c1',op:'say',text:'first-dup'});
    mock.sendCommand({v:1,type:'command',sessionId:'ses_rec_01',seq:3,id:'c2',op:'say',text:'id-dup'});
    mock.sendCommand({v:1,type:'command',sessionId:'ses_rec_01',seq:4,id:'c4',op:'say',text:'after duplicate'});
    await delay(150);

    assert.deepEqual(executed,[[1,'c1','say'],[2,'c2','say'],[4,'c4','say']]);
    assert.ok(mock.receivedAcks.some(a=>a.cmdSeq===3&&a.ok===false&&a.status==='duplicate_id'));
    assert.ok(mock.receivedAcks.length>=3);
  }finally{
    transport.close();
    await mock.close();
  }
});

test('bounded queue sheds low-priority verbose events first and preserves critical events',async()=>{
  const mock=await startMockPlatform({autoAck:false});
  const transport=createControlTransport({
    controlUrl:mock.origin,
    wsUrl:mock.wsUrl,
    sessionId:'ses_q_01',
    sessionToken:'ses_tok_0123456789abcdef',
    launchRef:'lch_0123456789abcdef0123456789abcdef',
    maxQueueEvents:5,
    maxQueueBytes:100000,
    allowLocal:true
  });
  try{
    // Queue while not connected yet.
    transport.sendEvent('phase',{phase:'start'},true);
    for(let i=0;i<10;i++)transport.sendEvent('think',{text:'verbose '+i});
    transport.sendEvent('setup',{name:'env',code:0},true);

    const st=transport.stats();
    assert.ok(st.queueDepth<=5);
    assert.ok(st.droppedEvents>=7);
    await transport.connect();
    await delay(100);
    const kinds=mock.receivedEvents.map(e=>e.kind);
    assert.ok(kinds.includes('phase'));
    assert.ok(kinds.includes('setup'));
  }finally{
    transport.close();
    await mock.close();
  }
});

test('bootstrap offers the fixed native repack and diagnostic only on Linux, keeping other capabilities unchanged',async()=>{
  const desc=Object.getOwnPropertyDescriptor(process,'platform');
  const expected=['wss','https-files','repo-free','dynamic-tools','desktop','browser','mcp','artifacts','joint-evidence-v1','joint-proof-v1','declared-diagnostic-v1','inputs-100-v1'];
  for(const platform of ['linux','win32','darwin'])for(const override of [false,true]){
    let advertised,promise;
    Object.defineProperty(process,'platform',{...desc,value:platform});
    try{
      promise=bootstrapSession({controlUrl:'http://127.0.0.1',oidcToken:'header12345.payload12345.signature12345',
        identity:{launchRef:'lch_0123456789abcdef0123456789abcdef',run:'1',repo:'a/b',sha:'a'.repeat(40),actor:'a'},allowLocal:true,maxAttempts:1,
        ...(override?{capabilities:{features:[...expected,'raw-xz-repack-v1','native-model-diagnostic-v1']}}:{}),
        fetchImpl:async(_url,options)=>{advertised=JSON.parse(options.body).capabilities;return new Response('{}',{status:403})}});
    }finally{Object.defineProperty(process,'platform',desc)}
    await assert.rejects(promise,err=>err.code==='bootstrap_rejected');
    assert.equal(advertised.platform,platform);
    assert.deepEqual(advertised.features,[...expected,...(platform==='linux'?['raw-xz-repack-v1','native-model-diagnostic-v1']:[])]);
  }
});

test('fail-closed on 401/403 bootstrap rejection, 4401 WS auth close, HTTPS fallback, and file integrity errors',async()=>{
  let bootstrapCalls=0;
  const mock=await startMockPlatform({
    bootstrapHandler(req,res){
      bootstrapCalls++;
      res.writeHead(403,{'content-type':'application/json'});
      res.end(JSON.stringify({error:'replay_detected'}));
    },
    wsHandler(msg,socket,{close}){
      if(msg.type==='hello'){close(4401,'unauthorized');return true}
      return false;
    }
  });

  try{
    // 1. OIDC missing fails closed.
    await assert.rejects(()=>requestOidcToken({env:{},allowLocal:true}),err=>err.code==='oidc_failed');

    // 2. Bootstrap 403 fails closed immediately without retry.
    const oidc=await requestOidcToken({env:{ACTIONS_ID_TOKEN_REQUEST_URL:mock.oidcUrl,ACTIONS_ID_TOKEN_REQUEST_TOKEN:'oidc-req-secret'},allowLocal:true});
    await assert.rejects(()=>bootstrapSession({
      controlUrl:mock.origin,
      oidcToken:oidc,
      identity:{launchRef:'lch_0123456789abcdef0123456789abcdef',run:'1',repo:'a/b',sha:'a'.repeat(40),actor:'a',runtimeClass:'public'},
      maxAttempts:3,
      baseBackoffMs:10,
      allowLocal:true
    }),err=>err.code==='bootstrap_rejected');
    assert.equal(bootstrapCalls,1);

    // 3. WSS close code 4401 fails closed immediately.
    const transport=createControlTransport({
      controlUrl:mock.origin,
      wsUrl:mock.wsUrl,
      sessionId:'ses_rej_01',
      sessionToken:'ses_tok_0123456789abcdef',
      launchRef:'lch_0123456789abcdef0123456789abcdef',
      allowLocal:true
    });
    await assert.rejects(()=>transport.connect(),err=>err.code==='transport_rejected');
    assert.equal(transport.stats().closed,true);

    // 4. Session refresh works over authenticated HTTPS.
    const refreshed=await refreshSession({
      controlUrl:mock.origin,
      sessionId:'ses_ref_01',
      sessionToken:'ses_tok_0123456789abcdef',
      allowLocal:true
    });
    assert.equal(refreshed.sessionToken,'ses_tok_refreshed_999999');

    // 5. File client rejects SHA-256 mismatch, unsafe paths, and oversized downloads; HTTPS result fallback works.
    const badFile=Buffer.from('tampered bytes');
    const fc=createFileClient({
      controlUrl:mock.origin,
      filesUrl:mock.filesUrl,
      sessionId:'ses_ref_01',
      sessionToken:refreshed.sessionToken,
      maxFileBytes:100,
      allowLocal:true
    });
    await assert.rejects(()=>fc.uploadFile({name:'../escape.txt',data:'x'}),err=>err.code==='upload_rejected');
    await assert.rejects(()=>fc.uploadFile({name:'big.bin',data:Buffer.alloc(200)}),err=>err.code==='upload_rejected');
    assert.equal(await fc.uploadResultFallback({result:{status:'done'}}),true);
    assert.equal(mock.fallbackResults.length,1);

    // Integrity check on download with wrong digest and archive safety check.
    const mock2=await startMockPlatform({files:new Map([['art_bad',badFile]])});
    try{
      const fc2=createFileClient({controlUrl:mock2.origin,filesUrl:mock2.filesUrl,sessionId:'s1',sessionToken:'ses_tok_0123456789abcdef',maxFileBytes:10,allowLocal:true});
      await assert.rejects(()=>fc2.downloadFile({artifactId:'art_bad',expectedSha256:'0'.repeat(64)}),err=>err.code==='artifact_rejected');
      const fc3=createFileClient({controlUrl:mock2.origin,filesUrl:mock2.filesUrl,sessionId:'s1',sessionToken:'ses_tok_0123456789abcdef',maxFileBytes:100,allowLocal:true});
      await assert.rejects(()=>fc3.downloadFile({artifactId:'art_bad',expectedSha256:'0'.repeat(64)}),err=>err.code==='artifact_integrity_failed');
      // Corrupt/non-tar buffer rejected by archive extractor even when sha256 matches.
      const badSha=createHash('sha256').update(badFile).digest('hex');
      await assert.rejects(()=>fc3.downloadAndExtractArchive({
        artifactId:'art_bad',
        expectedSha256:badSha,
        destDir:join(mkdtempSync(join(tmpdir(),'oc-badtar-')),'out')
      }),err=>err.code==='artifact_integrity_failed');
    }finally{
      await mock2.close();
    }
  }finally{
    await mock.close();
  }
});

test('pending launch retries and a stopped or rejected transport never starts the agent during preparation',async()=>{
  for(const scenario of ['cancel','fatal']){
    const bytes=Buffer.from('synthetic input');
    const sha=createHash('sha256').update(bytes).digest('hex');
    let attempts=0,started=false;
    const mock=await startMockPlatform({
      files:new Map([['art_prep_input',bytes]]),
      bootstrapHandler(req,res,body,origin){
        attempts++;
        if(attempts===1){res.writeHead(409);res.end();return;}
        res.writeHead(200,{'content-type':'application/json'});
        res.end(JSON.stringify({
          v:1,sessionId:'ses_prep_0001',sessionToken:'ses_tok_0123456789abcdef',
          expiresAt:Date.now()+600000,wsUrl:origin.replace('http:','ws:')+'/worker/v1/ws',
          filesUrl:origin+'/worker/v1/files',runtimeClass:'public',heartbeatMs:1000,ackTimeoutMs:2000,
          job:{v:2,dataClass:'synthetic',workspace:{mode:'none'},prompt:'Synthetic task',models:['opencode/free-1'],minutes:1,
            inputFiles:[{id:'art_prep_input',path:'input.txt',sha256:sha,bytes:bytes.length,dataClass:'synthetic'}]}
        }));
      },
      wsHandler(msg,socket,{close}){
        if(scenario==='fatal'&&msg.type==='event')setTimeout(()=>close(4401,'rejected'),5);
        return false;
      }
    });
    const runRoot=join(mkdtempSync(join(tmpdir(),'oc-prep-')),'run');
    try{
      const result=await executeWorkerRun({
        env:baseRunnerEnv(mock,runRoot),allowLocal:true,tick:20,
        log(){},
        fetchImpl:async(url,options)=>{
          if(String(url).endsWith('/worker/v1/files/art_prep_input')){
            if(scenario==='cancel'){
              mock.sendCommand({v:1,type:'command',sessionId:'ses_prep_0001',seq:1,id:'early-say',op:'say',text:'Not ready'});
              mock.sendCommand({v:1,type:'command',sessionId:'ses_prep_0001',seq:2,id:'early-stop',op:'cancel'});
            }
            await delay(150);
          }
          return fetch(url,options);
        },
        startAgent:async()=>{started=true;throw Error('unexpected agent start')},
        probeAgent:async()=>({model:'opencode/free-1',refused:[]})
      });
      assert.equal(attempts,2);
      assert.equal(started,false);
      assert.equal(result.ok,false);
      assert.equal(result.code,scenario==='cancel'?'cancelled':'transport_rejected');
      assert.equal(existsSync(runRoot),false);
      if(scenario==='cancel'){
        assert.ok(mock.receivedAcks.some(a=>a.cmdSeq===1&&a.ok===false&&a.status==='stopping'));
        assert.ok(mock.receivedAcks.some(a=>a.cmdSeq===2&&a.ok===true));
      }
    }finally{await mock.close()}
  }
});

test('inbound overload fails closed and never acknowledges a command still executing',async()=>{
  const mock=await startMockPlatform();
  let release,fatal=null;
  const gate=new Promise(resolve=>{release=resolve});
  const executed=[];
  const transport=createControlTransport({
    controlUrl:mock.origin,wsUrl:mock.wsUrl,sessionId:'ses_queue_01',
    sessionToken:'ses_tok_0123456789abcdef',launchRef:'lch_0123456789abcdef',
    allowLocal:true,maxReadyCommands:2,heartbeatMs:1000,
    async onCommand(cmd){executed.push(cmd.seq);await gate;return {ok:true}},
    onFatal(err){fatal=err}
  });
  try{
    await transport.connect();
    const send=seq=>mock.sendCommand({v:1,type:'command',sessionId:'ses_queue_01',seq,id:'queue-'+seq,op:'say',text:'synthetic'});
    send(1);await delay(30);send(1);await delay(30);
    assert.deepEqual(executed,[1]);
    assert.equal(mock.receivedAcks.length,0);
    send(2);send(3);send(4);await delay(100);
    assert.equal(fatal?.code,'transport_failed');
    assert.deepEqual(executed,[1]);assert.equal(transport.stats().closed,true);
  }finally{release();transport.close();await mock.close()}
});

test('one refused file does not cost the report, caches are not sent and a busy server is retried',async()=>{
  let busy=0;
  const mock=await startMockPlatform({refuse:name=>{
    if(name==='notes.txt')return {status:400,error:'invalid_name'};
    if(name==='result.json')return {status:400,error:'quota_exceeded'};
    if(name==='report.md'&&busy++===0)return {status:429,error:'rate_limited'};
  }});
  const runRoot=join(mkdtempSync(join(tmpdir(),'oc-refused-')),'run');
  try{
    const out=await executeWorkerRun({
      env:baseRunnerEnv(mock,runRoot),allowLocal:true,tick:20,log:()=>{},
      probeAgent:async()=>({model:'opencode/free-1',refused:[]}),
      startAgent:async({env})=>fakeAgent(async({emit})=>{
        writeFileSync(join(env.OC_OUT,'report.md'),'# Report\n');
        writeFileSync(join(env.OC_OUT,'notes.txt'),'kept locally');
        mkdirSync(join(env.OC_OUT,'__pycache__'));
        writeFileSync(join(env.OC_OUT,'__pycache__','measure.cpython-312.pyc'),'bytecode');
        emit('session.text.ended',{text:'Report written.'});
        emit('session.execution.succeeded');
      })
    });
    assert.equal(out.ok,true);
    const delivered=mock.getResult();
    assert.equal(delivered.files['report.md'],'# Report\n');
    assert.deepEqual(delivered.rejected,[{name:'notes.txt',reason:'invalid_name'}]);
    assert.ok(mock.uploaded.has('report.md'));
    assert.ok(![...mock.uploaded.keys()].some(name=>name.includes('__pycache__')));
  }finally{await mock.close()}
});

test('empty provider refusal keeps authenticated result without a duplicate artifact',async()=>{
  const mock=await startMockPlatform();
  const runRoot=join(mkdtempSync(join(tmpdir(),'oc-limit-result-')),'run');
  try{
    const out=await executeWorkerRun({env:baseRunnerEnv(mock,runRoot),allowLocal:true,tick:20,log:()=>{},
      probeAgent:async()=>({model:'opencode/free-1',refused:[]}),
      startAgent:async()=>fakeAgent(async({emit})=>emit('session.execution.failed',{error:{type:'provider.free-limit'}}))});
    assert.equal(out.ok,true);assert.equal(mock.getResult().status,'model_limit');
    assert.equal(mock.getResult().usage.steps,0);
    assert.equal(mock.uploaded.has('result.json'),false);
    assert.equal(mock.fallbackResults.length,0);
  }finally{await mock.close()}
});

test('empty provider refusal retains artifact and HTTPS fallback when no result ACK arrives',async()=>{
  const mock=await startMockPlatform({wsHandler:msg=>msg.type==='result'});
  const runRoot=join(mkdtempSync(join(tmpdir(),'oc-limit-fallback-')),'run');
  try{
    const out=await executeWorkerRun({env:baseRunnerEnv(mock,runRoot),allowLocal:true,tick:20,log:()=>{},
      probeAgent:async()=>({model:'opencode/free-1',refused:[]}),
      startAgent:async()=>fakeAgent(async({emit})=>emit('session.execution.failed',{error:{type:'provider.free-limit'}}))});
    assert.equal(out.ok,true);assert.equal(mock.getResult(),null);
    assert.equal(mock.uploaded.has('result.json'),true);
    assert.equal(mock.fallbackResults.length,1);
    assert.equal(mock.fallbackResults[0].result.status,'model_limit');
  }finally{await mock.close()}
});

test('an outcome that could not be sent reaches the platform after the reconnect',async()=>{
  const mock=await startMockPlatform();
  let release;const gate=new Promise(resolve=>{release=resolve});
  const transport=createControlTransport({
    controlUrl:mock.origin,wsUrl:mock.wsUrl,sessionId:'ses_ack_01',sessionToken:'ses_tok_0123456789abcdef',
    launchRef:'lch_0123456789abcdef',allowLocal:true,heartbeatMs:1000,reconnectBaseMs:200,reconnectMaxMs:200,
    async onCommand(){await gate;return {ok:true}}
  });
  try{
    await transport.connect();
    mock.sendCommand({v:1,type:'command',sessionId:'ses_ack_01',seq:1,id:'a1',op:'say',text:'synthetic'});
    await delay(30);mock.dropAllSockets();await delay(30);release();
    await delay(600);
    assert.ok(mock.receivedAcks.some(a=>a.cmdSeq===1&&a.ok===true));
  }finally{release();transport.close();await mock.close()}
});

test('a command that has to wait is acknowledged when it is applied, and does not hold up a stop',async()=>{
  const mock=await startMockPlatform();
  let apply;const later=new Promise(resolve=>{apply=resolve});
  const transport=createControlTransport({
    controlUrl:mock.origin,wsUrl:mock.wsUrl,sessionId:'ses_later_01',sessionToken:'ses_tok_0123456789abcdef',
    launchRef:'lch_0123456789abcdef',allowLocal:true,heartbeatMs:1000,
    async onCommand(cmd){return cmd.op==='say'?{later}:{ok:true}}
  });
  try{
    await transport.connect();
    mock.sendCommand({v:1,type:'command',sessionId:'ses_later_01',seq:1,id:'w1',op:'say',text:'synthetic'});
    mock.sendCommand({v:1,type:'command',sessionId:'ses_later_01',seq:2,id:'w2',op:'stop'});
    await delay(80);
    assert.deepEqual(mock.receivedAcks.map(a=>a.cmdSeq),[2]);
    apply({ok:false,status:'stopping'});await delay(40);
    assert.deepEqual(mock.receivedAcks.map(a=>[a.cmdSeq,a.ok,a.status]),[[2,true,undefined],[1,false,'stopping']]);
  }finally{transport.close();await mock.close()}
});


test('declared diagnostic end-to-end transport uploads one separate immutable envelope and rejects unexpected finals',async()=>{
  for(const unexpected of [false,true]){
    const mock=await startMockPlatform({diagnosticBundle:true});
    const runRoot=join(mkdtempSync(join(tmpdir(),'oc-diagnostic-')),'run');
    try{
      const out=await executeWorkerRun({env:baseRunnerEnv(mock,runRoot),allowLocal:true,tick:20,log:()=>{},
        probeAgent:async()=>({model:'opencode/free-1',refused:[]}),
        startAgent:async({env})=>fakeAgent(async({emit})=>{
          writeFileSync(join(env.OC_OUT,'report.md'),'# Report');
          mkdirSync(join(env.OC_OUT,'scratch'));writeFileSync(join(env.OC_OUT,'scratch','log.txt'),'trace');
          if(unexpected)writeFileSync(join(env.OC_OUT,'unexpected.txt'),'substantive');
          emit('session.text.ended',{text:'Report written.'});emit('session.execution.succeeded');
        })});
      assert.equal(out.ok,true);const result=mock.getResult();
      assert.ok(mock.uploaded.has('diagnostics.json'));assert.ok(!mock.uploaded.has('scratch/log.txt'));
      assert.equal(result.diagnostics.kind,'diagnostic');assert.equal(result.diagnostics.name,'diagnostics.json');
      assert.ok(!result.artifacts.some(a=>a.name==='diagnostics.json'));
      assert.equal(result.rejected?.some(r=>r.reason==='undeclared_output')??false,unexpected);
      assert.equal(mock.uploaded.has('unexpected.txt'),unexpected);
    }finally{await mock.close();rmSync(join(runRoot,'..'),{recursive:true,force:true})}
  }
});
