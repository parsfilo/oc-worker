import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,createCipheriv,randomBytes} from 'node:crypto';
import {derive,decode,liveEnvelope} from '../src/live-session.mjs';
import {validateTask} from '../src/remote-run.mjs';
const alice=generateKeyPairSync('x25519'),bob=generateKeyPairSync('x25519');
const pub=k=>k.publicKey.export({format:'jwk'}).x;
const scope='parsfilo/oc-worker:abc:123:1';
const a=derive(alice.privateKey,pub(bob),scope),b=derive(bob.privateKey,pub(alice),scope);
function pack(rows){
 const nonce=randomBytes(12),c=createCipheriv('aes-256-gcm',a,nonce);
 c.setAAD(Buffer.from(scope));
 return 'oc-live-v1 '+Buffer.concat([nonce,c.update(JSON.stringify(rows)),c.final(),c.getAuthTag()]).toString('base64url');
}
test('run and sender binding, ordered delivery, replay and mutation detection',()=>{
 const row={seq:1,op:'queue',message:'public check'},packet=pack([row]);
 assert.deepEqual(decode(packet,b,scope,[]),[row]);
 assert.deepEqual(decode(packet,b,scope,[row]).slice(1),[]);
 assert.throws(()=>decode(packet,b,scope+'2',[]));
 assert.throws(()=>decode(packet,randomBytes(32),scope,[]));
 assert.throws(()=>decode(packet,b,scope,[{...row,message:'different'}]));
 for(const edit of [{seq:2},{op:'exec'},{message:''},{message:'a'.repeat(601)}])
   assert.throws(()=>decode(pack([{...row,...edit}]),b,scope,[]));
});
test('live requires a public pinned installation, one key and an explicit mode',()=>{
 const task={mode:'task',prompt:'oc-live-v1:offline:'+pub(alice),repository:'parsfilo/oc-worker',sha:'a'.repeat(40)};
 assert.equal(validateTask(task).mode,'task');
 assert.equal(liveEnvelope(task.prompt).mode,'offline');
 for(const edit of [{repository:'oaslananka/other'},{profile:'ui'},{prompt:'oc-live-v1:unknown'},{sha:''},{model:'opencode/paid'}])
   assert.throws(()=>validateTask({...task,...edit}));
});
