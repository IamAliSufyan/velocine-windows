//! Download queue, resumable HTTP transfers, disk checks, and Tauri commands.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_notification::NotificationExt;

use crate::commands::{Session, State, file_name, lock, now, start_player, work};
use crate::download_plan::{
    MAX_CONCURRENT, MAX_RETRIES, ResumeAction, SeasonDownloadPlan,
    check_free_space, existing_ancestor, ext_from_content_type, ext_from_source, is_within_folder,
    next_to_start, notification_body, parse_filter_pref, part_path, resume_decision, retry_delay,
    target_path, unique_path,
};
use crate::http;
use crate::local;
use crate::player_tools::{self, PlayingSource};
use crate::store::{DownloadRow, DownloadState, Store};
use crate::stremio::meta::{MetaItem, Video};
use crate::stremio::season_plan::{self, Pick};
use crate::stremio::streams::{self, StreamItem};
use crate::tray::OverallProgress;

const DB_SAVE_INTERVAL: Duration = Duration::from_secs(5);
const REPORT_INTERVAL: Duration = Duration::from_secs(1);
const SEASON_LOAD_BATCH: usize = 4;
const READ_CHUNK: usize = 64 * 1024;
const SHUTDOWN_WAIT: Duration = Duration::from_secs(2);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadItem {
    pub id: String,
    pub title: MetaItem,
    pub video_id: String,
    pub season: Option<i32>,
    pub episode: Option<i32>,
    pub episode_name: Option<String>,
    pub source: StreamItem,
    pub file_path: String,
    pub file_name: String,
    pub size: Option<u64>,
    pub done: u64,
    pub state: DownloadState,
    pub error: Option<String>,
    pub added_at: i64,
    pub speed: u64,
    pub seconds_left: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadProgress {
    pub id: String,
    pub state: DownloadState,
    pub done: u64,
    pub size: Option<u64>,
    pub speed: u64,
    pub seconds_left: Option<u64>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadsSummary {
    pub used_bytes: u64,
    pub free_bytes: Option<u64>,
    pub folder: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadsResponse {
    pub items: Vec<DownloadItem>,
    pub summary: DownloadsSummary,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StopReason {
    Pause,
    Remove,
    Shutdown,
}

struct CancelSignal {
    state: Mutex<Option<StopReason>>,
    cvar: Condvar,
}

impl CancelSignal {
    fn new() -> Self {
        Self {
            state: Mutex::new(None),
            cvar: Condvar::new(),
        }
    }

    fn stop(&self, reason: StopReason) {
        let mut guard = lock(&self.state);
        let keep_existing = matches!(*guard, Some(StopReason::Remove))
            || (matches!(*guard, Some(StopReason::Shutdown)) && reason == StopReason::Pause);
        if !keep_existing {
            *guard = Some(reason);
        }
        self.cvar.notify_all();
    }

    fn reason(&self) -> Option<StopReason> {
        *lock(&self.state)
    }

    fn wait_timeout(&self, dur: Duration) -> Option<StopReason> {
        let guard = lock(&self.state);
        if let Some(r) = *guard {
            return Some(r);
        }
        let (guard, _) = self
            .cvar
            .wait_timeout_while(guard, dur, |s| s.is_none())
            .unwrap_or_else(|e| e.into_inner());
        *guard
    }
}

struct WorkerEntry {
    cancel: Arc<CancelSignal>,
    join: Option<JoinHandle<()>>,
    resume_on_stop: bool,
}

struct LiveStats {
    done: u64,
    size: Option<u64>,
    speed: u64,
    seconds_left: Option<u64>,
    last_bytes: u64,
    last_at: Instant,
}

struct ManagerInner {
    workers: HashMap<String, WorkerEntry>,
    live: HashMap<String, LiveStats>,
    last_emitted: HashMap<String, DownloadProgress>,
    last_overall: OverallProgress,
    reporter_running: bool,
    shutting_down: bool,
    seq: u64,
}

pub struct DownloadManager {
    inner: Arc<(Mutex<ManagerInner>, Condvar)>,
    path_lock: Mutex<()>,
}

impl DownloadManager {
    pub fn new() -> Self {
        Self {
            inner: Arc::new((
                Mutex::new(ManagerInner {
                    workers: HashMap::new(),
                    live: HashMap::new(),
                    last_emitted: HashMap::new(),
                    last_overall: OverallProgress::Idle,
                    reporter_running: false,
                    shutting_down: false,
                    seq: 0,
                }),
                Condvar::new(),
            )),
            path_lock: Mutex::new(()),
        }
    }

    fn next_id(&self) -> String {
        let mut guard = lock(&self.inner.0);
        guard.seq += 1;
        format!("dl-{}-{}", now(), guard.seq)
    }

    pub fn has_active(&self, state: &State) -> bool {
        {
            let guard = lock(&self.inner.0);
            if guard
                .workers
                .values()
                .any(|w| w.cancel.reason().is_none() || w.resume_on_stop)
            {
                return true;
            }
        }
        state
            .store
            .list_downloads()
            .iter()
            .any(|r| matches!(r.state, DownloadState::Queued | DownloadState::Running))
    }

    pub fn has_paused(&self, state: &State) -> bool {
        state
            .store
            .list_downloads()
            .iter()
            .any(|r| r.state == DownloadState::Paused)
    }

    fn emit_change(&self, app: &AppHandle, progress: DownloadProgress) {
        let should_emit = {
            let mut guard = lock(&self.inner.0);
            let same = guard.last_emitted.get(&progress.id) == Some(&progress);
            if !same {
                guard
                    .last_emitted
                    .insert(progress.id.clone(), progress.clone());
            }
            !same
        };
        if should_emit {
            self.emit_downloads(app, vec![progress]);
        } else {
            self.sync_progress(app);
        }
        crate::tray::refresh_menu(app);
    }

    fn emit_downloads(&self, app: &AppHandle, updates: Vec<DownloadProgress>) {
        if !updates.is_empty() {
            let _ = app.emit("downloads", updates);
        }
        self.sync_progress(app);
    }

    fn sync_progress(&self, app: &AppHandle) {
        let rows = app.state::<State>().store.list_downloads();
        let changed = {
            let mut guard = lock(&self.inner.0);
            let next = overall_progress(rows.iter().map(|row| match guard.live.get(&row.id) {
                Some(live) => (DownloadState::Running, live.done, live.size),
                None => (row.state, row.done, row.size),
            }));
            if next == guard.last_overall {
                false
            } else {
                guard.last_overall = next;
                crate::tray::record_progress(next);
                true
            }
        };
        // Post to the main thread only after releasing the mutex.
        if changed {
            crate::tray::apply_progress(app);
        }
    }

    fn ensure_reporter(&self, app: &AppHandle) {
        let mut guard = lock(&self.inner.0);
        if guard.reporter_running || guard.workers.is_empty() || guard.shutting_down {
            return;
        }
        guard.reporter_running = true;
        let shared = Arc::clone(&self.inner);
        let app = app.clone();
        thread::spawn(move || reporter_loop(shared, app));
    }

    fn claim_to_start(&self, store: &Store) -> Vec<(DownloadRow, Arc<CancelSignal>)> {
        let mut guard = lock(&self.inner.0);
        if guard.shutting_down {
            return Vec::new();
        }
        let slots = MAX_CONCURRENT.saturating_sub(guard.workers.len());
        if slots == 0 {
            return Vec::new();
        }
        let eligible: Vec<DownloadRow> = store
            .list_downloads()
            .into_iter()
            .filter(|r| !guard.workers.contains_key(&r.id))
            .collect();
        let ids = next_to_start(&eligible, slots);
        let mut started = Vec::with_capacity(ids.len());
        for id in ids {
            let Some(row) = eligible.iter().find(|r| r.id == id) else {
                continue;
            };
            if store
                .update_download_state(&id, DownloadState::Running, row.done, row.size, None)
                .is_err()
            {
                continue;
            }
            let cancel = Arc::new(CancelSignal::new());
            guard.live.insert(
                id.clone(),
                LiveStats {
                    done: row.done,
                    size: row.size,
                    speed: 0,
                    seconds_left: None,
                    last_bytes: row.done,
                    last_at: Instant::now(),
                },
            );
            guard.workers.insert(
                id,
                WorkerEntry {
                    cancel: Arc::clone(&cancel),
                    join: None,
                    resume_on_stop: false,
                },
            );
            started.push((row.clone(), cancel));
        }
        if !started.is_empty() {
            self.inner.1.notify_all();
        }
        started
    }

    /// Starts queued downloads up to `MAX_CONCURRENT`.
    pub fn schedule(&self, app: &AppHandle) {
        let state = app.state::<State>();
        let started = self.claim_to_start(&state.store);
        for (row, cancel) in started {
            let id = row.id;
            if cancel.reason().is_none() {
                self.emit_change(
                    app,
                    DownloadProgress {
                        id: id.clone(),
                        state: DownloadState::Running,
                        done: row.done,
                        size: row.size,
                        speed: 0,
                        seconds_left: None,
                        error: None,
                    },
                );
            }
            let app_clone = app.clone();
            let worker_id = id.clone();
            let handle = thread::spawn(move || run_worker(app_clone, worker_id, cancel));
            let mut guard = lock(&self.inner.0);
            if let Some(entry) = guard.workers.get_mut(&id) {
                entry.join = Some(handle);
            }
            self.inner.1.notify_all();
        }
        if !lock(&self.inner.0).workers.is_empty() {
            self.ensure_reporter(app);
        }
    }

    fn pause_in_store(&self, store: &Store, ids: &[String]) -> Vec<DownloadProgress> {
        let mut guard = lock(&self.inner.0);
        let mut changed = Vec::new();
        for id in ids {
            let Some(row) = store.get_download(id) else {
                continue;
            };
            match row.state {
                DownloadState::Running | DownloadState::Queued => {
                    let (done, size) = match guard.live.remove(id) {
                        Some(live) => (live.done, live.size),
                        None => (row.done, row.size),
                    };
                    if let Some(entry) = guard.workers.get_mut(id) {
                        entry.resume_on_stop = false;
                        entry.cancel.stop(StopReason::Pause);
                    }
                    let _ =
                        store.update_download_state(id, DownloadState::Paused, done, size, None);
                    changed.push(DownloadProgress {
                        id: id.clone(),
                        state: DownloadState::Paused,
                        done,
                        size,
                        speed: 0,
                        seconds_left: None,
                        error: None,
                    });
                }
                _ => {}
            }
        }
        changed
    }

    pub fn pause_ids(&self, app: &AppHandle, ids: &[String]) {
        let state = app.state::<State>();
        let changed = self.pause_in_store(&state.store, ids);
        for p in changed {
            self.emit_change(app, p);
        }
    }

    pub fn pause_all(&self, app: &AppHandle) {
        let state = app.state::<State>();
        let ids: Vec<String> = state
            .store
            .list_downloads()
            .into_iter()
            .filter(|r| matches!(r.state, DownloadState::Queued | DownloadState::Running))
            .map(|r| r.id)
            .collect();
        self.pause_ids(app, &ids);
    }

    fn resume_in_store(&self, store: &Store, ids: &[String]) -> Vec<DownloadProgress> {
        let mut guard = lock(&self.inner.0);
        let mut changed = Vec::new();
        for id in ids {
            let Some(row) = store.get_download(id) else {
                continue;
            };
            if matches!(row.state, DownloadState::Paused | DownloadState::Failed) {
                if let Some(entry) = guard.workers.get_mut(id) {
                    entry.resume_on_stop = true;
                }
                let _ = store.update_download_state(
                    id,
                    DownloadState::Queued,
                    row.done,
                    row.size,
                    None,
                );
                changed.push(DownloadProgress {
                    id: id.clone(),
                    state: DownloadState::Queued,
                    done: row.done,
                    size: row.size,
                    speed: 0,
                    seconds_left: None,
                    error: None,
                });
            }
        }
        changed
    }

    pub fn resume_ids(&self, app: &AppHandle, ids: &[String]) {
        let state = app.state::<State>();
        let changed = self.resume_in_store(&state.store, ids);
        for p in changed {
            self.emit_change(app, p);
        }
        self.schedule(app);
    }

    pub fn resume_all(&self, app: &AppHandle) {
        let state = app.state::<State>();
        let ids: Vec<String> = state
            .store
            .list_downloads()
            .into_iter()
            .filter(|r| r.state == DownloadState::Paused)
            .map(|r| r.id)
            .collect();
        self.resume_ids(app, &ids);
    }

    /// Cleans up a finished worker, updates DB state, and returns `(progress_to_emit, notify_done, should_schedule)`.
    fn finish_worker(
        &self,
        store: &Store,
        id: &str,
        final_path: &Path,
        cancel: &CancelSignal,
        outcome: TransferOutcome,
    ) -> (Option<DownloadProgress>, bool, bool) {
        let removed = matches!(
            outcome,
            TransferOutcome::Stopped {
                reason: StopReason::Remove,
                ..
            }
        ) || cancel.reason() == Some(StopReason::Remove);

        if removed {
            let _ = fs::remove_file(part_path(final_path));
            let mut guard = lock(&self.inner.0);
            guard.workers.remove(id);
            guard.live.remove(id);
            guard.last_emitted.remove(id);
            self.inner.1.notify_all();
            return (None, false, !guard.shutting_down);
        }

        let mut guard = lock(&self.inner.0);
        let entry = guard.workers.remove(id);
        guard.live.remove(id);
        self.inner.1.notify_all();
        let resume_on_stop = entry.as_ref().is_some_and(|e| e.resume_on_stop);
        let cancel_reason = cancel.reason();

        if guard.shutting_down
            || cancel_reason == Some(StopReason::Shutdown)
            || matches!(
                outcome,
                TransferOutcome::Stopped {
                    reason: StopReason::Shutdown,
                    ..
                }
            )
        {
            match outcome {
                TransferOutcome::Done { total } => {
                    let _ = store.update_download_state(
                        id,
                        DownloadState::Done,
                        total,
                        Some(total),
                        None,
                    );
                }
                TransferOutcome::Stopped { done, total, .. }
                | TransferOutcome::Failed { done, total, .. } => {
                    let _ = store.update_download_progress(id, done, total);
                }
            }
            return (None, false, false);
        }

        match outcome {
            TransferOutcome::Done { total } => {
                let _ =
                    store.update_download_state(id, DownloadState::Done, total, Some(total), None);
                let progress = DownloadProgress {
                    id: id.to_string(),
                    state: DownloadState::Done,
                    done: total,
                    size: Some(total),
                    speed: 0,
                    seconds_left: None,
                    error: None,
                };
                (Some(progress), true, true)
            }
            TransferOutcome::Stopped { done, total, .. } => {
                let next_state = if resume_on_stop {
                    DownloadState::Queued
                } else {
                    DownloadState::Paused
                };
                let _ = store.update_download_state(id, next_state, done, total, None);
                let progress = DownloadProgress {
                    id: id.to_string(),
                    state: next_state,
                    done,
                    size: total,
                    speed: 0,
                    seconds_left: None,
                    error: None,
                };
                (Some(progress), false, true)
            }
            TransferOutcome::Failed {
                message,
                done,
                total,
            } => {
                if cancel_reason == Some(StopReason::Pause) {
                    let next_state = if resume_on_stop {
                        DownloadState::Queued
                    } else {
                        DownloadState::Paused
                    };
                    let _ = store.update_download_state(id, next_state, done, total, None);
                    let progress = DownloadProgress {
                        id: id.to_string(),
                        state: next_state,
                        done,
                        size: total,
                        speed: 0,
                        seconds_left: None,
                        error: None,
                    };
                    return (Some(progress), false, true);
                }
                let _ = store.update_download_state(
                    id,
                    DownloadState::Failed,
                    done,
                    total,
                    Some(&message),
                );
                let progress = DownloadProgress {
                    id: id.to_string(),
                    state: DownloadState::Failed,
                    done,
                    size: total,
                    speed: 0,
                    seconds_left: None,
                    error: Some(message),
                };
                (Some(progress), false, true)
            }
        }
    }

    /// Stops all active transfers cleanly on app quit while keeping `.part` files and DB states.
    pub fn shutdown_all(&self) {
        let handles: Vec<JoinHandle<()>> = {
            let mut guard = lock(&self.inner.0);
            guard.shutting_down = true;
            let mut joins = Vec::new();
            for entry in guard.workers.values_mut() {
                entry.cancel.stop(StopReason::Shutdown);
                if let Some(j) = entry.join.take() {
                    joins.push(j);
                }
            }
            self.inner.1.notify_all();
            joins
        };

        let deadline = Instant::now() + SHUTDOWN_WAIT;
        for handle in handles {
            while !handle.is_finished() && Instant::now() < deadline {
                thread::sleep(Duration::from_millis(20));
            }
            if handle.is_finished() {
                let _ = handle.join();
            }
        }
    }

    fn snapshot_item(&self, row: DownloadRow) -> DownloadItem {
        let live = lock(&self.inner.0)
            .live
            .get(&row.id)
            .map(|l| (l.done, l.size, l.speed, l.seconds_left));
        let (state, done, size, speed, seconds_left, error) = match live {
            Some((d, sz, sp, eta)) => (DownloadState::Running, d, sz, sp, eta, None),
            None => (row.state, row.done, row.size, 0, None, row.error),
        };
        let name = file_name(Path::new(&row.file_path));
        DownloadItem {
            id: row.id,
            title: row.title,
            video_id: row.video_id,
            season: row.season,
            episode: row.episode,
            episode_name: row.episode_name,
            source: row.source,
            file_path: row.file_path,
            file_name: name,
            size,
            done,
            state,
            error,
            added_at: row.added_at,
            speed,
            seconds_left,
        }
    }
}

/// Total progress across active (`Queued` or `Running`) rows with a known non-zero size.
pub fn overall_progress(
    rows: impl IntoIterator<Item = (DownloadState, u64, Option<u64>)>,
) -> OverallProgress {
    let mut any_active = false;
    let mut done: u128 = 0;
    let mut total: u128 = 0;
    for (state, row_done, row_size) in rows {
        if !matches!(state, DownloadState::Queued | DownloadState::Running) {
            continue;
        }
        any_active = true;
        if let Some(size) = row_size.filter(|&s| s > 0) {
            done += u128::from(row_done.min(size));
            total += u128::from(size);
        }
    }
    if !any_active {
        return OverallProgress::Idle;
    }
    match (done * 100).checked_div(total) {
        Some(percent) => OverallProgress::Percent(percent.min(100) as u8),
        None => OverallProgress::Indeterminate,
    }
}

fn smoothed_speed(prev: u64, instant_bps: u64) -> u64 {
    if prev == 0 {
        instant_bps
    } else {
        ((prev as f64 * 0.6) + (instant_bps as f64 * 0.4)).floor() as u64
    }
}

fn reporter_loop(shared: Arc<(Mutex<ManagerInner>, Condvar)>, app: AppHandle) {
    loop {
        let changed = {
            let (lock_inner, cvar) = &*shared;
            let guard = lock(lock_inner);
            let (mut guard, _) = cvar
                .wait_timeout(guard, REPORT_INTERVAL)
                .unwrap_or_else(|e| e.into_inner());

            if guard.workers.is_empty() || guard.shutting_down {
                guard.reporter_running = false;
                return;
            }

            let now_inst = Instant::now();
            let mut updates = Vec::new();
            let ids: Vec<String> = guard.workers.keys().cloned().collect();
            for id in ids {
                let Some(live) = guard.live.get_mut(&id) else {
                    continue;
                };
                let elapsed = now_inst.duration_since(live.last_at).as_secs_f64();
                if elapsed >= 0.25 {
                    let delta = live.done.saturating_sub(live.last_bytes);
                    let instant_bps = (delta as f64 / elapsed).round() as u64;
                    live.speed = if delta == 0 {
                        0
                    } else {
                        smoothed_speed(live.speed, instant_bps)
                    };
                    live.last_bytes = live.done;
                    live.last_at = now_inst;
                }
                live.seconds_left = if live.speed > 0 {
                    live.size
                        .filter(|&total| total > live.done)
                        .map(|total| (total - live.done).div_ceil(live.speed))
                } else {
                    None
                };

                let progress = DownloadProgress {
                    id: id.clone(),
                    state: DownloadState::Running,
                    done: live.done,
                    size: live.size,
                    speed: live.speed,
                    seconds_left: live.seconds_left,
                    error: None,
                };
                if guard.last_emitted.get(&id) != Some(&progress) {
                    guard.last_emitted.insert(id, progress.clone());
                    updates.push(progress);
                }
            }
            updates
        };

        if !changed.is_empty() {
            app.state::<State>().downloads.emit_downloads(&app, changed);
        }
    }
}

/// Called once at app startup: turns previously running downloads into queued and starts them if any.
pub fn on_startup(app: &AppHandle) {
    let state = app.state::<State>();
    let _ = state.store.requeue_running_downloads();
    let has_queued = state
        .store
        .list_downloads()
        .iter()
        .any(|r| r.state == DownloadState::Queued);
    if has_queued {
        state.downloads.schedule(app);
    }
}

pub fn download_folder(app: &AppHandle, state: &State) -> Result<PathBuf, String> {
    if let Some(custom) = state
        .store
        .get_pref("downloadFolder")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
    {
        return Ok(PathBuf::from(custom));
    }
    if let Ok(videos) = app.path().video_dir() {
        return Ok(videos.join("Velocine"));
    }
    app.path()
        .app_local_data_dir()
        .map(|d| d.join("Downloads"))
        .map_err(|_| "Could not find a folder to save downloads.".to_string())
}

enum TransferOutcome {
    Done {
        total: u64,
    },
    Stopped {
        reason: StopReason,
        done: u64,
        total: Option<u64>,
    },
    Failed {
        message: String,
        done: u64,
        total: Option<u64>,
    },
}

fn run_worker(app: AppHandle, id: String, cancel: Arc<CancelSignal>) {
    let state = app.state::<State>();
    let Some(mut row) = state.store.get_download(&id) else {
        cleanup_worker(&state.downloads, &id);
        state.downloads.schedule(&app);
        return;
    };

    // Its own folder, not today's setting: choosing another folder must not break what is already queued.
    let mut final_path = PathBuf::from(&row.file_path);
    let folder = final_path
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_default();

    let outcome = if let Some(reason) = cancel.reason() {
        TransferOutcome::Stopped {
            reason,
            done: row.done,
            total: row.size,
        }
    } else {
        // Only a size the server gave. The size in a source's name can be that of a whole season.
        let space_err = row.size.and_then(|needed_total| {
            let remaining = needed_total.saturating_sub(row.done);
            check_free_space(remaining, free_space(&folder)).err()
        });
        if let Some(message) = space_err {
            TransferOutcome::Failed {
                message,
                done: row.done,
                total: row.size,
            }
        } else {
            if row.source.info_hash.is_some() {
                crate::stream_server::ensure(&state);
            }
            match streams::resolve_playable(&row.source, &state.server()) {
                Err(message) => match cancel.reason() {
                    Some(reason) => TransferOutcome::Stopped {
                        reason,
                        done: row.done,
                        total: row.size,
                    },
                    None => TransferOutcome::Failed {
                        message,
                        done: row.done,
                        total: row.size,
                    },
                },
                Ok((playable, _)) => {
                    let can_refine_ext = row.done == 0 && ext_from_source(&row.source).is_none();
                    let mut last_db_save = Instant::now();

                    let reserved_paths = || {
                        state
                            .store
                            .list_downloads()
                            .into_iter()
                            .filter(|r| r.id != id)
                            .map(|r| PathBuf::from(r.file_path))
                            .collect::<HashSet<_>>()
                    };

                    let mut on_path_change = |new_path: &Path| {
                        let text = new_path.to_string_lossy().into_owned();
                        state.store.update_download_path(&id, &text)?;
                        row.file_path = text;
                        Ok(())
                    };

                    let mut on_progress = |done: u64, total: Option<u64>| {
                        {
                            let mut guard = lock(&state.downloads.inner.0);
                            if let Some(live) = guard.live.get_mut(&id) {
                                live.done = done;
                                live.size = total;
                            }
                        }
                        if cancel.reason().is_none() && last_db_save.elapsed() >= DB_SAVE_INTERVAL {
                            let _ = state.store.update_download_progress(&id, done, total);
                            last_db_save = Instant::now();
                        }
                    };

                    let space_check =
                        |dir: &Path, needed: u64| check_free_space(needed, free_space(dir));

                    transfer_file(
                        &playable.url,
                        &playable.headers,
                        &mut final_path,
                        row.size,
                        &folder,
                        &state.downloads.path_lock,
                        &reserved_paths,
                        can_refine_ext,
                        &cancel,
                        &retry_delay,
                        &space_check,
                        &mut on_path_change,
                        &mut on_progress,
                    )
                }
            }
        }
    };

    let (emit, notify, should_schedule) =
        state
            .downloads
            .finish_worker(&state.store, &id, &final_path, &cancel, outcome);

    if let Some(progress) = emit {
        state.downloads.emit_change(&app, progress);
    }
    if notify {
        notify_finished(&app, &row);
    }
    if should_schedule {
        state.downloads.schedule(&app);
    }
}

fn cleanup_worker(mgr: &DownloadManager, id: &str) {
    let mut guard = lock(&mgr.inner.0);
    guard.workers.remove(id);
    guard.live.remove(id);
    mgr.inner.1.notify_all();
}

fn notify_finished(app: &AppHandle, row: &DownloadRow) {
    let should_notify = match app.get_webview_window("main") {
        Some(window) => {
            let visible = window.is_visible().unwrap_or(false);
            let focused = window.is_focused().unwrap_or(false);
            !visible || !focused
        }
        None => true,
    };
    if !should_notify {
        return;
    }
    let _ = app
        .notification()
        .builder()
        .title("Download complete")
        .body(notification_body(row))
        .show();
}

#[allow(clippy::too_many_arguments)]
fn transfer_file(
    url: &str,
    headers: &BTreeMap<String, String>,
    final_path: &mut PathBuf,
    mut known_size: Option<u64>,
    folder: &Path,
    path_lock: &Mutex<()>,
    reserved_paths: &dyn Fn() -> HashSet<PathBuf>,
    mut can_refine_ext: bool,
    cancel: &CancelSignal,
    retry_wait: &dyn Fn(u32) -> Duration,
    space_check: &dyn Fn(&Path, u64) -> Result<(), String>,
    on_path_change: &mut dyn FnMut(&Path) -> Result<(), String>,
    on_progress: &mut dyn FnMut(u64, Option<u64>),
) -> TransferOutcome {
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return TransferOutcome::Failed {
            message: "This download address is not supported.".to_string(),
            done: 0,
            total: known_size,
        };
    }

    if !is_within_folder(folder, final_path) {
        return TransferOutcome::Failed {
            message: "Download path is outside the download folder.".to_string(),
            done: 0,
            total: known_size,
        };
    }

    if let Some(parent) = final_path.parent()
        && let Err(e) = fs::create_dir_all(parent)
    {
        return TransferOutcome::Failed {
            message: format!("Could not create the download folder ({e})."),
            done: 0,
            total: known_size,
        };
    }

    let mut retries = 0u32;

    loop {
        let mut part = part_path(final_path);
        let existing_bytes = fs::metadata(&part).map(|m| m.len()).unwrap_or(0);

        if let Some(reason) = cancel.reason() {
            return TransferOutcome::Stopped {
                reason,
                done: existing_bytes,
                total: known_size,
            };
        }

        let resp = match http::download_get(url, headers, existing_bytes) {
            Ok(r) => r,
            Err(err) => {
                if let Some(reason) = cancel.reason() {
                    return TransferOutcome::Stopped {
                        reason,
                        done: existing_bytes,
                        total: known_size,
                    };
                }
                if err.retryable && retries < MAX_RETRIES {
                    retries += 1;
                    if let Some(reason) = cancel.wait_timeout(retry_wait(retries)) {
                        return TransferOutcome::Stopped {
                            reason,
                            done: existing_bytes,
                            total: known_size,
                        };
                    }
                    continue;
                }
                return TransferOutcome::Failed {
                    message: format!("Could not download this video ({}).", err.message),
                    done: existing_bytes,
                    total: known_size,
                };
            }
        };

        if let Some(reason) = cancel.reason() {
            return TransferOutcome::Stopped {
                reason,
                done: existing_bytes,
                total: known_size,
            };
        }

        let status = resp.status().as_u16();
        let content_length = resp
            .headers()
            .get("content-length")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.trim().parse::<u64>().ok());
        let content_range = resp
            .headers()
            .get("content-range")
            .and_then(|v| v.to_str().ok())
            .map(String::from);
        let content_type = resp
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .map(String::from);

        if can_refine_ext && existing_bytes == 0 && matches!(status, 200 | 206) {
            can_refine_ext = false;
            if let Some(ext) = content_type.as_deref().and_then(ext_from_content_type) {
                let current_ext = final_path
                    .extension()
                    .map(|e| e.to_string_lossy().to_ascii_lowercase());
                if current_ext.as_deref() != Some(ext) {
                    let _path_guard = lock(path_lock);
                    let reserved = reserved_paths();
                    let candidate = unique_path(&final_path.with_extension(ext), &reserved);
                    if is_within_folder(folder, &candidate) && on_path_change(&candidate).is_ok() {
                        *final_path = candidate;
                        part = part_path(final_path);
                    }
                }
            }
        }

        let (start_offset, truncate) = match resume_decision(
            status,
            existing_bytes,
            content_length,
            content_range.as_deref(),
            known_size,
        ) {
            // The file on the server changed, so the saved part belongs to another file.
            ResumeAction::Continue {
                total: Some(total), ..
            } if known_size.is_some_and(|k| k != total) => {
                if let Err(e) = fs::remove_file(&part) {
                    return TransferOutcome::Failed {
                        message: format!("Could not start the download again ({e})."),
                        done: existing_bytes,
                        total: known_size,
                    };
                }
                known_size = Some(total);
                continue;
            }
            ResumeAction::Continue { start, total } => {
                known_size = total.or(known_size);
                (start, false)
            }
            ResumeAction::Restart { total } => {
                known_size = total;
                (0, true)
            }
            ResumeAction::Finish { total } => {
                if let Some(reason) = cancel.reason() {
                    return TransferOutcome::Stopped {
                        reason,
                        done: existing_bytes,
                        total: Some(total),
                    };
                }
                if existing_bytes != total {
                    return TransferOutcome::Failed {
                        message: "Downloaded file size did not match what the server reported."
                            .to_string(),
                        done: existing_bytes,
                        total: Some(total),
                    };
                }
                return finalize_part(
                    &part,
                    final_path,
                    folder,
                    path_lock,
                    reserved_paths,
                    cancel,
                    total,
                    on_path_change,
                );
            }
            ResumeAction::Fail { retryable, message } => {
                if retryable && retries < MAX_RETRIES {
                    retries += 1;
                    if let Some(reason) = cancel.wait_timeout(retry_wait(retries)) {
                        return TransferOutcome::Stopped {
                            reason,
                            done: existing_bytes,
                            total: known_size,
                        };
                    }
                    continue;
                }
                return TransferOutcome::Failed {
                    message,
                    done: existing_bytes,
                    total: known_size,
                };
            }
        };

        if let Some(total) = known_size {
            let remaining = total.saturating_sub(start_offset);
            if let Err(message) = space_check(folder, remaining) {
                return TransferOutcome::Failed {
                    message,
                    done: start_offset,
                    total: known_size,
                };
            }
        }

        let mut file = match open_part_file(&part, start_offset, truncate) {
            Ok(f) => f,
            Err(e) => {
                let message = if is_disk_full(&e) {
                    "Not enough disk space to save this video.".to_string()
                } else {
                    format!("Could not open the download file ({e}).")
                };
                return TransferOutcome::Failed {
                    message,
                    done: start_offset,
                    total: known_size,
                };
            }
        };

        let mut done = start_offset;
        on_progress(done, known_size);

        let mut body = resp.into_body();
        let mut reader = body.as_reader();
        let mut buf = [0u8; READ_CHUNK];
        let mut read_error = false;
        let mut write_failure: Option<String> = None;

        loop {
            if let Some(reason) = cancel.reason() {
                let _ = file.flush();
                drop(file);
                return TransferOutcome::Stopped {
                    reason,
                    done,
                    total: known_size,
                };
            }

            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    if let Err(e) = file.write_all(&buf[..n]) {
                        write_failure = Some(if is_disk_full(&e) {
                            "Not enough disk space to save this video.".to_string()
                        } else {
                            format!("Could not write to disk ({e}).")
                        });
                        break;
                    }
                    done += n as u64;
                    on_progress(done, known_size);
                }
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) => {
                    if let Some(reason) = cancel.reason() {
                        let _ = file.flush();
                        drop(file);
                        return TransferOutcome::Stopped {
                            reason,
                            done,
                            total: known_size,
                        };
                    }
                    read_error = true;
                    break;
                }
            }
        }

        if let Err(e) = file.flush()
            && write_failure.is_none()
        {
            write_failure = Some(if is_disk_full(&e) {
                "Not enough disk space to save this video.".to_string()
            } else {
                format!("Could not write to disk ({e}).")
            });
        }
        drop(file);

        if let Some(message) = write_failure {
            return TransferOutcome::Failed {
                message,
                done,
                total: known_size,
            };
        }

        // Only give up when nothing arrives any more, however often the connection drops.
        if done > start_offset {
            retries = 0;
        }
        let short_read = known_size.is_some_and(|total| done < total);
        if read_error || short_read {
            if retries < MAX_RETRIES {
                retries += 1;
                if let Some(reason) = cancel.wait_timeout(retry_wait(retries)) {
                    return TransferOutcome::Stopped {
                        reason,
                        done,
                        total: known_size,
                    };
                }
                continue;
            }
            return TransferOutcome::Failed {
                message: "Connection dropped before the download finished.".to_string(),
                done,
                total: known_size,
            };
        }

        if let Some(total) = known_size
            && done != total
        {
            return TransferOutcome::Failed {
                message: "Downloaded file size did not match what the server reported.".to_string(),
                done,
                total: Some(total),
            };
        }

        if known_size.is_none() && done == 0 {
            return TransferOutcome::Failed {
                message: "The server sent an empty file.".to_string(),
                done: 0,
                total: None,
            };
        }

        if let Some(reason) = cancel.reason() {
            return TransferOutcome::Stopped {
                reason,
                done,
                total: known_size,
            };
        }

        return finalize_part(
            &part,
            final_path,
            folder,
            path_lock,
            reserved_paths,
            cancel,
            done,
            on_path_change,
        );
    }
}

fn open_part_file(part: &Path, start_offset: u64, truncate: bool) -> io::Result<fs::File> {
    if truncate || start_offset == 0 {
        OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(part)
    } else {
        let mut f = OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(part)?;
        f.set_len(start_offset)?;
        f.seek(SeekFrom::Start(start_offset))?;
        Ok(f)
    }
}

#[allow(clippy::too_many_arguments)]
fn finalize_part(
    part: &Path,
    final_path: &mut PathBuf,
    folder: &Path,
    path_lock: &Mutex<()>,
    reserved_paths: &dyn Fn() -> HashSet<PathBuf>,
    cancel: &CancelSignal,
    total: u64,
    on_path_change: &mut dyn FnMut(&Path) -> Result<(), String>,
) -> TransferOutcome {
    let _path_guard = lock(path_lock);
    if let Some(reason) = cancel.reason() {
        return TransferOutcome::Stopped {
            reason,
            done: total,
            total: Some(total),
        };
    }
    // A name taken in the meantime is never overwritten: the next free one is used.
    let reserved = reserved_paths();
    let target = if reserved.contains(final_path) || final_path.symlink_metadata().is_ok() {
        unique_path(final_path, &reserved)
    } else {
        final_path.clone()
    };
    if !is_within_folder(folder, &target) {
        return TransferOutcome::Failed {
            message: "Download path is outside the download folder.".to_string(),
            done: total,
            total: Some(total),
        };
    }

    if let Err(e) = fs::rename(part, &target) {
        return TransferOutcome::Failed {
            message: format!("Could not finish saving the file ({e})."),
            done: total,
            total: Some(total),
        };
    }
    if target != *final_path {
        let _ = on_path_change(&target);
        *final_path = target;
    }
    TransferOutcome::Done { total }
}

fn is_disk_full(err: &io::Error) -> bool {
    if err.kind() == io::ErrorKind::StorageFull {
        return true;
    }
    #[cfg(windows)]
    if matches!(err.raw_os_error(), Some(39 | 112)) {
        return true;
    }
    #[cfg(unix)]
    if err.raw_os_error() == Some(28) {
        return true;
    }
    false
}

/// Available disk space in bytes for the volume containing `path`.
#[cfg(windows)]
pub fn free_space(path: &Path) -> Option<u64> {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetDiskFreeSpaceExW(
            directory_name: *const u16,
            free_bytes_available: *mut u64,
            total_bytes: *mut u64,
            total_free_bytes: *mut u64,
        ) -> i32;
    }
    let dir = existing_ancestor(path)?;
    let wide: Vec<u16> = dir
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let mut avail = 0u64;
    // SAFETY: `wide` is a valid null-terminated UTF-16 path and `avail` is a valid out pointer.
    let ok = unsafe {
        GetDiskFreeSpaceExW(
            wide.as_ptr(),
            &mut avail,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    (ok != 0).then_some(avail)
}

#[cfg(not(windows))]
pub fn free_space(path: &Path) -> Option<u64> {
    let dir = existing_ancestor(path)?;
    let out = std::process::Command::new("df")
        .arg("-k")
        .arg(dir)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let line = text.lines().nth(1)?;
    let kb: u64 = line.split_whitespace().nth(3)?.parse().ok()?;
    kb.checked_mul(1024)
}

fn folder_used_bytes(folder: &Path) -> u64 {
    walk_bytes(folder, 0)
}

fn walk_bytes(dir: &Path, depth: usize) -> u64 {
    if depth > 4 {
        return 0;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    let mut total = 0u64;
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_dir() {
            total = total.saturating_add(walk_bytes(&entry.path(), depth + 1));
        } else if ft.is_file()
            && let Ok(meta) = entry.metadata()
        {
            total = total.saturating_add(meta.len());
        }
    }
    total
}

fn enqueue_one(
    app: &AppHandle,
    state: &State,
    title: MetaItem,
    video: Option<Video>,
    source: StreamItem,
    reserved: &mut HashSet<PathBuf>,
) -> Result<DownloadItem, String> {
    if !source.playable() {
        return Err("This source can't be downloaded.".to_string());
    }
    let folder = download_folder(app, state)?;
    let ext = ext_from_source(&source);
    let (video_id, season, episode, episode_name) = match video {
        Some(v) => (v.id, Some(v.season), Some(v.episode), v.title),
        None => (title.id.clone(), None, None, None),
    };
    let path = target_path(&folder, &title, season, episode, ext, reserved)?;
    reserved.insert(path.clone());

    let row = DownloadRow {
        id: state.downloads.next_id(),
        title,
        video_id,
        season,
        episode,
        episode_name,
        source,
        file_path: path.to_string_lossy().into_owned(),
        size: None,
        done: 0,
        state: DownloadState::Queued,
        error: None,
        added_at: now(),
    };
    state.store.insert_download(&row)?;
    state.downloads.emit_change(
        app,
        DownloadProgress {
            id: row.id.clone(),
            state: DownloadState::Queued,
            done: 0,
            size: None,
            speed: 0,
            seconds_left: None,
            error: None,
        },
    );
    Ok(state.downloads.snapshot_item(row))
}

#[tauri::command]
pub async fn download_add(
    app: AppHandle,
    title: MetaItem,
    video: Option<Video>,
    source: StreamItem,
) -> Result<DownloadItem, String> {
    work(app, move |app, s| {
        let _path_guard = lock(&s.downloads.path_lock);
        let mut reserved: HashSet<PathBuf> = s
            .store
            .list_downloads()
            .into_iter()
            .map(|r| PathBuf::from(r.file_path))
            .collect();
        let item = enqueue_one(app, s, title, video, source, &mut reserved)?;
        drop(_path_guard);
        s.downloads.schedule(app);
        Ok(item)
    })
    .await
}

#[tauri::command]
pub async fn download_season(
    app: AppHandle,
    title: MetaItem,
    season: i32,
) -> Result<SeasonDownloadPlan, String> {
    work(app, move |_, s| {
        let detail = s.meta_detail(&title.kind, &title.id)?;
        let episodes = season_plan::released(&detail, season, now());
        if episodes.is_empty() {
            return Ok(SeasonDownloadPlan {
                picks: Vec::new(),
                missing: Vec::new(),
                have: Vec::new(),
                total_gb: 0.0,
                unknown_sizes: 0,
            });
        }

        let have_ids: HashSet<String> = s
            .store
            .list_downloads()
            .into_iter()
            .filter(|r| {
                r.title.id == title.id
                    && match r.state {
                        DownloadState::Queued | DownloadState::Running | DownloadState::Paused => {
                            true
                        }
                        DownloadState::Done => Path::new(&r.file_path).is_file(),
                        DownloadState::Failed => false,
                    }
            })
            .map(|r| r.video_id)
            .collect();

        let addons = s.addons()?;
        let mut found: Vec<Vec<StreamItem>> = vec![Vec::new(); episodes.len()];
        let todo: Vec<(usize, &Video)> = episodes
            .iter()
            .enumerate()
            .filter(|(_, ep)| !have_ids.contains(&ep.id))
            .collect();

        for batch in todo.chunks(SEASON_LOAD_BATCH) {
            let results: Vec<(usize, Vec<StreamItem>)> = thread::scope(|scope| {
                let jobs: Vec<_> = batch
                    .iter()
                    .map(|&(idx, ep)| {
                        let addons = &addons;
                        let kind = title.kind.as_str();
                        let vid = ep.id.as_str();
                        scope.spawn(move || (idx, streams::load(addons, kind, vid, |_, _| {})))
                    })
                    .collect();
                jobs.into_iter().filter_map(|j| j.join().ok()).collect()
            });
            for (idx, list) in results {
                found[idx] = list;
            }
        }

        let sort_pref = s.store.get_pref("sourceSort");
        let filters = parse_filter_pref(s.store.get_pref("sourceFilters").as_deref());
        let plan = season_plan::make(&episodes, &found, sort_pref.as_deref(), &filters, |vid| {
            have_ids.contains(vid)
        });
        Ok(SeasonDownloadPlan::from_plan(plan))
    })
    .await
}

#[tauri::command]
pub async fn download_season_start(
    app: AppHandle,
    title: MetaItem,
    picks: Vec<Pick>,
) -> Result<Vec<DownloadItem>, String> {
    work(app, move |app, s| {
        let _path_guard = lock(&s.downloads.path_lock);
        let mut reserved: HashSet<PathBuf> = s
            .store
            .list_downloads()
            .into_iter()
            .map(|r| PathBuf::from(r.file_path))
            .collect();
        let mut items = Vec::with_capacity(picks.len());
        for pick in picks {
            let item = enqueue_one(
                app,
                s,
                title.clone(),
                Some(pick.video),
                pick.source,
                &mut reserved,
            )?;
            items.push(item);
        }
        drop(_path_guard);
        s.downloads.schedule(app);
        Ok(items)
    })
    .await
}

#[tauri::command]
pub async fn downloads(app: AppHandle) -> Result<DownloadsResponse, String> {
    work(app, |app, s| {
        let folder = download_folder(app, s)?;
        let rows = s.store.list_downloads();
        let items = rows
            .into_iter()
            .map(|r| s.downloads.snapshot_item(r))
            .collect();
        let summary = DownloadsSummary {
            used_bytes: folder_used_bytes(&folder),
            free_bytes: free_space(&folder),
            folder: folder.to_string_lossy().into_owned(),
        };
        Ok(DownloadsResponse { items, summary })
    })
    .await
}

#[tauri::command]
pub async fn download_pause(app: AppHandle, ids: Vec<String>) -> Result<(), String> {
    work(app, move |app, s| {
        s.downloads.pause_ids(app, &ids);
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn download_resume(app: AppHandle, ids: Vec<String>) -> Result<(), String> {
    work(app, move |app, s| {
        s.downloads.resume_ids(app, &ids);
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn download_remove(
    app: AppHandle,
    ids: Vec<String>,
    delete_file: bool,
) -> Result<(), String> {
    work(app, move |app, s| {
        let mut joins = Vec::new();
        for id in &ids {
            let join = {
                let mut guard = lock(&s.downloads.inner.0);
                guard.last_emitted.remove(id);
                guard.live.remove(id);
                if let Some(entry) = guard.workers.get_mut(id) {
                    entry.cancel.stop(StopReason::Remove);
                    entry.join.take()
                } else {
                    None
                }
            };
            if let Some(j) = join {
                joins.push(j);
            }
        }

        // Wait briefly for stopped workers to release file handles before touching disk.
        let deadline = Instant::now() + SHUTDOWN_WAIT;
        for j in joins {
            while !j.is_finished() && Instant::now() < deadline {
                thread::sleep(Duration::from_millis(20));
            }
            if j.is_finished() {
                let _ = j.join();
            }
        }

        // Read only now: a worker can still have renamed its file.
        let rows: Vec<_> = ids
            .iter()
            .filter_map(|id| s.store.get_download(id))
            .collect();
        s.store.delete_downloads(&ids)?;

        for row in rows {
            let final_path = PathBuf::from(&row.file_path);
            let part = part_path(&final_path);
            if part.is_file() {
                let _ = fs::remove_file(&part);
            }
            if delete_file && row.state == DownloadState::Done && final_path.is_file() {
                local::recycle(&final_path)
                    .map_err(|e| format!("Could not move file to the Recycle Bin ({e})."))?;
            }
        }

        crate::tray::refresh_menu(app);
        s.downloads.sync_progress(app);
        s.downloads.schedule(app);
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn download_clear_done(app: AppHandle) -> Result<(), String> {
    work(app, |app, s| {
        let done_ids: Vec<String> = s
            .store
            .list_downloads()
            .into_iter()
            .filter(|r| r.state == DownloadState::Done)
            .map(|r| r.id)
            .collect();
        s.store.clear_done_downloads()?;
        let mut guard = lock(&s.downloads.inner.0);
        for id in done_ids {
            guard.last_emitted.remove(&id);
        }
        drop(guard);
        crate::tray::refresh_menu(app);
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn download_reveal(app: AppHandle, id: String) -> Result<(), String> {
    work(app, move |_, s| {
        let row = s
            .store
            .get_download(&id)
            .ok_or_else(|| "That download could not be found.".to_string())?;
        let final_path = PathBuf::from(&row.file_path);
        let target = if final_path.is_file() {
            final_path
        } else {
            let part = part_path(&final_path);
            if part.is_file() {
                part
            } else {
                return Err("That downloaded file is no longer on disk.".to_string());
            }
        };
        tauri_plugin_opener::reveal_item_in_dir(target)
            .map_err(|e| format!("Could not show that file ({e})."))
    })
    .await
}

#[tauri::command]
pub async fn download_folder_open(app: AppHandle) -> Result<(), String> {
    work(app, |app, s| {
        let folder = download_folder(app, s)?;
        fs::create_dir_all(&folder)
            .map_err(|e| format!("Could not open the download folder ({e})."))?;
        tauri_plugin_opener::open_path(&folder, None::<&str>)
            .map_err(|e| format!("Could not open the download folder ({e})."))
    })
    .await
}

#[tauri::command]
pub async fn download_folder_choose(app: AppHandle) -> Result<Option<String>, String> {
    work(app, |app, s| {
        let Some(picked) = app.dialog().file().blocking_pick_folder() else {
            return Ok(None);
        };
        let path = picked
            .into_path()
            .map_err(|_| "Could not use that folder.".to_string())?;
        let text = path.to_string_lossy().into_owned();
        s.store.set_pref("downloadFolder", &text)?;
        Ok(Some(text))
    })
    .await
}

#[tauri::command]
pub async fn play_download(app: AppHandle, id: String) -> Result<(), String> {
    work(app, move |app, s| {
        let row = s
            .store
            .get_download(&id)
            .ok_or_else(|| "That download could not be found.".to_string())?;
        if row.state != DownloadState::Done {
            return Err("This video is still downloading.".to_string());
        }
        let target = PathBuf::from(&row.file_path);
        if !target.is_file() {
            return Err("That downloaded file is no longer on disk.".to_string());
        }
        let ticket = s.play_request.next();
        let start_s = s.library().ok().and_then(|list| {
            list.into_iter()
                .find(|i| {
                    i.id == row.title.id
                        && i.video_id.as_deref() == Some(row.video_id.as_str())
                        && i.time_offset > 0.0
                })
                .map(|i| i.time_offset / 1000.0)
        });
        let video = s.cached_video(&row.title.kind, &row.title.id, &row.video_id);
        let media_title =
            player_tools::format_media_title(&row.title.name, video.as_ref(), Some(&row.video_id));
        // With its source, so that "up next" looks for the same kind.
        let session = Session::new(row.title, row.video_id).with_source(row.source);
        let path = target.to_string_lossy().into_owned();
        let kind = PlayingSource::Local(path.clone());
        start_player(
            app,
            s,
            ticket,
            &path,
            start_s,
            &BTreeMap::new(),
            Some(session),
            kind,
            media_title,
            true,
        )
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader};
    use std::net::TcpListener;

    #[test]
    fn dropped_connection_resumes_to_identical_file() {
        // 256 KB deterministic test payload representing a public-domain video transfer.
        let payload: Vec<u8> = (0..(256 * 1024))
            .map(|i| ((i * 31 + 7) % 251) as u8)
            .collect();
        let total_len = payload.len();
        let split_at = total_len / 2;

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind 127.0.0.1");
        let addr = listener.local_addr().expect("local addr");
        let server_data = payload.clone();

        let server = thread::spawn(move || {
            for attempt in 0..2 {
                let (mut stream, _) = listener.accept().expect("accept");
                let mut reader = BufReader::new(stream.try_clone().expect("clone"));
                let mut range_start = 0usize;
                loop {
                    let mut line = String::new();
                    let n = reader.read_line(&mut line).expect("read header");
                    if n == 0 || line == "\r\n" || line == "\n" {
                        break;
                    }
                    let lower = line.to_ascii_lowercase();
                    if let Some(rest) = lower.strip_prefix("range: bytes=")
                        && let Some((start_str, _)) = rest.trim().split_once('-')
                        && let Ok(parsed) = start_str.parse::<usize>()
                    {
                        range_start = parsed;
                    }
                }

                if attempt == 0 {
                    // Send full Content-Length, deliver half the bytes, then drop the socket.
                    let header = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: video/x-matroska\r\nContent-Length: {total_len}\r\nConnection: close\r\n\r\n"
                    );
                    stream.write_all(header.as_bytes()).expect("write header 1");
                    stream
                        .write_all(&server_data[..split_at])
                        .expect("write half");
                    stream.flush().expect("flush half");
                    drop(stream);
                } else {
                    assert_eq!(
                        range_start, split_at,
                        "client should resume at exact dropped byte"
                    );
                    let remaining = &server_data[range_start..];
                    let end = total_len - 1;
                    let header = format!(
                        "HTTP/1.1 206 Partial Content\r\nContent-Type: video/x-matroska\r\nContent-Range: bytes {range_start}-{end}/{total_len}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        remaining.len()
                    );
                    stream.write_all(header.as_bytes()).expect("write header 2");
                    stream.write_all(remaining).expect("write remainder");
                    stream.flush().expect("flush remainder");
                    drop(stream);
                }
            }
        });

        let dir = tempfile::tempdir().expect("tempdir");
        let mut final_path = dir.path().join("Nosferatu (1922).mp4");
        let cancel = CancelSignal::new();
        let url = format!("http://{addr}/nosferatu");
        let headers = BTreeMap::new();
        let reserved = HashSet::new();
        let path_lock = Mutex::new(());
        let reserved_paths = || reserved.clone();
        let fast_wait = |_: u32| Duration::from_millis(10);
        let always_space = |_: &Path, _: u64| Ok(());
        let mut renamed_to = None;
        let mut on_path = |p: &Path| {
            renamed_to = Some(p.to_path_buf());
            Ok(())
        };
        let mut max_done = 0u64;
        let mut on_progress = |done: u64, _: Option<u64>| {
            max_done = max_done.max(done);
        };

        let outcome = transfer_file(
            &url,
            &headers,
            &mut final_path,
            None,
            dir.path(),
            &path_lock,
            &reserved_paths,
            true,
            &cancel,
            &fast_wait,
            &always_space,
            &mut on_path,
            &mut on_progress,
        );

        server.join().expect("server thread");

        match outcome {
            TransferOutcome::Done { total } => assert_eq!(total, total_len as u64),
            TransferOutcome::Failed { message, .. } => panic!("transfer failed: {message}"),
            TransferOutcome::Stopped { .. } => panic!("transfer unexpectedly stopped"),
        }

        // Content-Type video/x-matroska should have refined .mp4 -> .mkv.
        assert_eq!(final_path, dir.path().join("Nosferatu (1922).mkv"));
        assert_eq!(renamed_to.as_deref(), Some(final_path.as_path()));
        assert!(
            !part_path(&final_path).exists(),
            ".part file should be renamed away"
        );
        let written = fs::read(&final_path).expect("read finished file");
        assert_eq!(
            written, payload,
            "resumed file must be byte-for-byte identical"
        );
        assert_eq!(max_done, total_len as u64);
    }

    /// Serves `payload` with ranges, at most `slice` bytes per connection, then drops it.
    fn serve(payload: Vec<u8>, slice: usize) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind 127.0.0.1");
        let url = format!(
            "http://{}/video.mkv",
            listener.local_addr().expect("local addr")
        );
        thread::spawn(move || {
            for stream in listener.incoming() {
                let mut stream = stream.expect("accept");
                let start = BufReader::new(stream.try_clone().expect("clone"))
                    .lines()
                    .map_while(Result::ok)
                    .take_while(|l| !l.is_empty())
                    .find_map(|l| {
                        l.to_ascii_lowercase()
                            .strip_prefix("range: bytes=")?
                            .trim_end_matches('-')
                            .parse()
                            .ok()
                    })
                    .unwrap_or(0usize);
                let (total, left) = (payload.len(), payload.len() - start);
                let status = if start == 0 {
                    "200 OK".to_string()
                } else {
                    format!(
                        "206 Partial Content\r\nContent-Range: bytes {start}-{}/{total}",
                        total - 1
                    )
                };
                let _ = write!(
                    stream,
                    "HTTP/1.1 {status}\r\nContent-Length: {left}\r\nConnection: close\r\n\r\n"
                );
                let _ = stream.write_all(&payload[start..start + left.min(slice)]);
            }
        });
        url
    }

    fn fetch(url: &str, dir: &Path, known_size: Option<u64>) -> Vec<u8> {
        let mut path = dir.join("Nosferatu (1922).mkv");
        let path_lock = Mutex::new(());
        let reserved_paths = || HashSet::new();
        let outcome = transfer_file(
            url,
            &BTreeMap::new(),
            &mut path,
            known_size,
            dir,
            &path_lock,
            &reserved_paths,
            false,
            &CancelSignal::new(),
            &|_| Duration::from_millis(1),
            &|_, _| Ok(()),
            &mut |_| Ok(()),
            &mut |_, _| {},
        );
        assert!(matches!(outcome, TransferOutcome::Done { .. }));
        fs::read(&path).expect("read finished file")
    }

    #[test]
    fn survives_more_drops_than_retries_while_bytes_arrive() {
        let payload: Vec<u8> = (0..100_000u32).map(|i| (i % 251) as u8).collect();
        let dir = tempfile::tempdir().expect("tempdir");
        assert_eq!(
            fetch(&serve(payload.clone(), 7_000), dir.path(), None),
            payload
        );
    }

    #[test]
    fn starts_again_when_the_file_on_the_server_changed() {
        let payload: Vec<u8> = (0..50_000u32).map(|i| (i % 251) as u8).collect();
        let dir = tempfile::tempdir().expect("tempdir");
        fs::write(dir.path().join("Nosferatu (1922).mkv.part"), [9u8; 1_000]).expect("old part");
        assert_eq!(
            fetch(
                &serve(payload.clone(), usize::MAX),
                dir.path(),
                Some(40_000)
            ),
            payload
        );
    }

    fn test_row(id: &str, path: &Path, state: DownloadState) -> DownloadRow {
        DownloadRow {
            id: id.into(),
            title: MetaItem::default(),
            video_id: id.into(),
            season: None,
            episode: None,
            episode_name: None,
            source: serde_json::from_value(serde_json::json!({"addonName": "test"}))
                .expect("source"),
            file_path: path.to_string_lossy().into_owned(),
            size: None,
            done: 0,
            state,
            error: None,
            added_at: 0,
        }
    }

    #[test]
    fn remove_cancellation_deletes_part_without_finishing_the_row() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("video.mp4");
        fs::write(part_path(&path), b"partial").expect("part");
        let store = Store::open_in_memory().expect("store");
        let row = test_row("remove-test", &path, DownloadState::Running);
        store.insert_download(&row).expect("insert row");
        let manager = DownloadManager::new();
        let cancel = Arc::new(CancelSignal::new());
        cancel.stop(StopReason::Remove);

        let (progress, notify, schedule) = manager.finish_worker(
            &store,
            &row.id,
            &path,
            &cancel,
            TransferOutcome::Failed {
                message: "late failure".into(),
                done: 7,
                total: None,
            },
        );

        assert!(progress.is_none());
        assert!(!notify);
        assert!(schedule);
        assert_eq!(
            store.get_download(&row.id).expect("row").state,
            DownloadState::Running
        );
        assert!(!part_path(&path).exists());
    }

    #[test]
    fn pause_then_resume_while_worker_stops_keeps_the_queued_state() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("video.mp4");
        let store = Store::open_in_memory().expect("store");
        let row = test_row("resume-test", &path, DownloadState::Running);
        store.insert_download(&row).expect("insert row");
        let manager = DownloadManager::new();
        let cancel = Arc::new(CancelSignal::new());
        {
            let mut guard = lock(&manager.inner.0);
            guard.workers.insert(
                row.id.clone(),
                WorkerEntry {
                    cancel: Arc::clone(&cancel),
                    join: None,
                    resume_on_stop: false,
                },
            );
        }

        manager.pause_in_store(&store, std::slice::from_ref(&row.id));
        manager.resume_in_store(&store, std::slice::from_ref(&row.id));
        let (progress, notify, schedule) = manager.finish_worker(
            &store,
            &row.id,
            &path,
            &cancel,
            TransferOutcome::Stopped {
                reason: StopReason::Pause,
                done: 12,
                total: None,
            },
        );

        assert_eq!(progress.expect("progress").state, DownloadState::Queued);
        assert!(!notify);
        assert!(schedule);
        assert_eq!(
            store.get_download(&row.id).expect("row").state,
            DownloadState::Queued
        );
    }

    #[test]
    fn finalize_does_not_overwrite_an_existing_file() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("video.mp4");
        let part = part_path(&path);
        fs::write(&path, b"existing").expect("existing file");
        fs::write(&part, b"download").expect("part file");
        let path_lock = Mutex::new(());
        let cancel = CancelSignal::new();
        let mut final_path = path.clone();

        let outcome = finalize_part(
            &part,
            &mut final_path,
            dir.path(),
            &path_lock,
            &HashSet::new,
            &cancel,
            8,
            &mut |_| Ok(()),
        );

        assert!(matches!(outcome, TransferOutcome::Done { total: 8 }));
        assert_eq!(fs::read(&path).expect("existing remains"), b"existing");
        assert_ne!(final_path, path);
        assert_eq!(fs::read(&final_path).expect("new file"), b"download");
        assert!(!part.exists());
    }

    #[test]
    fn overall_progress_sums_active_rows_with_known_size() {
        assert_eq!(overall_progress([]), OverallProgress::Idle);
        assert_eq!(
            overall_progress([
                (DownloadState::Done, 100, Some(100)),
                (DownloadState::Paused, 50, Some(100)),
                (DownloadState::Failed, 10, Some(100)),
            ]),
            OverallProgress::Idle
        );
        assert_eq!(
            overall_progress([
                (DownloadState::Running, 40, None),
                (DownloadState::Queued, 0, Some(0)),
            ]),
            OverallProgress::Indeterminate
        );
        assert_eq!(
            overall_progress([
                (DownloadState::Running, 40, Some(100)),
                (DownloadState::Queued, 0, Some(100)),
                (DownloadState::Running, 10, None),
                (DownloadState::Done, 500, Some(500)),
                (DownloadState::Paused, 50, Some(100)),
            ]),
            OverallProgress::Percent(20)
        );
        assert_eq!(
            overall_progress([(DownloadState::Running, 250, Some(200))]),
            OverallProgress::Percent(100)
        );
        let big = u64::MAX / 2;
        assert_eq!(
            overall_progress([(DownloadState::Running, big / 2, Some(big))]),
            OverallProgress::Percent(49)
        );
    }
}
