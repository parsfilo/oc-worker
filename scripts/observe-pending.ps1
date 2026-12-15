param(
  [Parameter(Mandatory=$true)][string]$WorkspaceId,
  [Parameter(Mandatory=$true)][string]$ProjectId,
  [ValidateRange(1,20)][int]$MaxObservations=8
)
$ErrorActionPreference='Stop'
$root=Split-Path $PSScriptRoot -Parent
if((git -C $root remote get-url origin) -ne 'https://github.com/parsfilo/oc-worker.git'){throw 'Wrong observer checkout'}
if($WorkspaceId -notmatch '^[a-f0-9-]{36}$' -or $ProjectId -notmatch '^[a-f0-9-]{36}$'){throw 'Invalid workspace'}
$mutex=[Threading.Mutex]::new($false,'Local\ParsfiloWorkerMulticaObservation')
if(!$mutex.WaitOne(0)){Write-Output 'OBSERVER_ALREADY_RUNNING';$mutex.Dispose();exit 0}
try{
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
    # Only skip a terminal failure that belongs to this exact run.
    $url='https://github.com/parsfilo/oc-worker/actions/runs/'+$runId
    if(@($comments|Where-Object {$_.content.Trim().EndsWith($url) -and $_.content -match '^\[worker telemetry\] terminal '}).Count -and
       @($comments|Where-Object {$_.content.Trim().EndsWith($url) -and $_.content -match '^\[worker telemetry\] (patch_candidate|failure) '}).Count){continue}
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
  if($failures){exit 1}
}finally{$mutex.ReleaseMutex();$mutex.Dispose()}
