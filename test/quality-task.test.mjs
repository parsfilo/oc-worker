import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {prepareQualityTask} from '../src/quality-task.mjs';
import {sonarRuleDetails,codacyRuleDetails,queryTargetQuality} from '../src/target-quality.mjs';
const head='a'.repeat(40),base='b'.repeat(40),repository='oaslananka/example';
const scope={repository,repositoryId:123,account:'oaslananka',number:42,headSha:head,baseBranch:'main',paths:['src/a.js','src/b.js'],sonar:{project:'example',organization:'oaslananka'},codacy:true};
const finding={id:'321',path:'src/a.js',line:9,rule:'javascript:S3776',severity:'MAJOR',details:{state:'verified',rule:'javascript:S3776',category:'CODE_SMELL'}};
const snapshot={version:1,repository,repositoryId:123,number:42,headSha:head,baseSha:base,providers:{sonar:{state:'verified',revision:head,gate:'fail',findings:[finding]},codacy:{state:'unverified',reason:'missing',findings:[]}}};
test('handoff builds an exact public worker task from bounded verified findings only',()=>{
 const v=prepareQualityTask(scope,snapshot);
 assert.equal(v.state,'ready_for_dispatch');assert.equal(v.headSha,head);assert.equal(v.baseSha,base);
 assert.deepEqual(v.paths,['src/a.js']);
 assert.match(v.prompt,/PR #42/);assert.match(v.prompt,/src\/a.js:9 rule=javascript:S3776/);
 assert.match(v.prompt,/category=CODE_SMELL/);assert.match(v.prompt,/codacy: analysis unverified/);
 assert.doesNotMatch(v.prompt,/src\/b.js/);assert.ok(v.prompt.length<=1800);
});
test('passing, unavailable and non-actionable gate failures do not dispatch a model',()=>{
 const pass={state:'verified',revision:head,gate:'pass',findings:[]};
 const sonar={state:'verified',revision:head,gate:'fail',findings:[]};
 assert.equal(prepareQualityTask(scope,{...snapshot,providers:{sonar:pass,codacy:pass}}).state,'no_actionable_findings');
 assert.equal(prepareQualityTask(scope,{...snapshot,providers:{sonar,codacy:pass}}).state,'requires_review');
 assert.equal(prepareQualityTask(scope,{...snapshot,providers:{sonar:pass,codacy:snapshot.providers.codacy}}).state,'requires_review');
});
test('stale identity, unexpected provider, out-of-scope findings, oversized prompt and untrusted token rejected',()=>{
 for(const patch of [{repositoryId:124},{headSha:base},{number:43},{baseSha:'main'},{providers:{sonar:snapshot.providers.sonar}}])
  assert.throws(()=>prepareQualityTask(scope,{...snapshot,...patch}));
 for(const f of [{...finding,path:'src/other.js'},{...finding,rule:'bad\ninstruction'},{...finding,rule:'github_pat_SECRET'},{...finding,details:{state:'verified',rule:'other',category:'CODE_SMELL'}}]){
  assert.throws(()=>prepareQualityTask(scope,{...snapshot,providers:{...snapshot.providers,sonar:{...snapshot.providers.sonar,findings:[f]}}}));
 }
 const many=Array.from({length:9},(_,i)=>({...finding,id:String(i+1)}));
 assert.throws(()=>prepareQualityTask(scope,{...snapshot,providers:{...snapshot.providers,sonar:{...snapshot.providers.sonar,findings:many}}}));
});
test('rule detail reads bind exact rule, issue, path, line and revision and omit all raw prose',()=>{
 assert.deepEqual(sonarRuleDetails({rule:{key:finding.rule,status:'READY',type:'CODE_SMELL',htmlDesc:'RAW SECRET'}},finding),finding.details);
 assert.equal(sonarRuleDetails({rule:{key:'wrong',status:'READY',type:'CODE_SMELL'}},finding).state,'unverified');
 const f={...finding,rule:'rule-42',detailId:88};
 const response={issue:{issueId:321,resultDataId:88,filePath:f.path,lineNumber:f.line,commitInfo:{sha:head},patternInfo:{id:'rule-42',category:'ErrorProne'},message:'RAW SECRET'},pattern:{id:'rule-42',description:'RAW SECRET'},lines:['RAW SOURCE']};
 const detail=codacyRuleDetails(response,f,head);
 assert.deepEqual(detail,{state:'verified',rule:'rule-42',category:'ErrorProne'});
 assert.doesNotMatch(JSON.stringify(detail),/RAW/);
 assert.equal(codacyRuleDetails({...response,issue:{...response.issue,commitInfo:{sha:base}}},f,head).state,'unverified');
});
test('detail collection is read-only, bounded and uses only selected verified finding IDs',()=>{
 const repo={id:123,full_name:repository,owner:{login:'oaslananka'},private:false,archived:false};
 const pr={number:42,state:'open',head:{sha:head,ref:'fix/quality',repo},base:{sha:base,ref:'main',repo}};
 const codacy={pullRequest:{pullRequest:{repository:'example',owner:{name:'oaslananka'},number:42,headCommitSha:head,originBranch:pr.head.ref,targetBranch:'main',status:'Open'},isAnalysing:false,isUpToStandards:false,newIssues:1},newIssues:[{deltaType:'Added',commitIssue:{issueId:321,resultDataId:88,filePath:'src/a.js',lineNumber:9,patternInfo:{id:'rule-42',severityLevel:'Warning'},commitInfo:{sha:head}}}],potentialIssues:[]};
 let calls=0;
 const run=(cmd,args,opts)=>{
  assert.equal(opts.timeout,20000);assert.equal(opts.maxBuffer,2097152);
  let result;
  if(cmd==='gh'){assert.equal(args[0],'api');result=args[1]==='user'?{login:'oaslananka'}:args[1]==='repos/'+repository?repo:pr;}
  else{
   assert.equal(cmd,process.execPath);assert.equal(args[0],'trusted.js');
   if(args.includes('--issue')){
    assert.deepEqual(args,['trusted.js','pull-request','gh','oaslananka','example','42','--issue','88','--output','json','--no-update-notifier']);calls++;
    result={issue:{...codacy.newIssues[0].commitIssue,patternInfo:{id:'rule-42',category:'ErrorProne'}},pattern:{id:'rule-42',description:'RAW'}};
   }else result=codacy;
  }
  return {status:0,stdout:JSON.stringify(result)};
 };
 const result=queryTargetQuality({...scope,sonar:null},{run,codacyEntry:'trusted.js',includeDetails:true});
 assert.equal(calls,1);assert.equal(result.providers.codacy.findings[0].details.category,'ErrorProne');
 assert.doesNotMatch(JSON.stringify(result),/RAW/);
});
test('controller requires a matching quality scope and rechecks exact public PR before dispatch',()=>{
 const ps=readFileSync(new URL('../scripts/worker-controller.ps1',import.meta.url),'utf8');
 assert.match(ps,/-ScopeFile \$QualityScopeFile -PrepareTask/);
 assert.match(ps,/QUALITY_TASK_REQUIRES_REVIEW/);
 assert.match(ps,/\$fresh\.base\.sha -ne \$quality\.baseSha/);
 assert.match(ps,/\$fresh\.head\.repo\.private -ne \$false/);
 assert.ok(ps.indexOf('Quality target changed before dispatch')<ps.indexOf('$output=gh @argsList'));
});
