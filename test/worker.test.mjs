import test from 'node:test';
import assert from 'node:assert/strict';
import { execute, validateRequest } from '../src/worker.mjs';
const valid = {version:1,id:'test-01',task:'smoke'};
test('accepts versioned bounded request',()=>assert.deepEqual(validateRequest(valid),valid));
test('returns result with correlation id',()=>{const out=execute(valid); assert.equal(out.id,'test-01');assert.equal(out.status,'succeeded');});
test('rejects unknown versions',()=>assert.throws(()=>validateRequest({...valid,version:2})));
test('rejects arbitrary commands',()=>assert.throws(()=>validateRequest({...valid,task:'echo injected'})));
test('rejects traversal and multiline ids',()=>{for(const id of ['../x','x\ny',''])assert.throws(()=>validateRequest({...valid,id}));});
test('rejects unexpected credentials and routing fields',()=>{for(const key of ['token','command','repository'])assert.throws(()=>validateRequest({...valid,[key]:'example'}));});
test('rejects malformed requests',()=>{for(const item of [null,[],0,'text'])assert.throws(()=>validateRequest(item));});

test('rejects requests whose required fields are inherited',()=>{
 const inherited=Object.create({version:1,id:'inherited',task:'smoke'});
 assert.throws(()=>validateRequest(inherited));
 for(const field of ['version','id','task']){
  const value=valid[field];
  const request=Object.assign(Object.create({[field]:value}),valid);
  delete request[field];
  assert.throws(()=>validateRequest(request));
 }
});

test('rejects unexpected own request keys even when non-enumerable or symbols',()=>{
 const hidden=Object.defineProperty({...valid},'unexpected',{value:true});
 assert.throws(()=>validateRequest(hidden));
 const symbol={...valid,[Symbol('unexpected')]:true};
 assert.throws(()=>validateRequest(symbol));
});

test('rejects accessor properties without invoking their getters',()=>{
 for(const field of ['version','id','task']){
  let reads=0;
  const input={...valid};
  Object.defineProperty(input,field,{enumerable:true,get(){reads++;return valid[field];}});
  assert.throws(()=>validateRequest(input),{name:'TypeError'});
  assert.equal(reads,0);
 }
});
test('accepts own data properties without invoking inherited accessors',()=>{
 const input=Object.assign(Object.create(null),valid);
 assert.deepEqual(validateRequest(input),valid);
});
