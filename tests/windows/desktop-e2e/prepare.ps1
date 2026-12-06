# Prepares a windows-latest runner for the desktop E2E specs (tests/e2e-desktop) and the paste matrix.
#
# - msedgedriver must match the WebView2 runtime the app loads, not the installed Edge: the runner
#   image ships one for Edge (EDGEWEBDRIVER), so the exact runtime version is downloaded.
# - The runner is elevated. Since WebView2 150, an elevated app ignores
#   WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS, which is how msedgedriver opens DevTools
#   (MicrosoftEdge/WebView2Feedback#5645, tauri-apps/wry#1782), so the specs run de-elevated with
#   gsudo --integrity Medium and need write access to the checkout.
$ErrorActionPreference = 'Stop'

function Add-Env([string]$Name, [string]$Value) {
  "$Name=$Value" | Out-File -FilePath $env:GITHUB_ENV -Encoding utf8 -Append
  Write-Host "$Name=$Value"
}

$clients = 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients'
$runtime = (Get-ItemProperty -LiteralPath "$clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}" -ErrorAction SilentlyContinue).pv
$edge = (Get-ItemProperty -LiteralPath "$clients\{56EB18F8-B008-4CBD-B6D2-8C97FE7E9062}" -ErrorAction SilentlyContinue).pv
Write-Host "WebView2 runtime: $runtime; Edge: $edge; image EdgeDriver dir: $env:EDGEWEBDRIVER"
if (-not $runtime) { throw 'WebView2 runtime version not found in the registry' }

$driverDir = Join-Path $env:RUNNER_TEMP 'edgedriver'
New-Item -ItemType Directory -Force -Path $driverDir | Out-Null
$zip = Join-Path $driverDir 'edgedriver_win64.zip'
$driver = $null
foreach ($url in @("https://msedgedriver.microsoft.com/$runtime/edgedriver_win64.zip", "https://msedgedriver.azureedge.net/$runtime/edgedriver_win64.zip")) {
  try {
    Invoke-WebRequest -Uri $url -OutFile $zip -UseBasicParsing
    Expand-Archive -LiteralPath $zip -DestinationPath $driverDir -Force
    $driver = Join-Path $driverDir 'msedgedriver.exe'
    Write-Host "Downloaded msedgedriver $runtime from $url"
    break
  } catch {
    Write-Host "Download from $url failed: $($_.Exception.Message)"
  }
}
if (-not $driver -and $env:EDGEWEBDRIVER) {
  $driver = Join-Path $env:EDGEWEBDRIVER 'msedgedriver.exe'
  Write-Host "::warning::Using the image's msedgedriver for Edge $edge; WebView2 runtime is $runtime"
}
if (-not $driver -or -not (Test-Path -LiteralPath $driver)) { throw 'No msedgedriver available' }
Write-Host "msedgedriver: $(& $driver --version)"
Add-Env 'TAURI_NATIVE_DRIVER' $driver

$tauriDriver = (Get-Command tauri-driver -ErrorAction Stop).Source
Add-Env 'TAURI_DRIVER_PATH' $tauriDriver

choco install gsudo -y --no-progress | Out-Host
$gsudo = Get-ChildItem -Path "$env:ProgramFiles\gsudo", "$env:ProgramData\chocolatey\bin", 'C:\tools' -Filter gsudo.exe -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $gsudo) { throw 'gsudo.exe not found after choco install' }
Add-Env 'GSUDO' $gsudo.FullName

# The de-elevated specs write .artifacts, dist and the app's temp profiles under the checkout.
icacls $env:GITHUB_WORKSPACE /grant 'Everyone:(OI)(CI)F' /C /Q | Out-Null
Write-Host "Granted Everyone full control on $env:GITHUB_WORKSPACE (exit $LASTEXITCODE)"
