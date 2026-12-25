//! App updates from the project's GitHub releases. The updater plugin checks each download against the public
//! key in tauri.conf.json, so only an installer signed with the project's own key is ever started.

use std::path::PathBuf;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::commands::{MINUTE, State, lock, now};
use crate::tray;

/// How long an answer counts when the page asks again because the window came to the front.
const CHECK_AGAIN: i64 = 6 * 60 * MINUTE;

#[derive(Default)]
pub struct Updates {
    found: Mutex<Option<Update>>,
    /// The checked installer, waiting for the app to quit.
    ready: Mutex<Option<PathBuf>>,
    /// Only one download at a time.
    download: tauri::async_runtime::Mutex<()>,
    checked_at: AtomicI64,
    /// The user pressed Update, so the app opens again after the install.
    reopen: AtomicBool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    version: String,
    notes: String,
    ready: bool,
}

fn automatic(state: &State) -> bool {
    state.store.get_pref("autoUpdate").as_deref() != Some("no")
}

fn check_is_due(checked_at: i64, now: i64, asked: bool) -> bool {
    asked || checked_at == 0 || now - checked_at >= CHECK_AGAIN
}

/// What the installer is told: no window when it runs after closing the app, a progress bar when the user waits.
fn installer_arguments(reopen: bool) -> &'static [&'static str] {
    if reopen { &["/P", "/R", "/UPDATE"] } else { &["/S", "/UPDATE"] }
}

fn percent(done: u64, total: Option<u64>) -> Option<u32> {
    let total = total.filter(|&t| t > 0)?;
    let pct = (u128::from(done) * 100 / u128::from(total)).min(100);
    Some(pct as u32)
}

fn info(updates: &Updates) -> Option<UpdateInfo> {
    let ready = lock(&updates.ready).is_some();
    lock(&updates.found).as_ref().map(|u| UpdateInfo {
        version: u.version.clone(),
        notes: u.body.clone().unwrap_or_default(),
        ready,
    })
}

#[tauri::command]
pub async fn check_update(app: AppHandle, asked: bool) -> Result<Option<UpdateInfo>, String> {
    let updates = app.state::<Updates>();
    if !check_is_due(updates.checked_at.load(Ordering::Relaxed), now(), asked) {
        return Ok(info(&updates));
    }
    let failed = |_| "Velocine couldn't check for updates".to_string();
    let found = app.updater().map_err(failed)?.check().await.map_err(failed)?;
    updates.checked_at.store(now(), Ordering::Relaxed);
    let is_new = {
        let mut known = lock(&updates.found);
        let is_new = found.is_some()
            && found.as_ref().map(|u| &u.version) != known.as_ref().map(|u| &u.version);
        if is_new || found.is_none() {
            *lock(&updates.ready) = None;
        }
        *known = found;
        is_new
    };
    let answer = info(&updates);
    if is_new && !asked && !automatic(&app.state::<State>())
        && let Some(update) = &answer
    {
        let _ = app
            .notification()
            .builder()
            .title("Update available")
            .body(format!("Velocine {} is ready to install.", update.version))
            .show();
    }
    Ok(answer)
}

/// Downloads the update that was found. It is installed when the app quits.
#[tauri::command]
pub async fn download_update(app: AppHandle) -> Result<(), String> {
    let updates = app.state::<Updates>();
    let _one = updates.download.lock().await;
    if lock(&updates.ready).is_some() {
        return Ok(());
    }
    let Some(update) = lock(&updates.found).clone() else {
        return Err("There is no update to install".into());
    };
    let _ = app.emit("update-progress", 0u32);
    let mut done: u64 = 0;
    let mut last: u32 = 0;
    let bytes = update
        .download(
            |chunk, total| {
                done = done.saturating_add(chunk as u64);
                if let Some(pct) = percent(done, total)
                    && pct != last
                {
                    last = pct;
                    let _ = app.emit("update-progress", pct);
                }
            },
            || {},
        )
        .await
        .map_err(|_| "The update couldn't be downloaded".to_string())?;
    let folder = app.path().app_local_data_dir().map_err(|e| e.to_string())?.join("update");
    let file = folder.join("Velocine-update.exe");
    let save = || std::fs::create_dir_all(&folder).and_then(|()| std::fs::write(&file, &bytes));
    save().map_err(|_| "The update couldn't be saved on this computer".to_string())?;
    *lock(&updates.ready) = Some(file);
    Ok(())
}

/// Installs now: the app quits cleanly and the installer opens the new version.
#[tauri::command]
pub async fn install_update(app: AppHandle) -> Result<(), String> {
    download_update(app.clone()).await?;
    app.state::<Updates>().reopen.store(true, Ordering::Relaxed);
    tray::quit_cleanly(app);
    Ok(())
}

/// The last thing the app does. Nothing is installed if the switch was turned off after the download.
pub fn on_exit(app: &AppHandle) {
    let updates = app.state::<Updates>();
    let reopen = updates.reopen.load(Ordering::Relaxed);
    if !reopen && !automatic(&app.state::<State>()) {
        return;
    }
    if let Some(file) = lock(&updates.ready).take() {
        let _ = std::process::Command::new(file).args(installer_arguments(reopen)).spawn();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checks_at_start_then_after_six_hours_or_when_asked() {
        assert!(check_is_due(0, 1, false));
        assert!(!check_is_due(1000, 1000 + CHECK_AGAIN - 1, false));
        assert!(check_is_due(1000, 1000 + CHECK_AGAIN, false));
        assert!(check_is_due(1000, 1001, true));
    }

    #[test]
    fn closing_the_app_installs_silently_and_does_not_reopen_it() {
        assert!(!installer_arguments(false).contains(&"/R"));
        assert!(installer_arguments(false).contains(&"/S"));
        assert!(installer_arguments(true).contains(&"/R"));
    }

    #[test]
    fn percent_handles_missing_zero_overflow_and_cap() {
        assert_eq!(percent(0, None), None);
        assert_eq!(percent(100, Some(0)), None);
        assert_eq!(percent(0, Some(100)), Some(0));
        assert_eq!(percent(1, Some(200)), Some(0));
        assert_eq!(percent(50, Some(200)), Some(25));
        assert_eq!(percent(200, Some(200)), Some(100));
        assert_eq!(percent(300, Some(200)), Some(100));
        assert_eq!(percent(u64::MAX, Some(u64::MAX)), Some(100));
        assert_eq!(percent(1 << 62, Some(1 << 63)), Some(50));
    }
}
