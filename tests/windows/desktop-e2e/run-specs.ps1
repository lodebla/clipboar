# Runs the desktop E2E specs de-elevated (see prepare.ps1 for why). Started through
# `gsudo --integrity Medium`, which may not carry the caller's environment or console, so the
# environment comes from a JSON file and the output and exit code go to files as well.
param(
  [Parameter(Mandatory)] [string]$EnvFile,
  [Parameter(Mandatory)] [string]$OutDir
)
$ErrorActionPreference = 'Continue'
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$log = Join-Path $OutDir 'specs.log'
foreach ($entry in (Get-Content -LiteralPath $EnvFile -Raw | ConvertFrom-Json)) {
  Set-Item -LiteralPath "env:$($entry.Name)" -Value $entry.Value
}
Set-Location -LiteralPath $env:GITHUB_WORKSPACE
& {
  $label = (whoami /groups | Select-String 'Mandatory Label') -replace '\s{2,}', ' '
  "Integrity: $label"
  "node $(node --version); tauri-driver $env:TAURI_DRIVER_PATH; msedgedriver $env:TAURI_NATIVE_DRIVER"
  # playwright.desktop.config.ts writes results.json under .artifacts/browser-qa/desktop-e2e/<run>.
  # Bounded below the step's timeout, so a hung spec still leaves results.json and this log.
  npx playwright test --config playwright.desktop.config.ts --global-timeout 2100000 2>&1
  "PLAYWRIGHT_EXIT=$LASTEXITCODE"
} 2>&1 | Tee-Object -FilePath $log
$match = Select-String -LiteralPath $log -Pattern '^PLAYWRIGHT_EXIT=(\d+)' | Select-Object -Last 1
$exit = if ($match) { [int]$match.Matches[0].Groups[1].Value } else { 1 }
