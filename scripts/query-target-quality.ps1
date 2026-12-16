[CmdletBinding()]
param(
  [Parameter(Mandatory=$true)][string]$ScopeFile,
  [switch]$PrepareTask
)
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
# Maintainer-side only: the file is created by the trusted task controller.
# Never execute from target checkout or an agent-supplied command/script.
$root=Split-Path -Parent $PSScriptRoot
if((git -C $root remote get-url origin).Trim() -ne 'https://github.com/parsfilo/oc-worker.git'){throw 'Unexpected controller checkout'}
$scope=(Resolve-Path -LiteralPath $ScopeFile).Path
if((Get-Item -LiteralPath $scope).Length -gt 8192){throw 'Scope too large'}
$entry=''
$spec=Get-Content -Raw -Encoding UTF8 -LiteralPath $scope|ConvertFrom-Json
if($spec.codacy -eq $true -or $spec.codacy -ceq 'discover'){
  # Resolve the existing trusted global installation. Do not install or
  # run a target project's npm scripts, cmd wrapper, or arbitrary entrypoint.
  $globalRoot=(npm root -g).Trim()
  if($LASTEXITCODE -ne 0 -or !$globalRoot){throw 'Codacy installation unavailable'}
  $package=Join-Path $globalRoot '@codacy/codacy-cloud-cli'
  $manifest=Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $package 'package.json')|ConvertFrom-Json
  if($manifest.name -ne '@codacy/codacy-cloud-cli' -or $manifest.bin.codacy -ne 'dist/index.js'){throw 'Unexpected Codacy CLI'}
  $entry=(Resolve-Path -LiteralPath (Join-Path $package 'dist/index.js')).Path
}
Push-Location -LiteralPath $root
try{
  $script=if($PrepareTask){'src/quality-task.mjs'}else{'src/target-quality.mjs'}
  if($entry){node (Join-Path $root $script) $scope $entry}
  else{node (Join-Path $root $script) $scope}
  exit $LASTEXITCODE
}finally{Pop-Location}
