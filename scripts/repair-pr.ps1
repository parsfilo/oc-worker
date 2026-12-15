param(
  [Parameter(Mandatory=$true)][int]$Number,
  [Parameter(Mandatory=$true)][string]$ExpectedHead,
  [Parameter(Mandatory=$true)][string]$Branch,
  [Parameter(Mandatory=$true)][string]$AllowedPath,
  [string]$WorkspaceId='',
  [string]$ProjectId='',
  [string]$IssueId='',
  [string]$Model='opencode/deepseek-v4.1-flash-free',
  [switch]$Execute,
  [ValidateRange(1,150)][int]$MaxPolls=90,
  [ValidateRange(5,60)][int]$PollSeconds=10
)
$ErrorActionPreference='Stop'
$repo='parsfilo/oc-worker'
$root=Split-Path $PSScriptRoot -Parent
if((git -C $root remote get-url origin) -ne 'https://github.com/parsfilo/oc-worker.git'){throw 'Wrong controller checkout'}
if($Number -lt 1 -or $ExpectedHead -notmatch '^[a-f0-9]{40}$' -or $Branch -notmatch '^(worker|repair)/[A-Za-z0-9][A-Za-z0-9_-]{0,80}$' -or $AllowedPath -notmatch '^test/[A-Za-z0-9_-]+\.test\.mjs$' -or $Model -notmatch '^opencode/[a-z0-9][a-z0-9._-]*$'){throw 'Invalid repair scope'}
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
function Get-PR {
  Invoke-Json 'gh' @('pr','view',[string]$Number,'-R',$repo,'--json','number,state,isDraft,headRefOid,headRefName,baseRefName,headRepository,headRepositoryOwner,isCrossRepository,author,mergeStateStatus,reviewDecision,statusCheckRollup,comments,url')
}
function Get-Scope {
  @{repository=$repo;number=$Number;headSha=[string]$state.currentHead;branch=$Branch;allowedPath=$AllowedPath}
}
function Get-Plan {
  $pr=Get-PR
  $reviews=@()
  for($page=1;$page -le 3;$page++){
    $items=@((Invoke-Json 'gh' @('api',('repos/'+$repo+'/pulls/'+$Number+'/comments?per_page=100&page='+$page)))|ForEach-Object {$_})
    $reviews+=$items
    if($items.Count -lt 100){break}
    if($page -eq 3){throw 'Review evidence exceeds bounded scope'}
  }
  $inputJson=@{pr=$pr;scope=(Get-Scope);evidence=@{reviewComments=$reviews;reviewEvidenceComplete=$true;attempts=@($state.attempts)}}|ConvertTo-Json -Depth 40 -Compress
  $raw=$inputJson|node (Join-Path $root 'src/pr-repair.mjs')
  if($LASTEXITCODE -ne 0){throw 'Repair planning failed'}
  $raw|ConvertFrom-Json
}
function Get-Run([string]$id){
  Invoke-Json 'gh' @('run','view',$id,'-R',$repo,'--json','databaseId,workflowName,event,headSha,status,conclusion,url,jobs,attempt')
}
function Bind-Run($attempt){
  if($attempt.bound){return}
  $url='https://github.com/'+$repo+'/actions/runs/'+$attempt.runId
  $message='Worker dispatch: '+$url+' | '+$attempt.workflowSha+' | task | developer | '+$repo+' | '+$attempt.headSha
  multica issue comment add $IssueId --workspace-id $WorkspaceId --content $message --idempotency-key ('worker-dispatch-'+$IssueId+'-'+$attempt.runId) --output table | Out-Null
  if($LASTEXITCODE -ne 0){throw 'Run binding failed; journal retained'}
  $attempt.bound=$true;Save-State
}
function Apply-Repair($attempt,$run){
  # Never execute model-authored code on this credential-bearing controller.
  $folder=Join-Path $env:TEMP ('oc-repair-'+[guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $folder | Out-Null
  try{
    gh run download $attempt.runId -R $repo -n ('worker-result-'+$attempt.runId) -D $folder | Out-Null
    if($LASTEXITCODE -ne 0){throw 'Repair artifact unavailable'}
    $receipt=Get-Content -Raw (Join-Path $folder 'result.json')|ConvertFrom-Json
    $candidate=node (Join-Path $root 'src/patch-policy.mjs') $repo $state.currentHead $folder|ConvertFrom-Json
    if($LASTEXITCODE -ne 0 -or !$candidate.readyForReview){throw 'Invalid repair candidate'}
    git -C $root fetch origin ('refs/heads/'+$Branch) | Out-Null
    if($LASTEXITCODE -ne 0 -or (git -C $root rev-parse FETCH_HEAD).Trim() -ne $state.currentHead){throw 'Branch changed before application'}
    $worktree=Join-Path $env:USERPROFILE ('Desktop/OPS_WORKSPACE/GITHUB/.worktrees/parsfilo/oc-worker/repair-'+$Number+'-'+$attempt.runId)
    if(Test-Path -LiteralPath $worktree){throw 'Existing repair worktree; inspect manually'}
    New-Item -ItemType Directory -Force -Path (Split-Path $worktree -Parent)|Out-Null
    $hooks=Join-Path $folder 'no-hooks';New-Item -ItemType Directory -Path $hooks|Out-Null
    git -C $root -c ('core.hooksPath='+$hooks) worktree add --detach $worktree $state.currentHead | Out-Null
    if($LASTEXITCODE -ne 0){throw 'Repair worktree failed'}
    $patch=Join-Path $folder 'patch.diff'
    $stats=@(git -C $worktree apply --numstat -- $patch)
    if($LASTEXITCODE -ne 0 -or $stats.Count -ne 1 -or $stats[0] -notmatch ('^[0-9]+\s+[0-9]+\s+'+[regex]::Escape($AllowedPath)+'$')){throw 'Patch paths outside approved file'}
    git -C $worktree apply --index --check -- $patch
    if($LASTEXITCODE -ne 0){throw 'Patch does not apply'}
    git -C $worktree apply --index -- $patch
    if($LASTEXITCODE -ne 0){throw 'Patch apply failed'}
    $paths=@(git -C $worktree diff --cached --name-only)
    $raw=@(git -C $worktree diff --cached --raw --no-abbrev)
    if($LASTEXITCODE -ne 0 -or $raw.Count -ne 1 -or $raw[0] -notmatch ('^:100644 100644 [a-f0-9]{40} [a-f0-9]{40} M\s+'+[regex]::Escape($AllowedPath)+'$')){throw 'Only a regular existing file edit is authorized'}
    $verify=@{scope=(Get-Scope);plan=$attempt.plan;run=$run;receipt=$receipt;candidate=$candidate;changedPaths=$paths;parentSha=(git -C $worktree rev-parse HEAD).Trim()}|ConvertTo-Json -Depth 40 -Compress
    $verified=$verify|node (Join-Path $root 'src/pr-repair.mjs') verify|ConvertFrom-Json
    if($LASTEXITCODE -ne 0 -or $verified.state -ne 'candidate_verified'){throw 'Repair verification failed'}
    git -C $worktree diff --cached --check
    if($LASTEXITCODE -ne 0){throw 'Patch whitespace failure'}
    if((git -C $worktree var GIT_AUTHOR_IDENT) -notmatch '^parsfilo <64752841\+parsfilo@users.noreply.github.com> ' -or (git -C $worktree var GIT_COMMITTER_IDENT) -notmatch '^parsfilo <64752841\+parsfilo@users.noreply.github.com> '){throw 'Unverified commit identity'}
    git -C $worktree -c ('core.hooksPath='+$hooks) -c commit.gpgsign=false commit -m 'Repair failed worker validation' | Out-Null
    if($LASTEXITCODE -ne 0){throw 'Repair commit failed'}
    $commit=(git -C $worktree rev-parse HEAD).Trim()
    if((git -C $worktree rev-parse 'HEAD^').Trim() -ne $state.currentHead -or (Get-PR).headRefOid -ne $state.currentHead){throw 'Head drift before push'}
    # Exact-head compare-and-swap, and the new commit is a verified direct descendant.
    $attempt.phase='publishing';$attempt.newHead=$commit;Save-State
    git -C $worktree -c credential.helper= -c 'credential.helper=!gh auth git-credential' -c ('core.hooksPath='+$hooks) push ('--force-with-lease=refs/heads/'+$Branch+':'+$state.currentHead) origin ('HEAD:refs/heads/'+$Branch)
    if($LASTEXITCODE -ne 0){throw 'Repair push failed; reconcile journal'}
    if((Get-PR).headRefOid -ne $commit){throw 'Pushed head not yet confirmed; reconcile journal'}
    $attempt.phase='published';$state.currentHead=$commit;Save-State
    git -C $root worktree remove $worktree
    if($LASTEXITCODE -ne 0){throw 'Repair worktree retained'}
    Write-Output ('REPAIR_PUSHED_SAME_PR '+$Number+' '+$commit)
  }finally{Remove-Item -LiteralPath $folder -Recurse -Force -ErrorAction SilentlyContinue}
}
try{
  if(Test-Path -LiteralPath $journal){
    $state=Get-Content -Raw -LiteralPath $journal|ConvertFrom-Json
    if($state.version -ne 1 -or $state.number -ne $Number -or $state.repository -ne $repo -or
       $state.initialHead -ne $ExpectedHead -or $state.branch -ne $Branch -or $state.allowedPath -ne $AllowedPath -or
       $state.currentHead -notmatch '^[a-f0-9]{40}$' -or @($state.attempts).Count -gt 2 -or
       $state.model -ne $Model -or $state.issue -ne $IssueId -or $state.workspace -ne $WorkspaceId -or $state.project -ne $ProjectId){throw 'Journal scope mismatch'}
  }else{
    $state=[pscustomobject]@{version=1;repository=$repo;number=$Number;initialHead=$ExpectedHead;currentHead=$ExpectedHead;branch=$Branch;allowedPath=$AllowedPath;model=$Model;issue=$IssueId;workspace=$WorkspaceId;project=$ProjectId;attempts=@()}
  }
  if(!$Execute){Get-Plan|ConvertTo-Json -Depth 15 -Compress;exit 0}
  if($WorkspaceId -notmatch '^[a-f0-9-]{36}$' -or $ProjectId -notmatch '^[a-f0-9-]{36}$' -or $IssueId -notmatch '^[A-Z][A-Z0-9]+-[1-9][0-9]*$'){throw 'Explicit Multica issue scope required'}
  $issue=Invoke-Json 'multica' @('issue','get',$IssueId,'--workspace-id',$WorkspaceId,'--output','json')
  if($issue.identifier -ne $IssueId -or $issue.workspace_id -ne $WorkspaceId -or $issue.project_id -ne $ProjectId -or
     $issue.assignee_id -or $issue.status -notin @('backlog','todo','in_progress','in_review')){throw 'Issue not available for repair'}
  $env:GH_TOKEN=gh auth token --hostname github.com --user parsfilo
  if($LASTEXITCODE -ne 0 -or !$env:GH_TOKEN -or (gh api user --jq .login) -ne 'parsfilo'){throw 'Wrong GitHub identity'}
  $env:GIT_TERMINAL_PROMPT='0'
  for($poll=0;$poll -lt $MaxPolls;$poll++){
    $pr=Get-PR
    if($pr.headRefOid -ne $state.currentHead -or $pr.headRefName -ne $Branch -or $pr.state -ne 'OPEN' -or $pr.isDraft -or $pr.isCrossRepository -ne $false -or $pr.headRepository.nameWithOwner -ne $repo -or $pr.author.login -ne 'parsfilo' -or $pr.baseRefName -ne 'main'){throw 'PR changed; no automatic mutation'}
    $pending=@($state.attempts|Where-Object {$_.phase -in @('intent','running','publishing')})
    if($pending.Count -gt 1){throw 'Multiple pending attempts'}
    if($pending.Count){
      $attempt=$pending[0]
      if($attempt.phase -ne 'running' -or $attempt.runId -notmatch '^[1-9][0-9]{0,15}$' -or $attempt.headSha -ne $state.currentHead){throw 'Ambiguous dispatch or push; reconcile journal manually'}
      $run=Get-Run $attempt.runId
      if([string]$run.databaseId -ne $attempt.runId -or $run.headSha -ne $attempt.workflowSha -or $run.workflowName -ne 'Remote worker' -or
         $run.event -ne 'workflow_dispatch' -or $run.attempt -ne 1 -or $run.url -ne ('https://github.com/'+$repo+'/actions/runs/'+$attempt.runId)){throw 'Repair run identity mismatch'}
      Bind-Run $attempt
      if($run.status -ne 'completed'){Start-Sleep -Seconds $PollSeconds;continue}
      if($run.conclusion -ne 'success'){
        $attempt.phase='stopped';Save-State;Write-Output 'REPAIR_STOPPED_WORKER_FAILURE';exit 2
      }
      Apply-Repair $attempt $run
      Start-Sleep -Seconds $PollSeconds;continue
    }
    $plan=Get-Plan
    if($plan.state -eq 'ready'){Write-Output ('PR_READY_FOR_INDEPENDENT_REVIEW '+$Number+' '+$state.currentHead);exit 0}
    if($plan.state -eq 'waiting'){Start-Sleep -Seconds $PollSeconds;continue}
    if($plan.state -ne 'dispatch'){Write-Output ('REPAIR_BLOCKED '+$plan.reason);exit 2}
    git -C $root fetch origin main | Out-Null
    if($LASTEXITCODE -ne 0){throw 'Workflow revision unavailable'}
    $workflowSha=(git -C $root rev-parse origin/main).Trim()
    if($workflowSha -ne (git -C $root rev-parse HEAD).Trim()){throw 'Controller must be synchronized to main'}
    if((Get-PR).headRefOid -ne $state.currentHead){throw 'Head drift before dispatch'}
    $attempt=[pscustomobject]@{headSha=$state.currentHead;phase='intent';workflowSha=$workflowSha;runId='';newHead='';bound=$false;plan=$plan}
    $state.attempts=@($state.attempts)+@($attempt);Save-State
    $output=gh workflow run remote-worker.yml -R $repo --ref main -f mode=task -f profile=developer -f ('target_repository='+$repo) -f ('target_sha='+$state.currentHead) -f ('model='+$Model) -f ('prompt='+$plan.prompt)
    if($LASTEXITCODE -ne 0){throw 'Dispatch ambiguous; journal retained'}
    $url=($output|Out-String).Trim()
    if($url -notmatch '^https://github.com/parsfilo/oc-worker/actions/runs/([1-9][0-9]*)$'){throw 'Dispatch identity unavailable; journal retained'}
    $attempt.runId=$Matches[1];$attempt.phase='running';Save-State
    Bind-Run $attempt
    Write-Output ('REPAIR_DISPATCHED '+$Number+' '+$attempt.runId)
    Start-Sleep -Seconds $PollSeconds
  }
  Write-Output 'REPAIR_POLL_BUDGET_EXHAUSTED_JOURNAL_RETAINED';exit 2
}finally{
  $env:GH_TOKEN=$oldToken
  $env:GIT_TERMINAL_PROMPT=$oldPrompt
  $mutex.ReleaseMutex();$mutex.Dispose()
}
