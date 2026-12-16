import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {encodeEnvelope,decodeEnvelope,validateEnvelope,queryPublicQuality,boundedGet} from '../src/public-quality.mjs';
import {createQualitySession,createMcpHandler} from '../src/quality-live-mcp.mjs';
import {prepareQualityTask} from '../src/quality-task.mjs';
import {validateTask,summarizeQualityProbe} from '../src/remote-run.mjs';
const now=Date.parse('2026-12-16T00:00:00Z'),head='a'.repeat(40),base='b'.repeat(40),repository='oaslananka/example';
const sonar={project:'example',organization:'oaslananka',root:''};
const scope={repository,repositoryId:42,account:'oaslananka',number:9,headSha:head,baseBranch:'main',paths:['src/a.js'],sonar:[sonar],codacy:true};
const finding={provider:'sonar',project:'example',id:'S1',path:'src/a.js',rule:'javascript:S1'};
const cFinding={provider:'codacy',project:'',id:'123',path:'src/a.js',rule:'rule-42'};
const v={version:1,scope,baseSha:base,issuedAt:new Date(now).toISOString(),expiresAt:new Date(now+1200000).toISOString(),findings:[finding,cFinding]};
const repo={id:42,full_name:repository,private:false},pr={number:9,state:'open',head:{sha:head,ref:'fix',repo},base:{sha:base,ref:'main',repo}};
const href='https://github.com/'+repository+'/pull/9';
const codacy={pullRequest:{repository:'example',owner:{name:'oaslananka'},number:9,headCommitSha:head,originBranch:'fix',targetBranch:'main',status:'Open',gitHref:href},isAnalysing:false,isUpToStandards:false,newIssues:1};
const delta={deltaType:'Added',commitIssue:{issueId:'123',filePath:'src/a.js',lineNumber:9,patternInfo:{id:'rule-42',severityLevel:'Warning'},commitInfo:{sha:head},message:'RAW SECRET'}};
const issue={key:'S1',component:'example:src/a.js',line:9,rule:'javascript:S1',severity:'MAJOR',status:'OPEN',message:'RAW SECRET'};
const page=data=>({analyzed:true,data,pagination:{total:data.length,limit:100}});
function simulate({first=pr,last=pr,c=codacy,cp=page([delta]),potential=page([]),si=issue,sonarSha=head}={}){
 let ghCalls=0;const calls=[];
 const get=async(url,{signal})=>{
  assert.ok(signal instanceof AbortSignal);calls.push(url);
  const u=new URL(url);
  if(u.origin==='https://api.github.com'){assert.equal(u.pathname,'/repos/'+repository+'/pulls/9');return ghCalls++?last:first;}
  if(u.origin==='https://api.codacy.com'){
   assert.ok(u.pathname.startsWith('/api/v3/analysis/organizations/gh/oaslananka/repositories/example/pull-requests/9'));
   return u.pathname.endsWith('/issues')?(u.searchParams.get('onlyPotential')==='true'?potential:cp):c;
  }
  assert.equal(u.origin,'https://sonarcloud.io');
  if(u.pathname.endsWith('/components/show'))return {component:{key:'example',organization:'oaslananka',qualifier:'TRK'}};
  if(u.pathname.endsWith('/project_pull_requests/list'))return {pullRequests:[{key:'9',branch:'fix',base:'main',url:href,commit:{sha:sonarSha},analysisDate:'today',status:{qualityGateStatus:'ERROR'}}]};
  if(u.pathname.endsWith('/issues/search')){assert.equal(u.searchParams.get('statuses'),'OPEN,CONFIRMED,REOPENED');return {paging:{pageIndex:1,total:1},issues:[si]};}
  if(u.pathname.endsWith('/qualitygates/project_status'))return {projectStatus:{status:'ERROR'}};
  throw Error('unexpected');
 };
 return {get,calls};
}
test('quality envelope exact task and bounded expiry, no arbitrary provider or finding scope',()=>{
 const encoded=encodeEnvelope(v,now);
 assert.deepEqual(decodeEnvelope(encoded,now),v);
 assert.throws(()=>decodeEnvelope(encoded,now+1200000));
 assert.throws(()=>encodeEnvelope({...v,expiresAt:new Date(now+1200001).toISOString()},now));
 for(const f of [{...finding,path:'other.js'},{...finding,provider:'other'},{...finding,id:'a\nb'}])
  assert.throws(()=>validateEnvelope({...v,findings:[f]},now));
 assert.throws(()=>decodeEnvelope(encoded+'=',now));
 assert.throws(()=>validateEnvelope({...v,scope:{...scope,repository:'other/example',account:'other'}},now));
});
test('anonymous public query verifies exact provider evidence and omits raw messages',async()=>{
 const sim=simulate();const r=await queryPublicQuality(v,{get:sim.get,now});
 assert.equal(r.providers.sonar.gate,'fail');assert.equal(r.providers.codacy.gate,'fail');
 assert.equal(r.providers.sonar.findings[0].project,'example');
 assert.doesNotMatch(JSON.stringify(r),/RAW SECRET/);
 assert.equal(sim.calls.filter(x=>x.startsWith('https://api.github.com')).length,2);
});
test('private, closed, stale or changed PR is rejected before or after reads',async()=>{
 for(const patch of [{first:{...pr,state:'closed'}},{first:{...pr,head:{...pr.head,repo:{...repo,private:true}}}},{last:{...pr,head:{...pr.head,sha:base}}},{last:{...pr,base:{...pr.base,sha:head}}}]){
  const sim=simulate(patch);await assert.rejects(queryPublicQuality(v,{get:sim.get,now}));
 }
});
test('new out-of-scope finding, incomplete pagination, potential findings and stale analysis never pass',async()=>{
 for(const [patch,provider] of [[{si:{...issue,key:'new'}},'sonar'],[{cp:{...page([delta]),pagination:{cursor:'next',total:2}}},'codacy'],[{potential:page([delta])},'codacy'],[{c:{...codacy,pullRequest:{...codacy.pullRequest,headCommitSha:base}}},'codacy'],[{sonarSha:base},'sonar']]){
  const sim=simulate(patch);const r=await queryPublicQuality(v,{get:sim.get,now});
  assert.equal(r.providers[provider].state,'unverified');assert.deepEqual(r.providers[provider].findings,[]);
 }
});
test('bounded GET has fixed HTTPS origins, no auth, redirects or oversized responses',async()=>{
 const fetcher=async(u,o)=>{assert.equal(u.origin,'https://api.github.com');assert.equal(o.method,'GET');assert.equal(o.redirect,'error');assert.equal(o.credentials,'omit');assert.equal(o.headers.authorization,undefined);return new Response('{"ok":true}');};
 assert.deepEqual(await boundedGet('https://api.github.com/repos/a/b',{fetcher}),{ok:true});
 for(const url of ['http://api.github.com/x','https://api.github.com.evil.example/x','https://user@api.github.com/x','https://api.github.com/x#y'])
  await assert.rejects(boundedGet(url,{fetcher}));
 await assert.rejects(boundedGet('https://api.github.com/x',{fetcher:async()=>new Response('x'.repeat(2097153))}));
});
test('MCP accepts only no-argument refresh, rate limits, expiry and classic handshake',async()=>{
 let t=now,calls=0;const call=createQualitySession(v,{clock:()=>t,query:async()=>{calls++;return {ok:true};}});
 const handle=createMcpHandler(call),req=(id,method,params)=>({jsonrpc:'2.0',id,method,params});
 assert.ok((await handle(req(1,'tools/list'))).error);
 assert.equal((await handle(req(2,'initialize',{protocolVersion:'2025-11-25'}))).result.protocolVersion,'2025-11-25');
 assert.equal((await handle(req(3,'tools/list'))).result.tools[0].name,'refresh');
 assert.equal((await call('refresh',{repository:'other/repo'})).isError,true);
 assert.equal((await call('refresh')).isError,undefined);
 assert.equal((await call('refresh')).isError,true);
 t+=15000;await call('refresh');t+=15000;await call('refresh');t+=15000;
 assert.equal((await call('refresh')).isError,true);assert.equal(calls,3);
 t=now+1200000;assert.match((await call('refresh')).content[0].text,/scope_expired/);
 assert.equal(await handle({jsonrpc:'2.0',method:'notifications/initialized'}),null);
});
test('prepared quality task includes restricted public query envelope and worker validates it',()=>{
 const actualNow=Date.now();
 const evidence={version:1,repository,repositoryId:42,number:9,headSha:head,baseSha:base,providers:{
  sonar:{state:'verified',revision:head,gate:'fail',findings:[{id:'S1',project:'example',path:'src/a.js',line:9,rule:'javascript:S1',severity:'MAJOR'}],projects:[{...sonar,state:'verified',gate:'fail'}]},
  codacy:{state:'verified',revision:head,gate:'pass',findings:[]}}};
 const task=prepareQualityTask({...scope,sonar:'discover'},evidence);
 const env=decodeEnvelope(task.qualityEnvelope,actualNow+100);
 assert.deepEqual(env.scope.sonar,[sonar]);assert.deepEqual(env.findings,[finding]);
 const input={mode:'task',profile:'developer',repository,sha:head,prompt:task.prompt,qualityEnvelope:task.qualityEnvelope};
 assert.equal(validateTask(input).qualityEnvelope,task.qualityEnvelope);
 assert.throws(()=>validateTask({...input,sha:base}));
 assert.throws(()=>validateTask({...input,mode:'bootstrap'}));
 const probe=encodeEnvelope({...env,findings:[]});
 assert.equal(validateTask({...input,mode:'bootstrap',prompt:'',qualityEnvelope:probe}).qualityEnvelope,probe);
 assert.throws(()=>validateTask({...input,qualityEnvelope:probe}));
 assert.throws(()=>validateTask({...input,profile:'ci'}));
});
test('workflow and controller pass the scope via a separate validated input',()=>{
 const workflow=readFileSync(new URL('../.github/workflows/remote-worker.yml',import.meta.url),'utf8');
 const controller=readFileSync(new URL('../scripts/worker-controller.ps1',import.meta.url),'utf8');
 assert.equal((workflow.match(/OC_QUALITY_ENVELOPE:/g)||[]).length,4);
 assert.match(workflow,/quality-live/);assert.match(controller,/quality_envelope=/);
});

test('probe preserves only bounded failure reasons, never arbitrary error text',async()=>{
 const result=await createQualitySession(v,{clock:()=>now,query:()=>boundedGet('https://api.github.com/repos/a/b',{fetcher:async()=>new Response('RAW SECRET',{status:403})})})('refresh');
 assert.deepEqual(summarizeQualityProbe(result,v),{verified:false,reason:'http_403',providers:[]});
 const reply=e=>({content:[{type:'text',text:JSON.stringify(e)}]});
 const e={version:1,repository,repositoryId:42,number:9,headSha:head,baseSha:base,providers:{codacy:{state:'verified',revision:head,gate:'pass'},sonar:{state:'unverified',reason:'sonar_projects_incomplete',projects:[{state:'unverified',reason:'http_429'},{state:'unverified',reason:'RAW SECRET'}]}}};
 const summary=summarizeQualityProbe(reply(e),v);
 assert.equal(summary.verified,false);
 assert.deepEqual(summary.providers[1].projectReasons,['http_429','evidence_unverified']);
 assert.doesNotMatch(JSON.stringify(summary),/RAW SECRET/);
 assert.equal(summarizeQualityProbe(reply({...e,headSha:base}),v).verified,false);
 assert.equal(summarizeQualityProbe(reply({...e,providers:{codacy:e.providers.codacy,sonar:{state:'verified',revision:head,gate:'pass'}}}),v).verified,true);
});
