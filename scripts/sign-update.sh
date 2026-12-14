#!/bin/bash
# Signs an installer and writes latest.json, the file that installed apps read. Upload both with the release.
# Usage: scripts/sign-update.sh <Velocine-Windows-Installer.exe> <version> [notes]
# The key is read from $VELOCINE_SIGNING (default: ~/.velocine-windows-signing) and never leaves this computer.
set -euo pipefail
installer=$1 version=$2 notes=${3:-}
keys=${VELOCINE_SIGNING:-$HOME/.velocine-windows-signing}
cd "$(dirname "$0")/.."
[ "$(node -p "require('./src-tauri/tauri.conf.json').version")" = "$version" ] || { echo "tauri.conf.json has another version" >&2; exit 1; }
TAURI_SIGNING_PRIVATE_KEY_PATH="$keys/updater.key" TAURI_SIGNING_PRIVATE_KEY_PASSWORD="$(cat "$keys/password.txt")" \
  npx tauri signer sign "$installer" >/dev/null
node -e '
const [installer, version, notes] = process.argv.slice(1);
const fs = require("fs");
fs.writeFileSync(require("path").join(require("path").dirname(installer), "latest.json"), JSON.stringify({
  version, notes, pub_date: new Date().toISOString(),
  platforms: { "windows-x86_64": {
    signature: fs.readFileSync(installer + ".sig", "utf8").trim(),
    url: `https://github.com/IamAliSufyan/velocine-windows/releases/download/v${version}/Velocine-Windows-Installer.exe`,
  } },
}, null, 2) + "\n");
' "$installer" "$version" "$notes"
echo "Signed. Upload $(basename "$installer") and latest.json to the release v$version (not as a pre-release)."
