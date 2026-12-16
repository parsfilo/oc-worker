import {readFileSync,statSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {discoverSonarProjects,verifiedCodacyRepository,validRoot} from './quality-discovery.mjs';

const sha=s=>typeof s==='string'&&/^[a-f0-9]{40}$/.test(s);
const id=n=>Number.isSafeInteger(n)&&n>0;
const token=s=>typeof s==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(s);
const pathOk=p=>typeof p==='string'&&p.length<=240&&!p.includes('\\')&&!p.startsWith('/')&&p.split('/').every(x=>x&&x!=='.'&&x!=='..'&&/^(?:[A-Za-z0-9_.@+ -]+|\([A-Za-z0-9_-]+\)|\[[A-Za-z0-9_-]+\])$/.test(x));
const exact=(o,keys)=>o&&typeof o==='object'&&!Array.isArray(o)&&Object.keys(o).every(k=>keys.includes(k));
const fail=()=>{throw Error('Target quality scope or evidence rejected');};
const unavailable=reason=>({state:'unverified',reason,findings:[]});
function validProject(p){
 return exact(p,['project','organization','root'])&&token(p.project)&&token(p.organization)&&
  (p.root===undefined||validRoot(p.root));
}
function validSonar(s){
 if(s===null||s==='discover')return true;
 if(!Array.isArray(s))return validProject(s);
 return s.length>=1&&s.length<=4&&s.every(validProject)&&new Set(s.map(p=>p.project)).size===s.length;
}
export function aggregateSonar(projects,results){
 const summaries=projects.map((p,i)=>({project:p.project,organization:p.organization,root:p.root??'',
  state:results[i].state,...(results[i].state==='verified'?{gate:results[i].gate}:{reason:results[i].reason})}));
 if(results.some(r=>r.state!=='verified'))return {...unavailable('sonar_projects_incomplete'),projects:summaries};
 if(results.some(r=>r.revision!==results[0].revision))return {...unavailable('sonar_projects_incomplete'),projects:summaries};
 const f=results.flatMap((r,i)=>r.gate==='fail'?r.findings.map(x=>({...x,project:projects[i].project})):[]);
 if(f.length>100)return {...unavailable('sonar_projects_incomplete'),projects:summaries};
 return {state:'verified',revision:results[0].revision,gate:results.every(r=>r.gate==='pass')?'pass':'fail',findings:f,projects:summaries};
}
export function validateScope(s){
 if(!exact(s,['repository','repositoryId','account','number','headSha','baseBranch','paths','sonar','codacy'])||
   typeof s.repository!=='string'||!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(s.repository)||
   s.repository.split('/')[0]!==s.account||!id(s.repositoryId)||!id(s.number)||!sha(s.headSha)||
   typeof s.baseBranch!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/.test(s.baseBranch)||
   !Array.isArray(s.paths)||s.paths.length<1||s.paths.length>20||!s.paths.every(pathOk)||new Set(s.paths).size!==s.paths.length||
   !(typeof s.codacy==='boolean'||s.codacy==='discover')||!validSonar(s.sonar))fail();
 return s;
}
function samePr(p,s){
 return p?.number===s.number&&p.state==='open'&&p.head?.sha===s.headSha&&
   p.head?.repo?.id===s.repositoryId&&p.base?.repo?.id===s.repositoryId&&
   p.head.repo.full_name===s.repository&&p.base.repo.full_name===s.repository&&p.base.ref===s.baseBranch&&
   p.head.repo.private===false&&p.base.repo.private===false&&sha(p.base.sha)&&typeof p.head.ref==='string';
}
function verifyRepository(repo,account,s){
 if(account?.login!==s.account||repo?.id!==s.repositoryId||repo.full_name!==s.repository||
    repo.owner?.login!==s.account||repo.private!==false||repo.archived!==false)fail();
}
function findings(items,s,map){
 if(!Array.isArray(items)||items.length>100)return null;
 const out=[];
 for(const item of items){
  const f=map(item);
  if(!f||!pathOk(f.path)||!id(f.line)||f.line>1000000||!token(f.id)||!token(f.rule)||!token(f.severity))return null;
  if(!s.paths.includes(f.path))return null;
  if(out.some(x=>x.id===f.id))return null;
  out.push(f);
 }
 return out;
}
export function normalizeCodacy(response,s,branch){
 const p=response?.pullRequest,d=p?.pullRequest;
 if(d?.repository!==s.repository.split('/')[1]||d?.owner?.name!==s.account||d.number!==s.number||
    d.headCommitSha!==s.headSha||d.originBranch!==branch||d.targetBranch!==s.baseBranch||d.status!=='Open'||
    p.isAnalysing!==false||typeof p.isUpToStandards!=='boolean')return unavailable('codacy_revision_or_analysis_unverified');
 if(!Number.isSafeInteger(p.newIssues)||p.newIssues<0||p.newIssues>100||
    !Array.isArray(response.newIssues)||!Array.isArray(response.potentialIssues)||
    response.newIssues.length>100||response.potentialIssues.length!==0||
    response.newIssues.some(x=>!['Added','Removed'].includes(x?.deltaType)))
  return unavailable('codacy_incomplete_or_ambiguous_findings');
 const added=response.newIssues.filter(x=>x.deltaType==='Added');
 if(added.length!==p.newIssues)return unavailable('codacy_incomplete_or_ambiguous_findings');
 // Codacy CLI 1.18 returns delta records with nested commitIssue.
 const f=findings(added,s,x=>{
   const i=x.commitIssue;
   if(!i||i.commitInfo?.sha!==s.headSha)return null;
   return {id:typeof i.issueId==='string'||Number.isSafeInteger(i.issueId)?String(i.issueId):null,
      path:i.filePath,line:i.lineNumber,rule:typeof i.patternInfo?.id==='number'?String(i.patternInfo.id):i.patternInfo?.id,
      severity:i.patternInfo?.severityLevel,...(id(i.resultDataId)?{detailId:i.resultDataId}:{})};
 });
 if(!f)return unavailable('codacy_finding_schema_or_scope_unverified');
 return {state:'verified',revision:s.headSha,gate:p.isUpToStandards?'pass':'fail',findings:f};
}
export function normalizeSonar(component,prList,response,gate,s,branch){
 const c=component?.component;
 if(c?.key!==s.sonar.project||c.organization!==s.sonar.organization||c.qualifier!=='TRK')
  return unavailable('sonar_project_unverified');
 const prs=prList?.pullRequests;
 if(!Array.isArray(prs))return unavailable('sonar_pr_inventory_unavailable');
 const matches=prs.filter(p=>String(p.key)===String(s.number)&&p.branch===branch&&p.base===s.baseBranch);
 if(matches.length!==1)return unavailable('sonar_pr_analysis_missing');
 // Older API shapes omit revision: report unverified, never infer exact-head analysis from empty issues.
 if(matches[0].url!=='https://github.com/'+s.repository+'/pull/'+s.number||matches[0].commit?.sha!==s.headSha)return unavailable('sonar_revision_unverified');
 if(response?.paging?.pageIndex!==1||!Number.isSafeInteger(response.paging.total)||response.paging.total<0||
   !Array.isArray(response.issues)||response.issues.length!==response.paging.total||response.paging.total>100||
   !['OK','ERROR'].includes(gate?.projectStatus?.status)||matches[0].status?.qualityGateStatus!==gate.projectStatus.status)return unavailable('sonar_incomplete_analysis');
 const prefix=s.sonar.project+':';
 const f=findings(response.issues,s,x=>({
   id:x?.key,path:typeof x?.component==='string'&&x.component.startsWith(prefix)?(s.sonar.root?s.sonar.root+'/':'')+x.component.slice(prefix.length):null,
   line:x?.line??x?.textRange?.startLine,rule:x?.rule,severity:x?.severity
 }));
 if(!f)return unavailable('sonar_finding_schema_or_scope_unverified');
 return {state:'verified',revision:s.headSha,gate:gate.projectStatus.status==='OK'?'pass':'fail',findings:f};
}
export function sonarRuleDetails(response,f){
 const r=response?.rule;
 if(r?.key!==f.rule||r.status!=='READY'||!token(r.type))return {state:'unverified'};
 return {state:'verified',rule:f.rule,category:r.type};
}
export function codacyRuleDetails(response,f,headSha){
 const i=response?.issue,p=response?.pattern;
 if(!i||!p||String(i.issueId)!==f.id||i.resultDataId!==f.detailId||i.filePath!==f.path||
    i.lineNumber!==f.line||i.commitInfo?.sha!==headSha||String(i.patternInfo?.id)!==f.rule||
    String(p.id)!==f.rule||!token(i.patternInfo?.category))return {state:'unverified'};
 return {state:'verified',rule:f.rule,category:i.patternInfo.category};
}
function enrichFindings(result,read){
 if(result.state!=='verified'||result.gate!=='fail'||result.findings.length>8)return result;
 return {...result,findings:result.findings.map(f=>{
  try{return {...f,details:read(f)};}catch{return {...f,details:{state:'unverified'}};}
 })};
}
export function queryTargetQuality(scope,{run=spawnSync,codacyEntry,includeDetails=false}={}){
 const s=validateScope(scope);
 const json=(command,args)=>{
  const r=run(command,args,{encoding:'utf8',stdio:['ignore','pipe','pipe'],windowsHide:true,timeout:20000,maxBuffer:2*1024*1024});
  if(r.error||r.status!==0)throw Error('Quality query unavailable');
  return JSON.parse(r.stdout);
 };
 const gh=(path,...args)=>json('gh',['api',path,...args]);
 const endpoint='repos/'+s.repository;
 verifyRepository(gh(endpoint),gh('user'),s);
 const pr=gh(endpoint+'/pulls/'+s.number);
 if(!samePr(pr,s))fail();
 const result={version:1,repository:s.repository,repositoryId:s.repositoryId,number:s.number,headSha:s.headSha,baseSha:pr.base.sha,providers:{}};
 if(s.codacy){
  try{
   if(typeof codacyEntry!=='string'||!codacyEntry)throw Error('Trusted Codacy CLI unavailable');
   const [owner,name]=s.repository.split('/');
   if(s.codacy==='discover'&&!verifiedCodacyRepository(json(process.execPath,[codacyEntry,'repository','gh',owner,name,'--output','json','--no-update-notifier']),s.repository,s.account))throw Error('Codacy repository unverified');
   const query=()=>json(process.execPath,[codacyEntry,'pull-request','gh',owner,name,String(s.number),'--output','json','--no-update-notifier']);
   const a=normalizeCodacy(query(),s,pr.head.ref);
   if(a.state==='verified'){
    const detailed=includeDetails?enrichFindings(a,f=>id(f.detailId)?
      codacyRuleDetails(json(process.execPath,[codacyEntry,'pull-request','gh',owner,name,String(s.number),
        '--issue',String(f.detailId),'--output','json','--no-update-notifier']),f,s.headSha):{state:'unverified'}):a;
    const b=normalizeCodacy(query(),s,pr.head.ref);
    result.providers.codacy=JSON.stringify(a)===JSON.stringify(b)?detailed:unavailable('codacy_analysis_changed');
   }else result.providers.codacy=a;
  }catch{result.providers.codacy=unavailable('codacy_query_unavailable');}
 }
 function querySonar(s){
  try{
   const p=encodeURIComponent(s.sonar.project),n=String(s.number);
   const get=path=>json('sonar',['api','get',path]);
   const component=get('/api/components/show?component='+p);
   const list=()=>get('/api/project_pull_requests/list?project='+p);
   const before=list();
   const prMatch=before?.pullRequests?.find(x=>String(x.key)===n&&x.branch===pr.head.ref&&x.base===s.baseBranch);
   // Avoid querying stale/absent analysis or presenting an empty result as clean.
   if(!prMatch||prMatch.commit?.sha!==s.headSha||prMatch.url!=='https://github.com/'+s.repository+'/pull/'+s.number){
    return normalizeSonar(component,before,null,null,s,pr.head.ref);
   }else{
    const issues=json('sonar',['list','issues','--project',s.sonar.project,'--pull-request',n,'--new-code','--page-size','100','--format','json']);
    const gate=get('/api/qualitygates/project_status?projectKey='+p+'&pullRequest='+n);
    const a=normalizeSonar(component,before,issues,gate,s,pr.head.ref);
    const detailed=includeDetails?enrichFindings(a,f=>sonarRuleDetails(get('/api/rules/show?key='+
      encodeURIComponent(f.rule)+'&organization='+encodeURIComponent(s.sonar.organization)),f)):a;
    const after=list();
    const b=normalizeSonar(component,after,issues,gate,s,pr.head.ref);
    const matchAfter=after?.pullRequests?.find(x=>String(x.key)===n);
    return JSON.stringify(a)===JSON.stringify(b)&&prMatch.analysisDate&&prMatch.analysisDate===matchAfter?.analysisDate?detailed:unavailable('sonar_analysis_changed');
   }
  }catch{return unavailable('sonar_query_unavailable');}
 }
 if(s.sonar){
  if(s.sonar==='discover'||Array.isArray(s.sonar)){
   let projects=null;
   try{projects=s.sonar==='discover'?discoverSonarProjects({repository:s.repository,baseSha:pr.base.sha,gh}):s.sonar;}catch{}
   if(!projects?.length)result.providers.sonar=unavailable('sonar_discovery_unverified');
   else result.providers.sonar=aggregateSonar(projects,projects.map(sonar=>querySonar({...s,sonar})));
  }else result.providers.sonar=querySonar(s);
 }
 const fresh=gh(endpoint+'/pulls/'+s.number);
 if(!samePr(fresh,s)||fresh.head.ref!==pr.head.ref||fresh.base.sha!==pr.base.sha)fail();
 return result;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 try{
  const [scopeFile,codacyEntry,...extra]=process.argv.slice(2);
  if(!scopeFile||extra.length||statSync(scopeFile).size>8192)fail();
  console.log(JSON.stringify(queryTargetQuality(JSON.parse(readFileSync(scopeFile,'utf8')),{codacyEntry})));
 }catch{console.error('Target quality query rejected');process.exitCode=1;}
}
