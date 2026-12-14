# Velocine for Windows

An unofficial, open-source Windows app for your Stremio account. It is built with Tauri (Rust and the WebView2 that Windows already has) and plays video with libmpv.

Velocine is a third-party app. It is not made by or connected with Stremio.

**[Download the installer](https://github.com/IamAliSufyan/velocine-windows/releases/latest/download/Velocine-Windows-Installer.exe)** for Windows 10 or 11 (64-bit).

## What works

**Find something**
- Sign in with your Stremio email and password, or with a code or QR code on another device. The sign-in is kept in Windows Credential Manager.
- Home, Discover, Library and a Calendar of new episodes for the series in your library, with a Windows notification when one is out.
- Search from anywhere with Ctrl+K: your library first, then your addons. Type `>` for commands.
- Title pages with episodes, sources, filters and sorting.

**Watch**
- Subtitles from the file, from your addons or dropped on the player, with their own look and timing.
- Skip intros, recaps and credits with one press, or automatically. Times come from the video's chapters, or from IntroDB if you leave that on.
- Casting to a Chromecast or smart TV on the same network, with the player's own controls.
- A speed slider from 0.5x to 4x, and one button that switches the picture size.
- A picture of the moment under the mouse on the seek bar, a small always-on-top window, and play, pause and skip buttons on the taskbar.
- HDR on HDR screens, RTX Video Super Resolution on NVIDIA RTX cards, and your own `mpv.conf`.

**Download**
- Download a video, an episode or a whole season, pause and go on later. A downloaded video always plays from the file.

**Make it yours**
- Stremio's streaming server starts in the background when it is needed, so Stremio itself can stay closed. Stremio has to be installed.
- An Addons page to add, remove, reorder and configure the addons of your Stremio account, and to share your list with one code. Addons that seem to hold private settings are left out unless you choose them.
- Profiles with a Stremio account each and an optional PIN.
- Big screen (F11) for a PC connected to a TV, with gamepad control.
- Eight themes, and Windows 11's own backdrop behind the side bar.
- Updates by itself, or asks first: it's a switch in Settings.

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
| S | Speed |
| V | Picture size |
| T | Cast to a TV |
| F, or a double click | Full screen |
| F11 | Big screen |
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
