mod commands;
mod http;
mod local;
mod mpv;
mod secret;
mod store;
mod stremio;
mod video_window;

use commands::State;
use store::Store;
use tauri::{Emitter, Manager, WindowEvent};

pub fn run() {
    tauri::Builder::default()
        // Opening a second video while the app runs hands it to the app that is already open.
        .plugin(tauri_plugin_single_instance::init(|app, arguments, folder| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
            if let Some(file) = commands::file_argument(&arguments, folder.as_ref()) {
                let name = commands::file_name(&file);
                app.state::<State>().set_file(file);
                let _ = app.emit("open-file", name);
            }
        }))
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let folder = app.path().app_local_data_dir()?;
            std::fs::create_dir_all(&folder)?;
            let store = Store::open(folder.join("velocine.db"))?;
            let arguments: Vec<String> = std::env::args().collect();
            let file = commands::file_argument(&arguments, &std::env::current_dir().unwrap_or_default());
            app.manage(State::new(store, secret::load(), file));
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::Resized(size) = event {
                commands::resize_video(&window.state::<State>(), size.width, size.height);
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::start,
            commands::set_pref,
            commands::sign_in,
            commands::new_link_code,
            commands::check_link_code,
            commands::sign_out,
            commands::account_email,
            commands::search_library,
            commands::search_addons,
            commands::recent_searches,
            commands::add_recent_search,
            commands::get_title,
            commands::server_online,
            commands::set_server,
            commands::cache_size,
            commands::clear_cache,
            commands::play_file,
            commands::close_player,
            commands::toggle_pause,
            commands::seek_by,
            commands::seek_to,
            commands::set_volume,
        ])
        .run(tauri::generate_context!())
        .expect("Velocine could not start");
}
