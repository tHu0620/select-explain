param([long]$Hwnd = 0)

$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8

# 抓前台文档的全文（作为理解语境的背景），不改动用户的选区/剪贴板。
# 1) UIA TextPattern（Word、记事本、Chromium/Electron 文档）
# 2) Word COM —— 仅当前台窗口确实属于 WINWORD 时才用，否则会读到另一个不相关文档

Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

$sig = @"
using System;
using System.Runtime.InteropServices;
public class FgWin {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
}
"@
Add-Type -TypeDefinition $sig

$text = ''
$source = ''
$procName = ''

try {
  # 优先用调用方传进来的窗口句柄（热键按下那一刻抓到的那个），避免焦点漂移抓错窗口
  $hwnd = if ($Hwnd -gt 0) { [IntPtr]$Hwnd } else { [FgWin]::GetForegroundWindow() }
  if ($hwnd -ne [IntPtr]::Zero) {
    $procId = 0
    [void][FgWin]::GetWindowThreadProcessId($hwnd, [ref]$procId)
    if ($procId -gt 0) { $procName = (Get-Process -Id $procId).ProcessName }
    $root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
    $cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Document)
    $doc = $root.FindFirst([System.Windows.Automation.TreeScope]::Subtree, $cond)
    if ($doc) {
      $tp = $doc.GetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern)
      if ($tp) {
        $text = [string]$tp.DocumentRange.GetText(-1)
        if ($text) { $source = 'uia' }
      }
    }
  }
} catch { }

# 只有前台就是 Word 时才回退 COM：不然后台随便一个 Word 文档都被当成本次语境（会答错文档）
if ((-not $text -or $text.Length -lt 80) -and $procName -eq 'WINWORD') {
  try {
    $w = [Runtime.InteropServices.Marshal]::GetActiveObject('Word.Application')
    if ($w -and $w.ActiveDocument) {
      $t = [string]$w.ActiveDocument.Content.Text
      if ($t -and $t.Length -gt $text.Length) { $text = $t; $source = 'word-com' }
    }
  } catch { }
}

if ($text) { $text = $text.Trim() }

$out = [ordered]@{ text = $text; source = $source; len = $text.Length; proc = $procName }
$out | ConvertTo-Json -Compress
