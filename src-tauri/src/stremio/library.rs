use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::account::parse_iso_ms;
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
                "timesWatched": 1
            }
        }));
        assert_eq!(item.mtime, 1_700_000_000_000);
        assert_eq!(item.video_id.as_deref(), Some("tt0000001"));
        assert_eq!(item.time_offset, 12000.0);
        assert_eq!(item.duration, 60000.0);
        assert!(item.watched);
    }
}
