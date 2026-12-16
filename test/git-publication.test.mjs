import test from 'node:test';
import assert from 'node:assert/strict';
import {classifyPush,publicationAction,publishCommit} from '../src/git-publication.mjs';
const old='a'.repeat(40),next='b'.repeat(40);
const evidence={phase:'publishing',oldHead:old,newHead:next,remoteHead:old,prHead:old,pushCount:0,pushOutcome:'prepared'};
test('native diagnostics are classified without returning remote text or secrets',()=>{
 assert.deepEqual(classifyPush({status:0,stderr:'Everything up-to-date'}),{state:'accepted',code:0});
 for(const [stderr,state] of [['fatal: Authentication failed for secret','authentication_or_permission'],['[rejected] stale info','lease_or_refusal'],['remote end hung up unexpectedly','transport'],['fatal: cannot spawn helper','local_process'],['unexpected secret value','unknown_failure']])
  assert.deepEqual(classifyPush({status:128,stderr}),{state,code:128});
 assert.deepEqual(classifyPush({status:null,error:{code:'ETIMEDOUT',message:'secret'}}),{state:'timeout',code:null});
});
test('publication attempts are bounded and use exact unchanged branch evidence',()=>{
 assert.equal(publicationAction(evidence),'push');
 for(const pushOutcome of ['in_flight','timeout','transport'])assert.equal(publicationAction({...evidence,pushCount:1,pushOutcome}),'push');
 for(const pushOutcome of ['authentication_or_permission','lease_or_refusal','unknown_failure','local_process'])assert.equal(publicationAction({...evidence,pushCount:1,pushOutcome}),'blocked');
 assert.equal(publicationAction({...evidence,pushCount:2,pushOutcome:'transport'}),'blocked');
 assert.equal(publicationAction({...evidence,pushCount:1,pushOutcome:'accepted'}),'waiting');
 assert.equal(publicationAction({...evidence,remoteHead:next}),'waiting');
 assert.equal(publicationAction({...evidence,remoteHead:next,prHead:next}),'reconcile');
 assert.equal(publicationAction({...evidence,pushCount:undefined}),'blocked');
 assert.throws(()=>publicationAction({...evidence,remoteHead:'c'.repeat(40)}));
});
test('publication helper rejects forbidden scope before running Git',()=>{
 assert.throws(()=>publishCommit('.', 'main',old,next),/Invalid publication scope/);
 assert.throws(()=>publishCommit('.', 'repair/valid',old,old),/Invalid publication scope/);
 assert.throws(()=>publishCommit('.', 'repair/valid','not-a-sha',next),/Invalid publication scope/);
});
