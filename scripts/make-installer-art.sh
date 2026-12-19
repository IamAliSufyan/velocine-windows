#!/bin/bash
# Draws the installer's pictures (src-tauri/installer/*.bmp) from art.html, at twice the size for sharp screens.
# Usage: CHROME=<path to Chrome or chrome-headless-shell> scripts/make-installer-art.sh
set -euo pipefail
cd "$(dirname "$0")/../src-tauri/installer"
shot=$(mktemp -d)/art.png
"$CHROME" --headless --hide-scrollbars --allow-file-access-from-files --force-device-scale-factor=2 --window-size=164,371 --screenshot="$shot" "file://$PWD/art.html" 2>/dev/null
ffmpeg -y -v error -i "$shot" -vf crop=328:628:0:0 -pix_fmt bgr24 sidebar.bmp
ffmpeg -y -v error -i "$shot" -vf crop=300:114:0:628 -pix_fmt bgr24 header.bmp
