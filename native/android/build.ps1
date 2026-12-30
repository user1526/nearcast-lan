param([ValidateSet('phone','tv','both')][string]$Target='both')
$ErrorActionPreference='Stop'
$entry=Join-Path $PSScriptRoot 'build.mjs'
if ($Target -eq 'both') { & node $entry } else { & node $entry $Target }
exit $LASTEXITCODE
