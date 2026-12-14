# Installs the built app, uses it, takes pictures of it and measures its idle memory. Results go to proof/.
$ErrorActionPreference = 'Stop'
$limit = 95
$root = Split-Path $PSScriptRoot
$proof = Join-Path $root 'proof'
New-Item -ItemType Directory -Force $proof | Out-Null
if (Get-Command Set-DisplayResolution -ErrorAction SilentlyContinue) { Set-DisplayResolution 1920 1080 -Force | Out-Null }

$setup = Get-Item "$root/src-tauri/target/release/bundle/nsis/*.exe" | Select-Object -First 1
Start-Process $setup.FullName '/S' -Wait
$exe = "$env:LOCALAPPDATA/Velocine/velocine-windows.exe"
if (-not (Test-Path $exe)) { throw 'The installer did not put the app where it belongs.' }

# WebView2 ignores its environment variable in programs run as administrator, as on GitHub, but follows this policy.
$policy = 'HKLM:/Software/Policies/Microsoft/Edge/WebView2/AdditionalBrowserArguments'
New-Item $policy -Force | Out-Null
Set-ItemProperty $policy 'velocine-windows.exe' '--remote-debugging-port=9222'
node "$PSScriptRoot/drive.mjs" $exe $proof
$used = $LASTEXITCODE
Remove-Item $policy
if ($used) {
  Get-Process velocine-windows -ErrorAction SilentlyContinue | Stop-Process -Force
  Start-Sleep 3
}

# Idle memory: the app on its home page, untouched, without the debug port, with all WebView2 processes it started.
$app = Start-Process $exe -PassThru
Start-Sleep 60
& "$PSScriptRoot/screenshot.ps1" "$proof/13-idle.png"
$all = Get-CimInstance Win32_Process
$family = @($app.Id)
do {
  $count = $family.Count
  $family = @($family) + @($all | Where-Object { $_.ParentProcessId -in $family -and $_.ProcessId -notin $family } | ForEach-Object ProcessId)
} while ($family.Count -gt $count)
$table = Get-CimInstance Win32_PerfRawData_PerfProc_Process | Where-Object { $_.IDProcess -in $family } | ForEach-Object {
  $process = $_
  $line = ($all | Where-Object ProcessId -eq $process.IDProcess).CommandLine
  [pscustomobject]@{
    Process   = $process.Name
    Role      = if ($line -match '--type=([\w-]+)') { $Matches[1] } else { 'main' }
    PrivateMB = [math]::Round($process.WorkingSetPrivate / 1MB, 1)
    TotalMB   = [math]::Round($process.WorkingSet / 1MB, 1)
  }
}
$private = [math]::Round(($table | Measure-Object PrivateMB -Sum).Sum, 1)
$report = ($table | Format-Table | Out-String) + "Idle private memory: $private MB (limit $limit MB)`nInstaller: $([math]::Round($setup.Length / 1MB, 1)) MB"
$report | Tee-Object "$proof/memory.txt"
Stop-Process $app -Force

if ($used) { throw 'Using the app failed, see above.' }
if ($private -gt $limit) { throw "Idle memory is over the limit: $private MB." }
