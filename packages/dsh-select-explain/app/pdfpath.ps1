param([long]$Hwnd = 0, [string]$Title = '')
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class PdfWin {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder s, int n);
}
"@
$h = if ($Hwnd -gt 0) { [IntPtr]$Hwnd } else { [PdfWin]::GetForegroundWindow() }
$sb = New-Object System.Text.StringBuilder 1024
[void][PdfWin]::GetWindowText($h, $sb, 1024)
$winTitle = if ($Title) { $Title } else { $sb.ToString() }
$procId = 0
[void][PdfWin]::GetWindowThreadProcessId($h, [ref]$procId)
$p = Get-CimInstance Win32_Process -Filter "ProcessId=$procId"
$proc = $p.Name
$cmd = [string]$p.CommandLine

function Clean-Url([string]$u) {
  $u = $u.Trim()
  if ($u -match '^file://') {
    try { return [System.Uri]::UnescapeDataString(([Uri]$u).LocalPath) } catch {}
  }
  if ($u -match '^https?://') { return $u }
  return $u
}

$cand = $null
$source = ''

# 1) 地址栏（Edge/Chrome 里打开的 PDF，地址栏就是文件路径或 URL）
try {
  $root = [System.Windows.Automation.AutomationElement]::FromHandle($h)
  if ($root) {
    $cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Edit)
    $edits = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
    for ($i = 0; $i -lt $edits.Count; $i++) {
      $e = $edits.Item($i)
      $v = ''
      try { $v = $e.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).Current.Value } catch {}
      if ($v -and $v -match '\.pdf($|[?#\s])') {
        $cand = $v; $source = 'address'; break
      }
    }
  }
} catch {}

# 2) 进程命令行（双击打开或带路径启动的情况）
if (-not $cand -and $cmd) {
  if ($cmd -match '(file:///[^"\s]+\.pdf)') { $cand = $Matches[1]; $source = 'cmdline' }
  elseif ($cmd -match '"([^"]+\.pdf)"') { $cand = $Matches[1]; $source = 'cmdline' }
  elseif ($cmd -match '([A-Z]:\\[^"\r\n]*?\.pdf)') { $cand = $Matches[1]; $source = 'cmdline' }
  elseif ($cmd -match '(\S+\.pdf)') { $cand = $Matches[1]; $source = 'cmdline' }
}

$out = [ordered]@{ path = ''; url = ''; source = ''; title = $winTitle; proc = $proc }
if ($cand) {
  $v = Clean-Url $cand
  if ($v -match '^https?://') { $out.url = $v; $out.source = $source }
  elseif (Test-Path -LiteralPath $v) { $out.path = (Resolve-Path -LiteralPath $v).Path; $out.source = $source }
}

# 3) 标题里的文件名：去常见目录找（最后手段，限深度）
if (-not $out.path -and -not $out.url -and $winTitle -match '^(.+?\.pdf)') {
  $name = $Matches[1].Trim()
  $dirs = @("$env:USERPROFILE\Desktop", "$env:USERPROFILE\Documents", "$env:USERPROFILE\Downloads", "$env:USERPROFILE\OneDrive\Desktop", "$env:USERPROFILE\OneDrive\Documents")
  foreach ($d in $dirs) {
    if (-not (Test-Path -LiteralPath $d)) { continue }
    $f = Get-ChildItem -LiteralPath $d -Recurse -Depth 4 -Filter $name -File -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($f) { $out.path = $f.FullName; $out.source = 'title-search'; break }
  }
}
$out | ConvertTo-Json -Compress
