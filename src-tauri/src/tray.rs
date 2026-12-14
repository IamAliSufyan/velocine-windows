//! System tray icon (shown only while hidden in the tray) and close-button handling.

use std::thread;

use tauri::menu::{Menu, MenuBuilder, MenuItemBuilder};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, CloseRequestApi, Emitter, Manager, Window};

use crate::commands::{self, State};

const TRAY_ID: &str = "velocine-tray";
const MENU_OPEN: &str = "tray-open";
const MENU_TOGGLE: &str = "tray-toggle";
const MENU_QUIT: &str = "tray-quit";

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
    if let Some(existing) = app.tray_by_id(TRAY_ID) {
        if let Ok(menu) = build_menu(app) {
            let _ = existing.set_menu(Some(menu));
        }
        return;
    }

    let Ok(menu) = build_menu(app) else {
        return;
    };

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip("Velocine")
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

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }

    let _ = builder.build(app);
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
}
