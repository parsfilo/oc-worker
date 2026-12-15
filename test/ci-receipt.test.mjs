import test from 'node:test';
import assert from 'node:assert/strict';
import {verifyReceipt,readReceipt} from '../src/ci-receipt.mjs';
const expected={repository:'example/worker',runId:'123',headSha:'a'.repeat(40),workflowName:'Worker checks'};
const run={databaseId:123,headSha:expected.headSha,workflowName:expected.workflowName,url:'https://github.com/example/worker/actions/runs/123',status:'completed',conclusion:'success',jobs:[{status:'completed',conclusion:'success'}]};
test('accepts exact successful run and jobs',()=>assert.equal(verifyReceipt(run,expected).accepted,true));
test('rejects mismatched identity',()=>{for(const patch of [{databaseId:124},{headSha:'b'.repeat(40)},{workflowName:'Other'},{url:'https://github.com/other/worker/actions/runs/123'}])assert.throws(()=>verifyReceipt({...run,...patch},expected),/identity mismatch/);});
test('nonterminal runs are never accepted',()=>{for(const status of ['queued','in_progress','waiting','pending','requested'])assert.equal(verifyReceipt({...run,status},expected).accepted,false);});
test('failed, cancelled and skipped runs are never accepted',()=>{for(const conclusion of ['failure','cancelled','skipped','neutral','timed_out'])assert.equal(verifyReceipt({...run,conclusion},expected).accepted,false);});
test('missing or failed jobs prevent acceptance',()=>{for(const jobs of [[],null,[{status:'completed',conclusion:'failure'}]])assert.equal(verifyReceipt({...run,jobs},expected).accepted,false);});
test('invalid input and unknown status are rejected',()=>{assert.throws(()=>verifyReceipt(run,{...expected,runId:'--help'}));assert.throws(()=>verifyReceipt({...run,status:'unknown'},expected));});
test('CLI lookup uses argument array and verifies identity',()=>{const out=readReceipt(expected,(program,args,opts)=>{assert.equal(program,'gh');assert.deepEqual(args.slice(0,5),['run','view','123','-R','example/worker']);assert.equal(opts.timeout,20000);return {status:0,stdout:JSON.stringify(run)};});assert.equal(out.accepted,true);});
test('failed CLI lookup is not accepted',()=>assert.throws(()=>readReceipt(expected,()=>({status:1,stdout:''})),/lookup failed/));

// Synthetic acceptance fixture: deliberately mismatched expected diagnostic.
// This branch is for the repair acceptance test, not publication.
test('rejects empty expected workflow name',()=>assert.throws(()=>verifyReceipt(run,{...expected,workflowName:''}),/Run identity mismatch/));
