//! Player helpers: stats parsing, torrent stats, hover previews, media title text, and mini-player math.

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use serde::Serialize;
use serde_json::Value;

use crate::commands::lock;
use crate::http;
use crate::mpv::{self, RawStats, ThumbPlayer};
use crate::stremio::account::parse_iso_ms;
use crate::stremio::meta::Video;

const TORRENT_STATS_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TorrentStats {
    pub speed: u64,
    pub peers: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayerStats {
    pub video_codec: Option<String>,
    pub hwdec: Option<String>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub fps: Option<f64>,
    pub dropped_frames: u64,
    pub audio_codec: Option<String>,
    pub audio_channels: Option<String>,
    pub video_bitrate: Option<u64>,
    pub cache_seconds: Option<f64>,
    pub hdr: Option<String>,
    pub torrent: Option<TorrentStats>,
}

/// What kind of media is currently open: used by stats (torrents) and hover previews (non-torrents).
#[derive(Debug, Clone)]
pub enum PlayingSource {
    Local(String),
    Http { url: String, headers: BTreeMap<String, String> },
    Torrent { stats_url: String },
}

impl PlayingSource {
    pub fn torrent_stats_url(&self) -> Option<&str> {
        match self {
            PlayingSource::Torrent { stats_url } => Some(stats_url),
            _ => None,
        }
    }

    pub fn hover_target(&self) -> Option<(&str, &BTreeMap<String, String>)> {
        static EMPTY: BTreeMap<String, String> = BTreeMap::new();
        match self {
            PlayingSource::Local(path) => Some((path.as_str(), &EMPTY)),
            PlayingSource::Http { url, headers } => Some((url.as_str(), headers)),
            PlayingSource::Torrent { .. } => None,
        }
    }
}

pub fn build_stats(raw: &RawStats, torrent: Option<TorrentStats>) -> PlayerStats {
    let hwdec = raw
        .hwdec
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("no"))
        .map(String::from);
    let width = raw.width.as_deref().and_then(parse_u32).filter(|&n| n > 0);
    let height = raw.height.as_deref().and_then(parse_u32).filter(|&n| n > 0);
    let fps = raw
        .fps
        .as_deref()
        .and_then(parse_f64)
        .filter(|&v| v > 0.0)
        .map(|v| (v * 100.0).round() / 100.0);
    let dropped_frames = raw.dropped_frames.as_deref().and_then(parse_u64).unwrap_or(0);
    let audio_channels = raw
        .audio_channels
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or_else(|| {
            raw.audio_channel_count
                .as_deref()
                .and_then(parse_u32)
                .and_then(mpv::format_channel_count)
        });
    let video_bitrate = raw.video_bitrate.as_deref().and_then(parse_u64).filter(|&b| b > 0);
    let cache_seconds = raw
        .cache_seconds
        .as_deref()
        .and_then(parse_f64)
        .filter(|&v| v >= 0.0)
        .map(|v| (v * 10.0).round() / 10.0);
    let hdr = format_hdr(raw.gamma.as_deref(), raw.screen_gamma.as_deref());

    PlayerStats {
        video_codec: raw.video_codec.clone(),
        hwdec,
        width,
        height,
        fps,
        dropped_frames,
        audio_codec: raw.audio_codec.clone(),
        audio_channels,
        video_bitrate,
        cache_seconds,
        hdr,
        torrent,
    }
}

/// Nothing for a normal video. `screen` is the gamma of what goes to the screen.
pub fn format_hdr(video: Option<&str>, screen: Option<&str>) -> Option<String> {
    let name = |gamma: Option<&str>| match gamma? {
        "pq" => Some("HDR10"),
        "hlg" => Some("HLG"),
        _ => None,
    };
    let video = name(video)?;
    Some(match screen {
        None => video.to_string(),
        Some(_) if name(screen).is_some() => format!("{video}, shown in HDR"),
        Some(_) => format!("{video}, converted for this screen"),
    })
}

pub fn parse_torrent_stats(val: &Value) -> Option<TorrentStats> {
    let speed = val.get("downloadSpeed").and_then(json_u64);
    let peers = val.get("peers").and_then(json_u64).and_then(|n| u32::try_from(n).ok());
    if speed.is_none() && peers.is_none() {
        return None;
    }
    Some(TorrentStats { speed: speed.unwrap_or(0), peers: peers.unwrap_or(0) })
}

pub fn fetch_torrent_stats(url: &str) -> Option<TorrentStats> {
    let json = http::get_json(url, TORRENT_STATS_TIMEOUT).ok()?;
    parse_torrent_stats(&json)
}

pub fn loading_percent(stats: &Value) -> f64 {
    const MB: f64 = (1024 * 1024) as f64;
    let peers = stats.get("peers").and_then(json_u64).unwrap_or(0) as f64;
    let stream_len = stats.get("streamLen").and_then(json_u64).unwrap_or(0) as f64;
    let downloaded = stats.get("downloaded").and_then(json_u64).unwrap_or(0) as f64;
    let speed = stats.get("downloadSpeed").and_then(json_u64).unwrap_or(0) as f64;

    let peers_score = (peers / 8.0).min(1.0) * 20.0;
    let needed = (stream_len * 0.008).clamp(2.0 * MB, 8.0 * MB);
    let downloaded_score = (downloaded / needed).min(1.0) * 70.0;
    let speed_score = (speed / MB).min(1.0) * 10.0;
    (peers_score + downloaded_score + speed_score).min(99.0)
}

pub fn fetch_loading_percent(url: &str) -> Option<f64> {
    let json = http::get_json(url, TORRENT_STATS_TIMEOUT).ok()?;
    Some(loading_percent(&json))
}

pub fn torrent_stats_url(server: &str, info_hash: &str, file_idx: i32) -> String {
    format!("{}/{info_hash}/{file_idx}/stats.json", server.trim_end_matches('/'))
}

/// Formats the Windows media controls title: `"Name · S1 E4 · Episode title"`.
pub fn format_media_title(name: &str, video: Option<&Video>, video_id: Option<&str>) -> Option<String> {
    let title = name.trim();
    if title.is_empty() {
        return None;
    }
    if let Some(ep) = video
        && (ep.season > 0 || ep.episode > 0)
    {
        let code = format!("S{} E{}", ep.season, ep.episode);
        return match ep.title.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(ep_title) => Some(format!("{title} \u{00B7} {code} \u{00B7} {ep_title}")),
            None => Some(format!("{title} \u{00B7} {code}")),
        };
    }
    if let Some((season, episode)) = video_id.and_then(parse_episode_id) {
        return Some(format!("{title} \u{00B7} S{season} E{episode}"));
    }
    Some(title.to_string())
}

fn parse_episode_id(video_id: &str) -> Option<(i32, i32)> {
    let mut parts = video_id.rsplit(':');
    let episode: i32 = parts.next()?.parse().ok()?;
    let season: i32 = parts.next()?.parse().ok()?;
    let prefix = parts.next()?;
    if prefix.is_empty() || season < 0 || episode < 0 || (season == 0 && episode == 0) {
        return None;
    }
    Some((season, episode))
}

/// True when `video` is already released at `now_ms`. Missing or unparseable dates count as released.
pub fn is_released(video: &Video, now_ms: i64) -> bool {
    released_at(video.released.as_deref()).is_none_or(|ms| ms <= now_ms)
}

pub(crate) fn released_at(raw: Option<&str>) -> Option<i64> {
    let t = raw?.trim();
    if t.is_empty() {
        return None;
    }
    if let Some(ms) = parse_iso_ms(t) {
        return Some(ms);
    }
    if t.len() == 10 {
        return parse_iso_ms(&format!("{t}T00:00:00Z"));
    }
    None
}

/// Resolves playback start time in seconds: explicit `start_ms` always overrides saved progress.
pub fn resolve_start_seconds(start_ms: Option<u64>, from_start: bool, saved_offset_ms: Option<f64>) -> Option<f64> {
    if let Some(ms) = start_ms {
        return (ms > 0).then(|| ms as f64 / 1000.0);
    }
    if from_start {
        return None;
    }
    saved_offset_ms
        .filter(|ms| ms.is_finite() && *ms > 0.0)
        .map(|ms| ms / 1000.0)
}

pub fn subtitle_file_name(url: &str, lang: &str) -> String {
    mpv::filename_from_ref(url).unwrap_or_else(|| {
        let clean = lang.trim();
        if clean.is_empty() { "subtitle".into() } else { clean.to_string() }
    })
}

pub fn parse_pref_volume(raw: Option<&str>) -> f64 {
    raw.and_then(|s| s.trim().parse::<f64>().ok())
        .filter(|v| v.is_finite())
        .map_or(100.0, |v| v.clamp(0.0, 100.0))
}

pub fn parse_pref_speed(raw: Option<&str>) -> f64 {
    raw.and_then(|s| s.trim().parse::<f64>().ok())
        .filter(|v| v.is_finite())
        .map_or(1.0, mpv::clamp_speed)
}

/// Physical (x, y) for a mini-player tucked into the lower-right corner of a monitor's work area.
pub fn mini_position(
    work_x: i32,
    work_y: i32,
    work_w: u32,
    work_h: u32,
    win_w: u32,
    win_h: u32,
    margin: i32,
) -> (i32, i32) {
    let x = work_x
        .saturating_add(work_w as i32)
        .saturating_sub(win_w as i32)
        .saturating_sub(margin);
    let y = work_y
        .saturating_add(work_h as i32)
        .saturating_sub(win_h as i32)
        .saturating_sub(margin);
    (x.max(work_x), y.max(work_y))
}

/// Tracks "who is latest" across concurrent requests (hover pictures, overlapping play requests).
#[derive(Default)]
pub struct Latest {
    seq: AtomicU64,
}

impl Latest {
    pub fn next(&self) -> u64 {
        self.seq.fetch_add(1, Ordering::AcqRel) + 1
    }

    pub fn is_current(&self, ticket: u64) -> bool {
        self.seq.load(Ordering::Acquire) == ticket
    }

    pub fn invalidate(&self) {
        self.seq.fetch_add(1, Ordering::AcqRel);
    }
}

struct ThumbSlot {
    generation: u64,
    player: ThumbPlayer,
}

/// Dedicated hover-preview state: kept outside the main player's lock so scrubbing never stalls playback.
#[derive(Default)]
pub struct HoverState {
    latest: Latest,
    generation: AtomicU64,
    slot: Mutex<Option<ThumbSlot>>,
}

impl HoverState {
    pub fn set_generation(&self, generation: u64) {
        self.generation.store(generation, Ordering::Release);
        self.latest.invalidate();
    }

    pub fn clear(&self) {
        self.latest.invalidate();
        *lock(&self.slot) = None;
    }

    pub fn capture(
        &self,
        generation: u64,
        dll: &Path,
        cache_dir: &Path,
        source: &PlayingSource,
        seconds: f64,
    ) -> Result<Option<String>, String> {
        if !seconds.is_finite() || seconds < 0.0 {
            return Ok(None);
        }
        let Some((url, headers)) = source.hover_target() else {
            return Ok(None);
        };
        let ticket = self.latest.next();
        let still_current = || {
            self.latest.is_current(ticket) && self.generation.load(Ordering::Acquire) == generation
        };
        let mut guard = lock(&self.slot);
        if !still_current() {
            return Ok(None);
        }
        if guard.as_ref().is_some_and(|s| s.generation != generation) {
            *guard = None;
        }
        if guard.is_none() {
            let Some(player) = ThumbPlayer::open(dll, url, headers, still_current)? else {
                return Ok(None);
            };
            *guard = Some(ThumbSlot { generation, player });
        }
        if !still_current() {
            return Ok(None);
        }
        std::fs::create_dir_all(cache_dir).map_err(|e| format!("Could not prepare preview cache ({e})"))?;
        let out_file = cache_dir.join(format!("hover-{generation}-{ticket}.jpg"));
        let captured = match guard.as_ref() {
            Some(slot) => slot.player.capture(seconds, &out_file, still_current),
            None => return Ok(None),
        };
        let ok = match captured {
            Ok(ok) => ok,
            Err(_) => {
                // Drop a broken preview player so the next request can recover cleanly.
                *guard = None;
                let _ = std::fs::remove_file(&out_file);
                return Ok(None);
            }
        };
        if !ok || !still_current() {
            let _ = std::fs::remove_file(&out_file);
            return Ok(None);
        }
        let bytes = std::fs::read(&out_file);
        let _ = std::fs::remove_file(&out_file);
        let Ok(bytes) = bytes else {
            return Ok(None);
        };
        if bytes.is_empty() || !still_current() {
            return Ok(None);
        }
        Ok(Some(encode_jpeg_data_url(&bytes)))
    }
}

pub fn encode_jpeg_data_url(bytes: &[u8]) -> String {
    format!("data:image/jpeg;base64,{}", STANDARD.encode(bytes))
}

fn parse_f64(raw: &str) -> Option<f64> {
    raw.trim().parse::<f64>().ok().filter(|v| v.is_finite())
}

fn parse_u32(raw: &str) -> Option<u32> {
    raw.trim()
        .parse::<u32>()
        .ok()
        .or_else(|| parse_f64(raw).filter(|&v| v >= 0.0).map(|v| v.round() as u32))
}

fn parse_u64(raw: &str) -> Option<u64> {
    raw.trim()
        .parse::<u64>()
        .ok()
        .or_else(|| parse_f64(raw).filter(|&v| v >= 0.0).map(|v| v.round() as u64))
}

fn json_u64(v: &Value) -> Option<u64> {
    v.as_u64()
        .or_else(|| v.as_f64().filter(|n| n.is_finite() && *n >= 0.0).map(|n| n.round() as u64))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn builds_stats_and_formats_hdr_and_torrent() {
        let raw = RawStats {
            video_codec: Some("hevc".into()),
            hwdec: Some("d3d11va".into()),
            width: Some("3840".into()),
            height: Some("2160".into()),
            fps: Some("23.976024".into()),
            dropped_frames: Some("3".into()),
            audio_codec: Some("eac3".into()),
            audio_channels: None,
            audio_channel_count: Some("6".into()),
            video_bitrate: Some("18500000.4".into()),
            cache_seconds: Some("14.26".into()),
            gamma: Some("pq".into()),
            screen_gamma: Some("pq".into()),
        };
        let torrent = parse_torrent_stats(&json!({ "downloadSpeed": 5_242_880.6, "peers": 27 }));
        let stats = build_stats(&raw, torrent);
        assert_eq!(stats.video_codec.as_deref(), Some("hevc"));
        assert_eq!(stats.hwdec.as_deref(), Some("d3d11va"));
        assert_eq!(stats.width, Some(3840));
        assert_eq!(stats.height, Some(2160));
        assert_eq!(stats.fps, Some(23.98));
        assert_eq!(stats.dropped_frames, 3);
        assert_eq!(stats.audio_channels.as_deref(), Some("5.1"));
        assert_eq!(stats.video_bitrate, Some(18_500_000));
        assert_eq!(stats.cache_seconds, Some(14.3));
        assert_eq!(stats.hdr.as_deref(), Some("HDR10, shown in HDR"));
        assert_eq!(stats.torrent, Some(TorrentStats { speed: 5_242_881, peers: 27 }));

        assert_eq!(format_hdr(Some("pq"), Some("bt.1886")).as_deref(), Some("HDR10, converted for this screen"));
        assert_eq!(format_hdr(Some("hlg"), None).as_deref(), Some("HLG"));
        assert_eq!(format_hdr(Some("bt.1886"), Some("pq")), None);
        assert!(parse_torrent_stats(&json!({})).is_none());
        assert_eq!(
            torrent_stats_url("http://127.0.0.1:11470/", "abc123", 2),
            "http://127.0.0.1:11470/abc123/2/stats.json"
        );
    }

    #[test]
    fn formats_media_title_for_movies_episodes_and_fallback_ids() {
        let ep = Video {
            id: "tt9:1:4".into(),
            title: Some("The Harbor".into()),
            season: 1,
            episode: 4,
            ..Video::default()
        };
        assert_eq!(
            format_media_title("Sample Show", Some(&ep), Some("tt9:1:4")),
            Some("Sample Show \u{00B7} S1 E4 \u{00B7} The Harbor".into())
        );

        let untitled = Video { id: "tt9:2:1".into(), season: 2, episode: 1, ..Video::default() };
        assert_eq!(
            format_media_title("Sample Show", Some(&untitled), Some("tt9:2:1")),
            Some("Sample Show \u{00B7} S2 E1".into())
        );

        assert_eq!(
            format_media_title("Sample Show", None, Some("tt9:3:12")),
            Some("Sample Show \u{00B7} S3 E12".into())
        );
        assert_eq!(format_media_title("Nosferatu", None, Some("tt0013442")), Some("Nosferatu".into()));
        assert_eq!(format_media_title("   ", None, None), None);
    }

    #[test]
    fn latest_ticket_supersedes_older_requests() {
        let latest = Latest::default();
        let first = latest.next();
        assert!(latest.is_current(first));
        let second = latest.next();
        assert!(!latest.is_current(first));
        assert!(latest.is_current(second));
        latest.invalidate();
        assert!(!latest.is_current(second));
    }

    #[test]
    fn resolves_start_position_and_prefs_and_release_dates() {
        assert_eq!(resolve_start_seconds(Some(45_000), false, Some(120_000.0)), Some(45.0));
        assert_eq!(resolve_start_seconds(Some(0), false, Some(120_000.0)), None);
        assert_eq!(resolve_start_seconds(None, true, Some(120_000.0)), None);
        assert_eq!(resolve_start_seconds(None, false, Some(120_000.0)), Some(120.0));

        assert_eq!(parse_pref_volume(None), 100.0);
        assert_eq!(parse_pref_volume(Some("150")), 100.0);
        assert_eq!(parse_pref_volume(Some("-5")), 0.0);
        assert_eq!(parse_pref_volume(Some("65")), 65.0);

        assert_eq!(parse_pref_speed(None), 1.0);
        assert_eq!(parse_pref_speed(Some("1.5")), 1.5);
        assert_eq!(parse_pref_speed(Some("5.0")), 4.0);
        assert_eq!(parse_pref_speed(Some("0.1")), 0.25);

        let now = 1_765_300_000_000;
        let past = Video { released: Some("2020-05-01".into()), ..Video::default() };
        let future = Video { released: Some("2099-01-01T00:00:00Z".into()), ..Video::default() };
        let unknown = Video::default();
        assert!(is_released(&past, now));
        assert!(!is_released(&future, now));
        assert!(is_released(&unknown, now));
    }

    #[test]
    fn extracts_full_subtitle_file_name_and_computes_mini_corner() {
        assert_eq!(
            subtitle_file_name("https://subs.example.com/1/Nosferatu.1922.1080p%20BluRay.en.srt?sig=xyz", "eng"),
            "Nosferatu.1922.1080p BluRay.en.srt"
        );
        assert_eq!(subtitle_file_name("https://subs.example.com/", "eng"), "eng");
        assert_eq!(mini_position(0, 0, 1920, 1040, 480, 270, 16), (1424, 754));
        assert_eq!(mini_position(1920, 0, 1920, 1040, 480, 270, 16), (3344, 754));
        assert_eq!(mini_position(0, 0, 400, 200, 480, 270, 16), (0, 0));
        assert_eq!(encode_jpeg_data_url(b"\xff\xd8\xff"), "data:image/jpeg;base64,/9j/");
    }

    #[test]
    fn hover_skips_torrents_immediately() {
        let hover = HoverState::default();
        let torrent = PlayingSource::Torrent { stats_url: "http://127.0.0.1:11470/aa/0/stats.json".into() };
        let out = hover.capture(1, Path::new("/nowhere/libmpv-2.dll"), Path::new("/tmp"), &torrent, 30.0);
        assert_eq!(out, Ok(None));
    }

    #[test]
    fn loading_percent_scores_empty_high_middle_and_odd_fields() {
        assert_eq!(loading_percent(&json!({})), 0.0);
        assert_eq!(
            loading_percent(&json!({
                "peers": -3,
                "streamLen": null,
                "downloaded": "nope",
                "downloadSpeed": -100.0
            })),
            0.0
        );
        assert_eq!(
            loading_percent(&json!({
                "peers": 50,
                "streamLen": 2_000_000_000u64,
                "downloaded": 50_000_000u64,
                "downloadSpeed": 10_000_000u64
            })),
            99.0
        );
        // peers=4 -> 10, streamLen=500 MiB -> needed=4 MiB, downloaded=2 MiB -> 35, speed=0.5 MiB/s -> 5 => 50
        let mb = 1024 * 1024u64;
        assert_eq!(
            loading_percent(&json!({
                "peers": 4,
                "streamLen": 500 * mb,
                "downloaded": 2 * mb,
                "downloadSpeed": mb / 2
            })),
            50.0
        );
    }
}
