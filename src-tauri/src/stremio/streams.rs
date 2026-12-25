use std::collections::BTreeMap;
use std::sync::mpsc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::http;

use super::addon::Addon;
use super::{str_field, url_encode};

const STREAM_TIMEOUT: Duration = Duration::from_secs(15);
const CREATE_TIMEOUT: Duration = Duration::from_secs(30);
const REMOVE_TIMEOUT: Duration = Duration::from_secs(3);
pub const HEAVY_GB: f64 = 25.0;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Chip {
    pub kind: String,
    pub text: String,
}

#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Facts {
    pub lines: Vec<String>,
    pub chips: Vec<Chip>,
    pub quality: u8,
    pub resolution: Option<String>,
    pub hdr: bool,
    pub dv: bool,
    pub hevc: bool,
    pub atmos: bool,
    pub channels: Option<String>,
    pub size_gb: Option<f64>,
    pub seeders: Option<u32>,
    pub heavy: bool,
}

fn default_file_idx() -> i32 {
    -1
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamItem {
    pub name: Option<String>,
    pub title: Option<String>,
    pub url: Option<String>,
    pub info_hash: Option<String>,
    #[serde(default = "default_file_idx")]
    pub file_idx: i32,
    #[serde(default)]
    pub sources: Vec<String>,
    #[serde(default)]
    pub request_headers: BTreeMap<String, String>,
    pub addon_name: String,
    pub binge_group: Option<String>,
    #[serde(default)]
    pub facts: Facts,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Playable {
    pub url: String,
    pub headers: BTreeMap<String, String>,
    pub create_url: Option<String>,
    pub create_body: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Subtitle {
    pub url: String,
    pub lang: String,
}

impl StreamItem {
    /// The same file from the same place, as `isSameDownloadSource` on the page sees it.
    pub fn is_same_source(&self, other: &Self) -> bool {
        match (&self.info_hash, &other.info_hash) {
            (Some(a), Some(b)) => a.eq_ignore_ascii_case(b) && self.file_idx == other.file_idx,
            _ => self.url.is_some() && self.url == other.url,
        }
    }

    pub fn parse(obj: &Value, addon_name: &str) -> Self {
        let info_hash = str_field(obj, "infoHash").map(|s| s.to_ascii_lowercase());
        let hints = obj.get("behaviorHints").filter(|v| v.is_object());
        let mut request_headers = BTreeMap::new();
        if let Some(req) = hints
            .and_then(|h| h.get("proxyHeaders"))
            .and_then(|p| p.get("request"))
            .and_then(Value::as_object)
        {
            for (k, v) in req {
                let val = match v {
                    Value::String(s) => s.clone(),
                    Value::Number(n) => n.to_string(),
                    Value::Bool(b) => b.to_string(),
                    _ => continue,
                };
                request_headers.insert(k.clone(), val);
            }
        }
        let url = str_field(obj, "url").filter(|u| u.starts_with("http"));
        let name = str_field(obj, "name");
        let title = str_field(obj, "title").or_else(|| str_field(obj, "description"));
        let file_idx = obj.get("fileIdx").and_then(Value::as_i64).unwrap_or(-1) as i32;
        let sources = obj
            .get("sources")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(String::from)
                    .collect()
            })
            .unwrap_or_default();
        let binge_group = hints.and_then(|h| str_field(h, "bingeGroup"));
        let facts = Facts::from_stream(name.as_deref(), title.as_deref());

        Self {
            name,
            title,
            url,
            info_hash,
            file_idx,
            sources,
            request_headers,
            addon_name: addon_name.to_string(),
            binge_group,
            facts,
        }
    }

    pub fn playable(&self) -> bool {
        self.url.is_some() || self.info_hash.is_some()
    }

    pub(crate) fn full_text(&self) -> String {
        format!(
            "{}\n{}",
            self.name.as_deref().unwrap_or(""),
            self.title.as_deref().unwrap_or("")
        )
    }
}

impl Facts {
    fn from_stream(name: Option<&str>, title: Option<&str>) -> Self {
        let (lines, chips) = parse_lines_and_chips(title.unwrap_or(""));
        let combined = format!("{}\n{}", name.unwrap_or(""), title.unwrap_or(""));
        Self::from_parts(lines, chips, &combined)
    }

    fn from_parts(lines: Vec<String>, chips: Vec<Chip>, text: &str) -> Self {
        let lower = text.to_ascii_lowercase();
        let quality = parse_quality(&lower);
        let resolution = match quality {
            4 => Some("4K".to_string()),
            3 => Some("1080p".to_string()),
            2 => Some("720p".to_string()),
            1 => Some("480p".to_string()),
            _ => None,
        };
        let hdr = has_hdr(&lower);
        let dv = has_word(&lower, "dv")
            || has_word(&lower, "dovi")
            || lower.contains("dolby vision")
            || lower.contains("dolbyvision");
        let hevc = has_word(&lower, "x265")
            || has_word(&lower, "hevc")
            || has_word(&lower, "h265")
            || has_word(&lower, "h.265");
        let atmos = has_word(&lower, "atmos");
        let channels = if has_word(&lower, "7.1") {
            Some("7.1".to_string())
        } else if has_word(&lower, "5.1") {
            Some("5.1".to_string())
        } else {
            None
        };
        let size_gb = parse_size_gb(text);
        let seeders = parse_seeders(text);
        let heavy = size_gb.is_some_and(|g| g > HEAVY_GB) || has_heavy_audio(&lower);

        Self {
            lines,
            chips,
            quality,
            resolution,
            hdr,
            dv,
            hevc,
            atmos,
            channels,
            size_gb,
            seeders,
            heavy,
        }
    }
}

/// Turns a source into a direct URL or a torrent streaming server URL + create body.
pub fn playable_url(item: &StreamItem, server: &str) -> Option<Playable> {
    let Some(hash) = item.info_hash.as_deref() else {
        return Some(Playable {
            url: item.url.clone()?,
            headers: item.request_headers.clone(),
            create_url: None,
            create_body: None,
        });
    };
    let base = server.trim_end_matches('/');
    let mut body = json!({ "torrent": { "infoHash": hash }, "guessFileIdx": {} });
    let mut sources: Vec<String> = item
        .sources
        .iter()
        .map(|s| if s.starts_with("tracker:") || s.starts_with("dht:") { s.clone() } else { format!("tracker:{s}") })
        .collect();
    // Without a tracker the server looks in its own list. A peerSearch would replace that list.
    if sources.iter().any(|s| s.starts_with("tracker:")) {
        let dht = format!("dht:{hash}");
        if !sources.contains(&dht) {
            sources.push(dht);
        }
        body["peerSearch"] = json!({ "sources": sources, "min": 40, "max": 150 });
    }
    Some(Playable {
        url: format!("{base}/{hash}/{}", item.file_idx),
        headers: BTreeMap::new(),
        create_url: Some(format!("{base}/{hash}/create")),
        create_body: Some(body),
    })
}

/// Updates the trailing file index of a torrent Playable URL (e.g. after guessedFileIdx).
pub fn with_file_idx(mut playable: Playable, file_idx: i32) -> Playable {
    if let Some((prefix, tail)) = playable.url.rsplit_once('/') {
        let digits = tail.strip_prefix('-').unwrap_or(tail);
        if !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()) {
            playable.url = format!("{prefix}/{file_idx}");
        }
    }
    playable
}

/// Resolves a source to a ready-to-fetch address and its file number, posting the torrent create request when needed.
pub fn resolve_playable(source: &StreamItem, server: &str) -> Result<(Playable, i32), String> {
    resolve_within(source, server, CREATE_TIMEOUT)
}

fn resolve_within(source: &StreamItem, server: &str, timeout: Duration) -> Result<(Playable, i32), String> {
    let mut playable = playable_url(source, server)
        .ok_or_else(|| "This source can't be opened.".to_string())?;
    let mut file_idx = source.file_idx;
    if let (Some(create_url), Some(create_body)) = (&playable.create_url, &playable.create_body) {
        let res = http::post_json(create_url, create_body, timeout).map_err(|e| {
            if e == "Request timed out" {
                // The server keeps a search that found nobody and gives it to every later try, so it is dropped.
                if let Some(base) = create_url.strip_suffix("/create") {
                    let _ = http::get_json(&format!("{base}/remove"), REMOVE_TIMEOUT);
                }
                "This source took too long to start.".to_string()
            } else {
                format!("Could not start the stream ({e}). Check that the streaming server is running.")
            }
        })?;
        if source.file_idx < 0 {
            file_idx = res
                .get("guessedFileIdx")
                .and_then(Value::as_i64)
                .and_then(|n| i32::try_from(n).ok())
                .filter(|&n| n >= 0)
                .unwrap_or(0);
            playable = with_file_idx(playable, file_idx);
        }
    }
    Ok((playable, file_idx))
}

/// Asks every stream addon at once (15 s timeout), reporting as each answers while keeping addon order.
pub fn load<F>(addons: &[Addon], kind: &str, video_id: &str, on_update: F) -> Vec<StreamItem>
where
    F: FnMut(Vec<StreamItem>, bool),
{
    load_with(addons, kind, video_id, fetch_streams, on_update)
}

fn load_with<F, G>(
    addons: &[Addon],
    kind: &str,
    video_id: &str,
    fetch: G,
    mut on_update: F,
) -> Vec<StreamItem>
where
    F: FnMut(Vec<StreamItem>, bool),
    G: Fn(&Addon, &str, &str, Duration) -> Result<Vec<StreamItem>, String> + Sync,
{
    let asked: Vec<&Addon> = addons
        .iter()
        .filter(|a| a.serves("stream", kind, video_id))
        .collect();
    if asked.is_empty() {
        on_update(Vec::new(), true);
        return Vec::new();
    }

    let mut answers: Vec<Option<Vec<StreamItem>>> = vec![None; asked.len()];
    std::thread::scope(|scope| {
        let (tx, rx) = mpsc::channel();
        for (idx, addon) in asked.iter().enumerate() {
            let tx = tx.clone();
            let fetch = &fetch;
            scope.spawn(move || {
                if let Ok(items) = fetch(addon, kind, video_id, STREAM_TIMEOUT) {
                    let ok: Vec<StreamItem> = items.into_iter().filter(StreamItem::playable).collect();
                    let _ = tx.send((idx, ok));
                }
            });
        }
        drop(tx);

        for (idx, items) in rx {
            if items.is_empty() {
                continue;
            }
            answers[idx] = Some(items);
            on_update(merge_answers(&answers), false);
        }
    });

    let final_list = merge_answers(&answers);
    on_update(final_list.clone(), true);
    final_list
}

fn merge_answers(answers: &[Option<Vec<StreamItem>>]) -> Vec<StreamItem> {
    let mut out = Vec::new();
    for slot in answers.iter().flatten() {
        out.extend(slot.iter().cloned());
    }
    out
}

fn fetch_streams(
    addon: &Addon,
    kind: &str,
    video_id: &str,
    timeout: Duration,
) -> Result<Vec<StreamItem>, String> {
    let url = format!(
        "{}/stream/{}/{}.json",
        addon.base(),
        url_encode(kind),
        url_encode(video_id)
    );
    let res = http::get_json(&url, timeout)?;
    Ok(res
        .get("streams")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter(|v| v.is_object())
                .map(|o| StreamItem::parse(o, &addon.name))
                .collect()
        })
        .unwrap_or_default())
}

/// Fetches subtitles for a video from one addon.
pub fn subtitles(
    addon: &Addon,
    kind: &str,
    video_id: &str,
    timeout: Duration,
) -> Result<Vec<Subtitle>, String> {
    let url = format!(
        "{}/subtitles/{}/{}.json",
        addon.base(),
        url_encode(kind),
        url_encode(video_id)
    );
    let res = http::get_json(&url, timeout)?;
    Ok(parse_subtitles(&res))
}

pub fn parse_subtitles(res: &Value) -> Vec<Subtitle> {
    res.get("subtitles")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|o| {
                    let url = o.get("url").and_then(Value::as_str)?;
                    if !url.starts_with("http") {
                        return None;
                    }
                    let lang = o.get("lang").and_then(Value::as_str).unwrap_or("").to_string();
                    Some(Subtitle {
                        url: url.to_string(),
                        lang,
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

fn parse_lines_and_chips(text: &str) -> (Vec<String>, Vec<Chip>) {
    let mut lines = Vec::new();
    let mut chips = Vec::new();
    for line in text.split('\n') {
        let marks = find_marks(line);
        if marks.is_empty() {
            let trimmed = line.trim();
            if !trimmed.is_empty() {
                lines.push(trimmed.to_string());
            }
            continue;
        }
        let before = line[..marks[0].0].trim();
        if !before.is_empty() {
            lines.push(before.to_string());
        }
        for i in 0..marks.len() {
            let (_, end, kind) = marks[i];
            let next_start = marks.get(i + 1).map_or(line.len(), |m| m.0);
            let value = line[end..next_start].trim();
            if !value.is_empty() {
                chips.push(Chip {
                    kind: kind.to_string(),
                    text: value.to_string(),
                });
            }
        }
    }
    (lines, chips)
}

fn find_marks(line: &str) -> Vec<(usize, usize, &'static str)> {
    let mut out = Vec::new();
    let mut iter = line.char_indices().peekable();
    while let Some((idx, ch)) = iter.next() {
        let kind = match ch {
            '👤' | '👥' => "seeders",
            '💾' | '📦' => "size",
            '⚙' => "source",
            '🌐' | '🌍' => "language",
            '🔊' => "audio",
            _ => continue,
        };
        let mut end = idx + ch.len_utf8();
        if ch == '⚙'
            && let Some(&(_, '\u{FE0F}')) = iter.peek()
        {
            iter.next();
            end += '\u{FE0F}'.len_utf8();
        }
        out.push((idx, end, kind));
    }
    out
}

fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn has_word(lower: &str, needle: &str) -> bool {
    let bytes = lower.as_bytes();
    let nlen = needle.len();
    let mut start = 0;
    while let Some(pos) = lower[start..].find(needle) {
        let abs = start + pos;
        let left_ok = abs == 0 || !is_word_byte(bytes[abs - 1]);
        let right_ok = abs + nlen >= bytes.len() || !is_word_byte(bytes[abs + nlen]);
        if left_ok && right_ok {
            return true;
        }
        start = abs + 1;
    }
    false
}

fn has_hdr(lower: &str) -> bool {
    let bytes = lower.as_bytes();
    let mut start = 0;
    while let Some(pos) = lower[start..].find("hdr") {
        let abs = start + pos;
        let left_ok = abs == 0 || !is_word_byte(bytes[abs - 1]);
        if left_ok {
            let mut end = abs + 3;
            if bytes.get(end..end + 2) == Some(b"10") {
                end += 2;
                if bytes.get(end) == Some(&b'+') {
                    end += 1;
                }
            }
            let right_ok = end >= bytes.len() || !is_word_byte(bytes[end]);
            if right_ok {
                return true;
            }
        }
        start = abs + 1;
    }
    false
}

fn has_heavy_audio(lower: &str) -> bool {
    if has_word(lower, "truehd") {
        return true;
    }
    let bytes = lower.as_bytes();
    let mut start = 0;
    while let Some(pos) = lower[start..].find("dts") {
        let abs = start + pos;
        let left_ok = abs == 0 || !is_word_byte(bytes[abs - 1]);
        if left_ok {
            let after = &bytes[abs + 3..];
            // dts[- .]?hd(?:\s*ma)?
            let sep_hd = matches!(after.first(), Some(b'-' | b' ' | b'.'));
            let hd_pos = if sep_hd { 1 } else { 0 };
            if after.get(hd_pos..hd_pos + 2) == Some(b"hd") {
                let mut end = hd_pos + 2;
                if end >= after.len() || !is_word_byte(after[end]) {
                    return true;
                }
                while end < after.len() && after[end].is_ascii_whitespace() {
                    end += 1;
                }
                if after.get(end..end + 2) == Some(b"ma")
                    && (end + 2 >= after.len() || !is_word_byte(after[end + 2]))
                {
                    return true;
                }
            }
            // dts[: -]?x
            let sep_x = matches!(after.first(), Some(b':' | b' ' | b'-'));
            let x_pos = if sep_x { 1 } else { 0 };
            if after.get(x_pos) == Some(&b'x')
                && (x_pos + 1 >= after.len() || !is_word_byte(after[x_pos + 1]))
            {
                return true;
            }
        }
        start = abs + 1;
    }
    false
}

fn parse_quality(lower: &str) -> u8 {
    if lower.contains("2160p") || has_word(lower, "4k") || has_word(lower, "uhd") {
        4
    } else if lower.contains("1080p") {
        3
    } else if lower.contains("720p") {
        2
    } else if lower.contains("480p") || has_word(lower, "sd") {
        1
    } else {
        0
    }
}

fn parse_seeders(text: &str) -> Option<u32> {
    for mark in ['👤', '👥'] {
        let mut rest = text;
        while let Some(pos) = rest.find(mark) {
            let after = rest[pos + mark.len_utf8()..].trim_start();
            if let Some(n) = leading_u32(after) {
                return Some(n);
            }
            rest = &rest[pos + mark.len_utf8()..];
        }
    }
    let lower = text.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let mut start = 0;
    while let Some(pos) = lower[start..].find("seed") {
        let mut idx = start + pos + 4;
        if bytes.get(idx..idx + 2) == Some(b"er") {
            idx += 2;
        }
        if bytes.get(idx) == Some(&b's') {
            idx += 1;
        }
        let mut sep = 0;
        while idx < bytes.len() && sep < 3 && !is_word_byte(bytes[idx]) {
            idx += 1;
            sep += 1;
        }
        if let Some(n) = leading_u32(&lower[idx..]) {
            return Some(n);
        }
        start = start + pos + 1;
    }
    None
}

fn leading_u32(s: &str) -> Option<u32> {
    let end = s
        .bytes()
        .take_while(u8::is_ascii_digit)
        .count();
    if end == 0 {
        return None;
    }
    s[..end].parse().ok()
}

fn parse_size_gb(text: &str) -> Option<f64> {
    for mark in ['💾', '📦'] {
        let mut rest = text;
        while let Some(pos) = rest.find(mark) {
            let after = rest[pos + mark.len_utf8()..].trim_start();
            if let Some(gb) = parse_size_at(after, true) {
                return Some(gb);
            }
            rest = &rest[pos + mark.len_utf8()..];
        }
    }
    let bytes = text.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i].is_ascii_digit()
            && let Some(gb) = parse_size_at(&text[i..], false)
        {
            return Some(gb);
        }
        i += 1;
    }
    None
}

fn parse_size_at(s: &str, allow_comma: bool) -> Option<f64> {
    let bytes = s.as_bytes();
    let mut num_end = 0;
    while num_end < bytes.len() {
        let b = bytes[num_end];
        if b.is_ascii_digit() || b == b'.' || (allow_comma && b == b',') {
            num_end += 1;
        } else {
            break;
        }
    }
    if num_end == 0 {
        return None;
    }
    let num_str = s[..num_end].replace(',', ".");
    let value: f64 = num_str.parse().ok()?;
    let after_num = s[num_end..].trim_start();
    if after_num.len() < 2 {
        return None;
    }
    let unit = after_num.get(0..2)?.to_ascii_uppercase();
    let mult = match unit.as_str() {
        "TB" => 1024.0,
        "GB" => 1.0,
        "MB" => 1.0 / 1024.0,
        _ => return None,
    };
    if !allow_comma
        && after_num.len() > 2
        && is_word_byte(after_num.as_bytes()[2])
    {
        return None;
    }
    Some(value * mult)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::stremio::addon;
    use std::sync::Mutex;

    #[test]
    fn emoji_facts_become_chips_and_plain_text_stays_lines() {
        let f = Facts::from_stream(None, Some("Nosferatu 1922 1080p BluRay\n👤 149 💾 1.41 GB ⚙️ YTS"));
        assert_eq!(f.lines, vec!["Nosferatu 1922 1080p BluRay"]);
        assert_eq!(f.chips.len(), 3);
        assert_eq!(f.chips[0], Chip { kind: "seeders".into(), text: "149".into() });
        assert_eq!(f.chips[1], Chip { kind: "size".into(), text: "1.41 GB".into() });
        assert_eq!(f.chips[2], Chip { kind: "source".into(), text: "YTS".into() });

        let lang = Facts::from_stream(None, Some("🌐 English / Italian 🔊 5.1"));
        assert_eq!(lang.chips[0], Chip { kind: "language".into(), text: "English / Italian".into() });
        assert_eq!(lang.chips[1], Chip { kind: "audio".into(), text: "5.1".into() });
        assert!(Facts::from_stream(None, Some("")).lines.is_empty());
    }

    #[test]
    fn parses_video_audio_heavy_and_facts() {
        let heavy = StreamItem::parse(
            &json!({
                "name": "Addon 4K",
                "title": "Nosferatu.1922.2160p.DV.HDR10+.HEVC.TrueHD.Atmos.7.1\n💾 42 GB 👤 10",
                "infoHash": "ABCDEF"
            }),
            "Addon",
        );
        assert_eq!(heavy.info_hash.as_deref(), Some("abcdef"));
        assert_eq!(heavy.facts.quality, 4);
        assert_eq!(heavy.facts.resolution.as_deref(), Some("4K"));
        assert!(heavy.facts.dv);
        assert!(heavy.facts.hdr);
        assert!(heavy.facts.hevc);
        assert!(heavy.facts.atmos);
        assert_eq!(heavy.facts.channels.as_deref(), Some("7.1"));
        assert_eq!(heavy.facts.size_gb, Some(42.0));
        assert_eq!(heavy.facts.seeders, Some(10));
        assert!(heavy.facts.heavy);
        assert!(heavy.url.is_none());

        let direct = StreamItem::parse(
            &json!({
                "name": "Direct 1080p",
                "title": "Carmencita.1080p.DTS-HD.MA.5.1\n💾 4.2 GB",
                "url": "https://stream.example.com/v.mp4"
            }),
            "DirectAddon",
        );
        assert!(direct.url.is_some() && direct.info_hash.is_none());
        assert_eq!(direct.facts.quality, 3);
        assert_eq!(direct.facts.resolution.as_deref(), Some("1080p"));
        assert_eq!(direct.facts.channels.as_deref(), Some("5.1"));
        assert!(direct.facts.heavy);

        let small = Facts::from_stream(None, Some("Name 720p\n800 MB"));
        assert_eq!(small.seeders, None);
        assert!((small.size_gb.unwrap_or(0.0) - 800.0 / 1024.0).abs() < 1e-9);
        assert_eq!(small.quality, 2);
        assert!(!small.heavy);
    }

    #[test]
    fn a_search_that_found_nobody_is_dropped() {
        use std::io::{BufRead, BufReader, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("listener");
        let server = format!("http://{}", listener.local_addr().expect("address"));
        let asked = std::thread::spawn(move || {
            let mut lines = Vec::new();
            let mut open = Vec::new();
            for _ in 0..2 {
                let (mut socket, _) = listener.accept().expect("connection");
                let mut line = String::new();
                BufReader::new(&socket).read_line(&mut line).expect("request");
                if line.starts_with("GET") {
                    let _ = socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}");
                }
                lines.push(line.trim_end().to_string());
                open.push(socket);
            }
            lines
        });
        let torrent = StreamItem::parse(&json!({ "name": "T", "infoHash": "AABB" }), "A");
        let error = resolve_within(&torrent, &server, Duration::from_millis(300)).err();
        assert_eq!(error.as_deref(), Some("This source took too long to start."));
        assert_eq!(asked.join().expect("server"), ["POST /aabb/create HTTP/1.1", "GET /aabb/remove HTTP/1.1"]);
    }

    #[test]
    fn playable_url_handles_direct_and_torrent() {
        let direct = StreamItem::parse(
            &json!({
                "name": "Direct",
                "url": "https://cdn.example.com/a.mp4",
                "behaviorHints": { "proxyHeaders": { "request": { "Referer": "https://ref.example.com" } } }
            }),
            "A",
        );
        let p = playable_url(&direct, "http://127.0.0.1:11470/").expect("direct playable");
        assert_eq!(p.url, "https://cdn.example.com/a.mp4");
        assert_eq!(p.headers.get("Referer").map(String::as_str), Some("https://ref.example.com"));
        assert!(p.create_url.is_none());

        let torrent = StreamItem::parse(
            &json!({ "name": "T", "infoHash": "AABB", "fileIdx": -1, "sources": ["tracker:udp://t.example.com"] }),
            "A",
        );
        let tp = playable_url(&torrent, "http://127.0.0.1:11470").expect("torrent playable");
        assert_eq!(tp.url, "http://127.0.0.1:11470/aabb/-1");
        assert_eq!(tp.create_url.as_deref(), Some("http://127.0.0.1:11470/aabb/create"));
        let body = tp.create_body.as_ref().expect("create body");
        assert_eq!(body["peerSearch"]["sources"], json!(["tracker:udp://t.example.com", "dht:aabb"]));

        // Without a tracker the server must use its own list, which a peerSearch would replace.
        for sources in [json!(null), json!([]), json!(["dht:aabb"])] {
            let bare = StreamItem::parse(&json!({ "name": "T", "infoHash": "AABB", "sources": sources }), "A");
            let bare = playable_url(&bare, "http://127.0.0.1:11470").expect("torrent playable");
            assert_eq!(bare.create_body.expect("create body").get("peerSearch"), None);
        }

        let plain = StreamItem::parse(
            &json!({ "name": "T", "infoHash": "AABB", "sources": ["udp://t.example.com", "dht:aabb"] }),
            "A",
        );
        let plain = playable_url(&plain, "http://127.0.0.1:11470").expect("torrent playable");
        let body = plain.create_body.expect("create body");
        assert_eq!(body["peerSearch"]["sources"], json!(["tracker:udp://t.example.com", "dht:aabb"]));

        let updated = with_file_idx(tp, 3);
        assert_eq!(updated.url, "http://127.0.0.1:11470/aabb/3");
    }

    #[test]
    fn load_reports_as_each_answers_in_addon_order_and_drops_unplayable() {
        let addons = addon::parse_collection(&json!({
            "addons": [
                {"transportUrl": "https://slow.example.com/manifest.json", "manifest": {"id": "s", "name": "Slow", "resources": ["stream"], "types": ["movie"], "idPrefixes": ["tt"]}},
                {"transportUrl": "https://meta.example.com/manifest.json", "manifest": {"id": "m", "name": "Meta", "resources": ["meta"], "types": ["movie"]}},
                {"transportUrl": "https://fast.example.com/manifest.json", "manifest": {"id": "f", "name": "Fast", "resources": ["stream"], "types": ["movie"]}},
                {"transportUrl": "https://down.example.com/manifest.json", "manifest": {"id": "d", "name": "Down", "resources": ["stream"], "types": ["movie"]}}
            ]
        }));

        let asked = Mutex::new(Vec::new());
        let mut updates = Vec::new();
        let mut dones = Vec::new();
        let final_list = load_with(
            &addons,
            "movie",
            "tt0013442",
            |a, _, _, _| {
                asked.lock().unwrap().push(a.name.clone());
                match a.name.as_str() {
                    "Slow" => {
                        std::thread::sleep(Duration::from_millis(80));
                        Ok(vec![
                            StreamItem::parse(&json!({"name": "S1", "infoHash": "aa"}), &a.name),
                            StreamItem::parse(&json!({"name": "YT", "ytId": "x"}), &a.name),
                        ])
                    }
                    "Fast" => Ok(vec![StreamItem::parse(
                        &json!({"name": "F1", "url": "https://cdn.example.com/v.mp4"}),
                        &a.name,
                    )]),
                    _ => Err("down".to_string()),
                }
            },
            |sofar, done| {
                let names: Vec<String> = sofar.into_iter().filter_map(|s| s.name).collect();
                updates.push(names.join(" "));
                dones.push(done);
            },
        );

        assert!(!asked.lock().unwrap().iter().any(|n| n == "Meta"));
        assert_eq!(updates[0], "F1");
        assert_eq!(updates.last().map(String::as_str), Some("S1 F1"));
        assert_eq!(dones.iter().filter(|&&d| d).count(), 1);
        assert_eq!(dones.last().copied(), Some(true));
        assert_eq!(final_list.len(), 2);
        assert_eq!(final_list[0].name.as_deref(), Some("S1"));
        assert_eq!(final_list[1].name.as_deref(), Some("F1"));
    }

    #[test]
    fn parses_subtitles_http_only() {
        let subs = parse_subtitles(&json!({
            "subtitles": [
                {"url": "https://subs.example.com/en.vtt", "lang": "eng"},
                {"url": "ftp://subs.example.com/bad.srt", "lang": "fra"}
            ]
        }));
        assert_eq!(subs, vec![Subtitle { url: "https://subs.example.com/en.vtt".into(), lang: "eng".into() }]);
    }
}