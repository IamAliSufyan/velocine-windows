use rusqlite::{Connection, OptionalExtension, params};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap};
use std::path::Path;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use crate::stremio::meta::MetaItem;
use crate::stremio::streams::StreamItem;

const MAX_CACHE_AGE_MS: i64 = 30 * 24 * 60 * 60 * 1000;
const SCHEMA_VERSION: i64 = 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DownloadState {
    Queued,
    Running,
    Paused,
    Done,
    Failed,
}

impl DownloadState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Running => "running",
            Self::Paused => "paused",
            Self::Done => "done",
            Self::Failed => "failed",
        }
    }

    pub fn parse(s: &str) -> Self {
        match s {
            "running" => Self::Running,
            "paused" => Self::Paused,
            "done" => Self::Done,
            "failed" => Self::Failed,
            _ => Self::Queued,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct DownloadRow {
    pub id: String,
    pub title: MetaItem,
    pub video_id: String,
    pub season: Option<i32>,
    pub episode: Option<i32>,
    pub episode_name: Option<String>,
    pub source: StreamItem,
    pub file_path: String,
    pub size: Option<u64>,
    pub done: u64,
    pub state: DownloadState,
    pub error: Option<String>,
    pub added_at: i64,
}

pub struct Store {
    conn: Mutex<Connection>,
}

impl Store {
    pub fn open(path: impl AsRef<Path>) -> Result<Self, String> {
        let conn = Connection::open(path).map_err(db_err)?;
        Self::init(conn, now_ms())
    }

    #[cfg(test)]
    pub fn open_in_memory() -> Result<Self, String> {
        let conn = Connection::open_in_memory().map_err(db_err)?;
        Self::init(conn, now_ms())
    }

    fn init(conn: Connection, now_ms: i64) -> Result<Self, String> {
        conn.execute_batch("PRAGMA journal_mode = WAL;")
            .map_err(db_err)?;

        let version: i64 = conn
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .map_err(db_err)?;

        if version < 1 {
            conn.execute_batch(
                "CREATE TABLE IF NOT EXISTS cache (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL,
                    saved_at INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS prefs (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS titles (
                    id TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS recent (
                    query TEXT PRIMARY KEY,
                    used_at INTEGER NOT NULL
                );
                PRAGMA user_version = 1;",
            )
            .map_err(db_err)?;
        }

        if version < 2 {
            conn.execute_batch(
                "CREATE TABLE IF NOT EXISTS downloads (
                    id TEXT PRIMARY KEY,
                    title TEXT NOT NULL,
                    video_id TEXT NOT NULL,
                    season INTEGER,
                    episode INTEGER,
                    episode_name TEXT,
                    source TEXT NOT NULL,
                    file_path TEXT NOT NULL,
                    size INTEGER,
                    done INTEGER NOT NULL DEFAULT 0,
                    state TEXT NOT NULL,
                    error TEXT,
                    added_at INTEGER NOT NULL
                );
                PRAGMA user_version = 2;",
            )
            .map_err(db_err)?;
        }

        // Every profile has its own searches; the old ones belong to the first.
        if version < SCHEMA_VERSION {
            conn.execute_batch(
                "BEGIN;
                CREATE TABLE searches (
                    profile TEXT NOT NULL,
                    query TEXT NOT NULL,
                    used_at INTEGER NOT NULL,
                    PRIMARY KEY (profile, query)
                );
                INSERT INTO searches SELECT '1', query, used_at FROM recent;
                DROP TABLE recent;
                PRAGMA user_version = 3;
                COMMIT;",
            )
            .map_err(db_err)?;
        }

        let cutoff = now_ms.saturating_sub(MAX_CACHE_AGE_MS);
        conn.execute("DELETE FROM cache WHERE saved_at < ?1", params![cutoff])
            .map_err(db_err)?;

        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    pub fn get_cached(&self, key: &str, max_age_ms: i64, now_ms: i64) -> Option<Value> {
        let conn = self.conn.lock().ok()?;
        let row: Option<(String, i64)> = conn
            .query_row(
                "SELECT value, saved_at FROM cache WHERE key = ?1",
                params![key],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .ok()?;
        let (raw, saved_at) = row?;
        if now_ms.saturating_sub(saved_at) > max_age_ms {
            return None;
        }
        serde_json::from_str(&raw).ok()
    }

    pub fn get_stale(&self, key: &str) -> Option<Value> {
        let conn = self.conn.lock().ok()?;
        let raw: Option<String> = conn
            .query_row(
                "SELECT value FROM cache WHERE key = ?1",
                params![key],
                |r| r.get(0),
            )
            .optional()
            .ok()?;
        serde_json::from_str(&raw?).ok()
    }

    pub fn put_cached(&self, key: &str, value: &Value, now_ms: i64) -> Result<(), String> {
        let raw = serde_json::to_string(value).map_err(|_| "Failed to encode JSON".to_string())?;
        let conn = self.lock()?;
        conn.execute(
            "INSERT OR REPLACE INTO cache (key, value, saved_at) VALUES (?1, ?2, ?3)",
            params![key, raw, now_ms],
        )
        .map_err(db_err)?;
        Ok(())
    }

    /// Replaces a cached value without changing when it was saved.
    pub fn update_cached(&self, key: &str, value: &Value) -> Result<(), String> {
        let raw = serde_json::to_string(value).map_err(|_| "Failed to encode JSON".to_string())?;
        let conn = self.lock()?;
        conn.execute("UPDATE cache SET value = ?2 WHERE key = ?1", params![key, raw])
            .map_err(db_err)?;
        Ok(())
    }

    /// Keeps what addons said about titles, so the library can be filtered by genre, year and rating.
    pub fn remember_titles(&self, titles: &[MetaItem]) -> Result<(), String> {
        let mut conn = self.lock()?;
        let change = conn.transaction().map_err(db_err)?;
        {
            let mut put = change
                .prepare_cached("INSERT INTO titles (id, value) VALUES (?1, ?2) ON CONFLICT(id) DO UPDATE SET value = excluded.value")
                .map_err(db_err)?;
            for t in titles.iter().filter(|t| !t.id.is_empty()) {
                let raw = serde_json::to_string(t).map_err(|_| "Failed to encode JSON".to_string())?;
                put.execute(params![t.id, raw]).map_err(db_err)?;
            }
        }
        change.commit().map_err(db_err)
    }

    pub fn known_titles(&self) -> HashMap<String, MetaItem> {
        let Ok(conn) = self.conn.lock() else { return HashMap::new() };
        let Ok(mut ask) = conn.prepare_cached("SELECT id, value FROM titles") else { return HashMap::new() };
        let rows = ask.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)));
        rows.into_iter()
            .flatten()
            .flatten()
            .filter_map(|(id, value)| Some((id, serde_json::from_str(&value).ok()?)))
            .collect()
    }

    pub fn clear_cache(&self) -> Result<u64, String> {
        let conn = self.lock()?;
        let freed = cache_size_bytes(&conn);
        conn.execute("DELETE FROM cache", []).map_err(db_err)?;
        Ok(freed)
    }

    pub fn size_bytes(&self) -> u64 {
        let Ok(conn) = self.conn.lock() else {
            return 0;
        };
        cache_size_bytes(&conn)
    }

    pub fn get_pref(&self, key: &str) -> Option<String> {
        let conn = self.conn.lock().ok()?;
        conn.query_row(
            "SELECT value FROM prefs WHERE key = ?1",
            params![key],
            |r| r.get(0),
        )
        .optional()
        .ok()?
    }

    pub fn set_pref(&self, key: &str, value: &str) -> Result<(), String> {
        let conn = self.lock()?;
        conn.execute(
            "INSERT OR REPLACE INTO prefs (key, value) VALUES (?1, ?2)",
            params![key, value],
        )
        .map_err(db_err)?;
        Ok(())
    }

    pub fn all_prefs(&self) -> BTreeMap<String, String> {
        let Ok(conn) = self.conn.lock() else {
            return BTreeMap::new();
        };
        let Ok(mut stmt) = conn.prepare("SELECT key, value FROM prefs") else {
            return BTreeMap::new();
        };
        let Ok(rows) = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        else {
            return BTreeMap::new();
        };
        rows.flatten().collect()
    }

    pub fn recent_searches(&self, profile: &str, limit: usize) -> Vec<String> {
        let Ok(conn) = self.conn.lock() else {
            return Vec::new();
        };
        let Ok(mut stmt) =
            conn.prepare("SELECT query FROM searches WHERE profile = ?1 ORDER BY used_at DESC LIMIT ?2")
        else {
            return Vec::new();
        };
        let Ok(rows) = stmt.query_map(params![profile, limit as i64], |r| r.get::<_, String>(0)) else {
            return Vec::new();
        };
        rows.flatten().collect()
    }

    pub fn add_recent_search(&self, profile: &str, query: &str, now_ms: i64) -> Result<(), String> {
        let q = query.trim();
        if q.chars().count() < 2 {
            return Ok(());
        }
        let conn = self.lock()?;
        // Case-insensitive deduplication before inserting the latest spelling.
        conn.execute(
            "DELETE FROM searches WHERE profile = ?1 AND LOWER(query) = LOWER(?2)",
            params![profile, q],
        )
        .map_err(db_err)?;
        conn.execute(
            "INSERT INTO searches (profile, query, used_at) VALUES (?1, ?2, ?3)",
            params![profile, q, now_ms],
        )
        .map_err(db_err)?;
        Ok(())
    }

    pub fn forget_searches(&self, profile: &str) -> Result<(), String> {
        self.lock()?.execute("DELETE FROM searches WHERE profile = ?1", params![profile]).map(drop).map_err(db_err)
    }

    pub fn insert_download(&self, row: &DownloadRow) -> Result<(), String> {
        let title_json = serde_json::to_string(&row.title).map_err(|_| "Failed to encode title".to_string())?;
        let source_json = serde_json::to_string(&row.source).map_err(|_| "Failed to encode source".to_string())?;
        let size = row.size.map(|n| n as i64);
        let conn = self.lock()?;
        conn.execute(
            "INSERT INTO downloads (id, title, video_id, season, episode, episode_name, source, file_path, size, done, state, error, added_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
            params![
                row.id,
                title_json,
                row.video_id,
                row.season,
                row.episode,
                row.episode_name,
                source_json,
                row.file_path,
                size,
                row.done as i64,
                row.state.as_str(),
                row.error,
                row.added_at,
            ],
        )
        .map_err(db_err)?;
        Ok(())
    }

    pub fn list_downloads(&self) -> Vec<DownloadRow> {
        let Ok(conn) = self.conn.lock() else {
            return Vec::new();
        };
        let Ok(mut stmt) = conn.prepare(
            "SELECT id, title, video_id, season, episode, episode_name, source, file_path, size, done, state, error, added_at
             FROM downloads ORDER BY added_at ASC, id ASC",
        ) else {
            return Vec::new();
        };
        let Ok(rows) = stmt.query_map([], read_download_row) else {
            return Vec::new();
        };
        rows.flatten().flatten().collect()
    }

    pub fn get_download(&self, id: &str) -> Option<DownloadRow> {
        let conn = self.conn.lock().ok()?;
        conn.query_row(
            "SELECT id, title, video_id, season, episode, episode_name, source, file_path, size, done, state, error, added_at
             FROM downloads WHERE id = ?1",
            params![id],
            read_download_row,
        )
        .optional()
        .ok()?
        .flatten()
    }

    /// The finished download to play for a video, if its file is still there: the one of `source` if there is one,
    /// else the newest. With `only_source`, no other source's file will do.
    pub fn finished_download(
        &self,
        title_id: &str,
        video_id: &str,
        source: &StreamItem,
        only_source: bool,
    ) -> Option<DownloadRow> {
        self.list_downloads()
            .into_iter()
            .filter(|r| r.state == DownloadState::Done && r.title.id == title_id && r.video_id == video_id)
            .filter(|r| !only_source || r.source.is_same_source(source))
            .filter(|r| Path::new(&r.file_path).is_file())
            .max_by_key(|r| (r.source.is_same_source(source), r.added_at))
    }

    pub fn update_download_progress(&self, id: &str, done: u64, size: Option<u64>) -> Result<(), String> {
        let conn = self.lock()?;
        conn.execute(
            "UPDATE downloads SET done = ?2, size = COALESCE(?3, size) WHERE id = ?1",
            params![id, done as i64, size.map(|n| n as i64)],
        )
        .map_err(db_err)?;
        Ok(())
    }

    pub fn update_download_state(
        &self,
        id: &str,
        state: DownloadState,
        done: u64,
        size: Option<u64>,
        error: Option<&str>,
    ) -> Result<(), String> {
        let conn = self.lock()?;
        conn.execute(
            "UPDATE downloads SET state = ?2, done = ?3, size = COALESCE(?4, size), error = ?5 WHERE id = ?1",
            params![id, state.as_str(), done as i64, size.map(|n| n as i64), error],
        )
        .map_err(db_err)?;
        Ok(())
    }

    pub fn update_download_path(&self, id: &str, file_path: &str) -> Result<(), String> {
        let conn = self.lock()?;
        conn.execute(
            "UPDATE downloads SET file_path = ?2 WHERE id = ?1",
            params![id, file_path],
        )
        .map_err(db_err)?;
        Ok(())
    }

    pub fn delete_downloads(&self, ids: &[String]) -> Result<(), String> {
        let mut conn = self.lock()?;
        let tx = conn.transaction().map_err(db_err)?;
        {
            let mut stmt = tx
                .prepare_cached("DELETE FROM downloads WHERE id = ?1")
                .map_err(db_err)?;
            for id in ids {
                stmt.execute(params![id]).map_err(db_err)?;
            }
        }
        tx.commit().map_err(db_err)
    }

    pub fn clear_done_downloads(&self) -> Result<(), String> {
        let conn = self.lock()?;
        conn.execute("DELETE FROM downloads WHERE state = 'done'", [])
            .map_err(db_err)?;
        Ok(())
    }

    /// Converts rows that were running before a restart back to queued so they resume.
    pub fn requeue_running_downloads(&self) -> Result<usize, String> {
        let conn = self.lock()?;
        conn.execute(
            "UPDATE downloads SET state = 'queued' WHERE state = 'running'",
            [],
        )
        .map_err(db_err)
    }

    fn lock(&self) -> Result<std::sync::MutexGuard<'_, Connection>, String> {
        self.conn
            .lock()
            .map_err(|_| "Store lock poisoned".to_string())
    }
}

fn read_download_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<Option<DownloadRow>> {
    let title_raw: String = r.get(1)?;
    let source_raw: String = r.get(6)?;
    let Ok(title) = serde_json::from_str::<MetaItem>(&title_raw) else {
        return Ok(None);
    };
    let Ok(source) = serde_json::from_str::<StreamItem>(&source_raw) else {
        return Ok(None);
    };
    let size: Option<i64> = r.get(8)?;
    let done: i64 = r.get(9)?;
    let state: String = r.get(10)?;
    Ok(Some(DownloadRow {
        id: r.get(0)?,
        title,
        video_id: r.get(2)?,
        season: r.get(3)?,
        episode: r.get(4)?,
        episode_name: r.get(5)?,
        source,
        file_path: r.get(7)?,
        size: size.map(|n| n.max(0) as u64),
        done: done.max(0) as u64,
        state: DownloadState::parse(&state),
        error: r.get(11)?,
        added_at: r.get(12)?,
    }))
}

fn cache_size_bytes(conn: &Connection) -> u64 {
    conn.query_row(
        "SELECT COALESCE(SUM(LENGTH(CAST(key AS BLOB)) + LENGTH(CAST(value AS BLOB))), 0) FROM cache",
        [],
        |r| r.get::<_, i64>(0),
    )
    .map(|n| n.max(0) as u64)
    .unwrap_or(0)
}

fn db_err(err: rusqlite::Error) -> String {
    format!("Database error: {err}")
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn cache_expiry_and_stale_read() {
        let store = Store::open_in_memory().expect("open");
        let val = json!({"name": "Nosferatu", "year": 1922});
        store.put_cached("meta:tt0013442", &val, 1_000).expect("put");

        assert_eq!(store.get_cached("meta:tt0013442", 500, 1_400), Some(val.clone()));
        assert_eq!(store.get_cached("meta:tt0013442", 500, 1_501), None);
        assert_eq!(store.get_stale("meta:tt0013442"), Some(val));
    }

    #[test]
    fn update_cached_keeps_original_saved_at() {
        let store = Store::open_in_memory().expect("open");
        store.put_cached("library", &json!([{"id": "tt0013442"}]), 1_000).expect("put");
        let updated = json!([{"id": "tt0013442", "name": "Nosferatu"}]);
        store.update_cached("library", &updated).expect("update");
        assert_eq!(store.get_cached("library", 500, 1_400), Some(updated.clone()));
        assert_eq!(store.get_cached("library", 500, 1_600), None);
        assert_eq!(store.get_stale("library"), Some(updated));

        store.update_cached("missing", &json!({"name": "Carmencita"})).expect("noop");
        assert!(store.get_stale("missing").is_none());
    }

    #[test]
    fn clear_cache_keeps_prefs_and_recent() {
        let store = Store::open_in_memory().expect("open");
        store
            .put_cached("k1", &json!({"title": "Carmencita"}), 100)
            .expect("put");
        store.set_pref("server", "http://192.0.2.5:11470/").expect("pref");
        store.add_recent_search("1", "Nosferatu", 100).expect("recent");

        let before = store.size_bytes();
        assert!(before > 0);

        let freed = store.clear_cache().expect("clear");
        assert_eq!(freed, before);
        assert_eq!(store.size_bytes(), 0);
        assert!(store.get_stale("k1").is_none());

        assert_eq!(
            store.get_pref("server").as_deref(),
            Some("http://192.0.2.5:11470/")
        );
        assert_eq!(store.all_prefs().len(), 1);
        assert_eq!(store.recent_searches("1", 5), vec!["Nosferatu"]);
        assert!(store.recent_searches("2", 5).is_empty());
    }

    #[test]
    fn reopening_file_keeps_data_and_prunes_old_cache() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("store.db");
        let now = now_ms();

        {
            let store = Store::open(&path).expect("open 1");
            store.set_pref("theme", "dark").expect("pref");
            store.add_recent_search("1", "Carmencita", now).expect("recent");
            store
                .put_cached("fresh", &json!({"name": "Nosferatu"}), now)
                .expect("fresh");
            store
                .put_cached("expired", &json!({"name": "Old"}), now - MAX_CACHE_AGE_MS - 1_000)
                .expect("expired");
        }

        let reopened = Store::open(&path).expect("open 2");
        assert_eq!(reopened.get_pref("theme").as_deref(), Some("dark"));
        assert_eq!(reopened.recent_searches("1", 5), vec!["Carmencita"]);
        assert!(reopened.get_stale("fresh").is_some());
        assert!(reopened.get_stale("expired").is_none());
    }

    #[test]
    fn searches_from_before_profiles_go_to_the_first() {
        let conn = Connection::open_in_memory().expect("open");
        conn.execute_batch(
            "CREATE TABLE recent (query TEXT PRIMARY KEY, used_at INTEGER NOT NULL);
            CREATE TABLE cache (key TEXT PRIMARY KEY, value TEXT NOT NULL, saved_at INTEGER NOT NULL);
            INSERT INTO recent VALUES ('Nosferatu', 5);
            PRAGMA user_version = 2;",
        )
        .expect("old database");
        let store = Store::init(conn, 10).expect("init");
        assert_eq!(store.recent_searches("1", 5), vec!["Nosferatu"]);
    }

    #[test]
    fn finished_download_is_found_for_any_source_while_its_file_exists() {
        let dir = tempfile::tempdir().expect("tempdir");
        let store = Store::open_in_memory().expect("open");
        let source = |name: &str| {
            StreamItem::parse(&json!({"url": format!("https://cdn.example.com/{name}.mkv")}), "Addon")
        };
        let add = |id: &str, video: &str, state: DownloadState, added_at: i64| {
            let file = dir.path().join(format!("{id}.mkv"));
            std::fs::write(&file, b"x").expect("file");
            let row = DownloadRow {
                id: id.into(),
                title: MetaItem { id: "tt9900001".into(), kind: "series".into(), ..MetaItem::default() },
                video_id: video.into(),
                season: Some(1),
                episode: Some(1),
                episode_name: None,
                source: source(id),
                file_path: file.to_string_lossy().into_owned(),
                size: Some(1),
                done: 1,
                state,
                error: None,
                added_at,
            };
            store.insert_download(&row).expect("insert");
            file
        };
        let find = |video: &str, from: &str, only: bool| {
            store.finished_download("tt9900001", video, &source(from), only).map(|r| r.id)
        };
        add("old", "tt9900001:1:1", DownloadState::Done, 10);
        let new = add("new", "tt9900001:1:1", DownloadState::Done, 20);
        add("half", "tt9900001:1:2", DownloadState::Paused, 30);

        assert_eq!(find("tt9900001:1:1", "other", false).as_deref(), Some("new"));
        assert_eq!(find("tt9900001:1:1", "old", false).as_deref(), Some("old"));
        assert_eq!(find("tt9900001:1:1", "other", true), None);
        assert_eq!(find("tt9900001:1:1", "old", true).as_deref(), Some("old"));
        assert_eq!(find("tt9900001:1:2", "half", false), None);
        std::fs::remove_file(new).expect("remove");
        assert_eq!(find("tt9900001:1:1", "other", false).as_deref(), Some("old"));
    }

    #[test]
    fn downloads_survive_restart_and_requeue_running() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("downloads.db");
        let title = MetaItem {
            id: "tt0013442".into(),
            kind: "movie".into(),
            name: "Nosferatu".into(),
            release_info: Some("1922".into()),
            ..MetaItem::default()
        };
        let source = StreamItem::parse(
            &json!({"name": "Direct", "url": "https://cdn.example.com/nosferatu.mkv"}),
            "Addon",
        );

        let make_row = |id: &str, state: DownloadState, added_at: i64| DownloadRow {
            id: id.into(),
            title: title.clone(),
            video_id: title.id.clone(),
            season: None,
            episode: None,
            episode_name: None,
            source: source.clone(),
            file_path: format!("Nosferatu (1922)-{id}.mkv"),
            size: Some(1_000),
            done: 250,
            state,
            error: None,
            added_at,
        };

        {
            let store = Store::open(&path).expect("open 1");
            store.insert_download(&make_row("d1", DownloadState::Running, 10)).expect("d1");
            store.insert_download(&make_row("d2", DownloadState::Paused, 20)).expect("d2");
            store.insert_download(&make_row("d3", DownloadState::Done, 30)).expect("d3");
        }

        let reopened = Store::open(&path).expect("open 2");
        assert_eq!(reopened.requeue_running_downloads().expect("requeue"), 1);
        let rows = reopened.list_downloads();
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0].state, DownloadState::Queued);
        assert_eq!(rows[0].done, 250);
        assert_eq!(rows[1].state, DownloadState::Paused);
        assert_eq!(rows[2].state, DownloadState::Done);

        reopened.clear_done_downloads().expect("clear done");
        assert_eq!(reopened.list_downloads().len(), 2);
    }
}
