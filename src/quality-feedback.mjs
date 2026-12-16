import {readFileSync,existsSync,statSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
const repo='parsfilo/oc-worker';
const sha=x=>typeof x==='string'&&/^[a-f0-9]{40}$/.test(x);
const pos=x=>Number.isSafeInteger(x)&&x>0;
const providers=Object.freeze({
 sonar:{appId:12526,appSlug:'sonarqubecloud',owner:'sonarsource',origins:['https://sonarcloud.io','https://sonarqube.us']},
 codacy:{appId:56611,appSlug:'codacy-production',owner:'codacy',origins:['https://app.codacy.com','https://www.codacy.com']}
});
const exactKeys=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&
 Object.keys(value).length===keys.length&&keys.every(k=>Object.hasOwn(value,k));
function validUrl(value,origin){
 try{const u=new URL(value);return typeof value==='string'&&value.length<=500&&u.origin===origin&&!u.username&&!u.password;}catch{return false;}
}
export function validateBindings(config){
 if(!exactKeys(config,['version','repository','bindings'])||config.version!==1||config.repository!==repo||
    !Array.isArray(config.bindings)||config.bindings.length>2)throw Error('Invalid quality bindings');
 const seen=new Set();
 for(const b of config.bindings){
  const p=Object.hasOwn(providers,b?.provider)?providers[b.provider]:null;
  if(!exactKeys(b,['provider','appId','appSlug','checkName','origin'])||!p||
     b.appId!==p.appId||b.appSlug!==p.appSlug||typeof b.checkName!=='string'||
     !/^[A-Za-z0-9 ._:/()\-]{1,100}$/.test(b.checkName)||
     !p.origins.includes(b.origin)||seen.has(b.provider))throw Error('Invalid quality binding');
  seen.add(b.provider);
 }
 return config.bindings;
}
const rule=x=>typeof x==='string'&&/^(?:javascript|typescript|java|python|kotlin|css|web|xml|go|csharpsquid|cpp|c):S[0-9]{1,8}$/.test(x)?x:null;
function associated(r,scope){
 return Array.isArray(r.pull_requests)&&r.pull_requests.some(p=>p.number===scope.number&&p.head?.sha===scope.headSha&&
   p.head?.repo?.id===1498154603&&p.base?.repo?.id===1498154603&&p.base?.ref==='main');
}
function bindingMatches(r,b,scope){
 return pos(r?.id)&&r.head_sha===scope.headSha&&r.name===b.checkName&&r.app?.id===b.appId&&r.app?.slug===b.appSlug&&r.app?.owner?.login?.toLowerCase()===providers[b.provider].owner&&
   r.status==='completed'&&validUrl(r.details_url,b.origin)&&associated(r,scope);
}
export function qualityGatePassed({scope,checks,evidence,proof}){
 if(scope?.repository!==repo||!sha(scope.headSha)||!pos(scope.number)||!proof||
    !Array.isArray(evidence)||!Array.isArray(checks))return false;
 const matches=evidence.filter(e=>e?.binding?.provider===proof.provider&&e.binding.appId===proof.appId&&
    e.binding.appSlug===proof.appSlug&&e.binding.checkName===proof.checkName&&e.binding.origin===proof.origin);
 if(matches.length!==1)return false;
 const {binding,checkRun:r}=matches[0];
 try{validateBindings({version:1,repository:repo,bindings:[binding]});}catch{return false;}
 return bindingMatches(r,binding,scope)&&r.conclusion==='success'&&
   checks.filter(c=>c.__typename==='CheckRun'&&c.name===r.name&&c.detailsUrl===r.details_url&&
     c.status==='COMPLETED'&&c.conclusion==='SUCCESS').length===1;
}
export function classifyQualityCheck({scope,check,evidence}){
 const blocked=reason=>({state:'blocked',reason});
 if(scope?.repository!==repo||!sha(scope.headSha)||!pos(scope.number))return blocked('quality_scope_unverified');
 if(check?.__typename!=='CheckRun'||check.status!=='COMPLETED'||check.conclusion!=='FAILURE')return blocked('quality_check_unverified');
 if(!Array.isArray(evidence)||evidence.length>2)return blocked('quality_evidence_missing');
 const candidates=evidence.filter(e=>e?.checkRun?.name===check.name&&e.checkRun.details_url===check.detailsUrl);
 if(candidates.length!==1)return blocked('quality_evidence_missing');
 const {binding,checkRun:r,annotations}=candidates[0];
 try{validateBindings({version:1,repository:repo,bindings:[binding]});}catch{return blocked('quality_binding_unverified');}
 if(!pos(r.id)||r.head_sha!==scope.headSha||r.name!==binding.checkName||r.app?.id!==binding.appId||
    r.app?.slug!==binding.appSlug||r.app?.owner?.login?.toLowerCase()!==providers[binding.provider].owner||r.status!=='completed'||r.conclusion!=='failure'||!validUrl(r.details_url,binding.origin)||
    r.name!==check.name||!Array.isArray(annotations)||annotations.length<1||annotations.length>8||
    r.output?.annotations_count!==annotations.length)return blocked('quality_identity_unverified');
 if(!associated(r,scope))return blocked('quality_pr_association_unverified');
 const findings=[];
 for(const [i,a] of annotations.entries()){
  if(a.path!==scope.allowedPath||!pos(a.start_line)||!pos(a.end_line)||a.end_line<a.start_line||
     a.end_line>100000||!['failure','warning'].includes(a.annotation_level))return blocked('quality_annotation_requires_review');
  findings.push({id:r.id+':'+(i+1),source:binding.provider,line:a.start_line,endLine:a.end_line,rule:rule(a.title)});
 }
 return {state:'repairable',proof:{provider:binding.provider,appId:binding.appId,appSlug:binding.appSlug,checkName:binding.checkName,origin:binding.origin,checkId:r.id,headSha:r.head_sha},findings};
}
function ghJson(args,run){
 const r=run('gh',['api',...args],{encoding:'utf8',stdio:['ignore','pipe','pipe'],windowsHide:true,timeout:15000,maxBuffer:1024*1024});
 if(r.status!==0||r.error)throw Error('Quality evidence unavailable');
 return JSON.parse(r.stdout);
}
export function fetchQualityEvidence(headSha,bindings,{run=spawnSync}={}){
 if(!sha(headSha))throw Error('Invalid quality head');
 validateBindings({version:1,repository:repo,bindings});
 if(!bindings.length)return [];
 const response=ghJson(['repos/'+repo+'/commits/'+headSha+'/check-runs?per_page=50&filter=all'],run);
 if(!Array.isArray(response.check_runs)||!Number.isSafeInteger(response.total_count)||response.total_count!==response.check_runs.length||response.total_count>50)throw Error('Incomplete quality check inventory');
 const result=[];
 for(const binding of bindings){
  const matches=response.check_runs.filter(r=>r.app?.id===binding.appId&&r.app?.slug===binding.appSlug&&r.app?.owner?.login?.toLowerCase()===providers[binding.provider].owner&&r.name===binding.checkName);
  if(matches.length!==1)continue;
  const r=matches[0];
  if(!pos(r.id)||r.head_sha!==headSha||r.status!=='completed'||!['failure','success'].includes(r.conclusion)||
    !validUrl(r.details_url,binding.origin))continue;
  let annotations=[];
  if(r.conclusion==='failure'){
   if(!pos(r.output?.annotations_count)||r.output.annotations_count>8)continue;
   annotations=ghJson(['repos/'+repo+'/check-runs/'+r.id+'/annotations?per_page=50'],run);
   if(!Array.isArray(annotations)||annotations.length!==r.output.annotations_count)throw Error('Incomplete quality annotations');
  }
  result.push({binding,checkRun:{id:r.id,name:r.name,head_sha:r.head_sha,details_url:r.details_url,status:r.status,conclusion:r.conclusion,app:{id:r.app.id,slug:r.app.slug,owner:{login:r.app.owner.login}},output:{annotations_count:r.output.annotations_count},pull_requests:Array.isArray(r.pull_requests)?r.pull_requests.map(p=>({number:p.number,head:{sha:p.head?.sha,repo:{id:p.head?.repo?.id}},base:{ref:p.base?.ref,repo:{id:p.base?.repo?.id}}})):[]},
    annotations:annotations.map(a=>({path:a.path,start_line:a.start_line,end_line:a.end_line,annotation_level:a.annotation_level,title:rule(a.title)}))});
 }
 return result;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 try{
  const [head,config,...extra]=process.argv.slice(2);
  if(extra.length||!sha(head)||!config)throw Error('Invalid quality request');
  if(!existsSync(config)){console.log('[]');}
  else{
   if(!statSync(config).isFile()||statSync(config).size>8192)throw Error('Invalid quality binding file');
   console.log(JSON.stringify(fetchQualityEvidence(head,validateBindings(JSON.parse(readFileSync(config,'utf8'))))));
  }
 }catch{console.error('Quality provider evidence unavailable');process.exitCode=1;}
}
