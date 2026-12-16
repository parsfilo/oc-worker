param(
  [Parameter(Mandatory=$true)][string]$WorkspaceId,
  [Parameter(Mandatory=$true)][string]$ProjectId,
  [ValidateRange(1,20)][int]$MaxObservations=8,
  [switch]$ObservationOnly
)
$ErrorActionPreference='Stop'
$root=Split-Path $PSScriptRoot -Parent
if((git -C $root remote get-url origin) -ne 'https://github.com/parsfilo/oc-worker.git'){throw 'Wrong observer checkout'}
if($WorkspaceId -notmatch '^[a-f0-9-]{36}$' -or $ProjectId -notmatch '^[a-f0-9-]{36}$'){throw 'Invalid workspace'}
$mutex=[Threading.Mutex]::new($false,'Local\ParsfiloWorkerMulticaObservation')
if(!$mutex.WaitOne(0)){Write-Output 'OBSERVER_ALREADY_RUNNING';$mutex.Dispose();exit 0}
try{
  # The trusted repair queue is opt-in and stored outside the tracked checkout.
  # Run one bounded tick in a child so its exit code cannot terminate observation.
  $repairError=$false
  if(!$ObservationOnly -and (Test-Path -LiteralPath (Join-Path $root 'scripts/repair-queue.ps1'))){
    $psExe=Join-Path $PSHOME 'powershell.exe'
    if(!(Test-Path -LiteralPath $psExe)){$psExe=(Get-Process -Id $PID).Path}
    & $psExe -NoProfile -NonInteractive -File (Join-Path $root 'scripts/repair-queue.ps1') -Operation tick -WorkspaceId $WorkspaceId -ProjectId $ProjectId
    if($LASTEXITCODE -ne 0){$repairError=$true;Write-Warning 'Repair queue tick failed; observation continues'}
  }
  $offset=0
  $issues=@()
  for($page=0;$page -lt 3;$page++){
    $response=multica issue list --workspace-id $WorkspaceId --project $ProjectId --limit 100 --offset $offset --fields identifier,title,status,project_id --output json | ConvertFrom-Json
    if($LASTEXITCODE -ne 0){throw 'Unable to list project issues'}
    $batch=@($response.issues)
    $issues+=@($batch)
    if(!$response.has_more){break}
    if(!$batch.Count){throw 'Invalid paginated issues response'}
    $offset+=$batch.Count
    if($page -eq 2){throw 'Too many issues for bounded observer'}
  }
  $observed=0
  $failures=0
  foreach($issue in $issues){
    if($observed -ge $MaxObservations){break}
    if($issue.project_id -ne $ProjectId -or $issue.status -in @('done','cancelled','closed')){continue}
    if($issue.identifier -notmatch '^[A-Z][A-Z0-9]+-[1-9][0-9]*$'){continue}
    $raw=multica issue comment list $issue.identifier --workspace-id $WorkspaceId --output json
    if($LASTEXITCODE -ne 0){Write-Warning ('Issue comments inaccessible: '+$issue.identifier);$failures++;continue}
    $comments=@((ConvertFrom-Json -InputObject ($raw | Out-String)) | ForEach-Object {$_})
    $links=@($comments | Where-Object {$_.content -match '^Worker dispatch: https://github.com/parsfilo/oc-worker/actions/runs/([1-9][0-9]*) \|' })
    if(!$links.Count){continue}
    $runs=@($links|ForEach-Object {
      $found=[regex]::Match($_.content,'^Worker dispatch: https://github.com/parsfilo/oc-worker/actions/runs/([1-9][0-9]*) \|')
      if($found.Success){[long]::Parse($found.Groups[1].Value)}
    })
    if(!$runs.Count){continue}
    $runId=[string](($runs|Measure-Object -Maximum).Maximum)
    # Only skip reconciled terminal observations for this exact run. If a
    # successful non-bootstrap trace was temporarily unavailable, try it again.
    $url='https://github.com/'+$repo+'/actions/runs/'+$runId
    $terminalComments=@($comments|Where-Object {$_.content.Trim().EndsWith($url) -and $_.content -match '^\[worker telemetry\] '})
    $terminal=@($terminalComments|Where-Object {$_.content -match '^\[worker telemetry\] terminal '}).Count
    $failed=@($terminalComments|Where-Object {$_.content -match '^\[worker telemetry\] (patch_candidate|failure) '}).Count
    $receipt=@($terminalComments|Where-Object {$_.content -match '^\[worker telemetry\] receipt_verified '}).Count
    $trace=@($terminalComments|Where-Object {$_.content -match '^\[worker telemetry\] agent_trace '}).Count
    $bootstrap=@($links|Where-Object {$_.content.StartsWith('Worker dispatch: '+$url+' |') -and ($_.content -split ' \| ')[2] -eq 'bootstrap'}).Count
    if($terminal -and ($failed -or ($receipt -and ($trace -or $bootstrap)))){continue}
    try{
      & (Join-Path $root 'scripts/observe-worker.ps1') -WorkspaceId $WorkspaceId -ProjectId $ProjectId -IssueId $issue.identifier -RunId $runId
      if(!$?){throw 'Observation returned failure'}
      $observed++
    }catch{
      Write-Warning ('Observation issue '+$issue.identifier+' failed: '+$_.Exception.Message)
      $failures++
    }
  }
  Write-Output ('OBSERVER_SCANNED='+$issues.Count+' OBSERVED='+$observed+' ERRORS='+$failures)
  if($failures -or $repairError){exit 1}
}finally{$mutex.ReleaseMutex();$mutex.Dispose()}
