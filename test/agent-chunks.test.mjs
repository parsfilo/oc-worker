import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createFileClient} from '../src/agent/files.mjs';
const sha=b=>createHash('sha256').update(b).digest('hex');
const data=Buffer.alloc(2*1024*1024+29,71);
test('chunked uploads retry only the failed part, validate the final hash and negotiate compatibility',async()=>{
  const seen=[];
  let fail=true;
  const mock=async(url,opts)=>{
    const h=opts.headers,index=Number(h['x-oc-chunk-index']);
    seen.push(index);
    assert.equal(h['x-oc-chunk-sha256'],sha(opts.body));
    assert.equal(h['x-oc-sha256'],sha(data));
    assert.equal(h['x-oc-total-bytes'],String(data.length));
    assert.equal(h['x-oc-chunk-count'],'2');
    if(index===1&&fail){fail=false;return new Response(null,{status:503})}
    return index===0?Response.json({part:0},{status:202}):Response.json({artifactId:'art-123',sha256:sha(data),bytes:data.length},{status:201});
  };
  const base={controlUrl:'http://127.0.0.1:4321',filesUrl:'http://127.0.0.1:4321/worker/v1/files',sessionId:'session-a',sessionToken:'a'.repeat(32),allowLocal:true,baseBackoffMs:1};
  const client=createFileClient({...base,chunkedFiles:true,fetchImpl:mock});
  assert.equal((await client.uploadFile({name:'large.bin',data})).sha256,sha(data));
  assert.deepEqual(seen,[0,1,1]);
  let writes=0;
  const old=createFileClient({...base,fetchImpl:async(url,opts)=>{
    writes++;
    assert.equal(opts.headers['x-oc-chunk-index'],undefined);
    assert.deepEqual(opts.body,data);
    return Response.json({artifactId:'art-456',sha256:sha(data),bytes:data.length},{status:201});
  }});
  await old.uploadFile({name:'large.bin',data});
  assert.equal(writes,1);
});
test('recover a missing part after server restart with a bounded second pass',async()=>{
  const seen=[];
  const base={controlUrl:'http://127.0.0.1:4321',filesUrl:'http://127.0.0.1:4321/worker/v1/files',sessionId:'session-b',sessionToken:'b'.repeat(32),allowLocal:true,chunkedFiles:true,baseBackoffMs:1};
  const client=createFileClient({...base,fetchImpl:async(url,opts)=>{
    const i=Number(opts.headers['x-oc-chunk-index']);seen.push(i);
    return seen.length===3?Response.json({artifactId:'art-789',sha256:sha(data),bytes:data.length},{status:201}):Response.json({part:i},{status:202});
  }});
  await client.uploadFile({name:'large.bin',data});
  assert.deepEqual(seen,[0,1,0]);
});
