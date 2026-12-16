import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {evaluatePullRequest} from './pr-gate.mjs';
import {classifyCiFailure} from './ci-failure.mjs';
import {classifyQualityCheck,qualityGatePassed} from './quality-feedback.mjs';
export const REPOSITORY='parsfilo/oc-worker';
export const MAX_REPAIRS=2;
const sha=x=>typeof x==='string'&&/^[a-f0-9]{40}$/.test(x);
const sourcePath='src/worker.mjs';
const regressionPath='test/worker.test.mjs';
const path=x=>typeof x==='string'&&x.length<=120&&(x===sourcePath||/^test\/[A-Za-z0-9_-]+\.test\.mjs$/.test(x));
function sourceEvidence(pr,scope,files,complete){
 if(scope.allowedPath!==sourcePath)return null;
 if(!complete||!sha(pr.baseRefOid)||!Number.isSafeInteger(pr.changedFiles)||
    !Array.isArray(files)||files.length!==pr.changedFiles||files.length<1||files.length>2||
    new Set(files.map(f=>f.filename)).size!==files.length||
    files.some(f=>![sourcePath,regressionPath].includes(f.filename)||f.status!=='modified')||
    !files.some(f=>f.filename===regressionPath))throw new Error('Source repair requires independent regression scope');
 return {baseSha:pr.baseRefOid,files:files.map(f=>f.filename).sort()};
}
function matchesPlanPath(plan,scope){
 if(scope.allowedPath===sourcePath)return plan?.allowedPath===sourcePath&&
   sha(plan.sourceProof?.baseSha)&&Array.isArray(plan.sourceProof?.files)&&
   plan.sourceProof.files.includes(regressionPath)&&plan.sourceProof.files.every(f=>[sourcePath,regressionPath].includes(f));
 // Preserve safe replay of existing test-only journals.
 return !plan?.allowedPath||plan.allowedPath===scope.allowedPath;
}
const branch=x=>typeof x==='string'&&/^(?:worker|repair)\/[A-Za-z0-9][A-Za-z0-9_-]{0,80}$/.test(x);
const bot=/^(?:codecov|coderabbitai|coderabbit|dependabot)\[bot\]$/i;
function passingWorkerTest(pr){
 return pr.statusCheckRollup.filter(c=>c.__typename==='CheckRun'&&c.name==='test'&&c.workflowName==='Worker checks'&&
   c.status==='COMPLETED'&&c.conclusion==='SUCCESS'&&
   /^https:\/\/github\.com\/parsfilo\/oc-worker\/actions\/runs\/[1-9][0-9]*\/job\/[1-9][0-9]*$/.test(c.detailsUrl??'')).length===1;
}
function checkScope(pr,scope){
 if(!scope||scope.repository!==REPOSITORY||!Number.isSafeInteger(scope.number)||scope.number<1||
    !sha(scope.headSha)||!branch(scope.branch)||!path(scope.allowedPath))throw new Error('Invalid repair scope');
 if(pr?.number!==scope.number||pr.headRefOid!==scope.headSha||pr.headRefName!==scope.branch||
    pr.headRepository?.nameWithOwner!==REPOSITORY||pr.headRepositoryOwner?.login!=='parsfilo'||
    pr.author?.login!=='parsfilo'||pr.isCrossRepository!==false||pr.baseRefName!=='main'||
    pr.url!=='https://github.com/'+REPOSITORY+'/pull/'+scope.number)throw new Error('Repair PR identity mismatch');
}
export function planRepair(pr,scope,{reviewComments=[],attempts=[],reviewEvidenceComplete=false,changedFiles=[],changedFilesComplete=false,ciEvidence=null,qualityEvidence=[]}={}){
 checkScope(pr,scope);
 if(!Array.isArray(attempts)||attempts.length>MAX_REPAIRS||attempts.some(a=>!sha(a?.headSha))||
    new Set(attempts.map(a=>a.headSha)).size!==attempts.length)throw new Error('Invalid attempt history');
 const sourceProof=sourceEvidence(pr,scope,changedFiles,changedFilesComplete);
 const gate=evaluatePullRequest(pr,{repository:REPOSITORY,headSha:scope.headSha,reviewComments});
 const result=(state,reason,extra={})=>({version:1,repository:REPOSITORY,number:scope.number,headSha:scope.headSha,
   branch:scope.branch,allowedPath:scope.allowedPath,sourceProof,state,reason,attempts:attempts.length,gate,...extra});
 if(pr.state!=='OPEN'||pr.isDraft||!reviewEvidenceComplete)return result('blocked','closed_draft_or_incomplete_evidence');
 if(gate.ready){
   const required=attempts.flatMap(a=>a.plan?.checks??[]).filter(c=>['sonar','codacy'].includes(c.name));
   if(required.length&&!passingWorkerTest(pr))return result('waiting','quality_repair_ci_required');
   if(required.some(c=>!qualityGatePassed({scope,checks:pr.statusCheckRollup,evidence:qualityEvidence,proof:c.proof})))
     return result('waiting','quality_gate_reverification_required');
   return result('ready','independent_gate_passed');
 }
 if(gate.checks.waiting.length||!gate.checks.total)return result('waiting','checks_pending_or_missing');
 if(pr.reviewDecision==='CHANGES_REQUESTED'||pr.reviewDecision==='REVIEW_REQUIRED')return result('blocked','human_review_gate');
 if(!['CLEAN','UNSTABLE'].includes(pr.mergeStateStatus))return result('blocked','merge_state_requires_review');
 if(attempts.length>=MAX_REPAIRS)return result('blocked','repair_budget_exhausted');
 if(attempts.some(a=>a.headSha===scope.headSha))return result('blocked','head_already_attempted');
 // Admit only the known CI test job or independently bound quality checks.
 const failed=pr.statusCheckRollup.filter(c=>gate.checks.failed.includes(c.name??c.context));
 const ci=failed.filter(c=>c.__typename==='CheckRun'&&c.name==='test'&&c.workflowName==='Worker checks'&&
    c.status==='COMPLETED'&&c.conclusion==='FAILURE'&&
    /^https:\/\/github\.com\/parsfilo\/oc-worker\/actions\/runs\/[1-9][0-9]*\/job\/[1-9][0-9]*$/.test(c.detailsUrl??''));
 if(failed.length>1)return result('blocked','ambiguous_or_excessive_signals');
 const quality=failed.length&&!ci.length?classifyQualityCheck({scope,check:failed[0],evidence:qualityEvidence}):null;
 if(quality&&quality.state!=='repairable')return result('blocked',quality.reason);
 if(quality&&!passingWorkerTest(pr))return result('waiting','quality_repair_ci_required');
 // Never relay raw review bodies or arbitrary tool instructions to the model.
 // Only exact-head, provider-identified, approved-path inline findings can drive a repair.
 const findings=quality?.findings??[];
 for(const flag of gate.botFeedback){
   const match=reviewComments.find(c=>c.html_url===flag.url&&c.user?.login===flag.source);
   // Analyzer usernames alone are not sufficient authority. An analyzer
   // inline comment must correspond to an independently verified finding.
   if(/^(?:sonarcloud|sonarqube|sonarqubecloud|sonarqube-cloud|codacy|codacy-production)\[bot\]$/i.test(flag.source)){
     if(!quality||!match||match.user?.type!=='Bot'||match.commit_id!==scope.headSha||
        match.path!==scope.allowedPath||!quality.findings.some(f=>
          flag.source.toLowerCase()===quality.proof.appSlug+'[bot]'&&
          Number.isSafeInteger(match.line)&&match.line>=f.line&&match.line<=f.endLine))
       return result('blocked','quality_comment_requires_verified_finding');
     continue;
   }
   if(!match||match.user?.type!=='Bot'||!bot.test(match.user.login)||match.commit_id!==scope.headSha||
      match.path!==scope.allowedPath||!Number.isSafeInteger(match.line)||match.line<1||match.line>100000||
      !Number.isSafeInteger(match.id)||match.id<1)return result('blocked','bot_feedback_requires_trusted_review');
   findings.push({id:match.id,line:match.line,source:match.user.login});
 }
 if(findings.length>8||failed.length>1)return result('blocked','ambiguous_or_excessive_signals');
 if(!failed.length&&!findings.length)return result('blocked','no_approved_repair_signal');
 let proof=null;
 if(failed.length){
   // A failed check name alone is not evidence of a repairable test defect.
   const classification=quality??classifyCiFailure({check:failed[0],scope,ciEvidence});
   if(classification.state!=='repairable')return result('blocked',classification.reason);
   proof={...classification.proof,baseSha:pr.baseRefOid};
   // A test-only repair must not be admitted if the PR also changes CI,
   // dependencies, controller or any other file. Source proof is checked above.
   if(scope.allowedPath!==sourcePath&&(!changedFilesComplete||!sha(pr.baseRefOid)||
      pr.changedFiles!==1||!Array.isArray(changedFiles)||changedFiles.length!==1||
      changedFiles[0]?.filename!==scope.allowedPath||changedFiles[0]?.status!=='modified'))
     return result('blocked','test_repair_scope_unverified');
 }
 const checks=failed.map(c=>({name:quality?quality.proof.provider:'test',url:quality?'https://api.github.com/repos/'+REPOSITORY+'/check-runs/'+quality.proof.checkId:c.detailsUrl,proof}));
 const prompt=[
  'Repair the existing public pull request at the exact checked-out revision. Change only '+scope.allowedPath+'.',
  ...(ci.length?['The independently reported Worker checks/test job failed. Reproduce with npm test; fix the real failure, not the validation rule.']:[]),
  ...findings.slice(0,8).map(f=>'Inspect the verified '+f.source+' finding at line '+f.line+' of the approved file'+(f.rule?' (rule '+f.rule+')':'')+'. Fix genuine defects; never suppress findings or change analysis rules.'),
  scope.allowedPath===sourcePath?'Fix the implementation, not the regression tests. Do not alter tests, skip validation, or special-case the fixture. Run npm test. Do not commit, push, change workflows, change dependencies, or modify any other file.':'Preserve meaningful assertions and test coverage. Run npm test. Do not commit, push, change workflows, change dependencies, or modify any other file.'
 ].join(' ');
 if(prompt.length>1800)return result('blocked','repair_prompt_budget_exceeded');
 return result('dispatch','approved_repair_signal',{checks,findings,prompt});
}
export function verifyRepairReceipt({scope,plan,run,receipt,candidate,changedPaths,parentSha}){
 if(!scope||plan?.state!=='dispatch'||plan.repository!==REPOSITORY||plan.number!==scope.number||
    plan.headSha!==scope.headSha||plan.branch!==scope.branch||parentSha!==scope.headSha||
    !path(scope.allowedPath)||!matchesPlanPath(plan,scope)||!Array.isArray(changedPaths)||changedPaths.length!==1||changedPaths[0]!==scope.allowedPath)
   throw new Error('Repair patch scope mismatch');
 if(run?.workflowName!=='Remote worker'||run.event!=='workflow_dispatch'||run.status!=='completed'||
    run.conclusion!=='success'||!Array.isArray(run.jobs)||!run.jobs.length||run.jobs.some(j=>j.status!=='completed'||j.conclusion!=='success'))
   throw new Error('Repair execution not successful');
 if(receipt?.status!=='succeeded'||receipt.modelOutcome!=='succeeded'||receipt.validation!=='passed'||
    receipt.repository!==REPOSITORY||receipt.sha!==scope.headSha||candidate?.readyForReview!==true||
    candidate.sha!==scope.headSha||candidate.repository!==REPOSITORY)throw new Error('Repair candidate not accepted');
 return {state:'candidate_verified',headSha:scope.headSha,branch:scope.branch,allowedPath:scope.allowedPath};
}
export function reconcilePublication({scope,attempt,pr,remoteHead,parents,changedPaths,regularFileEdit}){
 if(!attempt||attempt.phase!=='publishing'||attempt.headSha!==scope?.headSha||
    !sha(attempt.newHead)||attempt.newHead===scope.headSha||!/^\d{1,16}$/.test(attempt.runId??'')||
    attempt.bound!==true||attempt.plan?.headSha!==scope.headSha||attempt.plan?.number!==scope.number||
    attempt.plan?.repository!==REPOSITORY||attempt.plan?.branch!==scope.branch||attempt.plan?.state!=='dispatch'||!matchesPlanPath(attempt.plan,scope))
   throw new Error('Invalid publication intent');
 checkScope(pr,{...scope,headSha:pr?.headRefOid});
 if(pr.state!=='OPEN'||pr.isDraft)throw new Error('PR no longer available');
 if(![scope.headSha,attempt.newHead].includes(pr.headRefOid)||![scope.headSha,attempt.newHead].includes(remoteHead))
   throw new Error('Concurrent head change; publication requires review');
 if(pr.headRefOid!==attempt.newHead||remoteHead!==attempt.newHead)
   return {state:'waiting',reason:'publication_not_yet_confirmed'};
 if(!Array.isArray(parents)||parents.length!==1||parents[0]!==scope.headSha||
    !Array.isArray(changedPaths)||changedPaths.length!==1||changedPaths[0]!==scope.allowedPath||regularFileEdit!==true)
   throw new Error('Published commit does not match repair scope');
 return {state:'published',headSha:attempt.newHead};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 try{
  const input=JSON.parse(readFileSync(0,'utf8'));
  const result=process.argv[2]==='verify'?verifyRepairReceipt(input):process.argv[2]==='reconcile'?reconcilePublication(input):planRepair(input.pr,input.scope,input.evidence);
  console.log(JSON.stringify(result));
 }catch(error){console.error(error.message);process.exitCode=1;}
}
