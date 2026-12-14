use std::collections::{HashMap, HashSet};
use std::io::Read;

use base64::Engine;
use flate2::{Compression, read::ZlibDecoder, write::ZlibEncoder};
use serde_json::{Map, Value, json};

use super::account::{format_iso_ms, parse_iso_ms};
use super::meta::{MetaItem, Video};
use super::progress;

const MAX_BYTES: usize = 256 * 1024;

/// Reads watched video IDs from a library item, using the supplied Stremio video order.
pub fn watched_ids(item: &Value, videos: &[Video]) -> HashSet<String> {
    let ids = ordered_ids(videos);
    let encoded = item.get("state").and_then(|s| s.get("watched")).and_then(Value::as_str);
    let bits = WatchedBits::parse(encoded, ids);
    if bits.writable { bits.watched_ids() } else { HashSet::new() }
}

/// Marks one or more episodes and returns the updated item. Returns None for unreadable stored marks.
pub fn mark_episodes(
    item: Option<&Value>, meta: &MetaItem, videos: &[Video], video_ids: &[String], watched: bool, now_ms: i64,
) -> Option<Value> {
    let now = format_iso_ms(now_ms);
    let mut obj = progress::clone_or_new(item, meta, &now);
    let state = progress::ensure_state(&mut obj);
    let encoded = state.get("watched").and_then(Value::as_str);
    let mut bits = WatchedBits::parse(encoded, ordered_ids(videos));
    if !bits.writable { return None; }
    for id in video_ids { bits.set_watched(id, watched); }
    state.insert("watched".into(), bits.encode().map_or(Value::Null, Value::String));

    if watched {
        let last_id = video_ids.last().map(String::as_str);
        let last_watched = state.get("lastWatched").and_then(Value::as_str)
            .and_then(parse_iso_ms).unwrap_or(i64::MIN);
        if let Some(id) = last_id
            && let Some(video) = videos.iter().find(|v| v.id == id)
            && let Some(released) = video.released.as_deref()
            && parse_iso_ms(released).unwrap_or(i64::MIN) > last_watched
        { state.insert("lastWatched".into(), json!(released)); }

        let current = state.get("video_id").and_then(Value::as_str);
        let mut list = videos.to_vec();
        list.sort_by_key(|v| (if v.season == 0 { i32::MAX } else { v.season }, v.episode));
        if let Some(at) = list.iter().position(|v| Some(v.id.as_str()) == current && video_ids.iter().any(|id| id == &v.id)) {
            move_past(state, &list, at, &bits, now_ms);
        }
    }
    obj.insert("_mtime".into(), json!(now));
    Some(Value::Object(obj))
}

fn ordered_ids(videos: &[Video]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut ordered = videos.to_vec();
    ordered.sort_by_key(|v| (if v.season == 0 { i32::MAX } else { v.season }, v.episode));
    ordered.into_iter().filter_map(|v| {
        if v.season < 0 || v.episode <= 0 || v.id.is_empty() || !seen.insert(v.id.clone()) { None }
        else { Some(v.id) }
    }).collect()
}

fn move_past(state: &mut Map<String, Value>, videos: &[Video], at: usize, bits: &WatchedBits, now_ms: i64) {
    for i in at + 1..videos.len() {
        let next = &videos[i];
        let prev = &videos[i - 1];
        if (next.season == 0 && prev.season != 0)
            || next.released.as_deref().and_then(parse_iso_ms).unwrap_or(i64::MIN) > now_ms { break; }
        if bits.is_watched(&next.id) { continue; }
        state.insert("video_id".into(), json!(next.id));
        let overall = state.get("overallTimeWatched").and_then(Value::as_i64).unwrap_or(0);
        let current = state.get("timeWatched").and_then(Value::as_i64).unwrap_or(0);
        state.insert("overallTimeWatched".into(), json!(overall + current));
        state.insert("timeWatched".into(), json!(0));
        state.insert("flaggedWatched".into(), json!(0));
        state.insert("timeOffset".into(), json!(1));
        return;
    }
    state.insert("timeOffset".into(), json!(0));
}

#[derive(Debug)]
struct WatchedBits { ids: Vec<String>, index: HashMap<String, usize>, bits: Vec<bool>, writable: bool }

impl WatchedBits {
    fn parse(encoded: Option<&str>, ids: Vec<String>) -> Self {
        let mut out = Self { index: ids.iter().enumerate().map(|(i, id)| (id.clone(), i)).collect(), bits: vec![false; ids.len()], writable: !ids.is_empty(), ids, };
        let Some(s) = encoded.map(str::trim).filter(|s| !s.is_empty()) else { return out; };
        let Some(last) = s.rfind(':') else { out.writable = false; return out; };
        let Some(prev) = s[..last].rfind(':') else { out.writable = false; return out; };
        let anchor = &s[..prev];
        let Ok(anchor_len) = s[prev + 1..last].parse::<usize>() else { out.writable = false; return out; };
        let Ok(compressed) = base64::engine::general_purpose::STANDARD.decode(&s[last + 1..]) else { out.writable = false; return out; };
        let Some(anchor_idx) = out.ids.iter().position(|id| id == anchor) else { out.writable = false; return out; };
        let max_out = MAX_BYTES.min(((anchor_len.saturating_add(7)) / 8).saturating_add(64).max(1024));
        if anchor_len == 0 || s[last + 1..].is_empty() { out.writable = false; return out; }
        let decoder = ZlibDecoder::new(compressed.as_slice());
        let mut raw = Vec::new();
        if decoder.take(max_out as u64 + 1).read_to_end(&mut raw).is_err() || raw.len() > max_out {
            out.writable = false; return out;
        }
        let offset = (anchor_len - 1) as i128 - anchor_idx as i128;
        for i in 0..out.ids.len() {
            let old = i as i128 + offset;
            if old >= 0 && (old as usize) < anchor_len && (old as usize / 8) < raw.len() {
                out.bits[i] = raw[old as usize / 8] & (1 << (old as usize % 8)) != 0;
            }
        }
        out
    }

    fn is_watched(&self, id: &str) -> bool { self.index.get(id).is_some_and(|i| self.bits[*i]) }
    fn set_watched(&mut self, id: &str, value: bool) { if let Some(i) = self.index.get(id) { self.bits[*i] = value; } }
    fn watched_ids(&self) -> HashSet<String> { self.ids.iter().enumerate().filter(|(i, _)| self.bits[*i]).map(|(_, id)| id.clone()).collect() }
    fn encode(&self) -> Option<String> {
        if !self.writable { return None; }
        let last = self.bits.iter().rposition(|b| *b)?;
        let mut raw = vec![0u8; self.ids.len().div_ceil(8)];
        for (i, bit) in self.bits.iter().enumerate() { if *bit { raw[i / 8] |= 1 << (i % 8); } }
        let mut encoder = ZlibEncoder::new(Vec::new(), Compression::default());
        if std::io::Write::write_all(&mut encoder, &raw).is_err() { return None; }
        let compressed = encoder.finish().ok()?;
        Some(format!("{}:{}:{}", self.ids[last], last + 1, base64::engine::general_purpose::STANDARD.encode(compressed)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn videos() -> Vec<Video> {
        vec![
            Video { id: "series:1:1".into(), season: 1, episode: 1, released: Some("2020-01-01T00:00:00Z".into()), ..Video::default() },
            Video { id: "series:1:2".into(), season: 1, episode: 2, released: Some("2020-01-02T00:00:00Z".into()), ..Video::default() },
            Video { id: "series:2:1".into(), season: 2, episode: 1, released: Some("2020-01-03T00:00:00Z".into()), ..Video::default() },
        ]
    }
    fn meta() -> MetaItem { MetaItem { id: "series".into(), kind: "series".into(), name: "Series".into(), ..MetaItem::default() } }

    #[test]
    fn bitfield_round_trips_and_shifts_with_insertions() {
        let ids = vec!["series:1:1".into(), "series:1:2".into(), "series:0:1".into()];
        let mut bits = WatchedBits::parse(None, ids.clone());
        bits.set_watched(&ids[0], true); bits.set_watched(&ids[2], true);
        let encoded = bits.encode().expect("encoded");
        assert!(WatchedBits::parse(Some(&encoded), ids).is_watched("series:1:1"));
        let shifted = WatchedBits::parse(Some(&encoded), vec!["series:1:0".into(), "series:1:1".into(), "series:1:2".into(), "series:0:1".into()]);
        assert!(shifted.is_watched("series:1:1")); assert!(shifted.is_watched("series:0:1"));
    }

    #[test]
    fn editing_preserves_fields_and_moves_continue_point() {
        let item = json!({"custom":"kept","state":{"video_id":"series:1:1","timeOffset":123,"timeWatched":50,"overallTimeWatched":10,"watched":null}});
        let out = mark_episodes(Some(&item), &meta(), &videos(), &["series:1:1".into(), "series:1:2".into()], true, 1_800_000_000_000).expect("editable");
        assert_eq!(out["custom"], "kept");
        assert_eq!(out["state"]["video_id"], "series:2:1");
        assert_eq!(out["state"]["overallTimeWatched"], 60);
        assert_eq!(watched_ids(&out, &videos()).len(), 2);
    }

    #[test]
    fn unreadable_bitfield_is_not_overwritten() {
        let item = json!({"state":{"watched":"bad"}});
        assert!(mark_episodes(Some(&item), &meta(), &videos(), &["series:1:1".into()], true, 0).is_none());
    }
}
