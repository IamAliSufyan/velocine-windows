use serde_json::{Map, Value, json};

use super::account::format_iso_ms;
use super::meta::MetaItem;

const WATCHED_AT: f64 = 0.9;

/// Updates watch progress in Stremio's library item format, keeping all unrelated fields intact.
pub fn apply(
    item: Option<&Value>,
    meta: &MetaItem,
    video_id: &str,
    pos_ms: i64,
    dur_ms: i64,
    watched_ms: i64,
    now_ms: i64,
) -> Value {
    let now = format_iso_ms(now_ms);
    let mut obj = clone_or_new(item, meta, &now);
    let s = ensure_state(&mut obj);

    let done = dur_ms > 0 && (pos_ms as f64) >= (dur_ms as f64) * WATCHED_AT;
    let same_video = s.get("video_id").and_then(Value::as_str) == Some(video_id);
    // Already counted: an earlier save of this watch passed 90% and reset the offset.
    let counted = same_video
        && s.get("flaggedWatched").and_then(Value::as_i64).unwrap_or(0) == 1
        && s.get("timeOffset").and_then(Value::as_i64).unwrap_or(0) == 0;

    if !same_video {
        s.insert("timeWatched".into(), json!(0));
        s.insert("flaggedWatched".into(), json!(0));
    }
    s.insert("timeOffset".into(), json!(if done { 0 } else { pos_ms }));
    s.insert("duration".into(), json!(dur_ms));
    s.insert("video_id".into(), json!(video_id));
    s.insert("lastWatched".into(), json!(now));

    let prev_watched = s.get("timeWatched").and_then(Value::as_i64).unwrap_or(0);
    let prev_overall = s.get("overallTimeWatched").and_then(Value::as_i64).unwrap_or(0);
    s.insert("timeWatched".into(), json!(prev_watched + watched_ms));
    s.insert("overallTimeWatched".into(), json!(prev_overall + watched_ms));

    if done && !counted {
        let times = s.get("timesWatched").and_then(Value::as_i64).unwrap_or(0);
        s.insert("timesWatched".into(), json!(times + 1));
        s.insert("flaggedWatched".into(), json!(1));
    }

    obj.insert("_mtime".into(), json!(now));
    Value::Object(obj)
}

/// Adds or removes a title in the Stremio library, keeping all other fields intact.
pub fn set_added(item: Option<&Value>, meta: &MetaItem, added: bool, now_ms: i64) -> Value {
    let now = format_iso_ms(now_ms);
    let mut obj = clone_or_new(item, meta, &now);
    obj.insert("removed".into(), json!(!added));
    obj.insert("temp".into(), json!(false));
    obj.insert("_mtime".into(), json!(now));
    Value::Object(obj)
}

/// Marks a title watched or unwatched, changing only state.timesWatched, flaggedWatched, lastWatched and _mtime.
pub fn set_watched(item: Option<&Value>, meta: &MetaItem, watched: bool, now_ms: i64) -> Value {
    let now = format_iso_ms(now_ms);
    let mut obj = clone_or_new(item, meta, &now);
    let s = ensure_state(&mut obj);
    if watched {
        let times = s.get("timesWatched").and_then(Value::as_i64).unwrap_or(0);
        s.insert("timesWatched".into(), json!(times.max(1)));
        s.insert("flaggedWatched".into(), json!(1));
        s.insert("lastWatched".into(), json!(now));
    } else {
        s.insert("timesWatched".into(), json!(0));
        s.insert("flaggedWatched".into(), json!(0));
    }
    obj.insert("_mtime".into(), json!(now));
    Value::Object(obj)
}

/// Removes a title from Continue watching by zeroing state.timeOffset; everything else stays untouched.
pub fn clear_progress(item: Option<&Value>, meta: &MetaItem, now_ms: i64) -> Value {
    let now = format_iso_ms(now_ms);
    let mut obj = clone_or_new(item, meta, &now);
    let s = ensure_state(&mut obj);
    s.insert("timeOffset".into(), json!(0));
    obj.insert("_mtime".into(), json!(now));
    Value::Object(obj)
}

pub(super) fn clone_or_new(item: Option<&Value>, meta: &MetaItem, now: &str) -> Map<String, Value> {
    if let Some(Value::Object(map)) = item {
        return map.clone();
    }
    let Value::Object(map) = new_item(meta, now) else {
        unreachable!();
    };
    map
}

pub(super) fn ensure_state(obj: &mut Map<String, Value>) -> &mut Map<String, Value> {
    let needs_state = !obj.get("state").is_some_and(Value::is_object);
    if needs_state {
        obj.insert("state".into(), empty_state());
    }
    match obj.get_mut("state") {
        Some(Value::Object(s)) => s,
        _ => unreachable!(),
    }
}

pub(super) fn new_item(meta: &MetaItem, now: &str) -> Value {
    json!({
        "_id": meta.id,
        "name": meta.name,
        "type": meta.kind,
        "poster": meta.poster,
        "posterShape": "poster",
        "removed": true,
        "temp": true,
        "_ctime": now,
        "_mtime": now,
        "state": empty_state(),
        "behaviorHints": {
            "defaultVideoId": Value::Null,
            "featuredVideoId": Value::Null,
            "hasScheduledVideos": false
        }
    })
}

pub(super) fn empty_state() -> Value {
    json!({
        "lastWatched": Value::Null,
        "timeWatched": 0,
        "timeOffset": 0,
        "overallTimeWatched": 0,
        "timesWatched": 0,
        "flaggedWatched": 0,
        "duration": 0,
        "video_id": Value::Null,
        "watched": Value::Null,
        "noNotif": false
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::stremio::library::{LibraryItem, continue_watching};

    const NOW: i64 = 1_765_250_000_000;

    fn sample_meta() -> MetaItem {
        MetaItem {
            id: "tt0013442".into(),
            kind: "movie".into(),
            name: "Nosferatu".into(),
            poster: Some("https://img.example.com/1.jpg".into()),
            ..MetaItem::default()
        }
    }

    fn sample_item() -> Value {
        json!({
            "_id": "tt0013442",
            "name": "Nosferatu",
            "type": "movie",
            "poster": "https://img.example.com/1.jpg",
            "posterShape": "poster",
            "removed": false,
            "temp": false,
            "_ctime": "2024-08-17T20:17:03.464Z",
            "_mtime": "2024-08-18T22:46:37.499Z",
            "custom": "keep me",
            "state": {
                "lastWatched": "2024-08-18T22:04:49.175Z",
                "timeWatched": 1000,
                "timeOffset": 5,
                "overallTimeWatched": 7,
                "timesWatched": 0,
                "flaggedWatched": 0,
                "duration": 0,
                "video_id": "tt0013442",
                "watched": "x:1:eJ",
                "noNotif": false
            },
            "behaviorHints": {
                "defaultVideoId": null,
                "featuredVideoId": null,
                "hasScheduledVideos": false
            }
        })
    }

    #[test]
    fn progress_keeps_other_fields() {
        let out = apply(Some(&sample_item()), &sample_meta(), "tt0013442", 60_000, 6_000_000, 30_000, NOW);
        assert_eq!(out["custom"], "keep me");
        assert_eq!(out["_ctime"], "2024-08-17T20:17:03.464Z");
        let s = &out["state"];
        assert_eq!(s["timeOffset"], 60_000);
        assert_eq!(s["duration"], 6_000_000);
        assert_eq!(s["timeWatched"], 31_000);
        assert_eq!(s["overallTimeWatched"], 30_007);
        assert_eq!(s["watched"], "x:1:eJ");
        assert_eq!(out["_mtime"], format_iso_ms(NOW));
        assert_eq!(s["lastWatched"], out["_mtime"]);
        assert_eq!(s["timesWatched"], 0);
        assert_eq!(out["removed"], false);
    }

    #[test]
    fn progress_marks_watched_once_past_90_percent_and_resets_for_new_episode() {
        let first = apply(Some(&sample_item()), &sample_meta(), "tt0013442", 5_500_000, 6_000_000, 1000, NOW);
        assert_eq!(first["state"]["timesWatched"], 1);
        assert_eq!(first["state"]["flaggedWatched"], 1);
        assert_eq!(first["state"]["timeOffset"], 0);

        let second = apply(Some(&first), &sample_meta(), "tt0013442", 5_530_000, 6_000_000, 30_000, NOW + 30_000);
        let third = apply(Some(&second), &sample_meta(), "tt0013442", 5_560_000, 6_000_000, 30_000, NOW + 60_000);
        assert_eq!(third["state"]["timesWatched"], 1);

        let next_ep = apply(Some(&first), &sample_meta(), "tt0013442:1:2", 60_000, 6_000_000, 30_000, NOW + 30_000);
        assert_eq!(next_ep["state"]["timeWatched"], 30_000);
        assert_eq!(next_ep["state"]["flaggedWatched"], 0);
        assert_eq!(next_ep["state"]["timesWatched"], 1);
        assert_eq!(next_ep["state"]["timeOffset"], 60_000);
    }

    #[test]
    fn progress_creates_new_item_with_required_fields() {
        let out = apply(None, &sample_meta(), "tt0013442", 60_000, 6_000_000, 1000, NOW);
        for key in ["_id", "name", "type", "poster", "posterShape", "removed", "temp", "_ctime", "_mtime", "state", "behaviorHints"] {
            assert!(out.get(key).is_some(), "missing {key}");
        }
        assert_eq!(out["removed"], true);
        assert_eq!(out["temp"], true);
        for key in ["lastWatched", "timeWatched", "timeOffset", "overallTimeWatched", "timesWatched", "flaggedWatched", "duration", "video_id", "watched", "noNotif"] {
            assert!(out["state"].get(key).is_some(), "missing state.{key}");
        }
        assert_eq!(out["state"]["timeOffset"], 60_000);
    }

    #[test]
    fn library_edits_preserve_unknown_fields_and_leave_input_unchanged() {
        let watched = json!({
            "_id": "tt0013442",
            "type": "movie",
            "name": "Nosferatu",
            "removed": true,
            "temp": true,
            "_mtime": "2026-01-01T00:00:00Z",
            "customTop": "keep-me",
            "state": { "timeOffset": 5000, "video_id": "tt0013442", "timesWatched": 0, "flaggedWatched": 0, "customState": 42 }
        });
        let added = set_added(Some(&watched), &sample_meta(), true, 1_765_300_000_000);
        assert_eq!(added["removed"], false);
        assert_eq!(added["temp"], false);
        assert_eq!(added["state"]["timeOffset"], 5000);
        assert_eq!(added["_mtime"], "2025-12-09T17:06:40Z");
        assert_eq!(watched["removed"], true);

        let removed = set_added(Some(&added), &sample_meta(), false, 1_765_300_001_000);
        assert_eq!(removed["removed"], true);
        assert!(!LibraryItem::parse(&removed).temp);

        let marked = set_watched(Some(&watched), &sample_meta(), true, 1_765_300_000_000);
        assert_eq!(marked["state"]["timesWatched"], 1);
        assert_eq!(marked["state"]["flaggedWatched"], 1);
        assert_eq!(marked["state"]["lastWatched"], "2025-12-09T17:06:40Z");
        assert_eq!(marked["customTop"], "keep-me");
        assert_eq!(marked["state"]["customState"], 42);
        assert!(LibraryItem::parse(&marked).watched);

        let unmarked = set_watched(Some(&marked), &sample_meta(), false, 1_765_300_001_000);
        assert_eq!(unmarked["state"]["timesWatched"], 0);
        assert_eq!(unmarked["state"]["flaggedWatched"], 0);
        assert!(!LibraryItem::parse(&unmarked).watched);

        let cleared = clear_progress(Some(&marked), &sample_meta(), 1_765_300_002_000);
        assert_eq!(cleared["state"]["timeOffset"], 0);
        assert_eq!(cleared["customTop"], "keep-me");
        assert!(continue_watching(&[LibraryItem::parse(&cleared)], 10).is_empty());
    }
}
