//! Everything the page may ask for. src/api.ts holds the same list for the page's side.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Serialize, de::DeserializeOwned};
use serde_json::json;
use tauri::path::BaseDirectory;
use tauri::{AppHandle, Emitter, Manager};

use crate::mpv::Player;
use crate::store::Store;
use crate::stremio::account::{self, LinkCode};
use crate::stremio::addon::{self, Addon};
use crate::stremio::library::LibraryItem;
use crate::stremio::meta::MetaItem;
use crate::stremio::{search, server, url_encode};
use crate::video_window::VideoWindow;
use crate::{http, secret};

/// The addon Stremio itself gives to people without an account.
const CINEMETA: &str = "https://v3-cinemeta.strem.io/manifest.json";
const ADDON_TIMEOUT: Duration = Duration::from_secs(6);
const MINUTE: i64 = 60_000;
const DAY: i64 = 24 * 60 * MINUTE;

pub struct State {
    store: Store,
    key: Mutex<Option<String>>,
    file: Mutex<Option<PathBuf>>,
    playing: Mutex<Option<(Player, VideoWindow)>>,
}

/// A panic elsewhere must not lock the user out, so a poisoned lock is used as it is.
fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

impl State {
    pub fn new(store: Store, key: Option<String>, file: Option<PathBuf>) -> Self {
        State { store, key: Mutex::new(key), file: Mutex::new(file), playing: Mutex::new(None) }
    }

    fn key(&self) -> Option<String> {
        lock(&self.key).clone()
    }

    pub fn set_file(&self, file: PathBuf) {
        *lock(&self.file) = Some(file);
    }

    /// The saved answer while it is fresh, else a new one, else the old one when there is no internet.
    fn cached<T: Serialize + DeserializeOwned>(
        &self,
        name: &str,
        max_age: i64,
        fetch: impl FnOnce() -> Result<T, String>,
    ) -> Result<T, String> {
        let read = |v| serde_json::from_value(v).ok();
        if let Some(saved) = self.store.get_cached(name, max_age, now()).and_then(read) {
            return Ok(saved);
        }
        let account = self.key();
        match fetch() {
            Ok(fresh) => {
                // An answer that arrives after signing out belongs to the old account.
                if self.key() == account {
                    let value = serde_json::to_value(&fresh).map_err(|e| e.to_string())?;
                    self.store.put_cached(name, &value, now())?;
                }
                Ok(fresh)
            }
            Err(e) => self.store.get_stale(name).and_then(read).ok_or(e),
        }
    }

    fn addons(&self) -> Result<Vec<Addon>, String> {
        self.cached("addons", 60 * MINUTE, || match self.key() {
            Some(key) => account::addons(&key),
            None => {
                let manifest = http::get_json(CINEMETA, ADDON_TIMEOUT)?;
                Ok(addon::parse_collection(&json!({ "addons": [{ "transportUrl": CINEMETA, "manifest": manifest }] })))
            }
        })
    }

    fn library(&self) -> Result<Vec<LibraryItem>, String> {
        let Some(key) = self.key() else { return Ok(Vec::new()) };
        self.cached("library", 10 * MINUTE, || account::library(&key))
    }

    /// Takes a new sign-in, or none. What was saved for the old account goes away.
    fn change_account(&self, key: Option<String>) -> Result<(), String> {
        match &key {
            Some(key) => secret::save(key)?,
            None => secret::forget()?,
        }
        *lock(&self.key) = key;
        self.store.clear_cache().map(drop)
    }

    fn server(&self) -> String {
        self.store.get_pref("server").unwrap_or_else(|| server::LOCAL.into())
    }
}

pub fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
}

/// The video file in a command line such as `velocine.exe "C:\Videos\a.mkv"`.
pub fn file_argument(arguments: &[String], folder: &Path) -> Option<PathBuf> {
    let name = arguments.iter().skip(1).find(|a| !a.starts_with("--"))?;
    Some(folder.join(name)).filter(|f| f.is_file())
}

pub fn file_name(file: &Path) -> String {
    file.file_name().unwrap_or_default().to_string_lossy().into_owned()
}

/// Runs work that waits (network, disk, the player) away from the threads that answer the page.
async fn work<T: Send + 'static>(
    app: AppHandle,
    job: impl FnOnce(&AppHandle, &State) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(move || job(&app, &app.state::<State>()))
        .await
        .map_err(|_| "Something went wrong".to_string())?
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Start {
    signed_in: bool,
    prefs: BTreeMap<String, String>,
    version: String,
    file: Option<String>,
}

#[tauri::command]
pub async fn start(app: AppHandle) -> Result<Start, String> {
    work(app, |app, s| {
        Ok(Start {
            signed_in: s.key().is_some(),
            prefs: s.store.all_prefs(),
            version: app.package_info().version.to_string(),
            file: lock(&s.file).as_deref().map(file_name),
        })
    })
    .await
}

#[tauri::command]
pub async fn set_pref(app: AppHandle, key: String, value: String) -> Result<(), String> {
    work(app, move |_, s| s.store.set_pref(&key, &value)).await
}

#[tauri::command]
pub async fn sign_in(app: AppHandle, email: String, password: String) -> Result<(), String> {
    work(app, move |_, s| s.change_account(Some(account::login(&email, &password)?))).await
}

#[tauri::command]
pub async fn new_link_code(app: AppHandle) -> Result<LinkCode, String> {
    work(app, |_, _| account::new_link_code()).await
}

/// True once the code was accepted on the other device, which also signs in here.
#[tauri::command]
pub async fn check_link_code(app: AppHandle, code: String) -> Result<bool, String> {
    work(app, move |_, s| {
        let key = account::check_link_code(&code)?;
        let accepted = key.is_some();
        if accepted {
            s.change_account(key)?;
        }
        Ok(accepted)
    })
    .await
}

#[tauri::command]
pub async fn sign_out(app: AppHandle) -> Result<(), String> {
    work(app, |_, s| s.change_account(None)).await
}

#[tauri::command]
pub async fn account_email(app: AppHandle) -> Result<Option<String>, String> {
    work(app, |_, s| match s.key() {
        Some(key) => s.cached("email", DAY, || account::user_email(&key)),
        None => Ok(None),
    })
    .await
}

#[tauri::command]
pub async fn search_library(app: AppHandle, query: String) -> Result<Vec<MetaItem>, String> {
    work(app, move |_, s| {
        Ok(search::match_local(&query, s.library()?))
    })
    .await
}

/// Asks every addon catalog that can search, all at once. Fails only when none of them answers.
#[tauri::command]
pub async fn search_addons(app: AppHandle, query: String) -> Result<Vec<MetaItem>, String> {
    work(app, move |_, s| {
        let addons = s.addons()?;
        let catalogs = addons.iter().flat_map(|a| a.catalogs.iter().filter(|c| c.searchable).map(move |c| (a, c)));
        let answers: Vec<_> = std::thread::scope(|scope| {
            let asked: Vec<_> = catalogs
                .map(|(a, c)| scope.spawn(|| addon::search(a, c, &query, ADDON_TIMEOUT)))
                .collect();
            asked.into_iter().filter_map(|t| t.join().ok()).collect()
        });
        match answers.iter().find_map(|a| a.as_ref().err()) {
            Some(e) if answers.iter().all(Result::is_err) => Err(e.clone()),
            _ => Ok(search::merge(&answers.into_iter().flatten().collect::<Vec<_>>())),
        }
    })
    .await
}

#[tauri::command]
pub async fn recent_searches(app: AppHandle) -> Result<Vec<String>, String> {
    work(app, |_, s| Ok(s.store.recent_searches(6))).await
}

#[tauri::command]
pub async fn add_recent_search(app: AppHandle, query: String) -> Result<(), String> {
    work(app, move |_, s| s.store.add_recent_search(&query, now())).await
}

#[tauri::command]
pub async fn get_title(app: AppHandle, kind: String, id: String) -> Result<MetaItem, String> {
    work(app, move |_, s| {
        s.cached(&format!("meta:{kind}:{id}"), DAY, || {
            let mut problem = "No addon knows this title".to_string();
            for a in s.addons()?.iter().filter(|a| a.serves("meta", &kind, &id)) {
                let address = format!("{}/meta/{}/{}.json", a.base(), url_encode(&kind), url_encode(&id));
                match http::get_json(&address, ADDON_TIMEOUT) {
                    Ok(answer) if answer["meta"].is_object() => return Ok(MetaItem::parse(&answer["meta"])),
                    Ok(_) => {}
                    Err(e) => problem = e,
                }
            }
            Err(problem)
        })
    })
    .await
}

#[tauri::command]
pub async fn server_online(app: AppHandle) -> Result<bool, String> {
    work(app, |_, s| Ok(server::check(&s.server(), Duration::from_secs(3)))).await
}

/// Saves the streaming server's address; an empty one means this computer's. Returns it as saved.
#[tauri::command]
pub async fn set_server(app: AppHandle, address: String) -> Result<String, String> {
    work(app, move |_, s| {
        let address = if address.trim().is_empty() { server::LOCAL.into() } else { server::normalise(&address) };
        s.store.set_pref("server", &address)?;
        Ok(address)
    })
    .await
}

#[tauri::command]
pub async fn cache_size(app: AppHandle) -> Result<u64, String> {
    work(app, |_, s| Ok(s.store.size_bytes())).await
}

#[tauri::command]
pub async fn clear_cache(app: AppHandle) -> Result<(), String> {
    work(app, |_, s| s.store.clear_cache().map(drop)).await
}

/// Plays the file the app was opened with. The page never names a path itself.
#[tauri::command]
pub async fn play_file(app: AppHandle) -> Result<(), String> {
    work(app, |app, s| {
        let file = lock(&s.file).take().ok_or("There is no video to play")?;
        let mut playing = lock(&s.playing);
        stop(app, playing.take());
        let dll = app.path().resolve("libmpv-2.dll", BaseDirectory::Resource).map_err(|e| e.to_string())?;
        let window = on_main(app, |app| VideoWindow::new(&app.get_webview_window("main").ok_or("The window is gone")?))??;
        let events = app.clone();
        let player = Player::new(&dll, window.id(), move |e| drop(events.emit("player", e)))
            .and_then(|p| p.open(&file.to_string_lossy()).map(|()| p));
        match player {
            Ok(player) => {
                *playing = Some((player, window));
                Ok(())
            }
            Err(e) => {
                let _ = on_main(app, move |_| window.destroy());
                Err(e)
            }
        }
    })
    .await
}

#[tauri::command]
pub async fn close_player(app: AppHandle) -> Result<(), String> {
    work(app, |app, s| {
        stop(app, lock(&s.playing).take());
        Ok(())
    })
    .await
}

/// The player goes first, on this thread: while it ends, the main thread must be free to answer its window.
fn stop(app: &AppHandle, playing: Option<(Player, VideoWindow)>) {
    if let Some((player, window)) = playing {
        drop(player);
        let _ = on_main(app, move |_| window.destroy());
    }
}

/// Keeps the video as large as the window. Called on the main thread, so it must never wait for the lock:
/// play_file holds it while it waits for the main thread, and sizes the new window itself.
pub fn resize_video(state: &State, width: u32, height: u32) {
    if let Ok(playing) = state.playing.try_lock()
        && let Some((_, window)) = playing.as_ref()
    {
        window.resize(width, height);
    }
}

fn on_main<T: Send + 'static>(
    app: &AppHandle,
    job: impl FnOnce(&AppHandle) -> T + Send + 'static,
) -> Result<T, String> {
    let (answer, result) = std::sync::mpsc::channel();
    let handle = app.clone();
    app.run_on_main_thread(move || drop(answer.send(job(&handle)))).map_err(|e| e.to_string())?;
    result.recv().map_err(|_| "The app is closing".to_string())
}

async fn control(
    app: AppHandle,
    action: impl FnOnce(&Player) -> Result<(), String> + Send + 'static,
) -> Result<(), String> {
    work(app, |_, s| lock(&s.playing).as_ref().map_or(Ok(()), |(player, _)| action(player))).await
}

#[tauri::command]
pub async fn toggle_pause(app: AppHandle) -> Result<(), String> {
    control(app, Player::toggle_pause).await
}

#[tauri::command]
pub async fn seek_by(app: AppHandle, seconds: f64) -> Result<(), String> {
    control(app, move |p| p.seek_by(seconds)).await
}

#[tauri::command]
pub async fn seek_to(app: AppHandle, seconds: f64) -> Result<(), String> {
    control(app, move |p| p.seek_to(seconds)).await
}

#[tauri::command]
pub async fn set_volume(app: AppHandle, percent: f64) -> Result<(), String> {
    control(app, move |p| p.set_volume(percent)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state() -> State {
        State::new(Store::open_in_memory().unwrap(), None, None)
    }

    #[test]
    fn cached_answers_are_reused_and_survive_being_offline() {
        let s = state();
        assert_eq!(s.cached("a", MINUTE, || Ok(1)), Ok(1));
        assert_eq!(s.cached("a", MINUTE, || Ok(2)), Ok(1), "still fresh");
        assert_eq!(s.cached("a", -1, || Err::<i32, _>("offline".into())), Ok(1), "old but better than nothing");
        assert_eq!(s.cached("b", MINUTE, || Err::<i32, _>("offline".into())), Err("offline".into()));
    }

    #[test]
    fn an_answer_for_the_previous_account_is_not_saved() {
        let s = state();
        let answer = s.cached("library", MINUTE, || {
            *lock(&s.key) = Some("another".into());
            Ok(1)
        });
        assert_eq!(answer, Ok(1));
        assert!(s.store.get_stale("library").is_none());
    }

    #[test]
    fn finds_the_file_in_the_command_line() {
        let folder = tempfile::tempdir().unwrap();
        std::fs::write(folder.path().join("a b.mkv"), "").unwrap();
        let args = |list: &[&str]| list.iter().map(|a| a.to_string()).collect::<Vec<_>>();
        assert_eq!(file_argument(&args(&["app", "a b.mkv"]), folder.path()), Some(folder.path().join("a b.mkv")));
        assert_eq!(file_argument(&args(&["app", "--flag"]), folder.path()), None);
        assert_eq!(file_argument(&args(&["app", "gone.mkv"]), folder.path()), None);
        assert_eq!(file_argument(&args(&["app"]), folder.path()), None);
    }
}
