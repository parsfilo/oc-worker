import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const read=p=>readFileSync(new URL('../'+p,import.meta.url),'utf8').replace(/\r\n/g,'\n');
const workflow=read('.github/workflows/agent.yml');
test('agent runs hold no credential and start only for the owner on main',()=>{
  assert.match(workflow,/permissions:\n  contents: read\njobs:/);
  assert.doesNotMatch(workflow,/secrets\.|: write|actions\/cache/);
  assert.equal(workflow.match(/actions\/checkout@/g).length,workflow.match(/persist-credentials: false/g).length);
  assert.match(workflow,/if: github\.ref == 'refs\/heads\/main' && github\.run_attempt == 1 && github\.actor == github\.repository_owner/);
  assert.equal(workflow.match(/github\.token/g).length,1);
});
test('no input reaches a shell as code, and every action is pinned',()=>{
  for(const block of workflow.split(/\n\s+run: /).slice(1))assert.doesNotMatch(block.split('\n      - ')[0],/\$\{\{/);
  for(const line of workflow.match(/uses: .*/g))assert.match(line,/@[a-f0-9]{40} # v|uses: \.\/worker\//);
});
test('every program a run installs is locked and installed without scripts',()=>{
  const lock=JSON.parse(read('.github/actions/agent/package-lock.json'));
  for(const [name,version] of Object.entries(JSON.parse(read('.github/actions/agent/package.json')).dependencies))assert.equal(lock.packages['node_modules/'+name].version,version);
  assert.ok(Object.entries(lock.packages).every(([k,v])=>!k||v.integrity&&v.resolved.startsWith('https://registry.npmjs.org/')));
  assert.match(workflow,/npm ci --ignore-scripts/);assert.doesNotMatch(workflow,/npm install|npx /);
});
