import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {deflateRawSync} from 'node:zlib';
import {verifyModelArchive,verifyModelRunMetadata,collectVerifiedModelEvidence} from '../src/model-run-artifact.mjs';
const sha=b=>createHash('sha256').update(b).digest('hex');
const crc32=b=>{
 let c=0xffffffff;for(const x of b){c^=x;for(let i=0;i<8;i++)c=(c&1)?(c>>>1)^0xedb88320:c>>>1;}
 return (c^0xffffffff)>>>0;
};
function zipEntries(files){
 let base=0;
 const records=[],central=[];
 for(const [name,b] of Object.entries(files)){
  const raw=Buffer.isBuffer(b)?b:Buffer.from(b),z=deflateRawSync(raw),n=Buffer.from(name);
  const lh=Buffer.alloc(30);lh.writeUInt32LE(0x04034b50,0);lh.writeUInt16LE(20,4);
  lh.writeUInt16LE(8,8);lh.writeUInt32LE(crc32(raw),14);
  lh.writeUInt32LE(z.length,18);lh.writeUInt32LE(raw.length,22);lh.writeUInt16LE(n.length,26);
  records.push(lh,n,z);
  const h=Buffer.alloc(46);h.writeUInt32LE(0x02014b50,0);h.writeUInt16LE(20,4);
  h.writeUInt16LE(20,6);h.writeUInt16LE(8,10);h.writeUInt32LE(crc32(raw),16);
  h.writeUInt32LE(z.length,20);h.writeUInt32LE(raw.length,24);h.writeUInt16LE(n.length,28);
  h.writeUInt32LE(base,42);central.push(h,n);
  base+=30+n.length+z.length;
 }
 const b=Buffer.concat(central),e=Buffer.alloc(22);e.writeUInt32LE(0x06054b50,0);
 e.writeUInt16LE(Object.keys(files).length,8);e.writeUInt16LE(Object.keys(files).length,10);
 e.writeUInt32LE(b.length,12);e.writeUInt32LE(base,16);
 return Buffer.concat([...records,b,e]);
}
function fixture(){
 const head='a'.repeat(40),workflow='b'.repeat(40),patch=Buffer.from(
 'diff --git a/src/a.ts b/src/a.ts\nindex 1234567..abcdef0 100644\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n');
 const authorization={version:1,scope:{repository:'oaslananka/example',repositoryId:123,
  account:'oaslananka',number:42,headSha:head,baseBranch:'main',paths:['src/a.ts'],
  sonar:null,codacy:true},baseSha:'c'.repeat(40),headBranch:'fix/quality',
  validationPolicy:'npm-ci-test',dispatch:{runId:55,workflowSha:workflow,key:'repair-'+'d'.repeat(32)}};
 const receipt={version:1,mode:'task',profile:'developer',repository:'oaslananka/example',
  sha:head,patchAvailable:true,modelExecuted:true,modelOutcome:'succeeded',
  validation:'passed',status:'succeeded',patchSha256:sha(patch)};
 const archive=zipEntries({'result.json':JSON.stringify(receipt),'patch.diff':patch,
  'profile-check.json':'{}'});
 const run={databaseId:55,workflowName:'Remote worker',event:'workflow_dispatch',headSha:workflow,
  displayTitle:'Remote worker '+authorization.dispatch.key,attempt:1,status:'completed',
  conclusion:'success',url:'https://github.com/parsfilo/oc-worker/actions/runs/55',
  jobs:[{name:'worker',status:'completed',conclusion:'success'}]};
 const metadata={id:55,run_attempt:1,event:'workflow_dispatch',status:'completed',
  conclusion:'success',repository:{id:1498154603,full_name:'parsfilo/oc-worker'},
  head_repository:{id:1498154603,full_name:'parsfilo/oc-worker'},actor:{login:'parsfilo'},
  triggering_actor:{login:'parsfilo'},path:'.github/workflows/remote-worker.yml',
  head_branch:'main',head_sha:workflow,display_title:run.displayTitle};
 const artifact={id:123,expired:false,size_in_bytes:archive.length,
  name:'worker-result-55',digest:'sha256:'+sha(archive),workflow_run:{
  id:55,repository_id:1498154603,head_repository_id:1498154603,
  head_branch:'main',head_sha:workflow}};
 const listing={total_count:1,artifacts:[artifact]};
 return {authorization,run,metadata,listing,archive,receipt,patch,artifact};
}
test('strict model artifact binds first-party run, exact bytes, receipt and approved patch hash',()=>{
 const f=fixture();
 const result=verifyModelArchive(f.authorization,f);
 assert.deepEqual(result.patch,f.patch);
 assert.equal(result.artifactId,123);
 assert.equal(result.archiveSha256,f.artifact.digest);
});
test('tampered ZIP and digest fail before patch can be trusted',()=>{
 const f=fixture(),bad=Buffer.from(f.archive);
 bad[40]^=2;
 assert.throws(()=>verifyModelArchive(f.authorization,{...f,archive:bad}));
 const artifact={...f.artifact,digest:'sha256:'+'0'.repeat(64)};
 assert.throws(()=>verifyModelArchive(f.authorization,{...f,listing:{total_count:1,artifacts:[artifact]}}));
});
test('rejects absent patch, traversal, extra unknown files and deceptive duplicate artifacts',()=>{
 const f=fixture();
 for(const entries of [
  {'result.json':JSON.stringify(f.receipt),'profile-check.json':'{}'},
  {'result.json':JSON.stringify(f.receipt),'../patch.diff':f.patch},
  {'result.json':JSON.stringify(f.receipt),'patch.diff':f.patch,'secret.txt':'bad'}]){
  const archive=zipEntries(entries),a={...f.artifact,size_in_bytes:archive.length,digest:'sha256:'+sha(archive)};
  assert.throws(()=>verifyModelArchive(f.authorization,{...f,archive,listing:{total_count:1,artifacts:[a]}}));
 }
 assert.throws(()=>verifyModelArchive(f.authorization,{...f,listing:{total_count:2,artifacts:[f.artifact,f.artifact]}}));
});
test('rejects incorrect model run identity and fake successful model invocation',()=>{
 const f=fixture();
 for(const bad of [
  {actor:{login:'someone'}},{triggering_actor:{login:'someone'}},
  {path:'.github/workflows/other.yml'},{head_sha:'f'.repeat(40)},{run_attempt:2}
 ])assert.throws(()=>verifyModelRunMetadata(f.authorization,{...f.metadata,...bad}));
 const receipt={...f.receipt,modelExecuted:false};
 const archive=zipEntries({'result.json':JSON.stringify(receipt),'patch.diff':f.patch});
 const a={...f.artifact,size_in_bytes:archive.length,digest:'sha256:'+sha(archive)};
 assert.throws(()=>verifyModelArchive(f.authorization,{...f,archive,listing:{total_count:1,artifacts:[a]}}));
});

test('collector rechecks exact first-party model artifact and SHA256 before returning patch bytes',async()=>{
 const f=fixture(),calls=[];
 const adapters={
  getRun:async id=>{calls.push('run:'+id);return f.run;},
  getMetadata:async id=>{calls.push('metadata:'+id);return f.metadata;},
  getListing:async id=>{calls.push('listing:'+id);return f.listing;},
  getArchive:async id=>{calls.push('archive:'+id);return f.archive;}
 };
 const out=await collectVerifiedModelEvidence(f.authorization,adapters);
 assert.deepEqual(out.patch,f.patch);
 assert.equal(out.receipt.status,'succeeded');
 assert.equal(out.run.databaseId,f.authorization.dispatch.runId);
 assert.deepEqual(calls,[
  'run:55','metadata:55','listing:55','archive:123',
  'run:55','metadata:55','listing:55'
 ]);
});
test('collector fails closed on artifact replacement, model identity drift or invalid ZIP',async()=>{
 const f=fixture(),adapters={
  getRun:()=>f.run,getMetadata:()=>f.metadata,
  getListing:()=>f.listing,getArchive:()=>f.archive
 };
 let count=0;
 await assert.rejects(collectVerifiedModelEvidence(f.authorization,{...adapters,getListing:()=>{
  const n=++count;
  if(n===1)return f.listing;
  return {total_count:1,artifacts:[{...f.artifact,id:f.artifact.id+1}]};
 }}));
 count=0;
 await assert.rejects(collectVerifiedModelEvidence(f.authorization,{...adapters,getRun:()=>{
  const n=++count;
  return n===1?f.run:{...f.run,headSha:'0'.repeat(40)};
 }}));
 await assert.rejects(collectVerifiedModelEvidence(f.authorization,{...adapters,
  getArchive:()=>Buffer.from('not-a-zip')}));
 await assert.rejects(collectVerifiedModelEvidence(f.authorization,{...adapters,
  getMetadata:()=>({...f.metadata,actor:{login:'unapproved'}})}));
 await assert.rejects(collectVerifiedModelEvidence(f.authorization,{...adapters,getArchive:null}));
});

test('model patch archive rejects contradictory local ZIP header fields even when its SHA256 is updated',()=>{
 const f=fixture();
 const lastCentral=f.archive.readUInt32LE(f.archive.length-22+16);
 const localCrc=14,localCompressed=18,localSize=22;
 for(const [offset,changed] of [[localCrc,0x11111111],[localCompressed,1],[localSize,1]]){
  const b=Buffer.from(f.archive);
  b.writeUInt32LE(changed,offset);
  const artifact={...f.artifact,size_in_bytes:b.length,digest:'sha256:'+sha(b)};
  assert.throws(()=>verifyModelArchive(f.authorization,{
   ...f,archive:b,listing:{total_count:1,artifacts:[artifact]}
  }));
 }
});
test('model patch archive rejects unindexed padding before central ZIP records',()=>{
 const f=fixture(),end=f.archive.length-22,oldCd=f.archive.readUInt32LE(end+16);
 const prefix=Buffer.from('unindexed');
 const b=Buffer.concat([f.archive.subarray(0,oldCd),prefix,f.archive.subarray(oldCd)]);
 b.writeUInt32LE(oldCd+prefix.length,b.length-22+16);
 const artifact={...f.artifact,size_in_bytes:b.length,digest:'sha256:'+sha(b)};
 assert.throws(()=>verifyModelArchive(f.authorization,{
  ...f,archive:b,listing:{total_count:1,artifacts:[artifact]}
 }));
});

function zipWithSignedDataDescriptors(original){
 const e=original.length-22,cd=original.readUInt32LE(e+16);
 const entries=original.readUInt16LE(e+10);
 let at=cd,localOffset=0;
 const localChunks=[],centralChunks=[];
 for(let n=0;n<entries;n++){
  const nameLength=original.readUInt16LE(at+28),extra=original.readUInt16LE(at+30),
   comment=original.readUInt16LE(at+32),size=46+nameLength+extra+comment;
  const central=Buffer.from(original.subarray(at,at+size));
  const oldLocal=central.readUInt32LE(42);
  const lName=original.readUInt16LE(oldLocal+26),lExtra=original.readUInt16LE(oldLocal+28);
  const payloadStart=oldLocal+30+lName+lExtra,compressed=central.readUInt32LE(20);
  const local=Buffer.from(original.subarray(oldLocal,payloadStart));
  const bytes=original.subarray(payloadStart,payloadStart+compressed);
  local.writeUInt16LE(8,6);
  local.writeUInt32LE(0,14);local.writeUInt32LE(0,18);local.writeUInt32LE(0,22);
  const descriptor=Buffer.alloc(16);
  descriptor.writeUInt32LE(0x08074b50,0);
  descriptor.writeUInt32LE(central.readUInt32LE(16),4);
  descriptor.writeUInt32LE(compressed,8);
  descriptor.writeUInt32LE(central.readUInt32LE(24),12);
  central.writeUInt16LE(8,8);
  central.writeUInt32LE(localOffset,42);
  localChunks.push(local,bytes,descriptor);
  centralChunks.push(central);
  localOffset+=local.length+bytes.length+descriptor.length;
  at+=size;
 }
 assert.equal(at,e);
 const end=Buffer.from(original.subarray(e));
 end.writeUInt32LE(localOffset,16);
 return Buffer.concat([...localChunks,...centralChunks,end]);
}
test('realistic multi-entry model ZIP with signed data descriptors remains accepted',()=>{
 const f=fixture();
 const archive=zipWithSignedDataDescriptors(f.archive);
 const a={...f.artifact,size_in_bytes:archive.length,digest:'sha256:'+sha(archive)};
 const verified=verifyModelArchive(f.authorization,{...f,archive,
  listing:{total_count:1,artifacts:[a]}});
 assert.deepEqual(verified.patch,f.patch);
 const cd=archive.readUInt32LE(archive.length-22+16);
 const first=Buffer.from(archive);
 const localName=first.readUInt16LE(26),extra=first.readUInt16LE(28);
 const payload=30+localName+extra,compressed=first.readUInt32LE(cd+20);
 first.writeUInt32LE(0,payload+compressed+4);
 const bad={...a,digest:'sha256:'+sha(first)};
 assert.throws(()=>verifyModelArchive(f.authorization,{...f,archive:first,
  listing:{total_count:1,artifacts:[bad]}}));
});
