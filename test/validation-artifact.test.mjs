import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {deflateRawSync} from 'node:zlib';
import {prepareValidationPlan} from '../src/target-validation.mjs';
import {selectValidationArtifact,verifyIndependentRunMetadata,
 readVerifiedValidationArchive,verifyIndependentEvidence,collectIndependentEvidence} from '../src/validation-artifact.mjs';
const digest=b=>'sha256:'+createHash('sha256').update(b).digest('hex');
const crc32=bytes=>{
 let c=0xffffffff;
 for(const b of bytes){c^=b;for(let i=0;i<8;i++)c=(c&1)?(c>>>1)^0xedb88320:c>>>1;}
 return (c^0xffffffff)>>>0;
};
function archive(name,value,method=8){
 const data=Buffer.from(JSON.stringify(value)),compressed=method===8?deflateRawSync(data):data;
 const filename=Buffer.from(name);
 const crc=crc32(data);
 const local=Buffer.alloc(30);local.writeUInt32LE(0x04034b50,0);local.writeUInt16LE(20,4);
 local.writeUInt16LE(method,8);local.writeUInt32LE(crc,14);
 local.writeUInt32LE(compressed.length,18);local.writeUInt32LE(data.length,22);
 local.writeUInt16LE(filename.length,26);
 const central=Buffer.alloc(46);central.writeUInt32LE(0x02014b50,0);
 central.writeUInt16LE(20,4);central.writeUInt16LE(20,6);
 central.writeUInt16LE(method,10);central.writeUInt32LE(crc,16);
 central.writeUInt32LE(compressed.length,20);central.writeUInt32LE(data.length,24);
 central.writeUInt16LE(filename.length,28);
 const off=local.length+filename.length+compressed.length;
 const eocd=Buffer.alloc(22);eocd.writeUInt32LE(0x06054b50,0);
 eocd.writeUInt16LE(1,8);eocd.writeUInt16LE(1,10);
 eocd.writeUInt32LE(central.length+filename.length,12);eocd.writeUInt32LE(off,16);
 return Buffer.concat([local,filename,compressed,central,filename,eocd]);
}
function fixture(){
 const h='a'.repeat(40),b='b'.repeat(40),d='d'.repeat(64);
 const authorization={version:1,
  scope:{repository:'oaslananka/example',repositoryId:123,account:'oaslananka',number:42,
   headSha:h,baseBranch:'main',paths:['src/a.ts'],sonar:null,codacy:true},
  baseSha:b,headBranch:'fix/quality',validationPolicy:'npm-ci-test',
  dispatch:{runId:11,workflowSha:h,key:'repair-'+'e'.repeat(32)}};
 const candidate={version:1,state:'pending_independent_validation',repository:'oaslananka/example',
  repositoryId:123,number:42,headSha:h,baseSha:b,headBranch:'fix/quality',
  tree:'c'.repeat(40),patchSha256:d,changedPaths:['src/a.ts'],validationPolicy:'npm-ci-test',
  runId:11,publishable:false};
 const independentRun={workflowSha:b,key:'validate-'+'f'.repeat(32)};
 const plan=prepareValidationPlan({authorization,candidate,independentRun,
  contract:{files:['package.json','package-lock.json','tests/check.test.mjs'].map(path=>({path,sha256:d})),
   minimumTests:3}});
 const runId=12,archiveBytes=archive('validation.json',{version:1,planSha256:plan.planSha256,
  runId,tree:plan.tree,patchSha256:plan.patchSha256,state:'independent_tests_passed',
  steps:[{id:'install',state:'passed'},{id:'test',state:'passed'}],testCount:3,publishable:false});
 const artifact={id:444,name:'independent-validation-'+runId,expired:false,
  size_in_bytes:archiveBytes.length,digest:digest(archiveBytes),workflow_run:{id:runId,
   repository_id:1498154603,head_repository_id:1498154603,head_sha:b,head_branch:'main'}};
 const listing={total_count:1,artifacts:[artifact]};
 const metadata={id:runId,run_attempt:1,event:'workflow_dispatch',status:'completed',conclusion:'success',
  repository:{id:1498154603,full_name:'parsfilo/oc-worker'},
  head_repository:{id:1498154603,full_name:'parsfilo/oc-worker'},
  actor:{login:'parsfilo'},triggering_actor:{login:'parsfilo'},
  path:'.github/workflows/independent-target-validation.yml',head_branch:'main',
  head_sha:b,display_title:'Independent validation '+independentRun.key};
 const run={databaseId:runId,workflowName:'Independent target validation',
  displayTitle:metadata.display_title,headSha:b,event:'workflow_dispatch',attempt:1,
  status:'completed',conclusion:'success',
  url:'https://github.com/parsfilo/oc-worker/actions/runs/'+runId,
  jobs:[{name:'validate',status:'completed',conclusion:'success'}]};
 return {plan,runId,archive:archiveBytes,artifact,listing,metadata,run};
}
test('valid stored and deflated GitHub-like artifacts pass the exact receipt chain',()=>{
 const f=fixture();
 const v=verifyIndependentEvidence(f.plan,f);
 assert.equal(v.state,'independent_validation_verified');
 assert.equal(v.artifactId,444);assert.equal(v.archiveSha256,digest(f.archive));
 assert.equal(v.testCount,3);assert.equal(v.publishable,false);
 for(const method of [0,8]){
  const result={version:1,planSha256:f.plan.planSha256,runId:12,tree:f.plan.tree,
   patchSha256:f.plan.patchSha256,state:'independent_tests_passed',
   steps:[{id:'install',state:'passed'},{id:'test',state:'passed'}],testCount:3,publishable:false};
  const bytes=archive('validation.json',result,method);
  assert.deepEqual(readVerifiedValidationArchive(bytes,digest(bytes)),result);
 }
});
test('archives must have exact signed metadata digest and an intact CRC',()=>{
 const f=fixture(),bad=Buffer.from(f.archive);
 bad[35]^=1;
 assert.throws(()=>readVerifiedValidationArchive(bad,digest(f.archive)));
 assert.throws(()=>readVerifiedValidationArchive(bad,digest(bad)));
 assert.throws(()=>readVerifiedValidationArchive(f.archive,'sha256:'+'0'.repeat(64)));
 assert.throws(()=>readVerifiedValidationArchive(f.archive,digest(f.archive),'result.json'));
});
test('zip filename, multi-entry metadata and oversized payloads fail closed',()=>{
 const f=fixture();
 for(const name of ['../validation.json','other.json','validation.json/']){
  const bytes=archive(name,{ok:true});
  assert.throws(()=>readVerifiedValidationArchive(bytes,digest(bytes)));
 }
 const extra=Buffer.from(f.archive);
 extra.writeUInt16LE(2,extra.length-22+8);
 assert.throws(()=>readVerifiedValidationArchive(extra,digest(extra)));
 const malformed=Buffer.from(f.archive);
 const e=malformed.length-22,cd=malformed.readUInt32LE(e+16);
 malformed.writeUInt32LE(999999,cd+24);
 assert.throws(()=>readVerifiedValidationArchive(malformed,digest(malformed)));
});
test('refuses artifacts from another run, repository, branch, digest or duplicate name',()=>{
 const f=fixture();
 for(const a of [
  {...f.artifact,id:0},{...f.artifact,expired:true},{...f.artifact,size_in_bytes:0},
  {...f.artifact,digest:'sha256:bad'},{...f.artifact,workflow_run:{...f.artifact.workflow_run,id:13}},
  {...f.artifact,workflow_run:{...f.artifact.workflow_run,repository_id:1}},
  {...f.artifact,workflow_run:{...f.artifact.workflow_run,head_sha:'e'.repeat(40)}},
  {...f.artifact,workflow_run:{...f.artifact.workflow_run,head_branch:'other'}}])
  assert.throws(()=>selectValidationArtifact(f.plan,f.runId,{total_count:1,artifacts:[a]}));
 assert.throws(()=>selectValidationArtifact(f.plan,f.runId,
  {total_count:2,artifacts:[f.artifact,f.artifact]}));
});
test('rejects wrong hosted actor, triggering actor, workflow path and attempt',()=>{
 const f=fixture();
 for(const patch of [{run_attempt:2},{path:'.github/workflows/remote-worker.yml'},
  {actor:{login:'someone'}},{triggering_actor:{login:'someone'}},
  {head_sha:'a'.repeat(40)},{display_title:'unrelated'},
  {head_repository:{id:1,full_name:'attacker/fork'}},{event:'push'}])
  assert.throws(()=>verifyIndependentRunMetadata(f.plan,f.runId,{...f.metadata,...patch}));
});
test('passing archive does not override workflow/job or receipt failures',()=>{
 const f=fixture();
 assert.throws(()=>verifyIndependentEvidence(f.plan,{...f,run:{...f.run,conclusion:'failure'}}));
 assert.throws(()=>verifyIndependentEvidence(f.plan,{...f,archive:archive('validation.json',{testCount:999})}));
 assert.throws(()=>verifyIndependentEvidence(f.plan,{...f,listing:{total_count:0,artifacts:[]}}));
});

test('collector verifies run metadata before archive retrieval and again after download',async()=>{
 const f=fixture();let runs=0,metas=0,lists=0,fetches=0;
 const result=await collectIndependentEvidence(f.plan,f.runId,{
  getRun:()=>{runs++;return f.run;},
  getMetadata:()=>{metas++;return f.metadata;},
  getListing:()=>{lists++;return f.listing;},
  getArchive:id=>{fetches++;assert.equal(id,f.artifact.id);return f.archive;}
 });
 assert.equal(result.state,'independent_validation_verified');
 assert.deepEqual([runs,metas,lists,fetches],[2,2,2,1]);
});
test('collector rejects artifact substitution and changed workflow state after download',async()=>{
 const f=fixture();let n=0;
 await assert.rejects(collectIndependentEvidence(f.plan,f.runId,{
  getRun:()=>f.run,getMetadata:()=>f.metadata,
  getListing:()=>++n===1?f.listing:{total_count:1,artifacts:[{...f.artifact,id:445}]},
  getArchive:()=>f.archive
 }));
 n=0;
 await assert.rejects(collectIndependentEvidence(f.plan,f.runId,{
  getRun:()=>f.run,
  getMetadata:()=>++n===1?f.metadata:{...f.metadata,actor:{login:'unexpected'}},
  getListing:()=>f.listing,getArchive:()=>f.archive
 }));
 let fetched=false;
 await assert.rejects(collectIndependentEvidence(f.plan,f.runId,{
  getRun:()=>f.run,getMetadata:()=>({...f.metadata,path:'unexpected'}),
  getListing:()=>f.listing,getArchive:()=>{fetched=true;return f.archive;}
 }));
 assert.equal(fetched,false);
});

test('rejects inconsistent ZIP local file headers despite intact archive sha256',()=>{
 const f=fixture();
 for(const mutate of [
  b=>b.writeUInt32LE(0xdeadbeef,14),
  b=>b.writeUInt32LE(b.readUInt32LE(18)+1,18),
  b=>b.writeUInt32LE(b.readUInt32LE(22)+1,22)
 ]){
  const bytes=Buffer.from(f.archive);
  mutate(bytes);
  assert.throws(()=>readVerifiedValidationArchive(bytes,digest(bytes)));
 }
});
test('accepts canonical ZIP data descriptors and rejects mismatched descriptor CRC',()=>{
 const f=fixture(),original=f.archive;
 const oldCd=original.readUInt32LE(original.length-22+16);
 const descriptor=Buffer.alloc(16);
 descriptor.writeUInt32LE(0x08074b50,0);
 descriptor.writeUInt32LE(original.readUInt32LE(oldCd+16),4);
 descriptor.writeUInt32LE(original.readUInt32LE(oldCd+20),8);
 descriptor.writeUInt32LE(original.readUInt32LE(oldCd+24),12);
 const zip=Buffer.concat([original.subarray(0,oldCd),descriptor,original.subarray(oldCd)]);
 const cd=oldCd+16,eocd=zip.length-22;
 zip.writeUInt16LE(8,6);
 zip.writeUInt32LE(0,14);
 zip.writeUInt32LE(0,18);
 zip.writeUInt32LE(0,22);
 zip.writeUInt16LE(8,cd+8);
 zip.writeUInt32LE(cd,eocd+16);
 assert.equal(readVerifiedValidationArchive(zip,digest(zip)).state,'independent_tests_passed');
 const bad=Buffer.from(zip);
 bad.writeUInt32LE(0,oldCd+4);
 assert.throws(()=>readVerifiedValidationArchive(bad,digest(bad)));
});
test('validation receipt ZIP rejects unindexed prefix bytes even with matching artifact digest',()=>{
 const f=fixture(),original=f.archive,e=original.length-22;
 const cd=original.readUInt32LE(e+16),prefix=Buffer.from('unindexed-prefix');
 const zip=Buffer.concat([prefix,original]);
 const newCd=cd+prefix.length,newE=zip.length-22;
 zip.writeUInt32LE(prefix.length,newCd+42);
 zip.writeUInt32LE(newCd,newE+16);
 assert.throws(()=>readVerifiedValidationArchive(zip,digest(zip)));
});
