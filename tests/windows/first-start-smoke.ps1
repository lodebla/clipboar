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
    install             Silent install (/S), installed folder and size. Foreign browser-host
                        registrations are planted first; the installer must not start the app,
                        the host, the helper or a shell (checked on 4688 creation events).
    first-start         First start on a clean profile: first run completed through the
                        WebView2 DevTools protocol, then the ready signal.
    timed-starts        5 cold and 5 warm starts: process start to ready, tree memory 30 s
                        after ready.
    registry-errors     One start with the browser-host key denied to everyone: start-up
                        continues and the failure is logged without values naming the user.
    defender-installed  Defender scan of the installed folder and detection history.
    uninstall           Silent uninstall while the app runs, 30 s after ready; no process
                        of any app launch may remain.
    defender-history    Defender detection history after the last launch and the uninstall.
    audit-check         Every process the app launches created, tracked as process instances.
                        Allow-list: an app tree may start only WebView2 and, on the first start
                        (and the registry-error start), its own clipboard-manager-host with that
                        host's conhost.exe. Also fails on powershell/pwsh/cmd/wscript/cscript
                        started outside the runner's own process tree, on a process started by
                        the uninstall clean-up, on a missing audit canary, on any audit-policy
                        change (4719) after audit setup, and on a launch observed less than
                        30 s after ready.
    second-start        Standard user only: one more start to ready + 30 s; the app's token, and the
                        single-instance window clipboard-manager-siw checked through the Windows API.
    write-audit         Standard user only: every write by that user (global object-access SACL)
                        must stay in its profile and its HKCU, with a positive control.
    summary             Criteria table; fails unless every criterion passed.
    diagnostics         Event logs, process list and app logs for the artifact.

  Standard user: with FIRST_START_STANDARD_USER=<name> the phase standard-user (run before
  audit-setup) creates that local user (member of Users only) and every install, app launch
  and uninstall runs as that user without elevation, started runas-style
  (CreateProcessWithLogonW, the user's own profile environment) on the runner's interactive
  desktop; paths and the registry hive are that user's. Without it, everything runs as the
  runner's elevated administrator.

  Registry: the native-host keys (both registry views) are snapshotted before the install,
  after every launch and after the uninstall. Snapshots are compared with
  first-start-registry.json (the state the reg.exe-based app produced on this runner) and,
  between launches, value for value and by key last-write time. They also cover the host keys
  under HKCU\Software\WOW6432Node and HKLM (both views), which must stay absent; sibling host
  keys the runner image owns are compared with the pre-install snapshot of the same run.

  Ready signal: the app's sync named pipe \\.\pipe\clipboard-manager-<id>. DesktopRuntime
  starts the tray, shortcuts and overlays, then sync publishes the endpoint descriptor and
  creates this pipe; it is the last start-up step and what the native host connects to.

  Run only on a disposable machine: it changes Defender settings, enables auditing, sets a
  machine-wide WebView2 policy, purges the standby memory list, and installs/uninstalls the
  per-user app. Phases that change machine state refuse to run outside a GitHub-hosted runner.
#>
param(
  [Parameter(Mandatory)]
  [ValidateSet('environment', 'standard-user', 'defender-installer', 'audit-setup', 'install', 'first-start', 'second-start',
    'timed-starts', 'registry-errors', 'defender-installed', 'uninstall', 'defender-history', 'audit-check', 'write-audit', 'summary', 'diagnostics')]
  [string]$Phase
)

$MutatingPhases = @('standard-user', 'defender-installer', 'audit-setup', 'install', 'first-start', 'second-start', 'timed-starts', 'registry-errors', 'defender-installed', 'uninstall', 'write-audit')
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
# `mainBinaryName` in src-tauri/tauri.windows.conf.json; the WebView2 policy value is keyed by it.
$AppExeName = 'clipboar.exe'
# Set from the account once the state is read (see main).
$UserData = $null
$StandardUser = $env:FIRST_START_STANDARD_USER
$NativeSource = Join-Path $PSScriptRoot 'first-start-native.cs'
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
$HostName = 'com.lorenzo.clipboard_manager'
$HostKeys = [ordered]@{
  chrome = "Software\Google\Chrome\NativeMessagingHosts\$HostName"
  edge = "Software\Microsoft\Edge\NativeMessagingHosts\$HostName"
  firefox = "Software\Mozilla\NativeMessagingHosts\$HostName"
}
$ForeignSiblingKey = 'Software\Mozilla\NativeMessagingHosts\com.example.foreign_host'
$RegistryParents = @('Software\Google\Chrome\NativeMessagingHosts', 'Software\Microsoft\Edge\NativeMessagingHosts', 'Software\Mozilla\NativeMessagingHosts')
# Subkeys of the parents that the fixture describes; any other sibling belongs to the runner image.
$KnownSiblings = @($HostName, ($ForeignSiblingKey -split '\\')[-1])
# Parents, the three host keys and a foreign sibling: what the app writes and what it must leave.
$RegistryPaths = @($RegistryParents[0], $HostKeys.chrome, $RegistryParents[1], $HostKeys.edge, $RegistryParents[2], $HostKeys.firefox, $ForeignSiblingKey)
# Copies of the host keys the app must never write: HKCU\Software\WOW6432Node, HKLM in both views.
$ElsewhereKeys = @(
  @($HostKeys.Values | ForEach-Object { @{ hive = 'account'; path = $_ -replace '^Software\\', 'Software\WOW6432Node\'; label = "HKCU\$($_ -replace '^Software\\', 'Software\WOW6432Node\')" } }) +
  @($HostKeys.Values | ForEach-Object { @{ hive = 'machine'; path = $_; label = "HKLM\$_" } }) +
  @($HostKeys.Values | ForEach-Object { @{ hive = 'machine'; path = $_ -replace '^Software\\', 'Software\WOW6432Node\'; label = "HKLM\$($_ -replace '^Software\\', 'Software\WOW6432Node\')" } }))
$RegistryFixture = Join-Path $PSScriptRoot 'first-start-registry.json'
# Launch kinds whose start may probe the bundled host: the registration must be written then.
$HostProbeLaunchKinds = @('first-start', 'registry-denied')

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

# The account that installs and runs the app: the runner's own, or the standard user that the
# standard-user phase created (its paths and hive recorded in the state).
function Get-Account($State) {
  if (-not $StandardUser) {
    return @{ standard = $false; name = $env:USERNAME; sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
      profile = $env:USERPROFILE; localAppData = $env:LOCALAPPDATA; appData = $env:APPDATA; hive = 'HKCU:' }
  }
  $saved = $State.account
  if (-not $saved) { return @{ standard = $true; name = $StandardUser; sid = $null; profile = $null; localAppData = $null; appData = $null; hive = $null } }
  return @{ standard = $true; name = $saved.name; sid = $saved.sid; profile = $saved.profile; localAppData = $saved.localAppData
    appData = $saved.appData; hive = "Registry::HKEY_USERS\$($saved.sid)" }
}

function Add-NativeType { if (-not ('FirstStartNative' -as [type])) { Add-Type -Path $NativeSource } }

# The account's HKCU root in a registry view, writable (the caller disposes it).
function Open-AccountRegistry([Microsoft.Win32.RegistryView]$View = 'Default') {
  if (-not $Account.standard) { return [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser, $View) }
  $users = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::Users, $View)
  try { $root = $users.OpenSubKey($Account.sid, $true) } finally { $users.Dispose() }
  if (-not $root) { throw "HKU\$($Account.sid) is not loaded: the standard user's keep-alive process is gone" }
  return $root
}

# Starts a program as the account: Start-Process for the runner's own account; for the standard
# user runas-style, so that it runs unelevated with that user's token and profile environment on
# the runner's desktop. Returns a Process or an AccountProcess (same members).
function Start-AccountProcess([string]$FilePath, [string[]]$ArgumentList = @(), [string]$WorkingDirectory, [string]$StdOut, [string]$StdErr) {
  if (-not $Account.standard) {
    $start = @{ FilePath = $FilePath; PassThru = $true }
    if ($ArgumentList.Count) { $start.ArgumentList = $ArgumentList }
    if ($WorkingDirectory) { $start.WorkingDirectory = $WorkingDirectory }
    if ($StdOut) { $start.RedirectStandardOutput = $StdOut }
    if ($StdErr) { $start.RedirectStandardError = $StdErr }
    return Start-Process @start
  }
  Add-NativeType
  $password = [System.Net.NetworkCredential]::new('', (ConvertTo-SecureString $state.account.protectedPassword)).Password
  $commandLine = (@("`"$FilePath`"") + $ArgumentList) -join ' '
  $directory = if ($WorkingDirectory) { $WorkingDirectory } else { Split-Path -Parent $FilePath }
  return [FirstStartNative]::StartAs($Account.name, $env:COMPUTERNAME, $password, $FilePath, $commandLine, $directory, $StdOut, $StdErr)
}

# The primary token of a process and of one of its WebView2 children: what really ran.
function Get-TokenEvidence([int]$ProcessId) {
  Add-NativeType
  $app = [FirstStartNative]::Token($ProcessId)
  $webView = @(Get-Tree $ProcessId | Where-Object { $_.Name -eq 'msedgewebview2.exe' }) | Select-Object -First 1
  $child = if ($webView) { try { [FirstStartNative]::Token([int]$webView.ProcessId) } catch { @{ error = $_.Exception.Message } } } else { $null }
  Write-Host "Token of the app process $($ProcessId): $(ConvertTo-Json -InputObject $app -Depth 4)"
  if ($child) { Write-Host "Token of WebView2 process $($webView.ProcessId): user $($child.user), integrity $($child.integrity), elevated $($child.elevated)" }
  return @{ app = $app; webView = $child; webViewPid = $(if ($webView) { [int64]$webView.ProcessId }) }
}

function Get-UninstallEntry {
  Get-ChildItem "$($Account.hive)\Software\Microsoft\Windows\CurrentVersion\Uninstall" -ErrorAction SilentlyContinue |
    ForEach-Object { Get-ItemProperty $_.PSPath } |
    Where-Object { $_.PSObject.Properties['DisplayName'] -and $_.DisplayName -like "$ProductName*" }
}

function Get-AppExe($State) {
  if (-not $State.installDir) { throw 'The app is not installed (no install directory in state)' }
  return Join-Path $State.installDir $AppExeName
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
  $realTimeProtection = [bool](Get-MpComputerStatus).RealTimeProtectionEnabled
  $process = Start-AccountProcess -FilePath $exe -WorkingDirectory $State.installDir -StdOut $stdout -StdErr $stderr
  $null = $process.Handle # keeps the exit code readable after exit
  return @{ name = $Name; process = $process; pid = $process.Id; startMs = (ConvertTo-Ms $process.StartTime); stderr = $stderr
    realTimeProtectionAtStart = $realTimeProtection }
}

# The launched process must be alive, be the only app process, and the app pipe must be listed:
# a launch that handed off to another instance and exited, or a second instance, fails.
function Assert-OwnsInstance($Launch, [string]$When) {
  if ($Launch.process.HasExited) { throw "$($When): the launched app (pid $($Launch.pid)) has exited with code $($Launch.process.ExitCode)" }
  $others = @(Get-Process -Name ([IO.Path]::GetFileNameWithoutExtension($AppExeName)) -ErrorAction SilentlyContinue | Where-Object { $_.Id -ne $Launch.pid })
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
      $_.Name -in @($AppExeName, 'clipboard-manager-host.exe', 'clipboard-win-helper.exe') -or
      ($_.Name -eq 'msedgewebview2.exe' -and "$($_.CommandLine)" -match [regex]::Escape($WebViewDataMarker))
    })
}

function Add-Launch($State, $Launch, [int64]$EndMs, $Extra = @{}) {
  $record = @{ name = $Launch.name; pid = [int64]$Launch.pid; startMs = [int64]$Launch.startMs; endMs = $EndMs }
  if ($Launch.readyAtMs) { $record.readyAtMs = [int64]$Launch.readyAtMs }
  # Defender real-time protection right before the start and at the end of the launch.
  $record.realTimeProtection = @{ atStart = [bool]$Launch.realTimeProtectionAtStart; atEnd = [bool](Get-MpComputerStatus).RealTimeProtectionEnabled }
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
      # The new process's account (target when the creator started it under another logon), token
      # elevation type (%%1936 default, %%1937 full/elevated, %%1938 limited) and integrity label.
      userName    = $(if ($data['TargetUserName'] -and $data['TargetUserName'] -ne '-') { $data['TargetUserName'] } else { $data['SubjectUserName'] })
      elevation   = $data['TokenElevationType']
      label       = $data['MandatoryLabel']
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
    $root = @($Creations | Where-Object { $_.pid -eq $launch.pid -and $_.image -like "*\$AppExeName" -and
        [math]::Abs($_.timeMs - [int64]$launch.startMs) -le 2000 }) | Select-Object -First 1
    if ($root) { $roots[$launch.name] = $root.key; $owner[$root.key] = $launch.name }
  }
  foreach ($creation in $Creations) {
    if ($creation.parentKey -and $owner.ContainsKey($creation.parentKey) -and -not $owner.ContainsKey($creation.key)) {
      $owner[$creation.key] = $owner[$creation.parentKey]
      $descendants.Add([pscustomobject]@{ launch = $owner[$creation.key]; key = $creation.key; parentKey = $creation.parentKey; timeMs = $creation.timeMs; pid = $creation.pid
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

# Live processes that are an app launch root or any of its descendants. A live pid is resolved to
# its latest creation event first: an exited app instance whose pid an unrelated process now holds
# is not a survivor. Returns the survivors and those reused pids (the case the rule exists for).
function Get-SurvivingLaunchProcesses($State) {
  $creations = @(Get-ProcessCreations $State.auditStartMs)
  $null = Resolve-ProcessInstances $creations @($State.processSnapshot) ([int64]$State.auditStartMs)
  $trees = Get-LaunchTrees $creations @($State.launches)
  $keys = $trees.owner
  $latest = @{}
  $ownedPids = @{}
  foreach ($creation in $creations) {
    $latest[[int64]$creation.pid] = $creation
    if ($keys.ContainsKey($creation.key)) { $ownedPids[[int64]$creation.pid] = $creation }
  }
  $survivors = [System.Collections.Generic.List[object]]::new()
  $reused = [System.Collections.Generic.List[object]]::new()
  foreach ($process in @(Get-AllProcesses)) {
    $creation = $latest[[int64]$process.ProcessId]
    $sameInstance = $creation -and $process.CreationDate -and [math]::Abs((ConvertTo-Ms $process.CreationDate) - $creation.timeMs) -le 2000
    if ($sameInstance -and $keys.ContainsKey($creation.key)) {
      $survivors.Add([pscustomobject]@{ launch = $keys[$creation.key]; ProcessId = $process.ProcessId; Name = $process.Name; ExecutablePath = $process.ExecutablePath; CommandLine = $process.CommandLine })
    } elseif ($ownedPids.ContainsKey([int64]$process.ProcessId)) {
      $old = $ownedPids[[int64]$process.ProcessId]
      $reused.Add("pid $($process.ProcessId): exited $([System.IO.Path]::GetFileName($old.image)) of $($keys[$old.key]), now $($process.Name)")
    }
  }
  return @{ survivors = $survivors.ToArray(); reused = $reused.ToArray() }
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
    $key = "$($Account.hive)\Software\$browser\NativeMessagingHosts\com.lorenzo.clipboard_manager"
    [ordered]@{ key = $key; value = (Get-RegistryValue $key '(default)') }
  }
  return [ordered]@{
    runValue = Get-RegistryValue "$($Account.hive)\Software\Microsoft\Windows\CurrentVersion\Run" $ProductName
    nativeHosts = @($hosts)
  }
}

$RegistryInfoSource = @'
using System;
using System.Runtime.InteropServices;
public static class FirstStartRegistry {
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
  static extern int RegQueryInfoKeyW(IntPtr key, IntPtr className, IntPtr classLength, IntPtr reserved, IntPtr subKeys,
    IntPtr maxSubKeyLength, IntPtr maxClassLength, IntPtr values, IntPtr maxValueNameLength, IntPtr maxValueLength,
    IntPtr securityDescriptor, out long lastWriteTime);
  // The key's last-write time (FILETIME, UTC); setting any value of the key updates it.
  public static long LastWriteTime(IntPtr key) {
    long time;
    int status = RegQueryInfoKeyW(key, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero,
      IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, out time);
    if (status != 0) throw new Exception("RegQueryInfoKey " + status);
    return time;
  }
}
'@

# Machine-specific prefixes become placeholders so that snapshots compare with the fixture.
function Format-RegistryText([string]$Text) {
  foreach ($pair in @(@($env:RUNNER_TEMP, '%RUNNER_TEMP%'), @($Account.localAppData, '%LOCALAPPDATA%'), @($Account.profile, '%USERPROFILE%'))) {
    if ($pair[0]) { $Text = $Text.Replace($pair[0], $pair[1], [StringComparison]::OrdinalIgnoreCase) }
  }
  return $Text
}

function Format-RegistryData($Value) {
  if ($Value -is [byte[]]) { return 'hex:' + [Convert]::ToHexString($Value) }
  if ($Value -is [string[]]) { return @($Value | ForEach-Object { Format-RegistryText $_ }) }
  return Format-RegistryText "$Value"
}

# The same JSON text for a fresh snapshot and for the fixture read back from disk.
function ConvertTo-CanonicalJson($Value) {
  $json = ConvertTo-Json -InputObject $Value -Depth 12 -Compress
  return ConvertTo-Json -InputObject (ConvertFrom-Json -InputObject $json) -Depth 12 -Compress
}

# One key: values (name, kind, data without environment expansion) and subkey names; its last-write
# time goes to $LastWrite. Under a parent key, subkeys other than $KnownSiblings belong to the runner
# image: they are left out of the result and read into $Siblings instead.
function Read-RegistryKey($Base, [string]$Path, [string]$Label, $LastWrite, $Siblings) {
  $key = $Base.OpenSubKey($Path)
  if (-not $key) { return $null }
  try {
    $values = @(foreach ($name in @($key.GetValueNames() | Sort-Object)) {
        [ordered]@{ name = $name; kind = "$($key.GetValueKind($name))"
          data = (Format-RegistryData $key.GetValue($name, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)) }
      })
    $subkeys = @($key.GetSubKeyNames() | Sort-Object)
    if ($null -ne $Siblings -and $Path -in $RegistryParents) {
      foreach ($name in @($subkeys | Where-Object { $_ -notin $KnownSiblings })) { $Siblings["$Label\$name"] = Read-RegistryKey $Base "$Path\$name" "$Label\$name" $LastWrite $null }
      $subkeys = @($subkeys | Where-Object { $_ -in $KnownSiblings })
    }
    $LastWrite[$Label] = [FirstStartRegistry]::LastWriteTime($key.Handle.DangerousGetHandle())
    return [ordered]@{ values = $values; subkeys = $subkeys }
  } finally { $key.Dispose() }
}

# Every key of $RegistryPaths in the 64-bit and the 32-bit view of the account's HKCU, and the
# $ElsewhereKeys; last-write times and the runner-owned sibling keys are kept apart.
function Get-RegistrySnapshot {
  if (-not ('FirstStartRegistry' -as [type])) { Add-Type -TypeDefinition $RegistryInfoSource }
  $views = [ordered]@{}
  $lastWrite = [ordered]@{}
  $siblings = [ordered]@{}
  foreach ($view in @('Registry64', 'Registry32')) {
    $base = Open-AccountRegistry $view
    $keys = [ordered]@{}
    foreach ($path in $RegistryPaths) { $keys[$path] = Read-RegistryKey $base $path "$view\$path" $lastWrite $siblings }
    $base.Dispose()
    $views[$view] = $keys
  }
  $elsewhere = [ordered]@{}
  foreach ($entry in $ElsewhereKeys) {
    $base = if ($entry.hive -eq 'account') { Open-AccountRegistry 'Registry64' } else { [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::LocalMachine, [Microsoft.Win32.RegistryView]::Registry64) }
    try { $elsewhere[$entry.label] = Read-RegistryKey $base $entry.path $entry.label $lastWrite $null } finally { $base.Dispose() }
  }
  $views['elsewhere'] = $elsewhere
  return @{ text = (ConvertTo-CanonicalJson $views); lastWrite = $lastWrite; siblings = (ConvertTo-CanonicalJson $siblings) }
}

function Get-RegistryState($State) {
  if (-not $State.registry) { $State.registry = @{ snapshots = @{}; checks = @(); reference = $null } }
  return $State.registry
}

# The snapshot later starts are compared with (after the first start, then after the error start).
function Get-RegistryReference($State) {
  $registry = Get-RegistryState $State
  if ($registry.reference -and $registry.snapshots[$registry.reference]) { return $registry.snapshots[$registry.reference] }
  return @{ text = '<no reference snapshot: the first start did not complete>'; lastWrite = @{}; siblings = '' }
}

function Format-LastWrite($Map) {
  (@($Map.Keys) | Sort-Object | ForEach-Object { "$_=$([DateTime]::FromFileTimeUtc([int64]$Map[$_]).ToString('HH:mm:ss.fffffff'))" }) -join '; '
}

function Save-RegistrySnapshot($State, [string]$Name, [switch]$Quiet) {
  $snapshot = Get-RegistrySnapshot
  $registry = Get-RegistryState $State
  $registry.snapshots[$Name] = @{ text = $snapshot.text; lastWrite = $snapshot.lastWrite; siblings = $snapshot.siblings }
  Set-Content -Path (Join-Path $Logs "registry-$Name.json") -Value $snapshot.text -Encoding utf8
  if (-not $Quiet) {
    Write-Host "Registry snapshot '$Name': $($snapshot.text)"
    Write-Host "  runner-owned sibling keys: $($snapshot.siblings)"
    Write-Host "  last write (UTC): $(Format-LastWrite $snapshot.lastWrite)"
  }
  return $registry.snapshots[$Name]
}

function Add-RegistryCheck($State, [string]$Id, [string]$Label, [bool]$Ok, [string]$Detail) {
  $registry = Get-RegistryState $State
  $registry.checks = @($registry.checks) + @(@{ id = $Id; label = $Label; ok = $Ok; detail = $Detail })
  Write-Host "Registry check [$Id] $($Label): $(if ($Ok) { 'ok' } else { 'FAILED' }) - $Detail"
  if (-not $Ok) { Fail "Registry, $($Label): $Detail" }
}

# Same keys, values and types as the reference; unless -ValuesOnly, also no key written since.
function Test-RegistryUnchanged($State, [string]$Id, [string]$Label, $Reference, $Snapshot, [switch]$ValuesOnly) {
  $sameValues = $Reference.text -ceq $Snapshot.text -and "$($Reference.siblings)" -ceq "$($Snapshot.siblings)"
  $before = Format-LastWrite $Reference.lastWrite
  $after = Format-LastWrite $Snapshot.lastWrite
  $sameTimes = $before -ceq $after
  $detail = @(
    $(if ($sameValues) { 'same keys, values and types' } else { "values differ: before $($Reference.text) siblings $($Reference.siblings); after $($Snapshot.text) siblings $($Snapshot.siblings)" })
    $(if ($sameTimes) { 'same key last-write times' } else { "last-write times differ: before $before; after $after" })) -join '; '
  Add-RegistryCheck $State $Id $Label ($sameValues -and ($ValuesOnly -or $sameTimes)) $detail
}

# Compares a snapshot with the state recorded from the reg.exe-based app (first-start-registry.json),
# and the runner-owned sibling keys with the pre-install snapshot of this run.
function Test-RegistryFixture($State, [string]$Label, [string]$Name, $Snapshot) {
  $fixture = if (Test-Path $RegistryFixture) { Get-Content -Raw $RegistryFixture | ConvertFrom-Json } else { $null }
  $expected = if ($fixture -and $fixture.PSObject.Properties[$Name]) { ConvertTo-CanonicalJson $fixture.$Name } else { $null }
  $preInstall = (Get-RegistryState $State).snapshots['pre-install']
  $siblingsOk = $preInstall -and "$($preInstall.siblings)" -ceq "$($Snapshot.siblings)"
  $ok = [bool]$expected -and $expected -ceq $Snapshot.text -and $siblingsOk
  $detail = @(
    $(if (-not $expected) { "no '$Name' in $RegistryFixture; observed $($Snapshot.text)" }
      elseif ($expected -ceq $Snapshot.text) { "equal to '$Name' in $([System.IO.Path]::GetFileName($RegistryFixture))" }
      else { "expected $expected; observed $($Snapshot.text)" })
    $(if ($siblingsOk) { "runner-owned sibling keys as before the install: $($Snapshot.siblings)" }
      else { "runner-owned sibling keys changed: before the install $(if ($preInstall) { $preInstall.siblings } else { '<no pre-install snapshot>' }); now $($Snapshot.siblings)" })) -join '; '
  Add-RegistryCheck $State "fixture:$Name" $Label $ok $detail
}

# Registrations the app does not own: a Chrome registration of the same host name pointing at
# another host (the app has no Chrome id in CI, so it must neither replace nor remove it), and a
# sibling host key under the parent key the app writes to. Both manifests and the host executable
# they name exist, so an uninstall that removed registrations whose target exists would be caught.
function Set-ForeignRegistrations {
  foreach ($path in @(@($HostKeys.Values) + $ForeignSiblingKey)) {
    if (Test-Path "$($Account.hive)\$path") { throw "HKCU\$path exists before the install: not a clean runner" }
  }
  $dir = Join-Path $env:RUNNER_TEMP 'foreign-native-host'
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  $hostExe = Join-Path $dir 'foreign-host.exe'
  Copy-Item -LiteralPath $CanaryExe -Destination $hostExe -Force
  $registrations = @(@($HostKeys.chrome, $HostName, 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/'), @($ForeignSiblingKey, 'com.example.foreign_host', $null))
  $root = Open-AccountRegistry
  try {
    foreach ($entry in $registrations) {
      $manifest = Join-Path $dir "$($entry[1]).json"
      $content = [ordered]@{ name = $entry[1]; description = 'Foreign registration planted by first-start-smoke.ps1'; path = $hostExe; type = 'stdio' }
      if ($entry[2]) { $content.allowed_origins = @($entry[2]) } else { $content.allowed_extensions = @('foreign@example.com') }
      [System.IO.File]::WriteAllText($manifest, (ConvertTo-Json -InputObject $content))
      $key = $root.CreateSubKey($entry[0])
      try { $key.SetValue('', $manifest, [Microsoft.Win32.RegistryValueKind]::String) } finally { $key.Dispose() }
      Write-Host "Planted HKCU\$($entry[0]) -> $manifest (exists: $(Test-Path $manifest)); its host $hostExe (exists: $(Test-Path $hostExe))"
    }
  } finally { $root.Dispose() }
}

# Adds or removes a Deny ACE for Everyone (query value, set value, create subkey) on an HKCU key.
# Opened with READ_CONTROL and WRITE_DAC only, which the owner keeps while the ACE is in place.
function Set-RegistryKeyDenied([string]$Path, [bool]$Denied) {
  $rights = [System.Security.AccessControl.RegistryRights]'ReadPermissions, ChangePermissions'
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($Path, [Microsoft.Win32.RegistryKeyPermissionCheck]::ReadWriteSubTree, $rights)
  if (-not $key) { throw "HKCU\$Path is missing" }
  try {
    $acl = $key.GetAccessControl()
    $rule = [System.Security.AccessControl.RegistryAccessRule]::new([System.Security.Principal.SecurityIdentifier]::new('S-1-1-0'),
      [System.Security.AccessControl.RegistryRights]'QueryValues, SetValue, CreateSubKey', [System.Security.AccessControl.AccessControlType]::Deny)
    if ($Denied) { $acl.AddAccessRule($rule) } else { $null = $acl.RemoveAccessRule($rule) }
    $key.SetAccessControl($acl)
  } finally { $key.Dispose() }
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

# Security event 4719 (system audit policy changed), in log order.
function Get-AuditPolicyChanges([int64]$SinceMs) {
  $events = @(Get-WinEvent -FilterHashtable @{ LogName = 'Security'; Id = 4719; StartTime = (ConvertFrom-Ms ($SinceMs - 2000)) } -ErrorAction SilentlyContinue)
  $rows = foreach ($event in $events) {
    $data = @{}
    foreach ($node in ([xml]$event.ToXml()).Event.EventData.Data) { $data[$node.Name] = $node.InnerText }
    [pscustomobject]@{ recordId = [int64]$event.RecordId; timeMs = ConvertTo-Ms $event.TimeCreated; subject = "$($data['SubjectDomainName'])\$($data['SubjectUserName'])"
      subcategoryGuid = $data['SubcategoryGuid']; changes = $data['AuditPolicyChanges']; message = (($event.Message -split "`n" | Where-Object { $_.Trim() }) -join ' ' -replace '\s+', ' ') }
  }
  return @($rows | Sort-Object recordId)
}

function Invoke-AuditSetup($State) {
  $processCreation = '{0CCE922B-69AE-11D9-BED3-505054503030}'
  $policyChange = '{0CCE922F-69AE-11D9-BED3-505054503030}'
  # Audit Policy Change first: every later change of the audit policy is then itself logged (4719),
  # so a reset and restore of process-creation auditing between two canaries is still seen.
  auditpol /set /subcategory:$policyChange /success:enable | Out-Host
  if ($LASTEXITCODE -ne 0) { throw "auditpol /set (Audit Policy Change) failed ($LASTEXITCODE)" }
  # Before the 4719 baseline below, so that these policy changes are not taken for later ones.
  if ($Account.standard) { Enable-WriteAudit $State }
  $policyControlMs = Get-NowMs
  auditpol /set /subcategory:$processCreation /success:enable | Out-Host
  if ($LASTEXITCODE -ne 0) { throw "auditpol /set failed ($LASTEXITCODE)" }
  # Positive control for 4719: a real change of the process-creation subcategory.
  auditpol /set /subcategory:$processCreation /failure:enable | Out-Host
  if ($LASTEXITCODE -ne 0) { throw "auditpol /set /failure failed ($LASTEXITCODE)" }
  $policy = auditpol /get /subcategory:"$processCreation,$policyChange" | Out-String
  Write-Host $policy
  $key = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System\Audit'
  New-Item -Path $key -Force | Out-Null
  Set-ItemProperty -Path $key -Name ProcessCreationIncludeCmdLine_Enabled -Value 1 -Type DWord
  wevtutil sl Security /ms:268435456 | Out-Host
  $timer = [System.Diagnostics.Stopwatch]::StartNew()
  do {
    Start-Sleep -Seconds 1
    $policyEvents = @(Get-AuditPolicyChanges $policyControlMs)
    $policyControl = @($policyEvents | Where-Object { "$($_.subcategoryGuid)" -match '0CCE922B' })
  } while ($policyControl.Count -eq 0 -and $timer.Elapsed.TotalSeconds -lt 15)
  Write-Table ($policyEvents | Select-Object recordId, @{ n = 'time'; e = { (ConvertFrom-Ms $_.timeMs).ToString('HH:mm:ss.fff') } }, subject, subcategoryGuid, changes)
  if ($policyControl.Count -eq 0) { Fail 'Audit-policy positive control: changing process-creation auditing produced no Security event 4719' }
  $State.auditPolicyRecordId = [int64](@($policyEvents | ForEach-Object recordId) + @(0) | Measure-Object -Maximum).Maximum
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
  if ($Account.standard) { Invoke-WriteCanary $State 'audit-setup' }
  Add-Summary @("Process-creation audit: Security event 4688 enabled; positive control (harness cmd.exe, pid $($control.Id)) $(if ($seen.Count) { 'seen with parent pid ' + $seen[0].parentPid + ' and command line ``' + $seen[0].commandLine + '``' } else { '**NOT seen**' }). Audit Policy Change enabled; positive control (process-creation failure auditing turned on) $(if ($policyControl.Count) { "logged as 4719 record $($policyControl[0].recordId)" } else { '**NOT logged**' }); any later 4719 fails the audit.", '')
}

function Invoke-Install($State) {
  $installer = Get-Installer
  if (@(Get-UninstallEntry).Count -gt 0) { throw 'An install of the app already exists on this machine' }
  if (Test-Path (Join-Path $UserData 'profile\manifest.json')) { throw "A profile already exists at $UserData" }
  Set-ForeignRegistrations
  $preInstall = Save-RegistrySnapshot $State 'pre-install'
  Test-RegistryFixture $State 'before the install (foreign registrations planted)' 'preInstall' $preInstall
  Invoke-AuditCanary $State 'install: start'
  $State.installRealTimeProtection = [bool](Get-MpComputerStatus).RealTimeProtectionEnabled
  $State.installStartMs = Get-NowMs
  $timer = [System.Diagnostics.Stopwatch]::StartNew()
  $process = Start-AccountProcess -FilePath $installer.FullName -ArgumentList '/S' -WorkingDirectory $installer.DirectoryName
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
  $exe = Join-Path $installDir $AppExeName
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
  $endCanary = @($State.canaries)[-1]
  Test-RegistryUnchanged $State 'after-install' 'the installer writes no browser-host registration' $preInstall (Save-RegistrySnapshot $State 'after-install' -Quiet)
  # Gate on creation events, not only on live processes: an app, host, helper or shell started
  # during the install and gone before the poll above is in the Security log.
  $installPrefix = $installDir.TrimEnd('\') + '\'
  $appImages = @($AppExeName, 'clipboard-manager-host.exe', 'clipboard-win-helper.exe' | ForEach-Object { $_.ToLowerInvariant() })
  $timer.Restart()
  do {
    Start-Sleep -Seconds 1
    $created = @(Get-ProcessCreations $State.installStartMs | Where-Object { $_.timeMs -ge [int64]$State.installStartMs - 1000 })
    $canarySeen = @($created | Where-Object { $_.pid -eq $endCanary.pid -and $_.image -like '*\whoami.exe' }).Count -gt 0
  } while (-not $canarySeen -and $timer.Elapsed.TotalSeconds -lt 15)
  $created = @($created | Where-Object { $_.timeMs -le [int64]$endCanary.timeMs + 1000 })
  $gated = @($created | Where-Object { (Get-ImageName $_.image) -in $appImages -or (Test-Banned $_.image) -or "$($_.image)".StartsWith($installPrefix, [StringComparison]::OrdinalIgnoreCase) })
  Open-Group "Processes created during the install ($($created.Count)); end canary seen: $canarySeen"
  Write-Table ($created | Select-Object @{ n = 'time'; e = { (ConvertFrom-Ms $_.timeMs).ToString('HH:mm:ss.fff') } }, pid, parentPid, image, parentImage, commandLine)
  Close-Group
  if (-not $canarySeen) { Fail 'The install: end audit canary is not in Security event 4688: the install window was not fully audited' }
  if ($gated.Count) { Fail "Started during the install (app, host, helper, a program from the install folder, or a shell): $(@($gated | ForEach-Object { "$($_.image) ($($_.commandLine)) by $($_.parentImage)#$($_.parentPid)" }) -join '; ')" }
  if ($process.ExitCode -ne 0) { Fail "Silent install exited with $($process.ExitCode)" }
  # Per-user install: no uninstall entry in HKLM (either view).
  $machineEntries = @(@('HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall', 'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall') |
      ForEach-Object { Get-ChildItem $_ -ErrorAction SilentlyContinue } | ForEach-Object { Get-ItemProperty $_.PSPath } |
      Where-Object { $_.PSObject.Properties['DisplayName'] -and $_.DisplayName -like "$ProductName*" } | ForEach-Object { $_.PSPath -replace '^.*::', '' })
  Write-Host "Uninstall entry: $($entry[0].PSPath -replace '^.*::', ''); HKLM uninstall entries for the app: $(if ($machineEntries.Count) { $machineEntries -join ', ' } else { 'none' })"
  if ($machineEntries.Count) { Fail "The per-user installer wrote a machine-wide uninstall entry: $($machineEntries -join ', ')" }
  $State.installDir = $installDir
  $State.install = @{ exitCode = $process.ExitCode; seconds = $seconds; installedBytes = $size; fileCount = $files.Count
    uninstallString = $entry[0].UninstallString; displayVersion = $entry[0].DisplayVersion; autoStarted = ($running.Count -gt 0)
    creations = $created.Count; endCanarySeen = $canarySeen; gatedCreations = @($gated | ForEach-Object { "$($_.image) ($($_.commandLine))" })
    entryKey = ($entry[0].PSPath -replace '^.*::', ''); machineEntries = $machineEntries; realTimeProtection = $State.installRealTimeProtection }
  $State.installEndMs = Get-NowMs
  Add-Summary @("Silent install (``/S``): exit $($process.ExitCode) in $seconds s to ``$installDir``, $($files.Count) files, $size bytes ($(Format-MiB $size)); app started by the installer: $($running.Count -gt 0). Processes created during the install (Security 4688): $($created.Count), of which app, host, helper, install-folder programs or shells: **$(if ($gated.Count) { $State.install.gatedCreations -join '; ' } else { 'none' })**.", '')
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
  Set-ItemProperty -Path $policyKey -Name $AppExeName -Value "--remote-debugging-port=$DevToolsPort"
  try {
    $launch = Start-App $State 'first-start'
    Write-Host "Started pid $($launch.pid) with the WebView2 DevTools policy (port $DevToolsPort)"
    $ErrorActionPreference = 'Continue'
    node (Join-Path $PSScriptRoot 'first-run-cdp.mjs') --port $DevToolsPort --out $Shots 2>&1 | Out-Host
    $driverExit = $LASTEXITCODE
    $ErrorActionPreference = 'Stop'
  } finally {
    Remove-ItemProperty -Path $policyKey -Name $AppExeName -ErrorAction SilentlyContinue
  }
  $report = Get-Content -Raw (Join-Path $Shots 'first-run-cdp.json') -ErrorAction SilentlyContinue | ConvertFrom-Json -AsHashtable
  $ready = ($driverExit -eq 0) -and $report -and $report.pipe -and $report.pipe.atEpochMs
  $memory = $null
  $token = $null
  if ($ready) {
    try {
      Assert-OwnsInstance $launch 'After the first run'
      $launch.readyAtMs = [int64]$report.pipe.atEpochMs
      Write-Host "Ready: pipe $((Get-AppPipes) -join ', ') listed $($report.pipe.msAfterCreate) ms after the profile was created"
      Wait-UntilIdle $launch
      $memory = Measure-Tree $launch.pid
      Save-Screenshot 'first-start-idle'
      $token = Get-TokenEvidence $launch.pid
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
  $registered = Save-RegistrySnapshot $State 'after-first-start'
  Test-RegistryFixture $State 'after the first start' 'afterFirstStart' $registered
  (Get-RegistryState $State).reference = 'after-first-start'
  $endpoint = Get-Content -Raw (Join-Path $Account.localAppData 'ClipBoardManager\native-host\desktop-endpoint.json') -ErrorAction SilentlyContinue
  Write-Host "desktop-endpoint.json: $endpoint"
  $State.firstStart = @{ ready = $ready; driverExit = $driverExit; pipeMsAfterCreate = $report.pipe.msAfterCreate
    shortcuts = $report.shortcuts; paste = $report.paste; launchAtLoginDefault = $report.launchAtLoginDefault
    memory = $memory; stop = $stop; stderr = $log; onboarding = $onboarding; endpoint = $endpoint; error = $report.error; token = $token }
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
      Test-RegistryUnchanged $State "after-$name" "$name writes no registry value" (Get-RegistryReference $State) (Save-RegistrySnapshot $State "after-$name" -Quiet)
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

# ---------------------------------------------------------------- standard user

function Get-Administrators {
  try { return @(Get-LocalGroupMember -SID 'S-1-5-32-544' -ErrorAction Stop | ForEach-Object { "$($_.Name) ($($_.SID.Value))" }) }
  catch { return @(net localgroup Administrators | Select-Object -Skip 6 | Where-Object { $_ -and $_ -notmatch '^The command completed' }) }
}

function Test-InAdministrators([string[]]$Members) {
  return @($Members | Where-Object { $_ -match "\($([regex]::Escape($Account.sid))\)" -or $_ -match "(^|\\)$([regex]::Escape($Account.name))(\s|$)" }).Count -gt 0
}

# Creates the local standard user (Users only) and keeps its profile hive loaded for the whole job
# with a long-running process started as that user. Every later install, launch and uninstall runs
# as this user through Start-AccountProcess.
function Invoke-StandardUser($State) {
  if (-not $StandardUser) { throw 'FIRST_START_STANDARD_USER is not set' }
  if (Get-LocalUser -Name $StandardUser -ErrorAction SilentlyContinue) { throw "The local user $StandardUser already exists: not a clean runner" }
  $bytes = [byte[]]::new(24)
  [System.Security.Cryptography.RandomNumberGenerator]::Fill($bytes)
  $secure = ConvertTo-SecureString ([Convert]::ToBase64String($bytes) + 'aA1!') -AsPlainText -Force
  $user = New-LocalUser -Name $StandardUser -Password $secure -PasswordNeverExpires -AccountNeverExpires -Description 'Clipboar CI standard user'
  $sid = $user.SID.Value
  try { Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $sid -ErrorAction Stop } catch { Write-Host "Users membership: $($_.Exception.Message)" }
  # The password exists only DPAPI-protected for this runner account, in the job's state file.
  $State.account = @{ name = $StandardUser; sid = $sid; protectedPassword = (ConvertFrom-SecureString $secure) }
  $script:Account = Get-Account $State
  $installerDir = (Resolve-Path $InstallerDir).Path
  icacls $installerDir /grant "$($StandardUser):(OI)(CI)RX" /T /Q | Out-Host
  if ($LASTEXITCODE -ne 0) { throw "icacls on $installerDir failed ($LASTEXITCODE)" }
  $keepAlive = Start-AccountProcess -FilePath "$env:SystemRoot\System32\PING.EXE" -ArgumentList '-n', '86400', '127.0.0.1' -WorkingDirectory "$env:SystemRoot\System32" `
    -StdOut (Join-Path $Logs 'keep-alive.stdout.txt') -StdErr (Join-Path $Logs 'keep-alive.stderr.txt')
  $timer = [System.Diagnostics.Stopwatch]::StartNew()
  do {
    Start-Sleep -Milliseconds 500
    $userProfile = Get-CimInstance Win32_UserProfile -Filter "SID='$sid'" -ErrorAction SilentlyContinue
    # Without a Winlogon logon there is no Volatile Environment key: the hive itself is the signal.
    $loaded = $userProfile -and $userProfile.Loaded -and (Test-Path "Registry::HKEY_USERS\$sid\Software")
  } while (-not $loaded -and -not $keepAlive.HasExited -and $timer.Elapsed.TotalSeconds -lt 60)
  if ($keepAlive.HasExited) { throw "The keep-alive process of $StandardUser exited with $($keepAlive.ExitCode)" }
  if (-not $loaded) { throw "The profile of $StandardUser was not created and loaded within 60 s (Win32_UserProfile: $(if ($userProfile) { "$($userProfile.LocalPath), loaded $($userProfile.Loaded)" } else { 'none' }); HKU\$sid present: $(Test-Path "Registry::HKEY_USERS\$sid"))" }
  Write-Host "Profile $($userProfile.LocalPath) created and its hive loaded $([math]::Round($timer.Elapsed.TotalSeconds, 1)) s after the keep-alive start"
  $volatile = Get-ItemProperty "Registry::HKEY_USERS\$sid\Volatile Environment" -ErrorAction SilentlyContinue
  $State.account.profile = $userProfile.LocalPath
  $State.account.localAppData = if ($volatile -and $volatile.PSObject.Properties['LOCALAPPDATA']) { $volatile.LOCALAPPDATA } else { Join-Path $userProfile.LocalPath 'AppData\Local' }
  $State.account.appData = if ($volatile -and $volatile.PSObject.Properties['APPDATA']) { $volatile.APPDATA } else { Join-Path $userProfile.LocalPath 'AppData\Roaming' }
  $State.account.keepAlivePid = $keepAlive.Id
  $script:Account = Get-Account $State
  $script:UserData = Join-Path $Account.appData $ProductName
  Add-NativeType
  $token = [FirstStartNative]::Token($keepAlive.Id)
  $administrators = @(Get-Administrators)
  $groups = @(Get-LocalGroup | Where-Object { @(try { Get-LocalGroupMember -Group $_ -ErrorAction Stop } catch { @() }) | Where-Object { $_.SID.Value -eq $sid } } | ForEach-Object Name)
  $State.account.token = $token
  $State.account.administrators = $administrators
  $State.account.groups = $groups
  $State.account.inAdministrators = Test-InAdministrators $administrators
  $session = (Get-Process -Id $keepAlive.Id).SessionId
  $State.account.session = "CreateProcessWithLogonW (LOGON_WITH_PROFILE, the user's own profile environment) from the runner's elevated shell, into session $session (the runner's interactive console session) on winsta0\default"
  Write-Host "Standard user $StandardUser ($sid): profile $($userProfile.LocalPath), LOCALAPPDATA $($State.account.localAppData), APPDATA $($State.account.appData)"
  Write-Host "Local groups of $($StandardUser): $($groups -join ', '); Administrators: $($administrators -join ', ')"
  Write-Host "Token of the keep-alive process $($keepAlive.Id): $(ConvertTo-Json -InputObject $token -Depth 4)"
  if ($State.account.inAdministrators -or $token.administratorsEnabled -or $token.elevated -or [int]$token.integrityRid -gt 0x2000) { Fail "$StandardUser is not a standard user: Administrators $($administrators -join ', '); token elevated $($token.elevated), integrity $($token.integrity)" }
  Add-Summary @(
    '#### Standard user', '',
    "- Account: local user ``$StandardUser`` ($sid), created by this job; local groups: $($groups -join ', '); Administrators: $($administrators -join ', ')",
    "- Session: every install, app start and uninstall is started $($State.account.session). Token (keep-alive process): $($token.user), $($token.integrity) integrity, elevated $($token.elevated), elevation type $($token.elevationType), restricted $($token.restricted), Administrators enabled $($token.administratorsEnabled)",
    "- Limits: the user has no Winlogon logon of its own (no explorer shell, no Run-key autostart at logon, no fast user switching); desktop, window station and clipboard are shared with the runner's account; nobody could answer a UAC prompt (none may appear: a consent.exe fails the job). The profile hive stays loaded through a ``PING.EXE`` process run as the user.", '')
}

# Global object-access SACL for the standard user: every file and registry write it makes (and every
# denied attempt) is logged as Security 4663/4657/4656. Also creates the write canary targets: a
# folder and an HKLM key outside the profile that the user may write.
function Enable-WriteAudit($State) {
  foreach ($subcategory in @('{0CCE921D-69AE-11D9-BED3-505054503030}', '{0CCE921E-69AE-11D9-BED3-505054503030}')) {
    auditpol /set /subcategory:$subcategory /success:enable /failure:enable | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "auditpol /set $subcategory failed ($LASTEXITCODE)" }
  }
  foreach ($type in @(@('File', 'FW'), @('Key', 'KW'))) {
    auditpol /resourceSACL /set /type:$($type[0]) /user:$($Account.name) /success /failure /access:$($type[1]) | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "auditpol /resourceSACL /type:$($type[0]) failed ($LASTEXITCODE)" }
    auditpol /resourceSACL /type:$($type[0]) /view | Out-Host
  }
  $dir = Join-Path $env:SystemDrive 'first-start-write-canary'
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  icacls $dir /grant "$($Account.name):(OI)(CI)M" /Q | Out-Host
  $key = 'HKLM:\SOFTWARE\FirstStartWriteCanary'
  New-Item -Path $key -Force | Out-Null
  $acl = Get-Acl $key
  $acl.AddAccessRule([System.Security.AccessControl.RegistryAccessRule]::new([System.Security.Principal.SecurityIdentifier]::new($Account.sid), 'FullControl', 'Allow'))
  Set-Acl -Path $key -AclObject $acl
  $State.writeAuditSetup = @{ dir = $dir; key = '\REGISTRY\MACHINE\SOFTWARE\FirstStartWriteCanary'; regKey = 'HKLM\SOFTWARE\FirstStartWriteCanary' }
}

# Positive control for the write audit: the user writes a file and a registry value outside its
# profile, where it is allowed to; write-audit must find both.
function Invoke-WriteCanary($State, [string]$Label) {
  $setup = $State.writeAuditSetup
  $name = $Label -replace '[^A-Za-z0-9-]', '-'
  $logs = @{ StdOut = (Join-Path $Logs "write-canary-$name.stdout.txt"); StdErr = (Join-Path $Logs "write-canary-$name.stderr.txt") }
  $file = Start-AccountProcess -FilePath "$env:SystemRoot\System32\Robocopy.exe" -ArgumentList "`"$env:SystemRoot\System32`"", "`"$($setup.dir)\$name`"", 'whoami.exe', '/NP', '/NJH' -WorkingDirectory "$env:SystemRoot\System32" @logs
  $null = $file.WaitForExit(60000)
  $registry = Start-AccountProcess -FilePath "$env:SystemRoot\System32\reg.exe" -ArgumentList 'add', $setup.regKey, '/v', $name, '/d', '1', '/f' -WorkingDirectory "$env:SystemRoot\System32" @logs
  $null = $registry.WaitForExit(60000)
  $canary = @{ label = $Label; name = $name; file = "$($setup.dir)\$name"; fileExit = $file.ExitCode; value = $name; registryExit = $registry.ExitCode }
  Write-Host "Write canary '$Label': Robocopy exit $($file.ExitCode) (1 = copied), reg add exit $($registry.ExitCode); file exists: $(Test-Path "$($setup.dir)\$name\whoami.exe")"
  $State.writeCanaries = @(if ($State.writeCanaries) { $State.writeCanaries }) + @($canary)
}

# Screen pixels of a rectangle (clipped to the virtual screen), layered windows included.
function Get-ScreenRegion([int]$Left, [int]$Top, [int]$Width, [int]$Height, [string]$Name) {
  Add-Type -AssemblyName System.Windows.Forms, System.Drawing
  $screen = [System.Windows.Forms.SystemInformation]::VirtualScreen
  $x0 = [math]::Max($Left, $screen.Left); $y0 = [math]::Max($Top, $screen.Top)
  $x1 = [math]::Min($Left + $Width, $screen.Right); $y1 = [math]::Min($Top + $Height, $screen.Bottom)
  if ($x1 -le $x0 -or $y1 -le $y0) { return @{ rect = 'outside the screen'; sha256 = $null } }
  $width = $x1 - $x0; $height = $y1 - $y0
  Add-NativeType
  $pixels = [FirstStartNative]::ScreenPixels($x0, $y0, $width, $height)
  $bitmap = [System.Drawing.Bitmap]::new($width, $height, [System.Drawing.Imaging.PixelFormat]::Format32bppRgb)
  $data = $bitmap.LockBits([System.Drawing.Rectangle]::new(0, 0, $width, $height), [System.Drawing.Imaging.ImageLockMode]::WriteOnly, $bitmap.PixelFormat)
  [System.Runtime.InteropServices.Marshal]::Copy($pixels, 0, $data.Scan0, $pixels.Length)
  $bitmap.UnlockBits($data)
  $bitmap.Save((Join-Path $Shots "$Name.png"), [System.Drawing.Imaging.ImageFormat]::Png)
  $bitmap.Dispose()
  $hash = [Convert]::ToHexString([System.Security.Cryptography.SHA256]::HashData($pixels))
  return @{ rect = "$x0,$y0 $($width)x$height"; sha256 = $hash }
}

# Windows of the app tree while it runs: every top-level and message-only window, and for the
# single-instance window clipboard-manager-siw its styles, size, hit testing and screen pixels.
function Get-AppWindows($Launch) {
  Add-NativeType
  $pids = [int[]]@(Get-Tree $Launch.pid | ForEach-Object { [int]$_.ProcessId })
  $windows = @([FirstStartNative]::Windows($pids) | ForEach-Object { $row = [ordered]@{}; foreach ($k in $_.Keys) { $row[$k] = $_[$k] }; $row })
  Open-Group "Windows of the app tree ($($windows.Count))"
  Write-Table ($windows | ForEach-Object { [pscustomobject]$_ } | Select-Object hwnd, where, pid, title, className, style, exStyle, rect, visible, cloaked, owner, toolWindow, appWindow, layered, layeredAlpha, inScreenArea, taskbarOrAltTab)
  Close-Group
  $siw = @($windows | Where-Object { $_.title -eq 'clipboard-manager-siw' })
  $rows = @(foreach ($window in $siw) {
      $center = [FirstStartNative]::WindowAt([int]$window.left + [int]($window.width / 2), [int]$window.top + [int]($window.height / 2))
      $window.windowAtCenter = "$($center.hwnd) $($center.className) '$($center.title)' pid $($center.pid)"
      $window.hitByPoint = $center.hwnd -eq $window.hwnd
      $window.pixelsRunning = Get-ScreenRegion $window.left $window.top ([math]::Max(1, [int]$window.width)) ([math]::Max(1, [int]$window.height)) "siw-$($window.hwnd)-running"
      $window
    })
  # Best effort: the taskbar's buttons through UI Automation (Shell_TrayWnd); not every image exposes them.
  $taskbarButtons = $null
  try {
    Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
    $root = [System.Windows.Automation.AutomationElement]::RootElement
    $tray = $root.FindFirst([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ClassNameProperty, 'Shell_TrayWnd'))
    if ($tray) {
      $buttons = $tray.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button))
      $taskbarButtons = @(foreach ($button in $buttons) { $button.Current.Name })
    }
  } catch { Write-Host "Taskbar buttons through UI Automation: $($_.Exception.Message)" }
  Write-Host "Taskbar buttons (UI Automation): $(if ($null -eq $taskbarButtons) { 'not readable' } else { "$($taskbarButtons.Count): $($taskbarButtons -join ' | ')" })"
  return @{ all = $windows; siw = $rows; taskbarButtons = $taskbarButtons }
}

# Verdict on clipboard-manager-siw once the app tree is gone: the pixels under it unchanged (it was
# never drawn), hit testing passes through it, and the shell lists it neither on the taskbar nor in
# Alt+Tab (WS_EX_TOOLWINDOW without WS_EX_APPWINDOW; visible unowned windows are listed otherwise).
function Complete-AppWindows($Report) {
  $results = @(foreach ($window in @($Report.siw)) {
      $after = Get-ScreenRegion $window.left $window.top ([math]::Max(1, [int]$window.width)) ([math]::Max(1, [int]$window.height)) "siw-$($window.hwnd)-after-stop"
      $window.pixelsAfterStop = $after
      $window.samePixels = [bool]$window.pixelsRunning.sha256 -and $window.pixelsRunning.sha256 -eq $after.sha256
      $window.notOnScreen = $window.samePixels -and -not $window.hitByPoint
      $window.notListed = -not $window.taskbarOrAltTab -and $window.toolWindow -and -not $window.appWindow
      $window.onTaskbarByUia = $null -ne $Report.taskbarButtons -and @($Report.taskbarButtons | Where-Object { $_ -match 'clipboard-manager-siw' }).Count -gt 0
      $window
    })
  $Report.siw = $results
  $Report.ok = $results.Count -gt 0 -and @($results | Where-Object { -not ($_.notOnScreen -and $_.notListed -and -not $_.onTaskbarByUia) }).Count -eq 0
  $Report.listedAppWindows = @($Report.all | Where-Object { $_.taskbarOrAltTab } | ForEach-Object { "$($_.hwnd) $($_.className) '$($_.title)'" })
  $Report.text = if ($results.Count -eq 0) { 'no window titled clipboard-manager-siw in the app tree: nothing to check' } else {
    @($results | ForEach-Object { "$($_.hwnd) class $($_.className): style $($_.style), exStyle $($_.exStyle) (tool window $($_.toolWindow), app window $($_.appWindow), no-activate $($_.noActivate), layered $($_.layered), transparent $($_.transparent)), rect $($_.rect), visible $($_.visible), owner $($_.owner), cloaked $($_.cloaked), layered attributes $($_.layeredAlpha); SHA-256 of the pixels under it running / after stop $($_.pixelsRunning.sha256) / $($_.pixelsAfterStop.sha256) (same: $($_.samePixels)); window at its centre: $($_.windowAtCenter); taskbar/Alt+Tab by shell rule: $($_.taskbarOrAltTab)" }) -join '; ' }
  Write-Host "clipboard-manager-siw: $($Report.text); other app windows listed on the taskbar/Alt+Tab: $(if ($Report.listedAppWindows.Count) { $Report.listedAppWindows -join ', ' } else { 'none' })"
  if (-not $Report.ok) { Fail "Window clipboard-manager-siw: $($Report.text)" }
  return $Report
}

# Standard user: one more start (the second, no host registration) to ready + 30 s; the app's token
# and its windows are read while it runs.
function Invoke-SecondStart($State) {
  if (-not $Account.standard) { throw 'second-start runs for the standard user only' }
  if (-not $State.profileReady) { throw 'No profile was created by the first start: the launch would stop in the first-run window' }
  Invoke-AuditCanary $State 'second-start: start'
  $launch = Start-App $State 'second-start'
  $ready = $false; $readyMs = $null; $token = $null; $windows = $null; $failure = $null
  try {
    $readyMs = Wait-Ready $launch
    Write-Host "Second start ready in $readyMs ms (pipe $((Get-AppPipes) -join ', '))"
    Wait-UntilIdle $launch
    $token = Get-TokenEvidence $launch.pid
    $windows = Get-AppWindows $launch
    Save-Screenshot 'second-start-idle'
    $ready = $true
  } catch {
    $failure = $_.Exception.Message
    Save-Screenshot 'second-start-failed'
    Fail "Second start: $failure"
  }
  $endMs = Get-LaunchEndMs $launch
  $stop = Stop-AppTree $launch.pid
  Start-Sleep -Milliseconds 500
  if ($windows) { $windows = Complete-AppWindows $windows }
  $log = Show-AppLog $launch.stderr
  Add-Launch $State $launch $endMs @{ kind = 'second-start'; ready = $ready; stderr = $log }
  Invoke-AuditCanary $State 'second-start: end'
  Test-RegistryUnchanged $State 'after-second-start' 'the second start writes no registry value' (Get-RegistryReference $State) (Save-RegistrySnapshot $State 'after-second-start' -Quiet)
  $State.secondStart = @{ ready = $ready; readyMs = $readyMs; error = $failure; stop = $stop; stderr = $log; token = $token; windows = $windows }
  Add-Summary @(
    '#### Second start (standard user)', '',
    "- Ready signal: $(if ($ready) { "$readyMs ms after process start, alive $IdleSeconds s later" } else { "**not reached**: $failure" }); app stderr: ``$(if ($log) { $log -replace '\s+', ' ' } else { 'empty' })``",
    "- App token: $(if ($token) { "$($token.app.user), $($token.app.integrity) integrity, elevated $($token.app.elevated), elevation type $($token.app.elevationType), Administrators enabled $($token.app.administratorsEnabled), session $($token.app.sessionId)" } else { 'not read' })",
    "- clipboard-manager-siw: $(if ($windows) { $windows.text } else { 'not inspected' })", '')
}

# Install, app trees and uninstall ran as the standard user without elevation, and no UAC prompt
# (consent.exe) appeared. From the 4688 events: account, token elevation type, integrity label.
function Test-AccountProcesses($State, $Creations, $Trees) {
  $profilePrefix = $Account.profile.TrimEnd('\') + '\'
  $installer = (Get-Installer).FullName
  # 4688 names images on other drives by device path (\Device\HarddiskVolumeN\a\...).
  $rows = @(foreach ($creation in $Creations) {
      $role = if ($Trees.owner.ContainsKey($creation.key)) { "app ($($Trees.owner[$creation.key]))" }
      elseif ($creation.image -ieq $installer -or ("$($creation.image)" -like '\Device\HarddiskVolume*' -and "$($creation.image)".EndsWith($installer.Substring(2), [StringComparison]::OrdinalIgnoreCase))) { 'installer' }
      elseif ("$($creation.image)".StartsWith($profilePrefix, [StringComparison]::OrdinalIgnoreCase)) { 'program in the profile (uninstaller, its copy, clean-up)' }
      else { $null }
      if ($role) {
        [pscustomobject]@{ role = $role; pid = $creation.pid; image = $creation.image; userName = $creation.userName; elevation = $creation.elevation; label = $creation.label
          ok = ($creation.userName -ieq $Account.name -and $creation.elevation -ne '%%1937' -and $creation.label -in @('S-1-16-8192', 'S-1-16-4096', 'S-1-16-0')) }
      }
    })
  $bad = @($rows | Where-Object { -not $_.ok })
  $consent = @($Creations | Where-Object { (Get-ImageName $_.image) -eq 'consent.exe' })
  $administrators = @(Get-Administrators)
  $result = @{ processes = $rows.Count; installer = @($rows | Where-Object role -eq 'installer').Count
    uninstaller = @($rows | Where-Object { (Get-ImageName $_.image) -eq 'uninstall.exe' }).Count
    appRoots = $Trees.roots.Count
    byToken = @($rows | Group-Object { "$($_.userName) $($_.elevation) $($_.label)" } | ForEach-Object { "$($_.Name) ×$($_.Count)" })
    bad = @($bad | ForEach-Object { "$($_.role): $($_.image) as $($_.userName), elevation $($_.elevation), label $($_.label)" })
    consent = @($consent | ForEach-Object { "$($_.image) ($($_.commandLine))" })
    administrators = $administrators; inAdministrators = (Test-InAdministrators $administrators) }
  Open-Group "Processes of the install, the app launches and the uninstall, by account and token ($($rows.Count))"
  Write-Table ($rows | Select-Object role, pid, image, userName, elevation, label, ok)
  Close-Group
  Write-Host "By account, elevation type (%%1936 default, %%1937 full, %%1938 limited) and integrity label: $($result.byToken -join ', '); consent.exe: $($consent.Count); Administrators now: $($administrators -join ', ')"
  if ($bad.Count) { Fail "Processes not run as $($Account.name) without elevation: $($result.bad -join '; ')" }
  if ($consent.Count) { Fail "A UAC prompt (consent.exe) appeared: $($result.consent -join '; ')" }
  if ($result.inAdministrators) { Fail "$($Account.name) is in Administrators: $($administrators -join ', ')" }
  if ($result.installer -eq 0 -or $result.uninstaller -eq 0) { Fail "Install or uninstall processes missing from 4688 (installer $($result.installer), uninstall.exe $($result.uninstaller))" }
  return $result
}

# Every file and registry write by the standard user since audit setup (Security 4663 with a write
# access, 4657) must be in its profile or its HKCU; any denied access fails too.
function Invoke-WriteAudit($State) {
  if (-not $Account.standard) { throw 'write-audit runs for the standard user only' }
  if (-not $State.writeAuditSetup) { throw 'Write auditing was not set up' }
  $setup = $State.writeAuditSetup
  Invoke-WriteCanary $State 'write-audit'
  Start-Sleep -Seconds 3
  foreach ($type in @('File', 'Key')) { auditpol /resourceSACL /type:$type /view | Out-Host }
  $since = [DateTimeOffset]::FromUnixTimeMilliseconds([int64]$State.auditStartMs - 2000).UtcDateTime.ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
  $userFilter = "EventData[Data[@Name='SubjectUserSid']='$($Account.sid)']"
  $timer = [System.Diagnostics.Stopwatch]::StartNew()
  $events = @(Get-WinEvent -LogName Security -FilterXPath "*[System[(EventID=4663 or EventID=4657) and TimeCreated[@SystemTime>='$since']] and $userFilter]" -ErrorAction SilentlyContinue)
  $denied = @(Get-WinEvent -LogName Security -FilterXPath "*[System[(EventID=4656 or EventID=4663) and band(Keywords,4503599627370496) and TimeCreated[@SystemTime>='$since']] and $userFilter]" -ErrorAction SilentlyContinue)
  $writeAccess = '%%4417|%%4418|%%4420|%%4422|%%4424|%%1537|%%1539|%%1540|%%4433|%%4434|%%4437'
  $userProfile = $Account.profile.TrimEnd('\')
  $hive = "\REGISTRY\USER\$($Account.sid)"
  $webViewKey = '\REGISTRY\MACHINE\SOFTWARE\Wow6432Node\Microsoft\EdgeUpdate\ClientStateMedium\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
  $webViewDirs = @(@(${env:ProgramFiles(x86)}, $env:ProgramFiles) | Where-Object { $_ } | ForEach-Object { Join-Path $_ 'Microsoft\EdgeWebView\Application\' })
  $rows = [System.Collections.Generic.List[object]]::new()
  foreach ($event in $events) {
    $data = @{}
    foreach ($node in ([xml]$event.ToXml()).Event.EventData.Data) { $data[$node.Name] = $node.InnerText }
    if ($event.Id -eq 4663 -and "$($data['AccessList'])" -notmatch $writeAccess) { continue }
    $object = "$($data['ObjectName'])"
    $process = "$($data['ProcessName'])"
    $rule = if (-not $object -or $object -eq '-') { 'unnamed object' }
    elseif ($object -ieq $userProfile -or $object.StartsWith("$userProfile\", [StringComparison]::OrdinalIgnoreCase)) { 'profile' }
    elseif ($object -ieq $hive -or $object.StartsWith("$hive\", [StringComparison]::OrdinalIgnoreCase) -or $object.StartsWith("$($hive)_Classes", [StringComparison]::OrdinalIgnoreCase)) { 'HKCU' }
    elseif ($object.StartsWith('\Device\', [StringComparison]::OrdinalIgnoreCase) -and -not $object.StartsWith('\Device\HarddiskVolume', [StringComparison]::OrdinalIgnoreCase)) { 'device object (console, pipe)' }
    elseif ($object.StartsWith("$($setup.dir)\", [StringComparison]::OrdinalIgnoreCase) -or $object -ieq $setup.dir -or $object -ieq $setup.key) { 'positive control' }
    elseif ($object -ieq $webViewKey -and (Get-ImageName $process) -eq 'msedgewebview2.exe' -and @($webViewDirs | Where-Object { $process.StartsWith($_, [StringComparison]::OrdinalIgnoreCase) }).Count) { 'WebView2 runtime usage state (ClientStateMedium, SetValue granted to INTERACTIVE)' }
    else { 'OUTSIDE' }
    $rows.Add([pscustomobject]@{ recordId = $event.RecordId; time = $event.TimeCreated.ToString('HH:mm:ss.fff'); id = $event.Id; rule = $rule; type = $data['ObjectType']; object = $object
        value = $data['ObjectValueName']; access = ("$($data['AccessList'])" -replace '\s+', ' ').Trim(); process = $process })
  }
  $rows = $rows.ToArray()
  $rows | Export-Csv -NoTypeInformation -Path (Join-Path $Logs 'standard-user-writes.csv')
  $outside = @($rows | Where-Object rule -eq 'OUTSIDE')
  $deniedRows = @($denied | ForEach-Object {
      $data = @{}
      foreach ($node in ([xml]$_.ToXml()).Event.EventData.Data) { $data[$node.Name] = $node.InnerText }
      "$($_.Id) $($data['ObjectType']) $($data['ObjectName']) by $($data['ProcessName']) ($(("$($data['AccessList'])" -replace '\s+', ' ').Trim()))"
    })
  $canaries = @(foreach ($canary in @($State.writeCanaries)) {
      $fileSeen = @($rows | Where-Object { $_.rule -eq 'positive control' -and $_.object.StartsWith($canary.file, [StringComparison]::OrdinalIgnoreCase) }).Count -gt 0
      $valueSeen = @($rows | Where-Object { $_.rule -eq 'positive control' -and $_.object -ieq $setup.key -and $_.value -eq $canary.value }).Count -gt 0
      [pscustomobject]@{ label = $canary.label; fileExit = $canary.fileExit; registryExit = $canary.registryExit; fileSeen = $fileSeen; valueSeen = $valueSeen }
    })
  $missing = @($canaries | Where-Object { -not ($_.fileSeen -and $_.valueSeen) })
  $byRule = @($rows | Group-Object rule | Sort-Object Count -Descending | ForEach-Object { "$($_.Name) ×$($_.Count)" })
  Write-Host "Write events of $($Account.name) since audit setup: $($events.Count) read in $([math]::Round($timer.Elapsed.TotalSeconds, 1)) s, $($rows.Count) writes ($($byRule -join ', ')); denied: $($deniedRows.Count)"
  Open-Group 'Writes by process and place'
  Write-Table ($rows | Group-Object rule, process, type | Sort-Object Count -Descending | Select-Object Count, Name)
  Close-Group
  Write-Table ($rows | Where-Object { $_.rule -notin @('profile', 'HKCU') } | Select-Object time, id, rule, type, object, value, access, process)
  Write-Table $canaries
  if ($rows | Where-Object rule -like 'WebView2*') {
    Write-Host "ACL of HKLM\SOFTWARE\Wow6432Node\Microsoft\EdgeUpdate\ClientStateMedium\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}:"
    (Get-Acl 'HKLM:\SOFTWARE\Wow6432Node\Microsoft\EdgeUpdate\ClientStateMedium\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}').Access | Format-Table IdentityReference, RegistryRights, AccessControlType, IsInherited | Out-String -Width 300 | Write-Host
  }
  if ($canaries.Count -lt 2 -or $missing.Count) { Fail "Write audit positive control: the user's writes outside its profile were not all logged ($(@($canaries | ForEach-Object { "$($_.label): file $($_.fileSeen), value $($_.valueSeen)" }) -join '; '))" }
  if ($outside.Count) { Fail "Writes by $($Account.name) outside its profile and HKCU: $(@($outside | Group-Object process, object | ForEach-Object { "$($_.Name) ×$($_.Count)" }) -join '; ')" }
  if ($deniedRows.Count) { Fail "Accesses denied to $($Account.name): $($deniedRows -join '; ')" }
  $State.writeAudit = @{ events = $events.Count; writes = $rows.Count; byRule = $byRule; denied = $deniedRows
    outside = @($outside | Group-Object process, object | ForEach-Object { "$($_.Name) ×$($_.Count)" })
    canaries = @($canaries | ForEach-Object { "$($_.label): file $($_.fileSeen), value $($_.valueSeen)" })
    ok = ($canaries.Count -ge 2 -and $missing.Count -eq 0 -and $outside.Count -eq 0 -and $deniedRows.Count -eq 0) }
  Add-Summary @(
    '#### Writes by the standard user', '',
    "Method: global object-access SACL (``auditpol /resourceSACL``) for ``$($Account.name)`` on every file (write data, append, write attributes and extended attributes, delete) and every registry key (set value, create subkey, delete), success and failure, from audit setup (before the install) to this phase (after the uninstall); Security 4663/4657 filtered by the user's SID. Positive controls: the user copies a file into ``$($setup.dir)`` and sets a value under ``$($setup.regKey)`` (both granted to it) at audit setup and here; each must be logged.", '',
    "- Writes: $($rows.Count) ($($byRule -join ', '))",
    "- Outside the profile and HKCU: **$(if ($outside.Count) { $State.writeAudit.outside -join '; ' } else { 'none' })**; denied accesses: **$(if ($deniedRows.Count) { $deniedRows -join '; ' } else { 'none' })**",
    "- Positive controls: $($State.writeAudit.canaries -join '; ')", '')
}

function Set-StandardUserCriteria($State) {
  $account = $State.account
  $audit = $State.accountAudit
  $tokens = @(foreach ($pair in @(@('first start', $State.firstStart), @('second start', $State.secondStart))) {
      $app = if ($pair[1] -and $pair[1].token) { $pair[1].token.app } else { $null }
      [pscustomobject]@{ start = $pair[0]
        ok = [bool]($app -and $app.userSid -eq $account.sid -and -not $app.elevated -and $app.elevationType -ne 'Full' -and [int]$app.integrityRid -le 0x2000 -and -not $app.administratorsEnabled)
        text = $(if ($app) { "$($pair[0]): $($app.user), $($app.integrity), elevated $($app.elevated), type $($app.elevationType), Administrators enabled $($app.administratorsEnabled)" } else { "$($pair[0]): no token read" }) }
    })
  $c8 = $account -and -not $account.inAdministrators -and $audit -and -not $audit.inAdministrators -and @($audit.bad).Count -eq 0 -and @($audit.consent).Count -eq 0 -and
  $audit.installer -gt 0 -and $audit.uninstaller -gt 0 -and @($tokens | Where-Object { -not $_.ok }).Count -eq 0
  Set-Criterion $State '8' $(if ($c8) { 'pass' } else { 'fail' }) $(if ($account -and $audit) { "``$($account.name)`` in Administrators: $($audit.inAdministrators) (members: $(@($audit.administrators) -join ', ')); $($audit.processes) install/app/uninstall processes by 4688 token: $(@($audit.byToken) -join ', '); not the user or elevated: $(if (@($audit.bad).Count) { $audit.bad -join '; ' } else { 'none' }); consent.exe: $(@($audit.consent).Count); $(@($tokens | ForEach-Object text) -join '; '); session: $($account.session)" } else { 'not run' })
  $writes = $State.writeAudit
  Set-Criterion $State '9' $(if ($writes -and $writes.ok) { 'pass' } else { 'fail' }) $(if ($writes) { "$($writes.writes) writes ($(@($writes.byRule) -join ', ')); outside profile/HKCU: $(if (@($writes.outside).Count) { $writes.outside -join '; ' } else { 'none' }); denied: $(@($writes.denied).Count); positive controls: $(@($writes.canaries) -join '; ')" } else { 'not run' })
  $windows = if ($State.secondStart) { $State.secondStart.windows } else { $null }
  Set-Criterion $State '10' $(if ($windows -and $windows.ok) { 'pass' } else { 'fail' }) $(if ($windows) { $windows.text } else { 'not inspected' })
}

# One start with the Firefox host key denied to everyone (query value, set value, create subkey):
# the app cannot read its registration (read error), probes its host, cannot write the key (write
# error), must log the failure without values that name the user, and must go on to ready.
function Invoke-RegistryErrors($State) {
  if ($Account.standard) { throw 'registry-errors runs for the runner''s account only: denying the key needs administrator rights' }
  if (-not $State.profileReady) { throw 'No profile was created by the first start: the launch would stop in the first-run window' }
  $registry = Get-RegistryState $State
  if (-not $registry.reference) { throw 'No registry snapshot after the first start' }
  $before = Save-RegistrySnapshot $State 'before-registry-errors' -Quiet
  Test-RegistryUnchanged $State 'before-registry-errors' 'nothing wrote the registry since the last start' (Get-RegistryReference $State) $before
  $path = $HostKeys.firefox
  $result = [ordered]@{ key = "HKCU\$path"; ready = $false }
  Invoke-AuditCanary $State 'registry-errors: start'
  Set-RegistryKeyDenied $path $true
  try {
    # Positive control: with the ACE in place this elevated harness can neither read nor write it.
    $result.harnessRead = 'allowed'
    try { $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($path); if ($key) { $null = $key.GetValue(''); $key.Dispose() } }
    catch { $result.harnessRead = "denied ($($_.Exception.Message))" }
    $result.harnessWrite = 'allowed'
    try { $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($path, $true); if ($key) { $key.Dispose() } }
    catch { $result.harnessWrite = "denied ($($_.Exception.Message))" }
    Write-Host "Deny ACE on HKCU\$($path): harness read $($result.harnessRead), write $($result.harnessWrite)"
    $launch = Start-App $State 'registry-denied'
    try {
      $result.readyMs = [int64](Wait-Ready $launch)
      Wait-UntilIdle $launch
      $result.ready = $true
    } catch {
      $result.error = $_.Exception.Message
      Save-Screenshot 'registry-denied-failed'
    }
    $endMs = Get-LaunchEndMs $launch
    $result.stop = Stop-AppTree $launch.pid
    $result.stderr = Show-AppLog $launch.stderr
    Add-Launch $State $launch $endMs @{ kind = 'registry-denied'; ready = $result.ready }
  } finally {
    Set-RegistryKeyDenied $path $false
  }
  Invoke-AuditCanary $State 'registry-errors: end'
  $after = Save-RegistrySnapshot $State 'after-registry-errors'
  Test-RegistryUnchanged $State 'after-registry-errors' 'the access-denied start changes no registry value' $before $after -ValuesOnly
  $registry.reference = 'after-registry-errors'
  $lines = @("$($result.stderr)" -split "`r?`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ })
  $result.failureLines = @($lines | Where-Object { $_ -match '^NATIVE_HOST_REGISTRATION_FAILED:' })
  $result.identifying = @(@($env:USERNAME, $env:USERPROFILE, $env:LOCALAPPDATA, $env:APPDATA, $State.installDir, "$HostName.firefox.json") |
      Where-Object { $_ -and "$($result.stderr)".IndexOf($_, [StringComparison]::OrdinalIgnoreCase) -ge 0 })
  $controlOk = $result.harnessRead -like 'denied*' -and $result.harnessWrite -like 'denied*'
  if (-not $controlOk) { Fail "Deny ACE positive control: the harness could still read ($($result.harnessRead)) or write ($($result.harnessWrite)) HKCU\$path" }
  if (-not $result.ready) { Fail "With its host key denied the app did not run $IdleSeconds s past ready: $($result.error)" }
  if ($result.failureLines.Count -ne 1) { Fail "Expected one NATIVE_HOST_REGISTRATION_FAILED line on stderr, got: $(if ($result.stderr) { $result.stderr } else { '<empty>' })" }
  if ($result.identifying.Count) { Fail "The registry failure log names the user or the machine: $($result.identifying -join ', ')" }
  $result.ok = $controlOk -and $result.ready -and $result.failureLines.Count -eq 1 -and $result.identifying.Count -eq 0
  $State.registryErrors = $result
  Add-Summary @(
    '#### Registry errors at start', '',
    "- Deny ACE for Everyone (query value, set value, create subkey) on ``HKCU\$path``; harness read $($result.harnessRead), write $($result.harnessWrite)",
    "- App with the key denied: $(if ($result.ready) { "ready in $($result.readyMs) ms and alive $IdleSeconds s later" } else { "**not ready**: $($result.error)" })",
    "- App stderr: ``$(if ($result.stderr) { $result.stderr -replace '\s+', ' ' } else { 'empty' })``; user-identifying values in it: $(if ($result.identifying.Count) { "**$($result.identifying -join ', ')**" } else { 'none' })", '')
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

  # Allow-list for every process an app tree created, in log order (a host before its conhost).
  $kindOf = @{}
  foreach ($launch in $launches) { $kindOf[$launch.name] = $launch.kind }
  $webViewDirs = @(@(${env:ProgramFiles(x86)}, $env:ProgramFiles) | Where-Object { $_ } | ForEach-Object { Join-Path $_ 'Microsoft\EdgeWebView\Application\' })
  $hostImage = if ($State.installDir) { Join-Path $State.installDir 'native-host\clipboard-manager-host.exe' } else { '::none::' }
  $conhostImage = Join-Path $env:SystemRoot 'System32\conhost.exe'
  $allowedHosts = @{}
  $checked = @(foreach ($child in $descendants) {
      $kind = $kindOf[$child.launch]
      $rule = 'NOT ALLOWED'
      if ((Get-ImageName $child.image) -eq 'msedgewebview2.exe' -and @($webViewDirs | Where-Object { "$($child.image)".StartsWith($_, [StringComparison]::OrdinalIgnoreCase) }).Count) { $rule = 'WebView2 runtime' }
      elseif ($child.image -ieq $hostImage -and $kind -in $HostProbeLaunchKinds -and $child.parentKey -eq $trees.roots[$child.launch]) {
        $rule = "own clipboard-manager-host started by the app ($kind)"; $allowedHosts[$child.key] = $true
      } elseif ($child.image -ieq $conhostImage -and $child.parentKey -and $allowedHosts.ContainsKey($child.parentKey)) {
        $rule = 'conhost.exe of that clipboard-manager-host (console-subsystem program)'
      }
      [pscustomobject]@{ launch = $child.launch; kind = $kind; time = (& $fmt $child.timeMs); pid = $child.pid; parentPid = $child.parentPid
        image = $child.image; allowed = $rule; parentImage = $child.parentImage; commandLine = $child.commandLine }
    })
  $notAllowed = @($checked | Where-Object { $_.allowed -eq 'NOT ALLOWED' })
  $conhosts = @($checked | Where-Object { $_.allowed -like 'conhost.exe of*' })
  $allowedCounts = @($checked | Group-Object allowed | Sort-Object Count -Descending | ForEach-Object { "$($_.Name) ×$($_.Count)" })

  # Audit continuity inside each launch: any audit-policy change after setup fails (4719).
  $policyChanges = @(Get-AuditPolicyChanges ([int64]$State.auditStartMs) | Where-Object { $_.recordId -gt [int64]$State.auditPolicyRecordId })

  # The uninstall clean-up (the installed app with --cleanup-owned-registration) starts nothing.
  # Classified in log order by ancestry first: a process started by a clean-up is its child even
  # when its own command line is a clean-up invocation too.
  $appExe = if ($State.installDir) { Join-Path $State.installDir $AppExeName } else { '::none::' }
  $cleanupKeys = @{}
  $cleanups = [System.Collections.Generic.List[object]]::new()
  $cleanupChildren = [System.Collections.Generic.List[object]]::new()
  foreach ($creation in $creations) {
    if ($creation.parentKey -and $cleanupKeys.ContainsKey($creation.parentKey)) { $cleanupKeys[$creation.key] = $true; $cleanupChildren.Add($creation) }
    elseif ($creation.image -ieq $appExe -and "$($creation.commandLine)" -match '--cleanup-owned-registration') { $cleanupKeys[$creation.key] = $true; $cleanups.Add($creation) }
  }
  $cleanups = $cleanups.ToArray()
  $cleanupChildren = $cleanupChildren.ToArray()
  $cleanupRows = @($cleanups | ForEach-Object {
      [pscustomobject]@{ time = (& $fmt $_.timeMs); pid = $_.pid; commandLine = $_.commandLine
        chain = (@(Get-Ancestry $instances $_.key | ForEach-Object { "$([System.IO.Path]::GetFileName($_.image))#$($_.pid)" }) -join ' <- ') }
    })

  Open-Group "Processes created by the app trees, against the allow-list ($($checked.Count))"
  Write-Table ($checked | Select-Object launch, time, pid, parentPid, image, allowed, commandLine)
  Close-Group
  Open-Group "Banned images created during the launch windows or by an app tree, with their ancestry ($($attributed.Count))"
  Write-Table ($attributed | Select-Object time, pid, verdict, chain, commandLine)
  Close-Group
  Open-Group "Audit canaries ($($canaries.Count))"
  Write-Table $canaries
  Close-Group
  Open-Group "Audit-policy changes (4719) after audit setup ($($policyChanges.Count))"
  Write-Table ($policyChanges | Select-Object recordId, @{ n = 'time'; e = { & $fmt $_.timeMs } }, subject, subcategoryGuid, changes, message)
  Close-Group
  Open-Group "Uninstall clean-up processes ($($cleanups.Count)) and what they started ($($cleanupChildren.Count))"
  Write-Table $cleanupRows
  Write-Table ($cleanupChildren | Select-Object @{ n = 'time'; e = { & $fmt $_.timeMs } }, pid, parentPid, image, commandLine)
  Close-Group

  # Defender real-time protection on right before and at the end of every launch, and at the install.
  $realTimeProtectionOff = @(@($launches | Where-Object { -not ($_.realTimeProtection -and $_.realTimeProtection.atStart -and $_.realTimeProtection.atEnd) } | ForEach-Object name) +
    @(if (-not $State.installRealTimeProtection) { 'install' }))
  if ($Account.standard) { $State.accountAudit = Test-AccountProcesses $State $creations $trees }

  $images = @($descendants | Group-Object { [System.IO.Path]::GetFileName($_.image) } | Sort-Object Count -Descending | ForEach-Object { "$($_.Name) ×$($_.Count)" })
  $State.auditResult = @{ creations = $creations.Count; launches = $launches.Count; rootsSeen = $rootsSeen.Count
    allowed = $allowedCounts
    notAllowed = @($notAllowed | ForEach-Object { "$($_.launch): $($_.image) ($($_.commandLine)) started by $([System.IO.Path]::GetFileName($_.parentImage))#$($_.parentPid)" })
    conhosts = @($conhosts | ForEach-Object { "$($_.launch): conhost.exe#$($_.pid) of clipboard-manager-host.exe#$($_.parentPid)" })
    policyChanges = @($policyChanges | ForEach-Object { "record $($_.recordId) at $(& $fmt $_.timeMs) by $($_.subject): subcategory $($_.subcategoryGuid), $($_.changes)" })
    cleanups = $cleanups.Count; cleanupChildren = @($cleanupChildren | ForEach-Object { "$($_.image) ($($_.commandLine))" })
    descendants = $descendants.Count; images = $images
    violations = @($violations | ForEach-Object { "$($_.image) ($($_.commandLine)) [$($_.chain)]" })
    unattributed = @($unattributed | ForEach-Object { "$($_.image) ($($_.commandLine)) [$($_.chain)]" })
    machineWide = @($attributed | ForEach-Object { "$($_.verdict): $($_.chain)" })
    canaries = $canaries.Count; missingCanaries = @($missingCanaries | ForEach-Object label)
    shortWindows = @($shortWindows | ForEach-Object { "$($_.launch): $(if ($null -eq $_.secondsAfterReady) { 'never ready' } else { "$($_.secondsAfterReady) s" })" })
    minSecondsAfterReady = (@($windows | Where-Object { $null -ne $_.secondsAfterReady } | ForEach-Object secondsAfterReady) | Measure-Object -Minimum).Minimum
    realTimeProtectionOff = $realTimeProtectionOff }
  $result = $State.auditResult
  if ($rootsSeen.Count -ne $launches.Count) { Fail "Audit saw the creation of $($rootsSeen.Count) of $($launches.Count) app launches" }
  if (@($descendants | Where-Object { $_.image -like '*\msedgewebview2.exe' }).Count -eq 0) { Fail 'Audit attributed no WebView2 child to the app: descendant tracking is not working' }
  if ($notAllowed.Count) { Fail "Processes started by an app tree that are not on the allow-list (WebView2; on the first and the registry-error start the own clipboard-manager-host and its conhost.exe): $($result.notAllowed -join '; ')" }
  if ($policyChanges.Count) { Fail "The audit policy changed after audit setup (Security event 4719), so 4688 coverage of the launches is not proven: $($result.policyChanges -join '; ')" }
  if ($cleanups.Count -eq 0) { Fail 'The uninstall clean-up (--cleanup-owned-registration) is not in Security event 4688' }
  if ($cleanupChildren.Count) { Fail "The uninstall clean-up started processes: $($result.cleanupChildren -join '; ')" }
  if ($violations.Count) { Fail "The app started a shell or script host: $($result.violations -join '; ')" }
  if ($unattributed.Count) { Fail "A shell or script host outside the runner's process tree started while the app ran (possibly through a broker such as WMI, COM or the Task Scheduler): $($result.unattributed -join '; ')" }
  if ($canaries.Count -eq 0) { Fail 'No audit canary was recorded' }
  if ($missingCanaries.Count) { Fail "Audit canaries missing from Security event 4688 (auditing was not recording then): $($result.missingCanaries -join ', ')" }
  if ($shortWindows.Count) { Fail "Launches observed less than $IdleSeconds s after ready: $($result.shortWindows -join ', ')" }
  if ($realTimeProtectionOff.Count) { Fail "Defender real-time protection was off at the start or the end of: $($realTimeProtectionOff -join ', ')" }
  Add-Summary @(
    '#### Criterion 2: processes started by the app (allow-list), shells anywhere during start-up', '',
    "Method: Security event 4688 for every process creation since audit start ($($creations.Count) events), replayed in log order as process instances (pid + event record; a parent is the latest earlier instance of its pid, else the process snapshot taken when auditing started). Each of the $($launches.Count) app launches ($(@($launches | ForEach-Object name) -join ', ')) is followed from its root instance through every descendant until it is killed, at least $IdleSeconds s after ready. Allow-list: ``msedgewebview2.exe`` from the WebView2 runtime folder; on the first start and the registry-error start only, the installed ``native-host\clipboard-manager-host.exe`` started by the app itself, and a ``conhost.exe`` whose parent is that host. Anything else fails. Every powershell/pwsh/cmd/wscript/cscript created during a launch window is also attributed by ancestry: runner tree (Runner.Listener/Runner.Worker, this harness) = allowed, anything else (WMI, COM, scheduler, services) = fail. Audit continuity: $($canaries.Count) canary processes started by the harness at the start and end of each audited phase and after each launch must appear in the log, and no audit-policy change (4719) may occur after setup.",
    '',
    "- App launch creations seen in the audit: $($rootsSeen.Count) / $($launches.Count)",
    "- Observed after ready (ready → app killed or exited): minimum $($result.minSecondsAfterReady) s over $($windows.Count) launches; below $IdleSeconds s: $(if ($shortWindows.Count) { "**$($result.shortWindows -join ', ')**" } else { 'none' })",
    "- Processes created by the app trees: $($descendants.Count) ($($images -join ', ')); by allow-list rule: $($allowedCounts -join ', ')",
    "- Not on the allow-list: **$(if ($notAllowed.Count) { $result.notAllowed -join '; ' } else { 'none' })**",
    "- conhost.exe: $(if ($conhosts.Count) { "$($conhosts.Count), each the console of an allowed clipboard-manager-host.exe (a console-subsystem program; Windows creates its console host even with CREATE_NO_WINDOW): $($result.conhosts -join '; ')" } else { 'none' })",
    "- powershell / pwsh / cmd / wscript / cscript started by the app: **$(if ($violations.Count) { $result.violations -join '; ' } else { 'none' })**",
    "- Same images started outside the runner's tree during the launch windows: **$(if ($unattributed.Count) { $result.unattributed -join '; ' } else { 'none' })**; inside the runner's tree: $(@($attributed | Where-Object verdict -eq 'runner').Count) ($(@($attributed | Where-Object verdict -eq 'runner' | ForEach-Object chain) -join '; '))",
    "- Audit canaries seen: $($canaries.Count - $missingCanaries.Count) / $($canaries.Count); audit-policy changes (4719) after setup: **$(if ($policyChanges.Count) { $result.policyChanges -join '; ' } else { 'none' })**",
    "- Uninstall clean-up processes: $($cleanups.Count) ($(@($cleanupRows | ForEach-Object chain) -join '; ')); processes they started: **$(if ($cleanupChildren.Count) { $result.cleanupChildren -join '; ' } else { 'none' })**",
    "- Defender real-time protection right before and at the end of each launch, and at the install: $(if ($realTimeProtectionOff.Count) { "**off for $($realTimeProtectionOff -join ', ')**" } else { "on for all $($launches.Count) launches and the install" })", '')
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
  Test-RegistryUnchanged $State 'before-uninstall' 'the start before uninstall writes no registry value' (Get-RegistryReference $State) (Save-RegistrySnapshot $State 'before-uninstall' -Quiet)
  $entry = @(Get-UninstallEntry)
  $uninstaller = ($entry[0].UninstallString -replace '^"([^"]+)".*$', '$1')
  $appRunning = -not $launch.process.HasExited
  $timer = [System.Diagnostics.Stopwatch]::StartNew()
  $process = Start-AccountProcess -FilePath $uninstaller -ArgumentList '/S'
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
    $survival = Get-SurvivingLaunchProcesses $State
    $remaining = @(@($related) + @($survival.survivors) | Sort-Object ProcessId -Unique)
    if ($remaining.Count -eq 0) { break }
    Start-Sleep -Milliseconds 500
  } while ($deadline.Elapsed.TotalSeconds -lt 15)
  Invoke-AuditCanary $State 'uninstall: end'
  Save-Screenshot 'after-uninstall'
  $after = Get-OwnedRegistrations
  $afterUninstall = Save-RegistrySnapshot $State 'after-uninstall'
  Test-RegistryFixture $State 'after the uninstall (only what the app owns removed)' 'afterUninstall' $afterUninstall
  Write-Host "Exited app-tree processes whose pid a live unrelated process now holds (not survivors): $(@($survival.reused).Count)$(if (@($survival.reused).Count) { ': ' + (@($survival.reused) -join '; ') })"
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
    entryLeft = $entryLeft; profileKept = $profileKept; before = $before; after = $after; reusedPids = @($survival.reused) }
  Add-Summary @(
    '#### Criterion 5: silent uninstall', '',
    "- ``uninstall.exe /S`` with the app running (running: $appRunning, ready: $appReady): exit $($process.ExitCode), finished in $seconds s; app process stopped: $appKilled",
    "- Processes left (known app images and paths, plus every live process whose latest creation event belongs to one of the $(@($State.launches).Count) audited app launch trees): **$(if ($remaining.Count) { $State.uninstall.remaining -join ', ' } else { 'none' })**; pids of exited app-tree processes now held by unrelated processes (correctly not survivors): $(@($survival.reused).Count)",
    "- Install folder left: $dirLeft$(if ($leftFiles.Count) { " ($($leftFiles.Count) entries)" }); uninstall entry left: $entryLeft",
    "- Run value before / after: ``$($before.runValue)`` / ``$($after.runValue)``; native-host keys left: $(if ($hostsLeft.Count) { ($hostsLeft | ForEach-Object key) -join ', ' } else { 'none' })",
    "- Profile kept (by design): $profileKept", '')
}

function Invoke-Summary($State) {
  $criteria = $State.criteria
  $firstStart = $State.firstStart
  $timedRuns = @($State.timed)
  $timedReady = @($timedRuns | Where-Object { $_.readyMs -and -not $_.error }).Count
  $installGate = $State.install -and $State.install.endCanarySeen -and @($State.install.gatedCreations).Count -eq 0
  # The runner's account also measures 2 x $RunsPerKind timed starts; the standard user one second start.
  $laterStarts = if ($Account.standard) { [bool]($State.secondStart -and $State.secondStart.ready) } else { $timedReady -eq 2 * $RunsPerKind }
  $c1 = $State.installDir -and $State.install.exitCode -eq 0 -and -not $State.install.autoStarted -and $installGate -and $firstStart -and $firstStart.ready -and $laterStarts
  Set-Criterion $State '1' $(if ($c1) { 'pass' } else { 'fail' }) "install exit $($State.install.exitCode), app started by the installer: $($State.install.autoStarted), app/host/helper/shell creations during the install: $(if ($State.install) { @($State.install.gatedCreations).Count } else { 'n/a' }) (end canary seen: $($State.install.endCanarySeen)); first start ready and alive 30 s later: $($firstStart.ready); $(if ($Account.standard) { "second start ready and alive 30 s later: $($State.secondStart -and $State.secondStart.ready)" } else { "timed runs ready and alive 30 s later: $timedReady/$(2 * $RunsPerKind)" })"
  $audit = $State.auditResult
  $c2 = $audit -and $State.audit.controlSeen -and $audit.violations.Count -eq 0 -and $audit.unattributed.Count -eq 0 -and $audit.rootsSeen -eq $audit.launches -and
  $audit.descendants -gt 0 -and $audit.canaries -gt 0 -and $audit.missingCanaries.Count -eq 0 -and $audit.shortWindows.Count -eq 0 -and
  @($audit.notAllowed).Count -eq 0 -and @($audit.policyChanges).Count -eq 0 -and $audit.cleanups -gt 0 -and @($audit.cleanupChildren).Count -eq 0 -and
  $audit.ContainsKey('realTimeProtectionOff') -and @($audit.realTimeProtectionOff).Count -eq 0
  Set-Criterion $State '2' $(if ($c2) { 'pass' } else { 'fail' }) $(if ($audit) { "$($audit.launches) launches observed ≥ $($audit.minSecondsAfterReady) s after ready, $($audit.descendants) child processes ($(@($audit.allowed) -join ', ')); not on the allow-list: $(if (@($audit.notAllowed).Count) { $audit.notAllowed -join '; ' } else { 'none' }); shells outside the runner tree: $(if ($audit.unattributed.Count) { $audit.unattributed -join '; ' } else { 'none' }); canaries missing: $($audit.missingCanaries.Count)/$($audit.canaries); audit-policy changes: $(@($audit.policyChanges).Count); uninstall clean-up children: $(@($audit.cleanupChildren).Count) of $($audit.cleanups) clean-up runs; real-time protection off at: $(if (@($audit.realTimeProtectionOff).Count) { $audit.realTimeProtectionOff -join ', ' } else { 'none' })" } else { 'audit not evaluated' })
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
  $registry = $State.registry
  $checks = if ($registry) { @($registry.checks) } else { @() }
  $failedChecks = @($checks | Where-Object { -not $_.ok })
  $requiredChecks = if ($Account.standard) { @('fixture:preInstall', 'after-install', 'fixture:afterFirstStart', 'after-second-start', 'before-uninstall', 'fixture:afterUninstall') }
  else {
    @('fixture:preInstall', 'after-install', 'fixture:afterFirstStart', 'before-registry-errors', 'after-registry-errors', 'before-uninstall', 'fixture:afterUninstall') +
    @(foreach ($kind in @('cold', 'warm')) { foreach ($index in 1..$RunsPerKind) { "after-$kind-$index" } })
  }
  $missingChecks = @($requiredChecks | Where-Object { $_ -notin @($checks | ForEach-Object id) })
  $c6 = $checks.Count -gt 0 -and $failedChecks.Count -eq 0 -and $missingChecks.Count -eq 0
  Set-Criterion $State '6' $(if ($c6) { 'pass' } else { 'fail' }) "$($checks.Count - $failedChecks.Count)/$($checks.Count) registry checks passed$(if ($failedChecks.Count) { "; failed: $(@($failedChecks | ForEach-Object { $_.label }) -join '; ')" })$(if ($missingChecks.Count) { "; not run: $($missingChecks -join ', ')" }) (snapshots of both views of the account's HKCU, of HKCU\Software\WOW6432Node and of HKLM compared with first-start-registry.json before the install, after the first start and after the uninstall, runner-owned sibling keys with the pre-install snapshot; every later start compared value for value and by key last-write time)"
  $errors = $State.registryErrors
  $c7 = $errors -and $errors.ok
  Set-Criterion $State '7' $(if ($c7) { 'pass' } else { 'fail' }) $(if ($errors) { "ready with the key denied: $($errors.ready); harness read $($errors.harnessRead), write $($errors.harnessWrite); stderr: $(@($errors.failureLines) -join ' '); user-identifying values: $(if (@($errors.identifying).Count) { $errors.identifying -join ', ' } else { 'none' })" } else { 'not run' })
  if ($Account.standard) { Set-StandardUserCriteria $State }
  $titles = @{ '1' = 'Silent install (nothing started by it), start, ready signal'; '2' = 'App trees start only WebView2 (and the own host on the first start); no shell from start to ready + 30 s; Defender real-time protection on'
    '3' = 'Defender scan with current definitions'; '4' = 'Sizes, start-up time, idle memory recorded'; '5' = 'Silent uninstall, no process left'
    '6' = 'Browser-host registry: same keys, values, types and views as the reg.exe app; later starts write nothing; uninstall removes only what the app owns'
    '7' = 'Registry access denied: start-up continues, failure logged without user values'
    '8' = 'Standard user, no elevation: install, starts and uninstall run as a local user outside Administrators, unelevated, no UAC prompt'
    '9' = 'No write outside the standard user''s profile and HKCU'
    '10' = 'Single-instance window clipboard-manager-siw: not on screen, not in Alt+Tab, not on the taskbar' }
  # The runner's account: timed starts and the registry-error start; the standard user: criteria 8-10.
  $ids = if ($Account.standard) { @('1', '2', '3', '5', '6', '8', '9', '10') } else { @('1', '2', '3', '4', '5', '6', '7') }
  $lines = @('#### Criteria', '', '| # | Criterion | Verdict | Evidence |', '| --- | --- | --- | --- |')
  foreach ($id in $ids) {
    $lines += "| $id | $($titles[$id]) | **$($criteria[$id].verdict)** | $($criteria[$id].evidence) |"
  }
  if ($defender -and -not $defender.realTimeProtection) { $lines += @('', '**Real-time protection was OFF on this runner** (the request to enable it did not take effect).') }
  Add-Summary ($lines + @(''))
  foreach ($id in $ids) { if ($criteria[$id].verdict -ne 'pass') { Fail "Criterion $id failed: $($criteria[$id].evidence)" } }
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
      Where-Object { $_.ProviderName -in @('Application Error', 'Windows Error Reporting', '.NET Runtime') -or $_.Message -match "ClipBoard Manager|$([regex]::Escape($AppExeName))|msedgewebview2" })
  Write-Table ($appErrors | Select-Object TimeCreated, Id, ProviderName, @{ n = 'Message'; e = { ($_.Message -split "`n" | Select-Object -First 4) -join ' ' } })
  if ($Account.localAppData) {
    $crashpad = Join-Path $Account.localAppData "$WebViewDataMarker\EBWebView\Crashpad\reports"
    if (Test-Path $crashpad) { Get-ChildItem $crashpad | Out-String | Write-Host }
  }
  Get-ChildItem $Logs | Format-Table Name, Length | Out-String | Write-Host
}

# ---------------------------------------------------------------- main

$state = Read-State
$Account = Get-Account $state
$UserData = if ($Account.appData) { Join-Path $Account.appData $ProductName } else { $null }
try {
  switch ($Phase) {
    'environment' { Invoke-Environment $state }
    'standard-user' { Invoke-StandardUser $state }
    'defender-installer' { Invoke-DefenderInstaller $state }
    'audit-setup' { Invoke-AuditSetup $state }
    'install' { Invoke-Install $state }
    'first-start' { Invoke-FirstStart $state }
    'second-start' { Invoke-SecondStart $state }
    'timed-starts' { Invoke-TimedStarts $state }
    'registry-errors' { Invoke-RegistryErrors $state }
    'defender-installed' { Invoke-DefenderInstalled $state }
    'uninstall' { Invoke-Uninstall $state }
    'defender-history' { Invoke-DefenderHistory $state }
    'audit-check' { Invoke-AuditCheck $state }
    'write-audit' { Invoke-WriteAudit $state }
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
