import test from 'node:test';
import assert from 'node:assert/strict';
import {validateScope,normalizeCodacy,normalizeSonar,queryTargetQuality} from '../src/target-quality.mjs';
const head='a'.repeat(40),base='b'.repeat(40),repository='example-owner/example-repo',repositoryId=12345;
const s={repository,repositoryId,account:'example-owner',number:42,headSha:head,baseBranch:'main',paths:['src/a.js'],sonar:{project:'example_project',organization:'example-owner'},codacy:true};
const repo={id:repositoryId,full_name:repository,owner:{login:s.account},private:false,archived:false};
const pr={number:42,state:'open',head:{sha:head,ref:'fix/quality',repo},base:{sha:base,ref:'main',repo}};
const codacy={pullRequest:{pullRequest:{repository:'example-repo',owner:{name:s.account},number:42,headCommitSha:head,originBranch:pr.head.ref,targetBranch:'main',status:'Open'},isAnalysing:false,isUpToStandards:false,newIssues:1},newIssues:[{deltaType:'Added',commitIssue:{issueId:'123',filePath:'src/a.js',lineNumber:9,patternInfo:{id:'rule-42',severityLevel:'Warning'},commitInfo:{sha:head},message:'UNTRUSTED SECRET'}}],potentialIssues:[]};
const component={component:{key:s.sonar.project,name:'example-repo',organization:s.sonar.organization,qualifier:'TRK'}};
const prs={pullRequests:[{key:'42',branch:pr.head.ref,base:'main',commit:{sha:head},url:'https://github.com/'+repository+'/pull/42',status:{qualityGateStatus:'ERROR'},analysisDate:'2026-12-16T00:00:00Z'}]};
const issues={paging:{pageIndex:1,total:1},issues:[{key:'ISSUE123',component:s.sonar.project+':src/a.js',line:9,rule:'javascript:S123',severity:'MAJOR',message:'UNTRUSTED SECRET'}]};
const gate={projectStatus:{status:'ERROR'}};
test('scope is explicit, same account and bounded paths',()=>{
 assert.equal(validateScope(s),s);
 for(const p of [{account:'other'},{repositoryId:0},{headSha:'main'},{number:'42'},{paths:['../private']},{paths:['src/a.js','src/a.js']},{paths:[]},{sonar:{project:'other',organization:'x',token:'secret'}}])
  assert.throws(()=>validateScope({...s,...p}));
});
test('Codacy normalizes actual nested commitIssue delta records and never returns raw text',()=>{
 const v=normalizeCodacy(codacy,s,pr.head.ref);
 assert.deepEqual(v,{state:'verified',revision:head,gate:'fail',findings:[{id:'123',path:'src/a.js',line:9,rule:'rule-42',severity:'Warning'}]});
 assert.doesNotMatch(JSON.stringify(v),/UNTRUSTED/);
 for(const p of [{isAnalysing:true},{newIssues:2},{pullRequest:{...codacy.pullRequest.pullRequest,headCommitSha:base}},{pullRequest:{...codacy.pullRequest.pullRequest,repository:'other'}}])
  assert.equal(normalizeCodacy({...codacy,pullRequest:{...codacy.pullRequest,...p}},s,pr.head.ref).state,'unverified');
 for(const p of [{potentialIssues:[{}]},{newIssues:[{...codacy.newIssues[0],commitIssue:{...codacy.newIssues[0].commitIssue,filePath:'src/other.js'}}]},{newIssues:[{...codacy.newIssues[0],commitIssue:{...codacy.newIssues[0].commitIssue,commitInfo:{sha:base}}}]}])
  assert.equal(normalizeCodacy({...codacy,...p},s,pr.head.ref).state,'unverified');
});
test('Sonar absence, stale revision, truncated findings and unbound project are not pass',()=>{
 const result=normalizeSonar(component,prs,issues,gate,s,pr.head.ref);
 assert.equal(result.state,'verified');assert.equal(result.gate,'fail');assert.equal(result.findings[0].rule,'javascript:S123');
 assert.doesNotMatch(JSON.stringify(result),/UNTRUSTED/);
 assert.equal(normalizeSonar(component,{pullRequests:[]},{paging:{pageIndex:1,total:0},issues:[]},{projectStatus:{status:'OK'}},s,pr.head.ref).reason,'sonar_pr_analysis_missing');
 assert.equal(normalizeSonar(component,{pullRequests:[{...prs.pullRequests[0],commit:undefined}]},issues,gate,s,pr.head.ref).reason,'sonar_revision_unverified');
 assert.equal(normalizeSonar(component,prs,{...issues,paging:{pageIndex:1,total:2}},gate,s,pr.head.ref).state,'unverified');
 assert.equal(normalizeSonar({component:{...component.component,organization:'other'}},prs,issues,gate,s,pr.head.ref).state,'unverified');
});
function simulate({repositoryData=repo,account=s.account,first=pr,last=pr,provider=codacy,sonarList=prs}={}){
 let n=0;const calls=[];
 const run=(cmd,args,opts)=>{
  calls.push([cmd,...args]);assert.equal(opts.timeout,20000);assert.equal(opts.maxBuffer,2097152);
  let data;
  if(cmd==='gh'){
   assert.equal(args[0],'api');assert.equal(args.length,2);
   if(args[1]==='user')data={login:account};
   else if(args[1]==='repos/'+repository)data=repositoryData;
   else if(args[1]==='repos/'+repository+'/pulls/42')data=n++?last:first;
   else throw Error('unexpected GitHub query');
  }else if(cmd==='sonar'){
   if(args[0]==='list')data=issues;
   else{assert.equal(args[0],'api');assert.equal(args[1],'get');
    if(args[2].includes('/components/show'))data=component;
    else if(args[2].includes('/project_pull_requests/list'))data=sonarList;
    else if(args[2].includes('/qualitygates/project_status'))data=gate;
    else throw Error('unexpected Sonar query');
   }
  }else{assert.equal(cmd,process.execPath);assert.deepEqual(args,['trusted-codacy.js','pull-request','gh',s.account,'example-repo','42','--output','json','--no-update-notifier']);data=provider;}
  return {status:0,stdout:JSON.stringify(data)};
 };
 return {run,calls};
}
test('live queries check account, public same-repo PR, head and base before and after',()=>{
 const a=simulate();const v=queryTargetQuality(s,{run:a.run,codacyEntry:'trusted-codacy.js'});
 assert.equal(v.baseSha,base);assert.equal(v.providers.codacy.state,'verified');assert.equal(v.providers.sonar.state,'verified');
 for(const p of [{repositoryData:{...repo,private:true}},{account:'other'},{first:{...pr,state:'closed'}},{first:{...pr,head:{...pr.head,repo:{...repo,id:999}}}},{last:{...pr,head:{...pr.head,sha:base}}},{last:{...pr,base:{...pr.base,sha:head}}}]){
  const a=simulate(p);assert.throws(()=>queryTargetQuality(s,{run:a.run,codacyEntry:'trusted-codacy.js'}));
 }
});
test('missing Sonar analysis does not query issues or gate and never claims pass',()=>{
 const a=simulate({sonarList:{pullRequests:[]}});
 const v=queryTargetQuality(s,{run:a.run,codacyEntry:'trusted-codacy.js'});
 assert.equal(v.providers.sonar.reason,'sonar_pr_analysis_missing');
 assert.equal(a.calls.some(c=>c[0]==='sonar'&&(c[1]==='list'||c[3]?.includes('qualitygates'))),false);
});
