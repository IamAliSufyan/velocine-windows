use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::account::parse_iso_ms;
use super::meta::{MetaDetail, MetaItem};
use super::str_field;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryItem {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub name: String,
    pub poster: Option<String>,
    pub video_id: Option<String>,
    pub watched_bits: Option<String>,
    #[serde(default)]
    pub last_watched: Option<String>,
    pub removed: bool,
    pub temp: bool,
    pub watched: bool,
    pub mtime: i64,
    pub time_offset: f64,
    pub duration: f64,
}

impl LibraryItem {
    pub fn parse(obj: &Value) -> Self {
        let state = obj.get("state").filter(|v| v.is_object());
        let times_watched = state
            .and_then(|s| s.get("timesWatched"))
            .and_then(Value::as_i64)
            .unwrap_or(0);
        let flagged_watched = state
            .and_then(|s| s.get("flaggedWatched"))
            .and_then(Value::as_i64)
            .unwrap_or(0);

        Self {
            id: obj.get("_id").and_then(Value::as_str).unwrap_or("").to_string(),
            kind: obj.get("type").and_then(Value::as_str).unwrap_or("").to_string(),
            name: obj.get("name").and_then(Value::as_str).unwrap_or("").to_string(),
            poster: str_field(obj, "poster"),
            video_id: state.and_then(|s| str_field(s, "video_id")),
            watched_bits: state.and_then(|s| str_field(s, "watched")),
            last_watched: state.and_then(|s| str_field(s, "lastWatched")),
            removed: obj.get("removed").and_then(Value::as_bool).unwrap_or(false),
            temp: obj.get("temp").and_then(Value::as_bool).unwrap_or(false),
            watched: times_watched > 0 || flagged_watched > 0,
            mtime: parse_mtime(obj.get("_mtime")),
            time_offset: state
                .and_then(|s| s.get("timeOffset"))
                .and_then(Value::as_f64)
                .unwrap_or(0.0),
            duration: state
                .and_then(|s| s.get("duration"))
                .and_then(Value::as_f64)
                .unwrap_or(0.0),
        }
    }
}

/// Titles started and not finished, newest first (at most `max`).
pub fn continue_watching(library: &[LibraryItem], max: usize) -> Vec<LibraryItem> {
    let mut out: Vec<LibraryItem> = library
        .iter()
        .filter(|i| i.time_offset > 0.0 && (!i.removed || i.temp))
        .cloned()
        .collect();
    out.sort_by_key(|a| std::cmp::Reverse(a.mtime));
    out.truncate(max);
    out
}

/// "S1 E3 · 12 min left" or "48 min left", or None when duration is unknown.
pub fn continue_subtitle(item: &LibraryItem) -> Option<String> {
    if item.duration <= 0.0 {
        return None;
    }
    let left_ms = (item.duration - item.time_offset).round().max(0.0) as i64;
    let mins = ((left_ms + 30_000) / 60_000).max(1);
    let left = format!("{mins} min left");
    match episode_label(&item.kind, item.video_id.as_deref()) {
        Some(ep) => Some(format!("{ep} · {left}")),
        None => Some(left),
    }
}

/// "S1 E3" when video_id is a series episode id like "tt123:1:3", else None.
pub fn episode_label(kind: &str, video_id: Option<&str>) -> Option<String> {
    if kind != "series" {
        return None;
    }
    let parts: Vec<&str> = video_id?.split(':').collect();
    if parts.len() < 3 {
        return None;
    }
    let season: i32 = parts[parts.len() - 2].parse().ok()?;
    let episode: i32 = parts[parts.len() - 1].parse().ok()?;
    if season > 0 && episode > 0 {
        Some(format!("S{season} E{episode}"))
    } else {
        None
    }
}

/// Best 16:9 image for a Continue watching card: episode still, else background, else poster.
pub fn card_image(item: &LibraryItem, cached: Option<&MetaDetail>) -> Option<String> {
    if let (Some(detail), Some(vid)) = (cached, item.video_id.as_deref()) {
        for v in &detail.videos {
            if v.id == vid
                && let Some(thumb) = v.thumbnail.as_deref().filter(|s| !s.is_empty())
            {
                return Some(thumb.to_string());
            }
        }
    }
    if let Some(detail) = cached
        && let Some(wide) = detail.item.wide_image()
    {
        return Some(wide);
    }
    let fallback = MetaItem {
        id: item.id.clone(),
        kind: item.kind.clone(),
        name: item.name.clone(),
        poster: item.poster.clone(),
        ..MetaItem::default()
    };
    fallback.wide_image()
}

fn parse_mtime(v: Option<&Value>) -> i64 {
    match v {
        Some(Value::Number(n)) => n
            .as_i64()
            .or_else(|| n.as_f64().map(|f| f as i64))
            .unwrap_or(0),
        Some(Value::String(s)) => parse_iso_ms(s).unwrap_or(0),
        _ => 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn cw_item(id: &str, mtime: &str, offset: f64, removed: bool, temp: bool) -> LibraryItem {
        LibraryItem::parse(&json!({
            "_id": id,
            "type": "movie",
            "name": id,
            "removed": removed,
            "temp": temp,
            "_mtime": mtime,
            "state": { "timeOffset": offset, "duration": 5_000_000 }
        }))
    }

    #[test]
    fn parses_library_item_missing_state() {
        let item = LibraryItem::parse(&json!({
            "_id": "tt0013442",
            "type": "movie",
            "name": "Nosferatu",
            "_mtime": "2026-12-01T10:00:00.000Z"
        }));
        assert_eq!(item.id, "tt0013442");
        assert_eq!(item.time_offset, 0.0);
        assert!(item.video_id.is_none());
        assert!(item.last_watched.is_none());
        assert!(!item.removed);
        assert!(!item.watched);
        assert!(item.mtime > 0);
    }

    #[test]
    fn parses_library_item_with_state() {
        let item = LibraryItem::parse(&json!({
            "_id": "tt0000001",
            "type": "movie",
            "name": "Carmencita",
            "_mtime": 1_700_000_000_000_i64,
            "state": {
                "video_id": "tt0000001",
                "timeOffset": 12000,
                "duration": 60000,
                "timesWatched": 1,
                "lastWatched": "2026-12-01T10:00:00.000Z"
            }
        }));
        assert_eq!(item.mtime, 1_700_000_000_000);
        assert_eq!(item.video_id.as_deref(), Some("tt0000001"));
        assert_eq!(item.last_watched.as_deref(), Some("2026-12-01T10:00:00.000Z"));
        assert_eq!(item.time_offset, 12000.0);
        assert_eq!(item.duration, 60000.0);
        assert!(item.watched);
    }

    #[test]
    fn continue_watching_newest_first() {
        let out = continue_watching(
            &[
                cw_item("a", "2026-12-01T00:00:00Z", 10.0, false, false),
                cw_item("b", "2026-12-03T00:00:00Z", 10.0, false, false),
                cw_item("c", "2026-12-02T00:00:00Z", 10.0, true, true),
            ],
            20,
        );
        assert_eq!(out.iter().map(|i| i.id.as_str()).collect::<Vec<_>>(), ["b", "c", "a"]);
        assert_eq!(continue_watching(&out, 2).len(), 2);
    }

    #[test]
    fn continue_watching_skips_zero_progress_and_removed() {
        let out = continue_watching(
            &[
                cw_item("zero", "2026-12-01T00:00:00Z", 0.0, false, false),
                cw_item("removed", "2026-12-01T00:00:00Z", 50.0, true, false),
                cw_item("ok", "2026-12-01T00:00:00Z", 50.0, false, false),
            ],
            20,
        );
        assert_eq!(out.iter().map(|i| i.id.as_str()).collect::<Vec<_>>(), ["ok"]);
    }

    #[test]
    fn subtitle_shows_series_episode_and_minutes_left() {
        let ep = LibraryItem::parse(&json!({
            "_id": "tt0001",
            "type": "series",
            "name": "Sample Show",
            "state": { "video_id": "tt0001:1:3", "timeOffset": 1_080_000, "duration": 1_800_000 }
        }));
        assert_eq!(continue_subtitle(&ep).as_deref(), Some("S1 E3 · 12 min left"));

        let movie = LibraryItem::parse(&json!({
            "_id": "tt0013442",
            "type": "movie",
            "name": "Nosferatu",
            "state": { "timeOffset": 720_000, "duration": 3_600_000 }
        }));
        assert_eq!(continue_subtitle(&movie).as_deref(), Some("48 min left"));

        let unknown = LibraryItem::parse(&json!({
            "_id": "tt0000001",
            "type": "movie",
            "name": "Carmencita",
            "state": { "timeOffset": 60_000, "duration": 0 }
        }));
        assert!(continue_subtitle(&unknown).is_none());
    }

    #[test]
    fn card_image_prefers_episode_still_then_background_then_poster() {
        let ep = LibraryItem::parse(&json!({
            "_id": "tt0001",
            "type": "series",
            "name": "Sample Show",
            "poster": "https://img.example.com/poster.jpg",
            "state": { "video_id": "tt0001:1:3", "timeOffset": 1000, "duration": 60000 }
        }));
        let with_still = MetaDetail::parse(&json!({
            "id": "tt0001",
            "type": "series",
            "name": "Sample Show",
            "background": "https://img.example.com/bg.jpg",
            "videos": [{"id": "tt0001:1:3", "season": 1, "episode": 3, "thumbnail": "https://img.example.com/still.jpg"}]
        }));
        assert_eq!(card_image(&ep, Some(&with_still)).as_deref(), Some("https://img.example.com/still.jpg"));

        let bg_only = MetaDetail::parse(&json!({
            "id": "tt0001",
            "type": "series",
            "name": "Sample Show",
            "background": "https://img.example.com/bg.jpg"
        }));
        assert_eq!(card_image(&ep, Some(&bg_only)).as_deref(), Some("https://img.example.com/bg.jpg"));

        let non_imdb = LibraryItem::parse(&json!({
            "_id": "custom:1",
            "type": "movie",
            "name": "Local Film",
            "poster": "https://img.example.com/p.jpg",
            "state": { "timeOffset": 1000, "duration": 60000 }
        }));
        assert_eq!(card_image(&non_imdb, None).as_deref(), Some("https://img.example.com/p.jpg"));
    }
}
