import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';

test('final acceptance CLI uses separate target owner and ParsFilo tokens without publishing',()=>{
 const src=readFileSync(resolve('scripts/finalize-independent-target.mjs'),'utf8');
 assert.match(src,/storedToken\(authorization\.scope\.account\)/);
 assert.match(src,/storedToken\('parsfilo'\)/);
 assert.match(src,/collectFromGitHub\(planFile,id,\{ghToken:workerToken\}\)/);
 assert.doesNotMatch(src,/\bgh pr (?:merge|comment)|\bgh workflow run\b/);
});
test('final acceptance CLI rejects missing/invalid arguments without GitHub or secret values',()=>{
 const cli=resolve('scripts/finalize-independent-target.mjs');
 for(const args of [[],['absent'],['absent','absent','0'],['absent','absent','not-a-run']]){
  const r=spawnSync(process.execPath,[cli,...args],{
   encoding:'utf8',timeout:12000,env:{...process.env,GH_TOKEN:'invalid-secret-must-not-leak'}
  });
  assert.equal(r.status,1);
  assert.match(r.stderr,/Independent acceptance rejected/);
  assert.ok(!r.stdout.includes('invalid-secret-must-not-leak'));
  assert.ok(!r.stderr.includes('invalid-secret-must-not-leak'));
 }
});
