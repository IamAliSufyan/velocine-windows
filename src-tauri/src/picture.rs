//! Picture quality: NVIDIA's RTX Super Resolution and the user's own mpv.conf.

use std::path::PathBuf;
use std::time::Duration;
use std::{fs, thread};

use tauri::{AppHandle, Manager};

use crate::commands::{State, work};

const NEW_CONF: &str = "\
# Your own mpv options, one per line, as in mpv's manual: https://mpv.io/manual/stable/#options
# They are used from the next video on. Velocine sets its own window, sound volume and keys.
#
# Examples (remove the # to use one):
# scale=ewa_lanczossharp
# deband=yes
# tone-mapping=bt.2446a
";

/// Pictures this high are sharp enough already.
const MAX_HEIGHT: u32 = 1440;

#[cfg(windows)]
fn graphics_cards() -> Vec<String> {
    use windows::Win32::Graphics::Gdi::{DISPLAY_DEVICEW, EnumDisplayDevicesW};
    (0..)
        .map_while(|n| {
            let mut device = DISPLAY_DEVICEW { cb: size_of::<DISPLAY_DEVICEW>() as u32, ..Default::default() };
            // SAFETY: `device` is valid for the call and says its own size.
            unsafe { EnumDisplayDevicesW(None, n, &mut device, 0) }.as_bool().then(|| {
                String::from_utf16_lossy(&device.DeviceString).trim_end_matches('\0').to_string()
            })
        })
        .collect()
}

#[cfg(not(windows))]
fn graphics_cards() -> Vec<String> {
    Vec::new()
}

fn is_rtx(card: &str) -> bool {
    card.contains("NVIDIA") && card.contains("RTX")
}

#[tauri::command]
pub async fn has_rtx() -> bool {
    graphics_cards().iter().any(|card| is_rtx(card))
}

/// Turns Super Resolution on for the video that just opened, if it is on in Settings and the video can have it.
pub fn upscale(app: &AppHandle) {
    if app.state::<State>().store.get_pref("rtx").as_deref() != Some("yes") {
        return;
    }
    let app = app.clone();
    // Not on the player's own thread: it must never wait for the player's lock.
    thread::spawn(move || {
        let Some(core) = app.state::<State>().core() else { return };
        // The decoder is known from the first picture on.
        for _ in 0..30 {
            let Some(decoder) = core.get_string("hwdec-current").filter(|d| !d.is_empty()) else {
                thread::sleep(Duration::from_millis(100));
                continue;
            };
            let height = core.get_string("video-params/h").and_then(|h| h.parse().ok()).unwrap_or(u32::MAX);
            // The filter works on pictures that stay on the graphics card.
            if decoder == "d3d11va" && height <= MAX_HEIGHT {
                let _ = core.command(&["vf", "set", "@rtx:d3d11vpp=scale=2:scaling-mode=nvidia"]);
            }
            return;
        }
    });
}

pub fn mpv_conf(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_local_data_dir().map_err(|e| e.to_string())?.join("mpv.conf"))
}

#[tauri::command]
pub async fn open_mpv_conf(app: AppHandle) -> Result<(), String> {
    work(app, |app, _| {
        let file = mpv_conf(app)?;
        let error = |e: std::io::Error| format!("mpv.conf could not be opened ({e}).");
        if !file.exists() {
            fs::write(&file, NEW_CONF).map_err(error)?;
        }
        // Windows has no program for .conf files.
        std::process::Command::new("notepad.exe").arg(&file).spawn().map(|_| ()).map_err(error)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_rtx_cards_have_super_resolution() {
        assert!(is_rtx("NVIDIA GeForce RTX 4070"));
        assert!(is_rtx("NVIDIA RTX A2000 Laptop GPU"));
        assert!(!is_rtx("NVIDIA GeForce GTX 1060"));
        assert!(!is_rtx("AMD Radeon RX 7800 XT"));
    }

    #[test]
    fn a_new_conf_changes_nothing() {
        assert!(NEW_CONF.lines().all(|l| l.starts_with('#')));
    }
}
