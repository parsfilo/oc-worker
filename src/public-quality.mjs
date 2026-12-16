import {validateScope,normalizeCodacy,normalizeSonar,aggregateSonar} from './target-quality.mjs';
const sha=x=>typeof x==='string'&&/^[a-f0-9]{40}$/.test(x);
const safe=x=>typeof x==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(x);
const fail=()=>{throw Error('Public quality query rejected');};
const unverified=reason=>({state:'unverified',reason,findings:[]});
const exact=(o,keys)=>o&&typeof o==='object'&&!Array.isArray(o)&&Object.keys(o).length===keys.length&&keys.every(k=>Object.hasOwn(o,k));
const timestamp=x=>typeof x==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(x)&&Number.isFinite(Date.parse(x));
export function validateEnvelope(v,now=Date.now()){
 if(!exact(v,['version','scope','baseSha','issuedAt','expiresAt','findings'])||v.version!==1||!sha(v.baseSha)||
 !timestamp(v.issuedAt)||!timestamp(v.expiresAt)||Date.parse(v.issuedAt)>now+30000||
 Date.parse(v.expiresAt)<=now||Date.parse(v.expiresAt)<=Date.parse(v.issuedAt)||
 Date.parse(v.expiresAt)-Date.parse(v.issuedAt)>1200000||!Array.isArray(v.findings)||v.findings.length>8)fail();
 const s=validateScope(v.scope);
 if(!['oaslananka','parsfilo'].includes(s.account)||(!s.sonar&&!s.codacy)||s.sonar==='discover'&&s.codacy===false)fail();
 const seen=new Set();
 for(const f of v.findings){
  if(!exact(f,['provider','project','id','path','rule'])||!['sonar','codacy'].includes(f.provider)||
  !s[f.provider]||!safe(f.id)||!safe(f.rule)||!s.paths.includes(f.path)||
  !(f.project===''||f.provider==='sonar'&&safe(f.project)))fail();
  const key=JSON.stringify(f);if(seen.has(key))fail();seen.add(key);
 }
 return v;
}
export function encodeEnvelope(v,now=Date.now()){
 validateEnvelope(v,now);const encoded=Buffer.from(JSON.stringify(v)).toString('base64url');
 if(encoded.length>8192)fail();return encoded;
}
export function decodeEnvelope(encoded,now=Date.now()){
 if(typeof encoded!=='string'||encoded.length>8192||!/^[A-Za-z0-9_-]+$/.test(encoded))fail();
 const b=Buffer.from(encoded,'base64url');if(b.toString('base64url')!==encoded)fail();
 return validateEnvelope(JSON.parse(b.toString('utf8')),now);
}
export function buildEnvelope(scope,evidence,paths,now=Date.now()){
 const s=validateScope(scope);
 let sonar=s.sonar;
 if(sonar==='discover'&&Array.isArray(evidence.providers.sonar?.projects)&&evidence.providers.sonar.projects.length)
  sonar=evidence.providers.sonar.projects.map(p=>({project:p.project,organization:p.organization,root:p.root}));
 const findings=[];
 for(const provider of ['sonar','codacy']){
  const result=evidence.providers[provider];
  if(result?.state==='verified'&&result.gate==='fail')for(const f of result.findings)
   findings.push({provider,project:f.project??'',id:f.id,path:f.path,rule:f.rule});
 }
 return encodeEnvelope({version:1,scope:{...s,sonar,paths},baseSha:evidence.baseSha,
  issuedAt:new Date(now).toISOString(),expiresAt:new Date(now+1200000).toISOString(),findings},now);
}
const allowedReadFailures=new Set(['http_401','http_403','http_404','http_429','http_4xx','http_5xx','http_other','network','response_size','response_json','revision_changed','deadline']);
class PublicReadError extends Error{
 constructor(code){super('Public quality evidence unavailable');this.code=allowedReadFailures.has(code)?code:'network';}
}
export function publicFailureReason(error,fallback){
 return error instanceof PublicReadError&&allowedReadFailures.has(error.code)?error.code:fallback;
}
const origins=new Set(['https://api.github.com','https://api.codacy.com','https://sonarcloud.io']);
export async function boundedGet(url,{fetcher=fetch,signal=AbortSignal.timeout(10000)}={}){
 const u=new URL(url);
 if(!origins.has(u.origin)||u.username||u.password||u.hash)fail();
 let response;
 try{response=await fetcher(u,{method:'GET',redirect:'error',credentials:'omit',signal,
  headers:{accept:'application/json','user-agent':'oc-worker-public-quality'}});}
 catch{throw new PublicReadError(signal.aborted?'deadline':'network');}
 if(!response.ok||!response.body){
  const status=response.status;
  throw new PublicReadError([401,403,404,429].includes(status)?'http_'+status:
   status>=400&&status<500?'http_4xx':status>=500&&status<600?'http_5xx':'http_other');
 }
 const reader=response.body.getReader();let size=0;const chunks=[];
 try{
  for(;;){const {done,value}=await reader.read();if(done)break;size+=value.length;
   if(size>2*1024*1024){await reader.cancel();throw new PublicReadError('response_size');}chunks.push(value);}
 }finally{reader.releaseLock();}
 try{return JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{throw new PublicReadError('response_json');}
}
function samePublicPr(p,v){
 const s=v.scope;
 return p?.number===s.number&&p.state==='open'&&p.head?.sha===s.headSha&&p.base?.sha===v.baseSha&&
 p.base?.ref===s.baseBranch&&p.head?.repo?.id===s.repositoryId&&p.base?.repo?.id===s.repositoryId&&
 p.head.repo.full_name===s.repository&&p.base.repo.full_name===s.repository&&
 p.head.repo.private===false&&p.base.repo.private===false&&typeof p.head.ref==='string';
}
function restrict(v,provider,result){
 if(result.state!=='verified')return result;
 for(const f of result.findings){
  if(!v.findings.some(a=>a.provider===provider&&a.project===(f.project??'')&&a.id===f.id&&a.path===f.path&&a.rule===f.rule))
   return unverified('finding_scope_changed');
 }
 return result;
}
function page(p){
 if(p?.analyzed!==true||!Array.isArray(p.data)||p.data.length>100||p.pagination?.cursor||
 !Number.isSafeInteger(p.pagination?.total)||p.pagination.total!==p.data.length)fail();
 return p.data;
}
export async function queryPublicQuality(envelope,{get=boundedGet,now=Date.now()}={}){
 const v=validateEnvelope(envelope,now),s=v.scope;
 const deadline=AbortSignal.timeout(45000);let calls=0;
 const read=async url=>{if(++calls>35||deadline.aborted)fail();return get(url,{signal:AbortSignal.any([deadline,AbortSignal.timeout(10000)])});};
 const gh='https://api.github.com/repos/'+s.repository;
 const pr=await read(gh+'/pulls/'+s.number);
 if(!samePublicPr(pr,v))throw new PublicReadError('revision_changed');
 const result={version:1,repository:s.repository,repositoryId:s.repositoryId,number:s.number,headSha:s.headSha,baseSha:v.baseSha,providers:{}};
 if(s.codacy){
  try{
   const endpoint='https://api.codacy.com/api/v3/analysis/organizations/gh/'+s.account+'/repositories/'+s.repository.split('/')[1]+'/pull-requests/'+s.number;
   const query=async()=>{
    const [header,issues,potential]=await Promise.all([read(endpoint),read(endpoint+'/issues?status=new&onlyPotential=false&limit=100'),read(endpoint+'/issues?status=new&onlyPotential=true&limit=100')]);
    if(header.pullRequest?.gitHref!=='https://github.com/'+s.repository+'/pull/'+s.number)fail();
    return normalizeCodacy({pullRequest:header,newIssues:page(issues),potentialIssues:page(potential)},s,pr.head.ref);
   };
   const a=await query(),b=a.state==='verified'?await query():a;
   result.providers.codacy=JSON.stringify(a)===JSON.stringify(b)?restrict(v,'codacy',a):unverified('codacy_analysis_changed');
  }catch(error){result.providers.codacy=unverified(publicFailureReason(error,'codacy_public_query_unavailable'));}
 }
 if(s.sonar){
  if(s.sonar==='discover')result.providers.sonar=unverified('sonar_mapping_unverified');
  else{
   const projects=Array.isArray(s.sonar)?s.sonar:[s.sonar];
   const items=await Promise.all(projects.map(async sonar=>{
    try{
     const p=encodeURIComponent(sonar.project),n=s.number;
     const api='https://sonarcloud.io/api/';
     const list=()=>read(api+'project_pull_requests/list?project='+p);
     const [component,before]=await Promise.all([read(api+'components/show?component='+p),list()]);
     const m=before.pullRequests?.find(x=>String(x.key)===String(n)&&x.branch===pr.head.ref&&x.base===s.baseBranch);
     if(!m||m.commit?.sha!==s.headSha||m.url!=='https://github.com/'+s.repository+'/pull/'+n)
      return normalizeSonar(component,before,null,null,{...s,sonar},pr.head.ref);
     const [issues,gate]=await Promise.all([read(api+'issues/search?componentKeys='+p+'&pullRequest='+n+'&ps=100&inNewCodePeriod=true&statuses=OPEN,CONFIRMED,REOPENED'),read(api+'qualitygates/project_status?projectKey='+p+'&pullRequest='+n)]);
     if(!Array.isArray(issues.issues)||issues.issues.some(i=>!['OPEN','CONFIRMED','REOPENED'].includes(i.status)))fail();
     const a=normalizeSonar(component,before,issues,gate,{...s,sonar},pr.head.ref);
     const after=await list(),b=normalizeSonar(component,after,issues,gate,{...s,sonar},pr.head.ref);
     const m2=after.pullRequests?.find(x=>String(x.key)===String(n));
     return JSON.stringify(a)===JSON.stringify(b)&&m.analysisDate&&m.analysisDate===m2?.analysisDate?a:unverified('sonar_analysis_changed');
    }catch(error){return unverified(publicFailureReason(error,'sonar_public_query_unavailable'));}
   }));
   const a=Array.isArray(s.sonar)?aggregateSonar(projects,items):items[0];
   result.providers.sonar=restrict(v,'sonar',a);
  }
 }
 const fresh=await read(gh+'/pulls/'+s.number);
 if(deadline.aborted)throw new PublicReadError('deadline');
 if(!samePublicPr(fresh,v)||fresh.head.ref!==pr.head.ref)throw new PublicReadError('revision_changed');
 return result;
}
