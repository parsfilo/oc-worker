import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {openManagedSession} from '../src/managed-worker/session.mjs';

test('closing a real SSE connection after a terminal event does not fail the worker',async()=>{
 let feed,conn;
 const server=createServer((req,res)=>{
   if(req.url==='/api/event'){feed=res;res.writeHead(200,{'content-type':'text/event-stream'});res.flushHeaders();return}
   if(req.url==='/api/session'){res.end('{"data":{"id":"ses_probe"}}');return}
   res.writeHead(404);res.end();
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 try{
   conn=await openManagedSession({endpoint:'http://127.0.0.1:'+server.address().port+'/api/',headers:{}});
   feed.write('data: {"type":"session.execution.succeeded","data":{"sessionID":"ses_probe"}}\n\n');
   for await(const event of conn.events){assert.equal(event.type,'session.execution.succeeded');break}
   conn.close();conn=undefined;
   await new Promise(resolve=>setTimeout(resolve,30));
 }finally{conn?.close();server.closeAllConnections();server.close()}
});
