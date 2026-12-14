# Saves a picture of the whole desktop, so the video and Windows' own backdrop are in it.
param([Parameter(Mandatory)][string]$Path)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing, System.Windows.Forms
$screen = [System.Windows.Forms.SystemInformation]::VirtualScreen
$picture = [System.Drawing.Bitmap]::new($screen.Width, $screen.Height)
$canvas = [System.Drawing.Graphics]::FromImage($picture)
$canvas.CopyFromScreen($screen.Location, [System.Drawing.Point]::Empty, $screen.Size)
$picture.Save($Path, [System.Drawing.Imaging.ImageFormat]::Png)
$canvas.Dispose()
$picture.Dispose()
