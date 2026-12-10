<#
.SYNOPSIS
  Line-oriented JSON agent over Win32Native.cs, driven by roundtrip.mjs.

.DESCRIPTION
  Reads one request per line on stdin ({"id":1,"cmd":"keys","args":{...}}) and writes one reply
  per line on stdout ({"id":1,"result":...} or {"id":1,"error":"..."}). Text crosses the pipe as
  base64 UTF-8 (fields ending in B64) so that non-ASCII text is compared byte for byte.
#>
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 1
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -Path (Join-Path $PSScriptRoot 'Win32Native.cs')
Add-Type -AssemblyName System.Windows.Forms, System.Drawing

function ConvertTo-B64([string]$Text) { if ($null -eq $Text) { return $null }; [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($Text)) }
function ConvertFrom-B64([string]$Text) { [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Text)) }
function Get-Hwnd($Arguments) { [ClipboarWin4.Native]::Parse([string]$Arguments.hwnd) }

$NotifyRoot = 'HKCU:\Control Panel\NotifyIconSettings'

$Handlers = @{
  session      = {
    param($a)
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $result = [ClipboarWin4.Native]::Session()
    $result['apartment'] = "$([Threading.Thread]::CurrentThread.GetApartmentState())"
    $result['elevated'] = ([Security.Principal.WindowsPrincipal]$identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    $result['user'] = $identity.Name
    $result['screen'] = "$([Windows.Forms.SystemInformation]::VirtualScreen)"
    $result['workingArea'] = "$([Windows.Forms.Screen]::PrimaryScreen.WorkingArea)"
    $result
  }
  foreground   = { param($a) [ClipboarWin4.Native]::Foreground() }
  windows      = { param($a) , @([ClipboarWin4.Native]::TopLevel([int]$a.pid)) }
  children     = { param($a) , @([ClipboarWin4.Native]::Children((Get-Hwnd $a))) }
  activate     = { param($a) [ClipboarWin4.Native]::Activate((Get-Hwnd $a)) }
  suspend      = { param($a) @{ suspendedMs = [ClipboarWin4.Native]::SuspendFor([int]$a.pid, [int]$a.ms) } }
  resume       = { param($a) @{ status = [ClipboarWin4.Native]::Resume([int]$a.pid) } }
  keys         = { param($a) @{ sent = [ClipboarWin4.Native]::SendKeys([string]$a.chord) } }
  move         = { param($a) @{ sent = [ClipboarWin4.Native]::MoveTo([int]$a.x, [int]$a.y) } }
  button       = { param($a) @{ sent = [ClipboarWin4.Native]::Button([string]$a.button, [bool]$a.up) } }
  type         = { param($a) @{ sent = [ClipboarWin4.Native]::TypeText((ConvertFrom-B64 $a.textB64)) } }
  click        = { param($a) @{ sent = [ClipboarWin4.Native]::Click([int]$a.x, [int]$a.y, [string]$a.button) } }
  close        = { param($a) @{ posted = [ClipboarWin4.Native]::Close((Get-Hwnd $a)) } }
  gettext      = {
    param($a)
    $window = Get-Hwnd $a
    $edit = [ClipboarWin4.Native]::EditControl($window)
    if ($edit -eq [IntPtr]::Zero) { throw "No Edit/RichEdit control under $($a.hwnd): $((@([ClipboarWin4.Native]::Children($window)) | ForEach-Object { $_.ClassName }) -join ', ')" }
    @{ edit = [ClipboarWin4.Native]::Describe($edit); textB64 = (ConvertTo-B64 ([ClipboarWin4.Native]::GetText($edit))) }
  }
  settext      = {
    param($a)
    $edit = [ClipboarWin4.Native]::EditControl((Get-Hwnd $a))
    if ($edit -eq [IntPtr]::Zero) { throw "No Edit/RichEdit control under $($a.hwnd)" }
    @{ ok = [ClipboarWin4.Native]::SetText($edit, (ConvertFrom-B64 $a.textB64)) }
  }
  # Writes as another application: ClipboardSource owns the clipboard with a visible window.
  setclipboard = {
    param($a)
    switch ([string]$a.kind) {
      'text' { [ClipboarWin4.ClipboardSource]::SetText((ConvertFrom-B64 $a.textB64)) }
      'solid' { [ClipboarWin4.ClipboardSource]::SetSolid([int]$a.size, [byte]$a.red, [byte]$a.green, [byte]$a.blue) }
      'png' {
        $stream = [IO.MemoryStream]::new([Convert]::FromBase64String([string]$a.pngB64))
        $source = [Drawing.Bitmap]::new($stream)
        try {
          $rect = [Drawing.Rectangle]::new(0, 0, $source.Width, $source.Height)
          $bitmap = $source.Clone($rect, [Drawing.Imaging.PixelFormat]::Format24bppRgb)
          try {
            $data = $bitmap.LockBits($rect, [Drawing.Imaging.ImageLockMode]::ReadOnly, [Drawing.Imaging.PixelFormat]::Format24bppRgb)
            try {
              $rows = [byte[]]::new($data.Stride * $bitmap.Height)
              [Runtime.InteropServices.Marshal]::Copy($data.Scan0, $rows, 0, $rows.Length)
              [ClipboarWin4.ClipboardSource]::SetBitmap24($bitmap.Width, $bitmap.Height, $data.Stride, $rows)
            } finally { $bitmap.UnlockBits($data) }
          } finally { $bitmap.Dispose() }
        } finally { $source.Dispose(); $stream.Dispose() }
      }
      'empty' { [ClipboarWin4.ClipboardSource]::Clear() }
      default { throw "Unknown clipboard kind: $($a.kind)" }
    }
  }
  clipboardimage = {
    param($a)
    $image = [Windows.Forms.Clipboard]::GetImage()
    if ($null -eq $image) { return @{ pngB64 = $null } }
    $stream = [IO.MemoryStream]::new()
    try { $image.Save($stream, [Drawing.Imaging.ImageFormat]::Png); @{ pngB64 = [Convert]::ToBase64String($stream.ToArray()) } }
    finally { $stream.Dispose(); $image.Dispose() }
  }
  # CF_HDROP paths; WinForms retries while another process holds the clipboard open.
  clipboardfiles = { param($a) , @([Windows.Forms.Clipboard]::GetFileDropList()) }
  clipboard    = {
    param($a)
    $result = [ClipboarWin4.Native]::Clipboard()
    if ($result.ContainsKey('text')) { $result['textB64'] = ConvertTo-B64 ([string]$result['text']); $result.Remove('text') | Out-Null }
    $result
  }
  notifyrect   = { param($a) [ClipboarWin4.Native]::NotifyIconRect((Get-Hwnd $a), [uint32]$a.id) }
  menuitems    = { param($a) , @([ClipboarWin4.Native]::MenuItems((Get-Hwnd $a))) }
  screenshot   = {
    param($a)
    $bounds = [Windows.Forms.SystemInformation]::VirtualScreen
    $bitmap = [Drawing.Bitmap]::new($bounds.Width, $bounds.Height)
    $graphics = [Drawing.Graphics]::FromImage($bitmap)
    try {
      $graphics.CopyFromScreen($bounds.Left, $bounds.Top, 0, 0, $bitmap.Size)
      $bitmap.Save([string]$a.path, [Drawing.Imaging.ImageFormat]::Png)
    } finally { $graphics.Dispose(); $bitmap.Dispose() }
    @{ path = $a.path; size = "$($bounds.Width)x$($bounds.Height)" }
  }
  # Windows records every notification-area icon it has seen under NotifyIconSettings.
  notifysettings = {
    param($a)
    , @(Get-ChildItem $NotifyRoot -ErrorAction SilentlyContinue | ForEach-Object {
        $item = Get-ItemProperty $_.PSPath
        @{ key = $_.PSChildName
          executablePath = "$($item.PSObject.Properties['ExecutablePath'].Value)"
          initialTooltip = "$($item.PSObject.Properties['InitialTooltip'].Value)"
          isPromoted = $item.PSObject.Properties['IsPromoted'].Value }
      })
  }
  promote      = {
    param($a)
    $changed = @()
    foreach ($key in @(Get-ChildItem $NotifyRoot -ErrorAction SilentlyContinue)) {
      $path = "$((Get-ItemProperty $key.PSPath).PSObject.Properties['ExecutablePath'].Value)"
      if ($path -like "*$($a.match)*") {
        Set-ItemProperty -Path $key.PSPath -Name IsPromoted -Value 1 -Type DWord
        $changed += $key.PSChildName
      }
    }
    @{ promoted = $changed }
  }
  # Buttons UI Automation sees in the taskbar (Shell_TrayWnd) whose name contains `match`: a
  # notification icon is there only when it is shown in the notification area, not in the overflow.
  trayicons    = {
    param($a)
    Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
    $root = [Windows.Automation.AutomationElement]::RootElement
    $byClass = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ClassNameProperty, 'Shell_TrayWnd')
    $taskbar = $root.FindFirst([Windows.Automation.TreeScope]::Children, $byClass)
    if ($null -eq $taskbar) { throw 'Shell_TrayWnd not found by UI Automation' }
    $match = [string]$a.match
    , @($taskbar.FindAll([Windows.Automation.TreeScope]::Descendants, [Windows.Automation.Condition]::TrueCondition) |
      Where-Object { $_.Current.Name -and $_.Current.Name -like "*$match*" } |
      ForEach-Object {
        $r = $_.Current.BoundingRectangle
        $finite = -not ([double]::IsInfinity($r.Left) -or [double]::IsNaN($r.Left))
        @{ name = $_.Current.Name; type = $_.Current.ControlType.ProgrammaticName; className = $_.Current.ClassName
          offscreen = $_.Current.IsOffscreen
          left = $(if ($finite) { [int]$r.Left } else { 0 }); top = $(if ($finite) { [int]$r.Top } else { 0 })
          right = $(if ($finite) { [int]$r.Right } else { 0 }); bottom = $(if ($finite) { [int]$r.Bottom } else { 0 }) }
      })
  }
}

[Console]::Out.WriteLine('{"ready":true}')
while ($null -ne ($line = [Console]::In.ReadLine())) {
  if (-not $line.Trim()) { continue }
  $request = $line | ConvertFrom-Json -AsHashtable
  try {
    $handler = $Handlers[[string]$request.cmd]
    if (-not $handler) { throw "Unknown command: $($request.cmd)" }
    $arguments = if ($request.ContainsKey('args') -and $request.args) { $request.args } else { @{} }
    $result = & $handler $arguments
    $reply = @{ id = $request.id; result = $result }
  } catch {
    $reply = @{ id = $request.id; error = "$($_.Exception.Message)" }
  }
  [Console]::Out.WriteLine(($reply | ConvertTo-Json -Depth 8 -Compress))
}
