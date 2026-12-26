$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'checkout-install-qualification.ps1')

function Start-Sleep($Seconds) { $script:delays += $Seconds }
function Invoke-RestMethod {
  $status = $responses[$script:requests++]
  if ($status -eq 200) { return $published }
  if ($status -eq 204) { return $null }
  throw [Microsoft.PowerShell.Commands.HttpResponseException]::new("HTTP $status", [Net.Http.HttpResponseMessage]::new($status))
}

$published = @{ launcher_contract = @{ mcp_contract_fingerprint = 'a' * 64 } }
$responses = 404, 404, 200
$requests = $delays = 0
if ((Get-StableRuntimeManifest) -ne $published -or $requests -ne 3 -or $delays -ne 4) {
  throw 'Stable manifest did not recover after replacement.'
}

foreach ($case in @(
  @{ responses = 404, 404, 404, 200; requests = 3; error = 'HTTP 404' }
  @{ responses = 403, 200; requests = 1; error = 'HTTP 403' }
  @{ responses = 204, 200; requests = 1; error = 'Stable manifest lacks an MCP contract fingerprint.' }
)) {
  $responses = $case.responses
  $requests = $delays = 0
  try {
    Get-StableRuntimeManifest
    throw 'Expected the stable manifest read to fail.'
  } catch {
    if ($_.Exception.Message -ne $case.error -or $requests -ne $case.requests) { throw }
  }
}
