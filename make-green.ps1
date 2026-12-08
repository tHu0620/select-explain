param([string]$Out = "dist\select-explain")
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$outPath = Join-Path $root $Out
if (-not $outPath.StartsWith($root, [StringComparison]::OrdinalIgnoreCase)) {
  throw "target outside project: $outPath"
}
$electron = Join-Path $env:USERPROFILE ".dsh\electron\electron.exe"
if (-not (Test-Path $electron)) {
  throw "DSH runtime not found: $electron"
}
if (Test-Path $outPath) { Remove-Item $outPath -Recurse -Force }
New-Item -ItemType Directory -Path $outPath | Out-Null
foreach ($d in @("renderer", "assets", "vendor")) {
  Copy-Item (Join-Path $root $d) $outPath -Recurse -Force
}
$files = @("main.js", "preload.js", "pdftext.js", "package.json", "config.json",
  "capture.ps1", "fulltext.ps1", "pdfpath.ps1")
foreach ($f in $files) { Copy-Item (Join-Path $root $f) $outPath -Force }
Get-ChildItem $root -Filter "*.md" -File | Copy-Item -Destination $outPath -Force
$start = @"
@echo off
setlocal
cd /d "%~dp0"
set "ELECTRON=%USERPROFILE%\.dsh\electron\electron.exe"
if not exist "%ELECTRON%" (
  echo DSH runtime not found: %ELECTRON%
  echo Install DeepSeek Harness desktop and run it once, then retry.
  pause
  exit /b 1
)
start "" "%ELECTRON%" "%~dp0"
endlocal
"@
$start = $start.Replace("`r`n", "`n").Replace("`n", "`r`n")
[System.IO.File]::WriteAllText((Join-Path $outPath "start.cmd"), $start, [System.Text.Encoding]::ASCII)
$items = Get-ChildItem $outPath -Recurse -File
$mb = [math]::Round(($items | Measure-Object Length -Sum).Sum / 1MB, 1)
Write-Output "[pack] done: $($items.Count) files, $mb MB -> $outPath"
