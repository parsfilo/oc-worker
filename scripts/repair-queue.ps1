param(
  [Parameter(Mandatory=$true)][ValidateSet('register','tick','status','resume','retire')][string]$Operation,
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
$queueLock=$null
try{
  $queueLock=[IO.File]::Open((Join-Path $common 'oc-repair-queue.lock'),[IO.FileMode]::OpenOrCreate,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)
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
  if($Operation -eq 'retire'){
    if($Number -lt 1 -or $ExpectedHead -notmatch '^[a-f0-9]{40}$' -or $Branch -notmatch '^(worker|repair)/[A-Za-z0-9][A-Za-z0-9_-]{0,80}$' -or
       $AllowedPath -notmatch '^(?:test/[A-Za-z0-9_-]+\.test\.mjs|src/worker\.mjs)$' -or $IssueId -notmatch '^[A-Z][A-Z0-9]+-[1-9][0-9]*$'){throw 'Explicit retirement scope required'}
    $prLock=$null
    try{
      $prLock=[IO.File]::Open((Join-Path $common ('oc-pr-repair-'+$Number+'.lock')),[IO.FileMode]::OpenOrCreate,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)
      $entry=$null;$found=@($queue.entries|Where-Object number -eq $Number)
      if($found.Count -gt 1){throw 'Duplicate queue entry'}
      if($found.Count -eq 1){$entry=$found[0]}
      $journalPath=Join-Path $common ('oc-pr-repair-'+$Number+'.json')
      $archivePath=Join-Path $common ('oc-repair-archive-'+$Number+'.json')
      $journal=$null;$journalText=$null
      if(Test-Path -LiteralPath $journalPath){
        if((Get-Item -LiteralPath $journalPath).Length -gt 131072){throw 'Journal too large'}
        $journalText=[IO.File]::ReadAllText($journalPath,[Text.Encoding]::UTF8)
        $journal=$journalText|ConvertFrom-Json
      }
      $archive=$null
      if(Test-Path -LiteralPath $archivePath){
        if((Get-Item -LiteralPath $archivePath).Length -gt 1048576){throw 'Archive too large'}
        $archive=[IO.File]::ReadAllText($archivePath,[Text.Encoding]::UTF8)|ConvertFrom-Json
      }
      $scope=$entry
      if(!$scope){$scope=$journal}
      if(!$scope -and $archive){
        if($archive.entryText){$scope=$archive.entryText|ConvertFrom-Json}
        elseif($archive.journalText){$scope=$archive.journalText|ConvertFrom-Json}
      }
      $initial=$scope.expectedHead
      if(!$initial){$initial=$scope.initialHead}
      if(!$scope -or $scope.number -ne $Number -or $initial -ne $ExpectedHead -or
         $scope.branch -ne $Branch -or $scope.allowedPath -ne $AllowedPath -or $scope.issue -ne $IssueId){throw 'Retirement scope mismatch'}
      $issue=Read-Issue $IssueId
      if($issue.assignee_id -or $issue.status -notin @('done','cancelled')){throw 'Retirement requires a terminal issue'}
      $oldEncoding=$OutputEncoding;$oldConsole=[Console]::OutputEncoding
      try{
        $OutputEncoding=[Text.UTF8Encoding]::new($false);[Console]::OutputEncoding=$OutputEncoding
        if(!$archive){
          $pr=gh pr view $Number -R $repo --json number,state,headRefOid,headRefName,baseRefName,author,headRepository,isCrossRepository|ConvertFrom-Json
          if($LASTEXITCODE -ne 0){throw 'PR evidence unavailable'}
          $runs=@()
          foreach($attempt in @($journal.attempts)){
            if(!$attempt){continue}
            if($attempt.runId -notmatch '^[1-9][0-9]{0,15}$'){throw 'Unresolved dispatch; retain journal'}
            $run=gh api ('repos/'+$repo+'/actions/runs/'+$attempt.runId)|ConvertFrom-Json
            if($LASTEXITCODE -ne 0){throw 'Run evidence unavailable'}
            $runs+=@($run)
          }
          $payload=@{number=$Number;workspace=$WorkspaceId;project=$ProjectId;entry=$entry;journal=$journal;journalText=$journalText;pr=$pr;issue=$issue;runs=$runs;now=[DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fffZ')}
          $raw=($payload|ConvertTo-Json -Depth 40 -Compress)|node (Join-Path $root 'src/repair-retirement.mjs')
          if($LASTEXITCODE -ne 0){throw 'Retirement not proven'}
          $tmp=$archivePath+'.'+[guid]::NewGuid().ToString('N')+'.tmp'
          try{
            [IO.File]::WriteAllText($tmp,($raw|Out-String).Trim(),[Text.UTF8Encoding]::new($false))
            # Validate the exact persisted representation before publishing
            # the tombstone. Never replace an existing archive.
            $archive=[IO.File]::ReadAllText($tmp,[Text.Encoding]::UTF8)|ConvertFrom-Json
            $verify=@{archive=$archive;number=$Number;workspace=$WorkspaceId;project=$ProjectId;entry=$entry;journalText=$journalText;issueUuid=$issue.id}
            $verified=($verify|ConvertTo-Json -Depth 40 -Compress)|node (Join-Path $root 'src/repair-retirement.mjs') verify|ConvertFrom-Json
            if($LASTEXITCODE -ne 0 -or $verified.state -ne 'verified'){throw 'Archive verification failed'}
            [IO.File]::Move($tmp,$archivePath)
          }finally{if(Test-Path -LiteralPath $tmp){Remove-Item -LiteralPath $tmp -Force}}
        }
        # Recovery after interruption: verify archived content and any live
        # record still present. Archive first, then queue, then journal.
        $archive=[IO.File]::ReadAllText($archivePath,[Text.Encoding]::UTF8)|ConvertFrom-Json
        $verify=@{archive=$archive;number=$Number;workspace=$WorkspaceId;project=$ProjectId;entry=$entry;journalText=$journalText;issueUuid=$issue.id}
        $verified=($verify|ConvertTo-Json -Depth 40 -Compress)|node (Join-Path $root 'src/repair-retirement.mjs') verify|ConvertFrom-Json
        if($LASTEXITCODE -ne 0 -or $verified.state -ne 'verified'){throw 'Archive verification failed'}
        if($entry){$queue.entries=@($queue.entries|Where-Object number -ne $Number);Save-Queue}
        if($journal){
          if([IO.File]::ReadAllText($journalPath,[Text.Encoding]::UTF8) -cne $journalText){throw 'Journal changed; retained'}
          Remove-Item -LiteralPath $journalPath
        }
        Write-Output ('REPAIR_QUEUE_RETIRED '+$Number+' '+$archive.proof.reason);exit 0
      }finally{$OutputEncoding=$oldEncoding;[Console]::OutputEncoding=$oldConsole}
    }finally{if($prLock){$prLock.Dispose()}}
  }
  if($Operation -eq 'register'){
    if($IssueId -notmatch '^[A-Z][A-Z0-9]+-[1-9][0-9]*$'){throw 'Explicit issue identifier required'}
    $issue=Read-Issue $IssueId
    if($issue.assignee_id -or $issue.status -notin @('backlog','todo','in_progress','in_review')){throw 'Issue not available'}
    foreach($item in @(Get-ChildItem -LiteralPath $common -File -Filter 'oc-repair-archive-*.json')){
      if($item.Name -notmatch '^oc-repair-archive-[1-9][0-9]*\.json$' -or $item.Length -gt 1048576){throw 'Invalid retirement archive'}
      $archive=Get-Content -Raw -LiteralPath $item.FullName|ConvertFrom-Json
      if($archive.version -ne 1 -or $archive.repository -ne $repo -or $archive.workspace -ne $WorkspaceId -or $archive.project -ne $ProjectId -or
         $item.Name -ne ('oc-repair-archive-'+$archive.number+'.json') -or $archive.issueUuid -notmatch '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$'){throw 'Invalid retirement archive'}
      if($archive.number -eq $Number -or $archive.issueUuid -eq $issue.id){throw 'Repair permanently retired'}
    }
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
}finally{if($queueLock){$queueLock.Dispose()};$mutex.ReleaseMutex();$mutex.Dispose()}
