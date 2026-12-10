<#
.SYNOPSIS
  Memory and start time of the Electron app (0.11.2) and the Tauri app, measured the same way on
  the same disposable machine (CI runner), one app after the other (WIN8).

.DESCRIPTION
  One CI step per phase; every phase but environment and summary takes -App electron|tauri. For each
  app in turn: install, first-start, timed-starts, seed, history-idle, tooltip, uninstall. The two
  apps share %APPDATA%\ClipBoard Manager (profile, settings, Electron's Chromium state), the pipe
  name and the HKCU Run value, so the uninstall phase also deletes every file and key the app left
  and checks the machine is back to its state before the first install: the second app starts on a
  clean profile, as the first did.

    environment   Runner hardware and software; the per-user folders present before any install.
    install       Silent install (/S): installer size, installed folder size.
    first-start   First start after the install, DevTools open (Electron: --remote-debugging-port;
                  Tauri: the HKLM WebView2 AdditionalBrowserArguments policy): time from the process
                  creation to the first-run page loaded; the first run completed through the app's
                  own API, identically for both (createProfile plain, completeOnboarding postponed).
    timed-starts  5 cold starts (standby list purged before each) and 5 warm ones, no DevTools:
                  process creation to ready, then the process tree sampled $SettleSeconds s after ready.
                  A start still running without ready after $ReadyTimeoutSeconds s is retried once per
                  app in the job (here or in history-idle), marked as retried in the summary table.
    seed          A history of 500 text clips and 20 PNG images imported through the app's own
                  importHistory (DevTools open), counted back through queryHistory.
    history-idle  3 starts on that history, no DevTools: ready, then the tree sampled after the same
                  settle time.
    tooltip       One start with DevTools: the tree sampled after the settle time with each
                  process's role; the Tooltip opened 6 times with the real Ctrl+Shift+V over Notepad,
                  timed to a newly visible app window holding Tooltip rows; then every page tagged to
                  its renderer process (which process is which window).
    uninstall     Silent uninstall, then the leftovers deleted (profile, WebView2/Chromium data,
                  native-host folder, Run value, host keys) and the clean state checked.
    summary       One table with both apps (min / median / max), the runner's hardware and the
                  per-process breakdown; fails only when a measurement is missing.

  Ready = the first 20 ms poll of \\.\pipe\ that lists clipboard-manager-*, from the app process
  creation time. Both apps create this sync pipe as their last start-up step, after the tray, the
  overlays and the global shortcuts (Electron app-runtime.ts: "... tray → watcher → shortcuts →
  sync"; Tauri DesktopRuntime: sync last). Its limit: ready says the app can answer the shortcut,
  not that a hidden overlay page has finished loading.

  Memory: one source for both apps and every process, the Process performance counters
  (Win32_PerfRawData_PerfProc_Process): "Working Set - Private", "Working Set" and "Private Bytes"
  (commit charge), summed over the app process and all its descendants (Win32_Process parent links,
  as the first-start audit builds its trees), WebView2 and Chromium children included.

  Runs only on a disposable GitHub-hosted runner: it installs and uninstalls both apps, deletes their
  per-user data, sets a machine-wide WebView2 policy and purges the standby memory list.
#>
param(
  [Parameter(Mandatory)]
  [ValidateSet('environment', 'install', 'first-start', 'timed-starts', 'seed', 'history-idle', 'tooltip', 'uninstall', 'summary')]
  [string]$Phase,
  [ValidateSet('electron', 'tauri')]
  [string]$App
)

if ($Phase -ne 'summary' -and ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted')) {
  Write-Host "::error::Refusing to run phase '$Phase' (GITHUB_ACTIONS='$env:GITHUB_ACTIONS', RUNNER_ENVIRONMENT='$env:RUNNER_ENVIRONMENT'): it installs and uninstalls two apps, deletes their user data, sets a machine-wide WebView2 policy and purges the standby list; it runs only on a disposable GitHub-hosted runner."
  exit 1
}
if ($Phase -notin @('environment', 'summary') -and -not $App) {
  Write-Host "::error::Phase '$Phase' needs -App electron|tauri"
  exit 1
}
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 1

$Out = if ($env:FOOTPRINT_OUT) { $env:FOOTPRINT_OUT } else { Join-Path $env:RUNNER_TEMP 'app-footprint' }
$Logs = Join-Path $Out 'logs'
$Shots = Join-Path $Out 'screenshots'
New-Item -ItemType Directory -Force -Path $Out, $Logs, $Shots | Out-Null
$StateFile = Join-Path $Out 'state.json'
$ProductName = 'ClipBoard Manager'
$UserData = Join-Path $env:APPDATA $ProductName
$Apps = @{
  electron = @{ label = 'Electron 0.11.2'; exeName = "$ProductName.exe"; uninstallerName = "Uninstall $ProductName.exe"
    installerDir = $(if ($env:FOOTPRINT_ELECTRON_INSTALLER_DIR) { $env:FOOTPRINT_ELECTRON_INSTALLER_DIR } else { 'electron-installer' }) }
  # `mainBinaryName` in src-tauri/tauri.windows.conf.json; the WebView2 policy value is keyed by it.
  tauri = @{ label = 'Tauri'; exeName = 'clipboar.exe'; uninstallerName = 'uninstall.exe'
    installerDir = $(if ($env:FOOTPRINT_TAURI_INSTALLER_DIR) { $env:FOOTPRINT_TAURI_INSTALLER_DIR } else { 'tauri-installer' }) }
}
# The apps the summary requires, in the order this runner measured them.
$Order = @(if ($env:FOOTPRINT_APPS) { $env:FOOTPRINT_APPS -split ',' | ForEach-Object { $_.Trim() } } else { 'electron', 'tauri' })
$PipePrefix = 'clipboard-manager-'
$DevToolsPort = 9222
$WebViewPolicyKey = 'HKLM:\SOFTWARE\Policies\Microsoft\Edge\WebView2\AdditionalBrowserArguments'
$SettleSeconds = 30
$ReadyTimeoutSeconds = 90
$RunsPerKind = 5
$HistoryRuns = 3
$HistoryTexts = 500
$HistoryImages = 20
$TooltipOpens = 6
$Driver = Join-Path $PSScriptRoot 'app-footprint-cdp.mjs'
$AgentScript = Join-Path $PSScriptRoot 'app-roundtrip\win32-agent.ps1'
$WindowSource = Join-Path $PSScriptRoot 'app-roundtrip\Win32Native.cs'
$HostKeys = @('Software\Google\Chrome\NativeMessagingHosts\com.lorenzo.clipboard_manager',
  'Software\Microsoft\Edge\NativeMessagingHosts\com.lorenzo.clipboard_manager',
  'Software\Mozilla\NativeMessagingHosts\com.lorenzo.clipboard_manager')
$script:Failures = [System.Collections.Generic.List[string]]::new()

# ---------------------------------------------------------------- helpers

function Read-State {
  if (Test-Path $StateFile) { return Get-Content -Raw $StateFile | ConvertFrom-Json -AsHashtable }
  return @{ apps = @{} }
}
function Write-State($State) { $State | ConvertTo-Json -Depth 14 | Set-Content -Path $StateFile -Encoding utf8 }
function Add-Summary([string[]]$Lines) {
  if ($env:GITHUB_STEP_SUMMARY) { $Lines | Out-File -FilePath $env:GITHUB_STEP_SUMMARY -Append -Encoding utf8 }
  $Lines | ForEach-Object { Write-Host $_ }
}
function Fail([string]$Message) { $script:Failures.Add($Message); Write-Host "::error::$Message" }
function Open-Group([string]$Title) { Write-Host "::group::$Title" }
function Close-Group { Write-Host '::endgroup::' }
function Get-NowMs { [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() }
function ConvertTo-Ms([datetime]$Time) { [DateTimeOffset]::new($Time.ToUniversalTime()).ToUnixTimeMilliseconds() }
function Format-MiB($Bytes) { if ($null -eq $Bytes) { 'n/a' } else { '{0:N1} MiB' -f ([double]$Bytes / 1MB) } }
function Write-Table($Rows) { $Rows | Format-Table -AutoSize -Wrap | Out-String -Width 400 | Write-Host }
function Get-Median([double[]]$Values) {
  $sorted = @($Values | Sort-Object)
  if ($sorted.Count -eq 0) { return $null }
  $middle = [math]::Floor($sorted.Count / 2)
  if ($sorted.Count % 2) { return $sorted[$middle] }
  return ($sorted[$middle - 1] + $sorted[$middle]) / 2
}

function Save-Screenshot([string]$Name) {
  try {
    Add-Type -AssemblyName System.Windows.Forms, System.Drawing
    $bounds = [System.Windows.Forms.SystemInformation]::VirtualScreen
    $bitmap = [System.Drawing.Bitmap]::new($bounds.Width, $bounds.Height)
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    $graphics.CopyFromScreen($bounds.Left, $bounds.Top, 0, 0, $bitmap.Size)
    $path = Join-Path $Shots "$Name.png"
    $bitmap.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
    $graphics.Dispose(); $bitmap.Dispose()
    Write-Host "screenshot: $path"
  } catch { Write-Host "screenshot $Name failed: $($_.Exception.Message)" }
}

function Get-AppPipes {
  @([System.IO.Directory]::GetFiles('\\.\pipe\') | ForEach-Object { [System.IO.Path]::GetFileName($_) } | Where-Object { $_.StartsWith($PipePrefix) })
}

function Get-InstallEntries {
  foreach ($key in @(Get-ChildItem 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall' -ErrorAction SilentlyContinue)) {
    $p = Get-ItemProperty $key.PSPath
    if (-not ($p.PSObject.Properties['DisplayName'] -and $p.DisplayName -like 'ClipBoard*')) { continue }
    $uninstaller = "$($p.UninstallString)" -replace '^"([^"]+)".*$', '$1'
    [pscustomobject]@{ key = $key.PSChildName; displayName = $p.DisplayName; version = "$($p.PSObject.Properties['DisplayVersion'].Value)"
      uninstaller = $uninstaller; dir = (Split-Path -Parent $uninstaller); leaf = (Split-Path -Leaf $uninstaller) }
  }
}

function Get-AllProcesses {
  @(Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, Name, ExecutablePath, CommandLine, CreationDate)
}

# The app process and all its descendants (a child created before its parent is a reused PID).
function Get-Tree([int]$RootId) {
  $all = Get-AllProcesses
  $root = @($all | Where-Object { $_.ProcessId -eq $RootId })
  if ($root.Count -eq 0) { return @() }
  $result = [System.Collections.Generic.List[object]]::new()
  $queue = [System.Collections.Generic.Queue[object]]::new()
  $queue.Enqueue($root[0])
  while ($queue.Count -gt 0) {
    $node = $queue.Dequeue()
    $result.Add($node)
    foreach ($child in $all) {
      if ($child.ParentProcessId -eq $node.ProcessId -and $child.ProcessId -ne $node.ProcessId -and
        $child.CreationDate -ge $node.CreationDate) { $queue.Enqueue($child) }
    }
  }
  return $result.ToArray()
}

function Get-Role($Node, [int]$RootId, [string]$AppName) {
  $commandLine = "$($Node.CommandLine)"
  if ($Node.ProcessId -eq $RootId) { return $(if ($AppName -eq 'electron') { 'main (Electron browser process, Node)' } else { 'main (Rust app)' }) }
  $type = if ($commandLine -match '--type=([\w-]+)') { $Matches[1] } else { '' }
  if ($type -eq 'utility') {
    $sub = if ($commandLine -match '--utility-sub-type=([\w.]+)') { $Matches[1] } else { '?' }
    return "utility $sub"
  }
  if ($type -eq 'renderer') { return 'renderer' }
  if ($type -eq 'gpu-process') { return 'GPU' }
  if ($type -eq 'crashpad-handler') { return 'crash reporter' }
  if ($type) { return $type }
  if ($Node.Name -eq 'msedgewebview2.exe') { return 'WebView2 browser process' }
  return $Node.Name
}

# Memory of the app tree: one Win32_PerfRawData_PerfProc_Process query (same instant, same source
# for the three counters and both apps), summed over the tree.
function Measure-Tree([int]$RootId, [string]$AppName) {
  $tree = @(Get-Tree $RootId)
  if ($tree.Count -eq 0) { throw "No app process (pid $RootId) to measure" }
  $counters = @{}
  for ($attempt = 1; $attempt -le 3; $attempt++) {
    $ids = @($tree | ForEach-Object { [int]$_.ProcessId })
    $counters = @{}
    foreach ($row in @(Get-CimInstance Win32_PerfRawData_PerfProc_Process -Property IDProcess, WorkingSet, WorkingSetPrivate, PrivateBytes)) {
      if ([int]$row.IDProcess -in $ids) { $counters[[int]$row.IDProcess] = $row }
    }
    $missing = @($ids | Where-Object { -not $counters.ContainsKey($_) })
    if ($missing.Count -eq 0) { break }
    # A process that exited between the two queries is dropped; one still running needs its counters.
    $tree = @($tree | Where-Object { $counters.ContainsKey([int]$_.ProcessId) -or (Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue) })
    Start-Sleep -Milliseconds 500
  }
  if (-not $counters.ContainsKey($RootId)) { throw "No performance counters for the app process (pid $RootId)" }
  $rows = @(foreach ($node in $tree) {
      $counter = $counters[[int]$node.ProcessId]
      if (-not $counter) { throw "No performance counters for $($node.Name) pid $($node.ProcessId) of the app tree" }
      [ordered]@{ pid = [int]$node.ProcessId; parent = [int]$node.ParentProcessId; name = $node.Name; role = (Get-Role $node $RootId $AppName)
        privateWorkingSetBytes = [int64]$counter.WorkingSetPrivate; workingSetBytes = [int64]$counter.WorkingSet; commitBytes = [int64]$counter.PrivateBytes
        commandLine = "$($node.CommandLine)" }
    })
  $sum = @{ privateWorkingSetBytes = [int64]0; workingSetBytes = [int64]0; commitBytes = [int64]0 }
  foreach ($row in $rows) { foreach ($key in @($sum.Keys)) { $sum[$key] += $row[$key] } }
  return [ordered]@{ processCount = $rows.Count; privateWorkingSetBytes = $sum.privateWorkingSetBytes; workingSetBytes = $sum.workingSetBytes
    commitBytes = $sum.commitBytes; processes = $rows; visibleWindows = @(Get-VisibleWindows @($rows | ForEach-Object { $_.pid })) }
}

function Get-VisibleWindows([int[]]$Pids) {
  if (-not ('ClipboarWin4.Native' -as [type])) { Add-Type -Path $WindowSource }
  foreach ($id in $Pids) {
    foreach ($window in @([ClipboarWin4.Native]::TopLevel($id))) {
      # Tao's message windows and the single-instance window are "visible" at 16x16 but never on screen.
      if ($window.Visible -and $window.Width -ge 64 -and $window.Height -ge 64) { "$($window.ClassName) '$($window.Title)' $($window.Width)x$($window.Height) (pid $id)" }
    }
  }
}

function Show-Tree([string]$Title, $Memory) {
  Open-Group "$Title`: $($Memory.processCount) processes, private working set $(Format-MiB $Memory.privateWorkingSetBytes), working set $(Format-MiB $Memory.workingSetBytes), commit $(Format-MiB $Memory.commitBytes)"
  Write-Table ($Memory.processes | ForEach-Object {
      [pscustomobject]@{ pid = $_.pid; parent = $_.parent; name = $_.name; role = $_.role; privateWS = (Format-MiB $_.privateWorkingSetBytes)
        workingSet = (Format-MiB $_.workingSetBytes); commit = (Format-MiB $_.commitBytes); commandLine = "$($_.commandLine)".Substring(0, [math]::Min(160, "$($_.commandLine)".Length)) }
    })
  Write-Host "Visible top-level windows of the tree: $(if (@($Memory.visibleWindows).Count) { $Memory.visibleWindows -join '; ' } else { 'none' })"
  Close-Group
}

function Get-AppInfo($State) {
  $info = $State.apps[$App]
  if (-not $info -or -not $info.exe) { throw "$App is not installed (no executable in the state)" }
  return $info
}

function Set-DevToolsPolicy([bool]$On) {
  if ($On) {
    New-Item -Path $WebViewPolicyKey -Force | Out-Null
    Set-ItemProperty -Path $WebViewPolicyKey -Name $Apps.tauri.exeName -Value "--remote-debugging-port=$DevToolsPort"
  } else {
    Remove-ItemProperty -Path $WebViewPolicyKey -Name $Apps.tauri.exeName -ErrorAction SilentlyContinue
  }
}

# DevTools: Electron through its own command-line switch, the Tauri app's WebView2 through the HKLM
# policy (runner processes are elevated: WebView2 ignores WEBVIEW2_* variables there). Without
# -DevTools the policy is removed first, so a measured start never has a DevTools port.
function Start-App($Info, [string]$Name, [switch]$DevTools) {
  $stale = @(Get-AppPipes)
  if ($stale.Count) { throw "An app pipe is already listed before starting $($Name): $($stale -join ', ')" }
  $others = @(Get-Process -Name ([IO.Path]::GetFileNameWithoutExtension($Info.exeName)) -ErrorAction SilentlyContinue)
  if ($others.Count) { throw "$($Info.exeName) already runs before $($Name): $(($others | ForEach-Object Id) -join ', ')" }
  $arguments = @()
  if ($App -eq 'tauri') { Set-DevToolsPolicy ([bool]$DevTools) }
  elseif ($DevTools) { $arguments += "--remote-debugging-port=$DevToolsPort" }
  $parameters = @{ FilePath = $Info.exe; WorkingDirectory = $Info.installDir; PassThru = $true
    RedirectStandardOutput = (Join-Path $Logs "$App-$Name.stdout.txt"); RedirectStandardError = (Join-Path $Logs "$App-$Name.stderr.txt") }
  if ($arguments.Count) { $parameters.ArgumentList = $arguments }
  $process = Start-Process @parameters
  $null = $process.Handle # keeps the exit code readable after exit
  return @{ name = $Name; process = $process; pid = $process.Id; startMs = (ConvertTo-Ms $process.StartTime); exeName = $Info.exeName }
}

# The launched process alive, the only main instance of its executable, and the pipe listed.
function Assert-OwnsInstance($Launch, [string]$When) {
  if ($Launch.process.HasExited) { throw "$($When): the app (pid $($Launch.pid)) has exited with code $($Launch.process.ExitCode)" }
  $tree = @(Get-Tree $Launch.pid | ForEach-Object { [int]$_.ProcessId })
  $others = @(Get-Process -Name ([IO.Path]::GetFileNameWithoutExtension($Launch.exeName)) -ErrorAction SilentlyContinue | Where-Object { [int]$_.Id -notin $tree })
  if ($others.Count) { throw "$($When): another $($Launch.exeName) runs outside the app tree: $(($others | ForEach-Object Id) -join ', ')" }
  if ((Get-AppPipes).Count -eq 0) { throw "$($When): the app pipe is not listed" }
}

# Milliseconds from the process creation to the first 20 ms poll that lists the pipe.
function Wait-Ready($Launch) {
  $timer = [System.Diagnostics.Stopwatch]::StartNew()
  while ($timer.Elapsed.TotalSeconds -lt $ReadyTimeoutSeconds) {
    if ($Launch.process.HasExited) { throw "The app exited with code $($Launch.process.ExitCode) before its ready signal" }
    if ((Get-AppPipes).Count -gt 0) {
      $now = Get-NowMs
      $Launch.readyAtMs = $now
      return [int64]($now - $Launch.startMs)
    }
    Start-Sleep -Milliseconds 20
  }
  throw "No ready signal (\\.\pipe\$PipePrefix*) within $ReadyTimeoutSeconds s"
}

function Wait-Settled($Launch) {
  Start-Sleep -Milliseconds ([math]::Max(0, [int64]$Launch.readyAtMs + $SettleSeconds * 1000 - (Get-NowMs)))
  Assert-OwnsInstance $Launch "$SettleSeconds s after ready"
}

# Kills the whole tree at once (Electron's PowerShell clipboard reader does not exit with its parent).
function Stop-AppTree([int]$RootId) {
  $tree = @(Get-Tree $RootId)
  foreach ($node in $tree) { Stop-Process -Id $node.ProcessId -Force -ErrorAction SilentlyContinue }
  $timer = [System.Diagnostics.Stopwatch]::StartNew()
  do {
    Start-Sleep -Milliseconds 200
    $alive = @($tree | Where-Object { Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue })
  } while (($alive.Count -gt 0 -or (Get-AppPipes).Count -gt 0) -and $timer.Elapsed.TotalSeconds -lt 15)
  if ($alive.Count) { throw "Still running 15 s after the kill: $(($alive | ForEach-Object { "$($_.Name)#$($_.ProcessId)" }) -join ', ')" }
  if ((Get-AppPipes).Count) { throw "The app pipe is still listed 15 s after the kill: $((Get-AppPipes) -join ', ')" }
}

function Invoke-Driver([string]$Command, [string]$Name, [string[]]$Arguments) {
  $report = Join-Path $Out "cdp-$Name.json"
  Remove-Item -LiteralPath $report -ErrorAction SilentlyContinue
  $ErrorActionPreference = 'Continue'
  node $Driver $Command --port $DevToolsPort --out $Out --name $Name @Arguments 2>&1 | Out-Host
  $code = $LASTEXITCODE
  $ErrorActionPreference = 'Stop'
  $result = if (Test-Path $report) { Get-Content -Raw $report | ConvertFrom-Json -AsHashtable } else { @{ error = "no driver report ($report)" } }
  if ($code -ne 0) { throw "Driver $Command failed (exit $code): $($result.error)" }
  return $result
}

$MemoryPurgeSource = @'
using System;
using System.Runtime.InteropServices;
public static class FootprintMemory {
  [StructLayout(LayoutKind.Sequential, Pack = 4)]
  struct TokenPrivileges { public int Count; public long Luid; public int Attributes; }
  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool LookupPrivilegeValue(string system, string name, out long luid);
  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool AdjustTokenPrivileges(IntPtr token, bool disableAll, ref TokenPrivileges state, int length, IntPtr previous, IntPtr returned);
  [DllImport("kernel32.dll")]
  static extern IntPtr GetCurrentProcess();
  [DllImport("ntdll.dll")]
  static extern int NtSetSystemInformation(int infoClass, ref int info, int length);
  static void Enable(string privilege) {
    IntPtr token;
    if (!OpenProcessToken(GetCurrentProcess(), 0x28, out token)) throw new Exception("OpenProcessToken " + Marshal.GetLastWin32Error());
    long luid;
    if (!LookupPrivilegeValue(null, privilege, out luid)) throw new Exception("LookupPrivilegeValue " + Marshal.GetLastWin32Error());
    var state = new TokenPrivileges { Count = 1, Luid = luid, Attributes = 2 };
    if (!AdjustTokenPrivileges(token, false, ref state, 0, IntPtr.Zero, IntPtr.Zero) || Marshal.GetLastWin32Error() != 0)
      throw new Exception("AdjustTokenPrivileges " + Marshal.GetLastWin32Error());
  }
  // SystemMemoryListInformation (80): 3 = flush the modified list, 4 = purge the standby list.
  public static void Purge() {
    Enable("SeProfileSingleProcessPrivilege");
    foreach (int command in new[] { 3, 4 }) {
      int value = command;
      int status = NtSetSystemInformation(80, ref value, 4);
      if (status != 0) throw new Exception("NtSetSystemInformation(" + command + ") NTSTATUS 0x" + status.ToString("X8"));
    }
  }
}
'@

function Get-StandbyBytes {
  $memory = Get-CimInstance Win32_PerfRawData_PerfOS_Memory
  return [int64]$memory.StandbyCacheCoreBytes + [int64]$memory.StandbyCacheNormalPriorityBytes + [int64]$memory.StandbyCacheReserveBytes
}

function Clear-StandbyList {
  if (-not ('FootprintMemory' -as [type])) { Add-Type -TypeDefinition $MemoryPurgeSource }
  $before = Get-StandbyBytes
  [FootprintMemory]::Purge()
  return @{ standbyBeforeBytes = $before; standbyAfterBytes = (Get-StandbyBytes) }
}

function Get-FolderSize([string]$Path) {
  $files = @(Get-ChildItem -LiteralPath $Path -Recurse -File -Force -ErrorAction SilentlyContinue)
  $bytes = [int64]0; foreach ($file in $files) { $bytes += $file.Length }
  return @{ bytes = $bytes; files = $files.Count }
}

function Get-TopFolders {
  @{ appData = @(Get-ChildItem -LiteralPath $env:APPDATA -Directory -Force | ForEach-Object Name)
    localAppData = @(Get-ChildItem -LiteralPath $env:LOCALAPPDATA -Directory -Force | ForEach-Object Name)
    programs = @(Get-ChildItem -LiteralPath (Join-Path $env:LOCALAPPDATA 'Programs') -Directory -Force -ErrorAction SilentlyContinue | ForEach-Object Name) }
}

# Per process of the tree: CPU time and the CPU used over 5 s, to tell a slow start from a stuck one.
function Get-TreeActivity([int]$RootId) {
  $tree = @(Get-Tree $RootId)
  $before = @{}
  foreach ($node in $tree) { $process = Get-Process -Id $node.ProcessId -ErrorAction SilentlyContinue; if ($process) { $before[[int]$node.ProcessId] = $process.TotalProcessorTime.TotalSeconds } }
  Start-Sleep -Seconds 5
  return @(foreach ($node in $tree) {
      $process = Get-Process -Id $node.ProcessId -ErrorAction SilentlyContinue
      $cpu = if ($process) { $process.TotalProcessorTime.TotalSeconds } else { $null }
      [ordered]@{ pid = [int]$node.ProcessId; name = $node.Name; role = (Get-Role $node $RootId $App); alive = [bool]$process
        cpuSeconds = $(if ($null -ne $cpu) { [math]::Round($cpu, 2) }); cpuSecondsLast5s = $(if ($null -ne $cpu -and $before.ContainsKey([int]$node.ProcessId)) { [math]::Round($cpu - $before[[int]$node.ProcessId], 2) })
        privateBytes = $(if ($process) { [int64]$process.PrivateMemorySize64 }) }
    })
}

# One start, ready, the settle time, one tree sample, the kill. Records a failure, does not fail.
function Invoke-MeasuredStart($Info, [string]$Name, [string]$Kind, [switch]$Purge) {
  $run = [ordered]@{ name = $Name; kind = $Kind }
  if ($Purge) {
    try { $run.purge = Clear-StandbyList } catch { $run.purge = @{ error = $_.Exception.Message }; Fail "$($App) $($Name): standby purge failed: $($_.Exception.Message)" }
  }
  $launch = Start-App $Info $Name
  $run.pid = $launch.pid
  try {
    $run.readyMs = Wait-Ready $launch
    Assert-OwnsInstance $launch 'At ready'
    Wait-Settled $launch
    $run.memory = Measure-Tree $launch.pid $App
    Show-Tree "$($Info.label) $Name tree $SettleSeconds s after ready" $run.memory
  } catch {
    $run.error = $_.Exception.Message
    Save-Screenshot "$App-$Name-failed"
    # Still running without its ready signal at the timeout.
    $run.noReady = -not $run.Contains('readyMs') -and -not $launch.process.HasExited
    if ($run.noReady) {
      try {
        $run.treeAtTimeout = @(Get-TreeActivity $launch.pid)
        Open-Group "$App $Name without a ready signal after $ReadyTimeoutSeconds s: the app tree, CPU used over 5 s"
        Write-Table ($run.treeAtTimeout | ForEach-Object { [pscustomobject]$_ })
        Close-Group
      } catch { Write-Host "app tree of $Name not read: $($_.Exception.Message)" }
    }
  } finally {
    Stop-AppTree $launch.pid
  }
  $memory = if ($run.Contains('memory')) { $run.memory } else { $null }
  Write-Host "$App $Name ready=$(if ($run.Contains('readyMs')) { "$($run.readyMs) ms" } else { 'n/a' }) processes=$(if ($memory) { $memory.processCount }) privateWS=$(if ($memory) { Format-MiB $memory.privateWorkingSetBytes }) workingSet=$(if ($memory) { Format-MiB $memory.workingSetBytes }) commit=$(if ($memory) { Format-MiB $memory.commitBytes })$(if ($run.Contains('purge') -and $run.purge.standbyBeforeBytes) { " standby $(Format-MiB $run.purge.standbyBeforeBytes) -> $(Format-MiB $run.purge.standbyAfterBytes)" })"
  Start-Sleep -Seconds 2
  return $run
}

# A start still running without its ready signal after $ReadyTimeoutSeconds s (slow runner: one
# Electron cold start once took 63 s) gets one more attempt, once per app in the whole job; the
# summary table marks the start as retried. Any other failure, a second one or a failed retry
# fails the job.
function Invoke-CountedStart($Info, [string]$Name, [string]$Kind, [switch]$Purge) {
  $run = Invoke-MeasuredStart $Info $Name $Kind -Purge:$Purge
  if ($run.Contains('error') -and $run.noReady -and -not $Info.Contains('retried')) {
    $Info.retried = @{ name = $Name; kind = $Kind; error = $run.error }
    Write-Host "::warning::$App $($Name): $($run.error); one more attempt, the only one for $App in this job"
    $failed = $run
    $run = Invoke-MeasuredStart $Info "$Name-retry" $Kind -Purge:$Purge
    $run.retriedAfter = $failed
  }
  if ($run.Contains('error')) { Fail "$App $($Name)$(if ($run.Contains('retriedAfter')) { ' (retried)' }): $($run.error)" }
  return $run
}

# ---------------------------------------------------------------- phases

function Invoke-Environment($State) {
  $os = Get-CimInstance Win32_OperatingSystem
  $cpu = @(Get-CimInstance Win32_Processor)
  $disk = try { @(Get-PhysicalDisk | ForEach-Object { "$($_.FriendlyName) $($_.MediaType) $([math]::Round($_.Size / 1GB)) GB" }) -join '; ' } catch { "unknown ($($_.Exception.Message))" }
  $webView = foreach ($path in @('HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}',
      'HKLM:\SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}')) {
    $version = (Get-ItemProperty -LiteralPath $path -ErrorAction SilentlyContinue).pv
    if ($version) { $version }
  }
  $webViewVersion = @($webView)[0]
  $webViewRoot = Join-Path ${env:ProgramFiles(x86)} "Microsoft\EdgeWebView\Application\$webViewVersion"
  $webViewSize = if ($webViewVersion -and (Test-Path $webViewRoot)) { Get-FolderSize $webViewRoot } else { $null }
  $defender = try { $status = Get-MpComputerStatus; "real-time protection $($status.RealTimeProtectionEnabled), exclusions $(@((Get-MpPreference).ExclusionPath).Count) paths" } catch { "unknown ($($_.Exception.Message))" }
  $State.environment = [ordered]@{
    cpu = "$($cpu[0].Name.Trim()) ($($cpu[0].NumberOfCores) cores, $(($cpu | Measure-Object NumberOfLogicalProcessors -Sum).Sum) logical, $($cpu[0].MaxClockSpeed) MHz)"
    memory = "$([math]::Round($os.TotalVisibleMemorySize / 1MB, 1)) GiB"
    os = "$($os.Caption) $($os.Version) build $($os.BuildNumber)"
    image = "$env:ImageOS $env:ImageVersion"
    disk = $disk
    webView2 = $(if ($webViewVersion) { $webViewVersion } else { 'not registered' })
    webView2RuntimeBytes = $(if ($webViewSize) { $webViewSize.bytes } else { $null })
    defender = $defender
    order = ($Order -join ' then ')
  }
  $State.environment | Format-List | Out-String -Width 300 | Write-Host
  if (@(Get-InstallEntries).Count) { throw "A ClipBoard Manager install already exists: $((Get-InstallEntries | ForEach-Object key) -join ', ')" }
  if (Test-Path $UserData) { throw "User data already exists at $UserData" }
  $State.baselineFolders = Get-TopFolders
  Set-DevToolsPolicy $false
  Add-Summary @("### App footprint (WIN8): $($Order -join ' then ') on one runner", '',
    "Runner: $($State.environment.cpu), $($State.environment.memory) RAM, $($State.environment.os), image $($State.environment.image), disk $($State.environment.disk); WebView2 $($State.environment.webView2); Defender $defender.", '')
}

function Invoke-Install($State) {
  $definition = $Apps[$App]
  $installers = @(Get-ChildItem -Path $definition.installerDir -Filter '*.exe' -File -ErrorAction SilentlyContinue)
  if ($installers.Count -ne 1) { throw "Expected one installer .exe in '$($definition.installerDir)', found $($installers.Count)" }
  $installer = $installers[0]
  if (@(Get-InstallEntries).Count) { throw "An install already exists: $((Get-InstallEntries | ForEach-Object displayName) -join ', ')" }
  if (Test-Path $UserData) { throw "User data already exists at $($UserData): the previous app was not cleaned up" }
  if ((Get-AppPipes).Count) { throw "An app pipe is listed before the install: $((Get-AppPipes) -join ', ')" }
  $timer = [System.Diagnostics.Stopwatch]::StartNew()
  $process = Start-Process -FilePath $installer.FullName -ArgumentList '/S' -PassThru
  $null = $process.Handle
  if (-not $process.WaitForExit(300000)) { Save-Screenshot "$App-install-timeout"; throw "$($installer.Name) did not finish in 300 s" }
  do {
    $entry = @(Get-InstallEntries | Where-Object { $_.leaf -eq $definition.uninstallerName })
    if ($entry.Count) { break }
    Start-Sleep -Milliseconds 500
  } while ($timer.Elapsed.TotalSeconds -lt 360)
  $seconds = [math]::Round($timer.Elapsed.TotalSeconds, 1)
  if ($entry.Count -ne 1) { throw "Expected one $App uninstall entry after the install, found $($entry.Count): $(Get-InstallEntries | ConvertTo-Json -Compress)" }
  if ($process.ExitCode -ne 0) { throw "$($installer.Name) /S exited with $($process.ExitCode)" }
  $exe = Join-Path $entry[0].dir $definition.exeName
  if (-not (Test-Path -LiteralPath $exe)) { throw "No $($definition.exeName) in $($entry[0].dir)" }
  # An app started by the installer would make the first start a second instance.
  Start-Sleep -Seconds 3
  $started = @(Get-Process -Name ([IO.Path]::GetFileNameWithoutExtension($definition.exeName)) -ErrorAction SilentlyContinue)
  foreach ($running in $started) { Stop-AppTree $running.Id }
  $size = Get-FolderSize $entry[0].dir
  $State.apps[$App] = [ordered]@{
    label = $definition.label; exeName = $definition.exeName; exe = $exe; installDir = $entry[0].dir; version = $entry[0].version
    productVersion = (Get-Item -LiteralPath $exe).VersionInfo.ProductVersion
    installer = @{ name = $installer.Name; bytes = $installer.Length; seconds = $seconds; startedApp = ($started.Count -gt 0) }
    installed = $size
  }
  Add-Summary @("- **$($definition.label)** ``$($installer.Name)`` ($($installer.Length) bytes): installed in $seconds s to ``$($entry[0].dir)``, $($size.files) files, $($size.bytes) bytes ($(Format-MiB $size.bytes)); version $($entry[0].version); app started by the installer: $($started.Count -gt 0).", '')
}

function Invoke-FirstStart($State) {
  $info = Get-AppInfo $State
  if (Test-Path (Join-Path $UserData 'profile\manifest.json')) { throw 'A profile exists: this would not be a first start' }
  $launch = Start-App $info 'first-start' -DevTools
  try {
    $report = Invoke-Driver 'setup' "$App-setup" @('--start-ms', "$($launch.startMs)")
    Assert-OwnsInstance $launch 'After the first run'
    Save-Screenshot "$App-first-start"
  } catch {
    # Before the kill: what the app shows when the first run fails.
    $failure = $_
    Save-Screenshot "$App-first-start-failed"
    try { Write-Host "Visible top-level windows of the app tree at the failure: $((@(Get-VisibleWindows @(Get-Tree $launch.pid | ForEach-Object { [int]$_.ProcessId })) -join '; '))" } catch { Write-Host "windows not listed: $($_.Exception.Message)" }
    throw $failure
  } finally {
    Stop-AppTree $launch.pid
    if ($App -eq 'tauri') { Set-DevToolsPolicy $false }
  }
  if (-not (Test-Path (Join-Path $UserData 'profile\manifest.json'))) { throw "No profile after the first run ($UserData\profile\manifest.json)" }
  $info.firstStart = @{ firstRunMs = [int64]$report.firstRunMsFromProcessStart; firstRunUrl = $report.firstRunUrl
    pipeMsFromProcessStart = [int64]$report.pipeAtMs - $launch.startMs; browser = $report.browser.Browser; userAgent = $report.browser.'User-Agent'; items = $report.items }
  Add-Summary @("- **$($info.label)** first start after the install: first-run page loaded $($info.firstStart.firstRunMs) ms after the process creation (DevTools open); first run completed through the API (plain profile, onboarding postponed). Runtime: $($report.browser.Browser), ``$($report.browser.'User-Agent')``.", '')
}

function Invoke-TimedStarts($State) {
  $info = Get-AppInfo $State
  $runs = [System.Collections.Generic.List[object]]::new()
  foreach ($kind in @('cold', 'warm')) {
    for ($index = 1; $index -le $RunsPerKind; $index++) {
      $runs.Add((Invoke-CountedStart $info "$kind-$index" $kind -Purge:($kind -eq 'cold')))
    }
  }
  $info.timed = @($runs)
  if (@($runs | Where-Object { $_.Contains('purge') -and $_.purge.standbyBeforeBytes }).Count -eq 0) { Fail "$($App): no cold run had a successful standby purge" }
}

function Invoke-Seed($State) {
  $info = Get-AppInfo $State
  $launch = Start-App $info 'seed' -DevTools
  try {
    $null = Wait-Ready $launch
    $report = Invoke-Driver 'seed' "$App-seed" @('--texts', "$HistoryTexts", '--images', "$HistoryImages")
    # Let the app finish what the import queued (thumbnails, persistence) before the kill.
    Start-Sleep -Seconds 15
    Assert-OwnsInstance $launch 'After the import'
  } finally {
    Stop-AppTree $launch.pid
    if ($App -eq 'tauri') { Set-DevToolsPolicy $false }
  }
  $info.seed = @{ document = $report.document; import = $report.import; importMs = $report.importMs; before = $report.before; after = $report.after }
  Add-Summary @("- **$($info.label)** history: $($report.document.texts) texts and $($report.document.images) PNG images ($(Format-MiB $report.document.pngBytes) of PNG, $($report.document.chars) characters of JSON) imported through ``importHistory`` in $($report.importMs) ms; listed after the import: $($report.after.total) items ($(($report.after.byType.GetEnumerator() | ForEach-Object { "$($_.Key) $($_.Value)" }) -join ', ')).", '')
}

function Invoke-HistoryIdle($State) {
  $info = Get-AppInfo $State
  if (-not $info.seed) { throw "$App has no seeded history" }
  $info.history = @(for ($index = 1; $index -le $HistoryRuns; $index++) { Invoke-CountedStart $info "history-$index" 'history' })
}

function Invoke-Tooltip($State) {
  $info = Get-AppInfo $State
  $launch = Start-App $info 'tooltip' -DevTools
  try {
    $null = Wait-Ready $launch
    Wait-Settled $launch
    $memory = Measure-Tree $launch.pid $App
    Show-Tree "$($info.label) tree with history and DevTools, $SettleSeconds s after ready" $memory
    $opens = Invoke-Driver 'tooltip' "$App-tooltip" @('--pid', "$($launch.pid)", '--opens', "$TooltipOpens", '--agent', $AgentScript)
    Assert-OwnsInstance $launch 'After the Tooltip opens'
    $afterOpens = Measure-Tree $launch.pid $App
    Show-Tree "$($info.label) tree after $TooltipOpens Tooltip opens" $afterOpens
    $tags = Invoke-Driver 'tag' "$App-tag" @('--pids', (@(@($memory.processes) + @($afterOpens.processes) | ForEach-Object { $_.pid } | Select-Object -Unique) -join ','))
  } finally {
    Stop-AppTree $launch.pid
    if ($App -eq 'tauri') { Set-DevToolsPolicy $false }
  }
  # Which page (window) each process renders, from the tagging.
  $pagesByPid = @{}
  foreach ($page in @($tags.pages)) {
    $label = (($page.url -split '/')[-1] -replace '\?[^#]*', '')
    if ($page.pid) { $pagesByPid[[int]$page.pid] = @($pagesByPid[[int]$page.pid]) + @($label) | Where-Object { $_ } }
  }
  foreach ($row in $memory.processes) { $row.pages = @($pagesByPid[[int]$row.pid]) }
  $untagged = @($tags.pages | Where-Object { -not $_.pid } | ForEach-Object { "$($_.url) (largest growth $(Format-MiB $_.deltaBytes) in pid $($_.candidatePid)$(if ($_.error) { ", $($_.error)" }))" })
  $info.tooltip = @{ opens = @($opens.opens); url = $opens.tooltipUrl; memory = $memory; afterOpens = $afterOpens; pages = @($tags.pages); untagged = $untagged }
  Open-Group "$($info.label): which process renders which page"
  Write-Table ($memory.processes | ForEach-Object { [pscustomobject]@{ pid = $_.pid; role = $_.role; pages = (@($_.pages) -join ', '); privateWS = (Format-MiB $_.privateWorkingSetBytes); workingSet = (Format-MiB $_.workingSetBytes); commit = (Format-MiB $_.commitBytes) } })
  Write-Host "Pages not matched to a tree process: $(if ($untagged.Count) { $untagged -join '; ' } else { 'none' })"
  Close-Group
  $times = @($opens.opens | ForEach-Object { $_.ms })
  Add-Summary @("- **$($info.label)** Tooltip (``$($opens.tooltipUrl)``), $TooltipOpens opens with Ctrl+Shift+V over Notepad: shown with rows after $($times -join ', ') ms; keyboard focus after $((@($opens.opens | ForEach-Object { if ($null -eq $_.focusedMs) { 'never' } else { $_.focusedMs } })) -join ', ') ms (poll period about $(Get-Median @($opens.opens | ForEach-Object { [double]$_.pollMs })) ms, key-press call $(Get-Median @($opens.opens | ForEach-Object { [double]$_.keysMs })) ms).", '')
}

function Invoke-Uninstall($State) {
  $info = Get-AppInfo $State
  $definition = $Apps[$App]
  foreach ($running in @(Get-Process -Name ([IO.Path]::GetFileNameWithoutExtension($definition.exeName)) -ErrorAction SilentlyContinue)) { Stop-AppTree $running.Id }
  $entry = @(Get-InstallEntries | Where-Object { $_.leaf -eq $definition.uninstallerName })
  if ($entry.Count -ne 1) { throw "Expected one $App uninstall entry, found $($entry.Count)" }
  $timer = [System.Diagnostics.Stopwatch]::StartNew()
  $process = Start-Process -FilePath $entry[0].uninstaller -ArgumentList '/S' -PassThru
  $null = $process.Handle
  if (-not $process.WaitForExit(180000)) { throw "$($entry[0].uninstaller) did not exit in 180 s" }
  # NSIS uninstallers re-run themselves from %TEMP% (Au_.exe / Un_A.exe in ~nsu*) and return at once.
  do {
    Start-Sleep -Milliseconds 500
    $pending = @(Get-CimInstance Win32_Process | Where-Object { $_.Name -match '^(Au_|Un_[A-Z]?|uninstall|Uninstall ClipBoard Manager)\.exe$' -or "$($_.ExecutablePath)" -like '*\~nsu*' })
  } while ($pending.Count -gt 0 -and $timer.Elapsed.TotalSeconds -lt 180)
  if ($pending.Count) { throw "Uninstaller still running after 180 s: $(($pending | ForEach-Object Name) -join ', ')" }
  # What the app leaves behind, deleted so that the next app starts on a clean machine: every
  # per-user folder named clip* created since the environment phase (profile and Chromium state,
  # WebView2 data, native-host manifests, updater cache, a leftover install folder), the Run value
  # and the browser-host keys. Other new folders are listed, not deleted.
  $baseline = $State.baselineFolders
  $removed = [System.Collections.Generic.List[string]]::new()
  $others = [System.Collections.Generic.List[string]]::new()
  $now = Get-TopFolders
  foreach ($pair in @(@{ root = $env:APPDATA; key = 'appData' }, @{ root = $env:LOCALAPPDATA; key = 'localAppData' }, @{ root = (Join-Path $env:LOCALAPPDATA 'Programs'); key = 'programs' })) {
    foreach ($name in @($now[$pair.key] | Where-Object { $_ -notin @($baseline[$pair.key]) })) {
      $path = Join-Path $pair.root $name
      $size = Get-FolderSize $path
      if ($name -notmatch 'clip') { $others.Add("$path ($($size.files) files, $(Format-MiB $size.bytes))"); continue }
      Remove-Item -LiteralPath $path -Recurse -Force
      $removed.Add("$path ($($size.files) files, $(Format-MiB $size.bytes))")
    }
  }
  Write-Host "Other per-user folders created since the environment phase (kept): $(if ($others.Count) { $others -join '; ' } else { 'none' })"
  $run = Get-Item -LiteralPath 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
  if ($null -ne $run.GetValue($ProductName)) { Remove-ItemProperty -LiteralPath $run.PSPath -Name $ProductName; $removed.Add("HKCU Run value '$ProductName'") }
  $approved = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run'
  if ((Test-Path $approved) -and $null -ne (Get-Item -LiteralPath $approved).GetValue($ProductName)) { Remove-ItemProperty -LiteralPath $approved -Name $ProductName; $removed.Add("HKCU StartupApproved\Run value '$ProductName'") }
  foreach ($key in $HostKeys) {
    if (Test-Path "HKCU:\$key") { Remove-Item -LiteralPath "HKCU:\$key" -Recurse -Force; $removed.Add("HKCU\$key") }
  }
  $left = @()
  if (@(Get-InstallEntries).Count) { $left += "uninstall entries: $((Get-InstallEntries | ForEach-Object displayName) -join ', ')" }
  if (Test-Path $UserData) { $left += $UserData }
  if ((Get-AppPipes).Count) { $left += "pipes: $((Get-AppPipes) -join ', ')" }
  $processes = @(Get-AllProcesses | Where-Object { $_.Name -in @($Apps.electron.exeName, $Apps.tauri.exeName, 'clipboard-manager-host.exe', 'clipboard-win-helper.exe') })
  if ($processes.Count) { $left += "processes: $(($processes | ForEach-Object { "$($_.Name)#$($_.ProcessId)" }) -join ', ')" }
  $info.uninstall = @{ exitCode = $process.ExitCode; seconds = [math]::Round($timer.Elapsed.TotalSeconds, 1); removed = @($removed); left = $left }
  Write-Host "Removed after the uninstall: $(if ($removed.Count) { $removed -join '; ' } else { 'nothing' })"
  if ($left.Count) { throw "Not clean after the $App uninstall: $($left -join '; ')" }
  Add-Summary @("- **$($info.label)** uninstalled (exit $($process.ExitCode)); left behind and deleted before the next app: $(if ($removed.Count) { $removed -join '; ' } else { 'nothing' }).", '')
}

# ---------------------------------------------------------------- summary

function Get-Spread($Values, [scriptblock]$Format) {
  $numbers = @($Values | Where-Object { $null -ne $_ } | ForEach-Object { [double]$_ })
  if ($numbers.Count -eq 0) { return @{ text = 'n/a'; median = $null; count = 0 } }
  $sorted = @($numbers | Sort-Object)
  $median = Get-Median $numbers
  return @{ text = "$(& $Format $sorted[0]) / **$(& $Format $median)** / $(& $Format $sorted[-1])"; median = $median; count = $numbers.Count }
}

function Invoke-Summary($State) {
  $ms = { param($v) '{0:N0} ms' -f $v }
  $mib = { param($v) '{0:N1} MiB' -f ($v / 1MB) }
  $count = { param($v) '{0:N0}' -f $v }
  # Keyboard focus that never came within 2 s is a measurement too: counted, never a gap.
  $focus = {
    param($Items)
    $values = @($Items | ForEach-Object { $_.focusedMs })
    $never = @($values | Where-Object { $null -eq $_ }).Count
    $spread = Get-Spread $values $ms
    if ($values.Count -and $never) {
      $spread.text = "$(if ($spread.count) { "$($spread.text); " })$never of $($values.Count) not focused within 2 s"
      if ($null -eq $spread.median) { $spread.median = [double]::NaN }
    }
    $spread
  }
  $missing = [System.Collections.Generic.List[string]]::new()
  $rows = [ordered]@{}
  foreach ($name in $Order) {
    $info = $State.apps[$name]
    if (-not $info) { $missing.Add("$($name): not installed"); continue }
    $timed = @($info.timed | Where-Object { $_ })
    $idle = @($timed | Where-Object { $_.Contains('memory') -and $_.memory })
    $history = @($info.history | Where-Object { $_ -and $_.Contains('memory') -and $_.memory })
    $opens = @(if ($info.tooltip) { $info.tooltip.opens } else { @() })
    $cells = [ordered]@{
      'Installer size' = @{ text = $(if ($info.installer) { Format-MiB $info.installer.bytes } else { 'n/a' }); median = $(if ($info.installer) { $info.installer.bytes }) }
      'Installed size (install folder)' = @{ text = $(if ($info.installed) { "$(Format-MiB $info.installed.bytes), $($info.installed.files) files" } else { 'n/a' }); median = $(if ($info.installed) { $info.installed.bytes }) }
      'First start after install → first-run page loaded' = @{ text = $(if ($info.firstStart) { & $ms $info.firstStart.firstRunMs } else { 'n/a' }); median = $(if ($info.firstStart) { $info.firstStart.firstRunMs }) }
      "Cold start → ready (n=$RunsPerKind)" = Get-Spread @($timed | Where-Object { $_.kind -eq 'cold' } | ForEach-Object { $_.readyMs }) $ms
      "Warm start → ready (n=$RunsPerKind)" = Get-Spread @($timed | Where-Object { $_.kind -eq 'warm' } | ForEach-Object { $_.readyMs }) $ms
      'Idle, empty profile: processes' = Get-Spread @($idle | ForEach-Object { $_.memory.processCount }) $count
      'Idle, empty profile: private working set' = Get-Spread @($idle | ForEach-Object { $_.memory.privateWorkingSetBytes }) $mib
      'Idle, empty profile: working set' = Get-Spread @($idle | ForEach-Object { $_.memory.workingSetBytes }) $mib
      'Idle, empty profile: commit' = Get-Spread @($idle | ForEach-Object { $_.memory.commitBytes }) $mib
      "History start → ready (n=$HistoryRuns)" = Get-Spread @($history | ForEach-Object { $_.readyMs }) $ms
      'Idle, history: processes' = Get-Spread @($history | ForEach-Object { $_.memory.processCount }) $count
      'Idle, history: private working set' = Get-Spread @($history | ForEach-Object { $_.memory.privateWorkingSetBytes }) $mib
      'Idle, history: working set' = Get-Spread @($history | ForEach-Object { $_.memory.workingSetBytes }) $mib
      'Idle, history: commit' = Get-Spread @($history | ForEach-Object { $_.memory.commitBytes }) $mib
      'Tooltip, first open → window shown with rows' = @{ text = $(if ($opens.Count) { & $ms $opens[0].ms } else { 'n/a' }); median = $(if ($opens.Count) { $opens[0].ms }) }
      'Tooltip, first open → keyboard focus' = & $focus @($opens | Select-Object -First 1)
      "Tooltip, later opens → window shown with rows (n=$($TooltipOpens - 1))" = Get-Spread @($opens | Select-Object -Skip 1 | ForEach-Object { $_.ms }) $ms
      "Tooltip, later opens → keyboard focus (n=$($TooltipOpens - 1))" = & $focus @($opens | Select-Object -Skip 1)
    }
    if ($info.Contains('retried') -and $info.retried) {
      $metric = @{ cold = "Cold start → ready (n=$RunsPerKind)"; warm = "Warm start → ready (n=$RunsPerKind)"; history = "History start → ready (n=$HistoryRuns)" }[$info.retried.kind]
      $cells[$metric].text += " ($($info.retried.name) retried: no ready signal within $ReadyTimeoutSeconds s)"
    }
    foreach ($metric in $cells.Keys) {
      if (-not $rows.Contains($metric)) { $rows[$metric] = [ordered]@{} }
      $rows[$metric][$name] = $cells[$metric]
      if ($null -eq $cells[$metric].median) { $missing.Add("$($name): $metric") }
    }
    if ($idle.Count -lt 2 * $RunsPerKind) { $missing.Add("$($name): idle samples $($idle.Count) of $(2 * $RunsPerKind)") }
    if ($history.Count -lt $HistoryRuns) { $missing.Add("$($name): history samples $($history.Count) of $HistoryRuns") }
    if ($opens.Count -lt $TooltipOpens) { $missing.Add("$($name): Tooltip opens $($opens.Count) of $TooltipOpens") }
  }
  $present = @($Order | Where-Object { $State.apps[$_] })
  $header = '| Measure (min / **median** / max) | ' + (($present | ForEach-Object { $State.apps[$_].label }) -join ' | ') + $(if ($present.Count -eq 2) { ' | Tauri ÷ Electron (medians) |' } else { ' |' })
  $lines = @("### App footprint (WIN8): $($Order -join ' then ') on this runner", '',
    "Runner: $($State.environment.cpu), $($State.environment.memory) RAM, $($State.environment.os), image $($State.environment.image), disk $($State.environment.disk); WebView2 $($State.environment.webView2); Defender $($State.environment.defender).", '',
    $header, (('| --- ' * ($present.Count + 1 + [int]($present.Count -eq 2))) + '|'))
  foreach ($metric in $rows.Keys) {
    $line = "| $metric | " + (($present | ForEach-Object { $rows[$metric][$_].text }) -join ' | ') + ' |'
    if ($present.Count -eq 2) {
      $electron = $rows[$metric]['electron'].median
      $tauri = $rows[$metric]['tauri'].median
      $ratio = if ($electron -gt 0 -and $tauri -gt 0) { '{0:N2}' -f ([double]$tauri / [double]$electron) } else { 'n/a' }
      $line += " $ratio |"
    }
    $lines += $line
  }
  $lines += @('',
    "Ready = first 20 ms poll of ``\\.\pipe\`` listing ``$PipePrefix*``, from the app process creation time; both apps create this sync pipe last, after the tray, the overlays and the global shortcuts. Cold = modified list flushed and standby list purged right before the start (not a reboot); warm = the next starts. Idle = the app tree $SettleSeconds s after ready, no window open, no DevTools; memory from the Process performance counters summed over the app process and all its descendants (WebView2 / Chromium children included): private working set = ``Working Set - Private``, working set = ``Working Set`` (shared pages counted once per process), commit = ``Private Bytes``. History = $HistoryTexts texts and $HistoryImages 1280×720 PNG images imported through the app's ``importHistory``. Tooltip = real Ctrl+Shift+V over Notepad (DevTools open, history loaded) to the first poll (a few ms apart) showing a newly visible app window whose page holds Tooltip rows, then to the first poll where that page has keyboard focus; both apps keep the Tooltip page rendered while hidden, so this is the show latency, not a list render. Installed size excludes the WebView2 runtime the Tauri app uses ($(if ($State.environment.webView2RuntimeBytes) { "$(Format-MiB $State.environment.webView2RuntimeBytes) on this runner, shipped with Windows" } else { 'size unknown' })).", '')
  foreach ($name in $present) {
    $info = $State.apps[$name]
    if (-not ($info.tooltip -and $info.tooltip.memory)) { continue }
    $lines += @("<details><summary>$($info.label): process tree with history, $SettleSeconds s after ready (DevTools open), with the page each renderer holds</summary>", '',
      '| pid | parent | process | role | pages (windows) | private WS | working set | commit |', '| --- | --- | --- | --- | --- | --- | --- | --- |')
    foreach ($row in $info.tooltip.memory.processes) {
      $lines += "| $($row.pid) | $($row.parent) | $($row.name) | $($row.role) | $((@($row.pages) | Where-Object { $_ }) -join ', ') | $(Format-MiB $row.privateWorkingSetBytes) | $(Format-MiB $row.workingSetBytes) | $(Format-MiB $row.commitBytes) |"
    }
    $lines += @('', "Total: $($info.tooltip.memory.processCount) processes, private WS $(Format-MiB $info.tooltip.memory.privateWorkingSetBytes), working set $(Format-MiB $info.tooltip.memory.workingSetBytes), commit $(Format-MiB $info.tooltip.memory.commitBytes). Pages not matched to a process: $(if (@($info.tooltip.untagged).Count) { $info.tooltip.untagged -join '; ' } else { 'none' }).", '', '</details>', '')
  }
  if ($missing.Count) { $lines += @('> [!CAUTION]', "> Measurements not taken: $($missing -join ' · ')", '') }
  Add-Summary $lines
  $State.summary = @{ rows = $rows; missing = @($missing) }
  foreach ($item in $missing) { Fail "Measurement not taken: $item" }
}

# ---------------------------------------------------------------- main

$state = Read-State
try {
  switch ($Phase) {
    'environment' { Invoke-Environment $state }
    'install' { Invoke-Install $state }
    'first-start' { Invoke-FirstStart $state }
    'timed-starts' { Invoke-TimedStarts $state }
    'seed' { Invoke-Seed $state }
    'history-idle' { Invoke-HistoryIdle $state }
    'tooltip' { Invoke-Tooltip $state }
    'uninstall' { Invoke-Uninstall $state }
    'summary' { Invoke-Summary $state }
  }
} catch {
  Fail "$Phase $App failed: $($_.Exception.Message)"
  Write-Host $_.ScriptStackTrace
  Save-Screenshot "$Phase-$App-error"
} finally {
  Write-State $state
}
if ($script:Failures.Count) { exit 1 }
exit 0
