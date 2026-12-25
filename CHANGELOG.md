# Changelog

What changed in each version of Velocine for Windows.

## 0.3.2 (25 December 2026)

**New**
- While a video loads, the title's logo fills up from left to right to show how far it is.
- A new version shows in the side bar, above Settings, on every page. It shows the download percentage, and then **Restart to update**.
- Starting an update no longer closes the app when the download is done. It closes when you press **Restart to update**.

**Fixed**
- After a torrent source had failed once, it kept failing, and so did other episodes from the same torrent. The next try now starts fresh.

## 0.3.1 (25 December 2026)

**Fixed**
- Torrent sources that came without trackers often failed with "Could not start the stream (Request timed out)". They now find people to load from the way Stremio does.
- A source that takes too long no longer tells you to check the streaming server.
- The installer replaces an older version without asking you to uninstall it first.

**New**
- The installer has Velocine's own pictures and icon.

## 0.3.0 (17 December 2026)

**New**
- New player controls. Play, the jump buttons and the seek bar share one line, with language, volume, episodes, speed, More and full screen below it.
- Picture size and casting moved into the More menu. Their keys, `V` and `T`, still work.
- Language buttons set the sound and the subtitles in one press.
- Subtitles, sound and speed open in a panel beside the video, so the panel no longer covers the picture.
- Pausing shows the title, the episode and a short description.
- The Velocine logo and name are at the top of every page outside the player.

**Fixed**
- A video could fail to start with "Could not start the stream (Network error)".
- The Episodes panel showed the first season for a moment before the one you are watching, so a quick click could play the wrong episode.
- Going back to a title's page could start the video again.
- Subtitles could end up behind the controls while the Subtitles panel was open.

## 0.2.0 (15 December 2026)

**New**
- Addons page: add, remove, reorder and configure the addons of your Stremio account, and share your list with one code. Addons that seem to hold private settings are left out unless you choose them.
- Cast to a Chromecast or smart TV on the same network.
- Speed slider from 0.5x to 4x, and one button for the picture size.
- Stremio's streaming server starts by itself in the background. Stremio has to be installed, but can stay closed.
- Calendar of new episodes, profiles with an optional PIN, big screen mode with gamepad control, and HDR.
- Automatic updates, with a switch in Settings.

## 0.1.0 (14 December 2026)

First test version.
