# Starts the bundled daemon the way the app does, in an empty data folder and with PATH cut down to
# Windows itself, and checks that it works. No model is downloaded unless -Full is given; -Full goes
# through first-run setup on one folder and searches it (needs the internet, about 330 MB, or a
# folder of already downloaded models in -Models).
param(
  [Parameter(Mandatory)][string]$Runtime,
  [switch]$Full,
  [string]$Models,
  [int]$Port = 7399
)
$ErrorActionPreference = 'Stop'
$Runtime = (Resolve-Path $Runtime).Path
$data = Join-Path ([IO.Path]::GetTempPath()) "local-search-check-$PID"
$docs = Join-Path $data 'docs'
New-Item -ItemType Directory -Force $docs | Out-Null
$oldPath = $env:PATH
$p = $null
try {
  $env:PATH = "$env:SystemRoot\System32;$env:SystemRoot;$env:SystemRoot\System32\WindowsPowerShell\v1.0"
  $env:LSD_DATA_DIR = $data

  # The Python worker, its PDF and OCR libraries.
  $req = '{"id":1,"op":"engines"}'
  $ans = $req | & "$Runtime\python\python.exe" -X utf8 -m lsworker.server
  if ("$ans" -notmatch '"ok": ?true' -or "$ans" -notmatch 'rapidocr') { throw "worker: $ans" }
  "worker ok: $ans"

  $pdf = Join-Path $PSScriptRoot '..\fixtures\corpus\Documents\Housing\lease.pdf' | Resolve-Path
  $req = @{ id = 2; op = 'extract'; path = $pdf.Path } | ConvertTo-Json -Compress
  $ans = $req | & "$Runtime\python\python.exe" -X utf8 -m lsworker.server
  if ("$ans" -notmatch '1,650 per month') { throw "PDF: $ans" }
  'PDF ok'
  foreach ($f in 'LICENSE.txt', 'THIRD-PARTY-NOTICES.txt') { if (-not (Test-Path "$Runtime\$f")) { throw "$f is missing" } }

  # llama.cpp loads (CPU at least) and a tier is picked.
  $hw = & "$Runtime\local-search-daemon.exe" "$Runtime\app\lsd.mjs" hardware
  if ($LASTEXITCODE -ne 0) { throw "hardware: $hw" }
  "llama.cpp ok"

  # Hard links to already downloaded models: nothing done here can change or delete the originals.
  if ($Models) {
    New-Item -ItemType Directory "$data\models" | Out-Null
    Get-ChildItem $Models -Filter *embeddinggemma*.gguf | ForEach-Object { New-Item -ItemType HardLink -Path "$data\models\$($_.Name)" -Target $_.FullName | Out-Null }
  }
  # A config sets the test port, so this skips the welcome screen (check-installer.ps1 covers it).
  Set-Content "$data\config.yaml" "port: $Port"
  if ($Full) {
    Set-Content "$docs\note.txt" 'The blue bicycle needs a new chain before the spring ride along the canal.'
    Add-Content "$data\config.yaml" "models: {tier: minimal}`nroots: ['$docs']"
  }
  $p = Start-Process "$Runtime\local-search-daemon.exe" -ArgumentList "`"$Runtime\app\lsd.mjs`"", 'app', '--parent-pid', $PID -PassThru -WindowStyle Hidden
  $deadline = (Get-Date).AddSeconds($(if ($Full) { 240 } else { 30 }))
  $s = $null
  while ((Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 500
    if ($p.HasExited) { throw "daemon stopped: $(Get-Content "$data\daemon.log" -Raw)" }
    try {
      $h = @{ authorization = "Bearer $((Get-Content "$data\token" -Raw).Trim())" }
      $s = Invoke-RestMethod "http://127.0.0.1:$Port/status" -Headers $h
    } catch { continue }
    if (-not $Full) { break }
    if ($s.setup.phase -eq 'ready' -and $s.files.indexed -ge 1) { break }
  }
  if (-not $s) { throw "no answer: $(Get-Content "$data\daemon.log" -Raw)" }
  "daemon ok: $($s | ConvertTo-Json -Compress -Depth 5)"
  if ($Full) {
    $r = Invoke-RestMethod "http://127.0.0.1:$Port/search?q=repair%20my%20bike" -Headers $h
    if ($r.hits[0].files[0].name -ne 'note.txt') { throw "search: $($r | ConvertTo-Json -Compress -Depth 6)" }
    "search by meaning ok: $($r.ms) ms"
  }
} finally {
  $env:PATH = $oldPath
  Remove-Item Env:LSD_DATA_DIR -ErrorAction SilentlyContinue
  if ($p -and -not $p.HasExited) { & taskkill.exe /F /T /PID $p.Id | Out-Null }
  Start-Sleep -Milliseconds 500
  Remove-Item -Recurse -Force $data -ErrorAction SilentlyContinue
}
exit 0 # reached only when nothing threw; otherwise CI sees taskkill's own exit code
