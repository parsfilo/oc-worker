import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {safeFile,toolFile} from '../src/tool-file.mjs';
import {summarizeOpenCodeEvent} from '../src/telemetry.mjs';
import {createSnapshot,summarizeSnapshot,MAX_BATCH_EVENTS} from '../src/live-progress.mjs';
import {openManagedSession} from '../src/managed-worker/session.mjs';

const base='/home/runner/work/w/w/target';
test('only a plain path inside the checkout is shown',()=>{
  assert.equal(toolFile({path:'src/a.mjs'},base),'src/a.mjs');
  assert.equal(toolFile({path:base+'/src/a.mjs'},base),'src/a.mjs');
  assert.equal(toolFile({path:'./src/../b.md'},base),'b.md');
  assert.equal(toolFile({patchText:'*** Begin Patch\n*** Update File: src/c.ts\n@@\n-SECRET\n*** End Patch'},base),'src/c.ts');
  for(const input of [{path:'/etc/passwd'},{path:'../outside'},{path:base},{path:'.git/config'},{path:'a\nb'},{path:'x'.repeat(161)},
    {path:'ghp_abcdefgh'},{path:7},{command:'cat src/a.mjs'},{pattern:'secret'},{},null])
    assert.equal(toolFile(input,base),undefined,JSON.stringify(input));
  assert.equal(safeFile('a/../b'),undefined);
});
test('a plain run records the file next to the tool, and nothing else of the input',()=>{
  const line=JSON.stringify({type:'tool_use',part:{tool:'edit',state:{status:'completed',input:{path:base+'/src/a.mjs',newString:'PRIVATE'}}}});
  const event=summarizeOpenCodeEvent(line,'2026-12-15T00:00:00.000Z',base);
  assert.equal(event.file,'src/a.mjs');assert.doesNotMatch(JSON.stringify(event),/PRIVATE/);
});
const id={runId:'123456',attempt:1,headSha:'a'.repeat(40),batch:1};
const row=extra=>JSON.stringify({version:1,at:'2026-12-15T20:00:00.000Z',kind:'tool_use',tool:'read',toolStatus:'completed',...extra})+'\n';
test('the published snapshot checks the file again',()=>{
  const snap=createSnapshot(row({file:'src/a.mjs'})+row({file:'../../etc/passwd'})+row({file:'a b;c'}),id);
  assert.deepEqual(snap.events.map(e=>e.file),['src/a.mjs',undefined,undefined]);
  assert.match(summarizeSnapshot(snap,id).message,/read completed src\/a\.mjs/);
});
test('a burst of events is published over several batches without a gap',()=>{
  const source=row({file:'src/a.mjs'}).repeat(MAX_BATCH_EVENTS+5);
  const first=createSnapshot(source,id,0),second=createSnapshot(source,{...id,batch:2},first.through);
  assert.equal(first.events.length,MAX_BATCH_EVENTS);assert.equal(second.from,MAX_BATCH_EVENTS+1);assert.equal(second.events.length,5);
  const longest=createSnapshot(row({file:'d'.repeat(160)}).repeat(MAX_BATCH_EVENTS),id);
  assert.ok(Buffer.byteLength(JSON.stringify(longest))<40000);
});
test('the managed session reports the tool, its file, the failure type and the provider wait',async()=>{
  const paths=[];
  const server=createServer((req,res)=>{
    paths.push(req.url);
    if(req.url==='/api/event'){
      res.writeHead(200,{'content-type':'text/event-stream'});
      const say=(type,data)=>res.write('data: '+JSON.stringify({type,data:{sessionID:'ses_probe',...data}})+'\n\n');
      say('session.tool.input.started',{id:'c1',name:'edit'});
      say('session.tool.called',{id:'c1',input:{path:base+'/src/a.mjs',newString:'PRIVATE'}});
      say('session.tool.success',{id:'c1',content:[{type:'text',text:'PRIVATE'}]});
      say('session.tool.failed',{id:'c2',error:{type:'tool.execution',message:'PRIVATE'}});
      say('session.retry.scheduled',{attempt:2,at:5,error:{type:'provider.rate-limit',message:'PRIVATE'}});
      say('session.execution.failed',{error:{type:'provider.free-limit',message:'PRIVATE'}});
      res.end();return;
    }
    if(req.url==='/api/session'){res.end('{"data":{"id":"ses_probe"}}');return}
    if(req.url==='/api/session/ses_probe/model'){res.writeHead(204);res.end();return}
    res.writeHead(404);res.end();
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  let conn;
  try{
    conn=await openManagedSession({endpoint:'http://127.0.0.1:'+server.address().port+'/api/',headers:{},base});
    const seen=[];for await(const e of conn.events)seen.push(e);
    assert.equal(await conn.post('session/ses_probe/model',{model:{providerID:'opencode',id:'b-free'}}),null);
    assert.deepEqual(seen.map(({sessionID,...e})=>e),[
      {type:'session.tool.success',tool:'edit',file:'src/a.mjs'},{type:'session.tool.failed',tool:'unknown'},
      {type:'session.retry.scheduled',error:'provider.rate-limit',attempt:2,at:5},{type:'session.execution.failed',error:'provider.free-limit'}]);
  }finally{conn?.close();server.closeAllConnections();server.close()}
});
