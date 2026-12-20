import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const workflow=readFileSync(new URL('../.github/workflows/remote-worker.yml',import.meta.url),'utf8').replace(/\r\n/g,'\n');
test('remote worker dispatch supports bootstrap, smoke and task',()=>{
 for(const text of ['workflow_dispatch:', '- bootstrap','- smoke','- task','OC_WORKER_HOME','node src/bootstrap.mjs','bash scripts/run-public-worker.sh start','bash scripts/run-public-worker.sh wait'])assert.ok(workflow.includes(text),text);
});
test('worker uses least-privilege checkout and no secrets',()=>{
 assert.match(workflow,/permissions:\n  contents: read/);
 assert.ok((workflow.match(/persist-credentials: false/g)??[]).length>=2);
 assert.doesNotMatch(workflow,/secrets\.|DOPPLER_TOKEN|MULTICA_TOKEN|contents: write|pull-requests: write/);
});
test('result is preserved and action versions are pinned',()=>{
 assert.match(workflow,/if: always\(\)/);
 assert.match(workflow,/upload-artifact@[a-f0-9]{40}/);
 assert.match(workflow,/checkout@[a-f0-9]{40}/);
});

test('runtime profile uses the fresh isolated runner HOME',()=>{
 assert.match(workflow,/id: runtime/);
 assert.match(workflow,/mktemp -d .*oc-home[.]XXXXXX/);
 assert.match(workflow,/printf 'home=%s\\n' "\$isolated"/);
 assert.doesNotMatch(workflow,/OC_WORKER_HOME: \$\{\{ runner\.temp \}\}/);
 assert.ok((workflow.match(/OC_WORKER_HOME: \$\{\{ steps\.runtime\.outputs\.home \}\}/g)??[]).length>=3);
});
test('live progress uses bounded pinned uploads with separate worker completion',()=>{
 const action=readFileSync(new URL('../.github/actions/live-progress/action.yml',import.meta.url),'utf8');
 const launcher=readFileSync(new URL('../scripts/run-public-worker.sh',import.meta.url),'utf8');
 assert.equal((workflow.match(/uses: \.\/\.github\/actions\/live-progress/g)??[]).length,36);
 assert.equal(workflow.split("if: inputs.mode == 'task' && startsWith(inputs.prompt, 'oc-task-v1:')").length-1,24);
 assert.match(workflow,/output\/task-control\.json/);
 assert.match(action,/upload-artifact@[a-f0-9]{40}/);
 assert.match(action,/retention-days: 1/);
 assert.match(action,/github.run_attempt/);
 assert.match(launcher,/-u ACTIONS_RUNTIME_TOKEN/);
 assert.match(launcher,/-u GITHUB_OUTPUT/);
 assert.match(launcher,/-u MULTICA_TOKEN/);
 assert.match(workflow,/if: always\(\) && steps.execute.outcome == 'success'/);
});
test('remote runtime and independent acceptance share a pinned Ubuntu runner',()=>{
 const runtime=readFileSync(new URL('../.github/workflows/runtime-check.yml',import.meta.url),'utf8').replace(/\r\n/g,'\n');
 const independent=readFileSync(new URL('../.github/workflows/independent-target-validation.yml',import.meta.url),'utf8').replace(/\r\n/g,'\n');
 const runner=yaml=>{
  const match=yaml.match(/^    runs-on: (ubuntu-\d{2}\.\d{2})$/m);
  assert.ok(match,'Expected an explicit Ubuntu runner version');
  return match[1];
 };
 assert.equal(runner(workflow),'ubuntu-24.04');
 assert.equal(runner(runtime),runner(workflow));
 assert.equal(runner(independent),runner(workflow));
});
