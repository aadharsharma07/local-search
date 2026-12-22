# CI only: installs the app silently on a clean runner, starts it, and checks that it brings up its
# own daemon on the first-run screen, restarts it when it dies, and ends it on uninstall.
param([Parameter(Mandatory)][string]$Setup)
$ErrorActionPreference = 'Stop'
if (-not $env:CI) { throw 'This installs and uninstalls the app: run it in CI only.' }
$app = "$env:LOCALAPPDATA\local-search"
$data = "$env:USERPROFILE\.local-search"
function Wait-Phase([string]$want) {
  $deadline = (Get-Date).AddSeconds(60)
  while ((Get-Date) -lt $deadline) {
    Start-Sleep 1
    try {
      $h = @{ authorization = "Bearer $((Get-Content "$data\token" -Raw).Trim())" }
      $s = Invoke-RestMethod http://127.0.0.1:7337/status -Headers $h
      if ($s.setup.phase -eq $want) { return }
    } catch {}
  }
  throw "never reached '$want': $(Get-Content "$data\daemon.log" -Raw -ErrorAction SilentlyContinue)"
}
Start-Process $Setup -ArgumentList '/S' -Wait
Start-Process "$app\local-search-popup.exe"
Wait-Phase 'welcome'
'installed app started its daemon'

Get-Process local-search-daemon | Stop-Process -Force
Start-Sleep 1
Wait-Phase 'welcome'
'daemon came back after being killed'

# Installing over a running app must work: that is how people update.
Start-Process $Setup -ArgumentList '/S' -Wait
if (-not (Test-Path "$app\runtime\app\lsd.mjs")) { throw 'update left the runtime incomplete' }
'update over a running app ok'

Start-Process "$app\uninstall.exe" -ArgumentList '/S' -Wait
Start-Sleep 5
if (Get-Process local-search-daemon -ErrorAction SilentlyContinue) { throw 'daemon still running after uninstall' }
if (Test-Path "$app\runtime\app\lsd.mjs") { throw 'uninstall left files behind' }
'uninstall ok'
