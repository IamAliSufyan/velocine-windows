# Proves the updater with two made-up versions: once with the Update button, once by closing the app, once by opening the installer.
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true') { throw 'prove-update.ps1 only runs on GitHub Actions.' }

$root = Split-Path $PSScriptRoot
Set-Location $root
$proof = Join-Path $root 'proof'
$site = Join-Path $env:RUNNER_TEMP 'updates'
New-Item -ItemType Directory -Force $proof, $site | Out-Null
if (Get-Command Set-DisplayResolution -ErrorAction SilentlyContinue) { Set-DisplayResolution 1920 1080 -Force | Out-Null }

$key = Join-Path $env:RUNNER_TEMP 'throwaway.key'
$env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = [guid]::NewGuid().ToString('N')
npx tauri signer generate --ci -p $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD -w $key | Out-Null
$env:TAURI_SIGNING_PRIVATE_KEY = (Get-Content $key -Raw).Trim()
$public = (Get-Content "$key.pub" -Raw).Trim()
$bundle = "$root/src-tauri/target/release/bundle/nsis"

foreach ($version in '0.0.1', '0.0.2') {
  Remove-Item "$bundle/*" -Force -ErrorAction SilentlyContinue
  $config = Join-Path $env:RUNNER_TEMP "config-$version.json"
  @{
    version = $version
    bundle  = @{ createUpdaterArtifacts = $true }
    plugins = @{ updater = @{ pubkey = $public; endpoints = @('http://127.0.0.1:8765/latest.json'); dangerousInsecureTransportProtocol = $true } }
  } | ConvertTo-Json -Depth 6 | Set-Content $config -Encoding utf8
  npx tauri build --bundles nsis --config $config
  if ($LASTEXITCODE) { throw "The build of $version failed." }
  Copy-Item "$bundle/*-setup.exe" "$site/$version.exe"
  Copy-Item "$bundle/*-setup.exe.sig" "$site/$version.sig"
}
@{
  version   = '0.0.2'
  notes     = 'Made-up notes for the test.'
  platforms = @{ 'windows-x86_64' = @{ signature = (Get-Content "$site/0.0.2.sig" -Raw).Trim(); url = 'http://127.0.0.1:8765/0.0.2.exe' } }
} | ConvertTo-Json -Depth 6 | Set-Content "$site/latest.json" -Encoding utf8

$exe = "$env:LOCALAPPDATA/Velocine/velocine-windows.exe"
$waiting = "$env:LOCALAPPDATA/io.github.iamalisufyan.velocine.windows/update/Velocine-update.exe"
$uninstall = 'HKCU:/Software/Microsoft/Windows/CurrentVersion/Uninstall/Velocine'
$policy = 'HKLM:/Software/Policies/Microsoft/Edge/WebView2/AdditionalBrowserArguments'
New-Item $policy -Force | Out-Null
Set-ItemProperty $policy 'velocine-windows.exe' '--remote-debugging-port=9222'
$server = Start-Process python -ArgumentList '-m http.server 8765 --bind 127.0.0.1' -WorkingDirectory $site -WindowStyle Hidden -PassThru

function Installed { (Get-Item $exe).VersionInfo.ProductVersion }
function Wait-For($what, $seconds, [scriptblock]$check) {
  $deadline = (Get-Date).AddSeconds($seconds)
  while ((Get-Date) -lt $deadline) {
    try { if (& $check) { Write-Host "ok: $what"; return } } catch {}
    Start-Sleep 1
  }
  & "$PSScriptRoot/screenshot.ps1" "$proof/failed.png"
  throw "Not in time: $what"
}
function Install-Old {
  Start-Process "$site/0.0.1.exe" '/S' -Wait
  if ((Installed) -notlike '0.0.1*') { throw "Expected 0.0.1, found $(Installed)" }
}

try {
  # 1. The switch is off: the app asks, the Update button installs and the app opens again.
  Install-Old
  Start-Process $exe
  node "$PSScriptRoot/prove-update.mjs" switch-off
  if ($LASTEXITCODE) { throw 'The switch could not be turned off.' }
  (Get-Process velocine-windows).CloseMainWindow() | Out-Null
  Wait-For 'the app closed' 20 { -not (Get-Process velocine-windows -ErrorAction SilentlyContinue) }
  Start-Sleep 5
  if ((Installed) -notlike '0.0.1*') { throw 'It updated although the switch is off.' }
  Write-Host 'ok: nothing is installed while the switch is off'
  Start-Process $exe
  node "$PSScriptRoot/prove-update.mjs" wait-for-dialog
  if ($LASTEXITCODE) { throw 'The update pop-up did not show.' }
  & "$PSScriptRoot/screenshot.ps1" "$proof/update-1-dialog.png"
  node "$PSScriptRoot/prove-update.mjs" press-update
  if ($LASTEXITCODE) { throw 'The update did not download in the background.' }
  & "$PSScriptRoot/screenshot.ps1" "$proof/update-1b-side-bar.png"
  if ((Installed) -notlike '0.0.1*') { throw 'It installed before the restart was pressed.' }
  node "$PSScriptRoot/prove-update.mjs" press-restart
  Wait-For 'Restart to update installed 0.0.2' 120 { (Installed) -like '0.0.2*' }
  Wait-For 'the app opened again' 60 { Get-Process velocine-windows -ErrorAction SilentlyContinue }
  Start-Sleep 8
  & "$PSScriptRoot/screenshot.ps1" "$proof/update-2-reopened.png"
  node "$PSScriptRoot/prove-update.mjs" switch-on
  if ($LASTEXITCODE) { throw 'The switch could not be turned on.' }
  (Get-Process velocine-windows).CloseMainWindow() | Out-Null
  Wait-For 'the app closed' 20 { -not (Get-Process velocine-windows -ErrorAction SilentlyContinue) }

  # 2. The switch is on: the download waits, closing the app installs it, and the app stays closed.
  Remove-Item $waiting -ErrorAction SilentlyContinue
  Install-Old
  Start-Process $exe
  $size = (Get-Item "$site/0.0.2.exe").Length
  Wait-For 'the update was downloaded by itself' 90 { (Get-Item $waiting).Length -eq $size }
  Start-Sleep 2
  & "$PSScriptRoot/screenshot.ps1" "$proof/update-3-ready.png"
  if ((Installed) -notlike '0.0.1*') { throw 'It installed while the app was open.' }
  (Get-Process velocine-windows).CloseMainWindow() | Out-Null
  Wait-For 'closing the app installed 0.0.2' 120 { (Installed) -like '0.0.2*' }
  Start-Sleep 8
  if (Get-Process velocine-windows -ErrorAction SilentlyContinue) { throw 'The app opened again although the user closed it.' }
  Write-Host 'ok: the app stayed closed'

  # 3. Opening a newer installer by hand replaces the old version without a question: nothing is clicked here.
  Install-Old
  $setup = Start-Process "$site/0.0.2.exe" -PassThru
  Wait-For 'the opened installer replaced 0.0.1 without a click' 120 { (Get-ItemProperty $uninstall).DisplayVersion -eq '0.0.2' -and (Installed) -like '0.0.2*' }
  Start-Sleep 3
  & "$PSScriptRoot/screenshot.ps1" "$proof/update-4-installed-over.png"
  if ($setup.HasExited) { throw 'The installer closed without showing its last page.' }
  Stop-Process $setup.Id
  Write-Host 'ok: the installer shows its last page'

  # 4. A first install still asks.
  Start-Process "$env:LOCALAPPDATA/Velocine/uninstall.exe" '/S' -Wait
  Wait-For 'the app was removed' 60 { -not (Test-Path $exe) -and -not (Test-Path $uninstall) }
  $setup = Start-Process "$site/0.0.2.exe" -PassThru
  Start-Sleep 8
  & "$PSScriptRoot/screenshot.ps1" "$proof/update-5-first-install.png"
  if ((Test-Path $exe) -or $setup.HasExited) { throw 'A first install did not wait for the user.' }
  $shell = New-Object -ComObject WScript.Shell
  $shell.AppActivate($setup.Id) | Out-Null
  $shell.SendKeys('{ENTER}')
  Start-Sleep 2
  & "$PSScriptRoot/screenshot.ps1" "$proof/update-6-inner-page.png"
  Stop-Process $setup.Id
  Write-Host 'ok: a first install shows its pages'
} finally {
  Remove-Item $policy -ErrorAction SilentlyContinue
  Stop-Process $server.Id -ErrorAction SilentlyContinue
}
