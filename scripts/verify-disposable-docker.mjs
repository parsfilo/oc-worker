import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,chmodSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {prepareValidationPlan} from '../src/target-validation.mjs';
import {observeValidationSnapshot} from '../src/validation-snapshot.mjs';
import {runDisposableValidation} from '../src/disposable-validator.mjs';
import {preparePublicNpmCache} from '../src/locked-npm-cache.mjs';
const flags=process.argv.slice(2);
if(flags.length>3||new Set(flags).size!==flags.length||
   flags.some(f=>!['--expect-failure','--node22','--public-lock'].includes(f)))
 throw Error('Only --expect-failure, --node22 and --public-lock are supported');
const expectFailure=flags.includes('--expect-failure');
const node22=flags.includes('--node22');
const publicLock=flags.includes('--public-lock');
const root=mkdtempSync(join(tmpdir(),'oc-disposable-selftest-'));
let publicCache=null;
const sha=b=>createHash('sha256').update(b).digest('hex');
try{
 chmodSync(root,0o755);
 const dir=join(root,'snapshot');mkdirSync(dir,{mode:0o755});
 mkdirSync(join(dir,'tests'),{mode:0o755});mkdirSync(join(dir,'node_modules'),{mode:0o755});
 const inputs={
 'package.json':JSON.stringify({name:'oc-disposable-selftest',version:'1.0.0',type:'module',scripts:{test:'node --test tests/check.test.mjs'}}),
 'package-lock.json':JSON.stringify({name:'oc-disposable-selftest',version:'1.0.0',lockfileVersion:3,requires:true,packages:{'':{name:'oc-disposable-selftest',version:'1.0.0'}}}),
 'tests/check.test.mjs':[
 "import test from 'node:test';",
 "import assert from 'node:assert/strict';",
 "import {networkInterfaces} from 'node:os';",
 "import {writeFileSync} from 'node:fs';",
 "test('unprivileged identity',()=>{assert.equal(process.getuid(),65534);assert.ok(process.version.startsWith('v" +(node22?'22':'26')+ ".'));});",
 "test('source remains readonly',()=>assert.throws(()=>writeFileSync('/workspace/unauthorized','x'),{code:'EROFS'}));",
 "test('network disabled',()=>assert.ok(Object.values(networkInterfaces()).flat().every(a=>a.internal)));",
 ""].join('\n')
 };
 if(publicLock){
  const manifest=JSON.parse(inputs['package.json']);
  manifest.dependencies={picocolors:'1.1.1'};
  inputs['package.json']=JSON.stringify(manifest);
  const lock=JSON.parse(inputs['package-lock.json']);
  lock.packages[''].dependencies={picocolors:'1.1.1'};
  lock.packages['node_modules/picocolors']={
   version:'1.1.1',resolved:'https://registry.npmjs.org/picocolors/-/picocolors-1.1.1.tgz',
   integrity:'sha512-xceH2snhtb5M9liqDsmEw56le376mTZkEX/jEb/RxNFyegNul7eNslCXP9FDj/Lcu0X8KEyMceP2ntpaHrDEVA=='};
  inputs['package-lock.json']=JSON.stringify(lock);
  inputs['tests/check.test.mjs']+="\nimport {readFileSync} from 'node:fs';\n"+
   "test('verified public lock dependency',()=>{const p=JSON.parse(readFileSync('/workspace/node_modules/picocolors/package.json','utf8'));assert.equal(p.version,'1.1.1')});\n";
 }
 if(expectFailure)inputs['tests/check.test.mjs']=inputs['tests/check.test.mjs'].replace('assert.equal(process.getuid(),65534)','assert.equal(1,2)');
 for(const [name,body] of Object.entries(inputs)){
  const path=join(dir,name);writeFileSync(path,body,{mode:0o644});chmodSync(path,0o644);
 }
 const files=Object.keys(inputs).sort().map(path=>({path,sha256:sha(readFileSync(join(dir,path)))}));
 const a='a'.repeat(40),b='b'.repeat(40),tree='c'.repeat(40);
 const authorization={version:1,scope:{repository:'oaslananka/example',repositoryId:123,account:'oaslananka',number:42,headSha:a,baseBranch:'main',paths:['src/a.ts'],sonar:null,codacy:true},
  baseSha:b,headBranch:'fix/quality',validationPolicy:'npm-ci-test',dispatch:{runId:11,workflowSha:a,key:'repair-'+'e'.repeat(32)}};
 const candidate={version:1,state:'pending_independent_validation',repository:'oaslananka/example',repositoryId:123,number:42,headSha:a,baseSha:b,headBranch:'fix/quality',tree,patchSha256:'d'.repeat(64),changedPaths:['src/a.ts'],validationPolicy:'npm-ci-test',runId:11,publishable:false};
 const plan=prepareValidationPlan({authorization,candidate,independentRun:{workflowSha:b,key:'validate-'+'f'.repeat(32)},
  contract:{files,minimumTests:publicLock?4:3}});
 const snapshot={tree,files:files.map(f=>({...f,mode:'100644'})),bytes:Object.values(inputs).reduce((a,b)=>a+Buffer.byteLength(b),0),mountpoint:'node_modules'};
 const observe=()=>observeValidationSnapshot(dir,snapshot,plan.contract);
 const image=node22?
  'docker.io/library/node@sha256:8607a9064d4a571140998ae9e52a3b3fcf9cff361d04642d5971e6cd76d39e27':
  'docker.io/library/node@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c';
 if(publicLock)publicCache=await preparePublicNpmCache({snapshotPath:dir,contract:plan.contract});
 const receipt=await runDisposableValidation({plan,runId:12,snapshotPath:dir,image,observe,cachePath:publicCache?.cachePath});
 assert.equal(receipt.state,expectFailure?'tests_failed':'independent_tests_passed');
 assert.equal(receipt.testCount,expectFailure?0:publicLock?4:3);
 assert.deepEqual(receipt.steps,[{id:'install',state:'passed'},{id:'test',state:expectFailure?'failed':'passed'}]);
 assert.equal(receipt.publishable,false);
 observe();
 console.log(JSON.stringify({result:'PASS',scenario:expectFailure?'expected-failure':'success',receipt,postRunObservation:'unchanged'},null,2));
}finally{publicCache?.cleanup();rmSync(root,{recursive:true,force:true});}
