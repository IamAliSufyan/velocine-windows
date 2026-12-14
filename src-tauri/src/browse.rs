//! Browsing, library, title details, streams and local-folder commands.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tauri::{AppHandle, Manager};
use tauri::ipc::Channel;
use tauri_plugin_dialog::DialogExt;

use crate::commands::{ADDON_TIMEOUT, DAY, MINUTE, Session, State, file_name, lock, now, work};
use crate::local::{self, Guess, LocalFile};
use crate::profiles;
use crate::stremio::addon::{self, Addon, Catalog};
use crate::stremio::library::{self, LibraryItem};
use crate::stremio::meta::{self, MetaDetail, MetaItem};
use crate::stremio::rows::{self, Row};
use crate::stremio::streams::{self, StreamItem};
use crate::stremio::{account, next, progress, search, similar, watched};

const DISCOVER_TIMEOUT: Duration = Duration::from_secs(8);
const MAX_REFRESH: usize = 40;
const REFRESH_BATCH: usize = 6;
const MAX_MATCH: usize = 40;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContinueCard {
    pub title: MetaItem,
    pub subtitle: Option<String>,
    pub image: Option<String>,
    pub progress: f64,
    pub video_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogInfo {
    pub addon: usize,
    pub addon_name: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub id: String,
    pub name: String,
    pub genres: Vec<String>,
    pub genre_required: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryEntry {
    #[serde(flatten)]
    pub title: MetaItem,
    pub progress: f64,
    pub watched: bool,
    pub mtime: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TitleState {
    pub in_library: bool,
    pub watched: bool,
    pub watched_ids: Vec<String>,
    pub next_id: Option<String>,
    pub season: i32,
    pub seasons: Vec<i32>,
    pub offset_ms: i64,
    pub duration_ms: i64,
    pub video_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum LibraryEdit {
    Added { value: bool },
    Watched { value: bool },
    ClearProgress,
    Episodes { ids: Vec<String>, value: bool },
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Streams {
    pub items: Vec<StreamItem>,
    pub done: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalEntry {
    #[serde(flatten)]
    pub file: LocalFile,
    pub title: Option<MetaItem>,
}

#[tauri::command]
pub async fn home_rows(app: AppHandle) -> Result<Vec<Row>, String> {
    work(app, |_, s| {
        s.cached("home", 60 * MINUTE, || {
            let rows = rows::home(&s.addons()?)?;
            let titles: Vec<MetaItem> = rows.iter().flat_map(|r| r.items.iter().cloned()).collect();
            let _ = s.store.remember_titles(&titles);
            Ok(rows)
        })
    })
    .await
}

#[tauri::command]
pub async fn continue_watching(app: AppHandle) -> Result<Vec<ContinueCard>, String> {
    work(app, |_, s| {
        let items = library::continue_watching(&s.library()?, 20);
        let known = s.store.known_titles();
        let cards = items
            .into_iter()
            .map(|item| {
                let cached: Option<MetaDetail> = s
                    .store
                    .get_stale(&format!("meta:{}:{}", item.kind, item.id))
                    .and_then(|v| serde_json::from_value(v).ok());
                ContinueCard {
                    title: merge_facts(&item, known.get(&item.id)),
                    subtitle: library::continue_subtitle(&item),
                    image: library::card_image(&item, cached.as_ref()),
                    progress: item_progress(&item),
                    video_id: item.video_id,
                }
            })
            .collect();
        Ok(cards)
    })
    .await
}

#[tauri::command]
pub async fn catalogs(app: AppHandle) -> Result<Vec<CatalogInfo>, String> {
    work(app, |_, s| {
        let addons = s.addons()?;
        let mut out = Vec::new();
        for (idx, a) in addons.iter().enumerate() {
            for c in a.catalogs.iter().filter(|c| c.discoverable) {
                out.push(CatalogInfo {
                    addon: idx,
                    addon_name: a.name.clone(),
                    kind: c.kind.clone(),
                    id: c.id.clone(),
                    name: c.name.clone(),
                    genres: c.genres.clone(),
                    genre_required: c.genre_required,
                });
            }
        }
        Ok(out)
    })
    .await
}

#[tauri::command]
pub async fn discover(
    app: AppHandle,
    addon: usize,
    kind: String,
    id: String,
    genre: Option<String>,
    skip: u32,
) -> Result<Vec<MetaItem>, String> {
    work(app, move |_, s| {
        let addons = s.addons()?;
        let (a, c) = find_catalog(&addons, addon, &kind, &id)?;
        let g = genre.as_deref().filter(|g| !g.is_empty()).unwrap_or("");
        let key = format!("discover:{}:{kind}:{id}:{g}:{skip}", a.base());
        s.cached(&key, 60 * MINUTE, || {
            let items = rows::discover(a, c, genre.as_deref(), skip, DISCOVER_TIMEOUT)?;
            let _ = s.store.remember_titles(&items);
            Ok(items)
        })
    })
    .await
}

#[tauri::command]
pub async fn library_items(app: AppHandle) -> Result<Vec<LibraryEntry>, String> {
    work(app, |_, s| {
        let mut items: Vec<LibraryItem> = s.library()?.into_iter().filter(|i| !i.removed).collect();
        items.sort_by_key(|a| std::cmp::Reverse(a.mtime));
        let known = s.store.known_titles();
        Ok(items
            .into_iter()
            .map(|item| LibraryEntry {
                title: merge_facts(&item, known.get(&item.id)),
                progress: item_progress(&item),
                watched: item.watched,
                mtime: item.mtime,
            })
            .collect())
    })
    .await
}

#[tauri::command]
pub async fn refresh_library_facts(app: AppHandle) -> Result<bool, String> {
    work(app, |_, s| {
        let mut items: Vec<LibraryItem> = s.library()?.into_iter().filter(|i| !i.removed).collect();
        items.sort_by_key(|a| std::cmp::Reverse(a.mtime));
        let known = s.store.known_titles();
        let mut seen = HashSet::new();
        let missing: Vec<(String, String)> = items
            .into_iter()
            .filter(|i| !i.id.is_empty() && !known.contains_key(&i.id) && seen.insert(i.id.clone()))
            .take(MAX_REFRESH)
            .map(|i| (i.kind, i.id))
            .collect();
        if missing.is_empty() {
            return Ok(false);
        }
        let addons = s.addons()?;
        let mut learned = Vec::new();
        for batch in missing.chunks(REFRESH_BATCH) {
            let found: Vec<MetaItem> = std::thread::scope(|scope| {
                let jobs: Vec<_> = batch
                    .iter()
                    .map(|(kind, id)| scope.spawn(|| meta::fetch(&addons, kind, id).ok().map(|d| d.item)))
                    .collect();
                jobs.into_iter().filter_map(|j| j.join().ok().flatten()).collect()
            });
            learned.extend(found);
        }
        if learned.is_empty() {
            return Ok(false);
        }
        s.store.remember_titles(&learned)?;
        Ok(true)
    })
    .await
}

#[tauri::command]
pub async fn get_title(app: AppHandle, kind: String, id: String) -> Result<MetaDetail, String> {
    work(app, move |_, s| s.meta_detail(&kind, &id)).await
}

#[tauri::command]
pub async fn title_state(app: AppHandle, kind: String, id: String) -> Result<TitleState, String> {
    work(app, move |_, s| {
        let library = s.library()?;
        let item = library.iter().find(|i| i.id == id);
        let detail = s.meta_detail(&kind, &id).ok();
        Ok(build_title_state(item, detail.as_ref()))
    })
    .await
}

#[tauri::command]
pub async fn edit_library(app: AppHandle, titles: Vec<MetaItem>, edit: LibraryEdit) -> Result<(), String> {
    work(app, move |_, s| {
        let Some(key) = s.key() else {
            return Err("Sign in to keep a library.".into());
        };
        let detail = match &edit {
            LibraryEdit::Episodes { .. } => {
                if titles.len() != 1 {
                    return Err("Choose one series to update episodes.".into());
                }
                Some(s.meta_detail(&titles[0].kind, &titles[0].id)?)
            }
            _ => None,
        };
        let mut failed = 0usize;
        let mut last_err = String::new();
        for title in &titles {
            if let Err(e) = apply_edit(s, &key, title, &edit, detail.as_ref()) {
                failed += 1;
                last_err = e;
            }
        }
        if failed == 0 {
            Ok(())
        } else if titles.len() == 1 {
            Err(last_err)
        } else {
            Err(format!("{failed} of {} titles could not be updated ({last_err})", titles.len()))
        }
    })
    .await
}

#[tauri::command]
pub async fn similar_titles(app: AppHandle, title: MetaItem) -> Result<Vec<MetaItem>, String> {
    work(app, move |_, s| {
        if title.genres.is_empty() {
            return Ok(Vec::new());
        }
        let key = format!("similar:{}:{}", title.kind, title.id);
        s.cached(&key, DAY, || {
            let items = similar::fetch(&title);
            let _ = s.store.remember_titles(&items);
            Ok(items)
        })
    })
    .await
}

#[tauri::command]
pub async fn load_streams(
    app: AppHandle,
    kind: String,
    video_id: String,
    on_update: Channel<Streams>,
) -> Result<(), String> {
    work(app, move |_, s| {
        let addons = s.addons()?;
        streams::load(&addons, &kind, &video_id, |items, done| {
            let _ = on_update.send(Streams { items, done });
        });
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn search_library(app: AppHandle, query: String) -> Result<Vec<MetaItem>, String> {
    work(app, move |_, s| Ok(search::match_local(&query, s.library()?))).await
}

/// Asks every addon catalog that can search, all at once. Fails only when none of them answers.
#[tauri::command]
pub async fn search_addons(app: AppHandle, query: String) -> Result<Vec<MetaItem>, String> {
    work(app, move |_, s| {
        let items = search_all_addons(&s.addons()?, &query)?;
        let _ = s.store.remember_titles(&items);
        Ok(items)
    })
    .await
}

#[tauri::command]
pub async fn recent_searches(app: AppHandle) -> Result<Vec<String>, String> {
    work(app, |_, s| Ok(s.store.recent_searches(&profiles::current(&s.store), 6))).await
}

#[tauri::command]
pub async fn add_recent_search(app: AppHandle, query: String) -> Result<(), String> {
    work(app, move |_, s| s.store.add_recent_search(&profiles::current(&s.store), &query, now())).await
}

#[tauri::command]
pub async fn local_folders(app: AppHandle) -> Result<Vec<String>, String> {
    work(app, |_, s| {
        Ok(s.saved_folders().into_iter().map(|p| p.to_string_lossy().into_owned()).collect())
    })
    .await
}

#[tauri::command]
pub async fn add_local_folder(app: AppHandle) -> Result<Option<String>, String> {
    work(app, |app, s| {
        let Some(picked) = app.dialog().file().blocking_pick_folder() else {
            return Ok(None);
        };
        let path = picked.into_path().map_err(|_| "Could not use that folder.".to_string())?;
        let text = path.to_string_lossy().into_owned();
        let mut folders = s.saved_folders();
        if !folders.iter().any(|f| f == &path) {
            folders.push(path);
            save_folders(s, &folders)?;
        }
        Ok(Some(text))
    })
    .await
}

#[tauri::command]
pub async fn remove_local_folder(app: AppHandle, path: String) -> Result<(), String> {
    work(app, move |_, s| {
        let target = Path::new(&path);
        let folders: Vec<PathBuf> = s.saved_folders().into_iter().filter(|f| f != target).collect();
        save_folders(s, &folders)
    })
    .await
}

#[tauri::command]
pub async fn local_files(app: AppHandle) -> Result<Vec<LocalEntry>, String> {
    work(app, |_, s| {
        let files = local::scan(&s.saved_folders(), &HashSet::new());
        Ok(files
            .into_iter()
            .map(|file| {
                let title = cached_match(s, &file.guess);
                LocalEntry { file, title }
            })
            .collect())
    })
    .await
}

#[tauri::command]
pub async fn match_local_files(app: AppHandle) -> Result<bool, String> {
    work(app, |_, s| {
        let files = local::scan(&s.saved_folders(), &HashSet::new());
        let ts = now();
        let mut seen = HashSet::new();
        let mut todo = Vec::new();
        for f in files {
            if f.guess.title.trim().is_empty() {
                continue;
            }
            let key = match_key(&f.guess);
            if !seen.insert(key.clone()) {
                continue;
            }
            let already_matched = s.store.get_stale(&key).is_some_and(|v| v.is_object());
            let checked_recently = s.store.get_cached(&key, DAY, ts).is_some();
            if !already_matched && !checked_recently {
                todo.push((key, f.guess));
                if todo.len() >= MAX_MATCH {
                    break;
                }
            }
        }
        if todo.is_empty() {
            return Ok(false);
        }
        let epoch = s.cache_epoch();
        let addons = s.addons()?;
        let mut found_any = false;
        for (key, guess) in todo {
            let Ok(candidates) = search_all_addons(&addons, &guess.title) else {
                continue;
            };
            let matched = local::match_title(&guess, &candidates);
            if let Some(ref title) = matched {
                let _ = s.store.remember_titles(std::slice::from_ref(title));
                found_any = true;
            }
            if let Ok(value) = serde_json::to_value(&matched) {
                let _ = s.put_cached_if_current(epoch, &key, &value);
            }
        }
        Ok(found_any)
    })
    .await
}

#[tauri::command]
pub async fn reveal_local(app: AppHandle, path: String) -> Result<(), String> {
    work(app, move |_, s| {
        let target = check_local_path(&path, &s.saved_folders())?;
        tauri_plugin_opener::reveal_item_in_dir(target).map_err(|e| format!("Could not show that file ({e})"))
    })
    .await
}

#[tauri::command]
pub async fn recycle_local(app: AppHandle, paths: Vec<String>) -> Result<(), String> {
    work(app, move |_, s| {
        let folders = s.saved_folders();
        let targets: Vec<PathBuf> = paths
            .iter()
            .map(|p| check_local_path(p, &folders))
            .collect::<Result<_, _>>()?;
        for target in targets {
            local::recycle(&target).map_err(|e| format!("Could not move file to the Recycle Bin ({e})"))?;
        }
        Ok(())
    })
    .await
}

fn search_all_addons(addons: &[Addon], query: &str) -> Result<Vec<MetaItem>, String> {
    let catalogs = addons.iter().flat_map(|a| a.catalogs.iter().filter(|c| c.searchable).map(move |c| (a, c)));
    let answers: Vec<_> = std::thread::scope(|scope| {
        let asked: Vec<_> = catalogs
            .map(|(a, c)| scope.spawn(|| addon::search(a, c, query, ADDON_TIMEOUT)))
            .collect();
        asked.into_iter().filter_map(|t| t.join().ok()).collect()
    });
    match answers.iter().find_map(|a| a.as_ref().err()) {
        Some(e) if answers.iter().all(Result::is_err) => Err(e.clone()),
        _ => Ok(search::merge(&answers.into_iter().flatten().collect::<Vec<_>>())),
    }
}

fn apply_edit(
    s: &State,
    key: &str,
    title: &MetaItem,
    edit: &LibraryEdit,
    detail: Option<&MetaDetail>,
) -> Result<(), String> {
    let _guard = lock(&s.library_write);
    let current = account::library_item(key, &title.id)?;
    let ts = now();
    let updated: Value = match edit {
        LibraryEdit::Added { value } => progress::set_added(current.as_ref(), title, *value, ts),
        LibraryEdit::Watched { value } => progress::set_watched(current.as_ref(), title, *value, ts),
        LibraryEdit::ClearProgress => progress::clear_progress(current.as_ref(), title, ts),
        LibraryEdit::Episodes { ids, value } => {
            let videos = detail.map(|d| d.videos.as_slice()).unwrap_or(&[]);
            watched::mark_episodes(current.as_ref(), title, videos, ids, *value, ts)
                .ok_or_else(|| "Could not read this show's watched episodes.".to_string())?
        }
    };
    account::put_library_item(key, updated.clone())?;
    if s.key().as_deref() == Some(key) {
        s.update_library_cache(LibraryItem::parse(&updated));
    }
    Ok(())
}

fn save_folders(s: &State, folders: &[PathBuf]) -> Result<(), String> {
    let list: Vec<String> = folders.iter().map(|p| p.to_string_lossy().into_owned()).collect();
    let raw = serde_json::to_string(&list).map_err(|e| e.to_string())?;
    s.store.set_pref("folders", &raw)
}

fn item_progress(item: &LibraryItem) -> f64 {
    if item.duration > 0.0 {
        (item.time_offset / item.duration).clamp(0.0, 1.0)
    } else {
        0.0
    }
}

pub(crate) fn merge_facts(item: &LibraryItem, known: Option<&MetaItem>) -> MetaItem {
    let mut title = known.cloned().unwrap_or_default();
    title.id = item.id.clone();
    title.kind = item.kind.clone();
    if !item.name.is_empty() {
        title.name = item.name.clone();
    }
    if item.poster.is_some() {
        title.poster = item.poster.clone();
    }
    title
}

pub(crate) fn find_catalog<'a>(
    addons: &'a [Addon],
    addon_idx: usize,
    kind: &str,
    id: &str,
) -> Result<(&'a Addon, &'a Catalog), String> {
    let addon = addons.get(addon_idx).ok_or_else(|| "That catalog is no longer available.".to_string())?;
    let catalog = addon
        .catalogs
        .iter()
        .find(|c| c.discoverable && c.kind == kind && c.id == id)
        .ok_or_else(|| "That catalog is no longer available.".to_string())?;
    Ok((addon, catalog))
}

pub(crate) fn build_title_state(item: Option<&LibraryItem>, detail: Option<&MetaDetail>) -> TitleState {
    let mut watched_ids: Vec<String> = match (item.and_then(|i| i.watched_bits.as_deref()), detail) {
        (Some(bits), Some(d)) => {
            let raw = json!({ "state": { "watched": bits } });
            watched::watched_ids(&raw, &d.videos).into_iter().collect()
        }
        _ => Vec::new(),
    };
    watched_ids.sort();
    TitleState {
        in_library: item.is_some_and(|i| !i.removed),
        watched: item.is_some_and(|i| i.watched),
        watched_ids,
        next_id: detail.and_then(|d| next::next_episode(d, item)).map(|v| v.id),
        season: detail.map_or(1, |d| next::initial_season(d, item)),
        seasons: detail.map_or_else(Vec::new, next::seasons),
        offset_ms: item.map_or(0, |i| i.time_offset.max(0.0).round() as i64),
        duration_ms: item.map_or(0, |i| i.duration.max(0.0).round() as i64),
        video_id: item.and_then(|i| i.video_id.clone()),
    }
}

pub(crate) fn match_key(guess: &Guess) -> String {
    let kind = if guess.label().is_some() { "series" } else { "movie" };
    let title = guess.title.trim().to_lowercase();
    let year = guess.year.as_deref().unwrap_or("");
    format!("match:{kind}|{title}|{year}")
}

fn cached_match(s: &State, guess: &Guess) -> Option<MetaItem> {
    if guess.title.trim().is_empty() {
        return None;
    }
    s.store
        .get_stale(&match_key(guess))
        .and_then(|v| serde_json::from_value::<Option<MetaItem>>(v).ok())
        .flatten()
}

pub(crate) fn check_local_path(path: &str, folders: &[PathBuf]) -> Result<PathBuf, String> {
    let p = PathBuf::from(path);
    // Files only: the folder itself counts as inside, and must never reach the Recycle Bin.
    if !p.is_file() || !local::inside(&p, folders) {
        return Err("That file is not in one of your folders.".into());
    }
    Ok(p)
}

/// Looks up what a file from anywhere on the computer is, for at most three seconds. Only a name with an episode or
/// a year is looked up: "Holiday.mp4" is somebody's own video and must never end up in their Stremio history.
pub(crate) fn find_file_match(app: &AppHandle, path: &Path) {
    let guess = local::parse(&file_name(path), path.parent().and_then(Path::to_str));
    let sure = guess.label().is_some() || guess.year.is_some();
    if !sure || guess.title.trim().is_empty() {
        return;
    }
    let (done, wait) = std::sync::mpsc::channel();
    let app = app.clone();
    std::thread::spawn(move || {
        let s = app.state::<State>();
        let epoch = s.cache_epoch();
        if cached_match(&s, &guess).is_none()
            && let Ok(addons) = s.addons()
            && let Ok(found) = search_all_addons(&addons, &guess.title)
            && let Some(title) = local::match_title(&guess, &found)
            && let Ok(value) = serde_json::to_value(&title)
        {
            let _ = s.store.remember_titles(std::slice::from_ref(&title));
            let _ = s.put_cached_if_current(epoch, &match_key(&guess), &value);
        }
        let _ = done.send(());
    });
    let _ = wait.recv_timeout(Duration::from_secs(3));
}

/// What a file from anywhere is, if its name says so clearly.
pub(crate) fn opened_session(s: &State, path: &Path) -> Option<Session> {
    let guess = local::parse(&file_name(path), path.parent().and_then(Path::to_str));
    (guess.label().is_some() || guess.year.is_some()).then(|| local_session(s, path)).flatten()
}

pub(crate) fn local_session(s: &State, path: &Path) -> Option<Session> {
    let guess = local::parse(&file_name(path), path.parent().and_then(Path::to_str));
    let title = cached_match(s, &guess)?;
    let video_id = match (guess.season, guess.episode) {
        (Some(season), Some(episode)) if season >= 0 && episode >= 0 => format!("{}:{season}:{episode}", title.id),
        _ => title.id.clone(),
    };
    Some(Session::new(title, video_id))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merging_facts_prefers_library_name_and_poster() {
        let lib = LibraryItem::parse(&json!({
            "_id": "tt0013442",
            "type": "movie",
            "name": "Nosferatu (Library)",
            "poster": "https://img.example.com/lib.jpg"
        }));
        let known = MetaItem {
            id: "tt0013442".into(),
            kind: "movie".into(),
            name: "Nosferatu".into(),
            poster: Some("https://img.example.com/addon.jpg".into()),
            release_info: Some("1922".into()),
            imdb_rating: Some("7.9".into()),
            genres: vec!["Horror".into()],
            ..MetaItem::default()
        };
        let merged = merge_facts(&lib, Some(&known));
        assert_eq!(merged.name, "Nosferatu (Library)");
        assert_eq!(merged.poster.as_deref(), Some("https://img.example.com/lib.jpg"));
        assert_eq!(merged.release_info.as_deref(), Some("1922"));
        assert_eq!(merged.imdb_rating.as_deref(), Some("7.9"));
        assert_eq!(merged.genres, vec!["Horror"]);

        let bare = LibraryItem::parse(&json!({
            "_id": "tt0000001",
            "type": "movie",
            "name": ""
        }));
        let fallback = MetaItem {
            id: "tt0000001".into(),
            kind: "movie".into(),
            name: "Carmencita".into(),
            poster: Some("https://img.example.com/carmencita.jpg".into()),
            release_info: Some("1894".into()),
            ..MetaItem::default()
        };
        let merged_fallback = merge_facts(&bare, Some(&fallback));
        assert_eq!(merged_fallback.name, "Carmencita");
        assert_eq!(merged_fallback.poster.as_deref(), Some("https://img.example.com/carmencita.jpg"));
    }

    #[test]
    fn catalog_lookup_requires_matching_index_type_and_id() {
        let addons = addon::parse_collection(&json!({
            "addons": [
                {
                    "transportUrl": "https://a.example.com/manifest.json",
                    "manifest": {
                        "id": "a",
                        "name": "Addon A",
                        "catalogs": [
                            {"type": "movie", "id": "top", "name": "Popular"},
                            {"type": "movie", "id": "search", "name": "Search", "extra": [{"name": "search", "isRequired": true}]}
                        ]
                    }
                }
            ]
        }));
        let (a, c) = find_catalog(&addons, 0, "movie", "top").expect("found");
        assert_eq!(a.base(), "https://a.example.com");
        assert_eq!(c.name, "Popular");
        assert!(find_catalog(&addons, 1, "movie", "top").is_err());
        assert!(find_catalog(&addons, 0, "series", "top").is_err());
        assert!(find_catalog(&addons, 0, "movie", "missing").is_err());
        assert!(find_catalog(&addons, 0, "movie", "search").is_err());
    }

    #[test]
    fn local_path_refuses_files_outside_saved_folders() {
        let allowed = tempfile::tempdir().expect("allowed");
        let outside = tempfile::tempdir().expect("outside");
        let good = allowed.path().join("Nosferatu.1922.mkv");
        let bad = outside.path().join("Carmencita.1894.mkv");
        std::fs::write(&good, b"x").expect("write good");
        std::fs::write(&bad, b"x").expect("write bad");

        let folders = vec![allowed.path().to_path_buf()];
        assert!(check_local_path(&good.to_string_lossy(), &folders).is_ok());
        assert!(check_local_path(&bad.to_string_lossy(), &folders).is_err());
        assert!(check_local_path(&bad.to_string_lossy(), &[]).is_err());
    }

    #[test]
    fn title_state_reads_watched_bits_and_next_episode() {
        let detail = MetaDetail::parse(&json!({
            "id": "tt0013442",
            "type": "series",
            "name": "Nosferatu",
            "videos": [
                {"id": "tt0013442:1:1", "season": 1, "episode": 1},
                {"id": "tt0013442:1:2", "season": 1, "episode": 2},
                {"id": "tt0013442:2:1", "season": 2, "episode": 1}
            ]
        }));
        let marked = watched::mark_episodes(
            None,
            &detail.item,
            &detail.videos,
            &["tt0013442:1:1".into()],
            true,
            1_765_300_000_000,
        )
        .expect("marked");
        let mut raw = marked;
        raw["removed"] = json!(false);
        raw["state"]["video_id"] = json!("tt0013442:1:1");
        raw["state"]["timeOffset"] = json!(0);
        raw["state"]["duration"] = json!(3_000_000);
        let item = LibraryItem::parse(&raw);

        let st = build_title_state(Some(&item), Some(&detail));
        assert!(st.in_library);
        assert_eq!(st.watched_ids, vec!["tt0013442:1:1"]);
        assert_eq!(st.next_id.as_deref(), Some("tt0013442:1:2"));
        assert_eq!(st.season, 1);
        assert_eq!(st.seasons, vec![1, 2]);
        assert_eq!(st.duration_ms, 3_000_000);
        assert_eq!(st.video_id.as_deref(), Some("tt0013442:1:1"));
    }
}
