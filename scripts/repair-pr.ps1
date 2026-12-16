param(
  [Parameter(Mandatory=$true)][int]$Number,
  [Parameter(Mandatory=$true)][string]$ExpectedHead,
  [Parameter(Mandatory=$true)][string]$Branch,
  [Parameter(Mandatory=$true)][string]$AllowedPath,
  [string]$WorkspaceId='',
  [string]$ProjectId='',
  [string]$IssueId='',
  [string]$Model='opencode/deepseek-v4.1-flash-free',
  [string]$AuthorizationExpiresAt='',
  [switch]$Execute,
  [ValidateRange(1,150)][int]$MaxPolls=90,
  [ValidateRange(5,60)][int]$PollSeconds=10
)
$ErrorActionPreference='Stop'
$repo='parsfilo/oc-worker'
$root=Split-Path $PSScriptRoot -Parent
if((git -C $root remote get-url origin) -ne 'https://github.com/parsfilo/oc-worker.git'){throw 'Wrong controller checkout'}
if($Number -lt 1 -or $ExpectedHead -notmatch '^[a-f0-9]{40}$' -or $Branch -notmatch '^(worker|repair)/[A-Za-z0-9][A-Za-z0-9_-]{0,80}$' -or $AllowedPath -notmatch '^(?:test/[A-Za-z0-9_-]+\.test\.mjs|src/worker\.mjs)$' -or $Model -notmatch '^opencode/[a-z0-9][a-z0-9._-]*$'){throw 'Invalid repair scope'}
$common=(git -C $root rev-parse --path-format=absolute --git-common-dir).Trim()
if($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $common -PathType Container)){throw 'Git metadata unavailable'}
$journal=Join-Path $common ('oc-pr-repair-'+$Number+'.json')
$mutex=[Threading.Mutex]::new($false,('Local\ParsfiloWorkerPRRepair'+$Number))
if(!$mutex.WaitOne(0)){$mutex.Dispose();throw 'Repair already running'}
$oldToken=$env:GH_TOKEN
$oldPrompt=$env:GIT_TERMINAL_PROMPT
$state=$null
function Invoke-Json([string]$command,[string[]]$arguments){
  $raw=& $command @arguments
  if($LASTEXITCODE -ne 0){throw ('Command failed: '+$command)}
  return ConvertFrom-Json -InputObject ($raw | Out-String)
}
function Save-State {
  $tmp=$journal+'.'+[guid]::NewGuid().ToString('N')+'.tmp'
  try{
    [IO.File]::WriteAllText($tmp,($state|ConvertTo-Json -Depth 25 -Compress),[Text.UTF8Encoding]::new($false))
    if(Test-Path -LiteralPath $journal){[IO.File]::Replace($tmp,$journal,$journal+'.previous')}else{[IO.File]::Move($tmp,$journal)}
  }finally{if(Test-Path -LiteralPath $tmp){Remove-Item -LiteralPath $tmp -Force}}
}
function Assert-Authorization {
  if(!$AuthorizationExpiresAt){return}
  $deadline=[DateTimeOffset]::MinValue
  if($AuthorizationExpiresAt -notmatch '^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$' -or
    ![DateTimeOffset]::TryParseExact($AuthorizationExpiresAt,'yyyy-MM-ddTHH:mm:ss.fffZ',[Globalization.CultureInfo]::InvariantCulture,[Globalization.DateTimeStyles]::AssumeUniversal,[ref]$deadline)){throw 'Invalid authorization expiry'}
  if([DateTimeOffset]::UtcNow -ge $deadline){throw 'Repair authorization expired; journal retained'}
}
function Test-HostedCapacity {
  # Advisory admission guard for this repository. Never cancel or replace an
  # existing run; a concurrent external manual dispatch remains possible.
  foreach($status in @('queued','in_progress','waiting','requested','pending')){
    $result=Invoke-Json 'gh' @('api',('repos/'+$repo+'/actions/workflows/remote-worker.yml/runs?status='+$status+'&per_page=1'),'--jq','{total_count}')
    if($null -eq $result.total_count -or ($result.total_count -isnot [int] -and $result.total_count -isnot [long]) -or $result.total_count -lt 0){throw 'Hosted capacity evidence unavailable'}
    if($result.total_count -gt 0){return $false}
  }
  return $true
}
function Get-PR {
  Invoke-Json 'gh' @('pr','view',[string]$Number,'-R',$repo,'--json','number,state,isDraft,headRefOid,headRefName,baseRefName,baseRefOid,changedFiles,headRepository,headRepositoryOwner,isCrossRepository,author,mergeStateStatus,reviewDecision,statusCheckRollup,comments,url')
}
function Get-Scope {
  @{repository=$repo;number=$Number;headSha=[string]$state.currentHead;branch=$Branch;allowedPath=$AllowedPath}
}
function Get-Comments([string]$endpoint){
  $result=@()
  for($page=1;$page -le 3;$page++){
    $items=@((Invoke-Json 'gh' @('api',($endpoint+'?per_page=100&page='+$page)))|ForEach-Object {$_})
    $result+=$items
    if($items.Count -lt 100){return $result}
  }
  throw 'Review evidence exceeds bounded scope'
}
function Get-CiEvidence($pr){
  $checks=@($pr.statusCheckRollup|Where-Object {$_.__typename -eq 'CheckRun' -and $_.name -eq 'test' -and $_.workflowName -eq 'Worker checks' -and $_.status -eq 'COMPLETED' -and $_.conclusion -eq 'FAILURE'})
  if($checks.Count -ne 1 -or $checks[0].detailsUrl -notmatch '^https://github\.com/parsfilo/oc-worker/actions/runs/([1-9][0-9]{0,15})/job/([1-9][0-9]{0,15})$'){return $null}
  $runId=$Matches[1];$jobId=$Matches[2]
  # Confirm immutable trusted workflow and npm entrypoint at the PR head.
  foreach($path in @('.github/workflows/ci.yml','package.json')){
    $expected=(git -C $root rev-parse ('HEAD:'+$path)).Trim()
    if($LASTEXITCODE -ne 0 -or $expected -notmatch '^[a-f0-9]{40}$'){throw 'Trusted CI input unavailable'}
    $actual=Invoke-Json 'gh' @('api',('repos/'+$repo+'/contents/'+$path+'?ref='+$pr.headRefOid),'--jq','{sha}')
    if($actual.sha -ne $expected){return $null}
  }
  $run=Invoke-Json 'gh' @('api',('repos/'+$repo+'/actions/runs/'+$runId),'--jq','{id,event,head_sha,head_branch,path,status,conclusion,run_attempt,check_suite_id,repository:{full_name:.repository.full_name},head_repository:{full_name:.head_repository.full_name}}')
  $job=Invoke-Json 'gh' @('api',('repos/'+$repo+'/actions/jobs/'+$jobId),'--jq','{id,run_id,head_sha,run_attempt,status,conclusion,name,check_run_url,html_url,steps:[.steps[]|{name,status,conclusion,number}]}')
  $check=Invoke-Json 'gh' @('api',('repos/'+$repo+'/check-runs/'+$jobId),'--jq','{id,name,status,conclusion,head_sha,details_url,app:{id:.app.id,slug:.app.slug},check_suite:{id:.check_suite.id}}')
  $summary=$null
  # Only parse logs from a failed test step. Never relay raw log content or
  # persist it in the journal; the parser emits numeric evidence only.
  if($job.run_id -eq [long]$runId -and $job.head_sha -eq $pr.headRefOid -and @($job.steps|Where-Object {$_.number -eq 4 -and $_.name -eq 'Run npm test' -and $_.conclusion -eq 'failure'}).Count -eq 1){
    $raw=node (Join-Path $root 'src/ci-failure.mjs') $runId $jobId
    if($LASTEXITCODE -ne 0){throw 'CI test log evidence rejected'}
    $summary=$raw|ConvertFrom-Json
  }
  return @{run=$run;job=$job;checkRun=$check;summary=$summary}
}
function Get-Plan([switch]$BeforePublish){
  $pr=Get-PR
  $pr.comments=@(Get-Comments ('repos/'+$repo+'/issues/'+$Number+'/comments'))
  $reviews=@(Get-Comments ('repos/'+$repo+'/pulls/'+$Number+'/comments'))
  $history=@($state.attempts)
  if($BeforePublish){$history=@($history|Where-Object {$_.headSha -ne $state.currentHead})}
  $files=@();$filesComplete=$false
  if($pr.changedFiles -ge 1 -and $pr.changedFiles -le 2){
    $files=@((Invoke-Json 'gh' @('api',('repos/'+$repo+'/pulls/'+$Number+'/files?per_page=100'),'--jq','[.[]|{filename,status}]'))|ForEach-Object {$_})
    $fresh=Get-PR
    if($fresh.headRefOid -ne $pr.headRefOid -or $fresh.baseRefOid -ne $pr.baseRefOid -or $fresh.changedFiles -ne $pr.changedFiles -or $files.Count -ne $pr.changedFiles){throw 'Source scope evidence changed'}
    $filesComplete=$true
  }
  $ci=$null;$quality=@()
  if($filesComplete -and $pr.state -eq 'OPEN' -and !$pr.isDraft -and $pr.headRefOid -eq $state.currentHead -and
     $pr.reviewDecision -notin @('CHANGES_REQUESTED','REVIEW_REQUIRED') -and $pr.mergeStateStatus -in @('CLEAN','UNSTABLE') -and
     $history.Count -lt 2 -and !@($history|Where-Object {$_.headSha -eq $state.currentHead}).Count){
    $ci=Get-CiEvidence $pr
    $fresh=Get-PR
    if($fresh.headRefOid -ne $pr.headRefOid -or $fresh.baseRefOid -ne $pr.baseRefOid -or $fresh.changedFiles -ne $pr.changedFiles -or
       (ConvertTo-Json -InputObject $fresh.statusCheckRollup -Depth 10 -Compress) -ne (ConvertTo-Json -InputObject $pr.statusCheckRollup -Depth 10 -Compress)){throw 'CI evidence changed'}
  }
  # The current head must pass the same provider after a repair. Read only
  # maintainer-owned bindings in Git metadata, not PR-supplied configuration.
  $bindingFile=Join-Path $common 'oc-quality-providers.json'
  if((Test-Path -LiteralPath $bindingFile) -and $pr.state -eq 'OPEN' -and $pr.headRefOid -eq $state.currentHead){
    $raw=node (Join-Path $root 'src/quality-feedback.mjs') $pr.headRefOid $bindingFile
    if($LASTEXITCODE -ne 0){throw 'Quality evidence unavailable'}
    $quality=@(($raw|ConvertFrom-Json)|ForEach-Object {$_})
    $fresh=Get-PR
    if($fresh.headRefOid -ne $pr.headRefOid -or $fresh.baseRefOid -ne $pr.baseRefOid -or
       (ConvertTo-Json -InputObject $fresh.statusCheckRollup -Depth 10 -Compress) -ne (ConvertTo-Json -InputObject $pr.statusCheckRollup -Depth 10 -Compress)){throw 'Quality evidence changed'}
  }
  $inputJson=@{pr=$pr;scope=(Get-Scope);evidence=@{reviewComments=$reviews;reviewEvidenceComplete=$true;attempts=$history;changedFiles=$files;changedFilesComplete=$filesComplete;ciEvidence=$ci;qualityEvidence=$quality}}|ConvertTo-Json -Depth 40 -Compress
  $raw=$inputJson|node (Join-Path $root 'src/pr-repair.mjs')
  if($LASTEXITCODE -ne 0){throw 'Repair planning failed'}
  $raw|ConvertFrom-Json
}
function Get-Run([string]$id){
  Invoke-Json 'gh' @('run','view',$id,'-R',$repo,'--json','databaseId,displayTitle,workflowName,event,headSha,status,conclusion,url,jobs,attempt')
}
function Get-VerifiedRun($attempt){
  $run=Get-Run $attempt.runId
  if([string]$run.databaseId -ne $attempt.runId -or $run.headSha -ne $attempt.workflowSha -or $run.workflowName -ne 'Remote worker' -or
     $run.event -ne 'workflow_dispatch' -or $run.attempt -ne 1 -or $run.url -ne ('https://github.com/'+$repo+'/actions/runs/'+$attempt.runId)){throw 'Repair run identity mismatch'}
  if($attempt.dispatchKey -and $run.displayTitle -ne ('Remote worker '+$attempt.dispatchKey)){throw 'Dispatch correlation mismatch'}
  return $run
}
function Resolve-Dispatch($attempt){
  if($attempt.dispatchKey -notmatch '^repair-[a-f0-9]{32}$' -or $attempt.dispatchedAt -notmatch '^\d{4}-\d\d-\d\dT'){return 'blocked'}
  $endpoint='repos/'+$repo+'/actions/workflows/remote-worker.yml/runs?actor=parsfilo&event=workflow_dispatch&branch=main&head_sha='+$attempt.workflowSha+'&per_page=100'
  $runs=Invoke-Json 'gh' @('api',$endpoint,'--jq','{total_count,workflow_runs:[.workflow_runs[]|{id,display_title,actor:.actor.login,triggering_actor:.triggering_actor.login,path,head_sha,head_branch,run_attempt,repository:.repository.full_name,created_at,event,html_url}]}')
  $inputJson=@{attempt=$attempt;response=$runs;now=[DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fffZ')}|ConvertTo-Json -Depth 35 -Compress
  $result=$inputJson|node (Join-Path $root 'src/repair-queue.mjs') recover|ConvertFrom-Json
  if($LASTEXITCODE -ne 0){throw 'Dispatch recovery rejected'}
  if($result.state -eq 'recovered'){
    $attempt.runId=$result.runId;$attempt.phase='running';Save-State
    Write-Host ('REPAIR_DISPATCH_RECOVERED '+$Number+' '+$attempt.runId)
  }
  return [string]$result.state
}
function Bind-Run($attempt){
  if($attempt.bound){return}
  $url='https://github.com/'+$repo+'/actions/runs/'+$attempt.runId
  $message='Worker dispatch: '+$url+' | '+$attempt.workflowSha+' | task | developer | '+$repo+' | '+$attempt.headSha
  multica issue comment add $IssueId --workspace-id $WorkspaceId --content $message --idempotency-key ('worker-dispatch-'+$IssueId+'-'+$attempt.runId) --output table | Out-Null
  if($LASTEXITCODE -ne 0){throw 'Run binding failed; journal retained'}
  $attempt.bound=$true;Save-State
}
function Get-PublicationAction($attempt,$remoteHead,$prHead){
  $inputJson=@{phase=$attempt.phase;oldHead=$attempt.headSha;newHead=$attempt.newHead;remoteHead=$remoteHead;prHead=$prHead;pushCount=$attempt.pushCount;pushOutcome=$attempt.pushOutcome}|ConvertTo-Json -Compress
  $action=$inputJson|node (Join-Path $root 'src/git-publication.mjs') decide
  if($LASTEXITCODE -ne 0){throw 'Publication decision rejected'}
  return [string]($action|ConvertFrom-Json)
}
function Assert-FreshPublication($attempt){
  $fresh=Get-Plan -BeforePublish
  if($fresh.state -ne 'dispatch' -or $fresh.prompt -ne $attempt.plan.prompt -or
     (ConvertTo-Json -InputObject $fresh.sourceProof -Depth 8 -Compress) -ne (ConvertTo-Json -InputObject $attempt.plan.sourceProof -Depth 8 -Compress) -or
     (ConvertTo-Json -InputObject $fresh.checks -Depth 8 -Compress) -ne (ConvertTo-Json -InputObject $attempt.plan.checks -Depth 8 -Compress) -or
     (ConvertTo-Json -InputObject $fresh.findings -Depth 8 -Compress) -ne (ConvertTo-Json -InputObject $attempt.plan.findings -Depth 8 -Compress)){throw 'Repair evidence changed; review before publishing'}
}
function Publish-Prepared($attempt){
  if($attempt.phase -ne 'publishing' -or $attempt.headSha -ne $state.currentHead -or $attempt.newHead -notmatch '^[a-f0-9]{40}$' -or
     $attempt.pushCount -notin @(0,1)){throw 'Invalid prepared publication'}
  if((git -C $root rev-list --parents -n 1 $attempt.newHead).Trim() -ne ($attempt.newHead+' '+$attempt.headSha)){throw 'Prepared commit parent mismatch'}
  $raw=@(git -C $root diff --raw --no-abbrev $attempt.headSha $attempt.newHead --)
  if($LASTEXITCODE -ne 0 -or $raw.Count -ne 1 -or $raw[0] -notmatch ('^:100644 100644 [a-f0-9]{40} [a-f0-9]{40} M\s+'+[regex]::Escape($AllowedPath)+'$')){throw 'Prepared commit path mismatch'}
  Assert-FreshPublication $attempt
  Assert-Authorization
  $attempt.pushCount=[int]$attempt.pushCount+1;$attempt.pushOutcome='in_flight';Save-State
  Assert-Authorization
  $raw=node (Join-Path $root 'src/git-publication.mjs') $root $Branch $attempt.headSha $attempt.newHead
  $code=$LASTEXITCODE
  if($code -ne 0){$attempt.pushOutcome='local_process';Save-State;throw 'Publication preflight rejected'}
  $result=$raw|ConvertFrom-Json
  if($result.state -notin @('accepted','timeout','transport','lease_or_refusal','authentication_or_permission','local_process','unknown_failure')){throw 'Unknown publication result'}
  $attempt.pushOutcome=$result.state
  $attempt|Add-Member -NotePropertyName pushCode -NotePropertyValue $result.code -Force
  Save-State
  Write-Host ('REPAIR_PUSH_RESULT '+$Number+' '+$attempt.pushCount+' '+$result.state+' code='+$result.code)
}
function Complete-Publication($attempt,$pr){
  if($attempt.phase -ne 'publishing' -or $attempt.headSha -ne $state.currentHead -or
     $attempt.newHead -notmatch '^[a-f0-9]{40}$'){throw 'Invalid publication intent'}
  $ref='refs/heads/'+$Branch
  $lines=@(git -C $root ls-remote --exit-code origin $ref)
  if($LASTEXITCODE -ne 0 -or $lines.Count -ne 1 -or $lines[0] -notmatch ('^([a-f0-9]{40})\s+'+[regex]::Escape($ref)+'$')){throw 'Remote branch evidence unavailable'}
  $remoteHead=$Matches[1]
  $parents=@();$paths=@();$regular=$false
  if($remoteHead -eq $attempt.newHead -and $pr.headRefOid -eq $attempt.newHead){
    git -C $root fetch origin $ref | Out-Null
    if($LASTEXITCODE -ne 0 -or (git -C $root rev-parse FETCH_HEAD).Trim() -ne $attempt.newHead){throw 'Branch changed during reconciliation'}
    $line=(git -C $root rev-list --parents -n 1 $attempt.newHead).Trim()
    if($LASTEXITCODE -ne 0){throw 'Repair commit unavailable'}
    $parts=$line -split ' '
    if($parts[0] -ne $attempt.newHead){throw 'Commit evidence mismatch'}
    $parents=@($parts|Select-Object -Skip 1)
    $paths=@(git -C $root diff --name-only $attempt.headSha $attempt.newHead --)
    if($LASTEXITCODE -ne 0){throw 'Repair path evidence unavailable'}
    $raw=@(git -C $root diff --raw --no-abbrev $attempt.headSha $attempt.newHead --)
    if($LASTEXITCODE -ne 0){throw 'Repair mode evidence unavailable'}
    $regular=$raw.Count -eq 1 -and $raw[0] -match ('^:100644 100644 [a-f0-9]{40} [a-f0-9]{40} M\s+'+[regex]::Escape($AllowedPath)+'$')
  }
  $inputJson=@{scope=(Get-Scope);attempt=$attempt;pr=$pr;remoteHead=$remoteHead;parents=$parents;changedPaths=$paths;regularFileEdit=$regular}|ConvertTo-Json -Depth 40 -Compress
  $verified=$inputJson|node (Join-Path $root 'src/pr-repair.mjs') reconcile|ConvertFrom-Json
  if($LASTEXITCODE -ne 0){throw 'Publication reconciliation rejected'}
  if($verified.state -eq 'waiting'){
    $action=Get-PublicationAction $attempt $remoteHead $pr.headRefOid
    if($action -eq 'push'){return 'not_published'}
    if($action -eq 'blocked'){return 'blocked'}
    return 'waiting'
  }
  if($verified.state -ne 'published' -or $verified.headSha -ne $attempt.newHead){throw 'Unexpected publication state'}
  $attempt.phase='published';$state.currentHead=$attempt.newHead;Save-State
  return 'published'
}
function Apply-Repair($attempt,$run){
  # Apply only to a temporary index: never check out or execute model-generated code.
  $folder=Join-Path $env:TEMP ('oc-repair-'+[guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $folder | Out-Null
  $oldIndex=$env:GIT_INDEX_FILE
  try{
    gh run download $attempt.runId -R $repo -n ('worker-result-'+$attempt.runId) -D $folder | Out-Null
    if($LASTEXITCODE -ne 0){throw 'Repair artifact unavailable'}
    $receipt=Get-Content -Raw (Join-Path $folder 'result.json')|ConvertFrom-Json
    $candidate=node (Join-Path $root 'src/patch-policy.mjs') $repo $state.currentHead $folder|ConvertFrom-Json
    if($LASTEXITCODE -ne 0 -or !$candidate.readyForReview){throw 'Invalid repair candidate'}
    git -C $root fetch origin ('refs/heads/'+$Branch) | Out-Null
    if($LASTEXITCODE -ne 0 -or (git -C $root rev-parse FETCH_HEAD).Trim() -ne $state.currentHead){throw 'Branch changed before application'}
    $env:GIT_INDEX_FILE=Join-Path $folder 'index'
    git -C $root read-tree $state.currentHead
    if($LASTEXITCODE -ne 0){throw 'Temporary index setup failed'}
    $patch=Join-Path $folder 'patch.diff'
    $stats=@(git -C $root apply --numstat -- $patch)
    if($LASTEXITCODE -ne 0 -or $stats.Count -ne 1 -or $stats[0] -notmatch ('^[0-9]+\s+[0-9]+\s+'+[regex]::Escape($AllowedPath)+'$')){throw 'Patch paths outside approved file'}
    git -C $root apply --cached --check -- $patch
    if($LASTEXITCODE -ne 0){throw 'Patch does not apply'}
    git -C $root apply --cached -- $patch
    if($LASTEXITCODE -ne 0){throw 'Patch apply failed'}
    $paths=@(git -C $root diff --cached --name-only $state.currentHead --)
    $raw=@(git -C $root diff --cached --raw --no-abbrev $state.currentHead --)
    if($LASTEXITCODE -ne 0 -or $raw.Count -ne 1 -or $raw[0] -notmatch ('^:100644 100644 [a-f0-9]{40} [a-f0-9]{40} M\s+'+[regex]::Escape($AllowedPath)+'$')){throw 'Only a regular existing file edit is authorized'}
    $verify=@{scope=(Get-Scope);plan=$attempt.plan;run=$run;receipt=$receipt;candidate=$candidate;changedPaths=$paths;parentSha=$state.currentHead}|ConvertTo-Json -Depth 40 -Compress
    $verified=$verify|node (Join-Path $root 'src/pr-repair.mjs') verify|ConvertFrom-Json
    if($LASTEXITCODE -ne 0 -or $verified.state -ne 'candidate_verified'){throw 'Repair verification failed'}
    git -C $root diff --cached --check $state.currentHead --
    if($LASTEXITCODE -ne 0){throw 'Patch whitespace failure'}
    if((git -C $root var GIT_AUTHOR_IDENT) -notmatch '^parsfilo <64752841\+parsfilo@users.noreply.github.com> ' -or (git -C $root var GIT_COMMITTER_IDENT) -notmatch '^parsfilo <64752841\+parsfilo@users.noreply.github.com> '){throw 'Unverified commit identity'}
    $tree=(git -C $root write-tree).Trim()
    if($LASTEXITCODE -ne 0 -or $tree -notmatch '^[a-f0-9]{40}$'){throw 'Repair tree failed'}
    $commit=(git -C $root -c commit.gpgsign=false commit-tree $tree -p $state.currentHead -m 'Repair failed worker validation').Trim()
    if($LASTEXITCODE -ne 0 -or $commit -notmatch '^[a-f0-9]{40}$'){throw 'Repair commit failed'}
    $env:GIT_INDEX_FILE=$oldIndex
    if((git -C $root rev-parse ($commit+'^')).Trim() -ne $state.currentHead){throw 'Repair parent mismatch'}
    Assert-FreshPublication $attempt
    # Persist the exact prepared commit before any network mutation.
    $attempt.phase='publishing';$attempt.newHead=$commit
    $attempt|Add-Member -NotePropertyName pushCount -NotePropertyValue 0 -Force
    $attempt|Add-Member -NotePropertyName pushOutcome -NotePropertyValue 'prepared' -Force
    Save-State
    Publish-Prepared $attempt
    $publication=Complete-Publication $attempt (Get-PR)
    if($publication -eq 'published'){Write-Output ('REPAIR_PUSHED_SAME_PR '+$Number+' '+$commit)}
    elseif($publication -eq 'blocked'){throw 'Publication blocked; journal retained'}
    else{Write-Output ('REPAIR_PUBLICATION_PENDING '+$Number+' '+$commit)}
  }finally{
    $env:GIT_INDEX_FILE=$oldIndex
    Remove-Item -LiteralPath $folder -Recurse -Force -ErrorAction SilentlyContinue
  }
}
$prLock=$null
try{
  $prLock=[IO.File]::Open((Join-Path $common ('oc-pr-repair-'+$Number+'.lock')),[IO.FileMode]::OpenOrCreate,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)
  if(Test-Path -LiteralPath (Join-Path $common ('oc-repair-archive-'+$Number+'.json'))){throw 'Repair permanently retired'}
  if(Test-Path -LiteralPath $journal){
    $state=Get-Content -Raw -LiteralPath $journal|ConvertFrom-Json
    if($state.version -ne 1 -or $state.number -ne $Number -or $state.repository -ne $repo -or
       $state.initialHead -ne $ExpectedHead -or $state.branch -ne $Branch -or $state.allowedPath -ne $AllowedPath -or
       $state.currentHead -notmatch '^[a-f0-9]{40}$' -or @($state.attempts).Count -gt 2 -or
       $state.model -ne $Model -or $state.issue -ne $IssueId -or $state.workspace -ne $WorkspaceId -or $state.project -ne $ProjectId){throw 'Journal scope mismatch'}
  }else{
    $state=[pscustomobject]@{version=1;repository=$repo;number=$Number;initialHead=$ExpectedHead;currentHead=$ExpectedHead;branch=$Branch;allowedPath=$AllowedPath;model=$Model;issue=$IssueId;workspace=$WorkspaceId;project=$ProjectId;attempts=@()}
  }
  Assert-Authorization
  if(!$Execute){Get-Plan|ConvertTo-Json -Depth 15 -Compress;exit 0}
  if($WorkspaceId -notmatch '^[a-f0-9-]{36}$' -or $ProjectId -notmatch '^[a-f0-9-]{36}$' -or $IssueId -notmatch '^[A-Z][A-Z0-9]+-[1-9][0-9]*$'){throw 'Explicit Multica issue scope required'}
  $issue=Invoke-Json 'multica' @('issue','get',$IssueId,'--workspace-id',$WorkspaceId,'--output','json')
  if($issue.identifier -ne $IssueId -or $issue.workspace_id -ne $WorkspaceId -or $issue.project_id -ne $ProjectId -or
     $issue.assignee_id -or $issue.status -notin @('backlog','todo','in_progress','in_review')){throw 'Issue not available for repair'}
  $env:GH_TOKEN=gh auth token --hostname github.com --user parsfilo
  if($LASTEXITCODE -ne 0 -or !$env:GH_TOKEN -or (gh api user --jq .login) -ne 'parsfilo'){throw 'Wrong GitHub identity'}
  $env:GIT_TERMINAL_PROMPT='0'
  if($env:GIT_DIR -or $env:GIT_WORK_TREE -or $env:GIT_INDEX_FILE){throw 'Unexpected Git environment'}
  if((git -C $root symbolic-ref --short HEAD).Trim() -ne 'main' -or (git -C $root status --porcelain --untracked-files=no)){throw 'Execute requires clean canonical main'}
  git -C $root fetch origin main | Out-Null
  if($LASTEXITCODE -ne 0 -or (git -C $root rev-parse HEAD).Trim() -ne (git -C $root rev-parse origin/main).Trim()){throw 'Controller must be synchronized to main'}
  for($poll=0;$poll -lt $MaxPolls;$poll++){
    Assert-Authorization
    $pr=Get-PR
    $pending=@($state.attempts|Where-Object {$_.phase -in @('intent','running','publishing')})
    if($pending.Count -gt 1){throw 'Multiple pending attempts'}
    if($pending.Count -eq 1 -and $pending[0].phase -eq 'publishing'){
      $publication=Complete-Publication $pending[0] $pr
      if($publication -eq 'not_published'){
        Publish-Prepared $pending[0]
        $publication=Complete-Publication $pending[0] (Get-PR)
      }
      if($publication -eq 'published'){Write-Output ('REPAIR_PUBLICATION_RECONCILED '+$Number+' '+$state.currentHead)}
      elseif($publication -eq 'blocked'){Write-Output 'REPAIR_BLOCKED_PUBLICATION';exit 20}
      else{Write-Output ('REPAIR_PUBLICATION_PENDING '+$Number);if($poll+1 -lt $MaxPolls){Start-Sleep -Seconds $PollSeconds}}
      continue
    }
    if($pr.headRefOid -ne $state.currentHead -or $pr.headRefName -ne $Branch -or $pr.state -ne 'OPEN' -or $pr.isDraft -or $pr.isCrossRepository -ne $false -or $pr.headRepository.nameWithOwner -ne $repo -or $pr.author.login -ne 'parsfilo' -or $pr.baseRefName -ne 'main'){throw 'PR changed; no automatic mutation'}
    if($pending.Count){
      $attempt=$pending[0]
      if($attempt.headSha -ne $state.currentHead){throw 'Pending head mismatch'}
      if($attempt.phase -eq 'intent'){
        $resolution=Resolve-Dispatch $attempt
        if($resolution -eq 'blocked'){Write-Output 'REPAIR_BLOCKED_DISPATCH_UNCONFIRMED';exit 20}
        if($resolution -eq 'waiting'){Write-Output 'REPAIR_DISPATCH_PENDING';if($poll+1 -lt $MaxPolls){Start-Sleep -Seconds $PollSeconds};continue}
        if($resolution -ne 'recovered'){throw 'Invalid dispatch recovery state'}
      }
      if($attempt.phase -ne 'running' -or $attempt.runId -notmatch '^[1-9][0-9]{0,15}$'){throw 'Invalid pending repair'}
      $run=Get-VerifiedRun $attempt
      Bind-Run $attempt
      if($run.status -ne 'completed'){if($poll+1 -lt $MaxPolls){Start-Sleep -Seconds $PollSeconds};continue}
      if($run.conclusion -ne 'success'){
        $attempt.phase='stopped';Save-State;Write-Output 'REPAIR_STOPPED_WORKER_FAILURE';exit 21
      }
      Apply-Repair $attempt $run
      if($poll+1 -lt $MaxPolls){Start-Sleep -Seconds $PollSeconds};continue
    }
    $plan=Get-Plan
    if($plan.state -eq 'ready'){Write-Output ('PR_READY_FOR_INDEPENDENT_REVIEW '+$Number+' '+$state.currentHead);exit 0}
    if($plan.state -eq 'waiting'){if($poll+1 -lt $MaxPolls){Start-Sleep -Seconds $PollSeconds};continue}
    if($plan.state -ne 'dispatch'){Write-Output ('REPAIR_BLOCKED '+$plan.reason);exit 20}
    git -C $root fetch origin main | Out-Null
    if($LASTEXITCODE -ne 0){throw 'Workflow revision unavailable'}
    $workflowSha=(git -C $root rev-parse origin/main).Trim()
    if($workflowSha -ne (git -C $root rev-parse HEAD).Trim()){throw 'Controller must be synchronized to main'}
    if(!(Test-HostedCapacity)){
      Write-Output 'REPAIR_HOSTED_CAPACITY_WAITING'
      if($poll+1 -lt $MaxPolls){Start-Sleep -Seconds $PollSeconds}
      continue
    }
    if((Get-PR).headRefOid -ne $state.currentHead){throw 'Head drift before dispatch'}
    Assert-Authorization
    $attempt=[pscustomobject]@{headSha=$state.currentHead;phase='intent';workflowSha=$workflowSha;runId='';newHead='';bound=$false;plan=$plan;dispatchKey=('repair-'+[guid]::NewGuid().ToString('N'));dispatchedAt=[DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fffZ')}
    $state.attempts=@($state.attempts)+@($attempt);Save-State
    Assert-Authorization
    $output=gh workflow run remote-worker.yml -R $repo --ref main -f mode=task -f profile=developer -f ('target_repository='+$repo) -f ('target_sha='+$state.currentHead) -f ('model='+$Model) -f ('prompt='+$plan.prompt) -f ('dispatch_key='+$attempt.dispatchKey)
    $dispatchExit=$LASTEXITCODE
    $url=($output|Out-String).Trim()
    if($dispatchExit -ne 0 -or $url -notmatch '^https://github.com/parsfilo/oc-worker/actions/runs/([1-9][0-9]*)$'){
      Write-Output 'REPAIR_DISPATCH_PENDING';if($poll+1 -lt $MaxPolls){Start-Sleep -Seconds $PollSeconds};continue
    }
    $attempt.runId=$Matches[1];$attempt.phase='running';Save-State
    # The run can be accepted before the read API exposes its identity.
    # Keep the recorded run and let the next bounded tick verify it again.
    try{$null=Get-VerifiedRun $attempt;Bind-Run $attempt}
    catch{Write-Output ('REPAIR_BIND_PENDING '+$Number+' '+$attempt.runId);if($poll+1 -lt $MaxPolls){Start-Sleep -Seconds $PollSeconds};continue}
    Write-Output ('REPAIR_DISPATCHED '+$Number+' '+$attempt.runId)
    if($poll+1 -lt $MaxPolls){Start-Sleep -Seconds $PollSeconds}
  }
  Write-Output 'REPAIR_POLL_BUDGET_EXHAUSTED_JOURNAL_RETAINED';exit 10
}finally{
  $env:GH_TOKEN=$oldToken
  $env:GIT_TERMINAL_PROMPT=$oldPrompt
  if($prLock){$prLock.Dispose()}
  $mutex.ReleaseMutex();$mutex.Dispose()
}
