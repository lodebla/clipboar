<#
.SYNOPSIS
  Upgrade from the Electron app (0.11.2) to the Tauri app on a disposable machine (CI runner).

.DESCRIPTION
  One CI step per phase, in this order (WIN7):
    environment         Runner facts, baseline snapshot, WebView2 DevTools policy for the Tauri app.
                        Prints what the code says each step will do (the expectations).
    electron-install    Silent install of the Electron 0.11.2 installer (built from main by CI).
    electron-data       Electron first run (plain or encrypted profile), then recognisable data
                        created through the app: clipboard captures, a pin, a Quick Slot, a snippet
                        tag, changed settings. Where the data lives, whether it is encrypted.
                        UPGRADE_ELECTRON_AT_INSTALL=running leaves Electron running.
    tauri-install       Silent install of the Tauri installer with Electron installed (closed or
                        running): beside or instead, shortcuts, Run keys, browser-host registrations.
    tauri-first-start   With Electron running: a Tauri start (expected: profile-in-use dialog).
                        Then the real first start with Electron closed: the Electron items, pin,
                        Quick Slot, snippet tag and settings read through the Tauri app; Electron
                        started while Tauri runs; user-data files hashed before and after.
    autostart           Run keys (HKCU, HKLM, WOW6432Node) and Startup folders: how many clipboard
                        managers start at logon.
    uninstall-tauri     Electron started on the profile Tauri used, Tauri uninstalled while Electron
                        runs; Electron still running, its data, shortcuts and registrations.
    uninstall-electron  Tauri reinstalled and running, Electron uninstalled; Tauri still running,
                        its data, autostart and registrations, before and after a Tauri restart.
    summary             Findings first (data loss, two managers, autostart), then the criteria
                        table; fails when an observation contradicts the code's expectation.

  Every step prints the observed facts: install entries, file lists with hashes, Run keys and
  StartupApproved, Startup folders, shortcuts and their targets, browser-host keys and manifests,
  clipboard-manager processes, and the items each app shows. Snapshots, driver reports, logs and
  screenshots go to $env:RUNNER_TEMP\electron-upgrade for the artifact.

  Matrix: UPGRADE_PROFILE_MODE=plain|encrypted, UPGRADE_ELECTRON_AT_INSTALL=closed|running.

  Large profile (WIN14, UPGRADE_PROFILE_SIZE=large; driver electron-upgrade-large-cdp.mjs), after
  environment, electron-install, electron-data and before/after tauri-install:
    large-seed           Electron: non-default settings, 3000 texts and 100 images imported, pins,
                         Quick Slots, snippet tags; every item hashed through getPayload (the
                         reference); Electron restarted and compared with it.
    electron-passphrase  Encrypted only: the Local State key re-protected for another Windows
                         account (a profile copied from another account); Electron starts locked,
                         refuses a wrong passphrase in its Tooltip form with no file changed, unlocks
                         with the right one and shows every item. The profile is then put back.
    large-first-start    Tauri first start: every item, order, pins, slots and settings against the
                         reference; time to ready, to a full read and to a rendered Tooltip.
    large-round-trip     Tauri adds, deletes, pins and changes a setting; Electron 0.11.2 started on
                         that profile must show exactly that; Tauri started again must too.
    tauri-passphrase     Encrypted only: as electron-passphrase, with the Tauri app.
  UPGRADE_FAULT (fault runs): corrupt-object@first-start, corrupt-object@round-trip, dpapi-usable,
  wrong-is-right, change-after-reference, skip-write.
  Phases that change machine state refuse to run outside a GitHub-hosted runner.
#>
param(
  [Parameter(Mandatory)]
  [ValidateSet('environment', 'electron-install', 'electron-data', 'tauri-install', 'tauri-first-start', 'autostart',
    'uninstall-tauri', 'uninstall-electron', 'large-seed', 'electron-passphrase', 'large-first-start', 'large-round-trip',
    'tauri-passphrase', 'summary')]
  [string]$Phase
)

if ($Phase -ne 'summary' -and ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted')) {
  Write-Host "::error::Refusing to run phase '$Phase' (GITHUB_ACTIONS='$env:GITHUB_ACTIONS', RUNNER_ENVIRONMENT='$env:RUNNER_ENVIRONMENT'): it installs and uninstalls two apps for this user, sets a machine-wide WebView2 policy and writes the clipboard; it runs only on a disposable GitHub-hosted runner."
  exit 1
}
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 1

$Out = if ($env:UPGRADE_OUT) { $env:UPGRADE_OUT } else { Join-Path $env:RUNNER_TEMP 'electron-upgrade' }
$Logs = Join-Path $Out 'logs'
$Shots = Join-Path $Out 'screenshots'
$Snapshots = Join-Path $Out 'snapshots'
New-Item -ItemType Directory -Force -Path $Out, $Logs, $Shots, $Snapshots | Out-Null
$StateFile = Join-Path $Out 'state.json'
$Mode = if ($env:UPGRADE_PROFILE_MODE) { $env:UPGRADE_PROFILE_MODE } else { 'plain' }
$ElectronAtInstall = if ($env:UPGRADE_ELECTRON_AT_INSTALL) { $env:UPGRADE_ELECTRON_AT_INSTALL } else { 'closed' }
$TauriInstallerDir = if ($env:UPGRADE_TAURI_INSTALLER_DIR) { $env:UPGRADE_TAURI_INSTALLER_DIR } else { 'tauri-installer' }
$ElectronInstallerDir = if ($env:UPGRADE_ELECTRON_INSTALLER_DIR) { $env:UPGRADE_ELECTRON_INSTALLER_DIR } else { 'electron-installer' }
# Test-only passphrase of a throwaway profile on a disposable runner.
$Passphrase = 'WIN7-upgrade-test-passphrase'
$ProductName = 'ClipBoard Manager'
# Electron 0.11.2 (and Tauri up to 0.13.0) run as "ClipBoard Manager.exe"; the Tauri app is now
# clipboar.exe (`mainBinaryName` in src-tauri/tauri.windows.conf.json).
$ElectronExeName = "$ProductName.exe"
$TauriExeName = 'clipboar.exe'
$HostExeName = 'clipboard-manager-host.exe'
$UserData = Join-Path $env:APPDATA $ProductName
$HostConfigDir = Join-Path $env:LOCALAPPDATA 'ClipBoardManager\native-host'
$PipePrefix = 'clipboard-manager-'
$WebViewDataMarker = 'clipboard-manager'
$ElectronPort = 9223
$TauriPort = 9222
$ReadyTimeoutSeconds = 90
$CoexistSeconds = 20
# Electron user-data files (relative to %APPDATA%\ClipBoard Manager) the Tauri first start may
# change, remove or add, each with the reason; anything else it touches fails T2-files. Empty: in
# run 48341636421 the Tauri first start changed no file in any of the four variants.
$TauriFirstStartWrites = [ordered]@{}
$Driver = Join-Path $PSScriptRoot 'electron-upgrade-cdp.mjs'
$Size = if ($env:UPGRADE_PROFILE_SIZE) { $env:UPGRADE_PROFILE_SIZE } else { 'standard' }
$Fault = "$env:UPGRADE_FAULT"
$LargeDriver = Join-Path $PSScriptRoot 'electron-upgrade-large-cdp.mjs'
$FootprintDriver = Join-Path $PSScriptRoot 'app-footprint-cdp.mjs'
$AgentScript = Join-Path $PSScriptRoot 'app-roundtrip\win32-agent.ps1'
$LargeTexts = if ($env:UPGRADE_LARGE_TEXTS) { [int]$env:UPGRADE_LARGE_TEXTS } else { 3000 }
$LargeImages = if ($env:UPGRADE_LARGE_IMAGES) { [int]$env:UPGRADE_LARGE_IMAGES } else { 100 }
# The Tooltip shortcut electron-data sets (CommandOrControl+Alt+T), in the Win32 agent's syntax.
$TooltipChord = 'ctrl+alt+t'
$WrongPassphrase = if ($Fault -eq 'wrong-is-right') { $Passphrase } else { 'WIN14-not-the-passphrase' }
# The second Windows account whose DPAPI protects the Local State key in the passphrase phases.
$OtherAccount = 'win14other'
$HostName = 'com.lorenzo.clipboard_manager'
$HostKeys = [ordered]@{
  chrome = "Software\Google\Chrome\NativeMessagingHosts\$HostName"
  edge = "Software\Microsoft\Edge\NativeMessagingHosts\$HostName"
  firefox = "Software\Mozilla\NativeMessagingHosts\$HostName"
}
$RunKeys = [ordered]@{
  'HKCU\Run' = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
  'HKCU\RunOnce' = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\RunOnce'
  'HKLM\Run' = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Run'
  'HKLM\RunOnce' = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\RunOnce'
  'HKLM\WOW6432Node\Run' = 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Run'
}
$ApprovedKeys = [ordered]@{
  'HKCU\StartupApproved\Run' = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run'
  'HKCU\StartupApproved\StartupFolder' = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\StartupFolder'
  'HKLM\StartupApproved\Run' = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run'
}
$script:Failures = [System.Collections.Generic.List[string]]::new()

# What the code says will happen (written before the first run; the job proves or disproves it).
$Expectations = [ordered]@{
  'E1' = 'Electron 0.11.2 (electron-builder 26.15.3 NSIS, appId clipboard-manager, oneClick, perMachine false) installs per user to %LOCALAPPDATA%\Programs\clipboard-manager with a Start-menu shortcut ClipBoard Manager.lnk and no desktop shortcut; /S does not start the app. Run value and host registration are written by the app at start, not by the installer.'
  'E2' = 'Electron keeps its data in %APPDATA%\ClipBoard Manager: profile\ (history store: manifest.json, CURRENT, generations, objects), settings\desktop.json, onboarding.json, Local State (Chromium OSCrypt key, DPAPI). Encrypted profile: records AES-GCM, profile key wrapped by passphrase, recovery key and a Windows (safeStorage/DPAPI) slot that unlocks at start; plain profile: records in clear. At start (launchAtLogin defaults on) it writes HKCU Run "ClipBoard Manager" and registers the browser host with reg.exe.'
  'T1' = 'The Tauri installer (Tauri CLI 2.12.4 NSIS, currentUser) installs to %LOCALAPPDATA%\ClipBoard Manager beside Electron, under its own uninstall key; it neither runs nor removes the Electron install (docs). Its running-app check registers only its own exe ($INSTDIR\clipboar.exe) with Restart Manager, and the preinstall hook only $INSTDIR\ClipBoard Manager.exe of a 0.13.0 Tauri install, so a running Electron app (%LOCALAPPDATA%\Programs\clipboard-manager) keeps running. Silent mode adds Start-menu ClipBoard Manager\ClipBoard Manager.lnk and desktop ClipBoard Manager.lnk; the installer writes no Run value and no browser-host registration.'
  'T2' = 'No Electron migration exists in the Tauri app: the "legacy" migration imports only the pre-desktop ~/.clipboard-manager/history.json. The Tauri app opens the same %APPDATA%\ClipBoard Manager\profile in place (compatible format): no first run (manifest.json exists), no onboarding (onboarding.json completed), encrypted profile unlocked automatically from Electron''s Local State key (LegacySafeStorageKeyStore), Local State left byte-identical. Every item, the pin, the Quick Slot, the snippet tag and the settings are shown. Nothing is moved; the Tauri app is a writer of the same store, and nothing documents whether its start rewrites profile files.'
  'T3' = 'Both apps claim %APPDATA%\ClipBoard Manager\lockfile with Chromium''s sharing rule. Tauri started while Electron runs: the claim fails, a dialog says "Un''altra installazione sta usando il profilo", no runtime starts. Electron started while Tauri runs: Chromium''s process singleton cannot open the lockfile and Electron quits [inference from Chromium''s Windows ProcessSingleton].'
  'A1' = 'Both apps write the same HKCU Run value name "ClipBoard Manager" (and StartupApproved\Run) at every start while launchAtLogin is on: one autostart entry, pointing at the app that started last (Tauri after its first start). Neither uses the Startup folder.'
  'U1' = 'Tauri uninstall with Electron running: Restart Manager covers only the Tauri exe (clipboar.exe in the Tauri folder) and the hooks kill nothing by name, so Electron keeps running; only shortcuts targeting the Tauri exe are removed; --cleanup-owned-registration removes a host registration only when its manifest points at the Tauri host; a Run value naming another exe is restored; the profile is kept.'
  'U2' = 'Electron uninstall with Tauri running: electron-builder''s app-running check first looks for processes in the Electron install dir with PowerShell and, when that is unavailable, runs taskkill /IM "ClipBoard Manager.exe" (seen in run 47648243642). The Tauri exe is clipboar.exe, so the Tauri app keeps running (same pid) with its data. main''s build/installer.nsh deletes the three host keys, both host manifests and the Run value "ClipBoard Manager" whoever owns them (U2-registrations): Tauri loses autostart and the browser host until its next start, which writes both again; desktop-shortcut deletion is compiled out (createDesktopShortcut false); the profile is kept (deleteAppDataOnUninstall false).'
}

# ---------------------------------------------------------------- helpers

function Read-State {
  if (Test-Path $StateFile) { return Get-Content -Raw $StateFile | ConvertFrom-Json -AsHashtable }
  return @{ criteria = @{}; findings = @{} }
}
function Write-State($State) { $State | ConvertTo-Json -Depth 14 | Set-Content -Path $StateFile -Encoding utf8 }
function Set-Criterion($State, [string]$Id, [string]$Verdict, [string]$Observed) {
  $State.criteria[$Id] = @{ verdict = $Verdict; observed = $Observed }
  $line = "Criterion $Id -> $($Verdict.ToUpper()): $Observed"
  if ($Verdict -eq 'fail') { Write-Host "::error::$line" } elseif ($Verdict -eq 'report') { Write-Host "::warning::$line" } else { Write-Host $line }
}
function Add-Summary([string[]]$Lines) {
  if ($env:GITHUB_STEP_SUMMARY) { $Lines | Out-File -FilePath $env:GITHUB_STEP_SUMMARY -Append -Encoding utf8 }
  $Lines | ForEach-Object { Write-Host $_ }
}
function Fail([string]$Message) { $script:Failures.Add($Message); Write-Host "::error::$Message" }
function Open-Group([string]$Title) { Write-Host "::group::$Title" }
function Close-Group { Write-Host '::endgroup::' }
function Write-Table($Rows) { $Rows | Format-Table -AutoSize -Wrap | Out-String -Width 400 | Write-Host }
function Get-NowMs { [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() }
function Format-Cell([string]$Text) { ($Text -replace '\|', '\|' -replace '\r?\n', ' ') }
function Format-Code([string]$Text) { '`' + $Text + '`' }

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

function Get-SingleInstaller([string]$Dir) {
  $found = @(Get-ChildItem -Path $Dir -Filter '*.exe' -File -ErrorAction SilentlyContinue)
  if ($found.Count -ne 1) { throw "Expected one installer .exe in '$Dir', found $($found.Count): $(($found | ForEach-Object Name) -join ', ')" }
  return $found[0]
}

function Get-AppPipes {
  @([System.IO.Directory]::GetFiles('\\.\pipe\') | ForEach-Object { [System.IO.Path]::GetFileName($_) } | Where-Object { $_.StartsWith($PipePrefix) })
}

function Get-InstallEntries {
  foreach ($root in @('HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall', 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall',
      'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall')) {
    foreach ($key in @(Get-ChildItem $root -ErrorAction SilentlyContinue)) {
      $p = Get-ItemProperty $key.PSPath
      if (-not ($p.PSObject.Properties['DisplayName'] -and $p.DisplayName -like 'ClipBoard*')) { continue }
      $uninstaller = "$($p.UninstallString)" -replace '^"([^"]+)".*$', '$1'
      [pscustomobject]@{
        key = "$($key.Name)"; displayName = $p.DisplayName; version = "$($p.PSObject.Properties['DisplayVersion'].Value)"
        installLocation = "$($p.PSObject.Properties['InstallLocation'].Value)"; uninstallString = "$($p.UninstallString)"
        quietUninstallString = "$($p.PSObject.Properties['QuietUninstallString'].Value)"; uninstaller = $uninstaller
        dir = (Split-Path -Parent $uninstaller)
        app = if ($uninstaller -match '\\Uninstall ClipBoard Manager\.exe$') { 'electron' } elseif ($uninstaller -match '\\uninstall\.exe$') { 'tauri' } else { 'other' }
      }
    }
  }
}

function Get-AppOfPath($State, [string]$Path) {
  if (-not $Path) { return '' }
  foreach ($app in @('electron', 'tauri')) {
    $dir = $State["$($app)Dir"]
    if ($dir -and $Path.StartsWith($dir.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)) { return $app }
  }
  if ($Path -like '*\Programs\clipboard-manager\*') { return 'electron' }
  if ($Path -like "*\AppData\Local\$ProductName\*") { return 'tauri' }
  return 'other'
}

function Get-CmProcesses($State) {
  @(Get-CimInstance Win32_Process -Filter "Name='$ElectronExeName' OR Name='$TauriExeName' OR Name='$HostExeName'" | ForEach-Object {
      [pscustomobject]@{ pid = [int]$_.ProcessId; parent = [int]$_.ParentProcessId; name = $_.Name; app = (Get-AppOfPath $State "$($_.ExecutablePath)")
        role = if ($_.Name -eq $HostExeName) { 'host' } elseif ("$($_.CommandLine)" -match '--type=') { 'child' } else { 'main' }
        path = "$($_.ExecutablePath)"; commandLine = "$($_.CommandLine)" }
    })
}
function Get-MainPids($State, [string]$App) { @(Get-CmProcesses $State | Where-Object { $_.app -eq $App -and $_.role -eq 'main' } | ForEach-Object pid) }

function Get-WindowTexts([int[]]$Pids) {
  $rows = [System.Collections.Generic.List[object]]::new()
  try {
    Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
    $automation = [System.Windows.Automation.AutomationElement]
    foreach ($id in $Pids) {
      $condition = [System.Windows.Automation.PropertyCondition]::new($automation::ProcessIdProperty, $id)
      foreach ($window in $automation::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children, $condition)) {
        $texts = @($window.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition) |
            ForEach-Object { $_.Current.Name } | Where-Object { $_ } | Select-Object -Unique)
        $rows.Add([pscustomobject]@{ pid = $id; title = $window.Current.Name; class = $window.Current.ClassName; texts = ($texts -join ' | ') })
      }
    }
  } catch { $rows.Add([pscustomobject]@{ pid = 0; title = "UI Automation failed: $($_.Exception.Message)"; class = ''; texts = '' }) }
  return $rows.ToArray()
}

function Get-Shortcuts {
  $shell = New-Object -ComObject WScript.Shell
  $roots = [ordered]@{
    Desktop = [Environment]::GetFolderPath('Desktop'); CommonDesktop = [Environment]::GetFolderPath('CommonDesktopDirectory')
    Programs = [Environment]::GetFolderPath('Programs'); CommonPrograms = [Environment]::GetFolderPath('CommonPrograms')
  }
  foreach ($name in $roots.Keys) {
    $root = $roots[$name]
    if (-not $root -or -not (Test-Path $root)) { continue }
    foreach ($file in @(Get-ChildItem -LiteralPath $root -Recurse -Force -Filter '*.lnk' -ErrorAction SilentlyContinue | Where-Object { $_.FullName -match 'clip' })) {
      $link = $shell.CreateShortcut($file.FullName)
      [pscustomobject]@{ where = $name; path = $file.FullName; target = $link.TargetPath; arguments = $link.Arguments
        targetExists = [bool]($link.TargetPath -and (Test-Path -LiteralPath $link.TargetPath)) }
    }
  }
}

function Get-StartupFolderEntries {
  $shell = New-Object -ComObject WScript.Shell
  foreach ($name in @('Startup', 'CommonStartup')) {
    $root = [Environment]::GetFolderPath($name)
    if (-not $root -or -not (Test-Path $root)) { continue }
    foreach ($file in @(Get-ChildItem -LiteralPath $root -Force -File -ErrorAction SilentlyContinue)) {
      $target = ''; $arguments = ''
      if ($file.Extension -eq '.lnk') { $link = $shell.CreateShortcut($file.FullName); $target = $link.TargetPath; $arguments = $link.Arguments }
      [pscustomobject]@{ where = $name; name = $file.Name; path = $file.FullName; target = $target; arguments = $arguments }
    }
  }
}

function Get-RegistryValues([string]$Path) {
  $key = Get-Item -LiteralPath $Path -ErrorAction SilentlyContinue
  if (-not $key) { return @() }
  foreach ($name in $key.GetValueNames()) {
    $kind = $key.GetValueKind($name)
    $value = $key.GetValue($name, $null, 'DoNotExpandEnvironmentNames')
    $text = if ($value -is [byte[]]) { ($value | ForEach-Object { $_.ToString('x2') }) -join ' ' } else { "$value" }
    [pscustomobject]@{ name = $name; kind = "$kind"; data = $text; bytes = if ($value -is [byte[]]) { $value } else { $null } }
  }
}

function Get-CommandExe([string]$Command) {
  if ($Command -match '^\s*"([^"]+)"') { return $Matches[1] }
  if ($Command -match '^\s*(\S+\.exe)') { return $Matches[1] }
  return $Command.Trim()
}

function Get-Autostart($State) {
  $approved = @{}
  foreach ($label in $ApprovedKeys.Keys) {
    foreach ($value in @(Get-RegistryValues $ApprovedKeys[$label])) { $approved["$label|$($value.name)"] = $value }
  }
  $entries = [System.Collections.Generic.List[object]]::new()
  foreach ($label in $RunKeys.Keys) {
    foreach ($value in @(Get-RegistryValues $RunKeys[$label])) {
      $exe = Get-CommandExe $value.data
      $hive = $label.Split('\')[0]
      $approval = $approved["$hive\StartupApproved\Run|$($value.name)"]
      # StartupApproved: first byte even (02, 06) = enabled, odd (03, 07) = disabled by the user.
      $enabled = if ($approval -and $approval.bytes) { ($approval.bytes[0] % 2) -eq 0 } else { $true }
      $entries.Add([pscustomobject]@{ source = $label; name = $value.name; command = $value.data; exe = $exe; exeExists = [bool]($exe -and (Test-Path -LiteralPath $exe))
          approved = if ($approval) { $approval.data } else { '' }; enabled = $enabled; app = (Get-AppOfPath $State $exe)
          clipboardManager = ($value.data -match 'ClipBoard Manager|clipboard-manager' -or $value.name -match 'ClipBoard') })
    }
  }
  foreach ($file in @(Get-StartupFolderEntries)) {
    $approval = $approved["HKCU\StartupApproved\StartupFolder|$($file.name)"]
    $enabled = if ($approval -and $approval.bytes) { ($approval.bytes[0] % 2) -eq 0 } else { $true }
    $exe = if ($file.target) { $file.target } else { $file.path }
    $entries.Add([pscustomobject]@{ source = $file.where; name = $file.name; command = "$($file.target) $($file.arguments)".Trim(); exe = $exe; exeExists = (Test-Path -LiteralPath $exe)
        approved = if ($approval) { $approval.data } else { '' }; enabled = $enabled; app = (Get-AppOfPath $State $exe)
        clipboardManager = ("$($file.name) $($file.target)" -match 'ClipBoard|clipboard') })
  }
  return $entries.ToArray()
}

function Get-HostRegistrations($State) {
  foreach ($browser in $HostKeys.Keys) {
    $key = Get-Item -LiteralPath "HKCU:\$($HostKeys[$browser])" -ErrorAction SilentlyContinue
    $manifest = if ($key) { "$($key.GetValue(''))" } else { $null }
    $hostPath = $null; $manifestExists = $false
    if ($manifest -and (Test-Path -LiteralPath $manifest)) {
      $manifestExists = $true
      try { $hostPath = (Get-Content -Raw -LiteralPath $manifest | ConvertFrom-Json).path } catch { $hostPath = "<unreadable: $($_.Exception.Message)>" }
    }
    [pscustomobject]@{ browser = $browser; key = "HKCU\$($HostKeys[$browser])"; present = [bool]$key; manifest = $manifest; manifestExists = $manifestExists
      hostPath = $hostPath; hostExists = [bool]($hostPath -and (Test-Path -LiteralPath $hostPath)); app = (Get-AppOfPath $State "$hostPath") }
  }
}

function Get-FileInventory([string]$Root) {
  if (-not (Test-Path -LiteralPath $Root)) { return @() }
  $prefix = $Root.TrimEnd('\').Length + 1
  foreach ($file in @(Get-ChildItem -LiteralPath $Root -Recurse -File -Force -ErrorAction SilentlyContinue | Sort-Object FullName)) {
    $hash = try { (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash.ToLowerInvariant() } catch { "<unreadable: $($_.Exception.Message.Split([Environment]::NewLine)[0])>" }
    [pscustomobject]@{ path = $file.FullName.Substring($prefix); size = $file.Length; sha256 = $hash }
  }
}

# Category of a user-data file: what the Electron app keeps there.
function Get-DataCategory([string]$RelativePath) {
  $top = ($RelativePath -split '\\')[0]
  switch -Regex ($top) {
    '^profile$' { return 'history store (profile)' }
    '^(settings|onboarding\.json|pairing)$' { return 'app settings' }
    '^Local State$' { return 'OSCrypt key (Local State)' }
    '^lockfile$' { return 'profile lock' }
    default { return 'Chromium runtime state' }
  }
}

function Show-Inventory([string]$Title, $Files) {
  Open-Group "$Title ($(@($Files).Count) files)"
  Write-Table ($Files | Select-Object @{ n = 'category'; e = { Get-DataCategory $_.path } }, path, size, sha256)
  Close-Group
  $Files | Group-Object { Get-DataCategory $_.path } | ForEach-Object {
    $bytes = [int64]0; foreach ($f in $_.Group) { $bytes += [int64]$f.size }
    [pscustomobject]@{ category = $_.Name; files = $_.Count; bytes = $bytes }
  } | Sort-Object category | Format-Table -AutoSize | Out-String | Write-Host
}

function Compare-Inventory($Before, $After) {
  $old = @{}; foreach ($f in @($Before | Where-Object { $_ })) { $old[$f.path] = $f }
  $new = @{}; foreach ($f in @($After | Where-Object { $_ })) { $new[$f.path] = $f }
  $changed = @(foreach ($path in $old.Keys) { if ($new.ContainsKey($path) -and $new[$path].sha256 -ne $old[$path].sha256) { $path } }) | Sort-Object
  $removed = @(foreach ($path in $old.Keys) { if (-not $new.ContainsKey($path)) { $path } }) | Sort-Object
  $added = @(foreach ($path in $new.Keys) { if (-not $old.ContainsKey($path)) { $path } }) | Sort-Object
  return @{ changed = @($changed); removed = @($removed); added = @($added); unchanged = ($old.Count - @($changed).Count - @($removed).Count) }
}

# Changes between two inventories as "~ path" (changed), "- path" (removed), "+ path" (added): app
# data only (history store, settings, onboarding, pairing, Local State) unless -AllCategories.
function Get-InventoryChanges($Before, $After, [switch]$AllCategories) {
  $diff = Compare-Inventory $Before $After
  $lines = @(@($diff.changed | ForEach-Object { "~ $_" }) + @($diff.removed | ForEach-Object { "- $_" }) + @($diff.added | ForEach-Object { "+ $_" }))
  if ($AllCategories) { return $lines }
  return @($lines | Where-Object { (Get-DataCategory $_.Substring(2)) -notin @('Chromium runtime state', 'profile lock') })
}

function Get-Snapshot($State, [string]$Name, [switch]$WithFiles) {
  $snapshot = [ordered]@{
    name = $Name; atMs = (Get-NowMs)
    installs = @(Get-InstallEntries | Select-Object app, displayName, version, key, dir, uninstallString)
    shortcuts = @(Get-Shortcuts)
    autostart = @(Get-Autostart $State | Where-Object { $_.clipboardManager -or $_.source -like '*Startup' })
    hosts = @(Get-HostRegistrations $State)
    hostFiles = @(Get-FileInventory $HostConfigDir)
    processes = @(Get-CmProcesses $State | Select-Object app, role, pid, parent, path, commandLine)
    pipes = @(Get-AppPipes)
  }
  if ($WithFiles) { $snapshot.userData = @(Get-FileInventory $UserData) }
  $snapshot | ConvertTo-Json -Depth 8 | Set-Content (Join-Path $Snapshots "$Name.json") -Encoding utf8
  return $snapshot
}

function Show-Snapshot($Snapshot) {
  Open-Group "Snapshot '$($Snapshot.name)': installs, shortcuts, autostart, browser hosts, processes"
  Write-Host '-- Uninstall entries named ClipBoard*'; Write-Table $Snapshot.installs
  Write-Host '-- Shortcuts (Desktop, Start menu) whose path contains "clip"'; Write-Table ($Snapshot.shortcuts | Select-Object where, path, target, targetExists)
  Write-Host '-- Autostart entries (Run/RunOnce keys naming a clipboard manager, every Startup-folder file)'; Write-Table ($Snapshot.autostart | Select-Object source, name, command, exeExists, approved, enabled, app)
  Write-Host '-- Browser-host registrations (HKCU)'; Write-Table ($Snapshot.hosts | Select-Object browser, present, manifest, manifestExists, hostPath, hostExists, app)
  Write-Host "-- Files in $HostConfigDir"; Write-Table ($Snapshot.hostFiles | Select-Object path, size, sha256)
  Write-Host '-- ClipBoard Manager / host processes'; Write-Table ($Snapshot.processes | Select-Object app, role, pid, parent, path)
  Write-Host "-- Pipes $PipePrefix*: $(if (@($Snapshot.pipes).Count) { $Snapshot.pipes -join ', ' } else { 'none' })"
  Close-Group
}

function ConvertTo-Lines($Rows, [string[]]$Fields) { @($Rows | ForEach-Object { $row = $_; ($Fields | ForEach-Object { "$_=$($row.$_)" }) -join '; ' }) }

function Show-SnapshotDiff($Before, $After) {
  $specs = [ordered]@{
    installs = @('app', 'displayName', 'version', 'dir'); shortcuts = @('path', 'target', 'targetExists')
    autostart = @('source', 'name', 'command', 'exeExists', 'approved'); hosts = @('browser', 'present', 'manifest', 'hostPath', 'hostExists')
    hostFiles = @('path', 'sha256'); processes = @('app', 'role', 'path')
  }
  $result = [ordered]@{}
  Open-Group "Changes from '$($Before.name)' to '$($After.name)'"
  foreach ($category in $specs.Keys) {
    $old = ConvertTo-Lines $Before[$category] $specs[$category]
    $new = ConvertTo-Lines $After[$category] $specs[$category]
    $added = @($new | Where-Object { $_ -notin $old } | Select-Object -Unique)
    $removed = @($old | Where-Object { $_ -notin $new } | Select-Object -Unique)
    $result[$category] = @{ added = $added; removed = $removed }
    if ($added.Count -or $removed.Count) {
      Write-Host "[$category]"
      $removed | ForEach-Object { Write-Host "  - $_" }
      $added | ForEach-Object { Write-Host "  + $_" }
    } else { Write-Host "[$category] unchanged" }
  }
  Close-Group
  return $result
}

function Start-AppProcess($State, [string]$App, [string]$Name, [switch]$DevTools) {
  $exe = $State["$($App)Exe"]
  if (-not $exe -or -not (Test-Path -LiteralPath $exe)) { throw "No $App executable ($exe)" }
  $arguments = @()
  if ($App -eq 'electron' -and $DevTools) { $arguments += "--remote-debugging-port=$ElectronPort" }
  $stdout = Join-Path $Logs "$Name.stdout.txt"
  $stderr = Join-Path $Logs "$Name.stderr.txt"
  $parameters = @{ FilePath = $exe; WorkingDirectory = (Split-Path -Parent $exe); PassThru = $true; RedirectStandardOutput = $stdout; RedirectStandardError = $stderr }
  if ($arguments.Count) { $parameters.ArgumentList = $arguments }
  $process = Start-Process @parameters
  $null = $process.Handle
  Write-Host "Started $App ($Name): pid $($process.Id) $exe $($arguments -join ' ')"
  return @{ app = $App; name = $Name; process = $process; pid = $process.Id; startMs = (Get-NowMs); stderr = $stderr; stdout = $stdout }
}

function Wait-Pipe($Launch, [int]$TimeoutSeconds = $ReadyTimeoutSeconds) {
  $timer = [System.Diagnostics.Stopwatch]::StartNew()
  while ($timer.Elapsed.TotalSeconds -lt $TimeoutSeconds) {
    if ($Launch.process.HasExited) { throw "$($Launch.app) ($($Launch.name)) exited with code $($Launch.process.ExitCode) before its pipe appeared" }
    if ((Get-AppPipes).Count) { return [int]$timer.Elapsed.TotalMilliseconds }
    Start-Sleep -Milliseconds 100
  }
  throw "$($Launch.app) ($($Launch.name)): no \\.\pipe\$PipePrefix* within $TimeoutSeconds s"
}

function Show-Log([string]$Path) {
  $text = if (Test-Path $Path) { "$(Get-Content -Raw $Path)".Trim() } else { '' }
  Write-Host "log $([System.IO.Path]::GetFileName($Path)): $(if ($text) { $text } else { '<empty>' })"
  return $text
}

function Stop-App($State, [string]$App) {
  $dir = $State["$($App)Dir"]
  $victims = @(Get-CimInstance Win32_Process | Where-Object {
      ($dir -and "$($_.ExecutablePath)".StartsWith($dir.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)) -or
      ($App -eq 'tauri' -and $_.Name -eq 'msedgewebview2.exe' -and "$($_.CommandLine)" -match [regex]::Escape($WebViewDataMarker))
    })
  foreach ($victim in $victims) { Stop-Process -Id $victim.ProcessId -Force -ErrorAction SilentlyContinue }
  $timer = [System.Diagnostics.Stopwatch]::StartNew()
  while ($timer.Elapsed.TotalSeconds -lt 15 -and (@($victims | Where-Object { Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue }).Count -or (Get-AppPipes).Count)) {
    Start-Sleep -Milliseconds 200
  }
  Write-Host "Stopped $App ($($victims.Count) processes: $(($victims | ForEach-Object { "$($_.Name)#$($_.ProcessId)" }) -join ', ')); pipes left: $(@(Get-AppPipes).Count)"
}

function Invoke-Driver([string]$Command, [string]$Name, [string[]]$Arguments, [string]$Script = $Driver) {
  # pwsh drops empty native arguments, which would shift the driver's options: leave such options out.
  $kept = [System.Collections.Generic.List[string]]::new()
  for ($i = 0; $i -lt @($Arguments).Count; $i++) {
    $arg = @($Arguments)[$i]
    $next = if ($i + 1 -lt @($Arguments).Count) { @($Arguments)[$i + 1] } else { $null }
    if ($arg -like '--*' -and $next -ne $null -and $next -notlike '--*' -and [string]::IsNullOrEmpty([string]$next) -eq $false) { $kept.Add($arg); $kept.Add($next); $i++; continue }
    if ($arg -like '--*' -and $i + 1 -lt @($Arguments).Count -and [string]::IsNullOrEmpty([string]$next)) { Write-Host "driver option $arg has no value: left out"; $i++; continue }
    $kept.Add($arg)
  }
  $all = @($Script, $Command, '--out', $Out, '--name', $Name) + @($kept)
  Remove-Item -LiteralPath (Join-Path $Out "cdp-$Name.json") -ErrorAction SilentlyContinue
  $ErrorActionPreference = 'Continue'
  node @all 2>&1 | Out-Host
  $code = $LASTEXITCODE
  $ErrorActionPreference = 'Stop'
  $path = Join-Path $Out "cdp-$Name.json"
  $report = if (Test-Path $path) { Get-Content -Raw $path | ConvertFrom-Json -AsHashtable } else { @{ error = "no driver report ($path)" } }
  $report.exitCode = $code
  return $report
}

function Show-Items([string]$Title, $Report) {
  Open-Group "$Title ($(@($Report.items).Count) items)"
  Write-Table (@($Report.items) | ForEach-Object {
      [pscustomobject]@{ id = $_.id; type = $_.type; pinned = [bool]($_.isPinned); content = "$($_.content)" -replace "`r?`n", '\n' -replace "`t", '\t' }
    })
  Write-Host "Quick Slots: $($Report.quickSlots | ConvertTo-Json -Depth 6 -Compress)"
  Write-Host "Snippet win7-sig: $($Report.snippet | ConvertTo-Json -Depth 4 -Compress)"
  Write-Host "Crypto: $($Report.crypto | ConvertTo-Json -Compress)$(if ($Report.cryptoAfterUnlock) { "; after passphrase unlock: $($Report.cryptoAfterUnlock | ConvertTo-Json -Compress)" })"
  Write-Host "Onboarding: $($Report.onboarding | ConvertTo-Json -Compress)"
  Close-Group
}

function Format-Comparison($Comparison) {
  if (-not $Comparison) { return 'not compared' }
  if ($Comparison.ok) { return "all $(@($Comparison.present).Count) items present with content (read through getPayload) and pin; Quick Slot, snippet tag and settings equal" }
  $parts = @()
  if (@($Comparison.missing).Count) { $parts += "MISSING items: $((@($Comparison.missing) | ForEach-Object { $_.key }) -join ', ')" }
  if (@($Comparison.payloadFailed).Count) { $parts += "PAYLOAD NOT READ: $((@($Comparison.payloadFailed) | ForEach-Object { "$($_.key) ($($_.error))" }) -join ', ')" }
  if (@($Comparison.contentMismatch).Count) { $parts += "content differs: $((@($Comparison.contentMismatch) | ForEach-Object { $_.key }) -join ', ')" }
  if (@($Comparison.pinnedMismatch).Count) { $parts += "pin differs: $((@($Comparison.pinnedMismatch) | ForEach-Object { $_.key }) -join ', ')" }
  if ($Comparison.slotMismatch) { $parts += "Quick Slot differs: $($Comparison.slotMismatch | ConvertTo-Json -Depth 5 -Compress)" }
  if ($Comparison.snippetMismatch) { $parts += 'snippet tag lost' }
  if (@($Comparison.settingsMismatch).Count) { $parts += "settings differ: $((@($Comparison.settingsMismatch) | ForEach-Object { "$($_.scope).$($_.key) want $($_.want) got $($_.got)" }) -join ', ')" }
  return $parts -join '; '
}

# Security 4688 (created: pid, image, creator pid, command line) and 4689 (ended: pid, image, exit status)
# since $SinceMs, in log order, printed as a table and returned as lines.
function Show-ProcessAudit([string]$Title, [int64]$SinceMs) {
  $start = [DateTimeOffset]::FromUnixTimeMilliseconds($SinceMs - 2000).LocalDateTime
  $events = @(Get-WinEvent -FilterHashtable @{ LogName = 'Security'; Id = @(4688, 4689); StartTime = $start } -ErrorAction SilentlyContinue | Sort-Object RecordId)
  $rows = foreach ($event in $events) {
    $p = $event.Properties
    if ($event.Id -eq 4688) {
      [pscustomobject]@{ event = 'start'; time = $event.TimeCreated.ToString('HH:mm:ss.fff'); pid = [int64]$p[4].Value; image = [string]$p[5].Value; parentOrStatus = "parent $([int64]$p[7].Value)"; commandLine = [string]$p[8].Value }
    } else {
      [pscustomobject]@{ event = 'end'; time = $event.TimeCreated.ToString('HH:mm:ss.fff'); pid = [int64]$p[5].Value; image = [string]$p[6].Value; parentOrStatus = ('exit 0x{0:X}' -f [int64]$p[4].Value); commandLine = '' }
    }
  }
  Open-Group "$Title ($(@($rows).Count) events)"
  Write-Table @($rows)
  Close-Group
  return @($rows | ForEach-Object { "$($_.time) $($_.event) $($_.pid) $([IO.Path]::GetFileName($_.image)) $($_.parentOrStatus) $($_.commandLine)".Trim() })
}

function Invoke-Uninstaller($Entry, [string[]]$Arguments) {
  $timer = [System.Diagnostics.Stopwatch]::StartNew()
  $process = Start-Process -FilePath $Entry.uninstaller -ArgumentList $Arguments -PassThru
  $null = $process.Handle
  if (-not $process.WaitForExit(180000)) { Fail "$($Entry.uninstaller) did not exit in 180 s" }
  # NSIS uninstallers re-run themselves from %TEMP% (Au_.exe / Un_A.exe in ~nsu*) and return at once.
  do {
    Start-Sleep -Milliseconds 500
    $pending = @(Get-CimInstance Win32_Process | Where-Object { $_.Name -match '^(Au_|Un_[A-Z]?|uninstall|Uninstall ClipBoard Manager)\.exe$' -or "$($_.ExecutablePath)" -like '*\~nsu*' })
  } while ($pending.Count -gt 0 -and $timer.Elapsed.TotalSeconds -lt 180)
  if ($pending.Count) { Fail "Uninstaller still running after 180 s: $(($pending | ForEach-Object Name) -join ', ')" }
  return @{ exitCode = $process.ExitCode; seconds = [math]::Round($timer.Elapsed.TotalSeconds, 1) }
}

function Invoke-Installer([string]$Path) {
  $timer = [System.Diagnostics.Stopwatch]::StartNew()
  $process = Start-Process -FilePath $Path -ArgumentList '/S' -PassThru
  $null = $process.Handle
  if (-not $process.WaitForExit(300000)) { Save-Screenshot 'installer-timeout'; throw "$Path did not finish in 300 s" }
  return @{ exitCode = $process.ExitCode; seconds = [math]::Round($timer.Elapsed.TotalSeconds, 1) }
}

# Electron or Tauri started while the other app runs: does the second one keep running?
function Test-Coexistence($State, [string]$Second, [string]$Name) {
  $first = if ($Second -eq 'electron') { 'tauri' } else { 'electron' }
  $firstPids = @(Get-MainPids $State $first)
  $pipesBefore = @(Get-AppPipes)
  $launch = Start-AppProcess $State $Second $Name
  $timer = [System.Diagnostics.Stopwatch]::StartNew()
  while ($timer.Elapsed.TotalSeconds -lt $CoexistSeconds -and -not $launch.process.HasExited) { Start-Sleep -Milliseconds 250 }
  $secondAlive = -not $launch.process.HasExited
  $windows = @(Get-WindowTexts @(@($launch.pid) + @(Get-MainPids $State $Second) | Select-Object -Unique))
  Save-Screenshot $Name
  $result = [ordered]@{
    second = $Second; firstPids = $firstPids; firstStillAlive = (@(Get-MainPids $State $first).Count -gt 0); secondPid = $launch.pid
    secondAlive = $secondAlive; secondExitCode = if ($secondAlive) { $null } else { $launch.process.ExitCode }
    secondMainPids = @(Get-MainPids $State $Second); pipesBefore = $pipesBefore; pipesAfter = @(Get-AppPipes)
    windows = @($windows | ForEach-Object { "pid $($_.pid) [$($_.class)] '$($_.title)': $($_.texts)" })
    stderr = (Show-Log $launch.stderr)
  }
  $result.bothRunning = $result.firstStillAlive -and $secondAlive
  Write-Host "Coexistence ($Name): $($result | ConvertTo-Json -Depth 5)"
  return $result
}

# ---------------------------------------------------------------- phases

function Invoke-Environment($State) {
  $os = Get-CimInstance Win32_OperatingSystem
  $webView = foreach ($path in @('HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}',
      'HKLM:\SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}')) {
    $version = (Get-ItemProperty -LiteralPath $path -ErrorAction SilentlyContinue).pv
    if ($version) { $version }
  }
  $State.mode = $Mode
  $State.electronAtInstall = $ElectronAtInstall
  $State.size = $Size
  $State.marker = "run-$env:GITHUB_RUN_ID-$env:GITHUB_RUN_ATTEMPT-$Mode-$ElectronAtInstall"
  $State.environment = [ordered]@{ os = "$($os.Caption) $($os.Version) build $($os.BuildNumber)"; user = "$env:USERDOMAIN\$env:USERNAME"
    sessionId = (Get-Process -Id $PID).SessionId; webView2 = @($webView) -join ', '; appData = $env:APPDATA; localAppData = $env:LOCALAPPDATA }
  $State.environment | Format-List | Out-String -Width 300 | Write-Host
  if (@(Get-InstallEntries).Count) { throw "A ClipBoard Manager install already exists: $((Get-InstallEntries | ForEach-Object key) -join ', ')" }
  if (Test-Path $UserData) { throw "User data already exists at $UserData" }
  # The runner is elevated: WebView2 ignores WEBVIEW2_* variables, but honours this HKLM policy
  # for the exe file name. Only WebView2 reads it and it names clipboar.exe, so the Electron app
  # ("ClipBoard Manager.exe", its own --remote-debugging-port switch) is unaffected.
  $policyKey = 'HKLM:\SOFTWARE\Policies\Microsoft\Edge\WebView2\AdditionalBrowserArguments'
  New-Item -Path $policyKey -Force | Out-Null
  Set-ItemProperty -Path $policyKey -Name $TauriExeName -Value "--remote-debugging-port=$TauriPort"
  # Process creation and termination auditing (Security 4688/4689, command lines): shows which
  # process an uninstaller starts and which app processes end while it runs.
  foreach ($subcategory in @('{0CCE922B-69AE-11D9-BED3-505054503030}', '{0CCE922C-69AE-11D9-BED3-505054503030}')) {
    auditpol /set /subcategory:$subcategory /success:enable | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "auditpol /set $subcategory failed ($LASTEXITCODE)" }
  }
  $auditKey = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System\Audit'
  New-Item -Path $auditKey -Force | Out-Null
  Set-ItemProperty -Path $auditKey -Name ProcessCreationIncludeCmdLine_Enabled -Value 1 -Type DWord
  wevtutil sl Security /ms:268435456 | Out-Host
  $baseline = Get-Snapshot $State 'baseline'
  Show-Snapshot $baseline
  Save-Screenshot 'environment'
  $lines = @("### Upgrade from Electron 0.11.2 (WIN7): profile ``$Mode``, Electron ``$ElectronAtInstall`` during the Tauri install", '',
    "Runner: $($State.environment.os), user ``$($State.environment.user)``, session $($State.environment.sessionId), WebView2 $($State.environment.webView2).", '',
    '<details><summary>What the code says will happen (written before the run)</summary>', '', '| # | Expectation |', '| --- | --- |')
  foreach ($id in $Expectations.Keys) { $lines += "| $id | $(Format-Cell $Expectations[$id]) |" }
  Add-Summary ($lines + @('', '</details>', ''))
}

function Invoke-ElectronInstall($State) {
  $installer = Get-SingleInstaller $ElectronInstallerDir
  $sha = (Get-FileHash -LiteralPath $installer.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
  Write-Host "Electron installer: $($installer.FullName), $($installer.Length) bytes, SHA-256 $sha"
  $before = Get-Snapshot $State 'before-electron-install'
  $run = Invoke-Installer $installer.FullName
  Write-Host "Electron installer exit $($run.exitCode) after $($run.seconds) s"
  Start-Sleep -Seconds 3
  $entry = @(Get-InstallEntries | Where-Object app -eq 'electron')
  if ($entry.Count -ne 1) { throw "Expected one Electron uninstall entry, found $($entry.Count): $(Get-InstallEntries | ConvertTo-Json -Compress)" }
  $State.electronDir = $entry[0].dir
  $State.electronExe = Join-Path $entry[0].dir $ElectronExeName
  $State.electronEntry = $entry[0] | Select-Object * | ConvertTo-Json -Compress | ConvertFrom-Json -AsHashtable
  $started = @(Get-CmProcesses $State | Where-Object app -eq 'electron')
  if ($started.Count) { Write-Host "Started by the Electron installer: $(($started | ForEach-Object { "$($_.role)#$($_.pid)" }) -join ', ')"; Stop-App $State 'electron' }
  $files = @(Get-FileInventory $State.electronDir)
  $size = [int64]0; foreach ($f in $files) { $size += [int64]$f.size }
  Open-Group "Electron install folder $($State.electronDir) ($($files.Count) files, $size bytes)"; Write-Table ($files | Select-Object path, size, sha256); Close-Group
  $State.electronExeSha = (Get-FileHash -LiteralPath $State.electronExe -Algorithm SHA256).Hash.ToLowerInvariant()
  $State.electronFileCount = $files.Count
  $version = (Get-Item -LiteralPath $State.electronExe).VersionInfo
  $after = Get-Snapshot $State 'after-electron-install'
  Show-Snapshot $after
  $diff = Show-SnapshotDiff $before $after
  $shortcuts = @($after.shortcuts | Where-Object { (Get-AppOfPath $State $_.target) -eq 'electron' })
  $State.electronInstall = @{ exitCode = $run.exitCode; seconds = $run.seconds; installer = $installer.Name; sha256 = $sha; dir = $State.electronDir
    files = $files.Count; bytes = $size; startedByInstaller = ($started.Count -gt 0); productVersion = $version.ProductVersion
    shortcuts = @($shortcuts | ForEach-Object path); autostartAdded = @($diff.autostart.added); hostsAdded = @($diff.hosts.added) }
  $ok = $run.exitCode -eq 0 -and $State.electronDir -like '*\Programs\clipboard-manager' -and $started.Count -eq 0 -and
    @($shortcuts | Where-Object { $_.where -eq 'Programs' }).Count -ge 1 -and @($shortcuts | Where-Object { $_.where -like '*Desktop' }).Count -eq 0 -and
    @($diff.autostart.added).Count -eq 0 -and @($diff.hosts.added).Count -eq 0
  Set-Criterion $State 'E1' $(if ($ok) { 'pass' } else { 'fail' }) "exit $($run.exitCode) in $($run.seconds) s; dir ``$($State.electronDir)``; exe version $($version.ProductVersion); $($files.Count) files; started by the installer: $($started.Count -gt 0); shortcuts: $(($shortcuts | ForEach-Object { "$($_.where): $($_.path)" }) -join '; '); Run/host entries added by the installer: $(@($diff.autostart.added).Count)/$(@($diff.hosts.added).Count); uninstall key ``$($entry[0].key)``"
  Add-Summary @("- **Electron installer** ``$($installer.Name)`` (SHA-256 ``$sha``): exit $($run.exitCode) in $($run.seconds) s to ``$($State.electronDir)``, product version $($version.ProductVersion), $($files.Count) files ($([math]::Round($size / 1MB, 1)) MiB); uninstall key ``$($entry[0].key)``; shortcuts: $(($shortcuts | ForEach-Object { Format-Code $_.path }) -join ', '); app started by the installer: $($started.Count -gt 0).", '')
}

function Invoke-ElectronData($State) {
  $launch = Start-AppProcess $State 'electron' 'electron-first' -DevTools
  $setup = Invoke-Driver 'electron-setup' 'electron-setup' @('--port', "$ElectronPort", '--mode', $Mode, '--passphrase', $Passphrase)
  if ($setup.exitCode -ne 0) { Save-Screenshot 'electron-setup-failed'; Show-Log $launch.stderr | Out-Null; throw "Electron first run failed: $($setup.error)" }
  Write-Host "Electron first run done (mode $Mode); onboarding after: $($setup.onboardingAfter | ConvertTo-Json -Compress)"
  $created = Invoke-Driver 'create' 'electron-create' @('--port', "$ElectronPort", '--exe', $State.electronExe, '--marker', $State.marker)
  Save-Screenshot 'electron-data-created'
  if ($created.exitCode -ne 0) { Show-Log $launch.stderr | Out-Null; throw "Creating data in Electron failed: $($created.error)" }
  $State.expectedPath = Join-Path $Out 'expected.json'
  $expected = Get-Content -Raw $State.expectedPath | ConvertFrom-Json -AsHashtable
  Show-Items 'Items Electron shows after the data was created' $created
  Start-Sleep -Seconds 3
  $running = Get-Snapshot $State 'electron-running' -WithFiles
  Show-Snapshot $running
  # Where the data is and whether it is encrypted: look for the probe texts in every user-data file.
  $needles = @('WIN7 probe 5: pinned in Electron', 'WIN7 probe 6: Quick Slot 1 in Electron', 'WIN7 upgrade probe 1') | ForEach-Object { , [System.Text.Encoding]::UTF8.GetBytes($_) }
  $plainHits = [System.Collections.Generic.List[string]]::new()
  foreach ($file in @(Get-ChildItem -LiteralPath $UserData -Recurse -File -Force -ErrorAction SilentlyContinue | Where-Object { $_.Length -lt 20MB })) {
    try { $bytes = [System.IO.File]::ReadAllBytes($file.FullName) } catch { continue }
    $text = [System.Text.Encoding]::Latin1.GetString($bytes)
    foreach ($needle in $needles) {
      if ($text.Contains([System.Text.Encoding]::Latin1.GetString($needle))) { $plainHits.Add($file.FullName.Substring($UserData.Length + 1)); break }
    }
  }
  $manifestText = Get-Content -Raw (Join-Path $UserData 'profile\manifest.json') -ErrorAction SilentlyContinue
  $manifest = try { $manifestText | ConvertFrom-Json -AsHashtable } catch { $null }
  $localState = try { Get-Content -Raw (Join-Path $UserData 'Local State') | ConvertFrom-Json -AsHashtable } catch { $null }
  $osCrypt = if ($localState -and $localState.os_crypt -and $localState.os_crypt.encrypted_key) { $localState.os_crypt.encrypted_key } else { $null }
  $osCryptPrefix = if ($osCrypt) { [System.Text.Encoding]::ASCII.GetString([Convert]::FromBase64String($osCrypt)[0..4]) } else { '<none>' }
  Open-Group 'profile\manifest.json and other app files (as Electron wrote them)'
  Write-Host "manifest.json: $manifestText"
  Write-Host "settings\desktop.json: $(Get-Content -Raw (Join-Path $UserData 'settings\desktop.json') -ErrorAction SilentlyContinue)"
  Write-Host "onboarding.json: $(Get-Content -Raw (Join-Path $UserData 'onboarding.json') -ErrorAction SilentlyContinue)"
  Write-Host "Local State os_crypt.encrypted_key: $(if ($osCrypt) { "$($osCrypt.Length) base64 chars, prefix '$osCryptPrefix'" } else { 'absent' })"
  Close-Group
  Show-Inventory 'Electron user data after the data was created (app running)' $running.userData
  $cryptoText = "$($manifest | ConvertTo-Json -Depth 6 -Compress)"
  $slots = @([regex]::Matches($cryptoText, '"kind":"([a-z-]+)"') | ForEach-Object { $_.Groups[1].Value } | Select-Object -Unique)
  # At rest = the history store; hits elsewhere (Chromium state, settings) are listed, not judged.
  $encryptedAtRest = @($plainHits | Where-Object { $_ -like 'profile\*' }).Count -eq 0
  $electronAutostart = @($running.autostart | Where-Object clipboardManager)
  $electronHosts = @($running.hosts | Where-Object present)
  $State.electronData = @{ items = @($expected.items).Count; pinned = $expected.pinnedId; slot = $expected.slot; snippet = $expected.snippet; shared = $expected.shared
    desktop = $expected.desktop; crypto = $created.crypto; plaintextFiles = @($plainHits); wrappingKinds = $slots; osCryptPrefix = $osCryptPrefix
    autostart = @($electronAutostart | ForEach-Object { "$($_.source)\$($_.name) = $($_.command)" }); hosts = @($electronHosts | ForEach-Object { "$($_.browser) -> $($_.hostPath)" })
    files = @($running.userData).Count }
  $modeOk = if ($Mode -eq 'encrypted') { $encryptedAtRest -and $created.crypto.mode -eq 'encrypted' } else { -not $encryptedAtRest -and $created.crypto.mode -eq 'plain' }
  $dataOk = $created.comparison -and $created.comparison.ok -and @($expected.items).Count -eq 6 -and $expected.pinnedId -and $expected.slot
  Set-Criterion $State 'E2' $(if ($dataOk -and $modeOk -and $electronAutostart.Count -ge 1) { 'pass' } else { 'fail' }) "$(@($expected.items).Count) clipboard captures ($((@($expected.items) | ForEach-Object { "$($_.key):$($_.type)" }) -join ', ')), pinned, Quick Slot 1, snippet tag: $([bool]$expected.snippet), settings changed: $((@($expected.shared.Keys) + @($expected.desktop.Keys)) -join ', '); read back through Electron: $(Format-Comparison $created.comparison). Data in ``$UserData`` ($(@($running.userData).Count) files). Crypto: $($created.crypto | ConvertTo-Json -Compress); wrapping slots: $($slots -join ', '); Local State key prefix '$osCryptPrefix'; files holding probe text in clear: $(if ($plainHits.Count) { $plainHits -join ', ' } else { 'none' }). Electron autostart: $($State.electronData.autostart -join '; '); hosts: $(if ($electronHosts.Count) { $State.electronData.hosts -join '; ' } else { 'none registered' })"
  Add-Summary @("- **Electron data** ($Mode profile): $(@($expected.items).Count) items captured from the clipboard, 1 pinned, Quick Slot 1, snippet tag ``win7-sig``: $([bool]$expected.snippet), settings $((@($expected.shared.Keys) + @($expected.desktop.Keys)) -join ', ') changed. Stored in ``$UserData``: $(@($running.userData).Count) files. At rest: $(if ($encryptedAtRest) { "**encrypted** (no probe text in any file; slots $($slots -join ', '); DPAPI key in ``Local State``, prefix ``$osCryptPrefix``)" } else { "**in clear** (probe text found in $($plainHits.Count) files, e.g. ``$($plainHits[0])``)" }). Electron wrote autostart ``$($State.electronData.autostart -join '; ')`` and hosts $(if ($electronHosts.Count) { Format-Code ($State.electronData.hosts -join '; ') } else { 'none' }).", '')
  if ($ElectronAtInstall -eq 'closed') {
    Stop-App $State 'electron'
    Show-Log $launch.stderr | Out-Null
  } else {
    Write-Host "Electron left running (pid $($launch.pid)) for the Tauri install."
  }
  $State.electronClosedFiles = @(Get-FileInventory $UserData)
}

function Invoke-TauriInstall($State) {
  $installer = Get-SingleInstaller $TauriInstallerDir
  $sha = (Get-FileHash -LiteralPath $installer.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
  # The runner ends a step's processes with the step, so the "running" variant starts Electron here.
  if ($ElectronAtInstall -eq 'running' -and @(Get-MainPids $State 'electron').Count -eq 0) {
    $null = Wait-Pipe (Start-AppProcess $State 'electron' 'electron-before-tauri-install')
  }
  $electronBefore = @(Get-MainPids $State 'electron')
  Write-Host "Tauri installer $($installer.Name) SHA-256 $sha; Electron main processes before: $($electronBefore -join ', ')"
  if ($ElectronAtInstall -eq 'running' -and $electronBefore.Count -eq 0) { throw 'Electron should be running for this variant but is not' }
  $electronAny = @(Get-CmProcesses $State | Where-Object app -eq 'electron')
  if ($ElectronAtInstall -eq 'closed' -and $electronAny.Count) { throw "Electron should be closed for this variant but runs: $(($electronAny | ForEach-Object { "$($_.role)#$($_.pid) $($_.path)" }) -join ', ')" }
  $filesBefore = @(Get-FileInventory $UserData)
  $before = Get-Snapshot $State 'before-tauri-install'
  $run = Invoke-Installer $installer.FullName
  Start-Sleep -Seconds 3
  Save-Screenshot 'after-tauri-install'
  $electronAfter = @(Get-MainPids $State 'electron')
  $entries = @(Get-InstallEntries)
  $tauri = @($entries | Where-Object app -eq 'tauri')
  if ($tauri.Count -ne 1) { throw "Expected one Tauri uninstall entry, found $($tauri.Count): $($entries | ConvertTo-Json -Compress)" }
  $State.tauriDir = $tauri[0].dir
  $State.tauriExe = Join-Path $tauri[0].dir $TauriExeName
  $State.tauriUninstaller = $tauri[0].uninstaller
  $started = @(Get-CmProcesses $State | Where-Object app -eq 'tauri')
  if ($started.Count) { Write-Host "Started by the Tauri installer: $(($started | ForEach-Object { "$($_.role)#$($_.pid)" }) -join ', ')"; Stop-App $State 'tauri' }
  $after = Get-Snapshot $State 'after-tauri-install'
  Show-Snapshot $after
  $diff = Show-SnapshotDiff $before $after
  $electronFiles = @(Get-FileInventory $State.electronDir)
  $electronExeSha = if (Test-Path $State.electronExe) { (Get-FileHash -LiteralPath $State.electronExe -Algorithm SHA256).Hash.ToLowerInvariant() } else { '<missing>' }
  $electronShortcuts = @($after.shortcuts | Where-Object { (Get-AppOfPath $State $_.target) -eq 'electron' })
  $tauriShortcuts = @($after.shortcuts | Where-Object { (Get-AppOfPath $State $_.target) -eq 'tauri' })
  $dataDiff = Compare-Inventory $filesBefore (Get-FileInventory $UserData)
  $tauriFiles = @(Get-FileInventory $State.tauriDir)
  Open-Group "Tauri install folder $($State.tauriDir) ($($tauriFiles.Count) files)"; Write-Table ($tauriFiles | Select-Object path, size, sha256); Close-Group
  $electronKept = (@($entries | Where-Object app -eq 'electron').Count -eq 1) -and $electronExeSha -eq $State.electronExeSha -and $electronFiles.Count -eq $State.electronFileCount
  $electronStillRunning = $electronBefore.Count -eq 0 -or ($electronAfter.Count -gt 0 -and @($electronBefore | Where-Object { $_ -in $electronAfter }).Count -eq $electronBefore.Count)
  $State.tauriInstall = @{ exitCode = $run.exitCode; seconds = $run.seconds; sha256 = $sha; dir = $State.tauriDir; entries = @($entries | ForEach-Object { "$($_.app): $($_.key)" })
    electronBefore = $electronBefore; electronAfter = $electronAfter; electronKept = $electronKept; startedByInstaller = ($started.Count -gt 0)
    electronShortcuts = @($electronShortcuts | ForEach-Object { "$($_.path) -> $($_.target) (exists $($_.targetExists))" })
    tauriShortcuts = @($tauriShortcuts | ForEach-Object { "$($_.path) -> $($_.target)" })
    autostartChanges = @(@($diff.autostart.removed | ForEach-Object { "- $_" }) + @($diff.autostart.added | ForEach-Object { "+ $_" }))
    hostChanges = @(@($diff.hosts.removed | ForEach-Object { "- $_" }) + @($diff.hosts.added | ForEach-Object { "+ $_" }))
    userDataChanged = @($dataDiff.changed) + @($dataDiff.removed) }
  $besideOk = $run.exitCode -eq 0 -and $State.tauriDir -like "*\AppData\Local\$ProductName" -and $electronKept -and -not $State.tauriInstall.startedByInstaller -and
    @($electronShortcuts | Where-Object targetExists).Count -ge 1 -and @($diff.autostart.added).Count -eq 0 -and @($diff.autostart.removed).Count -eq 0 -and
    @($diff.hosts.added).Count -eq 0 -and @($diff.hosts.removed).Count -eq 0 -and @($tauriShortcuts | Where-Object { $_.where -eq 'Desktop' }).Count -eq 1 -and
    @($tauriShortcuts | Where-Object { $_.where -eq 'Programs' }).Count -eq 1
  Set-Criterion $State 'T1' $(if ($besideOk) { 'pass' } else { 'fail' }) "exit $($run.exitCode) in $($run.seconds) s to ``$($State.tauriDir)``; uninstall entries: $($State.tauriInstall.entries -join '; '); Electron install intact (entry, $($electronFiles.Count) files, exe hash): $electronKept; Electron shortcuts: $($State.tauriInstall.electronShortcuts -join '; '); Tauri shortcuts: $($State.tauriInstall.tauriShortcuts -join '; '); Run/StartupApproved changes: $(if ($State.tauriInstall.autostartChanges.Count) { $State.tauriInstall.autostartChanges -join ' ' } else { 'none' }); host-registration changes: $(if ($State.tauriInstall.hostChanges.Count) { $State.tauriInstall.hostChanges -join ' ' } else { 'none' }); app started by the installer: $($State.tauriInstall.startedByInstaller); user-data files changed by the installer: $(@($State.tauriInstall.userDataChanged).Count)"
  if ($ElectronAtInstall -eq 'running') {
    Set-Criterion $State 'T1-running' $(if ($electronStillRunning) { 'pass' } else { 'fail' }) "Electron main pid(s) before the install $($electronBefore -join ', '), after $($electronAfter -join ', '): $(if ($electronStillRunning) { 'kept running' } else { '**stopped by the Tauri installer**' })"
  }
  Add-Summary @("- **Tauri installer** with Electron $ElectronAtInstall`: exit $($run.exitCode) in $($run.seconds) s to ``$($State.tauriDir)``; installs **beside** Electron: $electronKept (two uninstall entries: $($State.tauriInstall.entries -join '; ')); Electron $(if ($ElectronAtInstall -eq 'running') { "still running after the install: **$electronStillRunning**" } else { 'was closed' }). Shortcuts: Electron $(($State.tauriInstall.electronShortcuts | ForEach-Object { Format-Code $_ }) -join ', '); Tauri $(($State.tauriInstall.tauriShortcuts | ForEach-Object { Format-Code $_ }) -join ', '). Autostart and host registrations changed by the installer: $(if ($State.tauriInstall.autostartChanges.Count + $State.tauriInstall.hostChanges.Count) { (@($State.tauriInstall.autostartChanges) + @($State.tauriInstall.hostChanges)) -join ' ' } else { 'none' }).", '')
}

function Invoke-TauriFirstStart($State) {
  if (-not $State.tauriExe) { throw 'The Tauri app is not installed' }
  if ($ElectronAtInstall -eq 'running') {
    # Variant "running": what does a Tauri start do while Electron runs? The runner ends a step's
    # processes with the step, so Electron is started here, like in the tauri-install step.
    if (@(Get-MainPids $State 'electron').Count -eq 0) {
      $null = Wait-Pipe (Start-AppProcess $State 'electron' 'electron-before-tauri-second')
      # Electron writes its Run value and host registration at start; let that settle first.
      Start-Sleep -Seconds 5
    }
    if (@(Get-MainPids $State 'electron').Count -eq 0) { throw 'Electron should be running for the Tauri start but is not' }
    # Hash baseline before any Tauri start, Electron running and settled: the refused start must
    # change no app-data file.
    $baseline = @(Get-FileInventory $UserData)
    $snapshotBefore = Get-Snapshot $State 'before-tauri-start-with-electron'
    $attempt = Test-Coexistence $State 'tauri' 'tauri-while-electron-runs'
    $snapshotAfter = Get-Snapshot $State 'after-tauri-start-with-electron'
    $diff = Show-SnapshotDiff $snapshotBefore $snapshotAfter
    $dialog = @($attempt.windows | Where-Object { $_ -match 'installazione sta usando il profilo|Another desktop installation' })
    # A Tauri process waiting in that dialog has not started its runtime: no capture, no tray.
    $attempt.blockedByDialog = $dialog.Count -ge 1
    Stop-App $State 'tauri'
    $probeChanges = @(Get-InventoryChanges $baseline @(Get-FileInventory $UserData))
    $attempt.appDataChanges = $probeChanges
    $State.tauriWhileElectron = $attempt
    $ok = $attempt.firstStillAlive -and $dialog.Count -ge 1 -and @($diff.autostart.added).Count -eq 0 -and @($diff.hosts.added).Count -eq 0 -and $probeChanges.Count -eq 0
    Set-Criterion $State 'T3-tauri-second' $(if ($ok) { 'pass' } else { 'fail' }) "Tauri started while Electron runs: Tauri process alive after $CoexistSeconds s: $($attempt.secondAlive) (exit code $($attempt.secondExitCode)); Electron still running: $($attempt.firstStillAlive); Tauri windows: $(if ($attempt.windows.Count) { $attempt.windows -join ' || ' } else { 'none' }); pipes $($attempt.pipesBefore -join ',') -> $($attempt.pipesAfter -join ','); Run/host changes by that start: $(@($diff.autostart.added).Count)/$(@($diff.hosts.added).Count); app-data files changed by that start (hashes): $(if ($probeChanges.Count) { $probeChanges -join ', ' } else { 'none' }); stderr: $($attempt.stderr)"
    Stop-App $State 'electron'
  } else {
    # Hash baseline before any Tauri start: Electron's files as it left them, before the Tauri installer ran.
    $baseline = @($State.electronClosedFiles)
  }
  if ((Get-AppPipes).Count) { throw "An app pipe is listed before the Tauri first start: $((Get-AppPipes) -join ', ')" }
  $filesBefore = @(Get-FileInventory $UserData)
  Show-Inventory 'User data before the Tauri first start (Electron closed)' $filesBefore
  $installerChanges = @(Get-InventoryChanges $baseline $filesBefore)
  Write-Host "App-data changes from the baseline (before any Tauri start) to just before the Tauri first start: $(if ($installerChanges.Count) { $installerChanges -join ', ' } else { 'none' })"
  $before = Get-Snapshot $State 'before-tauri-first-start'
  $launch = Start-AppProcess $State 'tauri' 'tauri-first'
  $readyMs = $null
  try { $readyMs = Wait-Pipe $launch } catch { Write-Host "::warning::$($_.Exception.Message)" }
  $pages = try { @(Invoke-RestMethod "http://127.0.0.1:$TauriPort/json/list" -TimeoutSec 10 | ForEach-Object url) } catch { @("<DevTools endpoint: $($_.Exception.Message)>") }
  Write-Host "Tauri pipe after $readyMs ms; WebView2 pages: $($pages -join ', ')"
  $firstRunShown = @($pages | Where-Object { $_ -match 'first-run' }).Count -gt 0
  Save-Screenshot 'tauri-first-start'
  $read = Invoke-Driver 'read' 'tauri-first-start' @('--port', "$TauriPort", '--exe', $State.tauriExe, '--expect', $State.expectedPath, '--unlock', '--passphrase', $Passphrase)
  Show-Items 'Items the Tauri app shows on its first start' $read
  $pagesAfter = try { @(Invoke-RestMethod "http://127.0.0.1:$TauriPort/json/list" -TimeoutSec 10 | ForEach-Object url) } catch { @() }
  $onboardingShown = @($pagesAfter | Where-Object { $_ -match 'onboarding' }).Count -gt 0
  $running = Get-Snapshot $State 'tauri-running'
  Show-Snapshot $running
  $diffRunning = Show-SnapshotDiff $before $running
  # Electron started while Tauri runs: hashed before and after (files Tauri holds open read as
  # unreadable both times; the gate after Tauri stops covers them).
  $beforeSecond = @(Get-FileInventory $UserData)
  $coexist = Test-Coexistence $State 'electron' 'electron-while-tauri-runs'
  $secondAll = @(Get-InventoryChanges $beforeSecond @(Get-FileInventory $UserData) -AllCategories)
  $secondAppChanges = @($secondAll | Where-Object { (Get-DataCategory $_.Substring(2)) -notin @('Chromium runtime state', 'profile lock') })
  $coexist.lockRefused = "$($coexist.stderr)" -match 'process_singleton_win\.cc.*Lock file can not be created'
  $coexist.appDataChanges = $secondAppChanges
  $coexist.otherChanges = @($secondAll | Where-Object { $_ -notin $secondAppChanges })
  $State.electronWhileTauri = $coexist
  Stop-App $State 'tauri'
  $stderr = Show-Log $launch.stderr
  $filesAfter = @(Get-FileInventory $UserData)
  Show-Inventory 'User data after the Tauri first start (Tauri stopped)' $filesAfter
  $fileDiff = Compare-Inventory $filesBefore $filesAfter
  $appData = { param($path) (Get-DataCategory $path) -notin @('Chromium runtime state', 'profile lock') }
  $changedApp = @($fileDiff.changed | Where-Object { & $appData $_ })
  $removedApp = @($fileDiff.removed | Where-Object { & $appData $_ })
  $addedApp = @($fileDiff.added | Where-Object { & $appData $_ })
  $otherChanges = @(@($fileDiff.changed) + @($fileDiff.removed) | Where-Object { -not (& $appData $_) })
  Open-Group 'Electron user-data files: before vs after the Tauri first start'
  Write-Host "unchanged: $($fileDiff.unchanged)"
  Write-Host "changed app-data files ($($changedApp.Count)):"; $changedApp | ForEach-Object { Write-Host "  ~ $_" }
  Write-Host "removed app-data files ($($removedApp.Count)):"; $removedApp | ForEach-Object { Write-Host "  - $_" }
  Write-Host "added app-data files ($($addedApp.Count)):"; $addedApp | ForEach-Object { Write-Host "  + $_" }
  Write-Host "changed or removed Chromium/lock files ($($otherChanges.Count)):"; $otherChanges | ForEach-Object { Write-Host "  ~ $_" }
  Close-Group
  # T2-files: every app-data change from the baseline (before any Tauri start) to after the first
  # start, and every change of any category during the first start (Electron closed) except those
  # made by Electron's own refused start, must be on the allow-list.
  $tauriWrites = @(@(Get-InventoryChanges $baseline $filesAfter) + @(Get-InventoryChanges $filesBefore $filesAfter -AllCategories | Where-Object { $_ -notin $coexist.otherChanges }) | Select-Object -Unique)
  $allowed = @($tauriWrites | Where-Object { $TauriFirstStartWrites.Contains($_.Substring(2)) })
  $unexplained = @($tauriWrites | Where-Object { -not $TauriFirstStartWrites.Contains($_.Substring(2)) })
  Write-Host "Allow-list of Electron user-data files the Tauri first start may write: $(if ($TauriFirstStartWrites.Count) { ($TauriFirstStartWrites.Keys | ForEach-Object { "$_ ($($TauriFirstStartWrites[$_]))" }) -join '; ' } else { 'empty (none)' })"
  Write-Host "Changes attributed to Tauri: allowed $($allowed.Count)$(if ($allowed.Count) { " ($($allowed -join ', '))" }); unexplained $($unexplained.Count)$(if ($unexplained.Count) { " ($($unexplained -join ', '))" })"
  $localStateChanged = 'Local State' -in @(@($fileDiff.changed) + @($fileDiff.removed))
  $comparison = $read.comparison
  $autoUnlocked = if ($Mode -eq 'encrypted') { $read.crypto -and -not $read.crypto.error -and $read.crypto.mode -eq 'encrypted' -and -not $read.crypto.locked } else { $null }
  $State.tauriFirstStart = @{ readyMs = $readyMs; pages = $pages; firstRunShown = $firstRunShown; onboardingShown = $onboardingShown; driverError = $read.error
    crypto = $read.crypto; autoUnlocked = $autoUnlocked; unlock = $read.unlock; comparison = $comparison; items = @($read.items).Count; stderr = $stderr
    changedFiles = $changedApp; removedFiles = $removedApp; addedFiles = $addedApp; otherChanges = $otherChanges; localStateChanged = $localStateChanged; unexplained = $unexplained
    autostartChanges = @(@($diffRunning.autostart.removed | ForEach-Object { "- $_" }) + @($diffRunning.autostart.added | ForEach-Object { "+ $_" }))
    hostChanges = @(@($diffRunning.hosts.removed | ForEach-Object { "- $_" }) + @($diffRunning.hosts.added | ForEach-Object { "+ $_" })) }
  $opened = $readyMs -and -not $firstRunShown -and -not $read.error
  $unlockOk = $Mode -ne 'encrypted' -or $autoUnlocked
  Set-Criterion $State 'T2-open' $(if ($opened -and $unlockOk -and -not $onboardingShown) { 'pass' } else { 'fail' }) "pipe after $readyMs ms; first-run window shown: $firstRunShown; onboarding shown: $onboardingShown; pages: $($pages -join ', '); crypto: $($read.crypto | ConvertTo-Json -Compress)$(if ($read.unlock) { "; unlocked only with the passphrase: $($read.unlock | ConvertTo-Json -Compress)" }); driver error: $(if ($read.error) { $read.error } else { 'none' }); stderr: $(if ($stderr) { $stderr -replace '\s+', ' ' } else { 'empty' })"
  Set-Criterion $State 'T2-data' $(if ($comparison -and $comparison.ok) { 'pass' } else { 'fail' }) "read through the Tauri app ($(@($read.items).Count) items): $(Format-Comparison $comparison)"
  Set-Criterion $State 'T2-files' $(if ($unexplained.Count) { 'fail' } else { 'pass' }) "changes attributed to Tauri (app data since the baseline before any Tauri start, every file during the first start): $(if ($unexplained.Count) { "UNEXPLAINED $($unexplained -join ', ')" } else { 'none unexplained' }); allowed: $(if ($allowed.Count) { $allowed -join ', ' } else { 'none' }); allow-list: $(if ($TauriFirstStartWrites.Count) { @($TauriFirstStartWrites.Keys) -join ', ' } else { 'empty' }); before/after the first start: $($fileDiff.unchanged) unchanged, $($changedApp.Count) app-data changed, $($removedApp.Count) removed, $($addedApp.Count) added; Local State changed: $localStateChanged; Chromium/lock files changed or removed: $($otherChanges.Count)"
  $electronRefused = -not $coexist.bothRunning -and $coexist.firstStillAlive -and $coexist.lockRefused -and $secondAppChanges.Count -eq 0
  Set-Criterion $State 'T3-electron-second' $(if ($electronRefused) { 'pass' } else { 'fail' }) "Electron started while Tauri runs: Electron alive after $CoexistSeconds s: $($coexist.secondAlive) (exit code $($coexist.secondExitCode)); Tauri still running: $($coexist.firstStillAlive); refused by the profile lock (process_singleton_win.cc 'Lock file can not be created' in its output): $($coexist.lockRefused); app-data files changed by that start (hashes): $(if ($secondAppChanges.Count) { $secondAppChanges -join ', ' } else { 'none' }); Chromium files it changed: $(if ($coexist.otherChanges.Count) { $coexist.otherChanges -join ', ' } else { 'none' }); Electron windows: $(if ($coexist.windows.Count) { $coexist.windows -join ' || ' } else { 'none' }); pipes $($coexist.pipesBefore -join ',') -> $($coexist.pipesAfter -join ','); stderr: $($coexist.stderr)"
  Add-Summary @("- **Tauri first start** on the Electron profile: ready after $readyMs ms, first-run window: $firstRunShown, onboarding: $onboardingShown$(if ($Mode -eq 'encrypted') { ", unlocked automatically from Electron's key: **$autoUnlocked**" }). Items through the Tauri app: **$(Format-Comparison $comparison)**. Electron data files: $(if ($changedApp.Count + $removedApp.Count + $addedApp.Count) { "**not byte-identical**: $($changedApp.Count) changed, $($removedApp.Count) removed, $($addedApp.Count) added" } else { 'byte-identical' }) (Local State changed: $localStateChanged). Electron started while Tauri runs: $(if ($coexist.secondAlive) { '**kept running**' } else { "exited (code $($coexist.secondExitCode))" }).", '')
  Stop-App $State 'electron'
}

function Invoke-Autostart($State) {
  $entries = @(Get-Autostart $State)
  Open-Group 'Every Run/RunOnce value (HKCU, HKLM, WOW6432Node) and Startup-folder file'
  Write-Table ($entries | Select-Object source, name, command, exeExists, approved, enabled, app, clipboardManager)
  Write-Host '-- StartupApproved values'
  foreach ($label in $ApprovedKeys.Keys) { Get-RegistryValues $ApprovedKeys[$label] | ForEach-Object { Write-Host "  $label\$($_.name) = $($_.data)" } }
  Close-Group
  $managers = @($entries | Where-Object { $_.clipboardManager })
  $effective = @($managers | Where-Object { $_.enabled -and $_.exeExists })
  $apps = @($effective | ForEach-Object app | Select-Object -Unique)
  $State.autostart = @{ entries = @($managers | ForEach-Object { "$($_.source)\$($_.name) = $($_.command) (enabled $($_.enabled), exe exists $($_.exeExists), $($_.app))" }); effective = $effective.Count; apps = $apps }
  # The single logon entry must start the installed app itself, from the HKCU Run value both apps write.
  $runExact = $effective.Count -eq 1 -and $effective[0].source -eq 'HKCU\Run' -and $State.tauriExe -and
    [string]::Equals([System.IO.Path]::GetFullPath($effective[0].exe), [System.IO.Path]::GetFullPath($State.tauriExe), [StringComparison]::OrdinalIgnoreCase)
  $ok = $effective.Count -eq 1 -and $apps -contains 'tauri' -and $runExact
  Set-Criterion $State 'A1' $(if ($ok) { 'pass' } else { 'fail' }) "clipboard-manager autostart entries after the upgrade: $(if ($managers.Count) { $State.autostart.entries -join '; ' } else { 'none' }); effective at logon (enabled, target exists): $($effective.Count) ($($apps -join ', ')); the one entry is HKCU\Run starting exactly $($State.tauriExe): $runExact"
  Add-Summary @("- **Autostart after the upgrade**: $($effective.Count) clipboard manager(s) start at logon$(if ($effective.Count) { ": $(($effective | ForEach-Object { "``$($_.source)\$($_.name)`` -> ``$($_.command)`` ($($_.app))" }) -join ', ')" }); Startup folders: $(@($entries | Where-Object { $_.source -like '*Startup' }).Count) files.", '')
}

function Invoke-UninstallTauri($State) {
  $electronLaunch = Start-AppProcess $State 'electron' 'electron-after-tauri' -DevTools
  $electronReady = $null
  try { $electronReady = Wait-Pipe $electronLaunch } catch { Write-Host "::warning::$($_.Exception.Message)" }
  $electronRead = Invoke-Driver 'read' 'electron-after-tauri' @('--port', "$ElectronPort", '--exe', $State.electronExe, '--expect', $State.expectedPath)
  Show-Items 'Items Electron shows after the Tauri first start' $electronRead
  $before = Get-Snapshot $State 'before-tauri-uninstall' -WithFiles
  Show-Snapshot $before
  $entry = @(Get-InstallEntries | Where-Object app -eq 'tauri')[0]
  $electronPids = @(Get-MainPids $State 'electron')
  $uninstallStartMs = Get-NowMs
  $run = Invoke-Uninstaller $entry @('/S')
  $State.uninstallTauriProcesses = @(Show-ProcessAudit "Processes started and ended during the Tauri uninstall (Security 4688/4689; Electron main pid(s) $($electronPids -join ', '))" $uninstallStartMs)
  Start-Sleep -Seconds 3
  Save-Screenshot 'after-tauri-uninstall'
  $electronAfter = @(Get-MainPids $State 'electron')
  $after = Get-Snapshot $State 'after-tauri-uninstall' -WithFiles
  Show-Snapshot $after
  $diff = Show-SnapshotDiff $before $after
  $files = Compare-Inventory $before.userData $after.userData
  $tauriLeft = Test-Path -LiteralPath $State.tauriDir
  $tauriExeLeft = Test-Path -LiteralPath $State.tauriExe
  $tauriEntriesLeft = @(Get-InstallEntries | Where-Object app -eq 'tauri')
  $electronAlive = $electronPids.Count -gt 0 -and @($electronPids | Where-Object { $_ -in $electronAfter }).Count -eq $electronPids.Count
  $relaunched = $false
  if (-not $electronAlive) { Stop-App $State 'electron'; $electronLaunch = Start-AppProcess $State 'electron' 'electron-after-tauri-uninstall' -DevTools; $relaunched = $true; try { $null = Wait-Pipe $electronLaunch } catch { Write-Host "::warning::$($_.Exception.Message)" } }
  $electronReadAfter = Invoke-Driver 'read' 'electron-after-tauri-uninstall' @('--port', "$ElectronPort", '--exe', $State.electronExe, '--expect', $State.expectedPath)
  Show-Items 'Items Electron shows after the Tauri uninstall' $electronReadAfter
  $electronShortcuts = @($after.shortcuts | Where-Object { (Get-AppOfPath $State $_.target) -eq 'electron' -and $_.targetExists })
  $tauriShortcutsLeft = @($after.shortcuts | Where-Object { (Get-AppOfPath $State $_.target) -eq 'tauri' })
  $electronAutostart = @($after.autostart | Where-Object { $_.clipboardManager -and $_.app -eq 'electron' -and $_.exeExists })
  $electronHosts = @($after.hosts | Where-Object { $_.present -and $_.app -eq 'electron' -and $_.hostExists })
  $hostsBeforeElectron = @($before.hosts | Where-Object { $_.present -and $_.app -eq 'electron' })
  $profileFilesLost = @($files.removed | Where-Object { (Get-DataCategory $_) -notin @('Chromium runtime state', 'profile lock') })
  Stop-App $State 'electron'
  $State.uninstallTauri = @{ exitCode = $run.exitCode; seconds = $run.seconds; electronAlive = $electronAlive; relaunched = $relaunched; tauriDirLeft = $tauriLeft
    electronBefore = $electronRead.comparison; electronAfter = $electronReadAfter.comparison; electronReadyMs = $electronReady
    autostartChanges = @(@($diff.autostart.removed | ForEach-Object { "- $_" }) + @($diff.autostart.added | ForEach-Object { "+ $_" }))
    hostChanges = @(@($diff.hosts.removed | ForEach-Object { "- $_" }) + @($diff.hosts.added | ForEach-Object { "+ $_" }))
    shortcutChanges = @(@($diff.shortcuts.removed | ForEach-Object { "- $_" }) + @($diff.shortcuts.added | ForEach-Object { "+ $_" }))
    profileFilesLost = $profileFilesLost }
  # The Tauri hooks must not stop anything by image name (taskkill /IM would hit Electron).
  $nameKills = @($State.uninstallTauriProcesses | Where-Object { $_ -match ' start \d+ taskkill\.exe ' })
  $ok = $run.exitCode -eq 0 -and $electronAlive -and $electronRead.comparison.ok -and $electronReadAfter.comparison.ok -and $electronShortcuts.Count -ge 1 -and
    $tauriShortcutsLeft.Count -eq 0 -and $electronAutostart.Count -ge 1 -and $electronHosts.Count -eq $hostsBeforeElectron.Count -and $profileFilesLost.Count -eq 0 -and
    $nameKills.Count -eq 0 -and -not $tauriLeft -and -not $tauriExeLeft -and $tauriEntriesLeft.Count -eq 0
  Set-Criterion $State 'U1' $(if ($ok) { 'pass' } else { 'fail' }) "Electron on the profile after the Tauri first start: $(Format-Comparison $electronRead.comparison). Tauri uninstall with Electron running: exit $($run.exitCode) in $($run.seconds) s; Electron main pid(s) before $($electronPids -join ', '), after $($electronAfter -join ', '): kept running: $electronAlive$(if ($relaunched) { ' (relaunched for the read)' }); taskkill started by the uninstall: $(if ($nameKills.Count) { $nameKills -join ' | ' } else { 'none' }); Electron afterwards: $(Format-Comparison $electronReadAfter.comparison); Tauri removed before the reinstall: dir left: $tauriLeft, $TauriExeName left: $tauriExeLeft, uninstall entry left: $(if ($tauriEntriesLeft.Count) { ($tauriEntriesLeft | ForEach-Object key) -join ', ' } else { 'none' }); shortcut changes: $($State.uninstallTauri.shortcutChanges -join ' '); Electron shortcuts working: $($electronShortcuts.Count); autostart changes: $(if ($State.uninstallTauri.autostartChanges.Count) { $State.uninstallTauri.autostartChanges -join ' ' } else { 'none' }); Electron autostart left: $($electronAutostart.Count); host changes: $(if ($State.uninstallTauri.hostChanges.Count) { $State.uninstallTauri.hostChanges -join ' ' } else { 'none' }); app-data files removed: $($profileFilesLost.Count)"
  Add-Summary @("- **Uninstall Tauri, Electron running**: exit $($run.exitCode); Electron kept running: **$electronAlive**; Electron data afterwards: **$(Format-Comparison $electronReadAfter.comparison)**; Electron autostart kept: $($electronAutostart.Count -ge 1); Electron host registrations kept: $($electronHosts.Count)/$($hostsBeforeElectron.Count); shortcut changes: $(if ($State.uninstallTauri.shortcutChanges.Count) { ($State.uninstallTauri.shortcutChanges | ForEach-Object { Format-Code $_ }) -join ' ' } else { 'none' }).", '')
}

function Invoke-UninstallElectron($State) {
  $installer = Get-SingleInstaller $TauriInstallerDir
  $reinstall = Invoke-Installer $installer.FullName
  Write-Host "Tauri reinstalled: exit $($reinstall.exitCode) in $($reinstall.seconds) s"
  $tauriLaunch = Start-AppProcess $State 'tauri' 'tauri-before-electron-uninstall'
  $null = Wait-Pipe $tauriLaunch
  $tauriRead = Invoke-Driver 'read' 'tauri-before-electron-uninstall' @('--port', "$TauriPort", '--exe', $State.tauriExe, '--expect', $State.expectedPath, '--unlock', '--passphrase', $Passphrase)
  Show-Items 'Items the reinstalled Tauri app shows' $tauriRead
  $before = Get-Snapshot $State 'before-electron-uninstall' -WithFiles
  Show-Snapshot $before
  $entry = @(Get-InstallEntries | Where-Object app -eq 'electron')[0]
  # The process this step started; a short-lived second instance (the driver's --exe fallback)
  # must not count as the running app.
  $otherMains = @(Get-MainPids $State 'tauri' | Where-Object { $_ -ne $tauriLaunch.pid })
  if ($otherMains.Count) { Write-Host "Other Tauri main processes before the Electron uninstall (not tracked): $($otherMains -join ', ')" }
  $tauriPids = @(Get-MainPids $State 'tauri' | Where-Object { $_ -eq $tauriLaunch.pid })
  if ($tauriPids.Count -eq 0) { Fail "The Tauri app started in this step (pid $($tauriLaunch.pid)) is not running before the Electron uninstall" }
  $arguments = @(($entry.uninstallString -replace '^"[^"]+"\s*', '') -split '\s+' | Where-Object { $_ }) + @('/S')
  Write-Host "Electron uninstaller: $($entry.uninstaller) $($arguments -join ' ')"
  $uninstallStartMs = Get-NowMs
  $run = Invoke-Uninstaller $entry $arguments
  $State.uninstallElectronProcesses = @(Show-ProcessAudit "Processes started and ended during the Electron uninstall (Security 4688/4689; Tauri main pid(s) $($tauriPids -join ', '))" $uninstallStartMs)
  Start-Sleep -Seconds 3
  Save-Screenshot 'after-electron-uninstall'
  $tauriAfter = @(Get-MainPids $State 'tauri')
  $tauriAlive = $tauriPids.Count -gt 0 -and @($tauriPids | Where-Object { $_ -in $tauriAfter }).Count -eq $tauriPids.Count
  $after = Get-Snapshot $State 'after-electron-uninstall' -WithFiles
  Show-Snapshot $after
  $diff = Show-SnapshotDiff $before $after
  $files = Compare-Inventory $before.userData $after.userData
  $tauriReadAfter = if ($tauriAlive) {
    Invoke-Driver 'read' 'tauri-after-electron-uninstall' @('--port', "$TauriPort", '--exe', $State.tauriExe, '--expect', $State.expectedPath)
  } else { @{ error = 'Tauri was stopped by the Electron uninstaller'; comparison = $null } }
  if ($tauriAlive) { Show-Items 'Items the running Tauri app shows after the Electron uninstall' $tauriReadAfter }
  $tauriAutostartAfter = @($after.autostart | Where-Object { $_.clipboardManager -and $_.app -eq 'tauri' -and $_.exeExists -and $_.enabled })
  $tauriHostsBefore = @($before.hosts | Where-Object { $_.present -and $_.app -eq 'tauri' -and $_.hostExists })
  $tauriHostsAfter = @($after.hosts | Where-Object { $_.present -and $_.app -eq 'tauri' -and $_.hostExists })
  $tauriShortcuts = @($after.shortcuts | Where-Object { (Get-AppOfPath $State $_.target) -eq 'tauri' -and $_.targetExists })
  $electronLeft = Test-Path -LiteralPath $State.electronDir
  # Restart Tauri: does its start restore what the Electron uninstaller removed?
  Stop-App $State 'tauri'
  $restart = Start-AppProcess $State 'tauri' 'tauri-after-electron-uninstall'
  $restartReady = $null
  try { $restartReady = Wait-Pipe $restart } catch { Write-Host "::warning::$($_.Exception.Message)" }
  $restartRead = Invoke-Driver 'read' 'tauri-restart-after-electron-uninstall' @('--port', "$TauriPort", '--exe', $State.tauriExe, '--expect', $State.expectedPath, '--unlock', '--passphrase', $Passphrase)
  Show-Items 'Items the Tauri app shows after a restart (Electron uninstalled)' $restartRead
  Start-Sleep -Seconds 3
  $restarted = Get-Snapshot $State 'tauri-restart-after-electron-uninstall'
  Show-Snapshot $restarted
  $restoreDiff = Show-SnapshotDiff $after $restarted
  Stop-App $State 'tauri'
  $tauriAutostartRestart = @($restarted.autostart | Where-Object { $_.clipboardManager -and $_.app -eq 'tauri' -and $_.exeExists -and $_.enabled })
  $tauriHostsRestart = @($restarted.hosts | Where-Object { $_.present -and $_.app -eq 'tauri' -and $_.hostExists })
  $profileFilesLost = @($files.removed | Where-Object { (Get-DataCategory $_) -notin @('Chromium runtime state', 'profile lock') })
  $State.uninstallElectron = @{ reinstallExit = $reinstall.exitCode; exitCode = $run.exitCode; seconds = $run.seconds; tauriAlive = $tauriAlive; electronDirLeft = $electronLeft
    tauriBefore = $tauriRead.comparison; tauriAfter = $tauriReadAfter.comparison; restartReadyMs = $restartReady; restart = $restartRead.comparison
    autostartAfter = $tauriAutostartAfter.Count; autostartAfterRestart = $tauriAutostartRestart.Count
    hostsBefore = $tauriHostsBefore.Count; hostsAfter = $tauriHostsAfter.Count; hostsAfterRestart = $tauriHostsRestart.Count; tauriShortcuts = $tauriShortcuts.Count
    autostartChanges = @(@($diff.autostart.removed | ForEach-Object { "- $_" }) + @($diff.autostart.added | ForEach-Object { "+ $_" }))
    hostChanges = @(@($diff.hosts.removed | ForEach-Object { "- $_" }) + @($diff.hosts.added | ForEach-Object { "+ $_" }))
    hostFileChanges = @(@($diff.hostFiles.removed | ForEach-Object { "- $_" }) + @($diff.hostFiles.added | ForEach-Object { "+ $_" }))
    shortcutChanges = @(@($diff.shortcuts.removed | ForEach-Object { "- $_" }) + @($diff.shortcuts.added | ForEach-Object { "+ $_" }))
    restored = @(@($restoreDiff.autostart.added) + @($restoreDiff.hosts.added)); profileFilesLost = $profileFilesLost }
  # U2: the Tauri app survives the Electron uninstall (same main pid) and still shows every item.
  $u2Ok = $reinstall.exitCode -eq 0 -and $run.exitCode -eq 0 -and $tauriAlive -and $tauriRead.comparison.ok -and $tauriReadAfter.comparison.ok -and
    $tauriShortcuts.Count -ge 2 -and -not $electronLeft -and $profileFilesLost.Count -eq 0
  # Who stopped Tauri: its 4689 end event (by pid number, or by the Tauri image name) and the
  # programs the uninstaller started (PowerShell, tasklist/taskkill through cmd).
  $tauriPidSet = @($tauriPids | ForEach-Object { [int64]$_ })
  $tauriEnded = @($State.uninstallElectronProcesses | Where-Object {
      $_ -match '^\S+ end (\d+) (.+?) exit 0x' -and ([int64]$Matches[1] -in $tauriPidSet -or $Matches[2] -ieq $TauriExeName) })
  $killers = @($State.uninstallElectronProcesses | Where-Object { $_ -match ' start \d+ (powershell|pwsh|taskkill|tasklist|cmd)\.exe ' })
  $State.uninstallElectronKill = @{ tauriEnded = $tauriEnded; started = $killers }
  Set-Criterion $State 'U2' $(if ($u2Ok) { 'pass' } else { 'fail' }) "Tauri reinstalled (exit $($reinstall.exitCode)) and running: $(Format-Comparison $tauriRead.comparison). Electron uninstall: exit $($run.exitCode) in $($run.seconds) s; Electron dir left: $electronLeft; Tauri main pid(s) before $($tauriPids -join ', '), after $($tauriAfter -join ', '): kept running: $tauriAlive; Tauri end event during the uninstall: $(if ($tauriEnded.Count) { $tauriEnded -join ' | ' } else { 'none' }); shells/tasklist/taskkill started during the uninstall: $(if ($killers.Count) { $killers -join ' | ' } else { 'none' }); Tauri data afterwards (driver read of the running app): $(Format-Comparison $tauriReadAfter.comparison); Tauri shortcuts working: $($tauriShortcuts.Count); shortcut changes: $(if ($State.uninstallElectron.shortcutChanges.Count) { $State.uninstallElectron.shortcutChanges -join ' ' } else { 'none' }); app-data files removed: $($profileFilesLost.Count)"
  # U2-registrations: main's build/installer.nsh removes the shared Run value and the host
  # registrations whoever owns them (a known consequence: report); the next Tauri start must write
  # both again (fail otherwise).
  $tauriAutostartBefore = @($before.autostart | Where-Object { $_.clipboardManager -and $_.app -eq 'tauri' -and $_.exeExists -and $_.enabled })
  $removed = $tauriAutostartAfter.Count -lt $tauriAutostartBefore.Count -or $tauriHostsAfter.Count -lt $tauriHostsBefore.Count
  $restored = $restartReady -and $restartRead.comparison.ok -and $tauriAutostartBefore.Count -eq 1 -and $tauriHostsBefore.Count -ge 1 -and
    $tauriAutostartRestart.Count -eq 1 -and $tauriHostsRestart.Count -eq $tauriHostsBefore.Count
  $registrationsVerdict = if (-not $restored) { 'fail' } elseif ($removed) { 'report' } else { 'pass' }
  Set-Criterion $State 'U2-registrations' $registrationsVerdict "Tauri autostart/hosts before the Electron uninstall: $($tauriAutostartBefore.Count)/$($tauriHostsBefore.Count); right after it: $($tauriAutostartAfter.Count)/$($tauriHostsAfter.Count) (autostart changes: $(if ($State.uninstallElectron.autostartChanges.Count) { $State.uninstallElectron.autostartChanges -join ' ' } else { 'none' }); host changes: $(if ($State.uninstallElectron.hostChanges.Count) { $State.uninstallElectron.hostChanges -join ' ' } else { 'none' }); host files: $(if ($State.uninstallElectron.hostFileChanges.Count) { $State.uninstallElectron.hostFileChanges -join ' ' } else { 'none' })); after the next Tauri start (pipe after $restartReady ms): $($tauriAutostartRestart.Count)/$($tauriHostsRestart.Count), restored: $(if ($State.uninstallElectron.restored.Count) { $State.uninstallElectron.restored -join ' ' } else { 'nothing' }); data: $(Format-Comparison $restartRead.comparison)"
  Add-Summary @("- **Uninstall Electron, Tauri running**: exit $($run.exitCode); Tauri kept running (same pid): **$tauriAlive**; Tauri data afterwards: **$(Format-Comparison $tauriReadAfter.comparison)**; Tauri autostart entries right after: **$($tauriAutostartAfter.Count)/$($tauriAutostartBefore.Count)**, browser-host registrations: **$($tauriHostsAfter.Count)/$($tauriHostsBefore.Count)**; after the next Tauri start: $($tauriAutostartRestart.Count) and $($tauriHostsRestart.Count)/$($tauriHostsBefore.Count). Shortcut changes: $(if ($State.uninstallElectron.shortcutChanges.Count) { ($State.uninstallElectron.shortcutChanges | ForEach-Object { Format-Code $_ }) -join ' ' } else { 'none' }).", '')
}

# ---------------------------------------------------------------- large profile (WIN14)

$LargeAfterWrites = Join-Path $Out 'large-after-writes.json'
$DpapiDir = Join-Path $env:SystemDrive 'win14-dpapi'
$WindowsPowerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$LocalStateBackup = Join-Path $env:RUNNER_TEMP 'local-state-before-dpapi.bin'

# A shortened driver comparison (lists as { total, first }) in one line.
function Format-LargeComparison($Comparison) {
  if (-not $Comparison) { return 'not compared' }
  if ($Comparison.ok) { return "all $($Comparison.gotCount) items equal to the reference (SHA-256 of the full content through getPayload, catalog fields, order), Quick Slots and settings equal" }
  $parts = @("$($Comparison.gotCount) items for $($Comparison.wantCount) in the reference")
  foreach ($key in @('missing', 'extra', 'payloadFailed', 'contentMismatch', 'metaMismatch', 'settingsMismatch')) {
    $list = $Comparison[$key]
    if ($list -and $list['total']) { $parts += "$key $($list['total']): $((@($list['first']) | Select-Object -First 3 | ForEach-Object { $_ | ConvertTo-Json -Compress -Depth 6 }) -join ' ')" }
  }
  if (-not $Comparison.orderEqual) { $parts += "order differs: $($Comparison.firstOrderDifference | ConvertTo-Json -Compress)" }
  if ($Comparison.slotMismatch) { $parts += "Quick Slots differ: $($Comparison.slotMismatch | ConvertTo-Json -Compress -Depth 6)" }
  return $parts -join '; '
}

# App-data files by category of a user-data inventory (the full list is in the snapshots).
function Get-InventoryTotals($Files) {
  @($Files | Group-Object { Get-DataCategory $_.path } | ForEach-Object {
      $bytes = [int64]0; foreach ($f in $_.Group) { $bytes += [int64]$f.size }
      "$($_.Name): $($_.Count) files, $([math]::Round($bytes / 1MB, 1)) MiB"
    }) -join '; '
}

function Save-Inventory([string]$Name, $Files) {
  @($Files) | ConvertTo-Json -Depth 4 | Set-Content (Join-Path $Snapshots "files-$Name.json") -Encoding utf8
}

function Format-Changes($Lines) { if (@($Lines).Count) { "$(@($Lines).Count): $((@($Lines) | Select-Object -First 12) -join ', ')$(if (@($Lines).Count -gt 12) { ', …' })" } else { 'none' } }

function Get-DevToolsPages([int]$Port) {
  # Assigned first: Invoke-RestMethod emits a JSON array as one object, a variable enumerates it.
  try { $list = Invoke-RestMethod "http://127.0.0.1:$Port/json/list" -TimeoutSec 10; @($list | Where-Object type -eq 'page' | ForEach-Object url) } catch { @("<DevTools endpoint: $($_.Exception.Message)>") }
}

# Fault runs: one byte of a clip object flipped (the largest before the first start, the newest
# after the Tauri writes), so the hash comparison that follows must fail.
function Invoke-ObjectFault($State, [string]$When) {
  if ($Fault -ne "corrupt-object@$When") { return }
  $files = @(Get-ChildItem -LiteralPath (Join-Path $UserData 'profile\objects\clips') -Recurse -File -Force)
  $file = if ($When -eq 'round-trip') { $files | Sort-Object LastWriteTimeUtc -Descending | Select-Object -First 1 } else { $files | Sort-Object Length -Descending | Select-Object -First 1 }
  $bytes = [System.IO.File]::ReadAllBytes($file.FullName)
  $at = [int][math]::Floor($bytes.Length / 2)
  $bytes[$at] = $bytes[$at] -bxor 0x55
  [System.IO.File]::WriteAllBytes($file.FullName, $bytes)
  $State.faultInjected = "corrupt-object@$When`: byte $at of $($file.FullName.Substring($UserData.Length + 1)) ($($bytes.Length) bytes) XOR 0x55"
  Write-Host "::warning::FAULT $($State.faultInjected)"
}

# DPAPI (CurrentUser scope, no entropy: what Chromium's OSCrypt uses) through Windows PowerShell
# 5.1's System.Security, as whoever runs the script file.
function Initialize-DpapiDir {
  New-Item -ItemType Directory -Force -Path $DpapiDir | Out-Null
  @(
    'param([string]$Operation, [string]$In, [string]$Out)'
    'Add-Type -AssemblyName System.Security'
    '$ErrorActionPreference = ''Stop''  # a refused Unprotect must end the script with exit code 1'
    '$scope = [Security.Cryptography.DataProtectionScope]::CurrentUser'
    '$bytes = [IO.File]::ReadAllBytes($In)'
    '$result = if ($Operation -eq ''protect'') { [Security.Cryptography.ProtectedData]::Protect($bytes, $null, $scope) } else { [Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, $scope) }'
    '[IO.File]::WriteAllBytes($Out, $result)'
    '"$Operation $($bytes.Length) -> $($result.Length) bytes as $([Security.Principal.WindowsIdentity]::GetCurrent().Name)"'
  ) | Set-Content -LiteralPath (Join-Path $DpapiDir 'dpapi.ps1') -Encoding utf8
}

function Invoke-Dpapi([string]$Operation, [string]$In, [string]$OutFile) {
  $ErrorActionPreference = 'Continue'
  $output = & $WindowsPowerShell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $DpapiDir 'dpapi.ps1') -Operation $Operation -In $In -Out $OutFile 2>&1 | Out-String
  $code = $LASTEXITCODE
  $ErrorActionPreference = 'Stop'
  return @{ exitCode = $code; output = $output.Trim() }
}

# Protects $In for another local account (created once, password kept DPAPI-protected in the state)
# by running the same script as that account with its own profile loaded (CreateProcessWithLogonW,
# first-start-native.cs).
function Invoke-DpapiAsOtherAccount($State, [string]$In, [string]$OutFile) {
  if (-not $State.otherAccount) {
    $random = [byte[]]::new(24)
    [System.Security.Cryptography.RandomNumberGenerator]::Fill($random)
    $secure = ConvertTo-SecureString ([Convert]::ToBase64String($random) + 'aA1!') -AsPlainText -Force
    $user = New-LocalUser -Name $OtherAccount -Password $secure -PasswordNeverExpires -AccountNeverExpires -Description 'Clipboar CI WIN14: copied-profile owner'
    $State.otherAccount = @{ name = $OtherAccount; sid = $user.SID.Value; protectedPassword = (ConvertFrom-SecureString $secure) }
  }
  $password = [System.Net.NetworkCredential]::new('', (ConvertTo-SecureString $State.otherAccount.protectedPassword)).Password
  if (-not ('FirstStartNative' -as [type])) { Add-Type -Path (Join-Path $PSScriptRoot 'first-start-native.cs') }
  icacls $DpapiDir /grant "$($OtherAccount):(OI)(CI)M" /T /Q | Out-Host
  $stdout = Join-Path $Logs 'dpapi-other-account.stdout.txt'
  $stderr = Join-Path $Logs 'dpapi-other-account.stderr.txt'
  $commandLine = "`"$WindowsPowerShell`" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$(Join-Path $DpapiDir 'dpapi.ps1')`" -Operation protect -In `"$In`" -Out `"$OutFile`""
  $process = [FirstStartNative]::StartAs($OtherAccount, $env:COMPUTERNAME, $password, $WindowsPowerShell, $commandLine, $DpapiDir, $stdout, $stderr)
  if (-not $process.WaitForExit(180000)) { throw "DPAPI protect as $OtherAccount did not finish in 180 s" }
  $output = "$(Get-Content -Raw $stdout -ErrorAction SilentlyContinue) $(Get-Content -Raw $stderr -ErrorAction SilentlyContinue)".Trim()
  if ($process.ExitCode -ne 0 -or -not (Test-Path -LiteralPath $OutFile)) { throw "DPAPI protect as $OtherAccount failed (exit $($process.ExitCode)): $output" }
  return $output
}

# Makes the profile's DPAPI-wrapped key unusable the way a profile copied from another Windows
# account is: the OSCrypt key in Local State (which wraps the profile's windows-dpapi slot) is the
# same AES key, but protected by the other account's DPAPI, which this account cannot open. Only
# the encrypted_key string of Local State changes.
function Disable-LocalStateDpapi($State) {
  $path = Join-Path $UserData 'Local State'
  $text = [System.IO.File]::ReadAllText($path)
  $encoded = ($text | ConvertFrom-Json -AsHashtable).os_crypt.encrypted_key
  $blob = [Convert]::FromBase64String($encoded)
  if ([System.Text.Encoding]::ASCII.GetString($blob, 0, 5) -ne 'DPAPI') { throw 'The Local State key has no DPAPI prefix' }
  Initialize-DpapiDir
  $wrapped = Join-Path $DpapiDir 'current.bin'
  $key = Join-Path $DpapiDir 'key.bin'
  $other = Join-Path $DpapiDir 'other.bin'
  $check = Join-Path $DpapiDir 'check.bin'
  Remove-Item -LiteralPath $other, $check -ErrorAction SilentlyContinue
  [System.IO.File]::WriteAllBytes($wrapped, [byte[]]$blob[5..($blob.Length - 1)])
  try {
    $mine = Invoke-Dpapi 'unprotect' $wrapped $key
    if ($mine.exitCode -ne 0) { throw "This account could not unprotect its own Local State key: $($mine.output)" }
    $keyLength = (Get-Item -LiteralPath $key).Length
    $otherOutput = Invoke-DpapiAsOtherAccount $State $key $other
  } finally {
    Remove-Item -LiteralPath $key -Force -ErrorAction SilentlyContinue
  }
  $refused = Invoke-Dpapi 'unprotect' $other $check
  $otherBytes = [System.IO.File]::ReadAllBytes($other)
  $replacement = [Convert]::ToBase64String([byte[]](@([System.Text.Encoding]::ASCII.GetBytes('DPAPI')) + @($otherBytes)))
  $updated = $text.Replace("`"$encoded`"", "`"$replacement`"")
  if ($updated -eq $text) { throw 'The encrypted_key string was not found verbatim in Local State' }
  # Kept byte for byte, outside the artifact, so that the original key can be put back.
  Copy-Item -LiteralPath $path -Destination $LocalStateBackup -Force
  [System.IO.File]::WriteAllText($path, $updated, [System.Text.UTF8Encoding]::new($false))
  $result = @{ how = "Local State os_crypt.encrypted_key: the same $keyLength-byte key re-protected with CurrentUser DPAPI by local account $OtherAccount ($otherOutput)"
    thisAccountRefuses = ($refused.exitCode -ne 0); refusal = ($refused.output -split "`n" | Select-Object -First 2) -join ' ' }
  Write-Host "DPAPI made unusable: $($result | ConvertTo-Json -Compress)"
  if (-not $result.thisAccountRefuses) { throw "This account can still unprotect the re-protected key: $($refused.output)" }
  return $result
}

function Invoke-LargeSeed($State) {
  $State.large = @{ reference = (Join-Path $Out 'large-reference.json') }
  $launch = Start-AppProcess $State 'electron' 'electron-large-seed' -DevTools
  $null = Wait-Pipe $launch
  $faultArg = if ($Fault -eq 'change-after-reference') { $Fault } else { '' }
  $seed = Invoke-Driver 'seed' 'electron-large-seed' @('--port', "$ElectronPort", '--exe', $State.electronExe, '--texts', "$LargeTexts", '--images', "$LargeImages",
    '--write', $State.large.reference, '--fault', $faultArg) -Script $LargeDriver
  if ($seed.exitCode -ne 0) { Save-Screenshot 'electron-large-seed-failed'; Show-Log $launch.stderr | Out-Null; throw "Seeding the large profile through Electron failed: $($seed.error)" }
  # Electron's own background work (thumbnails, search index) after the import.
  Start-Sleep -Seconds 15
  Stop-App $State 'electron'
  Show-Log $launch.stderr | Out-Null
  $files = @(Get-FileInventory $UserData)
  Save-Inventory 'after-large-seed' $files
  $restart = Start-AppProcess $State 'electron' 'electron-large-restart' -DevTools
  $readyMs = $null
  try { $readyMs = Wait-Pipe $restart } catch { Write-Host "::warning::$($_.Exception.Message)" }
  $read = Invoke-Driver 'digest' 'electron-large-restart' @('--port', "$ElectronPort", '--exe', $State.electronExe, '--reference', $State.large.reference) -Script $LargeDriver
  Stop-App $State 'electron'
  Show-Log $restart.stderr | Out-Null
  $State.large.latest = $State.large.reference
  $State.electronClosedFiles = @(Get-FileInventory $UserData)
  $fidelity = $seed.fixtureFidelity
  $State.large.seed = @{ fixture = $seed.fixture; importMs = $seed.importMs; documents = @($seed.imports).Count; fidelity = $fidelity; reference = $seed.digest
    files = (Get-InventoryTotals $files); restartReadyMs = $readyMs; restartRead = $read.digest; restartComparison = $read.comparison; fault = $seed.fault }
  $f = $seed.fixture
  $ok = $read.exitCode -eq 0 -and $read.comparison -and $read.comparison.ok
  $verdict = if (-not $ok) { 'fail' } elseif ($fidelity.exact -ne $fidelity.of) { 'report' } else { 'pass' }
  Set-Criterion $State 'L0' $verdict "Electron imported $($f.texts) texts ($($f.over100k) over 100 kB, largest $($f.largestText) chars) and $($f.images) PNG images ($($f.alphaImages) with alpha, largest $($f.largestImageChars) chars) in $(@($seed.imports).Count) importHistory documents, $([math]::Round($seed.importMs / 1000)) s; fixture clips read back byte for byte: $($fidelity.exact)/$($fidelity.of); reference: $($seed.digest.items) items ($($seed.digest.byType | ConvertTo-Json -Compress)), $($seed.digest.pinned) pinned, Quick Slots $(@($seed.digest.quickSlots).Count), read in $($seed.digest.timings.totalMs) ms. Electron restarted (pipe after $readyMs ms): $(Format-LargeComparison $read.comparison). Files: $($State.large.seed.files)$(if ($seed.fault) { "; FAULT change-after-reference: $($seed.fault | ConvertTo-Json -Compress)" })"
  Add-Summary @("- **Large profile through Electron 0.11.2**: $($seed.digest.items) items ($($seed.digest.byType | ConvertTo-Json -Compress)), $([math]::Round($f.chars / 1MB, 1)) M characters, imported in $([math]::Round($seed.importMs / 1000)) s; reference read in $([math]::Round($seed.digest.timings.totalMs / 1000, 1)) s; Electron restart: pipe after $readyMs ms, $(Format-LargeComparison $read.comparison).", '')
}

# The passphrase path of one app on the current profile (criterion 2); returns its observations.
function Invoke-PassphrasePath($State, [string]$App) {
  $port = if ($App -eq 'electron') { $ElectronPort } else { $TauriPort }
  $result = [ordered]@{ app = $App }
  if ($Fault -eq 'dpapi-usable') { Write-Host '::warning::FAULT dpapi-usable: the Local State key is left usable'; $result.dpapi = @{ how = 'FAULT dpapi-usable: left as it was'; thisAccountRefuses = $false } }
  else { $result.dpapi = Disable-LocalStateDpapi $State }
  $filesStart = @(Get-FileInventory $UserData)
  $launch = Start-AppProcess $State $App "$App-passphrase" -DevTools
  $result.readyMs = $null
  try { $result.readyMs = Wait-Pipe $launch } catch { Write-Host "::warning::$($_.Exception.Message)" }
  Start-Sleep -Seconds 5
  $result.alive = -not $launch.process.HasExited
  $result.pages = @(Get-DevToolsPages $port)
  Save-Screenshot "$App-passphrase-start"
  $filesBefore = @(Get-FileInventory $UserData)
  $result.startChanges = @(Get-InventoryChanges $filesStart $filesBefore)
  $prompt = Invoke-Driver 'prompt' "$App-prompt" @('--port', "$port", '--wrong', $WrongPassphrase, '--shortcut', $TooltipChord, '--agent', $AgentScript) -Script $LargeDriver
  Start-Sleep -Seconds 2
  $filesAfterWrong = @(Get-FileInventory $UserData)
  $result.wrongChanges = @(Get-InventoryChanges $filesBefore $filesAfterWrong)
  $result.wrongOtherChanges = @(Get-InventoryChanges $filesBefore $filesAfterWrong -AllCategories | Where-Object { $_ -notin $result.wrongChanges })
  $unlock = Invoke-Driver 'unlock' "$App-unlock" @('--port', "$port", '--passphrase', $Passphrase, '--reference', $State.large.latest) -Script $LargeDriver
  Save-Screenshot "$App-after-unlock"
  $result.aliveAfterUnlock = -not $launch.process.HasExited
  $result.windowsAfterUnlock = @(Get-WindowTexts @(@($launch.pid) + @(Get-MainPids $State $App) | Select-Object -Unique) | ForEach-Object { "[$($_.class)] '$($_.title)': $($_.texts)" })
  $read = Invoke-Driver 'digest' "$App-after-passphrase" @('--port', "$port", '--exe', $State["$($App)Exe"], '--reference', $State.large.latest) -Script $LargeDriver
  Stop-App $State $App
  $result.stderr = Show-Log $launch.stderr
  # The main process's own account of the unlocked session (the DevTools pages may be gone).
  $result.stderrKey = @("$($result.stderr)" -split "`r?`n" | Where-Object { $_ -match 'CORRUPT_WRAPPING_SLOT|WINDOWS_KEY_STORE_UNAVAILABLE|requireMailboxKey|decodeMailbox|Assertion failed|Failed to decrypt' } |
      ForEach-Object { $_.Trim() } | Select-Object -Unique | Select-Object -First 8)
  $result.endChanges = @(Get-InventoryChanges $filesAfterWrong @(Get-FileInventory $UserData))
  $result.cryptoAtStart = $prompt.crypto
  $result.prompt = $prompt.promptShown
  $result.wrongAnswer = $prompt.wrongAnswer
  $result.cryptoAfterWrong = $prompt.cryptoAfterWrong
  $result.unlock = @{ unlocked = $unlock.unlocked; ms = $unlock.unlockMs; crypto = $unlock.cryptoAfterUnlock; history = $unlock.history; probes = $unlock.probes; error = $unlock.error }
  $result.comparison = $read.comparison
  $result.driverErrors = @(@($prompt.error, $unlock.error, $read.error) | Where-Object { $_ })
  $readable = $unlock.unlocked -and $read.comparison -and $read.comparison.ok
  # Known product limitation (WIN14): the mailbox key that every history load needs is wrapped by DPAPI
  # only, so the passphrase unlocks the master key but not the history. Reported, not gated, only when
  # the app itself names that cause; any other failure fails.
  $knownCause = "$(@($unlock.history.errors) -join ' ') $($result.stderrKey -join ' ')" -match 'WINDOWS_KEY_STORE_UNAVAILABLE|CORRUPT_WRAPPING_SLOT'
  $result.limitation = $unlock.unlocked -and -not $readable -and $knownCause
  $locked = $prompt.crypto -and $prompt.crypto.mode -eq 'encrypted' -and $prompt.crypto.locked -eq $true
  $shown = $prompt.promptShown -and $prompt.promptShown.form -and $prompt.promptShown.visibility -eq 'visible'
  Set-Criterion $State "P-$App-locked" $(if ($result.dpapi.thisAccountRefuses -and $locked -and $shown) { 'pass' } else { 'fail' }) "$($result.dpapi.how); this account's DPAPI refuses it: $($result.dpapi.thisAccountRefuses) ($($result.dpapi.refusal)). $App started (pipe after $($result.readyMs) ms, alive $($result.alive), pages $($result.pages -join ', ')): crypto $($prompt.crypto | ConvertTo-Json -Compress); unlock form after the Tooltip shortcut: $($prompt.promptShown | ConvertTo-Json -Compress -Depth 4); app-data files the locked start changed: $(Format-Changes $result.startChanges); driver: $(if ($prompt.error) { $prompt.error } else { 'ok' })"
  Set-Criterion $State "P-$App-wrong" $(if ($prompt.refused -and $result.wrongChanges.Count -eq 0) { 'pass' } else { 'fail' }) "wrong passphrase submitted in the form: answer $($prompt.wrongAnswer | ConvertTo-Json -Compress -Depth 4); crypto afterwards $($prompt.cryptoAfterWrong | ConvertTo-Json -Compress); app-data files changed by it (hashes before/after): $(Format-Changes $result.wrongChanges); Chromium/lock files: $(Format-Changes $result.wrongOtherChanges)"
  Set-Criterion $State "P-$App-unlock" $(if ($readable) { 'pass' } elseif ($result.limitation) { 'report' } else { 'fail' }) "$(if ($result.limitation) { 'KNOWN PRODUCT LIMITATION, history UNREADABLE after the right passphrase (mailbox key wrapped by DPAPI only): ' })right passphrase in the form: unlocked $($unlock.unlocked) after $($unlock.unlockMs) ms ($($unlock.cryptoAfterUnlock | ConvertTo-Json -Compress)); history readable (queryHistory polled 60 s): $($unlock.history | ConvertTo-Json -Compress -Depth 4); what the session reads: $($unlock.probes | ConvertTo-Json -Compress -Depth 4); $App alive after the unlock: $($result.aliveAfterUnlock); windows: $(if ($result.windowsAfterUnlock.Count) { $result.windowsAfterUnlock -join ' || ' } else { 'none' }); main-process log: $(if ($result.stderrKey.Count) { $result.stderrKey -join ' | ' } else { 'nothing on the mailbox key' }); then $(Format-LargeComparison $read.comparison); app-data files changed after the wrong attempt until $App stopped: $(Format-Changes $result.endChanges)$(if ($result.driverErrors.Count) { "; driver errors: $($result.driverErrors -join ' | ')" })"
  return $result
}

function Invoke-ElectronPassphrase($State) {
  if ($Mode -ne 'encrypted') { Write-Host 'Plain profile: there is no passphrase path.'; return }
  # The Tauri first start must see the profile as Electron left it: the scenario runs on a copy kept
  # aside and the profile is put back byte for byte afterwards.
  $backup = Join-Path $env:RUNNER_TEMP 'electron-upgrade-userdata-backup'
  $before = @(Get-FileInventory $UserData)
  robocopy $UserData $backup /MIR /R:1 /W:1 /NP /NFL /NDL /NJH | Out-Host
  if ($LASTEXITCODE -ge 8) { throw "robocopy of the profile to $backup failed ($LASTEXITCODE)" }
  try {
    $State.electronPassphrase = Invoke-PassphrasePath $State 'electron'
  } finally {
    Stop-App $State 'electron'
    robocopy $backup $UserData /MIR /IS /IT /R:1 /W:1 /NP /NFL /NDL /NJH | Out-Host
    if ($LASTEXITCODE -ge 8) { throw "robocopy of $backup back to the profile failed ($LASTEXITCODE)" }
  }
  $after = @(Get-FileInventory $UserData)
  $restored = @(Get-InventoryChanges $before $after)
  $cache = @(Get-InventoryChanges $before $after -AllCategories | Where-Object { $_ -notin $restored })
  Set-Criterion $State 'P-restore' $(if ($restored.Count -eq 0) { 'pass' } else { 'fail' }) "profile copied aside before the Electron passphrase test and put back: app-data files differing from before the test: $(Format-Changes $restored); Chromium runtime/lock files: $(Format-Changes $cache)"
  Add-Summary @("- **Electron 0.11.2, DPAPI key unusable**: locked at start: $($State.criteria['P-electron-locked'].verdict); wrong passphrase refused, no file changed: $($State.criteria['P-electron-wrong'].verdict); right passphrase: $($State.criteria['P-electron-unlock'].verdict) ($(Format-LargeComparison $State.electronPassphrase.comparison)).", '')
}

function Invoke-LargeFirstStart($State) {
  if (-not $State.tauriExe) { throw 'The Tauri app is not installed' }
  Invoke-ObjectFault $State 'first-start'
  if ((Get-AppPipes).Count) { throw "An app pipe is listed before the Tauri first start: $((Get-AppPipes) -join ', ')" }
  $filesBefore = @(Get-FileInventory $UserData)
  $launch = Start-AppProcess $State 'tauri' 'tauri-large-first'
  $readyMs = $null
  try { $readyMs = Wait-Pipe $launch } catch { Write-Host "::warning::$($_.Exception.Message)" }
  $pages = @(Get-DevToolsPages $TauriPort)
  $read = Invoke-Driver 'digest' 'tauri-large-first' @('--port', "$TauriPort", '--exe', $State.tauriExe, '--reference', $State.large.reference, '--unlock', '--passphrase', $Passphrase) -Script $LargeDriver
  $readEndMs = (Get-NowMs) - $launch.startMs
  $tooltip = Invoke-Driver 'tooltip' 'tauri-large-tooltip' @('--port', "$TauriPort", '--pid', "$($launch.pid)", '--opens', '3', '--agent', $AgentScript, '--shortcut', $TooltipChord) -Script $FootprintDriver
  Stop-App $State 'tauri'
  $stderr = Show-Log $launch.stderr
  $filesAfter = @(Get-FileInventory $UserData)
  Save-Inventory 'after-large-first-start' $filesAfter
  $changes = @(Get-InventoryChanges $filesBefore $filesAfter)
  $opens = @($tooltip.opens | Where-Object { $_ })
  $State.large.firstStart = @{ readyMs = $readyMs; readEndMs = $readEndMs; read = $read.digest; comparison = $read.comparison; unlock = $read.unlock; crypto = $read.crypto
    tooltip = @($opens | ForEach-Object { @{ ms = $_.ms; focusedMs = $_.focusedMs; rows = $_.rows; error = $_.error } }); changes = $changes; pages = $pages; stderr = $stderr }
  $autoUnlocked = $Mode -ne 'encrypted' -or ($read.crypto -and $read.crypto.locked -eq $false -and -not $read.unlock)
  $firstRun = @($pages | Where-Object { $_ -match 'first-run|onboarding' }).Count -gt 0
  Set-Criterion $State 'L1-open' $(if ($readyMs -and $autoUnlocked -and -not $firstRun -and $read.exitCode -eq 0) { 'pass' } else { 'fail' }) "pipe after $readyMs ms; pages $($pages -join ', '); crypto $($read.crypto | ConvertTo-Json -Compress)$(if ($read.unlock) { "; unlocked only with the passphrase: $($read.unlock | ConvertTo-Json -Compress)" }); full read (every payload hashed) done $readEndMs ms after launch (list $($read.digest.timings.listMs) ms, payloads $($read.digest.timings.payloadMs) ms, hashed in the $($read.digest.hashedIn)); driver error: $(if ($read.error) { $read.error } else { 'none' }); stderr: $(if ($stderr) { $stderr -replace '\s+', ' ' } else { 'empty' })"
  Set-Criterion $State 'L1-data' $(if ($read.comparison -and $read.comparison.ok) { 'pass' } else { 'fail' }) "$(Format-LargeComparison $read.comparison)$(if ($State.faultInjected) { "; $($State.faultInjected)" })"
  Set-Criterion $State 'L1-files' $(if ($changes.Count) { 'report' } else { 'pass' }) "app-data files the Tauri first start changed (hashes before/after): $(Format-Changes $changes)"
  $measured = $opens.Count -eq 3 -and -not @($opens | Where-Object { $_.error }).Count -and -not $tooltip.error
  Set-Criterion $State 'L1-tooltip' $(if ($measured) { 'pass' } else { 'fail' }) "Tooltip opened with $TooltipChord over Notepad, $($opens.Count) opens: shown with rows after $((@($opens | ForEach-Object { if ($_.error) { 'not shown' } else { "$($_.ms) ms ($($_.rows) rows)" } })) -join ', '); keyboard focus after $((@($opens | ForEach-Object { if ($null -eq $_.focusedMs) { 'never' } else { "$($_.focusedMs) ms" } })) -join ', ')$(if ($tooltip.error) { "; driver error: $($tooltip.error)" })"
  Add-Summary @("- **Tauri first start on the large profile**: pipe after **$readyMs ms**, every item read and hashed **$readEndMs ms** after launch; $(Format-LargeComparison $read.comparison); Tooltip shown with rows after $((@($opens | ForEach-Object { $_.ms })) -join ', ') ms; Electron files changed: $(Format-Changes $changes).", '')
}

function Invoke-LargeRoundTrip($State) {
  $filesStart = @(Get-FileInventory $UserData)
  $launch = Start-AppProcess $State 'tauri' 'tauri-writes'
  try { $null = Wait-Pipe $launch } catch { Write-Host "::warning::$($_.Exception.Message)" }
  $faultArg = if ($Fault -eq 'skip-write') { $Fault } else { '' }
  $writes = Invoke-Driver 'writes' 'tauri-writes' @('--port', "$TauriPort", '--exe', $State.tauriExe, '--reference', $State.large.latest, '--write', $LargeAfterWrites,
    '--agent', $AgentScript, '--unlock', '--passphrase', $Passphrase, '--fault', $faultArg) -Script $LargeDriver
  Start-Sleep -Seconds 3
  Stop-App $State 'tauri'
  $tauriStderr = Show-Log $launch.stderr
  $filesTauri = @(Get-FileInventory $UserData)
  Save-Inventory 'after-tauri-writes' $filesTauri
  $tauriWrote = @(Get-InventoryChanges $filesStart $filesTauri)
  if (-not (Test-Path -LiteralPath $LargeAfterWrites)) { throw "The Tauri writes produced no digest: $($writes.error)" }
  $State.large.latest = $LargeAfterWrites
  Invoke-ObjectFault $State 'round-trip'
  # Electron 0.11.2 on the profile the Tauri app has written.
  $electron = Start-AppProcess $State 'electron' 'electron-after-tauri-writes' -DevTools
  $electronReady = $null; $electronError = $null
  try { $electronReady = Wait-Pipe $electron } catch { $electronError = $_.Exception.Message; Write-Host "::warning::$electronError" }
  Start-Sleep -Seconds 3
  $electronAlive = -not $electron.process.HasExited
  Save-Screenshot 'electron-after-tauri-writes'
  $electronWindows = @(Get-WindowTexts @(@($electron.pid) + @(Get-MainPids $State 'electron') | Select-Object -Unique) | ForEach-Object { "[$($_.class)] '$($_.title)': $($_.texts)" })
  $electronRead = if ($electronAlive) {
    Invoke-Driver 'digest' 'electron-after-tauri-writes' @('--port', "$ElectronPort", '--exe', $State.electronExe, '--reference', $LargeAfterWrites, '--unlock', '--passphrase', $Passphrase) -Script $LargeDriver
  } else { @{ error = "Electron exited with code $($electron.process.ExitCode)"; exitCode = 1 } }
  Stop-App $State 'electron'
  $electronStderr = Show-Log $electron.stderr
  $filesElectron = @(Get-FileInventory $UserData)
  $electronWrote = @(Get-InventoryChanges $filesTauri $filesElectron)
  # The Tauri app again, on what Electron left.
  $again = Start-AppProcess $State 'tauri' 'tauri-after-electron'
  $againReady = $null
  try { $againReady = Wait-Pipe $again } catch { Write-Host "::warning::$($_.Exception.Message)" }
  $tauriRead = Invoke-Driver 'digest' 'tauri-after-electron' @('--port', "$TauriPort", '--exe', $State.tauriExe, '--reference', $LargeAfterWrites, '--unlock', '--passphrase', $Passphrase) -Script $LargeDriver
  Stop-App $State 'tauri'
  $againStderr = Show-Log $again.stderr
  $State.large.roundTrip = @{ plan = $writes.plan; writes = $writes.writes; tauriWrote = $tauriWrote; tauriStderr = $tauriStderr
    electronReadyMs = $electronReady; electronAlive = $electronAlive; electronError = $electronError; electronWindows = $electronWindows; electronComparison = $electronRead.comparison
    electronCrypto = $electronRead.crypto; electronWrote = $electronWrote; electronStderr = $electronStderr; tauriReadyMs = $againReady; tauriComparison = $tauriRead.comparison; tauriStderr2 = $againStderr }
  Set-Criterion $State 'R-writes' $(if ($writes.writes -and $writes.writes.ok) { 'pass' } else { 'fail' }) "plan $($writes.plan | ConvertTo-Json -Compress -Depth 4); as the Tauri app shows it: added $($writes.writes.added), deleted gone $($writes.writes.deletedGone), pinned $($writes.writes.pinned), setting $($writes.writes.setting); every other item unchanged: $(Format-LargeComparison $writes.writes.comparison); app-data files Tauri wrote: $(Format-Changes $tauriWrote)$(if ($writes.error) { "; driver error: $($writes.error)" })"
  Set-Criterion $State 'R-electron' $(if ($electronAlive -and $electronReady -and $electronRead.comparison -and $electronRead.comparison.ok) { 'pass' } else { 'fail' }) "Electron 0.11.2 started on the profile Tauri wrote: pipe after $electronReady ms, alive $electronAlive$(if ($electronError) { " ($electronError)" }); windows: $(if ($electronWindows.Count) { $electronWindows -join ' || ' } else { 'none' }); crypto $($electronRead.crypto | ConvertTo-Json -Compress); against the Tauri digest after the writes: $(Format-LargeComparison $electronRead.comparison)$(if ($State.faultInjected) { "; $($State.faultInjected)" }); app-data files Electron changed: $(Format-Changes $electronWrote); driver error: $(if ($electronRead.error) { $electronRead.error } else { 'none' }); stderr: $(if ($electronStderr) { ($electronStderr -replace '\s+', ' ').Substring(0, [math]::Min(1500, ($electronStderr -replace '\s+', ' ').Length)) } else { 'empty' })"
  Set-Criterion $State 'R-tauri' $(if ($againReady -and $tauriRead.comparison -and $tauriRead.comparison.ok) { 'pass' } else { 'fail' }) "Tauri started again after Electron: pipe after $againReady ms; $(Format-LargeComparison $tauriRead.comparison); driver error: $(if ($tauriRead.error) { $tauriRead.error } else { 'none' })"
  Add-Summary @("- **Round trip**: Tauri wrote (added $($writes.writes.added), deleted gone $($writes.writes.deletedGone), pinned $($writes.writes.pinned), setting $($writes.writes.setting)); **Electron 0.11.2 afterwards**: $(if ($electronAlive) { Format-LargeComparison $electronRead.comparison } else { "**did not run**: $electronError" }); **Tauri again**: $(Format-LargeComparison $tauriRead.comparison).", '')
}

function Invoke-TauriPassphrase($State) {
  if ($Mode -ne 'encrypted') { Write-Host 'Plain profile: there is no passphrase path.'; return }
  $State.tauriPassphrase = Invoke-PassphrasePath $State 'tauri'
  # Did the failed session damage anything? Put the original Local State back (the key this account's
  # DPAPI opens) and read every item again.
  if (-not (Test-Path -LiteralPath $LocalStateBackup)) { throw 'No copy of the original Local State to put back' }
  Copy-Item -LiteralPath $LocalStateBackup -Destination (Join-Path $UserData 'Local State') -Force
  $launch = Start-AppProcess $State 'tauri' 'tauri-dpapi-restored'
  $readyMs = $null
  try { $readyMs = Wait-Pipe $launch } catch { Write-Host "::warning::$($_.Exception.Message)" }
  $read = Invoke-Driver 'digest' 'tauri-dpapi-restored' @('--port', "$TauriPort", '--exe', $State.tauriExe, '--reference', $State.large.latest) -Script $LargeDriver
  Stop-App $State 'tauri'
  $null = Show-Log $launch.stderr
  $State.tauriRestored = @{ readyMs = $readyMs; crypto = $read.crypto; comparison = $read.comparison }
  Set-Criterion $State 'P-tauri-restored' $(if ($read.crypto -and $read.crypto.locked -eq $false -and $read.comparison -and $read.comparison.ok) { 'pass' } else { 'fail' }) "original Local State put back after the passphrase session: Tauri started (pipe after $readyMs ms), crypto at start $($read.crypto | ConvertTo-Json -Compress) (unlocked by Windows, no passphrase); $(Format-LargeComparison $read.comparison)$(if ($read.error) { "; driver error: $($read.error)" })"
  Add-Summary @("- **Tauri, DPAPI key unusable**: locked at start: $($State.criteria['P-tauri-locked'].verdict); wrong passphrase refused, no file changed: $($State.criteria['P-tauri-wrong'].verdict); right passphrase: $($State.criteria['P-tauri-unlock'].verdict) ($(Format-LargeComparison $State.tauriPassphrase.comparison)); original key put back: $($State.criteria['P-tauri-restored'].verdict) ($(Format-LargeComparison $read.comparison)).", '')
}

function Invoke-LargeSummary($State) {
  $criteria = $State.criteria
  $titles = [ordered]@{
    'E1' = 'Electron 0.11.2 installer installs silently, per user'
    'E2' = 'Electron first run and the WIN7 probes, pin, Quick Slot 1, tag, settings'
    'L0' = '1. Large profile created by Electron 0.11.2, read back by Electron after a restart'
    'P-electron-locked' = '2. Electron, DPAPI key unusable: starts locked, unlock prompt shown'
    'P-electron-wrong' = '2. Electron: wrong passphrase refused, no file changed'
    'P-electron-unlock' = '2. Electron: right passphrase unlocks, every item read'
    'P-restore' = '2. Profile put back byte for byte after the Electron passphrase test'
    'T1' = 'Tauri installer beside Electron'
    'L1-open' = '1. Tauri first start opens the large profile (time to ready, to a full read)'
    'L1-data' = '1. Every item (hash through getPayload), order, pins, slots, settings equal'
    'L1-files' = '1. Electron files after the Tauri first start'
    'L1-tooltip' = '1. Time to a rendered Tooltip'
    'R-writes' = '3. Tauri adds, deletes, pins, changes a setting'
    'R-electron' = '3. Electron 0.11.2 after the Tauri writes: starts, shows exactly them'
    'R-tauri' = '3. Tauri again after Electron: reads everything'
    'P-tauri-locked' = '2. Tauri, DPAPI key unusable: starts locked, unlock prompt shown'
    'P-tauri-wrong' = '2. Tauri: wrong passphrase refused, no file changed'
    'P-tauri-unlock' = '2. Tauri: right passphrase unlocks, every item read'
    'P-tauri-restored' = '2. Original key put back after the Tauri passphrase session: every item read'
  }
  $required = @('E1', 'E2', 'L0', 'T1', 'L1-open', 'L1-data', 'L1-tooltip', 'R-writes', 'R-electron', 'R-tauri')
  if ($State.mode -eq 'encrypted') { $required += @('P-electron-locked', 'P-electron-wrong', 'P-electron-unlock', 'P-restore', 'P-tauri-locked', 'P-tauri-wrong', 'P-tauri-unlock', 'P-tauri-restored') }
  # Findings first: an item lost, altered or unreadable, or a refusal to open, in either direction.
  $loss = [System.Collections.Generic.List[string]]::new()
  $large = if ($State.large) { $State.large } else { @{} }
  $checks = @(
    @('Electron restart on its own large profile', $(if ($large.seed) { $large.seed.restartComparison })),
    @('Electron with the DPAPI key unusable, after the passphrase', $(if ($State.electronPassphrase) { $State.electronPassphrase.comparison }), $State.electronPassphrase),
    @('Tauri first start', $(if ($large.firstStart) { $large.firstStart.comparison })),
    @('Electron after the Tauri writes', $(if ($large.roundTrip) { $large.roundTrip.electronComparison })),
    @('Tauri after Electron', $(if ($large.roundTrip) { $large.roundTrip.tauriComparison })),
    @('Tauri with the DPAPI key unusable, after the passphrase', $(if ($State.tauriPassphrase) { $State.tauriPassphrase.comparison }), $State.tauriPassphrase),
    @('Tauri with the original key put back after the passphrase session', $(if ($State.tauriRestored) { $State.tauriRestored.comparison })))
  $limitations = [System.Collections.Generic.List[string]]::new()
  foreach ($check in $checks) {
    if ($check[0] -like '*DPAPI*' -and $State.mode -ne 'encrypted') { continue }
    if ($check[0] -like '*original key*' -and $State.mode -ne 'encrypted') { continue }
    $passphrase = if ($check.Count -gt 2) { $check[2] } else { $null }
    if ($passphrase -and $passphrase.unlock -and $passphrase.unlock.unlocked -and -not ($check[1] -and $check[1].ok)) {
      $why = "$(@($passphrase.unlock.history.errors) | Select-Object -First 1)".Substring(0, [math]::Min(300, "$(@($passphrase.unlock.history.errors) | Select-Object -First 1)".Length))
      $text = "$($check[0]): UNREADABLE (unlocked, history not read; alive after the unlock: $($passphrase.aliveAfterUnlock); history error: $why; main-process log: $(@($passphrase.stderrKey) -join ' | '))"
      $loss.Add($text)
      if ($passphrase.limitation) { $limitations.Add($check[0]) }
    }
    elseif ($check[1] -and -not $check[1].ok) { $loss.Add("$($check[0]): $(Format-LargeComparison $check[1])") }
    elseif (-not $check[1]) { $loss.Add("$($check[0]): not observed") }
  }
  if ($large.roundTrip -and -not $large.roundTrip.electronAlive) { $loss.Add("Electron 0.11.2 refused the profile the Tauri app wrote: $($large.roundTrip.electronError)") }
  $lines = @('#### Findings (large profile)', '')
  $lines += "- **Data lost, altered, unreadable or refused**: $(if ($loss.Count) { Format-Cell ($loss -join ' · ') } else { 'none: every item read in full and equal at every step, in both directions' })"
  if ($limitations.Count) { $lines += "- **Known product limitation (reported, not gated)**: with this account's DPAPI unable to open the key, the right passphrase unlocks the profile but the history stays unreadable, because the mailbox key every history load needs is wrapped by DPAPI only: $($limitations -join '; ')." }
  if ($State.faultInjected) { $lines += "- **Fault injected**: $($State.faultInjected)" }
  if ($Fault) { $lines += "- **Fault run** ``UPGRADE_FAULT=$Fault``" }
  $seed = $large.seed; $first = $large.firstStart; $trip = $large.roundTrip
  $lines += @('', '| Timing | Value |', '| --- | --- |')
  if ($seed) { $lines += "| Electron importHistory, $($seed.fixture.items) clips in $($seed.documents) documents | $([math]::Round($seed.importMs / 1000, 1)) s |"; $lines += "| Electron restart on the large profile → pipe | $($seed.restartReadyMs) ms |"; $lines += "| Electron full read (list + every payload hashed) | $($seed.restartRead.timings.totalMs) ms |" }
  if ($first) { $lines += "| Tauri first start → pipe (ready) | $($first.readyMs) ms |"; $lines += "| Tauri first start → every item read and hashed | $($first.readEndMs) ms (list $($first.read.timings.listMs) ms, payloads $($first.read.timings.payloadMs) ms) |"; $lines += "| Tauri Tooltip → shown with rows (3 opens) | $((@($first.tooltip | ForEach-Object { $_.ms })) -join ', ') ms |" }
  if ($trip) { $lines += "| Electron after the Tauri writes → pipe | $($trip.electronReadyMs) ms |"; $lines += "| Tauri again → pipe | $($trip.tauriReadyMs) ms |" }
  if ($State.phaseSeconds) { $lines += "| Phases (s) | $(Format-Cell ((@($State.phaseSeconds.Keys) | Sort-Object | ForEach-Object { "$_ $($State.phaseSeconds[$_])" }) -join ', ')) |" }
  $lines += @('', '#### Criteria (large profile)', '', '| Criterion | Verdict | Observed |', '| --- | --- | --- |')
  foreach ($id in $titles.Keys) {
    if ($id -notin $required -and -not $criteria[$id]) { continue }
    $criterion = $criteria[$id]
    $verdict = if ($criterion) { $criterion.verdict } else { 'not run' }
    $observed = if ($criterion) { $criterion.observed } else { 'phase did not reach this check' }
    $lines += "| $id $($titles[$id]) | **$verdict** | $(Format-Cell $observed) |"
  }
  Add-Summary ($lines + @(''))
  foreach ($id in $required) {
    $criterion = $criteria[$id]
    if (-not $criterion) { Fail "Criterion $id was not evaluated" }
    elseif ($criterion.verdict -eq 'fail') { Fail "Criterion $id failed: $($criterion.observed)" }
  }
}

function Invoke-Summary($State) {
  if ($State.size -eq 'large') { Invoke-LargeSummary $State; return }
  $criteria = $State.criteria
  $titles = [ordered]@{
    'E1' = '1. Electron 0.11.2 installer (built from main) installs silently, per user'
    'E2' = '1. Electron data created through the app; where it lives; encrypted or not'
    'T1' = '2. Tauri installer: beside or instead; shortcuts, autostart, host registrations'
    'T1-running' = '2. Tauri installer with Electron running'
    'T3-tauri-second' = '2/6. Tauri started while Electron runs'
    'T2-open' = '3. Tauri first start opens the Electron profile'
    'T2-data' = '3. Every Electron item, pin, slot, tag and setting in the Tauri app'
    'T2-files' = '3. Electron data files byte-identical after the Tauri first start'
    'T3-electron-second' = '6. Electron started while Tauri runs'
    'A1' = '4. Exactly one clipboard manager starts at logon'
    'U1' = '5. Uninstall Tauri: Electron keeps running with its data'
    'U2' = '5. Uninstall Electron: Tauri keeps running (same pid) with its data'
    'U2-registrations' = '5. Uninstall Electron: Run value and browser hosts removed, restored by the next Tauri start'
  }
  $expectationOf = @{ 'E1' = 'E1'; 'E2' = 'E2'; 'T1' = 'T1'; 'T1-running' = 'T1'; 'T3-tauri-second' = 'T3'; 'T2-open' = 'T2'; 'T2-data' = 'T2'; 'T2-files' = 'T2'
    'T3-electron-second' = 'T3'; 'A1' = 'A1'; 'U1' = 'U1'; 'U2' = 'U2'; 'U2-registrations' = 'U2' }
  $required = @('E1', 'E2', 'T1', 'T2-open', 'T2-data', 'T2-files', 'T3-electron-second', 'A1', 'U1', 'U2', 'U2-registrations')
  if ($State.electronAtInstall -eq 'running') { $required += @('T1-running', 'T3-tauri-second') }

  # Findings first: data loss, two managers at once, autostart.
  $loss = [System.Collections.Generic.List[string]]::new()
  foreach ($pair in @(@('Tauri first start', $State.tauriFirstStart), @('Electron after the Tauri first start', $(if ($State.uninstallTauri) { @{ comparison = $State.uninstallTauri.electronBefore } })),
      @('Electron after the Tauri uninstall', $(if ($State.uninstallTauri) { @{ comparison = $State.uninstallTauri.electronAfter } })),
      @('Tauri after the Electron uninstall', $(if ($State.uninstallElectron) { @{ comparison = $State.uninstallElectron.tauriAfter } })),
      @('Tauri restart after the Electron uninstall', $(if ($State.uninstallElectron) { @{ comparison = $State.uninstallElectron.restart } })))) {
    $comparison = if ($pair[1]) { $pair[1].comparison } else { $null }
    if ($comparison -and -not $comparison.ok) { $loss.Add("$($pair[0]): $(Format-Comparison $comparison)") }
    elseif (-not $comparison) { $loss.Add("$($pair[0]): not observed") }
  }
  $two = [System.Collections.Generic.List[string]]::new()
  if ($State.electronWhileTauri -and $State.electronWhileTauri.bothRunning) { $two.Add("Electron started while Tauri ran kept running ($CoexistSeconds s)") }
  if ($State.tauriWhileElectron -and $State.tauriWhileElectron.bothRunning -and -not $State.tauriWhileElectron.blockedByDialog) { $two.Add("Tauri started while Electron ran kept running without the profile-in-use dialog ($CoexistSeconds s): $($State.tauriWhileElectron.windows -join ' || ')") }
  $lines = @('#### Findings', '')
  $lines += "- **Data loss**: $(if ($loss.Count) { $loss -join ' · ' } else { 'none: every Electron item, pin, Quick Slot, snippet tag and setting was read back through the other app at every step' })"
  $lines += "- **Two clipboard managers at once**: $(if ($two.Count) { $two -join ' · ' } else { 'never observed' })"
  if ($State.tauriWhileElectron) { $lines += "- Tauri started while Electron runs: process alive $($State.tauriWhileElectron.secondAlive), windows: $(if (@($State.tauriWhileElectron.windows).Count) { (Format-Cell ($State.tauriWhileElectron.windows -join ' || ')) } else { 'none' })" }
  if ($State.autostart) { $lines += "- **Autostart at logon after the upgrade**: $($State.autostart.effective) entr$(if ($State.autostart.effective -eq 1) { 'y' } else { 'ies' }) ($(@($State.autostart.apps) -join ', '))" }
  if ($State.tauriFirstStart) { $lines += "- **Electron files after the Tauri first start**: $(if (@($State.tauriFirstStart.changedFiles).Count + @($State.tauriFirstStart.removedFiles).Count + @($State.tauriFirstStart.addedFiles).Count) { "not byte-identical: changed $(@($State.tauriFirstStart.changedFiles) -join ', '); removed $(@($State.tauriFirstStart.removedFiles) -join ', '); added $(@($State.tauriFirstStart.addedFiles) -join ', ')" } else { 'byte-identical' })" }
  if ($State.uninstallElectron) { $lines += "- **Electron uninstall vs Tauri**: running Tauri app $(if ($State.uninstallElectron.tauriAlive) { 'kept running' } else { "**stopped** ($(if ($State.uninstallElectronKill -and @($State.uninstallElectronKill.tauriEnded).Count) { @($State.uninstallElectronKill.tauriEnded) -join ' | ' } else { 'no end event recorded' }))" }); Tauri autostart entries right after $($State.uninstallElectron.autostartAfter), host registrations $($State.uninstallElectron.hostsAfter)/$($State.uninstallElectron.hostsBefore); restored by the next Tauri start: $($State.uninstallElectron.autostartAfterRestart) and $($State.uninstallElectron.hostsAfterRestart)/$($State.uninstallElectron.hostsBefore)" }
  $lines += @('', '#### Criteria (verdict = observation against what the code says)', '', '| Criterion | Expected (code) | Verdict | Observed |', '| --- | --- | --- | --- |')
  foreach ($id in $titles.Keys) {
    if ($id -notin $required -and -not $criteria[$id]) { continue }
    $criterion = $criteria[$id]
    $verdict = if ($criterion) { $criterion.verdict } else { 'not run' }
    $observed = if ($criterion) { $criterion.observed } else { 'phase did not reach this check' }
    $lines += "| $id $($titles[$id]) | $($expectationOf[$id]) | **$verdict** | $(Format-Cell $observed) |"
  }
  Add-Summary ($lines + @('', "Expectations $(($Expectations.Keys) -join ', ') are listed at the top of this summary; ``report`` = matches the code but differs from what the ticket asks.", ''))
  foreach ($id in $required) {
    $criterion = $criteria[$id]
    if (-not $criterion) { Fail "Criterion $id was not evaluated" }
    elseif ($criterion.verdict -eq 'fail') { Fail "Criterion $id failed: $($criterion.observed)" }
  }
}

# ---------------------------------------------------------------- main

$state = Read-State
$phaseTimer = [System.Diagnostics.Stopwatch]::StartNew()
try {
  switch ($Phase) {
    'environment' { Invoke-Environment $state }
    'electron-install' { Invoke-ElectronInstall $state }
    'electron-data' { Invoke-ElectronData $state }
    'tauri-install' { Invoke-TauriInstall $state }
    'tauri-first-start' { Invoke-TauriFirstStart $state }
    'autostart' { Invoke-Autostart $state }
    'uninstall-tauri' { Invoke-UninstallTauri $state }
    'uninstall-electron' { Invoke-UninstallElectron $state }
    'large-seed' { Invoke-LargeSeed $state }
    'electron-passphrase' { Invoke-ElectronPassphrase $state }
    'large-first-start' { Invoke-LargeFirstStart $state }
    'large-round-trip' { Invoke-LargeRoundTrip $state }
    'tauri-passphrase' { Invoke-TauriPassphrase $state }
    'summary' { Invoke-Summary $state }
  }
} catch {
  Fail "$Phase failed: $($_.Exception.Message)"
  Write-Host $_.ScriptStackTrace
  Save-Screenshot "$Phase-error"
} finally {
  if ($Phase -ne 'summary') {
    if (-not $state.phaseSeconds) { $state.phaseSeconds = @{} }
    $state.phaseSeconds[$Phase] = [math]::Round($phaseTimer.Elapsed.TotalSeconds)
  }
  Write-State $state
}
if ($script:Failures.Count) {
  Add-Summary @("> [!CAUTION]", "> Phase ``$Phase``: $(Format-Cell ($script:Failures -join ' · '))", '')
  exit 1
}
exit 0
