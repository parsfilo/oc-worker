import test from 'node:test';
import assert from 'node:assert/strict';
import {runDisposableValidation,verifiedInstalledBytes} from '../src/disposable-validator.mjs';
test('disposable runner refuses container execution on a non-Linux controller',async()=>{
 if(process.platform==='linux')return;
 await assert.rejects(runDisposableValidation({plan:{},runId:12,
  snapshotPath:'/tmp/fixture',image:'node:latest',observe:()=>({})}),/rejected/);
});

test('transient dependency volume has a strict post-install byte limit',()=>{
 assert.equal(verifiedInstalledBytes('1035993088\t/workspace/node_modules\n'),1035993088);
 for(const invalid of [
  '0\t/workspace/node_modules\n',
  '1610612737\t/workspace/node_modules\n',
  '999\t/etc\n','NaN\t/workspace/node_modules\n',
  '100\t/workspace/node_modules\n100\tother\n'
 ])assert.throws(()=>verifiedInstalledBytes(invalid));
});
