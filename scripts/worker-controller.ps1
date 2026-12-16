param(
  [Parameter(Mandatory=$true)][ValidateSet('dispatch','complete')][string]$Operation,
  [Parameter(Mandatory=$true)][string]$WorkspaceId,
  [Parameter(Mandatory=$true)][string]$ProjectId,
  [Parameter(Mandatory=$true)][string]$IssueId,
  [ValidateSet('bootstrap','smoke','task','telemetry-probe')][string]$Mode='bootstrap',
  [ValidateSet('developer','review','qa','ui','ci','dependencies')][string]$Profile='developer',
  [string]$TargetRepository='parsfilo/oc-worker',
  [string]$TargetSha='',
  [string]$Model='auto',
  [string]$PublicPrompt='',
  [string]$QualityScopeFile='',
  [string]$RunId='',
  [switch]$Follow
)
$ErrorActionPreference='Stop'
$repo='parsfilo/oc-worker'
if($WorkspaceId -notmatch '^[a-f0-9-]{36}$' -or $ProjectId -notmatch '^[a-f0-9-]{36}$' -or $IssueId -notmatch '^[A-Z][A-Z0-9]+-[1-9][0-9]*$'){throw 'Invalid Multica scope'}
$root=Split-Path $PSScriptRoot -Parent
if((git -C $root remote get-url origin) -ne 'https://github.com/parsfilo/oc-worker.git'){throw 'Untrusted controller checkout'}
$issue=multica issue get $IssueId --workspace-id $WorkspaceId --output json | ConvertFrom-Json
if($LASTEXITCODE -ne 0 -or $issue.workspace_id -ne $WorkspaceId -or $issue.project_id -ne $ProjectId -or $issue.identifier -ne $IssueId){throw 'Issue scope mismatch'}
$rawComments=multica issue comment list $IssueId --workspace-id $WorkspaceId --output json
if($LASTEXITCODE -ne 0){throw 'Issue comments unavailable'}
$parsedComments=ConvertFrom-Json -InputObject ($rawComments | Out-String)
$comments=@($parsedComments | ForEach-Object {$_})
if($LASTEXITCODE -ne 0){throw 'Comments unavailable'}
function Get-RunDetails([string]$id){
  $details=gh run view $id -R $repo --json 'databaseId,workflowName,event,headSha,status,conclusion,url,jobs,displayTitle,attempt' | ConvertFrom-Json
  if($LASTEXITCODE -ne 0){throw 'GitHub lookup failed'}
  if([string]$details.databaseId -ne $id -or $details.workflowName -ne 'Remote worker' -or $details.event -ne 'workflow_dispatch' -or $details.url -ne ('https://github.com/'+$repo+'/actions/runs/'+$id)){throw 'Untrusted run identity'}
  return $details
}
if($Operation -eq 'dispatch'){
  if($issue.status -notin @('backlog','todo','in_progress') -or $issue.assignee_id){throw 'Issue cannot be manually dispatched'}
  $priorDispatches=@($comments | Where-Object {$_.content -match '^Worker dispatch: https://github.com/parsfilo/oc-worker/actions/runs/[0-9]+'})
  if($priorDispatches.Count -ge 3){throw 'Retry limit reached for issue'}
  foreach($prior in $priorDispatches){
    $match=[regex]::Match($prior.content,'^Worker dispatch: https://github.com/parsfilo/oc-worker/actions/runs/([1-9][0-9]*)')
    if(!$match.Success){throw 'Malformed prior dispatch record'}
    $oldRun=Get-RunDetails $match.Groups[1].Value
    if($oldRun.status -ne 'completed' -or $oldRun.conclusion -ne 'failure'){throw 'Prior dispatch not failed; no duplicate run'}
  }
  $qualityEnvelope=''
  if($QualityScopeFile){
    if($Mode -ne 'task' -or $Profile -ne 'developer' -or $PublicPrompt -or !$TargetSha){throw 'Explicit quality task scope required'}
    # Scope comes from the trusted task owner, never from issue comments or target files.
    $exe=Join-Path $PSHOME 'powershell.exe'
    $prepared=& $exe -NoProfile -NonInteractive -File (Join-Path $root 'scripts/query-target-quality.ps1') -ScopeFile $QualityScopeFile -PrepareTask
    if($LASTEXITCODE -ne 0){throw 'Quality task preparation failed'}
    $quality=$prepared|ConvertFrom-Json
    if($quality.repository -ne $TargetRepository -or $quality.headSha -ne $TargetSha){throw 'Quality task scope mismatch'}
    if($quality.state -eq 'no_actionable_findings'){Write-Output 'QUALITY_TASK_NO_ACTIONABLE_FINDINGS';exit 0}
    if($quality.state -eq 'requires_review'){Write-Output 'QUALITY_TASK_REQUIRES_REVIEW';exit 0}
    if($quality.state -ne 'ready_for_dispatch' -or !$quality.prompt){throw 'Quality task scope mismatch'}
    $PublicPrompt=$quality.prompt
    $qualityEnvelope=[string]$quality.qualityEnvelope
    if($qualityEnvelope -notmatch '^[A-Za-z0-9_-]{1,8192}$'){throw 'Missing quality query envelope'}
  }
  $old=@{}
  foreach($key in @('OC_MODE','OC_PROFILE','OC_TARGET_REPO','OC_TARGET_SHA','OC_MODEL','OC_PROMPT','OC_QUALITY_ENVELOPE')){
    $old[$key]=[Environment]::GetEnvironmentVariable($key,'Process')
  }
  try{
    $env:OC_MODE=$Mode;$env:OC_PROFILE=$Profile;$env:OC_TARGET_REPO=$TargetRepository
    $env:OC_TARGET_SHA=$TargetSha;$env:OC_MODEL=$Model;$env:OC_PROMPT=$PublicPrompt;$env:OC_QUALITY_ENVELOPE=$qualityEnvelope
    node (Join-Path $root 'src/remote-run.mjs') validate | Out-Null
    if($LASTEXITCODE -ne 0){throw 'Rejected public task envelope'}
  }finally{
    foreach($key in $old.Keys){[Environment]::SetEnvironmentVariable($key,$old[$key],'Process')}
  }
  $previous=gh api user --jq .login
  if($LASTEXITCODE -ne 0 -or !$previous){throw 'Unknown GitHub identity'}
  try{
    if($previous -ne 'parsfilo'){
      gh auth switch --hostname github.com --user parsfilo | Out-Null
      if($LASTEXITCODE -ne 0){throw 'Account switch failed'}
    }
    if((gh api user --jq .login) -ne 'parsfilo'){throw 'Wrong dispatch identity'}
    if($QualityScopeFile){
      $fresh=gh api ('repos/'+$TargetRepository+'/pulls/'+$quality.number)|ConvertFrom-Json
      if($LASTEXITCODE -ne 0 -or $fresh.state -ne 'open' -or $fresh.number -ne $quality.number -or
         $fresh.head.sha -ne $TargetSha -or $fresh.base.sha -ne $quality.baseSha -or
         $fresh.head.repo.id -ne $quality.repositoryId -or $fresh.base.repo.id -ne $quality.repositoryId -or
         $fresh.head.repo.full_name -cne $TargetRepository -or $fresh.base.repo.full_name -cne $TargetRepository -or
         $fresh.head.repo.private -ne $false -or $fresh.base.repo.private -ne $false){throw 'Quality target changed before dispatch'}
    }
    $argsList=@('workflow','run','remote-worker.yml','-R',$repo,'--ref','main',
      '-f',('mode='+$Mode),'-f',('profile='+$Profile),'-f',('target_repository='+$TargetRepository),
      '-f',('target_sha='+$TargetSha),'-f',('model='+$Model),'-f',('prompt='+$PublicPrompt))
    $dispatchKey=''
    if($qualityEnvelope){
      $dispatchKey='repair-'+[guid]::NewGuid().ToString('N')
      $argsList+=@('-f',('quality_envelope='+$qualityEnvelope),'-f',('dispatch_key='+$dispatchKey))
    }
    $output=gh @argsList
    if($LASTEXITCODE -ne 0){throw 'Workflow dispatch failed'}
    $url=($output | Out-String).Trim()
  }finally{
    if($previous -ne 'parsfilo'){ gh auth switch --hostname github.com --user $previous | Out-Null }
  }
  if($url -notmatch '^https://github.com/parsfilo/oc-worker/actions/runs/([1-9][0-9]*)$'){throw 'Unable to verify dispatch URL'}
  $id=$Matches[1]
  $details=Get-RunDetails $id
  if($qualityEnvelope -and ($details.displayTitle -ne ('Remote worker '+$dispatchKey) -or $details.attempt -ne 1)){throw 'Quality dispatch correlation mismatch'}
  $comment='Worker dispatch: '+$url+' | '+$details.headSha+' | '+$Mode+' | '+$Profile+' | '+$TargetRepository+' | '+$TargetSha
  multica issue comment add $IssueId --workspace-id $WorkspaceId --content $comment --idempotency-key ('worker-dispatch-'+$IssueId+'-'+$id) --output table | Out-Null
  if($LASTEXITCODE -ne 0){throw ('Dispatch succeeded but issue linking failed: '+$url)}
  Write-Output ('DISPATCHED '+$id+' '+$url)
  if($Follow){
    & (Join-Path $root 'scripts/observe-worker.ps1') -WorkspaceId $WorkspaceId -ProjectId $ProjectId -IssueId $IssueId -RunId $id -Follow
    if(!$?){throw 'Live observation did not complete'}
  }
  exit 0
}
if($QualityScopeFile){throw 'Quality scope is dispatch-only'}
if($RunId -notmatch '^[1-9][0-9]{0,15}$'){throw 'RunId required for completion'}
$run=Get-RunDetails $RunId
if($run.status -ne 'completed'){throw 'Run is not terminal'}
if($run.conclusion -ne 'success' -or !@($run.jobs).Count -or @($run.jobs | Where-Object {$_.conclusion -ne 'success' -or $_.status -ne 'completed'}).Count){throw 'Run failed independent validation'}
$link=@($comments | Where-Object {$_.content -like ('Worker dispatch: '+$run.url+' |*')})
if($link.Count -ne 1){throw 'No unique matching issue dispatch'}
$parts=$link[0].content -split ' \| '
if($parts.Count -ne 6 -or $parts[1] -ne $run.headSha){throw 'Run linkage mismatch'}
$expectedMode=$parts[2];$expectedProfile=$parts[3];$expectedRepo=$parts[4];$expectedSha=$parts[5]
$folder=Join-Path $env:TEMP ('worker-receipt-'+[guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $folder | Out-Null
try{
  gh run download $RunId -R $repo -n ('worker-result-'+$RunId) -D $folder | Out-Null
  if($LASTEXITCODE -ne 0){throw 'Artifact download failed'}
  $receipt=Get-Content -Raw (Join-Path $folder 'result.json') | ConvertFrom-Json
  if($receipt.version -ne 1 -or $receipt.mode -ne $expectedMode -or $receipt.profile -ne $expectedProfile -or $receipt.repository -ne $expectedRepo -or ([string]$receipt.sha) -ne $expectedSha){throw 'Worker receipt identity mismatch'}
  if($expectedMode -eq 'bootstrap'){
    if($receipt.status -ne 'bootstrap_verified' -or $receipt.modelExecuted -ne $false){throw 'Bootstrap receipt rejected'}
  }elseif($expectedMode -eq 'telemetry-probe'){
    if($receipt.status -ne 'telemetry_probe_verified' -or $receipt.modelExecuted -ne $false -or $receipt.patchAvailable -ne $false){throw 'Telemetry probe receipt rejected'}
    $live=@($comments | Where-Object {$_.content.Trim().EndsWith($run.url) -and $_.content -match ('^\[worker telemetry\] progress-'+$RunId+'-[0-9]+-[0-9]+ observed=in_progress \|')})
    if(!$live.Count){throw 'No progress observation during active run'}
  }elseif($expectedMode -eq 'smoke'){
    if($receipt.status -ne 'succeeded' -or $receipt.modelExecuted -ne $true){throw 'Smoke receipt rejected'}
  }else{
    if($receipt.status -ne 'succeeded' -or !$receipt.patchAvailable -or !(Test-Path (Join-Path $folder 'patch.diff'))){throw 'Task patch rejected'}
    Write-Output ('PATCH_REVIEW_REQUIRED '+$run.url)
    exit 0
  }
  $message='Worker verified: '+$run.url+' | '+$receipt.status+' | '+$expectedProfile+' | exact workflow SHA '+$run.headSha
  if(!@($comments | Where-Object {$_.content -eq $message}).Count){
    multica issue comment add $IssueId --workspace-id $WorkspaceId --content $message --idempotency-key ('worker-verified-'+$IssueId+'-'+$RunId) --output table | Out-Null
    if($LASTEXITCODE -ne 0){throw 'Receipt verified but issue comment failed'}
  }
  if($issue.status -ne 'done'){
    multica issue status $IssueId done --workspace-id $WorkspaceId --no-start | Out-Null
    if($LASTEXITCODE -ne 0){throw 'Issue completion failed'}
  }
  $verified=multica issue get $IssueId --workspace-id $WorkspaceId --output json | ConvertFrom-Json
  if($verified.status -ne 'done'){throw 'Issue completion not verified'}
  Write-Output ('VERIFIED '+$IssueId+' '+$receipt.status)
}finally{
  Remove-Item -LiteralPath $folder -Recurse -Force -ErrorAction SilentlyContinue
}
