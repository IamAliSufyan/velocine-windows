# Saves a picture of the whole desktop, so the video and Windows' own backdrop are in it.
param([Parameter(Mandatory)][string]$Path, [switch]$Video)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing, System.Windows.Forms
$screen = [System.Windows.Forms.SystemInformation]::VirtualScreen
$picture = [System.Drawing.Bitmap]::new($screen.Width, $screen.Height)
$canvas = [System.Drawing.Graphics]::FromImage($picture)
$canvas.CopyFromScreen($screen.Location, [System.Drawing.Point]::Empty, $screen.Size)
$picture.Save($Path, [System.Drawing.Imaging.ImageFormat]::Png)
$canvas.Dispose()
# With -Video the test pattern's yellow and magenta must be on the screen; a moving clock doesn't prove a picture.
$line = if ($Video) { 0..($picture.Width - 1) | ForEach-Object { $picture.GetPixel($_, [int]($picture.Height * 0.4)) } }
$picture.Dispose()
if ($Video) {
  $yellow = @($line | Where-Object { $_.R -gt 200 -and $_.G -gt 200 -and $_.B -lt 60 }).Count
  $magenta = @($line | Where-Object { $_.R -gt 200 -and $_.G -lt 80 -and $_.B -gt 200 }).Count
  if ($yellow -lt 50 -or $magenta -lt 50) { throw "The video's picture is not on the screen." }
}
