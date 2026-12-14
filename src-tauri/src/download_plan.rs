//! Pure download helpers: Windows-safe file naming, folder safety, resume decisions,
//! queue ordering, restart recovery, and season plan summaries.

use std::collections::HashSet;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

use serde::Serialize;

use crate::store::{DownloadRow, DownloadState};
use crate::stremio::meta::{MetaItem, Video};
use crate::stremio::season_plan::{Pick, SeasonPlan};
use crate::stremio::streams::StreamItem;

pub const MAX_CONCURRENT: usize = 2;
pub const MAX_RETRIES: u32 = 5;
const MAX_SEGMENT_CHARS: usize = 100;

const VIDEO_EXTS: &[&str] = &["mkv", "mp4", "m4v", "webm", "avi", "mov", "ts"];
const RESERVED_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ResumeAction {
    Continue { start: u64, total: Option<u64> },
    Restart { total: Option<u64> },
    Finish { total: u64 },
    Fail { retryable: bool, message: String },
}

pub type ContentRange = (Option<(u64, u64)>, Option<u64>);

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SeasonDownloadPlan {
    pub picks: Vec<Pick>,
    pub missing: Vec<Video>,
    pub have: Vec<Video>,
    pub total_gb: f64,
    pub unknown_sizes: usize,
}

impl SeasonDownloadPlan {
    pub fn from_plan(plan: SeasonPlan) -> Self {
        let total_gb = plan.total_gb();
        let unknown_sizes = plan.unknown_sizes();
        Self {
            picks: plan.picks,
            missing: plan.missing,
            have: plan.have,
            total_gb,
            unknown_sizes,
        }
    }
}

/// Maps a candidate extension string to a known video extension, if recognized.
pub fn known_video_ext(raw: &str) -> Option<&'static str> {
    let lower = raw.trim().trim_start_matches('.').to_ascii_lowercase();
    VIDEO_EXTS.iter().copied().find(|&ext| ext == lower)
}

/// Extracts a known video extension from a Content-Type header value.
pub fn ext_from_content_type(header: &str) -> Option<&'static str> {
    let mime = header.split(';').next()?.trim().to_ascii_lowercase();
    match mime.as_str() {
        "video/x-matroska" | "application/x-matroska" => Some("mkv"),
        "video/mp4" => Some("mp4"),
        "video/x-m4v" => Some("m4v"),
        "video/webm" => Some("webm"),
        "video/x-msvideo" | "video/avi" | "video/msvideo" => Some("avi"),
        "video/quicktime" => Some("mov"),
        "video/mp2t" => Some("ts"),
        _ => None,
    }
}

/// Extracts a known video extension from a source's URL path or title/name lines.
pub fn ext_from_source(source: &StreamItem) -> Option<&'static str> {
    if let Some(url) = source.url.as_deref() {
        let clean = url.split(['?', '#']).next().unwrap_or("");
        if let Some(seg) = clean.rsplit('/').next()
            && let Some((_, ext)) = seg.rsplit_once('.')
            && let Some(known) = known_video_ext(ext)
        {
            return Some(known);
        }
    }
    for text in [source.title.as_deref(), source.name.as_deref()]
        .into_iter()
        .flatten()
    {
        for line in text.lines() {
            let trimmed = line
                .trim()
                .trim_matches(|c: char| matches!(c, '"' | '\'' | ')' | ']'));
            if let Some((_, ext)) = trimmed.rsplit_once('.')
                && let Some(known) = known_video_ext(ext)
            {
                return Some(known);
            }
        }
    }
    None
}

/// Cleans a single Windows path segment (folder name or file stem).
pub fn sanitize_segment(raw: &str) -> String {
    let mut cleaned = String::with_capacity(raw.len());
    let mut prev_space = false;
    for ch in raw.chars() {
        if ch.is_control() {
            continue;
        }
        let c = if matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') {
            ' '
        } else {
            ch
        };
        if c.is_whitespace() {
            if !prev_space {
                cleaned.push(' ');
                prev_space = true;
            }
        } else {
            cleaned.push(c);
            prev_space = false;
        }
    }

    let trimmed = trim_segment(&cleaned);
    let truncated: String = trimmed.chars().take(MAX_SEGMENT_CHARS).collect();
    let mut out = trim_segment(&truncated).to_string();

    if out.is_empty() || out.chars().all(|c| c == '.') {
        return "Video".to_string();
    }

    // Windows reserves device names even when followed by a dot (e.g. "CON.mkv").
    let stem = out.split('.').next().unwrap_or("").trim_end();
    if is_reserved_device_name(stem) {
        if let Some(dot) = out.find('.') {
            out.insert(dot, '_');
        } else {
            out.push('_');
        }
    }
    out
}

fn trim_segment(s: &str) -> &str {
    s.trim_start_matches(|c: char| c.is_whitespace() || c == '.')
        .trim_end_matches(|c: char| c.is_whitespace() || c == '.')
}

fn is_reserved_device_name(stem: &str) -> bool {
    let upper = stem.to_ascii_uppercase();
    RESERVED_NAMES.contains(&upper.as_str())
}

fn release_year(info: Option<&str>) -> Option<&str> {
    let s = info?.trim();
    let prefix = s.get(0..4)?;
    if prefix.bytes().all(|b| b.is_ascii_digit()) {
        let y: u32 = prefix.parse().ok()?;
        if (1880..=2100).contains(&y) {
            return Some(prefix);
        }
    }
    None
}

/// Builds the relative path inside the download folder for a movie or episode.
pub fn relative_path(
    title: &MetaItem,
    season: Option<i32>,
    episode: Option<i32>,
    ext: Option<&str>,
) -> PathBuf {
    let ext = ext.and_then(known_video_ext).unwrap_or("mp4");
    let show = sanitize_segment(&title.name);
    match (season, episode) {
        (Some(s), Some(e)) => {
            let s = s.max(0);
            let e = e.max(0);
            let file_stem = sanitize_segment(&format!("{show} S{s:02}E{e:02}"));
            PathBuf::from(&show)
                .join(format!("Season {s}"))
                .join(format!("{file_stem}.{ext}"))
        }
        _ => {
            let stem = match release_year(title.release_info.as_deref()) {
                Some(year) => sanitize_segment(&format!("{show} ({year})")),
                None => show,
            };
            PathBuf::from(format!("{stem}.{ext}"))
        }
    }
}

/// Resolves a safe, non-escaping destination path inside `root`.
pub fn target_path(
    root: &Path,
    title: &MetaItem,
    season: Option<i32>,
    episode: Option<i32>,
    ext: Option<&str>,
    reserved: &HashSet<PathBuf>,
) -> Result<PathBuf, String> {
    let rel = relative_path(title, season, episode, ext);
    let desired = root.join(rel);
    if !is_within_folder(root, &desired) {
        return Err("Download path is outside the download folder.".to_string());
    }
    let unique = unique_path(&desired, reserved);
    if !is_within_folder(root, &unique) {
        return Err("Download path is outside the download folder.".to_string());
    }
    Ok(unique)
}

/// True when `candidate` is strictly inside `root` without traversal or symlink escape.
pub fn is_within_folder(root: &Path, candidate: &Path) -> bool {
    let Ok(rel) = candidate.strip_prefix(root) else {
        return false;
    };
    let mut count = 0usize;
    for comp in rel.components() {
        match comp {
            Component::Normal(_) => count += 1,
            _ => return false,
        }
    }
    if count == 0 {
        return false;
    }
    if let Ok(canon_root) = fs::canonicalize(root)
        && let Some(existing) = existing_ancestor(candidate)
        && let Ok(canon_existing) = fs::canonicalize(existing)
    {
        return canon_existing.starts_with(&canon_root);
    }
    true
}

pub fn existing_ancestor(path: &Path) -> Option<PathBuf> {
    let mut cur = Some(path);
    while let Some(p) = cur {
        if p.exists() {
            return Some(p.to_path_buf());
        }
        cur = p.parent();
    }
    None
}

/// Appends `.part` without replacing the file's video extension.
pub fn part_path(path: &Path) -> PathBuf {
    let mut os = path.as_os_str().to_os_string();
    os.push(".part");
    PathBuf::from(os)
}

/// Never overwrites an existing file, `.part` file, or already-reserved download path: adds " (2)".
pub fn unique_path(desired: &Path, reserved: &HashSet<PathBuf>) -> PathBuf {
    let exists = |p: &Path| p.exists() || p.symlink_metadata().is_ok();
    let taken = |p: &Path| reserved.contains(p) || exists(p) || exists(&part_path(p));
    if !taken(desired) {
        return desired.to_path_buf();
    }
    let parent = desired.parent().unwrap_or_else(|| Path::new(""));
    let stem = desired
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "Video".to_string());
    let ext = desired
        .extension()
        .map(|s| s.to_string_lossy().into_owned());
    for n in 2u32.. {
        let name = match &ext {
            Some(e) if !e.is_empty() => format!("{stem} ({n}).{e}"),
            _ => format!("{stem} ({n})"),
        };
        let candidate = parent.join(name);
        if !taken(&candidate) {
            return candidate;
        }
    }
    desired.to_path_buf()
}

/// Parses an HTTP Content-Range header such as `bytes 100-199/200` or `bytes */200`.
pub fn parse_content_range(header: &str) -> Option<ContentRange> {
    let rest = header.trim().strip_prefix("bytes ")?.trim();
    let (range_part, total_part) = rest.split_once('/')?;
    let total = match total_part.trim() {
        "*" => None,
        n => Some(n.parse::<u64>().ok()?),
    };
    let span = if range_part.trim() == "*" {
        None
    } else {
        let (a, b) = range_part.trim().split_once('-')?;
        let start = a.trim().parse::<u64>().ok()?;
        let end = b.trim().parse::<u64>().ok()?;
        if end < start {
            return None;
        }
        Some((start, end))
    };
    Some((span, total))
}

/// Decides how to handle an HTTP response for a fresh or resumed download.
pub fn resume_decision(
    status: u16,
    existing_bytes: u64,
    content_length: Option<u64>,
    content_range: Option<&str>,
    known_size: Option<u64>,
) -> ResumeAction {
    let parsed_range = content_range.and_then(parse_content_range);
    match status {
        206 => {
            if let Some((Some((start, _)), cr_total)) = parsed_range {
                let total = cr_total.or_else(|| content_length.map(|n| start.saturating_add(n)));
                if start == existing_bytes {
                    if existing_bytes == 0 {
                        ResumeAction::Restart { total }
                    } else {
                        ResumeAction::Continue { start, total }
                    }
                } else if start == 0 {
                    ResumeAction::Restart { total }
                } else {
                    ResumeAction::Fail {
                        retryable: true,
                        message: "Server sent an unexpected byte range.".to_string(),
                    }
                }
            } else if existing_bytes == 0 {
                ResumeAction::Restart {
                    total: content_length,
                }
            } else {
                let total = content_length
                    .map(|n| existing_bytes.saturating_add(n))
                    .or(known_size);
                ResumeAction::Continue {
                    start: existing_bytes,
                    total,
                }
            }
        }
        200 => ResumeAction::Restart {
            total: content_length,
        },
        416 => {
            let total = parsed_range.and_then(|(_, t)| t).or(known_size);
            if existing_bytes > 0 && total == Some(existing_bytes) {
                ResumeAction::Finish {
                    total: existing_bytes,
                }
            } else {
                ResumeAction::Fail {
                    retryable: false,
                    message: "Server rejected the saved resume position (HTTP 416).".to_string(),
                }
            }
        }
        408 | 429 | 500..=599 => ResumeAction::Fail {
            retryable: true,
            message: format!("Server returned HTTP {status}."),
        },
        401 | 403 => ResumeAction::Fail {
            retryable: false,
            message: format!("The server refused the download (HTTP {status})."),
        },
        404 | 410 => ResumeAction::Fail {
            retryable: false,
            message: format!("The video file could not be found (HTTP {status})."),
        },
        _ => ResumeAction::Fail {
            retryable: false,
            message: format!("Download failed (HTTP {status})."),
        },
    }
}

/// Chooses which queued downloads may start next without exceeding `max_concurrent`.
pub fn next_to_start(rows: &[DownloadRow], max_concurrent: usize) -> Vec<String> {
    let running = rows
        .iter()
        .filter(|r| r.state == DownloadState::Running)
        .count();
    let slots = max_concurrent.saturating_sub(running);
    if slots == 0 {
        return Vec::new();
    }
    let mut queued: Vec<&DownloadRow> = rows
        .iter()
        .filter(|r| r.state == DownloadState::Queued)
        .collect();
    queued.sort_by(|a, b| a.added_at.cmp(&b.added_at).then_with(|| a.id.cmp(&b.id)));
    queued
        .into_iter()
        .take(slots)
        .map(|r| r.id.clone())
        .collect()
}

/// Growing retry wait for attempt 1..=5: 1 s, 2 s, 4 s, 8 s, 16 s.
pub fn retry_delay(attempt: u32) -> Duration {
    let secs = 1u64 << attempt.saturating_sub(1).min(4);
    Duration::from_secs(secs)
}

/// Checks whether `available` bytes are enough to write `needed` bytes.
pub fn check_free_space(needed: u64, available: Option<u64>) -> Result<(), String> {
    let Some(avail) = available else {
        return Ok(());
    };
    if needed > 0 && avail < needed {
        return Err(format!(
            "Not enough disk space. Need {}, only {} available.",
            format_bytes(needed),
            format_bytes(avail)
        ));
    }
    Ok(())
}

pub fn approx_source_bytes(source: &StreamItem) -> Option<u64> {
    let gb = source.facts.size_gb?;
    if !gb.is_finite() || gb <= 0.0 {
        return None;
    }
    Some((gb * 1024.0 * 1024.0 * 1024.0) as u64)
}

pub fn format_bytes(bytes: u64) -> String {
    const KB: f64 = 1024.0;
    const MB: f64 = KB * 1024.0;
    const GB: f64 = MB * 1024.0;
    let b = bytes as f64;
    if b >= GB {
        format!("{:.1} GB", b / GB)
    } else if b >= MB {
        format!("{:.1} MB", b / MB)
    } else if b >= KB {
        format!("{:.0} KB", b / KB)
    } else {
        format!("{bytes} B")
    }
}

pub fn parse_filter_pref(raw: Option<&str>) -> HashSet<String> {
    let Some(text) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return HashSet::new();
    };
    if let Ok(list) = serde_json::from_str::<Vec<String>>(text) {
        return list.into_iter().filter(|s| !s.trim().is_empty()).collect();
    }
    text.split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .collect()
}

pub fn notification_body(row: &DownloadRow) -> String {
    match (row.season, row.episode) {
        (Some(s), Some(e)) => format!(
            "{} S{:02}E{:02} is ready to watch",
            row.title.name,
            s.max(0),
            e.max(0)
        ),
        _ => format!("{} is ready to watch", row.title.name),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn nosferatu() -> MetaItem {
        MetaItem {
            id: "tt0013442".into(),
            kind: "movie".into(),
            name: "Nosferatu".into(),
            release_info: Some("1922".into()),
            ..MetaItem::default()
        }
    }

    fn dummy_row(id: &str, state: DownloadState, added_at: i64) -> DownloadRow {
        DownloadRow {
            id: id.into(),
            title: nosferatu(),
            video_id: "tt0013442".into(),
            season: None,
            episode: None,
            episode_name: None,
            source: StreamItem::parse(&json!({"url": "https://cdn.example.com/v.mkv"}), "Addon"),
            file_path: format!("Nosferatu (1922)-{id}.mkv"),
            size: Some(1_000),
            done: 0,
            state,
            error: None,
            added_at,
        }
    }

    #[test]
    fn movie_and_series_file_naming() {
        assert_eq!(
            relative_path(&nosferatu(), None, None, Some("mkv")),
            PathBuf::from("Nosferatu (1922).mkv")
        );

        let show = MetaItem {
            id: "tt9990001".into(),
            kind: "series".into(),
            name: "Nosferatu: Chronicles".into(),
            ..MetaItem::default()
        };
        assert_eq!(
            relative_path(&show, Some(1), Some(4), Some("mkv")),
            PathBuf::from("Nosferatu Chronicles")
                .join("Season 1")
                .join("Nosferatu Chronicles S01E04.mkv")
        );

        // Unknown extension falls back to mp4.
        assert_eq!(
            relative_path(&nosferatu(), None, None, Some("exe")),
            PathBuf::from("Nosferatu (1922).mp4")
        );
    }

    #[test]
    fn windows_reserved_chars_names_dots_and_length() {
        assert_eq!(
            sanitize_segment("A<B>C:D\"E/F\\G|H?I*J"),
            "A B C D E F G H I J"
        );
        assert_eq!(sanitize_segment("CON"), "CON_");
        assert_eq!(sanitize_segment("nul.mkv"), "nul_.mkv");
        assert_eq!(sanitize_segment("com1"), "com1_");
        assert_eq!(sanitize_segment("LPT9"), "LPT9_");
        assert_eq!(sanitize_segment("Nosferatu...   "), "Nosferatu");
        assert_eq!(sanitize_segment("   ...   "), "Video");
        assert_eq!(sanitize_segment(".."), "Video");

        let long = "A".repeat(250);
        let cleaned = sanitize_segment(&long);
        assert_eq!(cleaned.chars().count(), MAX_SEGMENT_CHARS);
    }

    #[test]
    fn ext_detection_from_source_and_content_type() {
        let direct = StreamItem::parse(
            &json!({"url": "https://cdn.example.com/Nosferatu.1922.MKV?sig=1"}),
            "A",
        );
        assert_eq!(ext_from_source(&direct), Some("mkv"));

        let torrent = StreamItem::parse(
            &json!({"title": "Nosferatu.1922.1080p.webm\n💾 1.2 GB", "infoHash": "abcd"}),
            "A",
        );
        assert_eq!(ext_from_source(&torrent), Some("webm"));

        let bad = StreamItem::parse(&json!({"url": "https://cdn.example.com/file.exe"}), "A");
        assert_eq!(ext_from_source(&bad), None);

        assert_eq!(
            ext_from_content_type("video/x-matroska; charset=binary"),
            Some("mkv")
        );
        assert_eq!(ext_from_content_type("video/mp4"), Some("mp4"));
        assert_eq!(ext_from_content_type("application/octet-stream"), None);
    }

    #[test]
    fn unique_names_never_overwrite_existing_or_part_or_reserved() {
        let dir = tempfile::tempdir().expect("tempdir");
        let base = dir.path().join("Nosferatu (1922).mkv");
        fs::write(&base, b"x").expect("write base");
        fs::write(
            part_path(&dir.path().join("Nosferatu (1922) (2).mkv")),
            b"x",
        )
        .expect("write part");
        let reserved = HashSet::from([dir.path().join("Nosferatu (1922) (3).mkv")]);

        let got = unique_path(&base, &reserved);
        assert_eq!(got, dir.path().join("Nosferatu (1922) (4).mkv"));
    }

    #[test]
    fn same_title_is_assigned_two_reserved_paths() {
        let dir = tempfile::tempdir().expect("tempdir");
        let mut reserved = HashSet::new();
        let first = target_path(dir.path(), &nosferatu(), None, None, Some("mkv"), &reserved)
            .expect("first path");
        reserved.insert(first.clone());
        let second = target_path(dir.path(), &nosferatu(), None, None, Some("mkv"), &reserved)
            .expect("second path");

        assert_eq!(first, dir.path().join("Nosferatu (1922).mkv"));
        assert_eq!(second, dir.path().join("Nosferatu (1922) (2).mkv"));
        assert_ne!(first, second);
    }

    #[test]
    fn folder_safety_blocks_escape_and_symlinks() {
        let root = tempfile::tempdir().expect("root");
        let outside = tempfile::tempdir().expect("outside");

        assert!(is_within_folder(
            root.path(),
            &root.path().join("Nosferatu (1922).mkv")
        ));
        assert!(!is_within_folder(root.path(), root.path()));
        assert!(!is_within_folder(
            root.path(),
            &root.path().join("..").join("escape.mkv")
        ));
        assert!(!is_within_folder(
            root.path(),
            &outside.path().join("escape.mkv")
        ));

        #[cfg(unix)]
        {
            let link = root.path().join("sym");
            std::os::unix::fs::symlink(outside.path(), &link).expect("symlink");
            assert!(!is_within_folder(root.path(), &link.join("escape.mkv")));
        }

        let nasty = MetaItem {
            id: "tt0013442".into(),
            kind: "movie".into(),
            name: "../../etc/passwd".into(),
            ..MetaItem::default()
        };
        let resolved = target_path(
            root.path(),
            &nasty,
            None,
            None,
            Some("mkv"),
            &HashSet::new(),
        )
        .expect("safe target");
        assert!(is_within_folder(root.path(), &resolved));
    }

    #[test]
    fn resume_decisions_cover_206_200_416_and_errors() {
        assert_eq!(
            resume_decision(206, 500, Some(500), Some("bytes 500-999/1000"), None),
            ResumeAction::Continue {
                start: 500,
                total: Some(1000)
            }
        );
        assert_eq!(
            resume_decision(200, 500, Some(1000), None, None),
            ResumeAction::Restart { total: Some(1000) }
        );
        assert_eq!(
            resume_decision(416, 1000, None, Some("bytes */1000"), None),
            ResumeAction::Finish { total: 1000 }
        );
        assert_eq!(
            resume_decision(416, 1000, None, None, Some(1000)),
            ResumeAction::Finish { total: 1000 }
        );
        assert!(matches!(
            resume_decision(416, 500, None, Some("bytes */1000"), None),
            ResumeAction::Fail {
                retryable: false,
                ..
            }
        ));
        assert!(matches!(
            resume_decision(503, 500, None, None, None),
            ResumeAction::Fail {
                retryable: true,
                ..
            }
        ));
        assert!(matches!(
            resume_decision(404, 0, None, None, None),
            ResumeAction::Fail {
                retryable: false,
                ..
            }
        ));
    }

    #[test]
    fn queue_choice_respects_limit_and_order() {
        let rows = vec![
            dummy_row("a", DownloadState::Running, 10),
            dummy_row("b", DownloadState::Paused, 15),
            dummy_row("c", DownloadState::Queued, 30),
            dummy_row("d", DownloadState::Queued, 20),
            dummy_row("e", DownloadState::Done, 5),
        ];
        assert_eq!(next_to_start(&rows, 2), vec!["d"]);
        assert_eq!(next_to_start(&rows, 3), vec!["d", "c"]);
        assert!(next_to_start(&rows, 1).is_empty());
    }

    #[test]
    fn season_plan_summary_totals_and_counts() {
        let ep = |n: i32| Video {
            id: format!("tt0013442:1:{n}"),
            title: Some(format!("Act {n}")),
            season: 1,
            episode: n,
            ..Video::default()
        };
        let src = |size: Option<&str>| {
            let title = size
                .map(|s| format!("Nosferatu 1080p\n💾 {s}"))
                .unwrap_or_else(|| "Nosferatu".into());
            StreamItem::parse(
                &json!({"title": title, "url": "https://cdn.example.com/e.mkv"}),
                "Addon",
            )
        };
        let plan = SeasonPlan {
            picks: vec![
                Pick {
                    video: ep(1),
                    source: src(Some("1.5 GB")),
                },
                Pick {
                    video: ep(2),
                    source: src(None),
                },
                Pick {
                    video: ep(3),
                    source: src(Some("2.0 GB")),
                },
            ],
            have: vec![ep(4)],
            missing: vec![ep(5)],
        };
        let summary = SeasonDownloadPlan::from_plan(plan);
        assert_eq!(summary.picks.len(), 3);
        assert_eq!(summary.have.len(), 1);
        assert_eq!(summary.missing.len(), 1);
        assert!((summary.total_gb - 3.5).abs() < 0.01);
        assert_eq!(summary.unknown_sizes, 1);
    }
}
