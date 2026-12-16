import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {parseSonarConfig,discoverSonarProjects,verifiedCodacyRepository} from '../src/quality-discovery.mjs';
import {validateScope,aggregateSonar,normalizeSonar,queryTargetQuality} from '../src/target-quality.mjs';
import {prepareQualityTask} from '../src/quality-task.mjs';
const repository='oaslananka/example',head='a'.repeat(40),base='b'.repeat(40);
const project={project:'example-root',organization:'oaslananka',root:''};
const sub={project:'example-web',organization:'oaslananka',root:'apps/web'};
const scope={repository,repositoryId:42,account:'oaslananka',number:8,headSha:head,baseBranch:'main',paths:['apps/web/a.js'],sonar:[project,sub],codacy:false};
const config=(p,root='')=>'sonar.projectKey='+p+'\nsonar.organization=oaslananka\n'+(root?'sonar.projectBaseDir='+root+'\n':'')+'sonar.links.scm=https://github.com/'+repository;
function blob(text,path){const b=Buffer.from(text);const sha=createHash('sha1').update('blob '+b.length+'\0').update(b).digest('hex');return {file:{path,sha,type:'blob',mode:'100644'},response:{sha,size:b.length,encoding:'base64',content:b.toString('base64')}};}
test('only literal base-commit configurations establish discovery candidates',()=>{
 assert.deepEqual(parseSonarConfig(config(project.project),'sonar-project.properties',repository),project);
 assert.deepEqual(parseSonarConfig(config(sub.project,sub.root),'apps/web/sonar-project.properties',repository),sub);
 for(const [text,path] of [[config(sub.project),'apps/web/sonar-project.properties'],[config(project.project)+'\nsonar.projectKey=another','sonar-project.properties'],[config('\${env.KEY}'),'sonar-project.properties'],[config(project.project).replace(repository,'other/repo'),'sonar-project.properties'],[config(sub.project,'../x'),'apps/web/sonar-project.properties']])
  assert.equal(parseSonarConfig(text,path,repository),null);
});
test('discovery reads complete bounded tree and verifies exact Git blob bytes',()=>{
 const a=blob(config(project.project),'sonar-project.properties'),b=blob(config(sub.project,sub.root),'apps/web/sonar-project.properties');
 const gh=(path,...args)=>{if(path.includes('/git/trees/')){assert.ok(path.endsWith(base+'?recursive=1'));assert.equal(args[0],'--jq');return {truncated:false,tree:[a.file,b.file]};}
  return path.endsWith(a.file.sha)?a.response:b.response;};
 assert.deepEqual(discoverSonarProjects({repository,baseSha:base,gh}),[project,sub]);
 assert.equal(discoverSonarProjects({repository,baseSha:base,gh:()=>({truncated:true,tree:[a.file]})}),null);
 assert.equal(discoverSonarProjects({repository,baseSha:base,gh:path=>path.includes('/trees/')?{truncated:false,tree:[a.file]}:{...a.response,content:Buffer.from('other').toString('base64')}}),null);
 assert.equal(discoverSonarProjects({repository,baseSha:base,gh:()=>({truncated:false,tree:[{...a.file,mode:'120000'}]})}),null);
});
test('Codacy discovery requires exact provider, owner, repository and public visibility',()=>{
 const r={repository:{repository:{provider:'gh',owner:'oaslananka',name:'example',visibility:'Public'}}};
 assert.equal(verifiedCodacyRepository(r,repository,'oaslananka'),true);
 for(const patch of [{owner:'other'},{name:'other'},{provider:'gl'},{visibility:'Private'}])
  assert.equal(verifiedCodacyRepository({repository:{repository:{...r.repository.repository,...patch}}},repository,'oaslananka'),false);
});
test('multi-project scope bounded, exact path mapping and PR association, not display name',()=>{
 assert.equal(validateScope(scope),scope);
 assert.equal(validateScope({...scope,sonar:'discover',codacy:'discover'}).sonar,'discover');
 for(const sonar of [[project,project],[],[{...sub,root:'../outside'}],Array(5).fill(project)])assert.throws(()=>validateScope({...scope,sonar}));
 const s={...scope,sonar:sub};
 const component={component:{key:sub.project,organization:sub.organization,name:'Different display name',qualifier:'TRK'}};
 const prs={pullRequests:[{key:'8',branch:'fix',base:'main',commit:{sha:head},url:'https://github.com/'+repository+'/pull/8',status:{qualityGateStatus:'ERROR'}}]};
 const issues={paging:{pageIndex:1,total:1},issues:[{key:'ID',component:sub.project+':a.js',line:3,rule:'javascript:S1',severity:'MAJOR'}]};
 const gate={projectStatus:{status:'ERROR'}};
 assert.equal(normalizeSonar(component,prs,issues,gate,s,'fix').findings[0].path,'apps/web/a.js');
 assert.equal(normalizeSonar(component,{pullRequests:[{...prs.pullRequests[0],url:'https://github.com/oaslananka/other/pull/8'}]},issues,gate,s,'fix').state,'unverified');
 assert.equal(normalizeSonar(component,prs,{...issues,issues:[{...issues.issues[0],component:sub.project+':../a.js'}]},gate,s,'fix').state,'unverified');
});
test('every selected Sonar project must be verified; handoff names failing project',()=>{
 const pass={state:'verified',revision:head,gate:'pass',findings:[]};
 const fail={...pass,gate:'fail',findings:[{id:'ID',path:'apps/web/a.js',line:3,rule:'javascript:S1',severity:'MAJOR'}]};
 const partial=aggregateSonar([project,sub],[pass,{state:'unverified',reason:'missing',findings:[]}]);
 assert.equal(partial.state,'unverified');assert.equal(partial.projects[0].gate,'pass');
 assert.equal(aggregateSonar([project,sub],[pass,pass]).gate,'pass');
 const sonar=aggregateSonar([project,sub],[pass,fail]);
 assert.equal(sonar.gate,'fail');assert.equal(sonar.findings[0].project,sub.project);
 const snapshot={version:1,repository,repositoryId:42,number:8,headSha:head,baseSha:base,providers:{sonar}};
 assert.match(prepareQualityTask(scope,snapshot).prompt,/sonar \[example-web\]/);
 assert.equal(prepareQualityTask(scope,{...snapshot,providers:{sonar:partial}}).state,'requires_review');
});
test('discovery queries pinned base, then exact selected PRs only; missing one prevents pass',()=>{
 const a=blob(config(project.project),'sonar-project.properties'),b=blob(config(sub.project,sub.root),'apps/web/sonar-project.properties');
 const repo={id:42,full_name:repository,owner:{login:'oaslananka'},private:false,archived:false};
 const pr={number:8,state:'open',head:{sha:head,ref:'fix',repo},base:{sha:base,ref:'main',repo}};
 const calls=[];
 const run=(cmd,args,opts)=>{
  calls.push([cmd,...args]);assert.equal(opts.timeout,20000);
  let v;
  if(cmd==='gh'){
   const p=args[1];v=p==='user'?{login:'oaslananka'}:p==='repos/'+repository?repo:p.endsWith('/pulls/8')?pr:p.includes('/trees/')?{truncated:false,tree:[a.file,b.file]}:p.endsWith(a.file.sha)?a.response:b.response;
  }else{
   assert.equal(cmd,'sonar');
   const path=args[2],key=path.includes(sub.project)?sub.project:project.project;
   if(path.includes('/components/show'))v={component:{key,organization:'oaslananka',qualifier:'TRK'}};
   else if(path.includes('/project_pull_requests/list'))v={pullRequests:key===sub.project?[]:[{key:'8',branch:'fix',base:'main',url:'https://github.com/'+repository+'/pull/8',commit:{sha:head},analysisDate:'today',status:{qualityGateStatus:'OK'}}]};
   else if(path.includes('/qualitygates/project_status'))v={projectStatus:{status:'OK'}};
   else if(args[0]==='list')v={paging:{pageIndex:1,total:0},issues:[]};
   else throw Error('unexpected');
  }
  return {status:0,stdout:JSON.stringify(v)};
 };
 const v=queryTargetQuality({...scope,sonar:'discover'},{run});
 assert.equal(v.providers.sonar.state,'unverified');assert.equal(v.providers.sonar.projects.length,2);
 assert.ok(calls.some(c=>c[2]?.includes('/git/trees/'+base)));
 assert.ok(!calls.some(c=>c.join(' ').includes('list projects')));
});
