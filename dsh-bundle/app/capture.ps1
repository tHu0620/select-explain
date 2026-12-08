# 抓当前前台窗口标题 + 选区文字。
# 选区优先走 UIA TextPattern.GetSelection()（不动剪贴板、无 Ctrl+C 副作用）：
#   1) 前台窗口根元素上的 TextPattern
#   2) 从 UIA 焦点元素向上找 6 层内的 TextPattern（Chrome/Word/记事本常见形态）
# 都拿不到才退回「发送 Ctrl+C + 读剪贴板」。stdout 只允许输出一行 JSON。
param([long]$Hwnd = 0)   # 测试用：显式指定窗口；正常调用留空 = 前台窗口

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class FgWin {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
}
"@

function Get-TextPatternSelection([System.Windows.Automation.AutomationElement]$el) {
  if (-not $el) { return '' }
  try {
    $tp = $el.GetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern)
    if (-not $tp) { return '' }
    $parts = New-Object System.Collections.Generic.List[string]
    foreach ($r in $tp.GetSelection()) {
      $t = $r.GetText(-1)
      if ($t) { $parts.Add($t) }
    }
    return [string]::Join([Environment]::NewLine, $parts).Trim()
  } catch { return '' }
}

function Get-UiaSelection([IntPtr]$hwnd) {
  $text = ''
  try {
    $root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
    $text = Get-TextPatternSelection $root
  } catch { }
  if ($text) { return $text }

  # 焦点元素（TextBox/文档区）常常才是真正支持 TextPattern 的那个
  # 文档/编辑控件往往在子树里才暴露 TextPattern（Word 的页面、部分编辑器的正文区）
  foreach ($ct in @([System.Windows.Automation.ControlType]::Document, [System.Windows.Automation.ControlType]::Edit)) {
    try {
      $cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, $ct)
      $els = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd).FindAll([System.Windows.Automation.TreeScope]::Subtree, $cond)
      $n = 0
      foreach ($e in $els) {
        if ($n -ge 20) { break }
        $n++
        $text = Get-TextPatternSelection $e
        if ($text) { return $text }
      }
    } catch { }
  }

  $focus = $null
  try { $focus = [System.Windows.Automation.AutomationElement]::FocusedElement } catch { }
  $walker = $null
  try { $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker } catch { }
  $guard = 0
  while ($focus -and $guard -lt 6) {
    $text = Get-TextPatternSelection $focus
    if ($text) { return $text }
    if (-not $walker) { break }
    try { $focus = $walker.GetParent($focus) } catch { break }
    $guard++
  }
  return ''
}

$h = if ($Hwnd -gt 0) { [IntPtr]$Hwnd } else { [FgWin]::GetForegroundWindow() }
$sb = New-Object System.Text.StringBuilder 512
[void][FgWin]::GetWindowText($h, $sb, 512)
$title = $sb.ToString()

[uint32]$ownerPid = 0
try { [void][FgWin]::GetWindowThreadProcessId($h, [ref]$ownerPid) } catch { }
$procName = ''
try { if ($ownerPid -gt 0) { $procName = (Get-Process -Id $ownerPid -ErrorAction Stop).ProcessName } } catch { }

$text = Get-UiaSelection $h
$source = 'uia'
if ($text.Length -gt 20000) { $text = '' }   # 明显不是选区，别把整篇当选中

if (-not $text) {
  try { [System.Windows.Forms.SendKeys]::SendWait('^c') } catch { }
  Start-Sleep -Milliseconds 170
  try {
    $raw = Get-Clipboard -Raw -Format Text -ErrorAction Stop
    if ($null -ne $raw) { $text = $raw }
  } catch { }
  $source = 'clip'
}

@{ text = $text; title = $title; hwnd = [int64]$h; source = $source; proc = $procName } | ConvertTo-Json -Compress
