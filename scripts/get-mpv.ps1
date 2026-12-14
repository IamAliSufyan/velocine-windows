# Downloads the LGPL build of libmpv that the app ships with, into vendor/mpv (not in git).
# To update: change the release, the file name and the checksum together (the release lists its checksums).
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$release = '2026-12-13-55de5f1627'
$file = 'mpv-dev-lgpl-x86_64-20261213-git-55de5f1627.7z'
$sha256 = '75e04f585df219aba663f00121834955e4e838eb9a419f60af2ed27e1865c6d9'

$folder = Join-Path $PSScriptRoot '../vendor/mpv'
New-Item -ItemType Directory -Force $folder | Out-Null
$archive = Join-Path $folder $file

Invoke-WebRequest "https://github.com/zhongfly/mpv-winbuild/releases/download/$release/$file" -OutFile $archive
if ((Get-FileHash $archive -Algorithm SHA256).Hash -ne $sha256) {
  Remove-Item $archive
  throw 'The libmpv download does not match its checksum.'
}
7z e $archive "-o$folder" 'libmpv-2.dll' -y | Out-Null
if ($LASTEXITCODE) { throw '7-Zip could not unpack libmpv.' }
Remove-Item $archive
Get-Item (Join-Path $folder 'libmpv-2.dll') | Select-Object Name, Length
