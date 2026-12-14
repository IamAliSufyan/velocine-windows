use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde::Serialize;

use crate::stremio::meta::MetaItem;

const EXTS: &[&str] = &["mkv", "mp4", "m4v", "webm", "avi", "mov", "ts"];
const TAGS: &[&str] = &[
    "2160p", "1080p", "720p", "480p", "4k", "uhd", "web dl", "webdl", "webrip", "bluray", "brrip",
    "hdrip", "dvdrip", "hdtv", "x264", "x265", "h264", "h265", "hevc", "remux", "proper", "repack",
];
const MAX_FILES: usize = 500;
const MAX_DEPTH: usize = 4;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Guess {
    pub title: String,
    pub year: Option<String>,
    pub season: Option<i32>,
    pub episode: Option<i32>,
}

impl Guess {
    /// "S01E02" or None when not an episode.
    pub fn label(&self) -> Option<String> {
        match (self.season, self.episode) {
            (Some(s), Some(e)) if s >= 0 && e >= 0 => Some(format!("S{s:02}E{e:02}")),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalFile {
    pub path: PathBuf,
    pub name: String,
    pub size: u64,
    pub modified_ms: i64,
    pub guess: Guess,
}

/// Subtitle files that libmpv reads.
pub fn is_subtitle(file_name: &str) -> bool {
    Path::new(file_name)
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| ["srt", "ass", "ssa", "vtt", "sub"].contains(&e.to_ascii_lowercase().as_str()))
}

pub fn is_video(file_name: &str) -> bool {
    if file_name.is_empty() {
        return false;
    }
    let name = last_segment(file_name);
    if name.is_empty() || name.starts_with('.') {
        return false;
    }
    let Some(dot) = name.rfind('.') else {
        return false;
    };
    if dot == 0 || dot + 1 >= name.len() {
        return false;
    }
    let ext = name[dot + 1..].to_ascii_lowercase();
    EXTS.contains(&ext.as_str())
}

pub fn parse(file_name: &str, folder_name: Option<&str>) -> Guess {
    let g = parse_one(last_segment(file_name), true);
    if g.title.chars().count() < 2
        && let Some(folder) = folder_name
        && !folder.is_empty()
    {
        let dir = last_segment(folder.trim_end_matches(['/', '\\']));
        if !dir.is_empty() {
            let f = parse_one(dir, false);
            return Guess {
                title: f.title,
                year: g.year.or(f.year),
                season: g.season,
                episode: g.episode,
            };
        }
    }
    g
}

fn parse_one(raw: &str, strip_ext: bool) -> Guess {
    let base = if strip_ext {
        match raw.rfind('.') {
            Some(dot) if dot + 1 < raw.len() => &raw[..dot],
            _ => raw,
        }
    } else {
        raw
    };
    let s = collapse_seps(base);
    let ep = find_ep1(&s).or_else(|| find_ep2(&s));
    let mut cut = ep.map_or(s.len(), |(at, _, _)| at);

    let mut year = None;
    let mut year_at = None;
    for (at, y) in find_years(&s) {
        year = Some(y);
        year_at = Some(at);
    }
    if let Some(at) = year_at
        && at > 0
    {
        cut = cut.min(at);
    }

    if let Some(at) = find_tag(&s) {
        cut = cut.min(at);
    }

    let title = s[..cut]
        .trim_end_matches(|c: char| matches!(c, '[' | ']' | '(' | ')' | '-') || c.is_whitespace())
        .trim()
        .to_string();
    Guess {
        title,
        year,
        season: ep.map(|(_, s, _)| s),
        episode: ep.map(|(_, _, e)| e),
    }
}

fn last_segment(path: &str) -> &str {
    path.rsplit(['/', '\\']).next().unwrap_or("")
}

fn collapse_seps(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut in_sep = false;
    for c in s.chars() {
        if c == '.' || c == '_' {
            if !in_sep {
                out.push(' ');
                in_sep = true;
            }
        } else {
            out.push(c);
            in_sep = false;
        }
    }
    out
}

fn is_word_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

fn at_word_start(s: &str, idx: usize) -> bool {
    s[..idx].chars().next_back().is_none_or(|c| !is_word_char(c))
}

fn at_word_end(s: &str, idx: usize) -> bool {
    s[idx..].chars().next().is_none_or(|c| !is_word_char(c))
}

fn find_ep1(s: &str) -> Option<(usize, i32, i32)> {
    let bytes = s.as_bytes();
    for (i, _) in s.char_indices() {
        if !matches!(bytes[i], b's' | b'S') || !at_word_start(s, i) {
            continue;
        }
        let mut p = i + 1;
        let s_start = p;
        while p < bytes.len() && bytes[p].is_ascii_digit() {
            p += 1;
        }
        if !(1..=2).contains(&(p - s_start)) {
            continue;
        }
        let s_end = p;
        if p < bytes.len() && bytes[p] == b' ' {
            p += 1;
        }
        if p >= bytes.len() || !matches!(bytes[p], b'e' | b'E') {
            continue;
        }
        p += 1;
        let e_start = p;
        while p < bytes.len() && bytes[p].is_ascii_digit() {
            p += 1;
        }
        if !(1..=3).contains(&(p - e_start)) || !at_word_end(s, p) {
            continue;
        }
        if let (Ok(season), Ok(episode)) = (s[s_start..s_end].parse(), s[e_start..p].parse()) {
            return Some((i, season, episode));
        }
    }
    None
}

fn find_ep2(s: &str) -> Option<(usize, i32, i32)> {
    let bytes = s.as_bytes();
    for (i, _) in s.char_indices() {
        if !bytes[i].is_ascii_digit() || !at_word_start(s, i) {
            continue;
        }
        let mut p = i;
        while p < bytes.len() && bytes[p].is_ascii_digit() {
            p += 1;
        }
        if !(1..=2).contains(&(p - i)) || p >= bytes.len() || bytes[p] != b'x' {
            continue;
        }
        let s_end = p;
        p += 1;
        let e_start = p;
        while p < bytes.len() && bytes[p].is_ascii_digit() {
            p += 1;
        }
        if p - e_start != 2 || !at_word_end(s, p) {
            continue;
        }
        if let (Ok(season), Ok(episode)) = (s[i..s_end].parse(), s[e_start..p].parse()) {
            return Some((i, season, episode));
        }
    }
    None
}

fn find_years(s: &str) -> Vec<(usize, String)> {
    let bytes = s.as_bytes();
    let mut found = Vec::new();
    let mut i = 0;
    while i + 5 <= bytes.len() {
        if matches!(bytes[i], b'[' | b'(' | b' ')
            && bytes[i + 1..i + 5].iter().all(u8::is_ascii_digit)
            && at_word_end(s, i + 5)
            && let Ok(y) = s[i + 1..i + 5].parse::<u32>()
            && (1880..=2049).contains(&y)
        {
            found.push((i, s[i + 1..i + 5].to_string()));
            i += 5;
            continue;
        }
        i += 1;
    }
    found
}

fn find_tag(s: &str) -> Option<usize> {
    let lower = s.to_ascii_lowercase();
    for (i, _) in s.char_indices() {
        if !at_word_start(s, i) {
            continue;
        }
        for tag in TAGS {
            if lower[i..].starts_with(tag) && at_word_end(s, i + tag.len()) {
                return Some(i);
            }
        }
    }
    None
}

pub fn scan(folders: &[PathBuf], skip: &HashSet<PathBuf>) -> Vec<LocalFile> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for folder in folders {
        walk(folder, 0, skip, &mut seen, &mut out);
    }
    out.sort_by(|a, b| {
        a.name
            .to_lowercase()
            .cmp(&b.name.to_lowercase())
            .then_with(|| a.name.cmp(&b.name))
    });
    out
}

fn walk(
    folder: &Path,
    depth: usize,
    skip: &HashSet<PathBuf>,
    seen: &mut HashSet<PathBuf>,
    out: &mut Vec<LocalFile>,
) {
    let Ok(entries) = fs::read_dir(folder) else {
        return;
    };
    for entry in entries.flatten() {
        if out.len() >= MAX_FILES {
            return;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') {
            continue;
        }
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        let path = entry.path();
        if ft.is_dir() {
            if depth < MAX_DEPTH {
                walk(&path, depth + 1, skip, seen, out);
            }
        } else if ft.is_file() && is_video(&name) && !skip.contains(&path) {
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if meta.len() == 0 || !seen.insert(path.clone()) {
                continue;
            }
            let modified_ms = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map_or(0, |d| d.as_millis() as i64);
            let guess = parse(&name, path.parent().and_then(Path::to_str));
            out.push(LocalFile {
                path,
                name,
                size: meta.len(),
                modified_ms,
                guess,
            });
        }
    }
}

/// Only a title with the same plain name counts; the year picks between remakes.
pub fn match_title(guess: &Guess, candidates: &[MetaItem]) -> Option<MetaItem> {
    let want = plain(&guess.title);
    if want.is_empty() {
        return None;
    }
    let kind = if guess.label().is_some() { "series" } else { "movie" };
    let mut first = None;
    for m in candidates {
        if m.kind != kind || plain(&m.name) != want {
            continue;
        }
        if guess
            .year
            .as_deref()
            .is_none_or(|y| m.release_info.as_deref().is_some_and(|r| r.starts_with(y)))
        {
            return Some(m.clone());
        }
        if first.is_none() {
            first = Some(m.clone());
        }
    }
    first
}

fn plain(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.to_lowercase().chars() {
        if c == '&' {
            out.push_str("and");
        } else if ('\u{0300}'..='\u{036F}').contains(&c) {
            continue;
        } else {
            let folded = strip_accent(c);
            if folded.is_alphanumeric() {
                out.push(folded);
            }
        }
    }
    out
}

fn strip_accent(c: char) -> char {
    match c {
        'à' | 'á' | 'â' | 'ã' | 'ä' | 'å' | 'ā' | 'ă' | 'ą' => 'a',
        'ç' | 'ć' | 'č' => 'c',
        'ď' | 'đ' => 'd',
        'è' | 'é' | 'ê' | 'ë' | 'ē' | 'ė' | 'ę' | 'ě' => 'e',
        'ì' | 'í' | 'î' | 'ï' | 'ī' | 'į' => 'i',
        'ł' => 'l',
        'ñ' | 'ń' | 'ň' => 'n',
        'ò' | 'ó' | 'ô' | 'õ' | 'ö' | 'ø' | 'ō' | 'ő' => 'o',
        'ŕ' | 'ř' => 'r',
        'ś' | 'š' | 'ş' => 's',
        'ť' | 'ţ' => 't',
        'ù' | 'ú' | 'û' | 'ü' | 'ū' | 'ů' | 'ű' => 'u',
        'ý' | 'ÿ' => 'y',
        'ź' | 'ż' | 'ž' => 'z',
        other => other,
    }
}

pub fn inside(path: &Path, folders: &[PathBuf]) -> bool {
    let Ok(target) = fs::canonicalize(path) else {
        return false;
    };
    folders
        .iter()
        .any(|f| fs::canonicalize(f).is_ok_and(|root| target.starts_with(&root)))
}

pub fn recycle(path: &Path) -> Result<(), String> {
    trash::delete(path).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn check(file: &str, folder: Option<&str>, title: &str, year: Option<&str>, label: Option<&str>) {
        let g = parse(file, folder);
        assert_eq!(g.title, title, "{file}");
        assert_eq!(g.year.as_deref(), year, "{file}");
        assert_eq!(g.label().as_deref(), label, "{file}");
    }

    #[test]
    fn titles_years_and_episodes() {
        check("Nosferatu.1922.1080p.BluRay.x264.mkv", Some("Movies"), "Nosferatu", Some("1922"), None);
        check("Night of the Living Dead (1968).mp4", None, "Night of the Living Dead", Some("1968"), None);
        check("Test Show S01E04.mp4", Some("Movies"), "Test Show", None, Some("S01E04"));
        check("test_show_2x05_720p.mkv", None, "test show", None, Some("S02E05"));
        check("Test 2049 (2017).mkv", None, "Test 2049", Some("2017"), None);
        check("My holiday.mov", Some("Camera"), "My holiday", None, None);
        check("1922.mkv", None, "1922", None, None);
    }

    #[test]
    fn bare_episode_takes_folder_name() {
        check("S01E02.mkv", Some("Test Show (2020)"), "Test Show", Some("2020"), Some("S01E02"));
        check("S01E02.mkv", None, "", None, Some("S01E02"));
    }

    #[test]
    fn only_videos() {
        assert!(is_video("a.MKV"));
        assert!(is_video("a.b.mp4"));
        assert!(!is_video(".a.mp4"));
        assert!(!is_video("a.srt"));
        assert!(!is_video("mp4"));
        assert!(!is_video(""));
    }

    #[test]
    fn scan_skips_hidden_empty_skipped_deep_and_symlink_dirs() {
        let root = tempfile::tempdir().expect("tempdir");
        let outside = tempfile::tempdir().expect("outside");
        fs::write(root.path().join("z_clip.mp4"), b"x").expect("write");
        fs::write(root.path().join("A_clip.mkv"), b"xx").expect("write");
        fs::write(root.path().join(".hidden.mp4"), b"x").expect("write");
        fs::write(root.path().join("empty.mkv"), b"").expect("write");
        fs::write(root.path().join("notes.srt"), b"x").expect("write");
        let skipped = root.path().join("skip.mp4");
        fs::write(&skipped, b"x").expect("write");

        let d4 = root.path().join("d1/d2/d3/d4");
        fs::create_dir_all(&d4).expect("d4");
        fs::write(d4.join("ok_depth4.mkv"), b"x").expect("write");
        let d5 = d4.join("d5");
        fs::create_dir_all(&d5).expect("d5");
        fs::write(d5.join("too_deep.mkv"), b"x").expect("write");

        fs::write(outside.path().join("linked.mp4"), b"x").expect("write");
        #[cfg(unix)]
        std::os::unix::fs::symlink(outside.path(), root.path().join("symdir")).expect("symlink");

        let skip = HashSet::from([skipped]);
        let found = scan(&[root.path().to_path_buf()], &skip);
        let names: Vec<&str> = found.iter().map(|f| f.name.as_str()).collect();
        assert_eq!(names, vec!["A_clip.mkv", "ok_depth4.mkv", "z_clip.mp4"]);
    }

    #[test]
    fn inside_blocks_traversal_and_symlinks() {
        let root = tempfile::tempdir().expect("root");
        let other = tempfile::tempdir().expect("other");
        let sub = root.path().join("sub");
        fs::create_dir_all(&sub).expect("sub");
        let good = sub.join("Nosferatu.1922.mkv");
        let outside = other.path().join("escape.mkv");
        fs::write(&good, b"x").expect("good");
        fs::write(&outside, b"x").expect("outside");

        let folders = vec![root.path().to_path_buf()];
        assert!(inside(&good, &folders));
        assert!(!inside(&outside, &folders));
        assert!(!inside(&sub.join("..").join("..").join(other.path().file_name().unwrap()).join("escape.mkv"), &folders));
        assert!(!inside(&root.path().join("missing.mkv"), &folders));

        #[cfg(unix)]
        {
            let link = root.path().join("link.mkv");
            std::os::unix::fs::symlink(&outside, &link).expect("symlink");
            assert!(!inside(&link, &folders));
        }
    }

    #[test]
    fn match_title_handles_accents_and_remakes() {
        let item = |id: &str, kind: &str, name: &str, year: &str| MetaItem {
            id: id.into(),
            kind: kind.into(),
            name: name.into(),
            release_info: Some(year.into()),
            ..MetaItem::default()
        };
        let candidates = vec![
            item("tt0013442", "movie", "Nosferatu", "1922"),
            item("tt0079641", "movie", "Nosferatu", "1979"),
            item("tt9990001", "series", "Nosferatu", "1922"),
            item("tt0063350", "movie", "Night & Café", "1968"),
        ];
        let g1922 = parse("Nosferatu.1922.mkv", None);
        assert_eq!(match_title(&g1922, &candidates).map(|m| m.id), Some("tt0013442".into()));

        let g1979 = parse("Nosferatu (1979).mkv", None);
        assert_eq!(match_title(&g1979, &candidates).map(|m| m.id), Some("tt0079641".into()));

        let g_series = parse("Nosferatu S01E01.mkv", None);
        assert_eq!(match_title(&g_series, &candidates).map(|m| m.id), Some("tt9990001".into()));

        let g_accent = parse("Night and Cafe (1968).mp4", None);
        assert_eq!(match_title(&g_accent, &candidates).map(|m| m.id), Some("tt0063350".into()));
    }
}
