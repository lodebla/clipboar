<#
.SYNOPSIS
  First start of the unsigned Windows installer on a disposable machine (CI runner).

.DESCRIPTION
  One CI step per phase, in this order:
    environment         OS, session, shell, WebView2 runtime.
    defender-installer  Defender status, exclusions removed, real-time protection requested,
                        definitions updated, EICAR positive control, installer scanned.
    audit-setup         Process-creation auditing (Security event 4688 with command line),
                        checked with a positive control; snapshot of the running processes.
    install             Silent install (/S), installed folder and size; the installer must
                        not start the app.
    first-start         First start on a clean profile: first run completed through the
                        WebView2 DevTools protocol, then the ready signal.
    timed-starts        5 cold and 5 warm starts: process start to ready, tree memory 30 s
                        after ready.
    defender-installed  Defender scan of the installed folder and detection history.
    uninstall           Silent uninstall while the app runs, 30 s after ready; no process
                        of any app launch may remain.
    defender-history    Defender detection history after the last launch and the uninstall.
    audit-check         Every process the app launches created, tracked as process instances;
                        fails on powershell/pwsh/cmd/wscript/cscript started by the app or by
                        anything outside the runner's own process tree, on a missing audit
                        canary, and on a launch observed less than 30 s after ready.
    summary             Criteria table; fails unless every criterion passed.
    diagnostics         Event logs, process list and app logs for the artifact.

  Ready signal: the app's sync named pipe \\.\pipe\clipboard-manager-<id>. DesktopRuntime
  starts the tray, shortcuts and overlays, then sync publishes the endpoint descriptor and
  creates this pipe; it is the last start-up step and what the native host connects to.

  Run only on a disposable machine: it changes Defender settings, enables auditing, sets a
  machine-wide WebView2 policy, purges the standby memory list, and installs/uninstalls the
  per-user app. Phases that change machine state refuse to run outside a GitHub-hosted runner.
#>
param(
  [Parameter(Mandatory)]
  [ValidateSet('environment', 'defender-installer', 'audit-setup', 'install', 'first-start',
    'timed-starts', 'defender-installed', 'uninstall', 'defender-history', 'audit-check', 'summary', 'diagnostics')]
  [string]$Phase
)

$MutatingPhases = @('defender-installer', 'audit-setup', 'install', 'first-start', 'timed-starts', 'defender-installed', 'uninstall')
if ($Phase -in $MutatingPhases -and ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted')) {
  Write-Host "::error::Refusing to run phase '$Phase' (GITHUB_ACTIONS='$env:GITHUB_ACTIONS', RUNNER_ENVIRONMENT='$env:RUNNER_ENVIRONMENT'): it changes machine-wide state (Defender exclusions and real-time protection, process-creation audit policy, a WebView2 policy for every user, the standby memory list, the per-user app install) and runs only on a disposable GitHub-hosted runner."
  exit 1
}
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 1

$Out = if ($env:FIRST_START_OUT) { $env:FIRST_START_OUT } else { Join-Path $env:RUNNER_TEMP 'first-start' }
$Logs = Join-Path $Out 'logs'
$Shots = Join-Path $Out 'screenshots'
New-Item -ItemType Directory -Force -Path $Out, $Logs, $Shots | Out-Null
$StateFile = Join-Path $Out 'state.json'
$InstallerDir = if ($env:FIRST_START_INSTALLER_DIR) { $env:FIRST_START_INSTALLER_DIR } else { 'installer' }
$ProductName = 'ClipBoard Manager'
$UserData = Join-Path $env:APPDATA $ProductName
$WebViewDataMarker = 'clipboard-manager'
$PipePrefix = 'clipboard-manager-'
$Banned = @('powershell.exe', 'pwsh.exe', 'cmd.exe', 'wscript.exe', 'cscript.exe')
$RunnerRoots = @('runner.listener.exe', 'runner.worker.exe')
$CanaryExe = "$env:SystemRoot\System32\whoami.exe"
$IdleSeconds = 30
$ReadyTimeoutSeconds = 90
$RunsPerKind = 5
$DevToolsPort = 9222
$EicarBase64 = 'WDVPIVAlQEFQWzRcUFpYNTQoUF4pN0NDKTd9JEVJQ0FSLVNUQU5EQVJELUFOVElWSVJVUy1URVNULUZJTEUhJEgrSCo='
$script:Failures = [System.Collections.Generic.List[string]]::new()

# ---------------------------------------------------------------- helpers

function Read-State {
  if (Test-Path $StateFile) { return Get-Content -Raw $StateFile | ConvertFrom-Json -AsHashtable }
  return @{ criteria = @{}; launches = @() }
}
function Write-State($State) { $State | ConvertTo-Json -Depth 12 | Set-Content -Path $StateFile -Encoding utf8 }
function Set-Criterion($State, [string]$Id, [string]$Verdict, [string]$Evidence) {
  $State.criteria[$Id] = @{ verdict = $Verdict; evidence = $Evidence }
}
function Add-Summary([string[]]$Lines) {
  if ($env:GITHUB_STEP_SUMMARY) { $Lines | Out-File -FilePath $env:GITHUB_STEP_SUMMARY -Append -Encoding utf8 }
  $Lines | ForEach-Object { Write-Host $_ }
}
function Fail([string]$Message) { $script:Failures.Add($Message); Write-Host "::error::$Message" }
function Open-Group([string]$Title) { Write-Host "::group::$Title" }
function Close-Group { Write-Host '::endgroup::' }
function Get-NowMs { [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() }
function ConvertTo-Ms([datetime]$Time) { [DateTimeOffset]::new($Time.ToUniversalTime()).ToUnixTimeMilliseconds() }
function ConvertFrom-Ms([int64]$Ms) { [DateTimeOffset]::FromUnixTimeMilliseconds($Ms).LocalDateTime }
function Format-MiB([double]$Bytes) { '{0:N1} MiB' -f ($Bytes / 1MB) }
function Get-Median([double[]]$Values) {
  $sorted = @($Values | Sort-Object)
  if ($sorted.Count -eq 0) { return $null }
  $middle = [math]::Floor($sorted.Count / 2)
  if ($sorted.Count % 2) { return $sorted[$middle] }
  return ($sorted[$middle - 1] + $sorted[$middle]) / 2
}
function Write-Table($Rows) { $Rows | Format-Table -AutoSize -Wrap | Out-String -Width 400 | Write-Host }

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
    Write-Host "screenshot: $path ($($bounds.Width)x$($bounds.Height))"
  } catch { Write-Host "screenshot $Name failed: $($_.Exception.Message)" }
}

function Get-Installer {
  $found = @(Get-ChildItem -Path $InstallerDir -Filter '*-setup.exe' -File -ErrorAction SilentlyContinue)
  if ($found.Count -ne 1) { throw "Expected one *-setup.exe in '$InstallerDir', found $($found.Count)" }
  return $found[0]
}

function Get-UninstallEntry {
  Get-ChildItem 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall' -ErrorAction SilentlyContinue |
    ForEach-Object { Get-ItemProperty $_.PSPath } |
    Where-Object { $_.PSObject.Properties['DisplayName'] -and $_.DisplayName -like "$ProductName*" }
}

function Get-AppExe($State) {
  if (-not $State.installDir) { throw 'The app is not installed (no install directory in state)' }
  return Join-Path $State.installDir "$ProductName.exe"
}

function Get-AppPipes {
  @([System.IO.Directory]::GetFiles('\\.\pipe\') |
    ForEach-Object { [System.IO.Path]::GetFileName($_) } |
    Where-Object { $_.StartsWith($PipePrefix) })
}

function Get-AllProcesses {
  @(Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, Name, ExecutablePath, CommandLine, CreationDate, SessionId)
}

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
      # A child created before its parent is a reused PID, not a descendant.
      if ($child.ParentProcessId -eq $node.ProcessId -and $child.ProcessId -ne $node.ProcessId -and
        $child.CreationDate -ge $node.CreationDate) { $queue.Enqueue($child) }
    }
  }
  return $result.ToArray()
}

function Measure-Tree([int]$RootId) {
  $rows = @(foreach ($node in Get-Tree $RootId) {
      $process = Get-Process -Id $node.ProcessId -ErrorAction SilentlyContinue
      if ($process) {
        [pscustomobject]@{ pid = $node.ProcessId; name = $node.Name; workingSetBytes = $process.WorkingSet64
          privateBytes = $process.PrivateMemorySize64; commandLine = "$($node.CommandLine)" }
      }
    })
  if (@($rows | Where-Object { $_.pid -eq $RootId }).Count -eq 0) { throw "No app process (pid $RootId) to measure: the app is not running at the idle sample" }
  $workingSet = [int64]0; $private = [int64]0
  foreach ($row in $rows) { $workingSet += $row.workingSetBytes; $private += $row.privateBytes }
  return @{ processCount = $rows.Count; workingSetBytes = $workingSet; privateBytes = $private
    processes = @($rows | ForEach-Object { @{ pid = $_.pid; name = $_.name; workingSetBytes = $_.workingSetBytes; privateBytes = $_.privateBytes } }) }
}

function Start-App($State, [string]$Name) {
  $exe = Get-AppExe $State
  $stale = @(Get-AppPipes)
  if ($stale.Count) { throw "An app pipe is already listed before starting $($Name): $($stale -join ', ')" }
  $stdout = Join-Path $Logs "$Name.stdout.txt"
  $stderr = Join-Path $Logs "$Name.stderr.txt"
  $process = Start-Process -FilePath $exe -WorkingDirectory $State.installDir -PassThru `
    -RedirectStandardOutput $stdout -RedirectStandardError $stderr
  $null = $process.Handle # keeps the exit code readable after exit
  return @{ name = $Name; process = $process; pid = $process.Id; startMs = (ConvertTo-Ms $process.StartTime); stderr = $stderr }
}

# The launched process must be alive, be the only app process, and the app pipe must be listed:
# a launch that handed off to another instance and exited, or a second instance, fails.
function Assert-OwnsInstance($Launch, [string]$When) {
  if ($Launch.process.HasExited) { throw "$($When): the launched app (pid $($Launch.pid)) has exited with code $($Launch.process.ExitCode)" }
  $others = @(Get-Process -Name $ProductName -ErrorAction SilentlyContinue | Where-Object { $_.Id -ne $Launch.pid })
  if ($others.Count) { throw "$($When): another app instance runs besides the launched pid $($Launch.pid): $(($others | ForEach-Object Id) -join ', ')" }
  if ((Get-AppPipes).Count -eq 0) { throw "$($When): the app pipe is not listed (launched pid $($Launch.pid) alive)" }
}

# Returns the milliseconds from process creation to the first poll that lists the app pipe,
# and sets $Launch.readyAtMs.
function Wait-Ready($Launch) {
  $timer = [System.Diagnostics.Stopwatch]::StartNew()
  while ($timer.Elapsed.TotalSeconds -lt $ReadyTimeoutSeconds) {
    if ($Launch.process.HasExited) { throw "The app exited with code $($Launch.process.ExitCode) before its ready signal" }
    if ((Get-AppPipes).Count -gt 0) {
      $now = Get-NowMs
      Assert-OwnsInstance $Launch 'At ready'
      $Launch.readyAtMs = $now
      return $now - $Launch.startMs
    }
    Start-Sleep -Milliseconds 20
  }
  throw "No ready signal (\\.\pipe\$PipePrefix*) within $ReadyTimeoutSeconds s"
}

function Wait-UntilIdle($Launch) {
  Start-Sleep -Milliseconds ([math]::Max(0, [int64]$Launch.readyAtMs + $IdleSeconds * 1000 - (Get-NowMs)))
  Assert-OwnsInstance $Launch "$IdleSeconds s after ready"
}

# End of a launch's observed life: its exit time if it has exited, else now (just before a kill).
function Get-LaunchEndMs($Launch) {
  if ($Launch.process.HasExited) { return ConvertTo-Ms $Launch.process.ExitTime }
  return Get-NowMs
}

function Stop-AppTree([int]$RootId) {
  $tree = @(Get-Tree $RootId)
  Stop-Process -Id $RootId -Force -ErrorAction SilentlyContinue
  $timer = [System.Diagnostics.Stopwatch]::StartNew()
  do {
    Start-Sleep -Milliseconds 250
    $alive = @($tree | Where-Object { Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue })
  } while ($alive.Count -gt 0 -and $timer.Elapsed.TotalSeconds -lt 10)
  $lingering = @($alive | ForEach-Object { "$($_.Name)#$($_.ProcessId)" })
  if ($lingering.Count -gt 0) {
    Write-Host "Still running 10 s after the app process was killed: $($lingering -join ', ')"
    $alive | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  }
  $timer.Restart()
  while ((Get-AppPipes).Count -gt 0 -and $timer.Elapsed.TotalSeconds -lt 10) { Start-Sleep -Milliseconds 100 }
  return @{ treeSize = $tree.Count; lingering = $lingering; pipeGone = ((Get-AppPipes).Count -eq 0) }
}

function Show-AppLog([string]$Path) {
  $text = if (Test-Path $Path) { (Get-Content -Raw $Path) } else { '' }
  if (-not $text) { $text = '' }
  Write-Host "app stderr ($Path): $(if ($text.Trim()) { $text.Trim() } else { '<empty>' })"
  return $text.Trim()
}

function Get-RelatedProcesses($State) {
  $dir = if ($State.installDir) { $State.installDir.TrimEnd('\') + '\' } else { $null }
  @(Get-AllProcesses | Where-Object {
      ($dir -and $_.ExecutablePath -and $_.ExecutablePath.StartsWith($dir, [StringComparison]::OrdinalIgnoreCase)) -or
      $_.Name -in @("$ProductName.exe", 'clipboard-manager-host.exe', 'clipboard-win-helper.exe') -or
      ($_.Name -eq 'msedgewebview2.exe' -and "$($_.CommandLine)" -match [regex]::Escape($WebViewDataMarker))
    })
}

function Add-Launch($State, $Launch, [int64]$EndMs, $Extra = @{}) {
  $record = @{ name = $Launch.name; pid = [int64]$Launch.pid; startMs = [int64]$Launch.startMs; endMs = $EndMs }
  if ($Launch.readyAtMs) { $record.readyAtMs = [int64]$Launch.readyAtMs }
  foreach ($key in $Extra.Keys) { $record[$key] = $Extra[$key] }
  $State.launches = @($State.launches) + @($record)
}

# Proves that auditing records at this point: a process started here must appear in 4688.
function Invoke-AuditCanary($State, [string]$Label) {
  $process = Start-Process -FilePath $CanaryExe -NoNewWindow -PassThru
  $process.WaitForExit()
  $canary = @{ label = $Label; pid = [int64]$process.Id; parentPid = [int64]$PID; timeMs = (ConvertTo-Ms $process.StartTime) }
  $State.canaries = @(if ($State.canaries) { $State.canaries }) + @($canary)
}

# Security event 4688 (process creation) in log order (EventRecordID).
function Get-ProcessCreations([int64]$SinceMs) {
  $events = @(Get-WinEvent -FilterHashtable @{ LogName = 'Security'; Id = 4688; StartTime = (ConvertFrom-Ms ($SinceMs - 2000)) } -ErrorAction SilentlyContinue)
  $rows = foreach ($event in $events) {
    $data = @{}
    foreach ($node in ([xml]$event.ToXml()).Event.EventData.Data) { $data[$node.Name] = $node.InnerText }
    [pscustomobject]@{
      recordId    = [int64]$event.RecordId
      timeMs      = ConvertTo-Ms $event.TimeCreated
      pid         = [Convert]::ToInt64($data['NewProcessId'], 16)
      parentPid   = [Convert]::ToInt64($data['ProcessId'], 16)
      image       = $data['NewProcessName']
      parentImage = $data['ParentProcessName']
      commandLine = $data['CommandLine']
      key         = $null
      parentKey   = $null
    }
  }
  return @($rows | Sort-Object recordId)
}

# Gives every creation a process-instance key (pid@record) and resolves its parent to an
# instance: the latest earlier creation of that PID in log order (a PID is not reused while
# its process lives), else the process snapshot taken when auditing started. Returns
# key -> instance (creations and snapshot entries).
function Resolve-ProcessInstances($Creations, $Snapshot, [int64]$AuditStartMs) {
  $instances = @{}
  $latest = @{}
  # Processes created after audit start have their own events; older ones exist only in the snapshot.
  $before = @($Snapshot | Where-Object { [int64]$_.creationMs -lt $AuditStartMs - 2000 })
  foreach ($process in $before) {
    $key = "snapshot:$($process.pid)"
    $instances[$key] = [pscustomobject]@{ key = $key; pid = [int64]$process.pid; parentPid = [int64]$process.parentPid; image = $process.image
      timeMs = [int64]$process.creationMs; parentKey = $null; commandLine = $process.commandLine }
    $latest[[int64]$process.pid] = $key
  }
  foreach ($instance in @($instances.Values)) {
    $parent = $latest[[int64]$instance.parentPid]
    if ($parent -and $parent -ne $instance.key -and $instances[$parent].timeMs -le $instance.timeMs) { $instance.parentKey = $parent }
  }
  foreach ($creation in $Creations) {
    $creation.key = "$($creation.pid)@$($creation.recordId)"
    $creation.parentKey = $latest[[int64]$creation.parentPid]
    $instances[$creation.key] = $creation
    $latest[[int64]$creation.pid] = $creation.key
  }
  return $instances
}

# Each launch's root instance and every instance it created, directly or not, in log order.
function Get-LaunchTrees($Creations, $Launches) {
  $roots = @{}
  $owner = @{}
  $descendants = [System.Collections.Generic.List[object]]::new()
  foreach ($launch in $Launches) {
    $root = @($Creations | Where-Object { $_.pid -eq $launch.pid -and $_.image -like "*\$ProductName.exe" -and
        [math]::Abs($_.timeMs - [int64]$launch.startMs) -le 2000 }) | Select-Object -First 1
    if ($root) { $roots[$launch.name] = $root.key; $owner[$root.key] = $launch.name }
  }
  foreach ($creation in $Creations) {
    if ($creation.parentKey -and $owner.ContainsKey($creation.parentKey) -and -not $owner.ContainsKey($creation.key)) {
      $owner[$creation.key] = $owner[$creation.parentKey]
      $descendants.Add([pscustomobject]@{ launch = $owner[$creation.key]; key = $creation.key; timeMs = $creation.timeMs; pid = $creation.pid
          parentPid = $creation.parentPid; image = $creation.image; parentImage = $creation.parentImage; commandLine = $creation.commandLine })
    }
  }
  return @{ roots = $roots; owner = $owner; descendants = $descendants.ToArray() }
}

function Get-Ancestry($Instances, [string]$Key) {
  $chain = [System.Collections.Generic.List[object]]::new()
  $seen = @{}
  while ($Key -and $Instances.ContainsKey($Key) -and -not $seen.ContainsKey($Key) -and $chain.Count -lt 64) {
    $seen[$Key] = $true
    $chain.Add($Instances[$Key])
    $Key = $Instances[$Key].parentKey
  }
  return $chain.ToArray()
}

function Get-ImageName([string]$Image) { if ($Image) { ($Image -split '[\\/]')[-1].ToLowerInvariant() } else { '' } }

# Live processes that are an app launch root or any of its descendants (same pid, same creation time).
function Get-SurvivingLaunchProcesses($State) {
  $creations = @(Get-ProcessCreations $State.auditStartMs)
  $null = Resolve-ProcessInstances $creations @($State.processSnapshot) ([int64]$State.auditStartMs)
  $trees = Get-LaunchTrees $creations @($State.launches)
  $keys = $trees.owner
  $live = @(Get-AllProcesses)
  @(foreach ($creation in $creations) {
      if (-not $keys.ContainsKey($creation.key)) { continue }
      foreach ($process in $live) {
        if ($process.ProcessId -eq $creation.pid -and $process.CreationDate -and [math]::Abs((ConvertTo-Ms $process.CreationDate) - $creation.timeMs) -le 2000) {
          [pscustomobject]@{ launch = $keys[$creation.key]; ProcessId = $process.ProcessId; Name = $process.Name; ExecutablePath = $process.ExecutablePath; CommandLine = $process.CommandLine }
        }
      }
    })
}

function Test-Banned([string]$Image) { [bool]$Image -and (($Image -split '[\\/]')[-1].ToLowerInvariant() -in $Banned) }

function Get-MpCmdRun {
  $platform = Get-ChildItem "$env:ProgramData\Microsoft\Windows Defender\Platform" -Directory -ErrorAction SilentlyContinue |
    Sort-Object { try { [version]($_.Name -replace '-.*$', '') } catch { [version]'0.0' } } -Descending | Select-Object -First 1
  $candidates = @()
  if ($platform) { $candidates += Join-Path $platform.FullName 'MpCmdRun.exe' }
  $candidates += Join-Path $env:ProgramFiles 'Windows Defender\MpCmdRun.exe'
  return $candidates | Where-Object { Test-Path $_ } | Select-Object -First 1
}

function Invoke-MpCmdRun([string[]]$Arguments, [string]$LogName) {
  $mp = Get-MpCmdRun
  if (-not $mp) { throw 'MpCmdRun.exe not found' }
  $ErrorActionPreference = 'Continue'
  $output = (& $mp @Arguments 2>&1 | Out-String)
  $code = $LASTEXITCODE
  Set-Content -Path (Join-Path $Logs "$LogName.txt") -Value $output
  Write-Host "> `"$mp`" $($Arguments -join ' ')  (exit $code)"
  Write-Host $output.Trim()
  return @{ code = $code; output = $output.Trim(); exe = $mp }
}

function Get-DefenderStatus {
  $status = Get-MpComputerStatus
  return [ordered]@{
    AMServiceEnabled = $status.AMServiceEnabled; AntivirusEnabled = $status.AntivirusEnabled
    AMRunningMode = "$($status.AMRunningMode)"; RealTimeProtectionEnabled = $status.RealTimeProtectionEnabled
    OnAccessProtectionEnabled = $status.OnAccessProtectionEnabled; BehaviorMonitorEnabled = $status.BehaviorMonitorEnabled
    IoavProtectionEnabled = $status.IoavProtectionEnabled; IsTamperProtected = $status.IsTamperProtected
    AMProductVersion = $status.AMProductVersion; AMEngineVersion = $status.AMEngineVersion
    AntivirusSignatureVersion = $status.AntivirusSignatureVersion
    AntivirusSignatureLastUpdated = "$($status.AntivirusSignatureLastUpdated)"
    AntivirusSignatureAge = $status.AntivirusSignatureAge
  }
}

function Get-RegistryValue([string]$Path, [string]$Name) {
  $item = Get-ItemProperty -Path $Path -ErrorAction SilentlyContinue
  if ($item -and $item.PSObject.Properties[$Name]) { return $item.$Name }
  return $null
}

function Get-OwnedRegistrations {
  $hosts = foreach ($browser in @('Google\Chrome', 'Microsoft\Edge', 'Mozilla')) {
    $key = "HKCU:\Software\$browser\NativeMessagingHosts\com.lorenzo.clipboard_manager"
    [ordered]@{ key = $key; value = (Get-RegistryValue $key '(default)') }
  }
  return [ordered]@{
    runValue = Get-RegistryValue 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' $ProductName
    nativeHosts = @($hosts)
  }
}

$MemoryPurgeSource = @'
using System;
using System.Runtime.InteropServices;
public static class FirstStartMemory {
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
  // SystemMemoryListInformation (80): 3 = flush modified list, 4 = purge standby list.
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
  if (-not ('FirstStartMemory' -as [type])) { Add-Type -TypeDefinition $MemoryPurgeSource }
  $before = Get-StandbyBytes
  [FirstStartMemory]::Purge()
  $after = Get-StandbyBytes
  return @{ standbyBeforeBytes = $before; standbyAfterBytes = $after }
}

# ---------------------------------------------------------------- phases

function Invoke-Environment($State) {
  $os = Get-CimInstance Win32_OperatingSystem
  $me = Get-Process -Id $PID
  $explorer = @(Get-Process explorer -ErrorAction SilentlyContinue)
  $webView = foreach ($path in @(
      'HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}',
      'HKLM:\SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}',
      'HKCU:\Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}')) {
    $version = Get-RegistryValue $path 'pv'
    if ($version) { "$version ($path)" }
  }
  Add-Type -AssemblyName System.Windows.Forms
  $screen = [System.Windows.Forms.SystemInformation]::VirtualScreen
  $State.environment = [ordered]@{
    os = "$($os.Caption) $($os.Version) build $($os.BuildNumber)"
    user = "$env:USERDOMAIN\$env:USERNAME"
    sessionId = $me.SessionId
    userInteractive = [Environment]::UserInteractive
    explorerSessions = @($explorer | ForEach-Object { $_.SessionId })
    screen = "$($screen.Width)x$($screen.Height)"
    webView2 = @($webView)
    localAppData = $env:LOCALAPPDATA; appData = $env:APPDATA
    logicalProcessors = [Environment]::ProcessorCount
    elevated = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    enableLUA = Get-RegistryValue 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System' 'EnableLUA'
    memoryGiB = [math]::Round($os.TotalVisibleMemorySize / 1MB, 1)
  }
  $State.environment | Format-List | Out-String -Width 300 | Write-Host
  try { quser 2>&1 | Out-String | Write-Host } catch { Write-Host "quser: $($_.Exception.Message)" }
  Save-Screenshot 'environment'
  if (@($webView).Count -eq 0) { Write-Host '::warning::No WebView2 runtime registered; the installer bootstrapper must download it' }
  Add-Summary @(
    '### Windows first start (WIN2)', '',
    '| Runner | Value |', '| --- | --- |',
    "| OS | $($State.environment.os) |",
    "| Session / explorer.exe sessions | $($me.SessionId) / $(@($explorer | ForEach-Object { $_.SessionId }) -join ', ') |",
    "| Screen | $($State.environment.screen) |",
    "| Harness and app elevated (UAC EnableLUA) | $($State.environment.elevated) ($($State.environment.enableLUA)) |",
    "| WebView2 runtime | $(if (@($webView).Count) { @($webView)[0] } else { 'not registered' }) |", '')
}

function Invoke-DefenderInstaller($State) {
  $installer = Get-Installer
  Open-Group 'Defender status and preferences as found'
  $initial = Get-DefenderStatus
  $initial | Format-Table -AutoSize | Out-String | Write-Host
  $preference = Get-MpPreference
  $exclusions = [ordered]@{
    paths = @($preference.ExclusionPath | Where-Object { $_ }); processes = @($preference.ExclusionProcess | Where-Object { $_ })
    extensions = @($preference.ExclusionExtension | Where-Object { $_ })
  }
  Write-Host "Initial preferences: DisableRealtimeMonitoring=$($preference.DisableRealtimeMonitoring) DisableBehaviorMonitoring=$($preference.DisableBehaviorMonitoring) DisableIOAVProtection=$($preference.DisableIOAVProtection) DisableScriptScanning=$($preference.DisableScriptScanning)"
  Write-Host "Initial exclusions: $($exclusions | ConvertTo-Json -Compress)"
  Close-Group

  Open-Group 'Remove exclusions, request real-time protection'
  # On-demand scans honour exclusions; an excluded drive would make a clean scan meaningless.
  foreach ($path in $exclusions.paths) { Remove-MpPreference -ExclusionPath $path }
  foreach ($process in $exclusions.processes) { Remove-MpPreference -ExclusionProcess $process }
  foreach ($extension in $exclusions.extensions) { Remove-MpPreference -ExclusionExtension $extension }
  $requested = @{}
  foreach ($setting in @('DisableRealtimeMonitoring', 'DisableBehaviorMonitoring', 'DisableIOAVProtection', 'DisableScriptScanning')) {
    try {
      $arguments = @{ $setting = $false }
      Set-MpPreference @arguments
      $requested[$setting] = 'set to false'
    } catch { $requested[$setting] = "failed: $($_.Exception.Message)" }
  }
  $requested | Format-Table -AutoSize | Out-String | Write-Host
  Start-Sleep -Seconds 5
  $after = Get-MpPreference
  $remaining = @($after.ExclusionPath | Where-Object { $_ }) + @($after.ExclusionProcess | Where-Object { $_ }) + @($after.ExclusionExtension | Where-Object { $_ })
  Write-Host "Exclusions after removal: $(if ($remaining.Count) { $remaining -join '; ' } else { 'none' })"
  if ($remaining.Count) { Fail "Defender exclusions could not be removed: $($remaining -join '; ')" }
  Close-Group

  Open-Group 'Signature update'
  $update = Invoke-MpCmdRun @('-SignatureUpdate') 'defender-signature-update'
  $status = Get-DefenderStatus
  $status | Format-Table -AutoSize | Out-String | Write-Host
  if ($update.code -ne 0) { Fail "MpCmdRun -SignatureUpdate exited with $($update.code)" }
  Close-Group

  Open-Group 'Positive control: EICAR test file'
  $controlDir = Join-Path $env:RUNNER_TEMP 'defender-control'
  New-Item -ItemType Directory -Force -Path $controlDir | Out-Null
  $eicar = Join-Path $controlDir 'eicar-control.com'
  # Passes only on evidence that Defender identified the EICAR file: the detection history
  # names it, or the on-demand scan output names the EICAR threat. A failed write or exit 2
  # alone is not evidence (exit 2 can also mean a scan error).
  $write = 'written'
  try {
    [System.IO.File]::WriteAllBytes($eicar, [Convert]::FromBase64String($EicarBase64))
    Start-Sleep -Seconds 3
  } catch { $write = "write failed: $($_.Exception.Message)" }
  $scanOutput = ''
  if (Test-Path $eicar) {
    $controlScan = Invoke-MpCmdRun @('-Scan', '-ScanType', '3', '-File', $eicar, '-DisableRemediation') 'defender-eicar-control'
    $scanOutput = $controlScan.output
    $write += "; on-demand scan exit $($controlScan.code)"
    Remove-Item -Force $eicar -ErrorAction SilentlyContinue
  } else { $write += '; file gone before the on-demand scan' }
  $evidence = $null
  $timer = [System.Diagnostics.Stopwatch]::StartNew()
  do {
    $threatNames = @{}
    foreach ($threat in @(Get-MpThreat -ErrorAction SilentlyContinue)) { $threatNames["$($threat.ThreatID)"] = $threat.ThreatName }
    $hit = @(Get-MpThreatDetection -ErrorAction SilentlyContinue | Where-Object {
        (@($_.Resources) -join ';') -like '*eicar-control.com*' -and "$($threatNames["$($_.ThreatID)"])" -like '*EICAR*' }) | Select-Object -First 1
    if ($hit) { $evidence = "detection history: $($threatNames["$($hit.ThreatID)"]) on $(@($hit.Resources) -join '; ')"; break }
    $named = @($scanOutput -split "`n" | Where-Object { $_ -cmatch 'EICAR_Test_File' }) | Select-Object -First 1
    if ($named) { $evidence = "MpCmdRun output: $($named.Trim())"; break }
    Start-Sleep -Seconds 2
  } while ($timer.Elapsed.TotalSeconds -lt 30)
  $control = if ($evidence) { "detected ($evidence; $write)" } else { "NOT detected: no EICAR detection in Defender's history or scan output ($write)" }
  Write-Host "EICAR control: $control"
  if (-not $evidence) { Fail "Defender did not detect the EICAR control file: $control" }
  Close-Group

  Open-Group 'Installer scan'
  $sha256 = (Get-FileHash -LiteralPath $installer.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
  $scan = Invoke-MpCmdRun @('-Scan', '-ScanType', '3', '-File', $installer.FullName, '-DisableRemediation') 'defender-installer-scan'
  Close-Group
  $scanVerdict = switch ($scan.code) { 0 { 'no threat' } 2 { 'THREAT DETECTED' } default { "scan error (exit $($scan.code))" } }
  if ($scan.code -ne 0) { Fail "Defender scan of the installer: $scanVerdict" }

  $State.installer = @{ path = $installer.FullName; name = $installer.Name; sizeBytes = $installer.Length; sha256 = $sha256 }
  $State.defender = [ordered]@{
    initial = $initial; initialExclusions = $exclusions; requested = $requested; status = $status
    realTimeProtection = [bool]$status.RealTimeProtectionEnabled; eicarControl = $control; controlDir = $controlDir
    mpCmdRun = $scan.exe; installerScan = @{ exitCode = $scan.code; verdict = $scanVerdict; output = $scan.output }
  }
  $rtp = if ($status.RealTimeProtectionEnabled) { 'on' } else { 'OFF' }
  Add-Summary @(
    '#### Microsoft Defender', '',
    '| Item | Value |', '| --- | --- |',
    "| Real-time protection as found / after request | $($initial.RealTimeProtectionEnabled) / $($status.RealTimeProtectionEnabled) (**$rtp**) |",
    "| Exclusions as found (removed) | $(if (@($exclusions.paths + $exclusions.processes + $exclusions.extensions).Count) { (@($exclusions.paths + $exclusions.processes + $exclusions.extensions) -join '; ') } else { 'none' }) |",
    "| Engine / platform | $($status.AMEngineVersion) / $($status.AMProductVersion) |",
    "| Definitions | $($status.AntivirusSignatureVersion), updated $($status.AntivirusSignatureLastUpdated) (MpCmdRun -SignatureUpdate exit $($update.code)) |",
    "| EICAR positive control | $control |",
    "| Installer ``$($installer.Name)`` ($($installer.Length) bytes, SHA-256 ``$sha256``) | $scanVerdict |", '')
}

function Invoke-AuditSetup($State) {
  $processCreation = '{0CCE922B-69AE-11D9-BED3-505054503030}'
  auditpol /set /subcategory:$processCreation /success:enable | Out-Host
  if ($LASTEXITCODE -ne 0) { throw "auditpol /set failed ($LASTEXITCODE)" }
  $policy = auditpol /get /subcategory:$processCreation | Out-String
  Write-Host $policy
  $key = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System\Audit'
  New-Item -Path $key -Force | Out-Null
  Set-ItemProperty -Path $key -Name ProcessCreationIncludeCmdLine_Enabled -Value 1 -Type DWord
  wevtutil sl Security /ms:268435456 | Out-Host
  $State.auditStartMs = Get-NowMs
  # Processes created before auditing have no 4688 event: their parent links come from this snapshot.
  $State.processSnapshot = @(Get-AllProcesses | ForEach-Object {
      @{ pid = [int64]$_.ProcessId; parentPid = [int64]$_.ParentProcessId; image = $(if ($_.ExecutablePath) { $_.ExecutablePath } else { $_.Name })
        creationMs = $(if ($_.CreationDate) { ConvertTo-Ms $_.CreationDate } else { 0 }) }
    })
  $runnerRoots = @($State.processSnapshot | Where-Object { (Get-ImageName $_.image) -in $RunnerRoots })
  Write-Host "Process snapshot: $($State.processSnapshot.Count) processes; runner roots: $(($runnerRoots | ForEach-Object { "$($_.image)#$($_.pid)" }) -join ', ')"
  if ($runnerRoots.Count -eq 0) { Fail 'No Runner.Listener/Runner.Worker process found: shells cannot be attributed to the runner' }

  # Positive control: a cmd.exe started by this shell must appear with its parent and command line.
  Start-Sleep -Seconds 1
  $control = Start-Process -FilePath "$env:SystemRoot\System32\cmd.exe" -ArgumentList '/d', '/c', 'exit 0' -WindowStyle Hidden -PassThru
  $control.WaitForExit()
  Start-Sleep -Seconds 2
  $seen = @(Get-ProcessCreations $State.auditStartMs | Where-Object { $_.pid -eq $control.Id -and (Test-Banned $_.image) })
  if ($seen.Count -eq 0) { Fail 'Audit positive control: the cmd.exe started by the harness is not in Security event 4688' }
  else { Write-Host "Audit positive control seen: $($seen[0] | ConvertTo-Json -Compress)" }
  $State.audit = @{ method = 'Security event 4688 (auditpol Process Creation success, command line included)'
    controlSeen = ($seen.Count -gt 0); parentRecorded = ($seen.Count -gt 0 -and $seen[0].parentPid -eq $PID) }
  Invoke-AuditCanary $State 'audit-setup'
  Add-Summary @("Process-creation audit: Security event 4688 enabled; positive control (harness cmd.exe, pid $($control.Id)) $(if ($seen.Count) { 'seen with parent pid ' + $seen[0].parentPid + ' and command line ``' + $seen[0].commandLine + '``' } else { '**NOT seen**' }).", '')
}

function Invoke-Install($State) {
  $installer = Get-Installer
  if (@(Get-UninstallEntry).Count -gt 0) { throw 'An install of the app already exists on this machine' }
  if (Test-Path (Join-Path $UserData 'profile\manifest.json')) { throw "A profile already exists at $UserData" }
  Invoke-AuditCanary $State 'install: start'
  $State.installStartMs = Get-NowMs
  $timer = [System.Diagnostics.Stopwatch]::StartNew()
  $process = Start-Process -FilePath $installer.FullName -ArgumentList '/S' -PassThru
  $null = $process.Handle
  if (-not $process.WaitForExit(300000)) { Save-Screenshot 'install-timeout'; throw 'Silent install did not finish in 300 s' }
  $seconds = [math]::Round($timer.Elapsed.TotalSeconds, 1)
  Write-Host "Installer exit code $($process.ExitCode) after $seconds s"
  Save-Screenshot 'after-install'
  $entry = @(Get-UninstallEntry)
  if ($entry.Count -ne 1) { throw "Expected one uninstall entry for '$ProductName', found $($entry.Count)" }
  $entry[0] | Format-List | Out-String -Width 300 | Write-Host
  $uninstaller = ($entry[0].UninstallString -replace '^"([^"]+)".*$', '$1')
  $installDir = Split-Path -Parent $uninstaller
  $files = @(Get-ChildItem -LiteralPath $installDir -Recurse -File -Force)
  $size = [int64]0; foreach ($file in $files) { $size += $file.Length }
  Write-Table ($files | Select-Object @{ n = 'File'; e = { $_.FullName.Substring($installDir.Length + 1) } }, Length)
  $exe = Join-Path $installDir "$ProductName.exe"
  if (-not (Test-Path $exe)) { Fail "App executable not found at $exe" }
  # An app started by the installer may appear a moment after the installer exits.
  $watch = [System.Diagnostics.Stopwatch]::StartNew()
  do {
    $running = @(Get-RelatedProcesses @{ installDir = $installDir })
    if ($running.Count) { break }
    Start-Sleep -Milliseconds 500
  } while ($watch.Elapsed.TotalSeconds -lt 5)
  if ($running.Count) {
    Write-Host "Started by the installer: $(($running | ForEach-Object { "$($_.Name)#$($_.ProcessId)" }) -join ', ')"
    $running | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    Fail "The installer started the app ($(($running | ForEach-Object { "$($_.Name)#$($_.ProcessId)" }) -join ', ')). That launch is not one of the audited launches (no ready signal, no 30 s window); the audit expects the installer not to start the app."
  }
  Invoke-AuditCanary $State 'install: end'
  if ($process.ExitCode -ne 0) { Fail "Silent install exited with $($process.ExitCode)" }
  $State.installDir = $installDir
  $State.install = @{ exitCode = $process.ExitCode; seconds = $seconds; installedBytes = $size; fileCount = $files.Count
    uninstallString = $entry[0].UninstallString; displayVersion = $entry[0].DisplayVersion; autoStarted = ($running.Count -gt 0) }
  $State.installEndMs = Get-NowMs
  Add-Summary @("Silent install (``/S``): exit $($process.ExitCode) in $seconds s to ``$installDir``, $($files.Count) files, $size bytes ($(Format-MiB $size)); app started by the installer: $($running.Count -gt 0).", '')
}

function Invoke-FirstStart($State) {
  if (Test-Path (Join-Path $UserData 'profile\manifest.json')) { throw 'A profile exists: this would not be a first start' }
  if ((Get-AppPipes).Count) { throw "An app pipe already exists: $((Get-AppPipes) -join ', ')" }
  Invoke-AuditCanary $State 'first-start: start'
  # The runner's processes are elevated: WebView2 then ignores WEBVIEW2_* variables and HKCU
  # overrides, but honours the HKLM AdditionalBrowserArguments policy for this exe name.
  # It is read when the WebView2 environment is created, so it is removed once the driver ends.
  $policyKey = 'HKLM:\SOFTWARE\Policies\Microsoft\Edge\WebView2\AdditionalBrowserArguments'
  New-Item -Path $policyKey -Force | Out-Null
  Set-ItemProperty -Path $policyKey -Name "$ProductName.exe" -Value "--remote-debugging-port=$DevToolsPort"
  try {
    $launch = Start-App $State 'first-start'
    Write-Host "Started pid $($launch.pid) with the WebView2 DevTools policy (port $DevToolsPort)"
    $ErrorActionPreference = 'Continue'
    node (Join-Path $PSScriptRoot 'first-run-cdp.mjs') --port $DevToolsPort --out $Shots 2>&1 | Out-Host
    $driverExit = $LASTEXITCODE
    $ErrorActionPreference = 'Stop'
  } finally {
    Remove-ItemProperty -Path $policyKey -Name "$ProductName.exe" -ErrorAction SilentlyContinue
  }
  $report = Get-Content -Raw (Join-Path $Shots 'first-run-cdp.json') -ErrorAction SilentlyContinue | ConvertFrom-Json -AsHashtable
  $ready = ($driverExit -eq 0) -and $report -and $report.pipe -and $report.pipe.atEpochMs
  $memory = $null
  if ($ready) {
    try {
      Assert-OwnsInstance $launch 'After the first run'
      $launch.readyAtMs = [int64]$report.pipe.atEpochMs
      Write-Host "Ready: pipe $((Get-AppPipes) -join ', ') listed $($report.pipe.msAfterCreate) ms after the profile was created"
      Wait-UntilIdle $launch
      $memory = Measure-Tree $launch.pid
      Save-Screenshot 'first-start-idle'
    } catch {
      $ready = $false
      Save-Screenshot 'first-start-failed'
      Fail "First start: $($_.Exception.Message)"
    }
  } else {
    Save-Screenshot 'first-start-failed'
    Fail "First start did not reach ready (driver exit $driverExit, app exited: $($launch.process.HasExited))"
  }
  $endMs = Get-LaunchEndMs $launch
  $stop = Stop-AppTree $launch.pid
  $log = Show-AppLog $launch.stderr
  $onboarding = Get-Content -Raw (Join-Path $UserData 'onboarding.json') -ErrorAction SilentlyContinue
  Write-Host "onboarding.json: $onboarding"
  Add-Launch $State $launch $endMs @{ kind = 'first-start'; ready = $ready; stderr = $log }
  Invoke-AuditCanary $State 'first-start: end'
  $endpoint = Get-Content -Raw (Join-Path $env:LOCALAPPDATA 'ClipBoardManager\native-host\desktop-endpoint.json') -ErrorAction SilentlyContinue
  Write-Host "desktop-endpoint.json: $endpoint"
  $State.firstStart = @{ ready = $ready; driverExit = $driverExit; pipeMsAfterCreate = $report.pipe.msAfterCreate
    shortcuts = $report.shortcuts; paste = $report.paste; launchAtLoginDefault = $report.launchAtLoginDefault
    memory = $memory; stop = $stop; stderr = $log; onboarding = $onboarding; endpoint = $endpoint; error = $report.error }
  Add-Summary @(
    '#### First start (clean profile)', '',
    "- First run driven through WebView2 DevTools: plain profile, onboarding with pairing postponed. Driver exit $driverExit$(if ($report.error) { ": $($report.error)" })",
    "- Ready signal (pipe ``$((@($report.pipe.pipe) -join ''))``): $(if ($ready) { "listed $($report.pipe.msAfterCreate) ms after **Continua** (plain profile creation)" } else { '**not reached**' })",
    "- Onboarding shortcuts step: $("$($report.shortcuts)" -replace '\s+', ' ')",
    "- Onboarding paste step: $("$($report.paste)" -replace '\s+', ' ')",
    "- App stderr: ``$(if ($log) { $log -replace '\s+', ' ' } else { 'empty' })``", '')
  $State.profileReady = Test-Path (Join-Path $UserData 'profile\manifest.json')
}

function Invoke-TimedStarts($State) {
  $runs = [System.Collections.Generic.List[object]]::new()
  if (-not $State.profileReady) { throw 'No profile was created by the first start: every launch would stop in the first-run window' }
  Invoke-AuditCanary $State 'timed-starts: start'
  foreach ($kind in @('cold', 'warm')) {
    for ($index = 1; $index -le $RunsPerKind; $index++) {
      $name = "$kind-$index"
      $purge = $null
      if ($kind -eq 'cold') {
        try { $purge = Clear-StandbyList } catch { Fail "Standby list purge failed before $($name): $($_.Exception.Message)"; $purge = @{ error = $_.Exception.Message } }
      }
      $launch = Start-App $State $name
      $run = [ordered]@{ name = $name; kind = $kind; pid = $launch.pid; purge = $purge }
      try {
        $run.readyMs = [int64](Wait-Ready $launch)
        Wait-UntilIdle $launch
        $launch.process.Refresh()
        $run.mainWindowTitle = $launch.process.MainWindowTitle
        $run.memory = Measure-Tree $launch.pid
        if ($index -eq 1) { Save-Screenshot "$name-idle" }
      } catch {
        $run.error = $_.Exception.Message
        Fail "$($name): $($_.Exception.Message)"
        Save-Screenshot "$name-failed"
      }
      $endMs = Get-LaunchEndMs $launch
      $run.stop = Stop-AppTree $launch.pid
      $run.stderr = Show-AppLog $launch.stderr
      Add-Launch $State $launch $endMs @{ kind = $kind }
      Invoke-AuditCanary $State "$($name): end"
      Write-Host "$name ready=$($run.readyMs) ms workingSet=$(if ($run.memory) { Format-MiB $run.memory.workingSetBytes }) private=$(if ($run.memory) { Format-MiB $run.memory.privateBytes }) processes=$(if ($run.memory) { $run.memory.processCount }) standby=$(if ($purge -and $purge.standbyBeforeBytes) { "$(Format-MiB $purge.standbyBeforeBytes) -> $(Format-MiB $purge.standbyAfterBytes)" })"
      $runs.Add($run)
      Start-Sleep -Seconds 2
    }
  }
  $State.timed = @($runs)
  $cold = @($runs | Where-Object { $_.kind -eq 'cold' -and $_.Contains('readyMs') -and -not $_.Contains('error') } | ForEach-Object { [double]$_.readyMs })
  $warm = @($runs | Where-Object { $_.kind -eq 'warm' -and $_.Contains('readyMs') -and -not $_.Contains('error') } | ForEach-Object { [double]$_.readyMs })
  $measured = @($runs | Where-Object { $_.Contains('memory') -and $_.memory })
  $workingSet = Get-Median @($measured | ForEach-Object { [double]$_.memory.workingSetBytes })
  $private = Get-Median @($measured | ForEach-Object { [double]$_.memory.privateBytes })
  $processes = Get-Median @($measured | ForEach-Object { [double]$_.memory.processCount })
  $State.metrics = [ordered]@{
    installerBytes = $State.installer.sizeBytes; installedBytes = $State.install.installedBytes
    coldReadyMedianMs = (Get-Median $cold); warmReadyMedianMs = (Get-Median $warm); coldReadyMs = $cold; warmReadyMs = $warm
    idleWorkingSetMedianBytes = $workingSet; idlePrivateMedianBytes = $private; idleProcessCountMedian = $processes
    runsWithMemory = $measured.Count
  }
  $metrics = $State.metrics
  $standby = @($runs | Where-Object { $_.purge -and $_.purge.standbyBeforeBytes } | ForEach-Object { "$(Format-MiB $_.purge.standbyBeforeBytes) → $(Format-MiB $_.purge.standbyAfterBytes)" })
  $lines = @(
    '#### Criterion 4: size, start-up time, idle memory', '',
    '| Measure | Value |', '| --- | --- |',
    "| Installer size | $($metrics.installerBytes) bytes ($(Format-MiB $metrics.installerBytes)) |",
    "| Installed size | $($metrics.installedBytes) bytes ($(Format-MiB $metrics.installedBytes)), $($State.install.fileCount) files |",
    "| Process start → ready, cold, median of $($cold.Count) | $(if ($cold.Count) { "$($metrics.coldReadyMedianMs) ms" } else { 'n/a' }) (runs: $($cold -join ', ') ms) |",
    "| Process start → ready, warm, median of $($warm.Count) | $(if ($warm.Count) { "$($metrics.warmReadyMedianMs) ms" } else { 'n/a' }) (runs: $($warm -join ', ') ms) |",
    "| Memory 30 s after ready, whole process tree, median of $($measured.Count) runs | working set $(if ($workingSet) { Format-MiB $workingSet } else { 'n/a' }), private bytes $(if ($private) { Format-MiB $private } else { 'n/a' }), $processes processes |", '',
    '| Run | Ready (ms) | Working set | Private | Processes | .NET MainWindowTitle | Standby list purge |', '| --- | --- | --- | --- | --- | --- | --- |')
  foreach ($run in $runs) {
    $memory = $run.memory
    $lines += "| $($run.name) | $(if ($run.Contains('readyMs')) { $run.readyMs } else { "error: $($run.error)" }) | $(if ($memory) { Format-MiB $memory.workingSetBytes }) | $(if ($memory) { Format-MiB $memory.privateBytes }) | $(if ($memory) { $memory.processCount }) | $(if ($run.mainWindowTitle) { $run.mainWindowTitle } else { 'none' }) | $(if ($run.purge -and $run.purge.standbyBeforeBytes) { "$(Format-MiB $run.purge.standbyBeforeBytes) → $(Format-MiB $run.purge.standbyAfterBytes)" } elseif ($run.purge) { $run.purge.error } else { '-' }) |"
  }
  $lines += @('',
    "Ready = first 20 ms poll of ``\\.\pipe\`` that lists ``$PipePrefix*``, measured from the app process creation time. Cold = modified page list flushed and standby list purged (``NtSetSystemInformation``) right before the launch, so the app, WebView2 runtime and system DLL pages are re-read from disk; not a reboot. Warm = consecutive launch with the file cache populated. Defender real-time protection: $(if ($State.defender -and $State.defender.realTimeProtection) { 'on' } else { 'off' }). Every run starts on the profile created by the first start; the app is killed after the sample. Memory = sum over the app and all its descendants (WebView2) of WorkingSet64 (counts pages shared between processes once per process) and PrivateMemorySize64 (commit charge, not shared). The .NET MainWindowTitle column names the first visible unowned top-level window .NET finds; the idle screenshot is the evidence of what is on screen.", '')
  Add-Summary $lines
  if ($standby.Count -eq 0) { Fail 'No cold run had a successful standby purge' }
}

function Invoke-AuditCheck($State) {
  if (-not $State.auditStartMs) { throw 'Process auditing was not set up' }
  $launches = @($State.launches)
  if ($launches.Count -eq 0) { throw 'No app launch was recorded' }
  $creations = @(Get-ProcessCreations $State.auditStartMs)
  $instances = Resolve-ProcessInstances $creations @($State.processSnapshot) ([int64]$State.auditStartMs)
  $creations | Export-Csv -NoTypeInformation -Path (Join-Path $Logs 'process-creations-4688.csv')
  $trees = Get-LaunchTrees $creations $launches
  $descendants = @($trees.descendants)
  $rootsSeen = @($launches | Where-Object { $trees.roots.ContainsKey($_.name) })
  $fmt = { param($ms) (ConvertFrom-Ms ([int64]$ms)).ToString('HH:mm:ss.fff') }

  # Observed window of every launch, from timestamps: ready -> end (app killed or exited).
  $windows = @($launches | ForEach-Object {
      $afterReady = if ($_.readyAtMs) { [math]::Round(([int64]$_.endMs - [int64]$_.readyAtMs) / 1000, 1) } else { $null }
      [pscustomobject]@{ launch = $_.name; pid = $_.pid; start = (& $fmt $_.startMs); ready = $(if ($_.readyAtMs) { & $fmt $_.readyAtMs } else { 'never' })
        end = (& $fmt $_.endMs); secondsAfterReady = $afterReady; startMs = [int64]$_.startMs; endMs = [int64]$_.endMs }
    })
  $shortWindows = @($windows | Where-Object { $null -eq $_.secondsAfterReady -or $_.secondsAfterReady -lt $IdleSeconds })
  Open-Group "Observed window of each launch ($($windows.Count))"
  Write-Table ($windows | Select-Object launch, pid, start, ready, end, secondsAfterReady)
  Close-Group

  # Every banned image created in a launch window, attributed through its instance ancestry.
  $installPrefix = if ($State.installDir) { $State.installDir.TrimEnd('\') + '\' } else { '::none::' }
  $inWindow = { param($c) foreach ($window in $windows) { if ($c.timeMs -ge $window.startMs - 1000 -and $c.timeMs -le $window.endMs + 1000) { return $true } }; return $false }
  $banned = @($creations | Where-Object { (Test-Banned $_.image) -and ((& $inWindow $_) -or $trees.owner.ContainsKey($_.key)) })
  $attributed = @(foreach ($creation in $banned) {
      $chain = @(Get-Ancestry $instances $creation.key)
      $appLaunch = @($chain | Where-Object { $trees.owner.ContainsKey($_.key) } | Select-Object -First 1)
      $verdict = if ($appLaunch.Count) { "APP ($($trees.owner[$appLaunch[0].key]))" }
      elseif ($creation.parentImage -and $creation.parentImage.StartsWith($installPrefix, [StringComparison]::OrdinalIgnoreCase)) { 'APP (creator image in the install folder)' }
      elseif (@($chain | Where-Object { (Get-ImageName $_.image) -in $RunnerRoots }).Count) { 'runner' }
      else { 'UNATTRIBUTED' }
      [pscustomobject]@{ time = (& $fmt $creation.timeMs); pid = $creation.pid; image = $creation.image; verdict = $verdict
        chain = (@($chain | ForEach-Object { "$([System.IO.Path]::GetFileName($_.image))#$($_.pid)$(if ($_.key -like 'snapshot:*') { '(snapshot)' })" }) -join ' <- ')
        commandLine = $creation.commandLine }
    })
  $violations = @($attributed | Where-Object { $_.verdict -like 'APP*' })
  $unattributed = @($attributed | Where-Object { $_.verdict -eq 'UNATTRIBUTED' })

  # Canaries: processes the harness started at the start and end of each audited phase.
  $canaries = @(foreach ($canary in @($State.canaries)) {
      $hit = @($creations | Where-Object { $_.pid -eq $canary.pid -and $_.parentPid -eq $canary.parentPid -and $_.image -like '*\whoami.exe' -and
          [math]::Abs($_.timeMs - [int64]$canary.timeMs) -le 5000 })
      [pscustomobject]@{ label = $canary.label; pid = $canary.pid; time = (& $fmt $canary.timeMs); seen = ($hit.Count -gt 0) }
    })
  $missingCanaries = @($canaries | Where-Object { -not $_.seen })

  Open-Group "Processes created by the app trees ($($descendants.Count))"
  Write-Table ($descendants | Select-Object launch, @{ n = 'time'; e = { & $fmt $_.timeMs } }, pid, parentPid, image, commandLine)
  Close-Group
  Open-Group "Banned images created during the launch windows or by an app tree, with their ancestry ($($attributed.Count))"
  Write-Table ($attributed | Select-Object time, pid, verdict, chain, commandLine)
  Close-Group
  Open-Group "Audit canaries ($($canaries.Count))"
  Write-Table $canaries
  Close-Group

  $images = @($descendants | Group-Object { [System.IO.Path]::GetFileName($_.image) } | Sort-Object Count -Descending | ForEach-Object { "$($_.Name) ×$($_.Count)" })
  $State.auditResult = @{ creations = $creations.Count; launches = $launches.Count; rootsSeen = $rootsSeen.Count
    descendants = $descendants.Count; images = $images
    violations = @($violations | ForEach-Object { "$($_.image) ($($_.commandLine)) [$($_.chain)]" })
    unattributed = @($unattributed | ForEach-Object { "$($_.image) ($($_.commandLine)) [$($_.chain)]" })
    machineWide = @($attributed | ForEach-Object { "$($_.verdict): $($_.chain)" })
    canaries = $canaries.Count; missingCanaries = @($missingCanaries | ForEach-Object label)
    shortWindows = @($shortWindows | ForEach-Object { "$($_.launch): $(if ($null -eq $_.secondsAfterReady) { 'never ready' } else { "$($_.secondsAfterReady) s" })" })
    minSecondsAfterReady = (@($windows | Where-Object { $null -ne $_.secondsAfterReady } | ForEach-Object secondsAfterReady) | Measure-Object -Minimum).Minimum }
  $result = $State.auditResult
  if ($rootsSeen.Count -ne $launches.Count) { Fail "Audit saw the creation of $($rootsSeen.Count) of $($launches.Count) app launches" }
  if (@($descendants | Where-Object { $_.image -like '*\msedgewebview2.exe' }).Count -eq 0) { Fail 'Audit attributed no WebView2 child to the app: descendant tracking is not working' }
  if ($violations.Count) { Fail "The app started a shell or script host: $($result.violations -join '; ')" }
  if ($unattributed.Count) { Fail "A shell or script host outside the runner's process tree started while the app ran (possibly through a broker such as WMI, COM or the Task Scheduler): $($result.unattributed -join '; ')" }
  if ($canaries.Count -eq 0) { Fail 'No audit canary was recorded' }
  if ($missingCanaries.Count) { Fail "Audit canaries missing from Security event 4688 (auditing was not recording then): $($result.missingCanaries -join ', ')" }
  if ($shortWindows.Count) { Fail "Launches observed less than $IdleSeconds s after ready: $($result.shortWindows -join ', ')" }
  Add-Summary @(
    '#### Criterion 2: shells and script hosts during start-up', '',
    "Method: Security event 4688 for every process creation since audit start ($($creations.Count) events), replayed in log order as process instances (pid + event record; a parent is the latest earlier instance of its pid, else the process snapshot taken when auditing started). Each of the $($launches.Count) app launches (first start, 5 cold, 5 warm, the start before uninstall) is followed from its root instance through every descendant. Every powershell/pwsh/cmd/wscript/cscript created during a launch window is attributed by ancestry: app tree = fail, runner tree (Runner.Listener/Runner.Worker, this harness) = allowed, anything else (WMI, COM, scheduler, services) = fail. Audit continuity: $($canaries.Count) canary processes started by the harness at the start and end of each audited phase and after each launch must appear in the log.",
    '',
    "- App launch creations seen in the audit: $($rootsSeen.Count) / $($launches.Count)",
    "- Observed after ready (ready → app killed or exited): minimum $($result.minSecondsAfterReady) s over $($windows.Count) launches; below $IdleSeconds s: $(if ($shortWindows.Count) { "**$($result.shortWindows -join ', ')**" } else { 'none' })",
    "- Processes created by the app trees: $($descendants.Count) ($($images -join ', '))",
    "- powershell / pwsh / cmd / wscript / cscript started by the app: **$(if ($violations.Count) { $result.violations -join '; ' } else { 'none' })**",
    "- Same images started outside the runner's tree during the launch windows: **$(if ($unattributed.Count) { $result.unattributed -join '; ' } else { 'none' })**; inside the runner's tree: $(@($attributed | Where-Object verdict -eq 'runner').Count) ($(@($attributed | Where-Object verdict -eq 'runner' | ForEach-Object chain) -join '; '))",
    "- Audit canaries seen: $($canaries.Count - $missingCanaries.Count) / $($canaries.Count)", '')
}

# Defender's detection history; any detection other than the EICAR control file fails.
function Test-DefenderHistory($State, [string]$When) {
  $controlDir = if ($State.defender) { $State.defender.controlDir } else { '::none::' }
  $threats = @{}
  foreach ($threat in @(Get-MpThreat -ErrorAction SilentlyContinue)) { $threats["$($threat.ThreatID)"] = $threat.ThreatName }
  $rows = @(Get-MpThreatDetection -ErrorAction SilentlyContinue | ForEach-Object {
      [pscustomobject]@{ time = "$($_.InitialDetectionTime)"; threat = $threats["$($_.ThreatID)"]; resources = (@($_.Resources) -join '; '); action = "$($_.ActionSuccess)" }
    })
  Write-Host "Defender detection history $($When):"
  Write-Table $rows
  $unexpected = @($rows | Where-Object { $_.resources -notlike "*$controlDir\eicar-control.com*" })
  if ($unexpected.Count) { Fail "Defender detections other than the EICAR control file $($When): $(@($unexpected | ForEach-Object { "$($_.threat): $($_.resources)" }) -join ' | ')" }
  $events = @(Get-WinEvent -FilterHashtable @{ LogName = 'Microsoft-Windows-Windows Defender/Operational'; StartTime = (ConvertFrom-Ms ([int64]$State.auditStartMs - 600000)) } -ErrorAction SilentlyContinue |
      Where-Object { $_.Id -in 1006, 1007, 1008, 1015, 1116, 1117, 1118, 1119, 5001, 5007 })
  Write-Table ($events | Select-Object TimeCreated, Id, @{ n = 'Message'; e = { ($_.Message -split "`n" | Select-Object -First 3) -join ' ' } })
  $status = Get-DefenderStatus
  return @{ detections = @($rows | ForEach-Object { "$($_.threat) on $($_.resources)" }); unexpected = $unexpected.Count
    realTimeProtection = [bool]$status.RealTimeProtectionEnabled }
}

function Invoke-DefenderInstalled($State) {
  if (-not $State.installDir -or -not (Test-Path $State.installDir)) { throw 'The installed folder is missing' }
  $scan = Invoke-MpCmdRun @('-Scan', '-ScanType', '3', '-File', $State.installDir, '-DisableRemediation') 'defender-installed-scan'
  $verdict = switch ($scan.code) { 0 { 'no threat' } 2 { 'THREAT DETECTED' } default { "scan error (exit $($scan.code))" } }
  if ($scan.code -ne 0) { Fail "Defender scan of the installed folder: $verdict" }
  $history = Test-DefenderHistory $State 'after the timed starts'
  $State.defender.installedScan = @{ exitCode = $scan.code; verdict = $verdict; output = $scan.output }
  $State.defender.historyAfterTimedStarts = $history
  Add-Summary @(
    "Defender scan of the installed folder ``$($State.installDir)``: **$verdict** (MpCmdRun exit $($scan.code)). Detection history: $(if ($history.detections.Count) { $history.detections -join '; ' } else { 'empty' }). Real-time protection: $($history.realTimeProtection).", '')
}

function Invoke-DefenderHistory($State) {
  if (-not $State.defender) { throw 'Defender was not set up' }
  $history = Test-DefenderHistory $State 'after the last launch and the uninstall'
  $State.defender.historyFinal = $history
  Add-Summary @("Defender detection history after the last launch and the uninstall: $(if ($history.detections.Count) { $history.detections -join '; ' } else { 'empty' }); other than the EICAR control: **$($history.unexpected)**. Real-time protection at the end: $($history.realTimeProtection).", '')
}

function Invoke-Uninstall($State) {
  if (-not $State.installDir) { throw 'Nothing to uninstall' }
  $before = Get-OwnedRegistrations
  Write-Host "Before uninstall: $($before | ConvertTo-Json -Depth 4 -Compress)"
  Invoke-AuditCanary $State 'uninstall: start'
  $launch = Start-App $State 'before-uninstall'
  $appReady = $true
  if ($State.profileReady) {
    try {
      $readyMs = Wait-Ready $launch
      Write-Host "App running before uninstall, ready in $readyMs ms; uninstalling $IdleSeconds s after ready"
      Wait-UntilIdle $launch
    } catch { $appReady = $false; Fail "The app did not run $IdleSeconds s past ready before uninstall: $($_.Exception.Message)" }
  } else {
    # Without a profile the app waits in its first-run window: still a running app to uninstall.
    Start-Sleep -Seconds 5
    $appReady = $false
    Write-Host "No profile: the app shows its first-run window; running: $(-not $launch.process.HasExited)"
  }
  $entry = @(Get-UninstallEntry)
  $uninstaller = ($entry[0].UninstallString -replace '^"([^"]+)".*$', '$1')
  $appRunning = -not $launch.process.HasExited
  $timer = [System.Diagnostics.Stopwatch]::StartNew()
  $process = Start-Process -FilePath $uninstaller -ArgumentList '/S' -PassThru
  $null = $process.Handle
  if (-not $process.WaitForExit(180000)) { Fail 'uninstall.exe did not exit in 180 s' }
  # The NSIS uninstaller re-runs itself from %TEMP% (Au_.exe / Un_*.exe) and returns at once.
  do {
    Start-Sleep -Milliseconds 500
    $pending = @(Get-AllProcesses | Where-Object { $_.Name -match '^(Au_|Un_[A-Z]?|uninstall)\.exe$' -or "$($_.ExecutablePath)" -like '*\~nsu*' })
  } while ($pending.Count -gt 0 -and $timer.Elapsed.TotalSeconds -lt 180)
  $seconds = [math]::Round($timer.Elapsed.TotalSeconds, 1)
  if ($pending.Count) { Fail "Uninstaller still running after 180 s: $(($pending | ForEach-Object Name) -join ', ')" }
  $endMs = Get-LaunchEndMs $launch
  Add-Launch $State $launch $endMs @{ kind = 'before-uninstall'; ready = $appReady }
  # Survivors: known app processes, and any live instance of any app launch's audited tree.
  $remaining = @()
  $deadline = [System.Diagnostics.Stopwatch]::StartNew()
  do {
    $related = @(Get-RelatedProcesses $State | ForEach-Object { [pscustomobject]@{ launch = '(by name or path)'; ProcessId = $_.ProcessId; Name = $_.Name; ExecutablePath = $_.ExecutablePath; CommandLine = $_.CommandLine } })
    $remaining = @(@($related) + @(Get-SurvivingLaunchProcesses $State) | Sort-Object ProcessId -Unique)
    if ($remaining.Count -eq 0) { break }
    Start-Sleep -Milliseconds 500
  } while ($deadline.Elapsed.TotalSeconds -lt 15)
  Invoke-AuditCanary $State 'uninstall: end'
  Save-Screenshot 'after-uninstall'
  $after = Get-OwnedRegistrations
  $dirLeft = Test-Path $State.installDir
  $leftFiles = if ($dirLeft) { @(Get-ChildItem -LiteralPath $State.installDir -Recurse -Force | ForEach-Object FullName) } else { @() }
  $entryLeft = @(Get-UninstallEntry).Count -gt 0
  $profileKept = Test-Path (Join-Path $UserData 'profile\manifest.json')
  Write-Host "Uninstall exit $($process.ExitCode) after $seconds s; install dir left: $dirLeft ($($leftFiles -join ', ')); uninstall entry left: $entryLeft; profile kept: $profileKept"
  Write-Host "After uninstall: $($after | ConvertTo-Json -Depth 4 -Compress)"
  Write-Table ($remaining | Select-Object launch, ProcessId, Name, ExecutablePath, CommandLine)
  $appKilled = $launch.process.HasExited
  if ($process.ExitCode -ne 0) { Fail "Silent uninstall exited with $($process.ExitCode)" }
  if ($remaining.Count) { Fail "Processes left after uninstall: $(($remaining | ForEach-Object { "$($_.Name)#$($_.ProcessId)" }) -join ', ')" }
  if ($entryLeft) { Fail 'The uninstall registry entry is still present' }
  if ($dirLeft -and $leftFiles.Count) { Fail "Files left in the install folder: $($leftFiles -join ', ')" }
  $hostsLeft = @($after.nativeHosts | Where-Object { $_.value })
  $State.uninstall = @{ exitCode = $process.ExitCode; seconds = $seconds; appWasRunning = $appRunning; appReady = $appReady; appStopped = $appKilled
    remaining = @($remaining | ForEach-Object { "$($_.Name)#$($_.ProcessId)" }); installDirLeft = $dirLeft; leftFiles = $leftFiles
    entryLeft = $entryLeft; profileKept = $profileKept; before = $before; after = $after }
  Add-Summary @(
    '#### Criterion 5: silent uninstall', '',
    "- ``uninstall.exe /S`` with the app running (running: $appRunning, ready: $appReady): exit $($process.ExitCode), finished in $seconds s; app process stopped: $appKilled",
    "- Processes left (known app images and paths, plus every live instance of the $(@($State.launches).Count) audited app launch trees): **$(if ($remaining.Count) { $State.uninstall.remaining -join ', ' } else { 'none' })**",
    "- Install folder left: $dirLeft$(if ($leftFiles.Count) { " ($($leftFiles.Count) entries)" }); uninstall entry left: $entryLeft",
    "- Run value before / after: ``$($before.runValue)`` / ``$($after.runValue)``; native-host keys left: $(if ($hostsLeft.Count) { ($hostsLeft | ForEach-Object key) -join ', ' } else { 'none' })",
    "- Profile kept (by design): $profileKept", '')
}

function Invoke-Summary($State) {
  $criteria = $State.criteria
  $firstStart = $State.firstStart
  $timedRuns = @($State.timed)
  $timedReady = @($timedRuns | Where-Object { $_.readyMs -and -not $_.error }).Count
  $c1 = $State.installDir -and $State.install.exitCode -eq 0 -and -not $State.install.autoStarted -and $firstStart -and $firstStart.ready -and $timedReady -eq 2 * $RunsPerKind
  Set-Criterion $State '1' $(if ($c1) { 'pass' } else { 'fail' }) "install exit $($State.install.exitCode), app started by the installer: $($State.install.autoStarted); first start ready and alive 30 s later: $($firstStart.ready); timed runs ready and alive 30 s later: $timedReady/$(2 * $RunsPerKind)"
  $audit = $State.auditResult
  $c2 = $audit -and $State.audit.controlSeen -and $audit.violations.Count -eq 0 -and $audit.unattributed.Count -eq 0 -and $audit.rootsSeen -eq $audit.launches -and
  $audit.descendants -gt 0 -and $audit.canaries -gt 0 -and $audit.missingCanaries.Count -eq 0 -and $audit.shortWindows.Count -eq 0
  Set-Criterion $State '2' $(if ($c2) { 'pass' } else { 'fail' }) $(if ($audit) { "$($audit.launches) launches observed ≥ $($audit.minSecondsAfterReady) s after ready, $($audit.descendants) child processes, banned from the app: $(if ($audit.violations.Count) { $audit.violations -join '; ' } else { 'none' }); outside the runner tree: $(if ($audit.unattributed.Count) { $audit.unattributed -join '; ' } else { 'none' }); canaries missing: $($audit.missingCanaries.Count)/$($audit.canaries)" } else { 'audit not evaluated' })
  $defender = $State.defender
  $c3 = $defender -and $defender.installerScan.exitCode -eq 0 -and $defender.installedScan -and $defender.installedScan.exitCode -eq 0 -and $defender.eicarControl -notlike 'NOT*' -and
  $defender.historyAfterTimedStarts -and $defender.historyAfterTimedStarts.unexpected -eq 0 -and $defender.historyFinal -and $defender.historyFinal.unexpected -eq 0
  Set-Criterion $State '3' $(if ($c3) { 'pass' } else { 'fail' }) $(if ($defender) { "installer: $($defender.installerScan.verdict); folder: $($defender.installedScan.verdict); other detections after the last launch and uninstall: $($defender.historyFinal.unexpected); real-time protection: $($defender.realTimeProtection)" } else { 'not run' })
  $metrics = $State.metrics
  $c4 = $metrics -and $metrics.coldReadyMs.Count -eq $RunsPerKind -and $metrics.warmReadyMs.Count -eq $RunsPerKind -and $metrics.runsWithMemory -eq 2 * $RunsPerKind -and $metrics.installedBytes
  Set-Criterion $State '4' $(if ($c4) { 'pass' } else { 'fail' }) $(if ($metrics) { "cold $($metrics.coldReadyMedianMs) ms, warm $($metrics.warmReadyMedianMs) ms, idle working set $(Format-MiB $metrics.idleWorkingSetMedianBytes)" } else { 'not measured' })
  $uninstall = $State.uninstall
  $c5 = $uninstall -and $uninstall.exitCode -eq 0 -and $uninstall.remaining.Count -eq 0 -and -not $uninstall.entryLeft -and $uninstall.appWasRunning
  Set-Criterion $State '5' $(if ($c5) { 'pass' } else { 'fail' }) $(if ($uninstall) { "exit $($uninstall.exitCode), $($uninstall.seconds) s, processes left: $(if ($uninstall.remaining.Count) { $uninstall.remaining -join ', ' } else { 'none' })" } else { 'not run' })
  $titles = @{ '1' = 'Silent install, start, ready signal'; '2' = 'No powershell/pwsh/cmd/wscript/cscript from start to ready + 30 s'
    '3' = 'Defender scan with current definitions'; '4' = 'Sizes, start-up time, idle memory recorded'; '5' = 'Silent uninstall, no process left' }
  $lines = @('#### Criteria', '', '| # | Criterion | Verdict | Evidence |', '| --- | --- | --- | --- |')
  foreach ($id in @('1', '2', '3', '4', '5')) {
    $lines += "| $id | $($titles[$id]) | **$($criteria[$id].verdict)** | $($criteria[$id].evidence) |"
  }
  if ($defender -and -not $defender.realTimeProtection) { $lines += @('', '**Real-time protection was OFF on this runner** (the request to enable it did not take effect).') }
  Add-Summary ($lines + @(''))
  foreach ($id in @('1', '2', '3', '4', '5')) { if ($criteria[$id].verdict -ne 'pass') { Fail "Criterion $id failed: $($criteria[$id].evidence)" } }
}

function Invoke-Diagnostics($State) {
  $since = if ($State.auditStartMs) { ConvertFrom-Ms ([int64]$State.auditStartMs - 600000) } else { (Get-Date).AddHours(-1) }
  Get-AllProcesses | Sort-Object ProcessId | Select-Object ProcessId, ParentProcessId, SessionId, Name, ExecutablePath, CommandLine |
    Format-Table -AutoSize -Wrap | Out-String -Width 400 | Set-Content (Join-Path $Logs 'processes-at-end.txt')
  foreach ($log in @('Application', 'System', 'Microsoft-Windows-Windows Defender/Operational')) {
    $file = Join-Path $Logs (($log -replace '[\\/ ]', '-') + '.txt')
    Get-WinEvent -FilterHashtable @{ LogName = $log; StartTime = $since } -ErrorAction SilentlyContinue |
      Where-Object { $log -like '*Defender*' -or $_.Level -le 3 } |
      Select-Object TimeCreated, Id, LevelDisplayName, ProviderName, Message | Format-List | Out-String -Width 400 | Set-Content $file
  }
  $appErrors = @(Get-WinEvent -FilterHashtable @{ LogName = 'Application'; StartTime = $since } -ErrorAction SilentlyContinue |
      Where-Object { $_.ProviderName -in @('Application Error', 'Windows Error Reporting', '.NET Runtime') -or $_.Message -match 'ClipBoard Manager|msedgewebview2' })
  Write-Table ($appErrors | Select-Object TimeCreated, Id, ProviderName, @{ n = 'Message'; e = { ($_.Message -split "`n" | Select-Object -First 4) -join ' ' } })
  $crashpad = Join-Path $env:LOCALAPPDATA "$WebViewDataMarker\EBWebView\Crashpad\reports"
  if (Test-Path $crashpad) { Get-ChildItem $crashpad | Out-String | Write-Host }
  Get-ChildItem $Logs | Format-Table Name, Length | Out-String | Write-Host
}

# ---------------------------------------------------------------- main

$state = Read-State
try {
  switch ($Phase) {
    'environment' { Invoke-Environment $state }
    'defender-installer' { Invoke-DefenderInstaller $state }
    'audit-setup' { Invoke-AuditSetup $state }
    'install' { Invoke-Install $state }
    'first-start' { Invoke-FirstStart $state }
    'timed-starts' { Invoke-TimedStarts $state }
    'defender-installed' { Invoke-DefenderInstalled $state }
    'uninstall' { Invoke-Uninstall $state }
    'defender-history' { Invoke-DefenderHistory $state }
    'audit-check' { Invoke-AuditCheck $state }
    'summary' { Invoke-Summary $state }
    'diagnostics' { Invoke-Diagnostics $state }
  }
} catch {
  Fail "$Phase failed: $($_.Exception.Message)"
  Write-Host $_.ScriptStackTrace
  Save-Screenshot "$Phase-error"
} finally {
  Write-State $state
}
if ($script:Failures.Count) {
  Add-Summary @("> [!CAUTION]", "> Phase ``$Phase``: $($script:Failures -join ' · ')", '')
  exit 1
}
exit 0
