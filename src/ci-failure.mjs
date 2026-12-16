import {readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
const repo='parsfilo/oc-worker';
const sha=x=>typeof x==='string'&&/^[a-f0-9]{40}$/.test(x);
const positive=x=>Number.isSafeInteger(x)&&x>0;
const complete=(x,conclusion)=>x?.status==='completed'&&x.conclusion===conclusion;
const urlPattern=/^https:\/\/github\.com\/parsfilo\/oc-worker\/actions\/runs\/([1-9][0-9]{0,15})\/job\/([1-9][0-9]{0,15})$/;
export function testSummary(logs){
 if(typeof logs!=='string'||logs.length>2*1024*1024)return null;
 const counts={};
 let assertion=false,exit=false;
 for(const line of logs.split(/\r?\n/)){
  const m=/^test\tRun npm test\t\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z (.*)$/.exec(line);
  if(!m)continue;
  const body=m[1].replace(/\x1b\[[0-9;]*m/g,'');
  const n=/^(?:\u2139\s+|#\s+)(tests|pass|fail|cancelled|skipped|todo) (\d+)$/.exec(body);
  if(n){
   if(Object.hasOwn(counts,n[1]))return null;
   counts[n[1]]=Number(n[2]);
  }
  if(/^\s*(?:AssertionError \[ERR_ASSERTION\]:|code: ['"]ERR_ASSERTION['"],?)\s*/.test(body))assertion=true;
  if(body==='##[error]Process completed with exit code 1.')exit=true;
 }
 if(!['tests','pass','fail','cancelled','skipped','todo'].every(k=>Number.isSafeInteger(counts[k])&&counts[k]>=0)||
    counts.tests<1||counts.tests>100000||counts.fail<1||counts.cancelled!==0||
    counts.tests!==counts.pass+counts.fail+counts.skipped+counts.todo||!assertion||!exit)return null;
 return {tests:counts.tests,passed:counts.pass,failed:counts.fail,skipped:counts.skipped,todo:counts.todo,assertion:true,exitCode:1};
}
export function classifyCiFailure({check,scope,ciEvidence}){
 const blocked=reason=>({state:'blocked',reason});
 const ids=urlPattern.exec(check?.detailsUrl??'');
 if(!ids||!sha(scope?.headSha)||scope.repository!==repo)return blocked('ci_identity_unverified');
 const runId=Number(ids[1]),jobId=Number(ids[2]);
 const {run,job,checkRun,summary}=ciEvidence??{};
 if(!positive(runId)||!positive(jobId)||!run||!job||!checkRun)return blocked('ci_provenance_missing');
 if(run.id!==runId||run.event!=='pull_request'||run.head_sha!==scope.headSha||
    run.head_branch!==scope.branch||run.path!=='.github/workflows/ci.yml'||
    run.repository?.full_name!==repo||run.head_repository?.full_name!==repo||
    run.run_attempt!==1||!complete(run,'failure')||!positive(run.check_suite_id)||
    job.id!==jobId||job.run_id!==runId||job.head_sha!==scope.headSha||job.run_attempt!==1||
    job.name!=='test'||job.html_url!==check.detailsUrl||!complete(job,'failure')||
    job.check_run_url!=='https://api.github.com/repos/'+repo+'/check-runs/'+jobId||
    checkRun.id!==jobId||checkRun.head_sha!==scope.headSha||checkRun.name!=='test'||
    checkRun.details_url!==check.detailsUrl||checkRun.app?.slug!=='github-actions'||checkRun.app?.id!==15368||
    checkRun.check_suite?.id!==run.check_suite_id||!complete(checkRun,'failure'))
  return blocked('ci_identity_unverified');
 const steps=job.steps;
 if(!Array.isArray(steps)||steps.length<6||steps.length>20||
    steps.some(s=>!positive(s?.number)||s.status!=='completed')||
    new Set(steps.map(s=>s.number)).size!==steps.length)return blocked('ci_steps_unverified');
 const [setup,checkout,node,tests,smoke,receipt]=steps;
 if(setup.number!==1||setup.name!=='Set up job'||!complete(setup,'success')||
    checkout.number!==2||!/^Run actions\/checkout@[a-f0-9]{40}$/.test(checkout.name)||!complete(checkout,'success')||
    node.number!==3||!/^Run actions\/setup-node@[a-f0-9]{40}$/.test(node.name)||!complete(node,'success'))
  return blocked('ci_setup_or_infrastructure_failure');
 if(tests.number!==4||tests.name!=='Run npm test'||!complete(tests,'failure'))
  return blocked('ci_non_test_failure');
 if(smoke.number!==5||smoke.name!=='Run npm run smoke'||!complete(smoke,'skipped')||
    receipt.number!==6||receipt.name!=='Run test -s output/result.json'||!complete(receipt,'skipped')||
    steps.slice(6).some(s=>!['success','skipped'].includes(s.conclusion)))return blocked('ci_additional_failure');
 if(!summary||summary.assertion!==true||summary.exitCode!==1||
    !['tests','passed','failed','skipped','todo'].every(k=>Number.isSafeInteger(summary[k])&&summary[k]>=0)||
    summary.tests<1||summary.tests>100000||summary.failed<1||
    summary.tests!==summary.passed+summary.failed+summary.skipped+summary.todo)
  return blocked('ci_test_assertion_unconfirmed');
 return {state:'repairable',proof:{runId,jobId,checkSuiteId:run.check_suite_id,attempt:1,
  summary:{tests:summary.tests,passed:summary.passed,failed:summary.failed,skipped:summary.skipped,todo:summary.todo,assertion:true,exitCode:1}}};
}
export function fetchTestSummary(runId,jobId,{run=spawnSync}={}){
 if(!/^[1-9][0-9]{0,15}$/.test(runId??'')||!/^[1-9][0-9]{0,15}$/.test(jobId??''))throw new Error('Invalid CI log identity');
 const result=run('gh',['run','view',runId,'-R',repo,'--job',jobId,'--log-failed'],{
  encoding:'utf8',stdio:['ignore','pipe','pipe'],windowsHide:true,timeout:20000,maxBuffer:2*1024*1024
 });
 if(result.error||result.status!==0)return null;
 return testSummary(result.stdout);
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 try{
  const args=process.argv.slice(2);
  const result=args.length===0?testSummary(readFileSync(0,'utf8')):
   args.length===2?fetchTestSummary(...args):null;
  console.log(JSON.stringify(result));
 }catch{console.error('CI log evidence unavailable');process.exitCode=1;}
}
