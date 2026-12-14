//! Account, settings, and video playback commands. Browsing lives in browse.rs.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use tauri::path::BaseDirectory;
use tauri::{AppHandle, Emitter, Manager};

use crate::mpv::{Player, PlayerEvent};
use crate::store::Store;
use crate::stremio::account::{self, LinkCode};
use crate::stremio::addon::{self, Addon};
use crate::stremio::library::LibraryItem;
use crate::stremio::meta::{self, MetaDetail, MetaItem};
use crate::stremio::streams::{self, StreamItem};
use crate::stremio::{progress, server};
use crate::video_window::VideoWindow;
use crate::{http, secret};

/// The addon Stremio itself gives to people without an account.
const CINEMETA: &str = "https://v3-cinemeta.strem.io/manifest.json";
pub(crate) const ADDON_TIMEOUT: Duration = Duration::from_secs(6);
pub(crate) const MINUTE: i64 = 60_000;
pub(crate) const DAY: i64 = 24 * 60 * MINUTE;

const CREATE_TIMEOUT: Duration = Duration::from_secs(30);
const SAVE_EVERY_S: u64 = 120;
const MIN_SAVE_POSITION_S: u64 = 10;

pub(crate) struct Playing {
    pub(crate) player: Player,
    pub(crate) window: VideoWindow,
    pub(crate) session: Option<Session>,
}

#[derive(Clone)]
pub(crate) struct Session {
    pub(crate) title: MetaItem,
    pub(crate) video_id: String,
    pub(crate) seen: Arc<Mutex<Seen>>,
}

impl Session {
    pub(crate) fn new(title: MetaItem, video_id: String) -> Self {
        Self { title, video_id, seen: Arc::new(Mutex::new(Seen::default())) }
    }
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Seen {
    pub(crate) position_s: u64,
    pub(crate) duration_s: u64,
    pub(crate) watched_s: u64,
}

impl Seen {
    /// Updates position and duration from a player event. True when progress should be saved.
    pub(crate) fn on_event(&mut self, event: &PlayerEvent) -> bool {
        match *event {
            PlayerEvent::Time(t) => {
                let step = t.saturating_sub(self.position_s);
                if matches!(step, 1 | 2) {
                    self.watched_s += step;
                }
                self.position_s = t;
                self.watched_s >= SAVE_EVERY_S
            }
            PlayerEvent::Duration(d) => {
                self.duration_s = d;
                false
            }
            PlayerEvent::Paused(true) => true,
            _ => false,
        }
    }

    /// Takes the snapshot to save and resets watched_s, or None when not worth saving yet.
    pub(crate) fn take_save(&mut self) -> Option<(u64, u64, u64)> {
        if self.position_s <= MIN_SAVE_POSITION_S || self.duration_s == 0 {
            return None;
        }
        let watched = std::mem::take(&mut self.watched_s);
        Some((self.position_s, self.duration_s, watched))
    }
}

pub struct State {
    pub(crate) store: Store,
    key: Mutex<Option<String>>,
    file: Mutex<Option<PathBuf>>,
    playing: Mutex<Option<Playing>>,
    pub(crate) library_write: Mutex<()>,
}

/// A panic elsewhere must not lock the user out, so a poisoned lock is used as it is.
pub(crate) fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

impl State {
    pub fn new(store: Store, key: Option<String>, file: Option<PathBuf>) -> Self {
        State {
            store,
            key: Mutex::new(key),
            file: Mutex::new(file),
            playing: Mutex::new(None),
            library_write: Mutex::new(()),
        }
    }

    pub(crate) fn key(&self) -> Option<String> {
        lock(&self.key).clone()
    }

    pub fn set_file(&self, file: PathBuf) {
        *lock(&self.file) = Some(file);
    }

    /// The saved answer while it is fresh, else a new one, else the old one when there is no internet.
    pub(crate) fn cached<T: Serialize + DeserializeOwned>(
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

    pub(crate) fn addons(&self) -> Result<Vec<Addon>, String> {
        self.cached("addons", 60 * MINUTE, || match self.key() {
            Some(key) => account::addons(&key),
            None => {
                let manifest = http::get_json(CINEMETA, ADDON_TIMEOUT)?;
                Ok(addon::parse_collection(&json!({ "addons": [{ "transportUrl": CINEMETA, "manifest": manifest }] })))
            }
        })
    }

    pub(crate) fn library(&self) -> Result<Vec<LibraryItem>, String> {
        let Some(key) = self.key() else { return Ok(Vec::new()) };
        self.cached("library", 10 * MINUTE, || account::library(&key))
    }

    pub(crate) fn meta_detail(&self, kind: &str, id: &str) -> Result<MetaDetail, String> {
        self.cached(&format!("meta:{kind}:{id}"), DAY, || {
            let detail = meta::fetch(&self.addons()?, kind, id)?;
            let _ = self.store.remember_titles(std::slice::from_ref(&detail.item));
            Ok(detail)
        })
    }

    pub(crate) fn update_library_cache(&self, updated: LibraryItem) {
        let Some(mut list) = self
            .store
            .get_stale("library")
            .and_then(|v| serde_json::from_value::<Vec<LibraryItem>>(v).ok())
        else {
            return;
        };
        replace_library_item(&mut list, updated);
        if let Ok(value) = serde_json::to_value(&list) {
            let _ = self.store.update_cached("library", &value);
        }
    }

    pub(crate) fn saved_folders(&self) -> Vec<PathBuf> {
        self.store
            .get_pref("folders")
            .and_then(|raw| serde_json::from_str::<Vec<String>>(&raw).ok())
            .unwrap_or_default()
            .into_iter()
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from)
            .collect()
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

pub(crate) fn replace_library_item(list: &mut Vec<LibraryItem>, updated: LibraryItem) {
    if let Some(slot) = list.iter_mut().find(|i| i.id == updated.id) {
        *slot = updated;
    } else {
        list.push(updated);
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
pub(crate) async fn work<T: Send + 'static>(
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
        start_player(app, s, &file.to_string_lossy(), None, &BTreeMap::new(), None)
    })
    .await
}

#[tauri::command]
pub async fn play_source(
    app: AppHandle,
    mut title: MetaItem,
    video_id: String,
    name: String,
    source: StreamItem,
    from_start: bool,
) -> Result<(), String> {
    work(app, move |app, s| {
        if title.name.is_empty() && !name.is_empty() {
            title.name = name;
        }
        let mut playable = streams::playable_url(&source, &s.server())
            .ok_or_else(|| "This source can't be played.".to_string())?;
        if let (Some(create_url), Some(create_body)) = (&playable.create_url, &playable.create_body) {
            let res = http::post_json(create_url, create_body, CREATE_TIMEOUT).map_err(|e| {
                format!("Could not start the stream ({e}). Check that the streaming server is running.")
            })?;
            if source.file_idx < 0 {
                let idx = res
                    .get("guessedFileIdx")
                    .and_then(Value::as_i64)
                    .and_then(|n| i32::try_from(n).ok())
                    .filter(|&n| n >= 0)
                    .unwrap_or(0);
                playable = streams::with_file_idx(playable, idx);
            }
        }
        let start_s = if from_start {
            None
        } else {
            s.library().ok().and_then(|list| {
                list.into_iter()
                    .find(|i| i.id == title.id && i.video_id.as_deref() == Some(video_id.as_str()) && i.time_offset > 0.0)
                    .map(|i| i.time_offset / 1000.0)
            })
        };
        let session = Session::new(title, video_id);
        start_player(app, s, &playable.url, start_s, &playable.headers, Some(session))
    })
    .await
}

#[tauri::command]
pub async fn play_local(app: AppHandle, path: String) -> Result<(), String> {
    work(app, move |app, s| {
        let target = crate::browse::check_local_path(&path, &s.saved_folders())?;
        let session = crate::browse::local_session(s, &target);
        start_player(app, s, &target.to_string_lossy(), None, &BTreeMap::new(), session)
    })
    .await
}

fn start_player(
    app: &AppHandle,
    s: &State,
    source: &str,
    start_s: Option<f64>,
    headers: &BTreeMap<String, String>,
    session: Option<Session>,
) -> Result<(), String> {
    let mut playing = lock(&s.playing);
    stop(app, playing.take());
    let dll = app.path().resolve("libmpv-2.dll", BaseDirectory::Resource).map_err(|e| e.to_string())?;
    let window = on_main(app, |app| {
        VideoWindow::new(&app.get_webview_window("main").ok_or("The window is gone")?)
    })??;
    let events = app.clone();
    let track = session.clone();
    let player = Player::new(&dll, window.id(), move |e| {
        if let Some(ref sess) = track {
            let save = {
                let mut seen = lock(&sess.seen);
                if seen.on_event(&e) { seen.take_save() } else { None }
            };
            if let Some((pos, dur, watched)) = save
                && events.state::<State>().key().is_some()
            {
                let app = events.clone();
                let title = sess.title.clone();
                let video_id = sess.video_id.clone();
                std::thread::spawn(move || save_snapshot(&app, &title, &video_id, pos, dur, watched));
            }
        }
        let _ = events.emit("player", e);
    })
    .and_then(|p| p.open(source, start_s, headers).map(|()| p));
    match player {
        Ok(player) => {
            *playing = Some(Playing { player, window, session });
            Ok(())
        }
        Err(e) => {
            let _ = on_main(app, move |_| window.destroy());
            Err(e)
        }
    }
}

fn save_snapshot(app: &AppHandle, title: &MetaItem, video_id: &str, pos_s: u64, dur_s: u64, watched_s: u64) {
    let state = app.state::<State>();
    let Some(key) = state.key() else { return };
    let _guard = lock(&state.library_write);
    if state.key().as_deref() != Some(key.as_str()) {
        return;
    }
    let Ok(current) = account::library_item(&key, &title.id) else { return };
    let updated = progress::apply(
        current.as_ref(),
        title,
        video_id,
        (pos_s as i64) * 1000,
        (dur_s as i64) * 1000,
        (watched_s as i64) * 1000,
        now(),
    );
    if account::put_library_item(&key, updated.clone()).is_ok()
        && state.key().as_deref() == Some(key.as_str())
    {
        state.update_library_cache(LibraryItem::parse(&updated));
    }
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
fn stop(app: &AppHandle, playing: Option<Playing>) {
    if let Some(Playing { player, window, session }) = playing {
        drop(player);
        let _ = on_main(app, move |_| window.destroy());
        if let Some(sess) = session
            && let Some((pos, dur, watched)) = lock(&sess.seen).take_save()
        {
            save_snapshot(app, &sess.title, &sess.video_id, pos, dur, watched);
        }
    }
}

pub fn is_playing(state: &State) -> bool {
    state.playing.try_lock().map_or(true, |p| p.is_some())
}

pub fn stop_and_exit(app: AppHandle) {
    std::thread::spawn(move || {
        let playing = lock(&app.state::<State>().playing).take();
        stop(&app, playing);
        app.exit(0);
    });
}

/// Keeps the video as large as the window. Called on the main thread, so it must never wait for the lock:
/// play_file holds it while it waits for the main thread, and sizes the new window itself.
pub fn resize_video(state: &State, width: u32, height: u32) {
    if let Ok(playing) = state.playing.try_lock()
        && let Some(Playing { window, .. }) = playing.as_ref()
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
    work(app, |_, s| {
        lock(&s.playing)
            .as_ref()
            .map_or(Ok(()), |Playing { player, .. }| action(player))
    })
    .await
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

    #[test]
    fn replaces_or_appends_library_item_without_touching_others() {
        let a = LibraryItem::parse(&json!({ "_id": "tt0013442", "type": "movie", "name": "Nosferatu", "removed": false }));
        let mut list = vec![a];

        let updated = LibraryItem::parse(&json!({ "_id": "tt0013442", "type": "movie", "name": "Nosferatu", "removed": true }));
        replace_library_item(&mut list, updated);
        assert_eq!(list.len(), 1);
        assert!(list[0].removed);

        let added = LibraryItem::parse(&json!({ "_id": "tt0000001", "type": "movie", "name": "Carmencita", "removed": false }));
        replace_library_item(&mut list, added);
        assert_eq!(list.len(), 2);
        assert_eq!(list[1].id, "tt0000001");
        assert!(!list[1].removed);
    }

    #[test]
    fn watched_seconds_counts_small_forward_steps_and_resets_on_save() {
        let mut seen = Seen::default();
        assert!(!seen.on_event(&PlayerEvent::Duration(600)));
        assert!(!seen.on_event(&PlayerEvent::Time(10)));
        assert_eq!(seen.watched_s, 0, "initial jump is not counted");
        assert!(seen.take_save().is_none(), "position must be > 10 s");

        assert!(!seen.on_event(&PlayerEvent::Time(11)));
        assert!(!seen.on_event(&PlayerEvent::Time(13)));
        assert_eq!(seen.watched_s, 3);

        // Seeking forward or backward does not add watched time.
        assert!(!seen.on_event(&PlayerEvent::Time(100)));
        assert!(!seen.on_event(&PlayerEvent::Time(50)));
        assert_eq!(seen.watched_s, 3);

        // Pausing requests a save and take_save resets watched_s.
        assert!(seen.on_event(&PlayerEvent::Paused(true)));
        assert_eq!(seen.take_save(), Some((50, 600, 3)));
        assert_eq!(seen.watched_s, 0);

        // Reaching 120 watched seconds requests a save.
        let mut triggered = false;
        for t in 51..=170 {
            triggered = seen.on_event(&PlayerEvent::Time(t));
        }
        assert!(triggered);
        assert_eq!(seen.take_save(), Some((170, 600, 120)));
        assert_eq!(seen.watched_s, 0);
    }
}
