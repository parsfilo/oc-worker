import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
const root=new URL('..',import.meta.url);
const pkg=JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8'));
test('current supported Node LTS is required by package',()=>{
 assert.equal(pkg.engines.node,'>=26');
});
test('workflows do not pin deprecated Node runtimes or legacy upload action',()=>{
 for(const file of readdirSync(new URL('../.github/workflows/',import.meta.url))){
   if(!/\.ya?ml$/.test(file))continue;
   const content=readFileSync(new URL('../.github/workflows/'+file,import.meta.url),'utf8');
   assert.doesNotMatch(content,/node-version:\s*['"]?(?:16|18|20|22)['"]?/);
   assert.doesNotMatch(content,/actions\/upload-artifact@[^\n]*#\s*v[1-6](?:\.|\b)/);
   assert.doesNotMatch(content,/actions\/setup-node@[^\n]*#\s*v[1-6](?:\.|\b)/);
 }
});
test('pinned OpenCode installs explicitly allow only its lifecycle script',()=>{
 for(const name of ['remote-worker.yml','runtime-check.yml']){
   const content=readFileSync(new URL('../.github/workflows/'+name,import.meta.url),'utf8');
   assert.ok(content.includes('npm install --global --strict-allow-scripts --allow-scripts=@opencode/cli'));
   assert.doesNotMatch(content,/dangerously-allow-all-scripts/);
 }
});
