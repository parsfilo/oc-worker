param(
  [Parameter(Mandatory=$true)][ValidateSet('register','tick','status','resume')][string]$Operation,
  [Parameter(Mandatory=$true)][string]$WorkspaceId,
  [Parameter(Mandatory=$true)][string]$ProjectId,
  [int]$Number=0,
  [string]$ExpectedHead='',
  [string]$Branch='',
  [string]$AllowedPath='',
  [string]$IssueId='',
  [ValidateRange(1,24)][int]$Hours=6
)
$ErrorActionPreference='Stop'
$root=Split-Path $PSScriptRoot -Parent
$repo='parsfilo/oc-worker'
if((git -C $root remote get-url origin) -ne 'https://github.com/parsfilo/oc-worker.git'){throw 'Wrong queue checkout'}
if($WorkspaceId -notmatch '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$' -or $ProjectId -notmatch '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$'){throw 'Invalid workspace scope'}
$common=(git -C $root rev-parse --path-format=absolute --git-common-dir).Trim()
if($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $common -PathType Container)){throw 'Git metadata unavailable'}
$file=Join-Path $common 'oc-repair-queue.json'
$mutex=[Threading.Mutex]::new($false,'Local\ParsfiloWorkerRepairQueue')
if(!$mutex.WaitOne(0)){$mutex.Dispose();Write-Output 'REPAIR_QUEUE_BUSY';exit 0}
$psExe=Join-Path $PSHOME 'powershell.exe'
if(!(Test-Path -LiteralPath $psExe)){ $psExe=(Get-Process -Id $PID).Path }
function Invoke-Policy([string]$mode,$inputData){
  $raw=($inputData|ConvertTo-Json -Depth 40 -Compress)|node (Join-Path $root 'src/repair-queue.mjs') $mode
  if($LASTEXITCODE -ne 0){throw 'Repair queue policy rejected evidence'}
  $raw|ConvertFrom-Json
}
function Read-Issue([string]$id){
  $issue=multica issue get $id --workspace-id $WorkspaceId --output json|ConvertFrom-Json
  if($LASTEXITCODE -ne 0 -or $issue.identifier -ne $id -or $issue.workspace_id -ne $WorkspaceId -or $issue.project_id -ne $ProjectId){throw 'Issue scope mismatch'}
  return $issue
}
function Save-Queue {
  $null=Invoke-Policy 'validate' @{queue=$queue;workspace=$WorkspaceId;project=$ProjectId}
  $tmp=$file+'.'+[guid]::NewGuid().ToString('N')+'.tmp'
  try{
    [IO.File]::WriteAllText($tmp,($queue|ConvertTo-Json -Depth 25 -Compress),[Text.UTF8Encoding]::new($false))
    if(Test-Path -LiteralPath $file){[IO.File]::Replace($tmp,$file,$file+'.previous')}else{[IO.File]::Move($tmp,$file)}
  }finally{if(Test-Path -LiteralPath $tmp){Remove-Item -LiteralPath $tmp -Force}}
}
function Invoke-Controller($entry,[switch]$Execute){
  $arguments=@('-NoProfile','-NonInteractive','-File',(Join-Path $root 'scripts/repair-pr.ps1'),'-Number',[string]$entry.number,
    '-ExpectedHead',$entry.expectedHead,'-Branch',$entry.branch,'-AllowedPath',$entry.allowedPath,'-WorkspaceId',$WorkspaceId,
    '-ProjectId',$ProjectId,'-IssueId',$entry.issue,'-Model',$entry.model,'-AuthorizationExpiresAt',$entry.expiresAt,'-MaxPolls','1','-PollSeconds','5')
  if($Execute){$arguments+=@('-Execute')}
  $output=@(& $psExe @arguments)
  return [pscustomobject]@{code=$LASTEXITCODE;output=$output}
}
function Set-EntryState($entry,[string]$state){
  $entry.state=$state
  Save-Queue
}
try{
  if(!(Test-Path -LiteralPath $file)){
    if($Operation -ne 'register'){Write-Output 'REPAIR_QUEUE_DISABLED';exit 0}
    $queue=[pscustomobject]@{version=1;repository=$repo;workspace=$WorkspaceId;project=$ProjectId;entries=@()}
  }else{
    if((Get-Item -LiteralPath $file).Length -gt 131072){throw 'Queue file too large'}
    $queue=Get-Content -Raw -LiteralPath $file|ConvertFrom-Json
    $null=Invoke-Policy 'validate' @{queue=$queue;workspace=$WorkspaceId;project=$ProjectId}
  }
  if($Operation -eq 'status'){$queue|ConvertTo-Json -Depth 10 -Compress;exit 0}
  if((git -C $root symbolic-ref --short HEAD).Trim() -ne 'main' -or (git -C $root status --porcelain)){throw 'Queue requires clean canonical main'}
  if($Operation -eq 'register'){
    if($IssueId -notmatch '^[A-Z][A-Z0-9]+-[1-9][0-9]*$'){throw 'Explicit issue identifier required'}
    $issue=Read-Issue $IssueId
    if($issue.assignee_id -or $issue.status -notin @('backlog','todo','in_progress','in_review')){throw 'Issue not available'}
    $now=[DateTime]::UtcNow
    $entry=[pscustomobject]@{number=$Number;expectedHead=$ExpectedHead;branch=$Branch;allowedPath=$AllowedPath;issue=$IssueId;
      issueUuid=[string]$issue.id;model='opencode/deepseek-v4.1-flash-free';createdAt=$now.ToString('yyyy-MM-ddTHH:mm:ss.fffZ');
      expiresAt=$now.AddHours($Hours).ToString('yyyy-MM-ddTHH:mm:ss.fffZ');state='queued'}
    $queue.entries=@($queue.entries)+@($entry)
    $null=Invoke-Policy 'validate' @{queue=$queue;workspace=$WorkspaceId;project=$ProjectId}
    $plan=Invoke-Controller $entry
    if($plan.code -ne 0){throw 'PR planning failed; no queue registration'}
    $decision=($plan.output|Out-String)|ConvertFrom-Json
    if($decision.number -ne $Number -or $decision.headSha -ne $ExpectedHead -or $decision.state -notin @('dispatch','ready','waiting')){throw 'PR is not eligible for queue registration'}
    Save-Queue
    Write-Output ('REPAIR_QUEUE_REGISTERED '+$Number+' '+$IssueId)
    exit 0
  }
  $journals=@()
  foreach($item in @(Get-ChildItem -LiteralPath $common -File -Filter 'oc-pr-repair-*.json')){
    if($item.Name -notmatch '^oc-pr-repair-[1-9][0-9]*\.json$' -or $item.Length -gt 131072){throw 'Invalid repair journal file'}
    $journal=Get-Content -Raw -LiteralPath $item.FullName|ConvertFrom-Json
    if($item.Name -ne ('oc-pr-repair-'+$journal.number+'.json')){throw 'Journal filename mismatch'}
    $journals+=@($journal)
    if($journals.Count -gt 100){throw 'Too many repair journals'}
  }
  if($Operation -eq 'resume'){
    if($IssueId -notmatch '^[A-Z][A-Z0-9]+-[1-9][0-9]*$'){throw 'Explicit issue scope required'}
    $issue=Read-Issue $IssueId
    if($issue.assignee_id -or $issue.status -notin @('backlog','todo','in_progress','in_review')){throw 'Issue not available'}
    $requested=@{number=$Number;expectedHead=$ExpectedHead;branch=$Branch;allowedPath=$AllowedPath;issue=$IssueId;issueUuid=[string]$issue.id}
    $result=Invoke-Policy 'resume' @{queue=$queue;workspace=$WorkspaceId;project=$ProjectId;journals=$journals;requested=$requested;now=[DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fffZ')}
    if($result.state -ne 'resumed' -or $result.number -ne $Number){throw 'Resume rejected'}
    $entry=@($queue.entries|Where-Object {$_.number -eq $Number})[0]
    Set-EntryState $entry 'queued';Write-Output ('REPAIR_QUEUE_RESUMED '+$Number);exit 0
  }
  $decision=Invoke-Policy 'select' @{queue=$queue;workspace=$WorkspaceId;project=$ProjectId;journals=$journals;now=[DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fffZ')}
  if($decision.state -notin @('selected','expired')){Write-Output ('REPAIR_QUEUE_'+$decision.state.ToUpperInvariant()+' '+$decision.reason);exit 0}
  $entry=@($queue.entries|Where-Object {$_.number -eq $decision.number})[0]
  if($decision.state -eq 'expired'){Set-EntryState $entry 'expired';Write-Output ('REPAIR_QUEUE_EXPIRED '+$entry.number);exit 0}
  # Persist fairness before invoking the controller. If it waits for CI or
  # capacity without a pending journal, another eligible entry gets a turn.
  $now=[DateTime]::UtcNow
  if($now -ge [DateTimeOffset]::Parse($entry.expiresAt,[Globalization.CultureInfo]::InvariantCulture).UtcDateTime){
    Set-EntryState $entry 'expired';Write-Output ('REPAIR_QUEUE_EXPIRED '+$entry.number);exit 0
  }
  $entry|Add-Member -NotePropertyName lastPolledAt -NotePropertyValue $now.ToString('yyyy-MM-ddTHH:mm:ss.fffZ') -Force
  Save-Queue
  $issue=Read-Issue $entry.issue
  if($issue.id -ne $entry.issueUuid){throw 'Issue identity drift'}
  if($issue.assignee_id -or $issue.status -notin @('backlog','todo','in_progress','in_review')){
    Set-EntryState $entry 'closed';Write-Output ('REPAIR_QUEUE_ISSUE_UNAVAILABLE '+$entry.number);exit 0
  }
  $run=Invoke-Controller $entry -Execute
  $run.output|Write-Output
  if($run.code -eq 10){Write-Output 'REPAIR_QUEUE_PENDING';exit 0}
  if($run.code -ne 0){
    $entry|Add-Member -NotePropertyName lastCode -NotePropertyValue $run.code -Force
    Set-EntryState $entry 'blocked';Write-Output ('REPAIR_QUEUE_BLOCKED '+$entry.number+' code='+$run.code)
    exit 0
  }
  $lines=@($run.output|Where-Object {$_ -match ('^PR_READY_FOR_INDEPENDENT_REVIEW '+$entry.number+' ([a-f0-9]{40})$')})
  if($lines.Count -ne 1){throw 'Controller did not prove review readiness'}
  $head=($lines[0] -split ' ')[2]
  $issue=Read-Issue $entry.issue
  if($issue.id -ne $entry.issueUuid -or $issue.assignee_id -or $issue.status -notin @('backlog','todo','in_progress','in_review')){
    Set-EntryState $entry 'closed';Write-Output 'REPAIR_QUEUE_ISSUE_CHANGED';exit 0
  }
  if([DateTimeOffset]::UtcNow -ge [DateTimeOffset]::Parse($entry.expiresAt,[Globalization.CultureInfo]::InvariantCulture)){
    Set-EntryState $entry 'expired';Write-Output ('REPAIR_QUEUE_EXPIRED '+$entry.number);exit 0
  }
  $message='PR ready for independent review: https://github.com/'+$repo+'/pull/'+$entry.number+' | exact head '+$head+' | CI/review gate passed. Not merged.'
  multica issue comment add $entry.issue --workspace-id $WorkspaceId --content $message --idempotency-key ('worker-repair-ready-'+$entry.issue+'-'+$head) --output table|Out-Null
  if($LASTEXITCODE -ne 0){throw 'Review notification failed; queue retained'}
  $issue=Read-Issue $entry.issue
  if($issue.id -ne $entry.issueUuid -or $issue.assignee_id -or $issue.status -notin @('backlog','todo','in_progress','in_review')){
    Set-EntryState $entry 'closed';Write-Output 'REPAIR_QUEUE_ISSUE_CHANGED';exit 0
  }
  if([DateTimeOffset]::UtcNow -ge [DateTimeOffset]::Parse($entry.expiresAt,[Globalization.CultureInfo]::InvariantCulture)){
    Set-EntryState $entry 'expired';Write-Output ('REPAIR_QUEUE_EXPIRED '+$entry.number);exit 0
  }
  if($issue.status -ne 'in_review'){
    multica issue status $entry.issue in_review --workspace-id $WorkspaceId --no-start|Out-Null
    if($LASTEXITCODE -ne 0){throw 'Review status update failed; queue retained'}
    $verified=Read-Issue $entry.issue
    if($verified.id -ne $entry.issueUuid -or $verified.status -ne 'in_review'){throw 'Review status not confirmed'}
  }
  Set-EntryState $entry 'ready';Write-Output ('REPAIR_QUEUE_READY '+$entry.number+' '+$head)
}finally{$mutex.ReleaseMutex();$mutex.Dispose()}
