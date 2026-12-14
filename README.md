# Velocine for Windows

An unofficial, open-source Windows app for your Stremio account. It is built with Tauri (Rust and the WebView2 that Windows already has) and plays video with libmpv.

Velocine is a third-party app. It is not made by or connected with Stremio.

**[Download the test version](https://github.com/IamAliSufyan/velocine-windows/releases/download/v0.1.0/Velocine-Windows-Installer.exe)** for Windows 10 or 11 (64-bit). The app is still in development.

## What works

- Sign in with your Stremio email and password, or with a code or QR code on another device. The sign-in is kept in Windows Credential Manager.
- Search from anywhere with Ctrl+K: your library first, then your addons. Type `>` for commands.
- A title page with the description, rating, year and length that your addons give.
- Play a video file from your computer: open it with Velocine, or give it on the command line.
- Eight themes, and Windows 11's own backdrop behind the side bar.
- Saved addon answers, so pages you have seen before also open without internet.

## Keys

| Key | What it does |
|---|---|
| Ctrl+K | Search and commands |
| Alt+Left, Alt+Right, or the side buttons of the mouse | Back and forward |
| Ctrl+, | Settings |
| Space | Play or pause |
| Left, Right | Skip 10 seconds |
| Up, Down, or the mouse wheel | Volume |
| M | Mute |
| F, or a double click | Full screen |
| Esc | Leave full screen, then close the video |

## Build it

You need Windows 10 or 11, Node 22, Rust (stable, MSVC) and 7-Zip.

```powershell
./scripts/get-mpv.ps1
npm ci
npx tauri build
```

`npm run check` runs the page's and the app's tests. `scripts/prove.ps1` installs the built app, uses it, takes pictures of each step and measures its memory.

## Disclaimer

Velocine shows what your own Stremio account and addons provide. It has no content of its own and does not come with addons that supply any. Download only content you have the right to download, and follow the laws of your country.

## Licenses

Velocine's own code is under the [MIT License](LICENSE). It uses an LGPL build of [mpv](https://mpv.io) as a separate DLL, the Figtree font (SIL Open Font License) and Lucide icons (ISC License).
