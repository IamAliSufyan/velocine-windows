//! Account, settings, and video playback commands. Browsing lives in browse.rs.

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Serialize, de::DeserializeOwned};
use serde_json::json;
use tauri::path::BaseDirectory;
use tauri::{AppHandle, Emitter, Manager};

use crate::cast::{self, Cast, CastDevice};
use crate::mpv::{self, AudioDevice, Player, PlayerEvent, PlayerOptions, PlayerSetting};
use crate::player_tools::{self, HoverState, Latest, PlayerStats, PlayingSource};
use crate::store::Store;
use crate::stremio::account::{self, LinkCode};
use crate::stremio::addon::{self, Addon};
use crate::stremio::library::LibraryItem;
use crate::stremio::meta::{self, MetaDetail, MetaItem, Video};
use crate::stremio::next;
use crate::stremio::streams::{self, StreamItem};
use crate::stremio::{progress, server};
use crate::video_window::VideoWindow;
use crate::{http, picture, profiles, stream_server};

/// The addon Stremio itself gives to people without an account.
const CINEMETA: &str = "https://v3-cinemeta.strem.io/manifest.json";
pub(crate) const ADDON_TIMEOUT: Duration = Duration::from_secs(6);
pub(crate) const MINUTE: i64 = 60_000;
pub(crate) const DAY: i64 = 24 * 60 * MINUTE;

const SAVE_EVERY_S: u64 = 120;
const MIN_SAVE_POSITION_S: u64 = 10;

#[derive(Clone)]
pub(crate) struct FetchedSubtitle {
    pub(crate) url: String,
    pub(crate) lang: String,
    pub(crate) addon_name: String,
    pub(crate) file_name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AddonSubtitle {
    pub index: usize,
    pub lang: String,
    pub addon_name: String,
    pub file_name: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpNext {
    pub video: Video,
    pub source: Option<StreamItem>,
}

#[derive(Debug, Clone, Copy)]
struct SavedWindow {
    position: tauri::PhysicalPosition<i32>,
    size: tauri::PhysicalSize<u32>,
    maximized: bool,
    fullscreen: bool,
}

pub(crate) struct Playing {
    pub(crate) generation: u64,
    pub(crate) active: Arc<AtomicBool>,
    event_gate: Arc<Mutex<()>>,
    pub(crate) player: Player,
    pub(crate) window: VideoWindow,
    pub(crate) session: Option<Session>,
    pub(crate) source_kind: PlayingSource,
    pub(crate) addon_subtitles: Vec<FetchedSubtitle>,
    /// Where every player event goes. While casting, the TV's events take the place of mpv's.
    on_event: EventSink,
    casting: Arc<AtomicBool>,
    cast: Option<Cast>,
}

impl Playing {
    fn has_cast(&self, id: u64) -> bool {
        self.cast.as_ref().is_some_and(|c| c.id == id)
    }
}

type EventSink = Arc<dyn Fn(PlayerEvent) + Send + Sync>;

/// What the page shows about casting.
#[derive(Clone, Serialize)]
struct CastState {
    device: CastDevice,
    connected: bool,
}

#[derive(Clone)]
pub(crate) struct Session {
    pub(crate) title: MetaItem,
    pub(crate) video_id: String,
    pub(crate) source: Option<StreamItem>,
    pub(crate) seen: Arc<Mutex<Seen>>,
}

impl Session {
    pub(crate) fn new(title: MetaItem, video_id: String) -> Self {
        Self {
            title,
            video_id,
            source: None,
            seen: Arc::new(Mutex::new(Seen::default())),
        }
    }

    pub(crate) fn with_source(mut self, source: StreamItem) -> Self {
        self.source = Some(source);
        self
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
            PlayerEvent::Ended => {
                if self.duration_s > 0 {
                    self.position_s = self.duration_s;
                }
                true
            }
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
    /// The current profile waits for its PIN.
    locked: AtomicBool,
    pub(crate) pin_tries: Mutex<profiles::Tries>,
    file: Mutex<Option<PathBuf>>,
    playing: Mutex<Option<Playing>>,
    next_generation: AtomicU64,
    pub(crate) play_request: Latest,
    hover: HoverState,
    mini: Mutex<Option<SavedWindow>>,
    pub(crate) library_write: Mutex<()>,
    pub(crate) addons_write: Mutex<()>,
    pub(crate) addons_undo: Mutex<Option<crate::addons::AddonsUndo>>,
    cache_epoch: AtomicU64,
    pub(crate) downloads: crate::downloads::DownloadManager,
    pub(crate) keeper: stream_server::Keeper,
}

/// A panic elsewhere must not lock the user out, so a poisoned lock is used as it is.
pub(crate) fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

impl State {
    /// The engine of the video that plays now.
    pub(crate) fn core(&self) -> Option<Arc<mpv::Core>> {
        lock(&self.playing).as_ref().map(|p| p.player.core())
    }

    pub fn new(store: Store, key: Option<String>, locked: bool, file: Option<PathBuf>) -> Self {
        State {
            store,
            key: Mutex::new(key),
            locked: AtomicBool::new(locked),
            pin_tries: Mutex::default(),
            file: Mutex::new(file),
            playing: Mutex::new(None),
            next_generation: AtomicU64::new(0),
            play_request: Latest::default(),
            hover: HoverState::default(),
            mini: Mutex::new(None),
            library_write: Mutex::new(()),
            addons_write: Mutex::new(()),
            addons_undo: Mutex::new(None),
            cache_epoch: AtomicU64::new(0),
            downloads: crate::downloads::DownloadManager::new(),
            keeper: stream_server::Keeper::default(),
        }
    }

    pub(crate) fn key(&self) -> Option<String> {
        lock(&self.key).clone()
    }

    pub fn set_file(&self, file: PathBuf) {
        *lock(&self.file) = Some(file);
    }

    pub(crate) fn cache_epoch(&self) -> u64 {
        self.cache_epoch.load(Ordering::Acquire)
    }

    pub(crate) fn clear_cache(&self) -> Result<(), String> {
        self.cache_epoch.fetch_add(1, Ordering::AcqRel);
        self.store.clear_cache().map(drop)
    }

    pub(crate) fn put_cached_if_current(
        &self,
        epoch: u64,
        name: &str,
        value: &serde_json::Value,
    ) -> Result<(), String> {
        if self.cache_epoch() == epoch {
            self.store.put_cached(name, value, now())?;
        }
        Ok(())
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
        let epoch = self.cache_epoch();
        match fetch() {
            Ok(fresh) => {
                // An answer that arrives after signing out or clearing the cache belongs to an older state.
                if self.key() == account && self.cache_epoch() == epoch {
                    let value = serde_json::to_value(&fresh).map_err(|e| e.to_string())?;
                    self.put_cached_if_current(epoch, name, &value)?;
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
                Ok(addon::parse_collection(
                    &json!({ "addons": [{ "transportUrl": CINEMETA, "manifest": manifest }] }),
                ))
            }
        })
    }

    pub(crate) fn library(&self) -> Result<Vec<LibraryItem>, String> {
        let Some(key) = self.key() else {
            return Ok(Vec::new());
        };
        self.cached("library", 10 * MINUTE, || account::library(&key))
    }

    pub(crate) fn meta_detail(&self, kind: &str, id: &str) -> Result<MetaDetail, String> {
        self.cached(&format!("meta:{kind}:{id}"), DAY, || {
            let detail = meta::fetch(&self.addons()?, kind, id)?;
            let _ = self
                .store
                .remember_titles(std::slice::from_ref(&detail.item));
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
        self.unlocked()?;
        profiles::save_key(&self.store, key.as_deref())?;
        self.change_profile(key)
    }

    /// Takes the sign-in of the profile that was just opened.
    pub(crate) fn change_profile(&self, key: Option<String>) -> Result<(), String> {
        *lock(&self.key) = key;
        *lock(&self.addons_undo) = None;
        self.locked.store(false, Ordering::Release);
        self.clear_cache()
    }

    pub(crate) fn lock_profile(&self) -> Result<(), String> {
        self.change_profile(None)?;
        self.locked.store(true, Ordering::Release);
        Ok(())
    }

    pub(crate) fn locked(&self) -> bool {
        self.locked.load(Ordering::Acquire)
    }

    pub(crate) fn unlocked(&self) -> Result<(), String> {
        if self.locked() { Err("Enter the PIN first.".into()) } else { Ok(()) }
    }

    pub(crate) fn server(&self) -> String {
        self.store
            .get_pref("server")
            .unwrap_or_else(|| server::LOCAL.into())
    }

    pub(crate) fn cached_video(&self, kind: &str, id: &str, video_id: &str) -> Option<Video> {
        let detail: MetaDetail = self
            .store
            .get_stale(&format!("meta:{kind}:{id}"))
            .and_then(|v| serde_json::from_value(v).ok())?;
        detail.videos.into_iter().find(|v| v.id == video_id)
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
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64)
}

/// The video file in a command line such as `velocine.exe "C:\Videos\a.mkv"`.
pub fn file_argument(arguments: &[String], folder: &Path) -> Option<PathBuf> {
    let name = arguments.iter().skip(1).find(|a| !a.starts_with("--"))?;
    Some(folder.join(name)).filter(|f| f.is_file())
}

pub fn file_name(file: &Path) -> String {
    file.file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned()
}

/// Opens a file that was dropped on the window or started from Explorer: a video plays, subtitles join the video.
pub fn open_path(app: &AppHandle, path: PathBuf) {
    let name = file_name(&path);
    if !crate::local::is_subtitle(&name) {
        app.state::<State>().set_file(path);
        let _ = app.emit("open-file", name);
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        let core = lock(&app.state::<State>().playing).as_ref().map(|p| p.player.core());
        let message = match core.map(|c| c.add_subtitle_file(&path, &name)) {
            None => "Play a video first, then drop its subtitles on it.".to_string(),
            Some(Ok(())) => format!("Subtitles: {name}"),
            Some(Err(_)) => format!("{name} could not be read."),
        };
        let _ = app.emit("message", message);
    });
}

/// What to do with dropped files: the first one that is a video or a subtitle file.
pub fn dropped_file(paths: &[PathBuf]) -> Option<PathBuf> {
    paths
        .iter()
        .find(|p| {
            let name = file_name(p);
            p.is_file() && (crate::local::is_video(&name) || crate::local::is_subtitle(&name))
        })
        .cloned()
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
            prefs: s
                .store
                .all_prefs()
                .into_iter()
                .filter(|(k, _)| !k.starts_with("addonsBackup:"))
                .collect(),
            version: app.package_info().version.to_string(),
            file: lock(&s.file).as_deref().map(file_name),
        })
    })
    .await
}

fn check_page_pref(key: &str) -> Result<(), String> {
    if matches!(key, "downloadFolder" | "folders" | "profiles" | "profile")
        || key.starts_with("addonsBackup:")
    {
        return Err("That setting has its own place in Settings.".to_string());
    }
    Ok(())
}

#[tauri::command]
pub async fn set_pref(app: AppHandle, key: String, value: String) -> Result<(), String> {
    check_page_pref(&key)?;
    work(app, move |_, s| s.store.set_pref(&key, &value)).await
}

#[tauri::command]
pub async fn sign_in(app: AppHandle, email: String, password: String) -> Result<(), String> {
    work(app, move |_, s| {
        s.change_account(Some(account::login(&email, &password)?))
    })
    .await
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
    work(app, |_, s| {
        Ok(server::check(&s.server(), Duration::from_secs(3)))
    })
    .await
}

/// Saves the streaming server's address; an empty one means this computer's. Returns it as saved.
#[tauri::command]
pub async fn set_server(app: AppHandle, address: String) -> Result<String, String> {
    work(app, move |_, s| {
        let address = if address.trim().is_empty() {
            server::LOCAL.into()
        } else {
            server::normalise(&address)
        };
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
    work(app, |_, s| s.clear_cache()).await
}

/// Plays the file the app was opened with. The page never names a path itself.
#[tauri::command]
pub async fn play_file(app: AppHandle) -> Result<(), String> {
    work(app, |app, s| {
        let ticket = s.play_request.next();
        let file = lock(&s.file).take().ok_or("There is no video to play")?;
        crate::browse::find_file_match(app, &file);
        let session = crate::browse::opened_session(s, &file);
        let path_str = file.to_string_lossy().into_owned();
        let media_title = player_tools::format_media_title(&file_name(&file), None, None);
        let source_kind = PlayingSource::Local(path_str.clone());
        start_player(
            app,
            s,
            ticket,
            &path_str,
            None,
            &BTreeMap::new(),
            session,
            source_kind,
            media_title,
            true,
        )
    })
    .await
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn play_source(
    app: AppHandle,
    mut title: MetaItem,
    video_id: String,
    name: String,
    source: StreamItem,
    from_start: bool,
    start_ms: Option<u64>,
    save_progress: Option<bool>,
    only_source: Option<bool>,
) -> Result<(), String> {
    work(app, move |app, s| {
        let ticket = s.play_request.next();
        if title.name.is_empty() && !name.is_empty() {
            title.name = name;
        }
        // A downloaded video plays from its file, wherever it was started from.
        let local = s.store.finished_download(
            &title.id,
            &video_id,
            &source,
            only_source.unwrap_or(false),
        );
        let saved_offset_ms = if start_ms.is_none() && !from_start {
            s.library().ok().and_then(|list| {
                list.into_iter()
                    .find(|i| {
                        i.id == title.id
                            && i.video_id.as_deref() == Some(video_id.as_str())
                            && i.time_offset > 0.0
                    })
                    .map(|i| i.time_offset)
            })
        } else {
            None
        };
        let start_s = player_tools::resolve_start_seconds(start_ms, from_start, saved_offset_ms);
        let (url, headers, source_kind, source) = if let Some(row) = local {
            let kind = PlayingSource::Local(row.file_path.clone());
            (row.file_path, BTreeMap::new(), kind, row.source)
        } else {
            let server_url = s.server();
            if source.info_hash.is_some() {
                stream_server::ensure(s);
            }
            let (playable, file_idx) = streams::resolve_playable(&source, &server_url)?;
            let kind = match source.info_hash.as_deref() {
                Some(hash) => PlayingSource::Torrent {
                    stats_url: player_tools::torrent_stats_url(&server_url, hash, file_idx),
                },
                None => PlayingSource::Http {
                    url: playable.url.clone(),
                    headers: playable.headers.clone(),
                },
            };
            (playable.url, playable.headers, kind, source)
        };
        let video = s.cached_video(&title.kind, &title.id, &video_id);
        let media_title =
            player_tools::format_media_title(&title.name, video.as_ref(), Some(&video_id));
        let session = Session::new(title, video_id).with_source(source);
        start_player(
            app,
            s,
            ticket,
            &url,
            start_s,
            &headers,
            Some(session),
            source_kind,
            media_title,
            save_progress.unwrap_or(true),
        )
    })
    .await
}

#[tauri::command]
pub async fn play_local(app: AppHandle, path: String) -> Result<(), String> {
    work(app, move |app, s| {
        let ticket = s.play_request.next();
        let target = crate::browse::check_local_path(&path, &s.saved_folders())?;
        let session = crate::browse::local_session(s, &target);
        let media_title = session
            .as_ref()
            .and_then(|sess| {
                let video = s.cached_video(&sess.title.kind, &sess.title.id, &sess.video_id);
                player_tools::format_media_title(
                    &sess.title.name,
                    video.as_ref(),
                    Some(&sess.video_id),
                )
            })
            .or_else(|| player_tools::format_media_title(&file_name(&target), None, None));
        let path_str = target.to_string_lossy().into_owned();
        let source_kind = PlayingSource::Local(path_str.clone());
        start_player(
            app,
            s,
            ticket,
            &path_str,
            None,
            &BTreeMap::new(),
            session,
            source_kind,
            media_title,
            true,
        )
    })
    .await
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn start_player(
    app: &AppHandle,
    s: &State,
    ticket: u64,
    source: &str,
    start_s: Option<f64>,
    headers: &BTreeMap<String, String>,
    session: Option<Session>,
    source_kind: PlayingSource,
    media_title: Option<String>,
    save_old: bool,
) -> Result<(), String> {
    let mut playing = lock(&s.playing);
    if !s.play_request.is_current(ticket) {
        return Ok(());
    }
    let mut old = playing.take();
    let old_cast = old.as_mut().and_then(|p| p.cast.take());
    stop(app, s, old, save_old, false);
    // While casting, the TV has to be handed on to the newer request, so this one starts first.
    if old_cast.is_none() && !s.play_request.is_current(ticket) {
        return Ok(());
    }
    let dll = app
        .path()
        .resolve("libmpv-2.dll", BaseDirectory::Resource)
        .map_err(|e| e.to_string())?;
    let window = on_main(app, |app| {
        VideoWindow::new(&app.get_webview_window("main").ok_or("The window is gone")?)
    })??;
    let generation = s.next_generation.fetch_add(1, Ordering::AcqRel) + 1;
    s.hover.set_generation(generation);
    let active = Arc::new(AtomicBool::new(true));
    let event_gate = Arc::new(Mutex::new(()));
    let events = app.clone();
    let track = session.clone();
    let live = Arc::clone(&active);
    let gate = Arc::clone(&event_gate);
    let options = PlayerOptions {
        volume: player_tools::parse_pref_volume(s.store.get_pref("volume").as_deref()),
        speed: player_tools::parse_pref_speed(s.store.get_pref("speed").as_deref()),
        media_title,
        hdr: s.store.get_pref("hdr").as_deref() != Some("no"),
        conf: picture::mpv_conf(app).ok().filter(|f| f.is_file()),
    };
    let on_event: EventSink = Arc::new(move |e| {
        let _event_guard = lock(&gate);
        if !live.load(Ordering::Acquire) {
            return;
        }
        if let Some(ref sess) = track {
            let save = {
                let mut seen = lock(&sess.seen);
                if seen.on_event(&e) {
                    seen.take_save()
                } else {
                    None
                }
            };
            if let Some((pos, dur, watched)) = save
                && events.state::<State>().key().is_some()
            {
                let app = events.clone();
                let title = sess.title.clone();
                let video_id = sess.video_id.clone();
                std::thread::spawn(move || {
                    save_snapshot(&app, &title, &video_id, pos, dur, watched)
                });
            }
        }
        if matches!(e, PlayerEvent::Loaded) {
            picture::upscale(&events);
        }
        if live.load(Ordering::Acquire) {
            let _ = events.emit("player", e);
        }
    });
    let casting = Arc::new(AtomicBool::new(false));
    let (sink, on_tv, keys) = (Arc::clone(&on_event), Arc::clone(&casting), app.clone());
    let player = Player::new(&dll, window.id(), &options, move |e| {
        if !on_tv.load(Ordering::Acquire) {
            return sink(e);
        }
        match e {
            // A media key reached mpv, which waits while the TV plays.
            PlayerEvent::Paused(false) => {
                let app = keys.clone();
                std::thread::spawn(move || {
                    if let Some(Playing { player, cast: Some(cast), .. }) = lock(&app.state::<State>().playing).as_ref() {
                        let _ = player.set_paused(true);
                        cast.send(cast::Action::Toggle);
                    }
                });
            }
            PlayerEvent::Paused(true) | PlayerEvent::Time(_) | PlayerEvent::Volume(_) | PlayerEvent::Ended => {}
            e => sink(e),
        }
    })
    .and_then(|p| p.open(source, start_s, headers).map(|()| p));
    match player {
        Ok(player) => {
            if let Some(problem) = &player.conf_problem {
                let _ = app.emit("message", format!("Your mpv.conf has a mistake ({problem})."));
            }
            *playing = Some(Playing {
                generation,
                active,
                event_gate,
                player,
                window,
                session,
                source_kind,
                addon_subtitles: Vec::new(),
                on_event,
                casting,
                cast: None,
            });
            // The next episode goes to the same TV.
            if let (Some(cast), Some(playing)) = (old_cast, playing.as_mut())
                && let Err(message) = begin_cast(app, s, playing, cast.device.clone(), start_s.unwrap_or(0.0), Some(cast))
            {
                let _ = app.emit("message", message);
            }
            Ok(())
        }
        Err(e) => {
            active.store(false, Ordering::Release);
            let _ = on_main(app, move |_| window.destroy());
            let _ = app.emit("cast", None::<CastState>);
            Err(e)
        }
    }
}

fn save_snapshot(
    app: &AppHandle,
    title: &MetaItem,
    video_id: &str,
    pos_s: u64,
    dur_s: u64,
    watched_s: u64,
) {
    let state = app.state::<State>();
    let Some(key) = state.key() else { return };
    let _guard = lock(&state.library_write);
    if state.key().as_deref() != Some(key.as_str()) {
        return;
    }
    let Ok(current) = account::library_item(&key, &title.id) else {
        return;
    };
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
        s.play_request.invalidate();
        let old = lock(&s.playing).take();
        stop(app, s, old, true, false);
        restore_mini(app, s);
        Ok(())
    })
    .await
}

/// The player goes first, on this thread: while it ends, the main thread must be free to answer its window.
fn stop(app: &AppHandle, s: &State, playing: Option<Playing>, save: bool, wait_for_save: bool) {
    s.hover.clear();
    if let Some(Playing {
        active,
        event_gate,
        player,
        window,
        session,
        ..
    }) = playing
    {
        // Mute events before telling libmpv to quit so nothing from the old player reaches the page.
        let _event_guard = lock(&event_gate);
        active.store(false, Ordering::Release);
        drop(_event_guard);
        drop(player);
        let _ = on_main(app, move |_| window.destroy());
        if save
            && let Some(sess) = session
            && let Some((pos, dur, watched)) = lock(&sess.seen).take_save()
        {
            if wait_for_save {
                save_snapshot(app, &sess.title, &sess.video_id, pos, dur, watched);
            } else if s.key().is_some() {
                let app = app.clone();
                std::thread::spawn(move || {
                    save_snapshot(&app, &sess.title, &sess.video_id, pos, dur, watched)
                });
            }
        }
    }
}

pub fn is_playing(state: &State) -> bool {
    state.playing.try_lock().map_or(true, |p| p.is_some())
}

pub fn stop_and_exit(app: AppHandle) {
    std::thread::spawn(move || {
        stop_player_blocking(&app);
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
    app.run_on_main_thread(move || drop(answer.send(job(&handle))))
        .map_err(|e| e.to_string())?;
    result.recv().map_err(|_| "The app is closing".to_string())
}

/// Sends the video to a TV and lets mpv wait. The page hears how it goes through "cast" and the player events.
fn begin_cast(
    app: &AppHandle,
    s: &State,
    playing: &mut Playing,
    device: CastDevice,
    start_s: f64,
    before: Option<Cast>,
) -> Result<(), String> {
    let server_url = s.server();
    let source = match cast::source_url(&playing.source_kind, &server_url) {
        Ok(source) => source,
        Err(message) => {
            let _ = app.emit("cast", None::<CastState>);
            return Err(message);
        }
    };
    playing.casting.store(true, Ordering::Release);
    playing.player.set_paused(true)?;
    let show = |connected| CastState { device: device.clone(), connected };
    let _ = app.emit("cast", show(false));
    let (sink, started, ended) = (Arc::clone(&playing.on_event), app.clone(), app.clone());
    let connected = show(true);
    playing.cast = Some(cast::start(
        &server_url,
        device,
        cast::Video { source, start_s },
        before,
        move |e| sink(e),
        move |id| {
            let state = started.state::<State>();
            let playing = lock(&state.playing);
            if playing.as_ref().is_some_and(|p| p.has_cast(id)) {
                let _ = started.emit("cast", connected);
            }
        },
        move |id, end| cast_ended(&ended, id, end),
    ));
    Ok(())
}

/// The cast ended on the TV's side.
fn cast_ended(app: &AppHandle, id: u64, end: cast::End) {
    let s = app.state::<State>();
    let mut playing = lock(&s.playing);
    let Some(playing) = playing.as_mut().filter(|p| p.has_cast(id)) else { return };
    match end {
        // The cast stays, so that the next episode goes to the TV as well.
        cast::End::Finished => (playing.on_event)(PlayerEvent::Ended),
        cast::End::Stopped => back_to_computer(app, playing, true),
        cast::End::Failed(message) => {
            back_to_computer(app, playing, true);
            let _ = app.emit("message", message);
        }
    }
}

/// Goes on in mpv from where the TV was.
fn back_to_computer(app: &AppHandle, playing: &mut Playing, paused: bool) {
    let Some(cast) = playing.cast.take() else { return };
    let _ = playing.player.seek_to(cast.position() as f64);
    drop(cast);
    playing.casting.store(false, Ordering::Release);
    let _ = app.emit("cast", None::<CastState>);
    let _ = playing.player.set_paused(paused);
    (playing.on_event)(PlayerEvent::Paused(paused));
    let volume = playing.player.core().get_string("volume").and_then(|v| v.parse::<f64>().ok());
    if let Some(volume) = volume {
        (playing.on_event)(PlayerEvent::Volume(mpv::clamp_volume(volume)));
    }
}

#[tauri::command]
pub async fn cast_devices(app: AppHandle) -> Result<Vec<CastDevice>, String> {
    work(app, |_, s| {
        stream_server::ensure(s);
        cast::devices(&s.server())
    })
    .await
}

/// Casts the playing video to a TV, or brings it back to this computer.
#[tauri::command]
pub async fn cast_to(app: AppHandle, id: Option<String>) -> Result<(), String> {
    work(app, move |app, s| {
        let device = match id {
            Some(id) => Some(
                cast::devices(&s.server())?
                    .into_iter()
                    .find(|d| d.id == id)
                    .ok_or("This TV can't be found any more.")?,
            ),
            None => None,
        };
        let mut playing = lock(&s.playing);
        let Some(playing) = playing.as_mut() else { return Ok(()) };
        let Some(device) = device else {
            back_to_computer(app, playing, false);
            return Ok(());
        };
        let before = playing.cast.take();
        let start_s = match &before {
            Some(cast) => cast.position() as f64,
            None => playing
                .player
                .core()
                .get_string("time-pos")
                .and_then(|t| t.parse().ok())
                .unwrap_or(0.0),
        };
        begin_cast(app, s, playing, device, start_s, before)
    })
    .await
}

async fn control(
    app: AppHandle,
    on_tv: cast::Action,
    action: impl FnOnce(&Player) -> Result<(), String> + Send + 'static,
) -> Result<(), String> {
    work(app, |app, s| {
        let mut playing = lock(&s.playing);
        let Some(playing) = playing.as_mut() else { return Ok(()) };
        if let Some(cast) = &playing.cast {
            if cast.send(on_tv) {
                return Ok(());
            }
            // The TV played the video to its end and nothing followed.
            back_to_computer(app, playing, true);
        }
        action(&playing.player)
    })
    .await
}

#[tauri::command]
pub async fn toggle_pause(app: AppHandle) -> Result<(), String> {
    control(app, cast::Action::Toggle, Player::toggle_pause).await
}

#[tauri::command]
pub async fn seek_by(app: AppHandle, seconds: f64) -> Result<(), String> {
    control(app, cast::Action::SeekBy(seconds), move |p| p.seek_by(seconds)).await
}

#[tauri::command]
pub async fn seek_to(app: AppHandle, seconds: f64) -> Result<(), String> {
    control(app, cast::Action::SeekTo(seconds), move |p| p.seek_to(seconds)).await
}

#[tauri::command]
pub async fn set_volume(app: AppHandle, percent: f64) -> Result<(), String> {
    work(app, move |_, s| {
        if !percent.is_finite() {
            return Err("Invalid volume.".into());
        }
        let clamped = mpv::clamp_volume(percent);
        if let Some(Playing { cast: Some(cast), .. }) = lock(&s.playing).as_ref()
            && cast.send(cast::Action::Volume(percent))
        {
            return Ok(());
        }
        let _ = s.store.set_pref("volume", &clamped.to_string());
        lock(&s.playing)
            .as_ref()
            .map_or(Ok(()), |Playing { player, .. }| {
                player.set_volume(clamped as f64).map(drop)
            })
    })
    .await
}

#[tauri::command]
pub async fn player_set(app: AppHandle, setting: PlayerSetting) -> Result<(), String> {
    work(app, move |_, s| {
        if let PlayerSetting::Speed(rate) = setting {
            if !rate.is_finite() {
                return Err("Invalid playback speed.".into());
            }
            let speed = mpv::format_decimal(mpv::clamp_speed(rate), 2);
            let _ = s.store.set_pref("speed", &speed);
        }
        lock(&s.playing)
            .as_mut()
            .map_or(Ok(()), |Playing { player, .. }| {
                player.apply_setting(&setting)
            })
    })
    .await
}

#[tauri::command]
pub async fn audio_devices(app: AppHandle) -> Result<Vec<AudioDevice>, String> {
    work(app, |_, s| {
        Ok(lock(&s.playing)
            .as_ref()
            .map(|Playing { player, .. }| player.audio_devices())
            .unwrap_or_default())
    })
    .await
}

#[tauri::command]
pub async fn player_stats(app: AppHandle) -> Result<Option<PlayerStats>, String> {
    work(app, |_, s| {
        let (raw, stats_url) = {
            let guard = lock(&s.playing);
            let Some(p) = guard.as_ref() else {
                return Ok(None);
            };
            (
                p.player.stats_snapshot(),
                p.source_kind.torrent_stats_url().map(String::from),
            )
        };
        let torrent = stats_url
            .as_deref()
            .and_then(player_tools::fetch_torrent_stats);
        Ok(Some(player_tools::build_stats(&raw, torrent)))
    })
    .await
}

#[tauri::command]
pub async fn loading_progress(app: AppHandle) -> Result<Option<f64>, String> {
    work(app, |_, s| {
        let stats_url = lock(&s.playing)
            .as_ref()
            .and_then(|p| p.source_kind.torrent_stats_url().map(String::from));
        Ok(stats_url
            .as_deref()
            .and_then(player_tools::fetch_loading_percent))
    })
    .await
}

#[tauri::command]
pub async fn addon_subtitles(app: AppHandle) -> Result<Vec<AddonSubtitle>, String> {
    work(app, |_, s| {
        let (generation, kind, video_id) = {
            let guard = lock(&s.playing);
            let Some(p) = guard.as_ref() else {
                return Ok(Vec::new());
            };
            let Some(sess) = p.session.as_ref() else {
                return Ok(Vec::new());
            };
            (p.generation, sess.title.kind.clone(), sess.video_id.clone())
        };
        let addons = s.addons()?;
        let asked: Vec<&Addon> = addons
            .iter()
            .filter(|a| a.serves("subtitles", &kind, &video_id))
            .collect();
        if asked.is_empty() {
            return Ok(Vec::new());
        }
        let per_addon: Vec<(&str, Vec<streams::Subtitle>)> = std::thread::scope(|scope| {
            let jobs: Vec<_> = asked
                .iter()
                .map(|addon| {
                    let kind = &kind;
                    let video_id = &video_id;
                    scope.spawn(move || {
                        let list = streams::subtitles(addon, kind, video_id, ADDON_TIMEOUT)
                            .unwrap_or_default();
                        (addon.name.as_str(), list)
                    })
                })
                .collect();
            jobs.into_iter().filter_map(|j| j.join().ok()).collect()
        });
        let mut seen_urls = HashSet::new();
        let mut fetched = Vec::new();
        for (addon_name, list) in per_addon {
            for sub in list {
                if !mpv::is_web_address(&sub.url) || !seen_urls.insert(sub.url.clone()) {
                    continue;
                }
                let file_name = player_tools::subtitle_file_name(&sub.url, &sub.lang);
                fetched.push(FetchedSubtitle {
                    url: sub.url,
                    lang: sub.lang,
                    addon_name: addon_name.to_string(),
                    file_name,
                });
            }
        }
        let mut guard = lock(&s.playing);
        let Some(playing) = guard.as_mut().filter(|p| p.generation == generation) else {
            return Ok(Vec::new());
        };
        playing.addon_subtitles = fetched.clone();
        Ok(fetched
            .into_iter()
            .enumerate()
            .map(|(index, sub)| AddonSubtitle {
                index,
                lang: sub.lang,
                addon_name: sub.addon_name,
                file_name: sub.file_name,
            })
            .collect())
    })
    .await
}

#[tauri::command]
pub async fn use_addon_subtitle(app: AppHandle, index: usize, second: bool) -> Result<(), String> {
    work(app, move |_, s| {
        // The subtitle is downloaded without the lock, so pause and seek go on working.
        let (core, sub) = {
            let guard = lock(&s.playing);
            let playing = guard.as_ref().ok_or("Nothing is playing.")?;
            let sub = playing
                .addon_subtitles
                .get(index)
                .ok_or("That subtitle is no longer available.")?;
            (playing.player.core(), sub.clone())
        };
        core.add_subtitle(&sub.url, &sub.file_name, &sub.lang, second)
    })
    .await
}

#[tauri::command]
pub async fn up_next(app: AppHandle) -> Result<Option<UpNext>, String> {
    work(app, |_, s| {
        let session = {
            let guard = lock(&s.playing);
            guard.as_ref().and_then(|p| p.session.clone())
        };
        let Some(sess) = session else {
            return Ok(None);
        };
        let detail = s.meta_detail(&sess.title.kind, &sess.title.id)?;
        let Some(video) = next::after(&detail, &sess.video_id) else {
            return Ok(None);
        };
        if !player_tools::is_released(&video, now()) {
            return Ok(None);
        }
        let source = if let Some(was) = sess.source.as_ref() {
            let addons = s.addons()?;
            let found = streams::load(&addons, &sess.title.kind, &video.id, |_, _| {});
            next::same_kind(was, &found).cloned()
        } else {
            None
        };
        Ok(Some(UpNext { video, source }))
    })
    .await
}

#[tauri::command]
pub async fn hover_picture(app: AppHandle, seconds: f64) -> Result<Option<String>, String> {
    work(app, move |app, s| {
        let (generation, source_kind) = {
            let guard = lock(&s.playing);
            let Some(p) = guard.as_ref() else {
                return Ok(None);
            };
            (p.generation, p.source_kind.clone())
        };
        if source_kind.hover_target().is_none() {
            return Ok(None);
        }
        let dll = app
            .path()
            .resolve("libmpv-2.dll", BaseDirectory::Resource)
            .map_err(|e| e.to_string())?;
        let cache_dir = app.path().app_cache_dir().map_err(|e| e.to_string())?;
        s.hover
            .capture(generation, &dll, &cache_dir, &source_kind, seconds)
    })
    .await
}

#[tauri::command]
pub async fn set_mini(app: AppHandle, on: bool) -> Result<(), String> {
    work(app, move |app, s| {
        if on {
            if lock(&s.mini).is_some() {
                return Ok(());
            }
            let saved = on_main(app, |app| {
                let win = app.get_webview_window("main").ok_or("The window is gone")?;
                let fullscreen = win.is_fullscreen().unwrap_or(false);
                let maximized = win.is_maximized().unwrap_or(false);
                let position = win.outer_position().map_err(|e| e.to_string())?;
                let size = win.inner_size().map_err(|e| e.to_string())?;
                let monitor = win.current_monitor().ok().flatten();
                if fullscreen {
                    let _ = win.set_fullscreen(false);
                }
                if maximized {
                    let _ = win.unmaximize();
                }
                let scale = monitor
                    .as_ref()
                    .map(|m| m.scale_factor())
                    .or_else(|| win.scale_factor().ok())
                    .filter(|f| f.is_finite() && *f > 0.0)
                    .unwrap_or(1.0);
                let _ = win.set_min_size(Some(tauri::LogicalSize::new(320.0, 180.0)));
                let _ = win.set_size(tauri::LogicalSize::new(480.0, 270.0));
                if let Some(m) = monitor {
                    let area = m.work_area();
                    let win_w = (480.0 * scale).round() as u32;
                    let win_h = (270.0 * scale).round() as u32;
                    let margin = (16.0 * scale).round() as i32;
                    let (x, y) = player_tools::mini_position(
                        area.position.x,
                        area.position.y,
                        area.size.width,
                        area.size.height,
                        win_w,
                        win_h,
                        margin,
                    );
                    let _ = win.set_position(tauri::PhysicalPosition::new(x, y));
                }
                let _ = win.set_always_on_top(true);
                Ok::<SavedWindow, String>(SavedWindow {
                    position,
                    size,
                    maximized,
                    fullscreen,
                })
            })??;
            let mut slot = lock(&s.mini);
            if slot.is_none() {
                *slot = Some(saved);
            }
        } else {
            restore_mini(app, s);
        }
        Ok(())
    })
    .await
}

fn restore_mini(app: &AppHandle, s: &State) {
    let Some(saved) = lock(&s.mini).take() else {
        return;
    };
    let _ = on_main(app, move |app| {
        if let Some(win) = app.get_webview_window("main") {
            let _ = win.set_always_on_top(false);
            let _ = win.set_min_size(Some(tauri::LogicalSize::new(900.0, 560.0)));
            let _ = win.set_size(saved.size);
            let _ = win.set_position(saved.position);
            if saved.maximized {
                let _ = win.maximize();
            }
            if saved.fullscreen {
                let _ = win.set_fullscreen(true);
            }
        }
    });
}

pub(crate) fn stop_player_blocking(app: &AppHandle) {
    let state = app.state::<State>();
    state.play_request.invalidate();
    let playing = lock(&state.playing).take();
    stop(app, &state, playing, true, true);
    // Wait for any in-flight background progress save too.
    drop(lock(&state.library_write));
}

/// For hiding the window: the page is told, so it doesn't show a dead player when it comes back.
pub(crate) fn stop_player(app: AppHandle) {
    std::thread::spawn(move || {
        stop_player_blocking(&app);
        restore_mini(&app, &app.state::<State>());
        let _ = app.emit("player-closed", ());
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state() -> State {
        State::new(Store::open_in_memory().unwrap(), None, false, None)
    }

    #[test]
    fn only_videos_and_subtitles_are_taken_from_a_drop() {
        let dir = tempfile::tempdir().unwrap();
        let make = |name: &str| {
            let p = dir.path().join(name);
            std::fs::write(&p, b"x").unwrap();
            p
        };
        let (text, subs, video) = (make("notes.txt"), make("film.SRT"), make("film.mkv"));
        assert_eq!(dropped_file(&[text.clone(), subs.clone(), video.clone()]), Some(subs));
        assert_eq!(dropped_file(&[text, dir.path().to_path_buf(), video.clone()]), Some(video));
        assert_eq!(dropped_file(&[dir.path().join("gone.mkv")]), None);
    }

    #[test]
    fn cached_answers_are_reused_and_survive_being_offline() {
        let s = state();
        assert_eq!(s.cached("a", MINUTE, || Ok(1)), Ok(1));
        assert_eq!(s.cached("a", MINUTE, || Ok(2)), Ok(1), "still fresh");
        assert_eq!(
            s.cached("a", -1, || Err::<i32, _>("offline".into())),
            Ok(1),
            "old but better than nothing"
        );
        assert_eq!(
            s.cached("b", MINUTE, || Err::<i32, _>("offline".into())),
            Err("offline".into())
        );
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
    fn an_answer_after_clear_cache_is_not_saved() {
        let s = state();
        let answer = s.cached("home", MINUTE, || {
            s.clear_cache().unwrap();
            Ok(1)
        });
        assert_eq!(answer, Ok(1));
        assert!(s.store.get_stale("home").is_none());
    }

    #[test]
    fn finds_the_file_in_the_command_line() {
        let folder = tempfile::tempdir().unwrap();
        std::fs::write(folder.path().join("a b.mkv"), "").unwrap();
        let args = |list: &[&str]| list.iter().map(|a| a.to_string()).collect::<Vec<_>>();
        assert_eq!(
            file_argument(&args(&["app", "a b.mkv"]), folder.path()),
            Some(folder.path().join("a b.mkv"))
        );
        assert_eq!(
            file_argument(&args(&["app", "--flag"]), folder.path()),
            None
        );
        assert_eq!(
            file_argument(&args(&["app", "gone.mkv"]), folder.path()),
            None
        );
        assert_eq!(file_argument(&args(&["app"]), folder.path()), None);
    }

    #[test]
    fn replaces_or_appends_library_item_without_touching_others() {
        let a = LibraryItem::parse(
            &json!({ "_id": "tt0013442", "type": "movie", "name": "Nosferatu", "removed": false }),
        );
        let mut list = vec![a];

        let updated = LibraryItem::parse(
            &json!({ "_id": "tt0013442", "type": "movie", "name": "Nosferatu", "removed": true }),
        );
        replace_library_item(&mut list, updated);
        assert_eq!(list.len(), 1);
        assert!(list[0].removed);

        let added = LibraryItem::parse(
            &json!({ "_id": "tt0000001", "type": "movie", "name": "Carmencita", "removed": false }),
        );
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

        // Reaching EOF records full duration and requests a save.
        assert!(seen.on_event(&PlayerEvent::Ended));
        assert_eq!(seen.take_save(), Some((600, 600, 0)));
    }

    #[test]
    fn set_pref_refuses_folder_keys_from_page() {
        assert!(check_page_pref("downloadFolder").is_err());
        assert!(check_page_pref("folders").is_err());
        assert!(check_page_pref("theme").is_ok());
    }
}
