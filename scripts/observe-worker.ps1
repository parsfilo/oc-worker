param(
  [Parameter(Mandatory=$true)][string]$WorkspaceId,
  [Parameter(Mandatory=$true)][string]$ProjectId,
  [Parameter(Mandatory=$true)][string]$IssueId,
  [Parameter(Mandatory=$true)][string]$RunId,
  [switch]$Follow,
  [ValidateRange(5,60)][int]$PollSeconds=12,
  [ValidateRange(1,150)][int]$MaxPolls=100
)
$ErrorActionPreference='Stop'
$repo='parsfilo/oc-worker'
$root=Split-Path $PSScriptRoot -Parent
if((git -C $root remote get-url origin) -ne 'https://github.com/parsfilo/oc-worker.git'){throw 'Unexpected checkout'}
if($WorkspaceId -notmatch '^[a-f0-9-]{36}$' -or $ProjectId -notmatch '^[a-f0-9-]{36}$' -or $IssueId -notmatch '^[A-Z][A-Z0-9]+-[1-9][0-9]*$' -or $RunId -notmatch '^[1-9][0-9]{0,15}$'){throw 'Invalid identity'}
$issue=multica issue get $IssueId --workspace-id $WorkspaceId --output json | ConvertFrom-Json
if($LASTEXITCODE -ne 0 -or $issue.identifier -ne $IssueId -or $issue.workspace_id -ne $WorkspaceId -or $issue.project_id -ne $ProjectId){throw 'Wrong issue scope'}
$rawComments=multica issue comment list $IssueId --workspace-id $WorkspaceId --output json
if($LASTEXITCODE -ne 0){throw 'Issue comments unavailable'}
$parsedComments=ConvertFrom-Json -InputObject ($rawComments | Out-String)
$comments=@($parsedComments | ForEach-Object {$_})
if($LASTEXITCODE -ne 0){throw 'Unable to read issue timeline'}
$runUrl='https://github.com/'+$repo+'/actions/runs/'+$RunId
$link=@($comments | Where-Object {$_.content -like ('Worker dispatch: '+$runUrl+' |*')})
if($link.Count -ne 1){throw 'Run must be bound to exactly one issue'}
$dispatchParts=$link[0].content -split ' \| '
if($dispatchParts.Count -ne 6){throw 'Invalid dispatch binding'}
$expectedSha=$dispatchParts[1]
$mode=$dispatchParts[2]
if($expectedSha -notmatch '^[a-f0-9]{40}$'){throw 'Invalid dispatch SHA'}
$seen=[System.Collections.Generic.HashSet[string]]::new()
$seenInput=@{comments=@($comments|Where-Object {$_.content -is [string] -and $_.content.StartsWith('[worker telemetry] ') -and $_.content.TrimEnd().EndsWith($runUrl)}|ForEach-Object {@{content=[string]$_.content}});runUrl=$runUrl}|ConvertTo-Json -Depth 5 -Compress
$seenRaw=$seenInput|node (Join-Path $root 'src/workflow-observation.mjs') seen
if($LASTEXITCODE -ne 0){throw 'Observation history rejected'}
foreach($key in @((ConvertFrom-Json -InputObject ($seenRaw|Out-String))|ForEach-Object {$_})){if($key){[void]$seen.Add([string]$key)}}
function Publish([string]$key,[string]$body){
  if($seen.Contains($key)){return}
  $msg='[worker telemetry] '+$key+' '+$body
  multica issue comment add $IssueId --workspace-id $WorkspaceId --content $msg --idempotency-key ('worker-telemetry-'+$IssueId+'-'+$RunId+'-'+$key) --output table | Out-Null
  if($LASTEXITCODE -ne 0){throw 'Telemetry write failed'}
  [void]$seen.Add($key)
  Write-Output $msg
}
function Observe-LiveProgress($run){
  if($mode -notin @('task','smoke','telemetry-probe')){return}
  $attempt=[int]$run.attempt
  if($attempt -lt 1 -or $attempt -gt 1000){throw 'Invalid run attempt'}
  $prefix='worker-progress-'+$RunId+'-'+$attempt+'-'
  $pattern='^'+[regex]::Escape($prefix)+'([1-9]|1[0-2])$'
  $response=gh api ('repos/'+$repo+'/actions/runs/'+$RunId+'/artifacts?per_page=100') 2>$null
  if($LASTEXITCODE -ne 0){Write-Warning 'Progress listing unavailable';return}
  try{$items=(($response | Out-String) | ConvertFrom-Json).artifacts}catch{Write-Warning 'Invalid progress listing';return}
  $snapshots=@($items | Where-Object {$_.name -match $pattern -and $_.expired -eq $false -and $_.size_in_bytes -gt 0 -and $_.size_in_bytes -le 1048576} |
    Sort-Object { [int]($_.name.Substring($prefix.Length)) })
  if($snapshots.Count -gt 12){throw 'Unexpected progress artifact count'}
  foreach($item in $snapshots){
    $batch=[int]($item.name.Substring($prefix.Length))
    $key='progress-'+$RunId+'-'+$attempt+'-'+$batch
    if($seen.Contains($key)){continue}
    $temp=Join-Path $env:TEMP ('worker-progress-'+[guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $temp | Out-Null
    try{
      gh run download $RunId -R $repo -n $item.name -D $temp 2>$null | Out-Null
      if($LASTEXITCODE -ne 0){continue}
      $summaryRaw=node (Join-Path $root 'src/live-progress.mjs') summary (Join-Path $temp 'snapshot.json') $RunId $attempt $expectedSha $batch 2>$null
      if($LASTEXITCODE -ne 0){continue}
      $summary=$summaryRaw | ConvertFrom-Json
      $current=gh run view $RunId -R $repo --json status,attempt 2>$null | ConvertFrom-Json
      if($LASTEXITCODE -ne 0 -or $current.attempt -ne $attempt){continue}
      $phase=if($run.status -eq 'in_progress' -and $current.status -eq 'in_progress'){'in_progress'}else{'after_completion'}
      Publish $key ('observed='+$phase+' | '+$summary.message+' | '+$runUrl)
    }finally{Remove-Item -LiteralPath $temp -Recurse -Force -ErrorAction SilentlyContinue}
  }
}
for($i=0;$i -lt $MaxPolls;$i++){
  $run=gh run view $RunId -R $repo --json 'databaseId,workflowName,event,headSha,status,conclusion,jobs,url,attempt' | ConvertFrom-Json
  if($LASTEXITCODE -ne 0 -or [string]$run.databaseId -ne $RunId -or $run.workflowName -ne 'Remote worker' -or $run.event -ne 'workflow_dispatch' -or $run.headSha -ne $expectedSha -or $run.url -ne $runUrl){throw 'Untrusted run'}
  try{Observe-LiveProgress $run}catch{Write-Warning ('Progress observation failed: '+$_.Exception.GetType().Name)}
  # Batch all unseen workflow states into one idempotent comment. Actual agent
  # events were delivered first, and remain separate chronological deltas.
  $batchInput=@{run=$run;seen=@($seen|ForEach-Object {$_})}|ConvertTo-Json -Depth 20 -Compress
  $batchRaw=$batchInput|node (Join-Path $root 'src/workflow-observation.mjs')
  if($LASTEXITCODE -ne 0){throw 'Workflow summary rejected'}
  $batch=$batchRaw|ConvertFrom-Json
  if($null -ne $batch){
    Publish $batch.key ($batch.message+' | '+$runUrl)
    foreach($key in $batch.covered){[void]$seen.Add([string]$key)}
  }
  if($run.status -eq 'completed'){
    Publish 'terminal' ('status=completed conclusion='+$run.conclusion+' | '+$runUrl)
    if(!$seen.Contains('agent_trace')){
      $traceDir=Join-Path $env:TEMP ('worker-trace-'+$RunId+'-'+[guid]::NewGuid().ToString('N'))
      New-Item -ItemType Directory -Path $traceDir | Out-Null
      try {
        gh run download $RunId -R $repo -n ('worker-result-'+$RunId) -D $traceDir 2>$null | Out-Null
        if($LASTEXITCODE -eq 0 -and (Test-Path (Join-Path $traceDir 'events.jsonl'))){
          $summaryRaw=node (Join-Path $root 'src/trace-summary.mjs') $traceDir 2>$null
          if($LASTEXITCODE -eq 0){
            $summary=$summaryRaw | ConvertFrom-Json
            $details=(@($summary.timeline) -join '; ')
            Publish 'agent_trace' ('model='+$summary.model+' outcome='+$summary.status+' steps='+$summary.steps+' toolEvents='+$summary.toolEvents+' textEvents='+$summary.textEvents+' | '+$details+' | '+$runUrl)
          }
        }
      }finally{Remove-Item -LiteralPath $traceDir -Recurse -Force -ErrorAction SilentlyContinue}
    }
    if($run.conclusion -eq 'success'){
      if(!$seen.Contains('receipt_verified')){
        # Receipt verification does not mean the task or PR is complete.
        & (Join-Path $root 'scripts/worker-controller.ps1') -Operation complete -WorkspaceId $WorkspaceId -ProjectId $ProjectId -IssueId $IssueId -RunId $RunId
        if(!$? -or $LASTEXITCODE -ne 0){throw 'Receipt reconciliation failed'}
        Publish 'receipt_verified' ('Worker receipt reconciled; task publication and final review remain independent. '+$runUrl)
      }
    }else{
      $linkParts=$link[0].content -split ' \| '
      $candidateFound=$false
      if($linkParts.Count -eq 6 -and $linkParts[2] -eq 'task' -and $linkParts[4] -eq $repo -and $linkParts[5] -match '^[a-f0-9]{40}$'){
        $temp=Join-Path $env:TEMP ('observe-candidate-'+$RunId+'-'+[guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Path $temp | Out-Null
        try{
          gh run download $RunId -R $repo -n ('worker-result-'+$RunId) -D $temp 2>$null | Out-Null
          if($LASTEXITCODE -eq 0 -and (Test-Path (Join-Path $temp 'patch.diff'))){
            $check=node (Join-Path $root 'src/patch-policy.mjs') $repo $linkParts[5] $temp 2>$null
            if($LASTEXITCODE -eq 0){
              $evidence=$check | ConvertFrom-Json
              if($evidence.readyForReview){
                Publish 'patch_candidate' ('A partial code patch with independent passing tests is ready for trusted review. Model outcome '+$evidence.modelOutcome+'. Run '+$runUrl)
                $candidateFound=$true
              }
            }
          }
        }finally{Remove-Item -LiteralPath $temp -Recurse -Force -ErrorAction SilentlyContinue}
      }
      if(!$candidateFound){Publish 'failure' ('Result requires investigation. Check the failing step and artifact; issue is not complete. '+$runUrl)}
    }
    exit 0
  }
  if(!$Follow){Write-Output ('OBSERVED '+$run.status);exit 0}
  Start-Sleep -Seconds $PollSeconds
}
throw 'Observation budget exhausted; task remains open'
