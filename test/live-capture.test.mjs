import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';

test('capture emits a separate Actions output for ready and through',t=>{
 const root=mkdtempSync(join(tmpdir(),'live-capture-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const state=join(root,'oc-live-progress'),out=join(root,'outputs');
 mkdirSync(state);mkdirSync(join(root,'output'));
 writeFileSync(join(state,'exit'),'0');
 const payload={version:1,repo:'parsfilo/oc-worker',runId:'103',headSha:'a'.repeat(40),attempt:1,events:[{event:'ready'}]};
 writeFileSync(join(root,'output','live.json'),JSON.stringify(payload));
 execFileSync(process.execPath,[resolve('src/live-progress.mjs'),'capture','1'],{cwd:root,
   env:{RUNNER_TEMP:root,GITHUB_OUTPUT:out,GITHUB_RUN_ID:payload.runId,GITHUB_SHA:payload.headSha,
    GITHUB_REPOSITORY:payload.repo,GITHUB_RUN_ATTEMPT:'1'}});
 assert.deepEqual(readFileSync(out,'utf8').trim().split('\n'),['ready=true','through=1']);
 assert.deepEqual(JSON.parse(readFileSync(join(state,'snapshot.json'))),{...payload,batch:1});
});
