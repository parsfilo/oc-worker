import {createHash} from 'node:crypto';
import {inflateRawSync} from 'node:zlib';
import {verifyArtifact,verifyTargetRun} from './target-candidate.mjs';

const reject=()=>{throw Error('Model artifact rejected');};
const digest=x=>typeof x==='string'&&/^sha256:[a-f0-9]{64}$/.test(x);
const positive=x=>Number.isSafeInteger(x)&&x>0;
const worker='parsfilo/oc-worker',workerId=1498154603;
const permitted=new Set(['result.json','patch.diff','profile-check.json','events.jsonl']);
const crc32=b=>{
 let c=0xffffffff;
 for(const n of b){c^=n;for(let i=0;i<8;i++)c=(c&1)?(c>>>1)^0xedb88320:c>>>1;}
 return (c^0xffffffff)>>>0;
};
function unpack(zip,expected){
 if(!Buffer.isBuffer(zip)||zip.length<52||zip.length>4194304||!digest(expected)||
    createHash('sha256').update(zip).digest('hex')!==expected.slice(7))reject();
 const end=zip.length-22;
 if(zip.readUInt32LE(end)!==0x06054b50||zip.readUInt16LE(end+4)!==0||
    zip.readUInt16LE(end+6)!==0||zip.readUInt16LE(end+20)!==0)reject();
 const n=zip.readUInt16LE(end+8),total=zip.readUInt16LE(end+10);
 const size=zip.readUInt32LE(end+12),offset=zip.readUInt32LE(end+16);
 if(n!==total||n<2||n>4||offset+size!==end)reject();
 const names=new Map(),ranges=[];let index=offset,uncompressed=0;
 for(let i=0;i<n;i++){
  if(index+46>end||zip.readUInt32LE(index)!==0x02014b50)reject();
  const flags=zip.readUInt16LE(index+8),method=zip.readUInt16LE(index+10);
  const crc=zip.readUInt32LE(index+16),compressed=zip.readUInt32LE(index+20);
  const len=zip.readUInt32LE(index+24),nameLen=zip.readUInt16LE(index+28);
  const extra=zip.readUInt16LE(index+30),comment=zip.readUInt16LE(index+32);
  const mode=zip.readUInt32LE(index+38)>>>16,local=zip.readUInt32LE(index+42);
  const max=4194304;
  if((flags&~0x808)!==0||![0,8].includes(method)||compressed>max||len>2097152||
    !nameLen||index+46+nameLen+extra+comment>end||local>=offset||
    (mode&0xf000)===0xa000)reject();
  const name=zip.subarray(index+46,index+46+nameLen).toString('utf8');
  if(!permitted.has(name)||names.has(name)||local+30>offset||zip.readUInt32LE(local)!==0x04034b50||
    zip.readUInt16LE(local+6)!==flags||zip.readUInt16LE(local+8)!==method)reject();
  const lName=zip.readUInt16LE(local+26),lExtra=zip.readUInt16LE(local+28);
  const dataStart=local+30+lName+lExtra;
  if(dataStart>offset||dataStart+compressed>offset||
    zip.subarray(local+30,local+30+lName).toString('utf8')!==name)reject();
  // CRC/length metadata appears twice in ZIP archives. Both copies must
  // agree, even when the artifact's external SHA256 happens to be correct.
  const localCrc=zip.readUInt32LE(local+14);
  const localCompressed=zip.readUInt32LE(local+18);
  const localSize=zip.readUInt32LE(local+22);
  let endOfEntry=dataStart+compressed;
  if(!(flags&8)){
   if(localCrc!==crc||localCompressed!==compressed||localSize!==len)reject();
  }else{
   // Standard ZIP data descriptors follow the compressed payload.
   // Accept their optional signature but no hidden/padding bytes.
   if(![0,crc].includes(localCrc)||![0,compressed].includes(localCompressed)||
      ![0,len].includes(localSize)||endOfEntry+12>offset)reject();
   const signed=zip.readUInt32LE(endOfEntry)===0x08074b50;
   const descriptor=endOfEntry+(signed?4:0);
   if(descriptor+12>offset||zip.readUInt32LE(descriptor)!==crc||
      zip.readUInt32LE(descriptor+4)!==compressed||
      zip.readUInt32LE(descriptor+8)!==len)reject();
   endOfEntry=descriptor+12;
  }
  ranges.push({start:local,end:endOfEntry});
  let raw;
  try{raw=method===0?zip.subarray(dataStart,dataStart+compressed):
   inflateRawSync(zip.subarray(dataStart,dataStart+compressed),{maxOutputLength:len+1});}
  catch{reject();}
  uncompressed+=raw.length;
  if(raw.length!==len||uncompressed>4194304||crc32(raw)!==crc)reject();
  if((name==='result.json'&&len>65536)||(name==='patch.diff'&&(len===0||len>2097152)))reject();
  names.set(name,raw);
  index+=46+nameLen+extra+comment;
 }
 if(index!==end||!names.has('result.json')||!names.has('patch.diff'))reject();
 ranges.sort((a,b)=>a.start-b.start);
 let cursor=0;
 for(const range of ranges){
  // Prevent overlapping duplicate locals, unused ZIP entries and hidden
  // payloads between model-generated patch/receipt files.
  if(range.start!==cursor||range.end<=range.start||range.end>offset)reject();
  cursor=range.end;
 }
 if(cursor!==offset)reject();
 return names;
}
export function selectModelArtifact(a,listing){
 const id=a.dispatch.runId;
 if(!listing||!Number.isSafeInteger(listing.total_count)||listing.total_count>100||
   !Array.isArray(listing.artifacts)||listing.artifacts.length!==listing.total_count)reject();
 const found=listing.artifacts.filter(x=>x?.name==='worker-result-'+id);
 if(found.length!==1)reject();
 const x=found[0],w=x.workflow_run;
 if(!positive(x.id)||!positive(x.size_in_bytes)||x.size_in_bytes>4194304||
    x.expired!==false||!digest(x.digest)||w?.id!==id||
    w.repository_id!==workerId||w.head_repository_id!==workerId||
    w.head_branch!=='main'||w.head_sha!==a.dispatch.workflowSha)reject();
 return {id:x.id,size:x.size_in_bytes,digest:x.digest};
}
export function verifyModelRunMetadata(a,metadata){
 const d=a?.dispatch;
 if(!d||metadata?.id!==d.runId||metadata.run_attempt!==1||
    metadata.event!=='workflow_dispatch'||!['success','failure'].includes(metadata.conclusion)||
    metadata.status!=='completed'||metadata.repository?.id!==workerId||
    metadata.repository?.full_name!==worker||metadata.head_repository?.id!==workerId||
    metadata.head_repository?.full_name!==worker||metadata.actor?.login!=='parsfilo'||
    metadata.triggering_actor?.login!=='parsfilo'||metadata.path!=='.github/workflows/remote-worker.yml'||
    metadata.head_branch!=='main'||metadata.head_sha!==d.workflowSha||
    metadata.display_title!=='Remote worker '+d.key)reject();
 return true;
}
export function verifyModelArchive(a,{run,metadata,listing,archive}){
 verifyTargetRun(a,run);
 verifyModelRunMetadata(a,metadata);
 const selected=selectModelArtifact(a,listing);
 if(!Buffer.isBuffer(archive)||archive.length!==selected.size)reject();
 const files=unpack(archive,selected.digest);
 let receipt;
 try{receipt=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(files.get('result.json')));}
 catch{reject();}
 const patch=files.get('patch.diff');
 verifyArtifact(a,run,receipt,patch);
 return {patch,receipt,artifactId:selected.id,archiveSha256:selected.digest};
}
// Caller-supplied readers must be trusted, read-only GitHub observations.
// Compare the exact artifact identity before and after downloading bytes.
// No extraction, checkout, publication, or token-bearing target execution.
export async function collectVerifiedModelEvidence(a,{getRun,getMetadata,getListing,getArchive}){
 if(![getRun,getMetadata,getListing,getArchive].every(x=>typeof x==='function'))reject();
 const id=a?.dispatch?.runId;
 if(!positive(id))reject();
 const beforeRun=await getRun(id);
 const beforeMeta=await getMetadata(id);
 const beforeList=await getListing(id);
 verifyTargetRun(a,beforeRun);
 verifyModelRunMetadata(a,beforeMeta);
 const selected=selectModelArtifact(a,beforeList);
 const archive=await getArchive(selected.id);
 if(!Buffer.isBuffer(archive)||archive.length!==selected.size)reject();
 const afterRun=await getRun(id);
 const afterMeta=await getMetadata(id);
 const afterList=await getListing(id);
 verifyTargetRun(a,afterRun);
 verifyModelRunMetadata(a,afterMeta);
 const fresh=selectModelArtifact(a,afterList);
 if(JSON.stringify(fresh)!==JSON.stringify(selected)||
    beforeRun.databaseId!==afterRun.databaseId||
    beforeRun.headSha!==afterRun.headSha||
    beforeRun.attempt!==afterRun.attempt||
    beforeRun.conclusion!==afterRun.conclusion||
    beforeRun.displayTitle!==afterRun.displayTitle)reject();
 return {...verifyModelArchive(a,{run:afterRun,metadata:afterMeta,listing:afterList,archive}),run:afterRun};
}
