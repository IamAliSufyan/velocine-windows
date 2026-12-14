//! System tray icon (shown only while hidden in the tray) and close-button handling.

use std::f32::consts::TAU;
use std::sync::atomic::{AtomicU8, Ordering};
use std::thread;

use tauri::image::Image;
use tauri::menu::{Menu, MenuBuilder, MenuItemBuilder};
use tauri::tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::window::{ProgressBarState, ProgressBarStatus};
use tauri::{AppHandle, CloseRequestApi, Emitter, Manager, WebviewWindow, Window};

use crate::commands::{self, State};

const TRAY_ID: &str = "velocine-tray";
const MENU_OPEN: &str = "tray-open";
const MENU_TOGGLE: &str = "tray-toggle";
const MENU_QUIT: &str = "tray-quit";

const PROGRESS_IDLE: u8 = 255;
const PROGRESS_INDETERMINATE: u8 = 254;
const RING_TRACK: [u8; 4] = [74, 74, 88, 220];
const RING_FILL: [u8; 4] = [168, 108, 255, 255];

static LAST_PROGRESS: AtomicU8 = AtomicU8::new(PROGRESS_IDLE);

/// Total progress across active downloads, shown on the taskbar and tray icon.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OverallProgress {
    Idle,
    Indeterminate,
    Percent(u8),
}

impl OverallProgress {
    fn encode(self) -> u8 {
        match self {
            Self::Idle => PROGRESS_IDLE,
            Self::Indeterminate => PROGRESS_INDETERMINATE,
            Self::Percent(p) => p.min(100),
        }
    }

    fn decode(raw: u8) -> Self {
        match raw {
            PROGRESS_IDLE => Self::Idle,
            PROGRESS_INDETERMINATE => Self::Indeterminate,
            p => Self::Percent(p.min(100)),
        }
    }
}

fn load_progress() -> OverallProgress {
    OverallProgress::decode(LAST_PROGRESS.load(Ordering::Acquire))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloseAction {
    Ask,
    Tray,
    Quit,
}

/// Decides what the X button should do given the `closeButton` pref and active downloads.
pub fn close_decision(pref: Option<&str>, has_active_downloads: bool) -> CloseAction {
    if !has_active_downloads {
        return CloseAction::Quit;
    }
    match pref.unwrap_or("ask").trim() {
        "tray" => CloseAction::Tray,
        "quit" => CloseAction::Quit,
        _ => CloseAction::Ask,
    }
}

pub fn on_close_requested(window: &Window, api: &CloseRequestApi) {
    let state = window.state::<State>();
    let active = state.downloads.has_active(&state);
    let pref = state.store.get_pref("closeButton");
    match close_decision(pref.as_deref(), active) {
        CloseAction::Ask => {
            api.prevent_close();
            let _ = window.app_handle().emit("ask-close", ());
        }
        CloseAction::Tray => {
            api.prevent_close();
            hide_to_tray(window.app_handle().clone());
        }
        CloseAction::Quit => {
            if active {
                api.prevent_close();
                let _ = window.hide();
                quit_cleanly(window.app_handle().clone());
            } else if commands::is_playing(&state) {
                api.prevent_close();
                let _ = window.hide();
                commands::stop_and_exit(window.app_handle().clone());
            }
        }
    }
}

/// Hides the main window, stops any playing video, and shows the tray icon.
pub fn hide_to_tray(app: AppHandle) {
    let state = app.state::<State>();
    state.play_request.invalidate();
    if commands::is_playing(&state) {
        commands::stop_player(app.clone());
    }
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        ensure_tray_on_main(&handle);
        // Without the icon there would be no way back to a hidden window.
        if handle.tray_by_id(TRAY_ID).is_some()
            && let Some(window) = handle.get_webview_window("main")
        {
            let _ = window.hide();
        }
    });
}

/// Removes the tray icon (if any) and restores and focuses the main window.
pub fn show_from_tray(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(tray) = handle.remove_tray_by_id(TRAY_ID) {
            drop(tray);
        }
        if let Some(window) = handle.get_webview_window("main") {
            let _ = window.show();
            let _ = window.unminimize();
            let _ = window.set_focus();
            apply_taskbar_progress(&window, load_progress());
        }
    });
}

/// Records the latest overall progress atomically (safe to call while holding a state lock).
pub fn record_progress(progress: OverallProgress) {
    LAST_PROGRESS.store(progress.encode(), Ordering::Release);
}

/// Applies the recorded progress to the taskbar and tray icon on the main thread.
pub fn apply_progress(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        // Read the latest atomic value so back-to-back updates never apply out of order.
        let current = load_progress();
        if let Some(window) = handle.get_webview_window("main") {
            apply_taskbar_progress(&window, current);
        }
        if let Some(tray) = handle.tray_by_id(TRAY_ID) {
            apply_tray_progress(&handle, &tray, current);
        }
    });
}

/// Updates the tray menu's Pause/Resume item if the tray icon currently exists.
pub fn refresh_menu(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let Some(tray) = handle.tray_by_id(TRAY_ID) else {
            return;
        };
        if let Ok(menu) = build_menu(&handle) {
            let _ = tray.set_menu(Some(menu));
        }
    });
}

/// Stops playback and transfers cleanly (keeping `.part` files), removes tray, and exits.
pub fn quit_cleanly(app: AppHandle) {
    let ui = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(tray) = ui.remove_tray_by_id(TRAY_ID) {
            drop(tray);
        }
        if let Some(window) = ui.get_webview_window("main") {
            let _ = window.hide();
        }
    });
    thread::spawn(move || {
        commands::stop_player_blocking(&app);
        app.state::<State>().downloads.shutdown_all();
        app.exit(0);
    });
}

fn ensure_tray_on_main(app: &AppHandle) {
    let progress = load_progress();
    if let Some(existing) = app.tray_by_id(TRAY_ID) {
        if let Ok(menu) = build_menu(app) {
            let _ = existing.set_menu(Some(menu));
        }
        apply_tray_progress(app, &existing, progress);
        return;
    }

    let Ok(menu) = build_menu(app) else {
        return;
    };

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip(progress_tooltip(progress))
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            MENU_OPEN => show_from_tray(app),
            MENU_TOGGLE => {
                let handle = app.clone();
                thread::spawn(move || {
                    let state = handle.state::<State>();
                    if state.downloads.has_active(&state) {
                        state.downloads.pause_all(&handle);
                    } else {
                        state.downloads.resume_all(&handle);
                    }
                    refresh_menu(&handle);
                });
            }
            MENU_QUIT => quit_cleanly(app.clone()),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| match event {
            TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            }
            | TrayIconEvent::DoubleClick {
                button: MouseButton::Left,
                ..
            } => show_from_tray(tray.app_handle()),
            _ => {}
        });

    if let Some(icon) = progress_icon(app, progress) {
        builder = builder.icon(icon);
    }

    let _ = builder.build(app);
}

fn apply_taskbar_progress(window: &WebviewWindow, progress: OverallProgress) {
    let state = match progress {
        OverallProgress::Idle => ProgressBarState {
            status: Some(ProgressBarStatus::None),
            progress: None,
        },
        OverallProgress::Indeterminate => ProgressBarState {
            status: Some(ProgressBarStatus::Indeterminate),
            progress: None,
        },
        OverallProgress::Percent(p) => ProgressBarState {
            status: Some(ProgressBarStatus::Normal),
            progress: Some(u64::from(p.min(100))),
        },
    };
    let _ = window.set_progress_bar(state);
}

fn apply_tray_progress(app: &AppHandle, tray: &TrayIcon, progress: OverallProgress) {
    let _ = tray.set_tooltip(Some(progress_tooltip(progress)));
    if let Some(icon) = progress_icon(app, progress) {
        let _ = tray.set_icon(Some(icon));
    }
}

fn progress_tooltip(progress: OverallProgress) -> String {
    match progress {
        OverallProgress::Idle => "Velocine".to_string(),
        OverallProgress::Indeterminate => "Velocine: downloading".to_string(),
        OverallProgress::Percent(p) => format!("Velocine: {}%", p.min(100)),
    }
}

fn progress_icon<'a>(app: &'a AppHandle, progress: OverallProgress) -> Option<Image<'a>> {
    let base = app.default_window_icon()?;
    match progress {
        OverallProgress::Idle => Some(base.clone()),
        OverallProgress::Indeterminate => {
            let rgba = draw_progress_ring(base.rgba(), base.width(), base.height(), 0);
            Some(Image::new_owned(rgba, base.width(), base.height()))
        }
        OverallProgress::Percent(p) => {
            let rgba = draw_progress_ring(base.rgba(), base.width(), base.height(), p);
            Some(Image::new_owned(rgba, base.width(), base.height()))
        }
    }
}

/// Draws a clockwise progress ring around the outer edge of an RGBA icon.
pub fn draw_progress_ring(rgba: &[u8], width: u32, height: u32, percent: u8) -> Vec<u8> {
    let expected = (width as usize)
        .checked_mul(height as usize)
        .and_then(|n| n.checked_mul(4));
    if width == 0 || height == 0 || expected != Some(rgba.len()) {
        return rgba.to_vec();
    }

    let mut out = rgba.to_vec();
    let cx = width as f32 * 0.5;
    let cy = height as f32 * 0.5;
    let side = width.min(height) as f32;
    let outer_r = side * 0.49;
    let inner_r = side * 0.36;
    let pct = percent.min(100);
    let fill_frac = pct as f32 / 100.0;

    for y in 0..height {
        let dy = y as f32 + 0.5 - cy;
        for x in 0..width {
            let dx = x as f32 + 0.5 - cx;
            let dist = dx.hypot(dy);
            let cov = (outer_r + 0.5 - dist).clamp(0.0, 1.0)
                * (dist - (inner_r - 0.5)).clamp(0.0, 1.0);
            if cov <= 0.0 {
                continue;
            }
            // Start at 12 o'clock and sweep clockwise in [0, 1).
            let angle = dx.atan2(-dy);
            let frac = if angle < 0.0 { angle + TAU } else { angle } / TAU;
            let color = if pct >= 100 || (pct > 0 && frac <= fill_frac) {
                RING_FILL
            } else {
                RING_TRACK
            };
            let sa = (color[3] as f32 / 255.0) * cov;
            let idx = (y as usize * width as usize + x as usize) * 4;
            blend_over(&mut out[idx..idx + 4], color, sa);
        }
    }
    out
}

fn blend_over(dst: &mut [u8], src: [u8; 4], sa: f32) {
    let da = dst[3] as f32 / 255.0;
    let out_a = sa + da * (1.0 - sa);
    if out_a <= 0.0 {
        return;
    }
    for i in 0..3 {
        let c = (src[i] as f32 * sa + dst[i] as f32 * da * (1.0 - sa)) / out_a;
        dst[i] = c.round().clamp(0.0, 255.0) as u8;
    }
    dst[3] = (out_a * 255.0).round().clamp(0.0, 255.0) as u8;
}

fn build_menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let state = app.state::<State>();
    let active = state.downloads.has_active(&state);
    let paused = state.downloads.has_paused(&state);

    let (toggle_label, toggle_enabled) = if active {
        ("Pause downloads", true)
    } else if paused {
        ("Resume downloads", true)
    } else {
        ("Resume downloads", false)
    };

    let open = MenuItemBuilder::with_id(MENU_OPEN, "Open Velocine").build(app)?;
    let toggle = MenuItemBuilder::with_id(MENU_TOGGLE, toggle_label)
        .enabled(toggle_enabled)
        .build(app)?;
    let quit = MenuItemBuilder::with_id(MENU_QUIT, "Quit").build(app)?;

    MenuBuilder::new(app)
        .items(&[&open, &toggle, &quit])
        .build()
}

#[tauri::command]
pub async fn close_to_tray(app: AppHandle) -> Result<(), String> {
    hide_to_tray(app);
    Ok(())
}

#[tauri::command]
pub async fn quit_app(app: AppHandle) -> Result<(), String> {
    quit_cleanly(app);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn close_decision_follows_pref_and_active_downloads() {
        assert_eq!(close_decision(None, false), CloseAction::Quit);
        assert_eq!(close_decision(Some("ask"), false), CloseAction::Quit);
        assert_eq!(close_decision(Some("tray"), false), CloseAction::Quit);
        assert_eq!(close_decision(Some("quit"), false), CloseAction::Quit);

        assert_eq!(close_decision(None, true), CloseAction::Ask);
        assert_eq!(close_decision(Some("ask"), true), CloseAction::Ask);
        assert_eq!(close_decision(Some("unknown"), true), CloseAction::Ask);
        assert_eq!(close_decision(Some("tray"), true), CloseAction::Tray);
        assert_eq!(close_decision(Some("quit"), true), CloseAction::Quit);
    }

    #[test]
    fn progress_ring_draws_clockwise_and_keeps_center() {
        let size = 32u32;
        let base = vec![0u8, 0, 0, 255].repeat((size * size) as usize);
        let px = |buf: &[u8], x: usize, y: usize| -> [u8; 4] {
            let i = (y * size as usize + x) * 4;
            [buf[i], buf[i + 1], buf[i + 2], buf[i + 3]]
        };

        let at_0 = draw_progress_ring(&base, size, size, 0);
        assert_eq!(at_0.len(), base.len());
        assert_eq!(px(&at_0, 16, 16), [0, 0, 0, 255]);
        assert_ne!(px(&at_0, 30, 16), RING_FILL);
        assert_ne!(px(&at_0, 1, 16), RING_FILL);

        let at_50 = draw_progress_ring(&base, size, size, 50);
        // Right side (3 o'clock) is filled, left side (9 o'clock) is still track.
        assert_eq!(px(&at_50, 30, 16), RING_FILL);
        assert_ne!(px(&at_50, 1, 16), RING_FILL);
        assert_eq!(px(&at_50, 16, 16), [0, 0, 0, 255]);

        let at_100 = draw_progress_ring(&base, size, size, 100);
        assert_eq!(px(&at_100, 30, 16), RING_FILL);
        assert_eq!(px(&at_100, 1, 16), RING_FILL);

        // Tooltip wording matches active vs idle states.
        assert_eq!(progress_tooltip(OverallProgress::Idle), "Velocine");
        assert_eq!(progress_tooltip(OverallProgress::Percent(42)), "Velocine: 42%");
    }
}
