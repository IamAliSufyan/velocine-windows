mod addons;
mod browse;
mod calendar;
mod cast;
mod commands;
mod http;
mod local;
mod mpv;
mod picture;
mod player_tools;
mod profiles;
mod secret;
mod skip;
mod stream_server;
mod store;
mod stremio;
mod taskbar;
mod video_window;
mod download_plan;
mod downloads;
mod tray;
mod updates;

use commands::State;
use store::Store;
use tauri::{DragDropEvent, Manager, RunEvent, WindowEvent};

pub fn run() {
    tauri::Builder::default()
        // Opening a second video while the app runs hands it to the app that is already open.
        .plugin(tauri_plugin_single_instance::init(|app, arguments, folder| {
            tray::show_from_tray(app);
            if let Some(file) = commands::file_argument(&arguments, folder.as_ref()) {
                commands::open_path(app, file);
            }
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            let folder = app.path().app_local_data_dir()?;
            std::fs::create_dir_all(&folder)?;
            let store = Store::open(folder.join("velocine.db"))?;
            let arguments: Vec<String> = std::env::args().collect();
            let file = commands::file_argument(&arguments, &std::env::current_dir().unwrap_or_default());
            let locked = profiles::starts_locked(&store);
            let key = if locked { None } else { profiles::load_key(&store) };
            app.manage(State::new(store, key, locked, file));
            app.manage(updates::Updates::default());
            stream_server::keep_running(app.handle().clone());
            downloads::on_startup(app.handle());
            Ok(())
        })
        .on_window_event(|window, event| match event {
            WindowEvent::Resized(size) => {
                commands::resize_video(&window.state::<State>(), size.width, size.height);
            }
            WindowEvent::CloseRequested { api, .. } => {
                tray::on_close_requested(window, api);
            }
            WindowEvent::DragDrop(DragDropEvent::Drop { paths, .. }) => {
                if let Some(file) = commands::dropped_file(paths) {
                    commands::open_path(window.app_handle(), file);
                }
            }
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            commands::start,
            commands::set_pref,
            commands::sign_in,
            commands::new_link_code,
            commands::check_link_code,
            commands::sign_out,
            commands::account_email,
            profiles::profiles,
            profiles::profile_open,
            profiles::profile_add,
            profiles::profile_rename,
            profiles::profile_set_pin,
            profiles::profile_remove,
            browse::home_rows,
            browse::continue_watching,
            browse::catalogs,
            browse::discover,
            browse::library_items,
            browse::refresh_library_facts,
            browse::get_title,
            browse::title_state,
            browse::edit_library,
            browse::similar_titles,
            browse::load_streams,
            browse::search_library,
            browse::search_addons,
            browse::recent_searches,
            browse::add_recent_search,
            browse::local_folders,
            browse::add_local_folder,
            browse::remove_local_folder,
            browse::local_files,
            browse::match_local_files,
            browse::reveal_local,
            browse::recycle_local,
            commands::server_online,
            commands::set_server,
            commands::cache_size,
            commands::clear_cache,
            commands::play_file,
            commands::play_source,
            commands::play_local,
            commands::cast_devices,
            commands::cast_to,
            commands::close_player,
            commands::toggle_pause,
            commands::seek_by,
            commands::seek_to,
            commands::set_volume,
            commands::player_set,
            commands::audio_devices,
            commands::player_stats,
            commands::loading_progress,
            commands::addon_subtitles,
            commands::use_addon_subtitle,
            commands::up_next,
            skip::skip_times,
            picture::has_rtx,
            picture::open_mpv_conf,
            calendar::calendar,
            calendar::check_new_episodes,
            commands::hover_picture,
            commands::set_mini,
            downloads::download_add,
            downloads::download_season,
            downloads::download_season_start,
            downloads::downloads,
            downloads::download_pause,
            downloads::download_resume,
            downloads::download_remove,
            downloads::download_clear_done,
            downloads::download_reveal,
            downloads::download_folder_open,
            downloads::download_folder_choose,
            downloads::play_download,
            tray::close_to_tray,
            tray::quit_app,
            taskbar::taskbar_buttons,
            updates::check_update,
            updates::download_update,
            updates::install_update,
            addons::addon_list,
            addons::addon_look,
            addons::addon_add,
            addons::addon_remove,
            addons::addon_move,
            addons::addons_undo,
            addons::addons_share,
            addons::addons_share_read,
            addons::addons_install,
        ])
        .build(tauri::generate_context!())
        .expect("Velocine could not start")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                cast::wait_until_stopped();
                app.state::<State>().keeper.stop();
                updates::on_exit(app);
            }
        });
}
