import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {setFlagsFromString} from 'node:v8';
import {runInNewContext} from 'node:vm';
import {setTimeout as delay} from 'node:timers/promises';
import {connect} from '../src/agent/opencode.mjs';

test('the event stream survives a memory clean-up before anybody reads it',async()=>{
  setFlagsFromString('--expose_gc');
  const gc=runInNewContext('gc');
  const server=createServer((req,res)=>{
    res.writeHead(200,{'content-type':'text/event-stream'});res.write('data: {"type":"server.connected"}\n\n');
    setTimeout(()=>res.end('data: {"type":"session.execution.succeeded"}\n\n'),900);
  }).listen(0,'127.0.0.1');
  await once(server,'listening');
  const c=connect('http://127.0.0.1:'+server.address().port+'/','x');
  try{
    await c.open();
    for(let i=0;i<8;i++){gc();await delay(40)}
    const seen=[];
    for await(const e of c.events())seen.push(e.type);
    assert.deepEqual(seen,['server.connected','session.execution.succeeded']);
  }finally{c.close();server.closeAllConnections();server.close()}
});
