import {createHash} from 'node:crypto';
import {inflateRawSync} from 'node:zlib';
import {verifyValidationReceipt} from './target-validation.mjs';

const reject=()=>{throw Error('Independent validation archive rejected');};
const positive=x=>Number.isSafeInteger(x)&&x>0;
const digest=x=>typeof x==='string'&&/^sha256:[a-f0-9]{64}$/.test(x);
const worker='parsfilo/oc-worker',workerId=1498154603;

// A validation artifact belongs to one completed workflow attempt, not
// merely to a file with a matching name. Other artifacts cannot substitute.
export function selectValidationArtifact(plan,runId,listing){
 if(!positive(runId)||runId===plan?.modelRunId||!listing||
    !Number.isSafeInteger(listing.total_count)||listing.total_count<1||listing.total_count>100||
    !Array.isArray(listing.artifacts)||listing.artifacts.length!==listing.total_count)reject();
 const matches=listing.artifacts.filter(a=>a?.name==='independent-validation-'+runId);
 if(matches.length!==1)reject();
 const a=matches[0],r=a.workflow_run;
 if(!positive(a.id)||!positive(a.size_in_bytes)||a.size_in_bytes>1048576||
    !digest(a.digest)||a.expired!==false||
    r?.id!==runId||r.repository_id!==workerId||r.head_repository_id!==workerId||
    r.head_sha!==plan.independentRun?.workflowSha||r.head_branch!=='main')reject();
 return {id:a.id,name:a.name,size:a.size_in_bytes,digest:a.digest};
}

export function verifyIndependentRunMetadata(plan,runId,metadata){
 if(!positive(runId)||runId===plan?.modelRunId||
    metadata?.id!==runId||metadata.run_attempt!==1||metadata.event!=='workflow_dispatch'||
    metadata.status!=='completed'||metadata.conclusion!=='success'||
    metadata.repository?.id!==workerId||metadata.repository?.full_name!==worker||
    metadata.head_repository?.id!==workerId||metadata.head_repository?.full_name!==worker||
    metadata.actor?.login!=='parsfilo'||metadata.triggering_actor?.login!=='parsfilo'||
    metadata.path!=='.github/workflows/independent-target-validation.yml'||
    metadata.head_branch!=='main'||metadata.head_sha!==plan?.independentRun?.workflowSha||
    metadata.display_title!=='Independent validation '+plan.independentRun?.key)reject();
 return true;
}

const crc32=bytes=>{
 let c=0xffffffff;
 for(const b of bytes){
  c^=b;
  for(let i=0;i<8;i++)c=(c&1)?(c>>>1)^0xedb88320:c>>>1;
 }
 return (c^0xffffffff)>>>0;
};

// Only an exact single-file GitHub artifact ZIP is accepted. No extraction,
// filesystem writes, filenames from the archive, symlinks or ZIP64.
export function readVerifiedValidationArchive(archive,expectedDigest,expectedFilename='validation.json'){
 if(!Buffer.isBuffer(archive)||archive.length<52||archive.length>1048576||!digest(expectedDigest)||
    createHash('sha256').update(archive).digest('hex')!==expectedDigest.slice(7)||
    !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}\.json$/.test(expectedFilename))reject();
 const n=archive.length,e=n-22;
 if(archive.readUInt32LE(e)!==0x06054b50||archive.readUInt16LE(e+4)!==0||
    archive.readUInt16LE(e+6)!==0||archive.readUInt16LE(e+8)!==1||
    archive.readUInt16LE(e+10)!==1||archive.readUInt16LE(e+20)!==0)reject();
 const cdSize=archive.readUInt32LE(e+12),cd=archive.readUInt32LE(e+16);
 if(cd+cdSize!==e||cdSize<46||archive.readUInt32LE(cd)!==0x02014b50)reject();
 const flags=archive.readUInt16LE(cd+8),method=archive.readUInt16LE(cd+10);
 const crc=archive.readUInt32LE(cd+16),compressed=archive.readUInt32LE(cd+20);
 const size=archive.readUInt32LE(cd+24),nameLength=archive.readUInt16LE(cd+28);
 const extra=archive.readUInt16LE(cd+30),comment=archive.readUInt16LE(cd+32);
 const local=archive.readUInt32LE(cd+42);
 const mode=archive.readUInt32LE(cd+38)>>>16;
 if((flags&~0x808)!==0||![0,8].includes(method)||size>65536||compressed>131072||
    (mode&0xf000)===0xa000||local!==0||nameLength<1||
    cd+46+nameLength+extra+comment!==e||
    archive.subarray(cd+46,cd+46+nameLength).toString('utf8')!==expectedFilename)reject();
 if(local+30>cd||archive.readUInt32LE(local)!==0x04034b50||
    archive.readUInt16LE(local+6)!==flags||archive.readUInt16LE(local+8)!==method)reject();
 const localNameLength=archive.readUInt16LE(local+26),localExtra=archive.readUInt16LE(local+28);
 const start=local+30+localNameLength+localExtra;
 if(start>cd||start+compressed>cd||
    archive.subarray(local+30,local+30+localNameLength).toString('utf8')!==expectedFilename)reject();
 // ZIP uses duplicate local and central metadata. An integrity-verified
 // archive must still be internally canonical: don't accept conflicting
 // local CRC/sizes or arbitrary bytes inserted before the central directory.
 const localCrc=archive.readUInt32LE(local+14);
 const localCompressed=archive.readUInt32LE(local+18);
 const localSize=archive.readUInt32LE(local+22);
 const endOfData=start+compressed;
 if(!(flags&8)){
  if(localCrc!==crc||localCompressed!==compressed||localSize!==size||
     endOfData!==cd)reject();
 }else{
  // A data descriptor may carry the lengths after the compressed stream.
  // Zero local placeholders are valid in that case; other mismatches are not.
  if(![0,crc].includes(localCrc)||![0,compressed].includes(localCompressed)||
     ![0,size].includes(localSize))reject();
  const descriptorSize=cd-endOfData;
  if(descriptorSize!==12&&descriptorSize!==16)reject();
  if(descriptorSize===16&&archive.readUInt32LE(endOfData)!==0x08074b50)reject();
  const descriptor=endOfData+(descriptorSize===16?4:0);
  if(archive.readUInt32LE(descriptor)!==crc||
     archive.readUInt32LE(descriptor+4)!==compressed||
     archive.readUInt32LE(descriptor+8)!==size)reject();
 }
 let bytes;
 try{
  bytes=method===0?archive.subarray(start,start+compressed):
   inflateRawSync(archive.subarray(start,start+compressed),{maxOutputLength:65537});
 }catch{reject();}
 if(bytes.length!==size||crc32(bytes)!==crc)reject();
 let data;
 try{data=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}
 catch{reject();}
 if(!data||typeof data!=='object'||Array.isArray(data))reject();
 return data;
}

// The caller must fetch all four observations independently, compare
// before and after, and retain the trusted plan rather than model metadata.
export function verifyIndependentEvidence(plan,{runId,run,metadata,listing,archive}){
 verifyIndependentRunMetadata(plan,runId,metadata);
 const artifact=selectValidationArtifact(plan,runId,listing);
 if(!Buffer.isBuffer(archive)||archive.length!==artifact.size)reject();
 const receipt=readVerifiedValidationArchive(archive,artifact.digest);
 const verdict=verifyValidationReceipt(plan,{expectedRunId:runId,run,receipt});
 return {...verdict,artifactId:artifact.id,archiveSha256:artifact.digest,publishable:false};
}

// Caller-supplied readers are read-only GitHub operations. Reobserve run
// metadata and artifact identity after fetching bytes. This never dispatches,
// publishes a patch, or authorizes a PR write.
export async function collectIndependentEvidence(plan,runId,{
 getRun,getMetadata,getListing,getArchive
}){
 if(![getRun,getMetadata,getListing,getArchive].every(f=>typeof f==='function'))reject();
 const beforeRun=await getRun(runId);
 const beforeMeta=await getMetadata(runId);
 const beforeList=await getListing(runId);
 verifyIndependentRunMetadata(plan,runId,beforeMeta);
 const selected=selectValidationArtifact(plan,runId,beforeList);
 if(beforeRun?.databaseId!==runId||beforeRun.status!=='completed'||beforeRun.conclusion!=='success')reject();
 const archive=await getArchive(selected.id);
 if(!Buffer.isBuffer(archive)||archive.length!==selected.size)reject();
 const afterRun=await getRun(runId);
 const afterMeta=await getMetadata(runId);
 const afterList=await getListing(runId);
 verifyIndependentRunMetadata(plan,runId,afterMeta);
 const fresh=selectValidationArtifact(plan,runId,afterList);
 if(JSON.stringify(selected)!==JSON.stringify(fresh)||
    beforeRun?.databaseId!==afterRun?.databaseId||
    beforeRun?.attempt!==afterRun?.attempt||
    beforeRun?.headSha!==afterRun?.headSha||
    beforeRun?.conclusion!==afterRun?.conclusion)reject();
 return verifyIndependentEvidence(plan,{runId,run:afterRun,metadata:afterMeta,
  listing:afterList,archive});
}
