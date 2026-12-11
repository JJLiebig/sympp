$ErrorActionPreference = 'Stop'
$repo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../../../..'))
$root = Join-Path ([IO.Path]::GetTempPath()) ('sympp-checkout-pin-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path (Join-Path $root 'runtime'), (Join-Path $root 'bundle/assets') -Force | Out-Null
try {
  $bundle = Join-Path $root 'bundle'
  Copy-Item -LiteralPath (Join-Path $repo 'skills/sympp/.sympp-install.json') -Destination $bundle
  $pin = Join-Path $root 'runtime/checkout-artifacts.json'
  $metadata = Get-Content -LiteralPath (Join-Path $bundle '.sympp-install.json') -Raw | ConvertFrom-Json
  @{ factory_plugin_root = $bundle; source_revision = 'a' * 40; checkout = @{ revision = 'a' * 40; dirty = $true }; artifacts = @(@{ platform = 'windows-x86_64'; path = 'retained-cache.zip'; mcp_contract_fingerprint = $metadata.contract_fingerprint }) } | ConvertTo-Json -Depth 8 | Set-Content $pin
  @{ source_revision = 'b' * 40 } | ConvertTo-Json | Set-Content (Join-Path $bundle 'assets/sympp-runtime-artifacts.json')
  # Fresh processes use the actual cold-launch manifest resolver.
  $probe = Join-Path $root 'probe.ps1'
  @'
param($Repo, $Bundle, $FactoryHome = (Split-Path -Parent $Bundle), [switch]$NoNode)
$ErrorActionPreference = 'Stop'
if ($NoNode) { $env:PATH = '' }
$helpers = Join-Path $Repo 'packages/sympp/scripts'
. (Join-Path $helpers 'sympp-mcp-launcher-helpers.ps1')
. (Join-Path $helpers 'sympp-mcp-artifact-channel.ps1')
. (Join-Path $helpers 'sympp-mcp-artifact-manifest.ps1')
function Get-SymppRuntimeChannel { 'stable' }
function Resolve-SymppPluginHome { $FactoryHome }
Read-SymppArtifactManifest $Bundle | ConvertTo-Json -Depth 12 -Compress
'@ | Set-Content $probe
  $first = & pwsh -NoProfile -File $probe $repo $bundle | ConvertFrom-Json
  $second = & pwsh -NoProfile -File $probe $repo $bundle | ConvertFrom-Json
  if ($first.source_revision -ne ('a' * 40) -or $second.source_revision -ne $first.source_revision -or -not $second.checkout.dirty -or -not (Test-Path $pin)) { throw 'The selected Skills installation lost the checkout pin.' }
  $alias = Join-Path $root 'claude-skills'
  New-Item -ItemType Junction -Path $alias -Target $bundle | Out-Null
  $junction = & pwsh -NoProfile -File $probe $repo $alias $root | ConvertFrom-Json
  if ($junction.source_revision -ne ('a' * 40)) { throw 'A junctioned launcher ignored the checkout pin.' }
  $prepared = & (Get-Command powershell.exe).Source -NoProfile -File $probe $repo $alias $root | ConvertFrom-Json
  if ($prepared.source_revision -ne ('a' * 40)) { throw 'The Windows PowerShell prepared-start path ignored the junctioned pin.' }
  $selection = Get-Content -LiteralPath $pin -Raw | ConvertFrom-Json
  $selection.factory_plugin_root = $alias
  $selection | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $pin
  $canonical = & pwsh -NoProfile -File $probe $repo $bundle $root | ConvertFrom-Json
  if ($canonical.source_revision -ne ('a' * 40)) { throw 'A junctioned recorded root ignored the checkout pin.' }
  $other = Join-Path $root 'non-portable'
  New-Item -ItemType Directory -Path (Join-Path $other 'assets') -Force | Out-Null
  @{ source_revision = 'd' * 40 } | ConvertTo-Json | Set-Content (Join-Path $other 'assets/sympp-runtime-artifacts.json')
  $fallback = & (Get-Command pwsh).Source -NoProfile -File $probe $repo $other $root -NoNode | ConvertFrom-Json
  if ($fallback.source_revision -ne ('d' * 40) -or -not (Test-Path $pin)) { throw 'An unrelated checkout pin broke the Node-free non-portable fallback.' }
  Copy-Item -LiteralPath $pin -Destination (Join-Path $bundle '.sympp-runtime-artifacts.json')
  Remove-Item -LiteralPath $pin
  $rollback = & pwsh -NoProfile -File $probe $repo $bundle $root | ConvertFrom-Json
  if ($rollback.source_revision -ne ('a' * 40) -or -not $rollback.checkout.dirty) { throw 'A compatible rollback pin was ignored.' }
  Copy-Item -LiteralPath (Join-Path $bundle '.sympp-runtime-artifacts.json') -Destination $pin
  $metadata.contract_fingerprint = 'e' * 64
  $metadata | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $bundle '.sympp-install.json')
  $updated = & pwsh -NoProfile -File $probe $repo $bundle $root | ConvertFrom-Json
  if ($updated.source_revision -ne ('b' * 40)) { throw 'An incompatible checkout or rollback pin prevented selecting the published runtime.' }
  Write-Host "Checkout pin qualified: cold starts and junctions retain the selected build."
} finally {
  if ([IO.Path]::GetFullPath($root).StartsWith([IO.Path]::GetTempPath(), [StringComparison]::OrdinalIgnoreCase)) { Remove-Item -LiteralPath $root -Recurse -Force }
}
