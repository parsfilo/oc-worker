import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,chmodSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {prepareValidationPlan} from '../src/target-validation.mjs';
import {observeValidationSnapshot} from '../src/validation-snapshot.mjs';
import {runDisposableValidation} from '../src/disposable-validator.mjs';
import {preparePublicPnpmCache} from '../src/locked-pnpm-cache.mjs';
// Trusted Linux runner only: needs Docker, the pinned Node image already
// pulled, and network for the public registry during cache preparation.
const expectFailure=process.argv.slice(2).includes('--expect-failure');
if(process.argv.length>3||(process.argv.length===3&&!expectFailure))
 throw Error('Only --expect-failure is supported');
const sha=b=>createHash('sha256').update(b).digest('hex');
const pin='pnpm@11.11.0+sha512.4463f65fd80ed80d69bc1d4bf163ee94f605c7380fc318bb5b2ebe15f8cd12d49c51a4d59e951b401e764d3b6ca751cbf51bc50ed7001a6bcb4935e684c34882';
const integrity='sha512-xceH2snhtb5M9liqDsmEw56le376mTZkEX/jEb/RxNFyegNul7eNslCXP9FDj/Lcu0X8KEyMceP2ntpaHrDEVA==';
const root=mkdtempSync(join(tmpdir(),'oc-pnpm-selftest-'));
let cache=null;
try{
 chmodSync(root,0o755);
 const dir=join(root,'snapshot');mkdirSync(dir,{mode:0o755});
 mkdirSync(join(dir,'tests'),{mode:0o755});mkdirSync(join(dir,'node_modules'),{mode:0o755});
 const inputs={
  'package.json':JSON.stringify({name:'oc-pnpm-selftest',version:'1.0.0',private:true,type:'module',packageManager:pin,
   scripts:{test:'node --test tests/check.test.mjs'},dependencies:{picocolors:'1.1.1'}}),
  'pnpm-lock.yaml':["lockfileVersion: '9.0'","","settings:","  autoInstallPeers: true","  excludeLinksFromLockfile: false","",
   "importers:","","  .:","    dependencies:","      picocolors:","        specifier: 1.1.1","        version: 1.1.1","",
   "packages:","","  picocolors@1.1.1:","    resolution: {integrity: "+integrity+"}","","snapshots:","","  picocolors@1.1.1: {}",""].join('\n'),
  'tests/check.test.mjs':[
   "import test from 'node:test';",
   "import assert from 'node:assert/strict';",
   "import {networkInterfaces} from 'node:os';",
   "import {readFileSync,writeFileSync} from 'node:fs';",
   "test('unprivileged identity',()=>{assert.equal(process.getuid(),65534);});",
   "test('source remains readonly',()=>assert.throws(()=>writeFileSync('/workspace/unauthorized','x'),{code:'EROFS'}));",
   "test('network disabled',()=>assert.ok(Object.values(networkInterfaces()).flat().every(a=>a.internal)));",
   "test('verified locked dependency',()=>{const p=JSON.parse(readFileSync('/workspace/node_modules/picocolors/package.json','utf8'));assert.equal(p.version,'1.1.1')});",
   ""].join('\n')
 };
 if(expectFailure)inputs['tests/check.test.mjs']=inputs['tests/check.test.mjs'].replace('assert.equal(process.getuid(),65534)','assert.equal(1,2)');
 for(const [name,body] of Object.entries(inputs)){
  const path=join(dir,name);writeFileSync(path,body,{mode:0o644});chmodSync(path,0o644);
 }
 const files=Object.keys(inputs).sort().map(path=>({path,sha256:sha(readFileSync(join(dir,path)))}));
 const a='a'.repeat(40),b='b'.repeat(40),tree='c'.repeat(40);
 const authorization={version:1,scope:{repository:'oaslananka/example',repositoryId:123,account:'oaslananka',number:42,headSha:a,baseBranch:'main',paths:['src/a.ts'],sonar:null,codacy:true},
  baseSha:b,headBranch:'fix/quality',validationPolicy:'pnpm-frozen-test',dispatch:{runId:11,workflowSha:a,key:'repair-'+'e'.repeat(32)}};
 const candidate={version:1,state:'pending_independent_validation',repository:'oaslananka/example',repositoryId:123,number:42,headSha:a,baseSha:b,headBranch:'fix/quality',tree,patchSha256:'d'.repeat(64),changedPaths:['src/a.ts'],validationPolicy:'pnpm-frozen-test',runId:11,publishable:false};
 const plan=prepareValidationPlan({authorization,candidate,independentRun:{workflowSha:b,key:'validate-'+'f'.repeat(32)},
  contract:{files,minimumTests:4}});
 const snapshot={tree,files:files.map(f=>({...f,mode:'100644'})),bytes:Object.values(inputs).reduce((x,y)=>x+Buffer.byteLength(y),0),mountpoint:'node_modules'};
 const observe=()=>observeValidationSnapshot(dir,snapshot,plan.contract);
 const image='docker.io/library/node@sha256:8607a9064d4a571140998ae9e52a3b3fcf9cff361d04642d5971e6cd76d39e27';
 cache=await preparePublicPnpmCache({snapshotPath:dir,contract:plan.contract});
 const receipt=await runDisposableValidation({plan,runId:12,snapshotPath:dir,image,observe,cachePath:cache.cachePath});
 assert.equal(receipt.state,expectFailure?'tests_failed':'independent_tests_passed');
 assert.equal(receipt.testCount,expectFailure?0:4);
 assert.deepEqual(receipt.steps,[{id:'install',state:'passed'},{id:'test',state:expectFailure?'failed':'passed'}]);
 assert.equal(receipt.publishable,false);
 observe();
 console.log(JSON.stringify({result:'PASS',scenario:expectFailure?'expected-failure':'success',packages:cache.packageCount,receipt,postRunObservation:'unchanged'},null,2));
}finally{cache?.cleanup();rmSync(root,{recursive:true,force:true});}
