# Installs the built app, runs the local test server, uses the app, takes pictures and measures signed-in idle memory. Results go to proof/.
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true') {
  throw 'prove.ps1 only runs on GitHub Actions (GITHUB_ACTIONS=true) because it edits the hosts file and trusts a test certificate.'
}

$limit = 95
$root = Split-Path $PSScriptRoot
$proof = Join-Path $root 'proof'
New-Item -ItemType Directory -Force $proof | Out-Null
if (Get-Command Set-DisplayResolution -ErrorAction SilentlyContinue) { Set-DisplayResolution 1920 1080 -Force | Out-Null }

$hosts = @('api.strem.io', 'v3-cinemeta.strem.io', 'link.stremio.com', 'images.metahub.space', 'api.introdb.app')
$hostsFile = "$env:SystemRoot\System32\drivers\etc\hosts"
$hostsMarker = '# velocine-test'
$tempDir = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { [System.IO.Path]::GetTempPath() }
$pfx = Join-Path $tempDir 'velocine-test.pfx'
$cer = Join-Path $tempDir 'velocine-test.cer'
$pem = Join-Path $tempDir 'velocine-test.pem'
$pfxPass = [guid]::NewGuid().ToString('N')
$policy = 'HKLM:/Software/Policies/Microsoft/Edge/WebView2/AdditionalBrowserArguments'

$cert = $null
$server = $null
$app = $null
$hostsEdited = $false
$used = 0
$private = 0

try {
  $cert = New-SelfSignedCertificate -DnsName $hosts -CertStoreLocation 'Cert:\LocalMachine\My' -FriendlyName 'Velocine Test Server' -NotAfter (Get-Date).AddHours(2)
  $securePass = ConvertTo-SecureString $pfxPass -AsPlainText -Force
  # Node 22 OpenSSL 3 rejects legacy TripleDES-SHA1 PFX files by default.
  Export-PfxCertificate -Cert $cert -FilePath $pfx -Password $securePass -CryptoAlgorithmOption AES256_SHA256 | Out-Null
  Export-Certificate -Cert $cert -FilePath $cer | Out-Null
  Set-Content $pem "-----BEGIN CERTIFICATE-----`n$([Convert]::ToBase64String($cert.RawData, 'InsertLineBreaks'))`n-----END CERTIFICATE-----" -Encoding ascii
  Import-Certificate -FilePath $cer -CertStoreLocation 'Cert:\LocalMachine\Root' | Out-Null

  $existing = @(Get-Content $hostsFile | Where-Object { $_ -notmatch [regex]::Escape($hostsMarker) })
  $added = $hosts | ForEach-Object { "127.0.0.1 $_ $hostsMarker" }
  Set-Content -Path $hostsFile -Value ($existing + $added) -Encoding ascii
  $hostsEdited = $true
  if (Get-Command Clear-DnsClientCache -ErrorAction SilentlyContinue) { Clear-DnsClientCache -ErrorAction SilentlyContinue }

  $serverOut = Join-Path $proof 'test-server.log'
  $serverErr = Join-Path $proof 'test-server.err.log'
  $server = Start-Process node -ArgumentList "`"$PSScriptRoot\test-server.mjs`" `"$pfx`" $pfxPass" -WindowStyle Hidden -RedirectStandardOutput $serverOut -RedirectStandardError $serverErr -PassThru
  $deadline = (Get-Date).AddSeconds(20)
  $ready = $false
  while ((Get-Date) -lt $deadline) {
    if ($server.HasExited) {
      $errText = if (Test-Path $serverErr) { Get-Content $serverErr -Raw } else { '' }
      throw "The test server exited with $($server.ExitCode). $errText"
    }
    try {
      $a = Invoke-WebRequest 'http://127.0.0.1:11470/settings' -UseBasicParsing -TimeoutSec 2
      $b = Invoke-WebRequest 'https://api.strem.io/test/log' -UseBasicParsing -TimeoutSec 2
      if ($a.StatusCode -eq 200 -and $b.StatusCode -eq 200) { $ready = $true; break }
    } catch {}
    Start-Sleep -Milliseconds 250
  }
  if (-not $ready) { throw 'The test server did not answer in time.' }

  $setup = Get-Item "$root/src-tauri/target/release/bundle/nsis/*.exe" | Select-Object -First 1
  Start-Process $setup.FullName '/S' -Wait
  $exe = "$env:LOCALAPPDATA/Velocine/velocine-windows.exe"
  if (-not (Test-Path $exe)) { throw 'The installer did not put the app where it belongs.' }

  # WebView2 ignores its environment variable in programs run as administrator, as on GitHub, but follows this policy.
  New-Item $policy -Force | Out-Null
  Set-ItemProperty $policy 'velocine-windows.exe' '--remote-debugging-port=9222'
  $env:NODE_EXTRA_CA_CERTS = $pem
  node "$PSScriptRoot/drive.mjs" $exe $proof
  $used = $LASTEXITCODE
  Remove-Item Env:NODE_EXTRA_CA_CERTS -ErrorAction SilentlyContinue
  Remove-Item $policy -ErrorAction SilentlyContinue
  if ($used) {
    Get-Process velocine-windows -ErrorAction SilentlyContinue | Stop-Process -Force
    Start-Sleep 3
  }

  # Idle memory: signed-in home page (left signed in by drive.mjs while the test server still runs), without the debug port.
  $app = Start-Process $exe -PassThru
  Start-Sleep 60
  & "$PSScriptRoot/screenshot.ps1" "$proof/13-idle.png"
  $all = Get-CimInstance Win32_Process
  # Windows reuses process numbers, so a real child is also younger than its parent.
  $family = @{ [uint32]$app.Id = $app.StartTime }
  do {
    $count = $family.Count
    foreach ($p in $all) {
      $parent = $family[$p.ParentProcessId]
      if ($parent -and -not $family.ContainsKey($p.ProcessId) -and $p.CreationDate -ge $parent) { $family[$p.ProcessId] = $p.CreationDate }
    }
  } while ($family.Count -gt $count)
  $table = Get-CimInstance Win32_PerfRawData_PerfProc_Process | Where-Object { $family.ContainsKey([uint32]$_.IDProcess) } | ForEach-Object {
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
  $app = $null
} finally {
  if ($app -and -not $app.HasExited) { Stop-Process $app -Force -ErrorAction SilentlyContinue }
  if (Test-Path $policy) { Remove-Item $policy -ErrorAction SilentlyContinue }
  if ($server -and -not $server.HasExited) { Stop-Process -Id $server.Id -Force -ErrorAction SilentlyContinue }
  if ($hostsEdited -and (Test-Path $hostsFile)) {
    $kept = @(Get-Content $hostsFile | Where-Object { $_ -notmatch [regex]::Escape($hostsMarker) })
    Set-Content -Path $hostsFile -Value $kept -Encoding ascii
  }
  if ($cert) {
    Remove-Item "Cert:\LocalMachine\Root\$($cert.Thumbprint)" -Force -ErrorAction SilentlyContinue
    Remove-Item "Cert:\LocalMachine\My\$($cert.Thumbprint)" -Force -ErrorAction SilentlyContinue
  }
  Remove-Item Env:NODE_EXTRA_CA_CERTS -ErrorAction SilentlyContinue
  Remove-Item $pfx, $cer, $pem -Force -ErrorAction SilentlyContinue
}

if ($used) { throw 'Using the app failed, see above.' }
if ($private -gt $limit) { throw "Idle memory is over the limit: $private MB." }
