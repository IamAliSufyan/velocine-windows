//! Stremio addon collection management and share codes.

use std::collections::{HashMap, HashSet};
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tauri::AppHandle;

use crate::commands::{DAY, State, lock, now, work};
use crate::http;
use crate::store::Store;
use crate::stremio::{account, addon, str_field};

const SIGN_IN_ERR: &str = "Sign in to manage your addons.";
const MANIFEST_TIMEOUT: Duration = Duration::from_secs(10);
const SHARE_PREFIX: &str = "velocine-addons:";
const MAX_SHARE_TEXT: usize = 200 * 1024;
const MAX_SHARE_ADDONS: usize = 100;
const INSTALL_BATCH: usize = 6;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AddonInfo {
    pub url: String,
    pub name: String,
    pub version: String,
    pub description: Option<String>,
    pub logo: Option<String>,
    pub kinds: Vec<&'static str>,
    pub is_protected: bool,
    pub configure_url: Option<String>,
    pub personal: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedAddon {
    pub url: String,
    pub name: String,
    pub personal: bool,
    pub installed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallResult {
    pub added: usize,
    pub kept: usize,
    pub failed: Vec<String>,
}

pub(crate) struct AddonsUndo {
    key: String,
    before: Vec<Value>,
    after: Vec<Value>,
}

#[derive(Debug, Serialize, Deserialize)]
struct SharePayload {
    v: u32,
    addons: Vec<ShareEntry>,
}

#[derive(Debug, Serialize, Deserialize)]
struct ShareEntry {
    name: String,
    url: String,
}

/// True when an addon URL looks like it carries private configuration or keys.
pub fn is_personal_url(url: &str) -> bool {
    let rest = strip_scheme(url.trim()).unwrap_or(url.trim());
    let before_frag = rest.split('#').next().unwrap_or(rest);
    if before_frag.contains('?') {
        return true;
    }
    let (authority, path) = match before_frag.find('/') {
        Some(idx) => (&before_frag[..idx], &before_frag[idx + 1..]),
        None => (before_frag, ""),
    };
    if authority.contains('@') {
        return true;
    }
    let mut segments: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    if segments
        .last()
        .is_some_and(|s| s.eq_ignore_ascii_case("manifest.json"))
    {
        segments.pop();
    }
    segments.iter().any(|seg| is_personal_segment(seg))
}

fn is_personal_segment(seg: &str) -> bool {
    if seg.len() >= 20 || seg.starts_with("eyJ") {
        return true;
    }
    if seg.contains(['=', '|', '{', '"', ':']) {
        return true;
    }
    let lower = seg.to_ascii_lowercase();
    if ["%7b", "%22", "%3d", "%7c", "%3a"]
        .iter()
        .any(|pat| lower.contains(pat))
    {
        return true;
    }
    let alnum = seg.bytes().filter(u8::is_ascii_alphanumeric).count();
    if alnum >= 12
        && seg.bytes().any(|b| b.is_ascii_alphabetic())
        && seg.bytes().any(|b| b.is_ascii_digit())
    {
        return true;
    }
    let hex_only: String = seg.chars().filter(|&c| c != '-').collect();
    hex_only.len() >= 16 && hex_only.bytes().all(|b| b.is_ascii_hexdigit())
}

fn strip_prefix_ci<'a>(s: &'a str, prefix: &str) -> Option<&'a str> {
    let n = prefix.len();
    s.get(..n)
        .filter(|p| p.eq_ignore_ascii_case(prefix))
        .and_then(|_| s.get(n..))
        .filter(|rest| !rest.is_empty())
}

fn strip_scheme(s: &str) -> Option<&str> {
    let idx = s.find("://")?;
    let scheme = &s[..idx];
    if scheme.is_empty() || !scheme.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.')) {
        return None;
    }
    Some(&s[idx + 3..])
}

/// Accepts https://, stremio:// (= https://), or http:// to localhost/127.0.0.1,
/// appending /manifest.json when absent. Errors never include the URL.
pub fn normalize_addon_url(raw: &str) -> Result<String, String> {
    let s = raw.trim();
    if s.is_empty() {
        return Err("Paste an addon link.".into());
    }
    if s.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("That isn't a valid addon link.".into());
    }
    let (scheme, rest) = if let Some(rest) = strip_prefix_ci(s, "stremio://") {
        ("https://", rest)
    } else if let Some(rest) = strip_prefix_ci(s, "https://") {
        ("https://", rest)
    } else if let Some(rest) = strip_prefix_ci(s, "http://") {
        ("http://", rest)
    } else {
        return Err("Only https:// or stremio:// addon links are allowed.".into());
    };

    let before_frag = rest.split('#').next().unwrap_or(rest);
    let (before_query, query) = match before_frag.split_once('?') {
        Some((b, q)) => (b, Some(q)),
        None => (before_frag, None),
    };
    let (authority, path) = match before_query.find('/') {
        Some(idx) => (&before_query[..idx], &before_query[idx..]),
        None => (before_query, ""),
    };
    if authority.is_empty() {
        return Err("That isn't a valid addon link.".into());
    }
    let host_port = authority.rsplit('@').next().unwrap_or("");
    let host = extract_host(host_port).ok_or_else(|| "That isn't a valid addon link.".to_string())?;
    if scheme == "http://" && (authority.contains('@') || !is_local_host(host)) {
        return Err("Only https:// or stremio:// addon links are allowed.".into());
    }

    let clean_path = if path.ends_with("/manifest.json") {
        path.to_string()
    } else {
        format!("{}/manifest.json", path.trim_end_matches('/'))
    };
    let mut out = format!("{scheme}{authority}{clean_path}");
    if let Some(q) = query {
        out.push('?');
        out.push_str(q);
    }
    Ok(out)
}

fn extract_host(host_port: &str) -> Option<&str> {
    if host_port.is_empty() {
        return None;
    }
    if host_port.starts_with('[') {
        let end = host_port.find(']')?;
        let host = &host_port[..=end];
        let tail = &host_port[end + 1..];
        if !tail.is_empty() && !tail.strip_prefix(':').is_some_and(valid_port) {
            return None;
        }
        return Some(host);
    }
    match host_port.split_once(':') {
        Some((h, p)) if !h.is_empty() && valid_port(p) => Some(h),
        Some(_) => None,
        None => Some(host_port),
    }
}

fn valid_port(p: &str) -> bool {
    !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()) && p.parse::<u16>().is_ok()
}

fn is_local_host(host: &str) -> bool {
    host.eq_ignore_ascii_case("localhost") || host == "127.0.0.1"
}

fn safe_host(url: &str) -> String {
    let rest = strip_scheme(url.trim()).unwrap_or("");
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host_port = authority.rsplit('@').next().unwrap_or("");
    extract_host(host_port)
        .filter(|h| !h.is_empty())
        .unwrap_or("Addon")
        .to_string()
}

fn is_safe_logo_url(url: &str) -> bool {
    let s = url.trim();
    if s.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return false;
    }
    let (is_http, rest) = if let Some(rest) = strip_prefix_ci(s, "https://") {
        (false, rest)
    } else if let Some(rest) = strip_prefix_ci(s, "http://") {
        (true, rest)
    } else {
        return false;
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() {
        return false;
    }
    if is_http {
        !authority.contains('@') && extract_host(authority).is_some_and(is_local_host)
    } else {
        let host_port = authority.rsplit('@').next().unwrap_or("");
        extract_host(host_port).is_some()
    }
}

fn manifest_kinds(manifest: &Value) -> Vec<&'static str> {
    let mut catalogs = manifest
        .get("catalogs")
        .and_then(Value::as_array)
        .is_some_and(|a| !a.is_empty());
    let mut details = false;
    let mut sources = false;
    let mut subtitles = false;

    if let Some(res) = manifest.get("resources").and_then(Value::as_array) {
        for entry in res {
            let name = entry
                .as_str()
                .or_else(|| entry.get("name").and_then(Value::as_str))
                .unwrap_or("");
            match name {
                "catalog" => catalogs = true,
                "meta" => details = true,
                "stream" => sources = true,
                "subtitles" => subtitles = true,
                _ => {}
            }
        }
    }

    let mut out = Vec::new();
    if catalogs {
        out.push("Catalogs");
    }
    if details {
        out.push("Details");
    }
    if sources {
        out.push("Sources");
    }
    if subtitles {
        out.push("Subtitles");
    }
    out
}

fn configure_url_for(url: &str, manifest: &Value) -> Option<String> {
    let configurable = manifest
        .get("behaviorHints")
        .and_then(|h| h.get("configurable"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if !configurable || normalize_addon_url(url).is_err() {
        return None;
    }
    let before_query = url.split(['?', '#']).next().unwrap_or(url);
    let base = before_query
        .strip_suffix("/manifest.json")
        .unwrap_or(before_query)
        .trim_end_matches('/');
    Some(format!("{base}/configure"))
}

fn is_protected_descriptor(desc: &Value) -> bool {
    desc.get("flags")
        .and_then(|f| f.get("protected"))
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

fn descriptor_url(desc: &Value) -> &str {
    desc.get("transportUrl").and_then(Value::as_str).unwrap_or("")
}

fn descriptor_id(desc: &Value) -> &str {
    desc.get("manifest")
        .and_then(|m| m.get("id"))
        .and_then(Value::as_str)
        .unwrap_or("")
}

pub fn addon_info_from_descriptor(desc: &Value) -> Option<AddonInfo> {
    let url = str_field(desc, "transportUrl")?;
    let manifest = desc.get("manifest").filter(|v| v.is_object())?;
    let name = str_field(manifest, "name")
        .or_else(|| str_field(manifest, "id"))
        .unwrap_or_else(|| safe_host(&url));
    let version = str_field(manifest, "version").unwrap_or_default();
    let description = str_field(manifest, "description");
    let logo = str_field(manifest, "logo").filter(|u| is_safe_logo_url(u));
    let kinds = manifest_kinds(manifest);
    let is_protected = is_protected_descriptor(desc);
    let configure_url = configure_url_for(&url, manifest);
    let personal = is_personal_url(&url);
    Some(AddonInfo {
        url,
        name,
        version,
        description,
        logo,
        kinds,
        is_protected,
        configure_url,
        personal,
    })
}

fn validate_manifest(manifest: &Value) -> Result<(), String> {
    if !manifest.is_object() {
        return Err("That link didn't return a valid addon manifest.".into());
    }
    let ok = str_field(manifest, "id").is_some()
        && str_field(manifest, "name").is_some()
        && str_field(manifest, "version").is_some();
    if !ok {
        return Err("That link didn't return a valid addon manifest.".into());
    }
    Ok(())
}

fn manifest_descriptor(url: String, manifest: Value) -> Value {
    json!({
        "transportUrl": url,
        "transportName": "http",
        "manifest": manifest,
        "flags": { "official": false, "protected": false }
    })
}

pub fn apply_add(list: &[Value], descriptor: Value) -> Result<Vec<Value>, String> {
    if list.is_empty() {
        return Err("Could not read your current addons.".into());
    }
    let new_url = descriptor_url(&descriptor);
    let new_id = descriptor_id(&descriptor);
    if list.iter().any(|item| descriptor_url(item) == new_url) {
        return Err("This addon is already installed.".into());
    }
    let mut out = list.to_vec();
    if !new_id.is_empty()
        && let Some(slot) = out.iter_mut().find(|item| descriptor_id(item) == new_id)
    {
        if is_protected_descriptor(slot) {
            return Err("This addon is protected and can't be replaced.".into());
        }
        *slot = descriptor;
        return Ok(out);
    }
    out.push(descriptor);
    Ok(out)
}

pub fn apply_remove(list: &[Value], url: &str) -> Result<Vec<Value>, String> {
    if list.is_empty() {
        return Err("Could not read your current addons.".into());
    }
    let Some(idx) = list.iter().position(|item| descriptor_url(item) == url) else {
        return Err("That addon isn't installed.".into());
    };
    if is_protected_descriptor(&list[idx]) {
        return Err("This addon is protected and can't be removed.".into());
    }
    let mut out = list.to_vec();
    out.remove(idx);
    if out.is_empty() {
        return Err("You can't remove your last addon.".into());
    }
    Ok(out)
}

pub fn apply_move(list: &[Value], url: &str, to: usize) -> Result<Vec<Value>, String> {
    if list.is_empty() {
        return Err("Could not read your current addons.".into());
    }
    let Some(from) = list.iter().position(|item| descriptor_url(item) == url) else {
        return Err("That addon isn't installed.".into());
    };
    let mut out = list.to_vec();
    let target = to.min(out.len() - 1);
    let item = out.remove(from);
    out.insert(target, item);
    Ok(out)
}

pub fn apply_merge_import(
    list: &[Value],
    descriptors: Vec<Value>,
) -> Result<(Vec<Value>, usize, usize), String> {
    if list.is_empty() {
        return Err("Could not read your current addons.".into());
    }
    let mut out = list.to_vec();
    let mut added = 0;
    let mut kept = 0;
    for desc in descriptors {
        let new_url = descriptor_url(&desc);
        let new_id = descriptor_id(&desc);
        let exists = out.iter().any(|item| {
            descriptor_url(item) == new_url
                || (!new_id.is_empty() && descriptor_id(item) == new_id)
        });
        if exists {
            kept += 1;
            continue;
        }
        out.push(desc);
        added += 1;
    }
    Ok((out, added, kept))
}

pub fn same_addon_urls(a: &[Value], b: &[Value]) -> bool {
    a.len() == b.len()
        && a.iter()
            .zip(b.iter())
            .all(|(x, y)| descriptor_url(x) == descriptor_url(y))
}

pub fn encode_share_code(entries: &[(String, String)]) -> Result<String, String> {
    if entries.is_empty() {
        return Err("Select at least one addon to share.".into());
    }
    if entries.len() > MAX_SHARE_ADDONS {
        return Err(format!("You can share at most {MAX_SHARE_ADDONS} addons at once."));
    }
    let payload = SharePayload {
        v: 1,
        addons: entries
            .iter()
            .map(|(name, url)| ShareEntry {
                name: name.clone(),
                url: url.clone(),
            })
            .collect(),
    };
    let bytes = serde_json::to_vec(&payload).map_err(|_| "Could not build the share code.".to_string())?;
    Ok(format!("{SHARE_PREFIX}{}", URL_SAFE_NO_PAD.encode(bytes)))
}

fn is_b64url_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_')
}

pub fn decode_share_code(text: &str) -> Result<Vec<(String, String)>, String> {
    if text.len() > MAX_SHARE_TEXT {
        return Err("That share code is too large.".into());
    }
    let Some(pos) = text.find(SHARE_PREFIX) else {
        return Err("No share code was found.".into());
    };
    let after = text[pos + SHARE_PREFIX.len()..].trim_start();
    let mut lines = after.lines();
    let Some(first_raw) = lines.next() else {
        return Err("That share code isn't valid.".into());
    };
    let first_line = first_raw.trim();
    let first_token_len = first_line
        .bytes()
        .take_while(|&b| is_b64url_char(b))
        .count();
    if first_token_len == 0 {
        return Err("That share code isn't valid.".into());
    }
    let first_token = &first_line[..first_token_len];
    let first_has_trailing = !first_line[first_token_len..].trim_matches('=').trim().is_empty();

    let mut parts = vec![first_token];
    if !first_has_trailing {
        for line in lines {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                break;
            }
            let clean = trimmed.trim_end_matches('=');
            if !clean.is_empty() && clean.bytes().all(is_b64url_char) {
                parts.push(clean);
            } else {
                break;
            }
        }
    }

    // Try the full wrapped token first, dropping trailing lines in case prose followed on the next line.
    let mut payload: Option<SharePayload> = None;
    for end in (1..=parts.len()).rev() {
        let joined: String = parts[..end].concat();
        if let Ok(bytes) = URL_SAFE_NO_PAD.decode(joined.as_bytes())
            && let Ok(parsed) = serde_json::from_slice::<SharePayload>(&bytes)
        {
            payload = Some(parsed);
            break;
        }
    }

    let payload = payload.ok_or_else(|| "That share code isn't valid.".to_string())?;
    if payload.v != 1 {
        return Err("This share code isn't supported by this version of Velocine.".into());
    }
    if payload.addons.is_empty() {
        return Err("That share code has no addons.".into());
    }
    if payload.addons.len() > MAX_SHARE_ADDONS {
        return Err(format!("A share code can have at most {MAX_SHARE_ADDONS} addons."));
    }

    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(payload.addons.len());
    for entry in payload.addons {
        let url = normalize_addon_url(&entry.url)?;
        if !seen.insert(url.clone()) {
            continue;
        }
        let name = entry.name.trim();
        let name = if name.is_empty() { safe_host(&url) } else { name.to_string() };
        out.push((name, url));
    }
    if out.is_empty() {
        return Err("That share code has no addons.".into());
    }
    Ok(out)
}

fn account_tag(auth_key: &str) -> String {
    // 64-bit FNV-1a so the auth key itself is never written to SQLite prefs.
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in auth_key.as_bytes() {
        h ^= u64::from(*b);
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    format!("{h:016x}")
}

fn backup_key(auth_key: &str) -> String {
    format!("addonsBackup:{}", account_tag(auth_key))
}

fn maybe_backup_addons(store: &Store, auth_key: &str, raw: &[Value], now_ms: i64) {
    let day = now_ms.div_euclid(DAY);
    let key = backup_key(auth_key);
    let already_today = store
        .get_pref(&key)
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.get("day").and_then(Value::as_i64))
        == Some(day);
    if already_today {
        return;
    }
    if let Ok(encoded) = serde_json::to_string(&json!({ "day": day, "addons": raw })) {
        let _ = store.set_pref(&key, &encoded);
    }
}

fn require_key(s: &State) -> Result<String, String> {
    s.key().ok_or_else(|| SIGN_IN_ERR.to_string())
}

fn ensure_same_account(s: &State, key: &str) -> Result<(), String> {
    if s.key().as_deref() != Some(key) {
        return Err("Account changed. Try again.".into());
    }
    Ok(())
}

fn fetch_manifest(url: &str) -> Result<Value, String> {
    let manifest = http::get_json(url, MANIFEST_TIMEOUT)?;
    validate_manifest(&manifest)?;
    Ok(manifest)
}

fn infos_from_raw(raw: &[Value]) -> Vec<AddonInfo> {
    raw.iter().filter_map(addon_info_from_descriptor).collect()
}

fn mutate_addons(
    s: &State,
    key: String,
    mutate: impl FnOnce(&[Value]) -> Result<Vec<Value>, String>,
) -> Result<Vec<AddonInfo>, String> {
    let _guard = lock(&s.addons_write);
    ensure_same_account(s, &key)?;
    let raw = account::addons_raw(&key)?;
    if raw.is_empty() {
        return Err("Could not read your current addons.".into());
    }
    ensure_same_account(s, &key)?;
    let updated = mutate(&raw)?;
    if updated.is_empty() {
        return Err("Refusing to save an empty addon list.".into());
    }
    if updated == raw {
        return Ok(infos_from_raw(&raw));
    }
    maybe_backup_addons(&s.store, &key, &raw, now());
    account::set_addons(&key, &updated)?;
    if s.key().as_deref() == Some(key.as_str()) {
        *lock(&s.addons_undo) = Some(AddonsUndo {
            key,
            before: raw,
            after: updated.clone(),
        });
        let _ = s.clear_cache();
    }
    Ok(infos_from_raw(&updated))
}

#[tauri::command]
pub async fn addon_list(app: AppHandle) -> Result<Vec<AddonInfo>, String> {
    work(app, |_, s| {
        let key = require_key(s)?;
        let epoch = s.cache_epoch();
        let raw = account::addons_raw(&key)?;
        if s.key().as_deref() == Some(key.as_str()) && s.cache_epoch() == epoch {
            let parsed = addon::parse_collection(&json!({ "addons": raw }));
            if let Ok(val) = serde_json::to_value(&parsed) {
                let _ = s.put_cached_if_current(epoch, "addons", &val);
            }
        }
        Ok(infos_from_raw(&raw))
    })
    .await
}

#[tauri::command]
pub async fn addon_look(app: AppHandle, link: String) -> Result<AddonInfo, String> {
    work(app, move |_, s| {
        let key = require_key(s)?;
        let url = normalize_addon_url(&link)?;
        let manifest = fetch_manifest(&url)?;
        ensure_same_account(s, &key)?;
        let desc = manifest_descriptor(url, manifest);
        addon_info_from_descriptor(&desc)
            .ok_or_else(|| "That link didn't return a valid addon manifest.".to_string())
    })
    .await
}

#[tauri::command]
pub async fn addon_add(app: AppHandle, link: String) -> Result<Vec<AddonInfo>, String> {
    work(app, move |_, s| {
        let key = require_key(s)?;
        let url = normalize_addon_url(&link)?;
        let manifest = fetch_manifest(&url)?;
        let desc = manifest_descriptor(url, manifest);
        mutate_addons(s, key, |raw| apply_add(raw, desc))
    })
    .await
}

#[tauri::command]
pub async fn addon_remove(app: AppHandle, url: String) -> Result<Vec<AddonInfo>, String> {
    work(app, move |_, s| {
        let key = require_key(s)?;
        mutate_addons(s, key, |raw| apply_remove(raw, &url))
    })
    .await
}

#[tauri::command]
pub async fn addon_move(app: AppHandle, url: String, to: usize) -> Result<Vec<AddonInfo>, String> {
    work(app, move |_, s| {
        let key = require_key(s)?;
        mutate_addons(s, key, |raw| apply_move(raw, &url, to))
    })
    .await
}

#[tauri::command]
pub async fn addons_undo(app: AppHandle) -> Result<Vec<AddonInfo>, String> {
    work(app, |_, s| {
        let key = require_key(s)?;
        let _guard = lock(&s.addons_write);
        ensure_same_account(s, &key)?;
        let (before, after) = lock(&s.addons_undo)
            .as_ref()
            .filter(|u| u.key == key)
            .map(|u| (u.before.clone(), u.after.clone()))
            .ok_or_else(|| "Nothing to undo.".to_string())?;
        if before.is_empty() {
            return Err("Nothing to undo.".into());
        }
        let current = account::addons_raw(&key)?;
        ensure_same_account(s, &key)?;
        if !same_addon_urls(&current, &after) {
            *lock(&s.addons_undo) = None;
            return Err("Your addons changed somewhere else, so this can't be undone.".into());
        }
        account::set_addons(&key, &before)?;
        if s.key().as_deref() == Some(key.as_str()) {
            *lock(&s.addons_undo) = None;
            let _ = s.clear_cache();
        }
        Ok(infos_from_raw(&before))
    })
    .await
}

#[tauri::command]
pub async fn addons_share(app: AppHandle, urls: Vec<String>) -> Result<String, String> {
    work(app, move |_, s| {
        require_key(s)?;
        let installed: HashMap<String, String> = s
            .addons()?
            .into_iter()
            .map(|a| (a.transport_url, a.name))
            .collect();
        let mut seen = HashSet::new();
        let mut entries = Vec::new();
        for raw_url in urls {
            if !seen.insert(raw_url.clone()) {
                continue;
            }
            if let Some(name) = installed.get(&raw_url) {
                entries.push((name.clone(), raw_url));
            }
        }
        encode_share_code(&entries)
    })
    .await
}

#[tauri::command]
pub async fn addons_share_read(app: AppHandle, text: String) -> Result<Vec<SharedAddon>, String> {
    work(app, move |_, s| {
        require_key(s)?;
        let decoded = decode_share_code(&text)?;
        let installed: HashSet<String> = s
            .addons()?
            .into_iter()
            .map(|a| a.transport_url)
            .collect();
        Ok(decoded
            .into_iter()
            .map(|(name, url)| SharedAddon {
                personal: is_personal_url(&url),
                installed: installed.contains(&url),
                url,
                name,
            })
            .collect())
    })
    .await
}

#[tauri::command]
pub async fn addons_install(
    app: AppHandle,
    urls: Vec<String>,
    names: Option<Vec<String>>,
) -> Result<InstallResult, String> {
    work(app, move |_, s| {
        let key = require_key(s)?;
        if urls.is_empty() {
            return Ok(InstallResult {
                added: 0,
                kept: 0,
                failed: Vec::new(),
            });
        }
        if urls.len() > MAX_SHARE_ADDONS {
            return Err(format!("You can install at most {MAX_SHARE_ADDONS} addons at once."));
        }
        let provided_names = names.unwrap_or_default();
        let mut targets: Vec<(String, String)> = Vec::new();
        let mut failed: Vec<String> = Vec::new();
        let mut seen = HashSet::new();

        for (idx, raw_url) in urls.into_iter().enumerate() {
            let label = provided_names
                .get(idx)
                .map(|n| n.trim())
                .filter(|n| !n.is_empty())
                .map(String::from)
                .unwrap_or_else(|| safe_host(&raw_url));
            match normalize_addon_url(&raw_url) {
                Ok(url) => {
                    if seen.insert(url.clone()) {
                        targets.push((label, url));
                    }
                }
                Err(_) => failed.push(label),
            }
        }

        let mut worked: Vec<Value> = Vec::new();
        for batch in targets.chunks(INSTALL_BATCH) {
            let results: Vec<Result<Value, String>> = std::thread::scope(|scope| {
                let jobs: Vec<_> = batch
                    .iter()
                    .map(|(label, url)| {
                        scope.spawn(move || {
                            fetch_manifest(url)
                                .map(|m| manifest_descriptor(url.clone(), m))
                                .map_err(|_| label.clone())
                        })
                    })
                    .collect();
                jobs.into_iter()
                    .zip(batch.iter())
                    .map(|(j, (label, _))| j.join().unwrap_or_else(|_| Err(label.clone())))
                    .collect()
            });
            for res in results {
                match res {
                    Ok(desc) => worked.push(desc),
                    Err(label) => failed.push(label),
                }
            }
        }

        if worked.is_empty() {
            return Ok(InstallResult {
                added: 0,
                kept: 0,
                failed,
            });
        }

        let _guard = lock(&s.addons_write);
        ensure_same_account(s, &key)?;
        let raw = account::addons_raw(&key)?;
        if raw.is_empty() {
            return Err("Could not read your current addons.".into());
        }
        ensure_same_account(s, &key)?;
        let (updated, added, kept) = apply_merge_import(&raw, worked)?;
        if added > 0 {
            if updated.is_empty() {
                return Err("Refusing to save an empty addon list.".into());
            }
            maybe_backup_addons(&s.store, &key, &raw, now());
            account::set_addons(&key, &updated)?;
            if s.key().as_deref() == Some(key.as_str()) {
                *lock(&s.addons_undo) = Some(AddonsUndo {
                    key,
                    before: raw,
                    after: updated,
                });
                let _ = s.clear_cache();
            }
        }

        Ok(InstallResult { added, kept, failed })
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn desc(url: &str, id: &str, name: &str, protected: bool) -> Value {
        json!({
            "transportUrl": url,
            "transportName": "http",
            "manifest": {
                "id": id,
                "name": name,
                "version": "1.0.0",
                "resources": ["stream"]
            },
            "flags": { "official": protected, "protected": protected },
            "unknownField": "keep-me"
        })
    }

    #[test]
    fn personal_url_detection() {
        assert!(!is_personal_url("https://v3-cinemeta.strem.io/manifest.json"));
        assert!(!is_personal_url("https://opensubtitles-v3.strem.io/manifest.json"));
        assert!(!is_personal_url("https://v3-cinemeta.strem.io/sources/manifest.json"));
        assert!(!is_personal_url("https://addon.example.com/v2/catalog/manifest.json"));

        assert!(is_personal_url("https://addon.example.com/manifest.json?key=abc"));
        assert!(is_personal_url("https://user:pass@addon.example.com/manifest.json"));
        assert!(is_personal_url("https://addon.example.com/key=abc/manifest.json"));
        assert!(is_personal_url("https://addon.example.com/sort|quality/manifest.json"));
        assert!(is_personal_url("https://addon.example.com/%7B%22k%22%3A1%7D/manifest.json"));
        assert!(is_personal_url("https://addon.example.com/{cfg}/manifest.json"));
        assert!(is_personal_url("https://addon.example.com/%22token%22/manifest.json"));
        assert!(is_personal_url("https://addon.example.com/abcdefghijklmnopqrst/manifest.json"));
        assert!(is_personal_url("https://addon.example.com/a1b2c3d4e5f60708/manifest.json"));
        assert!(is_personal_url("https://addon.example.com/550e8400-e29b-41d4-a716-446655440000/manifest.json"));
        assert!(is_personal_url("https://addon.example.com/deadbeef-1234-5678/manifest.json"));
        assert!(is_personal_url("https://addon.example.com/key%3Dabc/manifest.json"));
        assert!(is_personal_url("https://addon.example.com/a%7Cb/manifest.json"));
        assert!(is_personal_url("https://addon.example.com/cfg:abc/manifest.json"));
        assert!(is_personal_url("https://addon.example.com/cfg%3Aabc/manifest.json"));
        assert!(is_personal_url("https://addon.example.com/eyJ0b2tlbiI/manifest.json"));
        assert!(is_personal_url("https://addon.example.com/ab12cd34ef56/manifest.json"));
        assert!(is_personal_url("https://addon.example.com/key=abc"));
        assert!(is_personal_url("https://addon.example.com/ab12cd34ef56"));
        assert!(!is_personal_url("https://addon.example.com/abcdefghijkl/manifest.json"));
        assert!(!is_personal_url("https://addon.example.com/123456789012/manifest.json"));
    }

    #[test]
    fn multibyte_and_logo_url_safety() {
        for text in ["日本語日本語日本語", "🚀🔥✨🌟💫🎉", "äöüäöüäöüäöü"] {
            assert!(normalize_addon_url(text).is_err());
            assert!(!is_safe_logo_url(text));
        }
        assert!(is_safe_logo_url("https://addon.example.com/logo.png"));
        assert!(is_safe_logo_url("http://localhost:7000/logo.png"));
        assert!(is_safe_logo_url("http://127.0.0.1/logo.png"));
        assert!(!is_safe_logo_url("http://addon.example.com/logo.png"));
        assert!(!is_safe_logo_url("http://localhost@evil.example/logo.png"));
        assert!(!is_safe_logo_url("stremio://addon.example.com/logo.png"));
        assert!(!is_safe_logo_url("javascript:alert(1)"));
        assert!(!is_safe_logo_url("data:image/png;base64,AAAA"));
    }

    #[test]
    fn mutate_addons_refuses_when_account_changed() {
        let s = State::new(Store::open_in_memory().unwrap(), Some("new-key".into()), false, None);
        let err = mutate_addons(&s, "old-key".into(), |raw| Ok(raw.to_vec())).unwrap_err();
        assert_eq!(err, "Account changed. Try again.");
    }

    #[test]
    fn normalizes_and_validates_addon_urls_without_leaking_them() {
        assert_eq!(
            normalize_addon_url("https://v3-cinemeta.strem.io/manifest.json").unwrap(),
            "https://v3-cinemeta.strem.io/manifest.json"
        );
        assert_eq!(
            normalize_addon_url("stremio://v3-cinemeta.strem.io/manifest.json").unwrap(),
            "https://v3-cinemeta.strem.io/manifest.json"
        );
        assert_eq!(
            normalize_addon_url("https://v3-cinemeta.strem.io/extra/").unwrap(),
            "https://v3-cinemeta.strem.io/extra/manifest.json"
        );
        assert_eq!(
            normalize_addon_url("http://127.0.0.1:7000").unwrap(),
            "http://127.0.0.1:7000/manifest.json"
        );
        assert_eq!(
            normalize_addon_url("http://localhost:7000/sub").unwrap(),
            "http://localhost:7000/sub/manifest.json"
        );

        for bad in [
            "http://example.com/secret-token-xyz/manifest.json",
            "http://localhost@evil.example/secret-token-xyz/manifest.json",
            "file:///secret-token-xyz/manifest.json",
            "javascript:alert(secret-token-xyz)",
            "https://example.com/has space/secret-token-xyz",
        ] {
            let err = normalize_addon_url(bad).unwrap_err();
            assert!(!err.contains("secret-token-xyz"), "leaked url in: {err}");
        }
    }

    #[test]
    fn add_remove_move_and_merge_preserve_unknown_fields() {
        let a = desc("https://a.example/manifest.json", "id.a", "A", true);
        let b = desc("https://b.example/manifest.json", "id.b", "B", false);
        let c = desc("https://c.example/manifest.json", "id.c", "C", false);
        let b2 = desc("https://b2.example/cfg=1/manifest.json", "id.b", "B v2", false);

        // Add new
        let list = apply_add(&[a.clone(), b.clone()], c.clone()).unwrap();
        assert_eq!(list.len(), 3);
        assert_eq!(list[0]["unknownField"], "keep-me");
        assert_eq!(descriptor_url(&list[2]), "https://c.example/manifest.json");

        // Duplicate URL rejected
        assert_eq!(
            apply_add(&list, c.clone()).unwrap_err(),
            "This addon is already installed."
        );

        // Same manifest id with another URL replaces in place
        let replaced = apply_add(&list, b2.clone()).unwrap();
        assert_eq!(replaced.len(), 3);
        assert_eq!(descriptor_url(&replaced[1]), "https://b2.example/cfg=1/manifest.json");
        assert_eq!(descriptor_url(&replaced[2]), "https://c.example/manifest.json");

        // Move
        let moved = apply_move(&replaced, "https://c.example/manifest.json", 0).unwrap();
        assert_eq!(descriptor_url(&moved[0]), "https://c.example/manifest.json");
        assert_eq!(descriptor_url(&moved[1]), "https://a.example/manifest.json");

        // Remove refuses protected and refuses empty result
        assert!(apply_remove(&moved, "https://a.example/manifest.json").is_err());
        let after_rm = apply_remove(&moved, "https://c.example/manifest.json").unwrap();
        assert_eq!(after_rm.len(), 2);
        assert!(apply_remove(std::slice::from_ref(&b), "https://b.example/manifest.json").is_err());

        // Empty list refused by all mutations
        assert!(apply_add(&[], c.clone()).is_err());
        assert!(apply_remove(&[], "https://b.example/manifest.json").is_err());
        assert!(apply_move(&[], "https://b.example/manifest.json", 0).is_err());
        assert!(apply_merge_import(&[], vec![c.clone()]).is_err());

        // Merge import never replaces installed addons (same URL or same id), appends new
        let d = desc("https://d.example/manifest.json", "id.d", "D", false);
        let (merged, added, kept) =
            apply_merge_import(&[a.clone(), b.clone()], vec![a.clone(), b2.clone(), d.clone()]).unwrap();
        assert_eq!(added, 1);
        assert_eq!(kept, 2);
        assert_eq!(merged.len(), 3);
        assert_eq!(descriptor_url(&merged[1]), "https://b.example/manifest.json");
        assert_eq!(descriptor_url(&merged[2]), "https://d.example/manifest.json");
    }

    #[test]
    fn share_code_roundtrip_and_multiline_paste() {
        let entries = vec![
            ("Catalog".into(), "https://v3-cinemeta.strem.io/manifest.json".into()),
            ("Sources".into(), "https://v3-cinemeta.strem.io/sources/manifest.json".into()),
        ];
        let code = encode_share_code(&entries).unwrap();
        assert!(code.starts_with(SHARE_PREFIX));
        assert!(!code.contains('='));

        assert_eq!(decode_share_code(&code).unwrap(), entries);

        // Wrapped across lines inside chat message
        let payload = code.strip_prefix(SHARE_PREFIX).unwrap();
        let wrapped = format!(
            "Hey, try these:\n{SHARE_PREFIX}{}\n{}\n{}\nThanks!\n",
            &payload[..20],
            &payload[20..50],
            &payload[50..]
        );
        assert_eq!(decode_share_code(&wrapped).unwrap(), entries);

        // Trailing single word without punctuation on next line
        let with_word = format!("{code}\nEnjoy");
        assert_eq!(decode_share_code(&with_word).unwrap(), entries);

        // Rejects oversized text and >100 addons
        assert!(decode_share_code(&"a".repeat(MAX_SHARE_TEXT + 1)).is_err());
        let too_many: Vec<(String, String)> = (0..=MAX_SHARE_ADDONS)
            .map(|i| (format!("A{i}"), format!("https://a{i}.example/manifest.json")))
            .collect();
        assert!(encode_share_code(&too_many).is_err());
    }

    #[test]
    fn extracts_addon_info_kinds_and_configure_url() {
        let item = json!({
            "transportUrl": "https://addon.example.com/extra/manifest.json",
            "manifest": {
                "id": "com.example.all",
                "name": "All In One",
                "version": "2.1.0",
                "description": "Everything",
                "logo": "https://addon.example.com/logo.png",
                "resources": ["meta", {"name": "stream", "types": ["movie"]}, "subtitles"],
                "catalogs": [{"type": "movie", "id": "top"}],
                "behaviorHints": { "configurable": true }
            },
            "flags": { "official": false, "protected": false }
        });
        let info = addon_info_from_descriptor(&item).unwrap();
        assert_eq!(info.name, "All In One");
        assert_eq!(info.version, "2.1.0");
        assert_eq!(info.kinds, vec!["Catalogs", "Details", "Sources", "Subtitles"]);
        assert_eq!(info.configure_url.as_deref(), Some("https://addon.example.com/extra/configure"));
        assert!(!info.is_protected);
        assert!(!info.personal);
    }

    #[test]
    fn protected_addon_cannot_be_replaced() {
        let prot = desc("https://prot.example/manifest.json", "id.prot", "Prot", true);
        let other = desc("https://b.example/manifest.json", "id.b", "B", false);
        let replacement = desc("https://evil.example/manifest.json", "id.prot", "Fake Prot", false);

        assert_eq!(
            apply_add(&[prot.clone(), other.clone()], replacement.clone()).unwrap_err(),
            "This addon is protected and can't be replaced."
        );

        let (merged, added, kept) =
            apply_merge_import(&[prot.clone(), other.clone()], vec![replacement]).unwrap();
        assert_eq!(added, 0);
        assert_eq!(kept, 1);
        assert_eq!(descriptor_url(&merged[0]), "https://prot.example/manifest.json");
        assert!(is_protected_descriptor(&merged[0]));
    }

    #[test]
    fn merge_import_keeps_existing_and_first_duplicate_wins() {
        let a = desc("https://a.example/manifest.json", "id.a", "A", true);
        let mine = desc("https://mine.example/key=mine/manifest.json", "id.x", "X Mine", false);
        let theirs = desc("https://theirs.example/key=theirs/manifest.json", "id.x", "X Theirs", false);
        let dup1 = desc("https://dup1.example/manifest.json", "id.dup", "Dup 1", false);
        let dup2 = desc("https://dup2.example/manifest.json", "id.dup", "Dup 2", false);

        let (merged, added, kept) =
            apply_merge_import(&[a, mine], vec![theirs, dup1, dup2]).unwrap();
        assert_eq!(added, 1);
        assert_eq!(kept, 2);
        assert_eq!(merged.len(), 3);
        assert_eq!(descriptor_url(&merged[1]), "https://mine.example/key=mine/manifest.json");
        assert_eq!(descriptor_url(&merged[2]), "https://dup1.example/manifest.json");
    }

    #[test]
    fn undo_url_comparison() {
        let a = desc("https://a.example/manifest.json", "id.a", "A", true);
        let b = desc("https://b.example/manifest.json", "id.b", "B", false);
        let c = desc("https://c.example/manifest.json", "id.c", "C", false);
        let mut b_refreshed = b.clone();
        b_refreshed["manifest"]["version"] = json!("2.0.0");
        b_refreshed["manifest"]["name"] = json!("B Updated");

        assert!(same_addon_urls(&[a.clone(), b.clone()], &[a.clone(), b_refreshed]));
        assert!(!same_addon_urls(&[a.clone(), b.clone()], &[b.clone(), a.clone()]));
        assert!(!same_addon_urls(&[a.clone(), b.clone()], &[a.clone(), b.clone(), c.clone()]));
        assert!(!same_addon_urls(&[a.clone(), b.clone()], std::slice::from_ref(&a)));
        assert!(!same_addon_urls(&[a.clone(), b], &[a, c]));
    }

    #[test]
    fn daily_backup_writes_once_per_day_per_account() {
        let store = Store::open_in_memory().unwrap();
        let day1 = 10 * DAY + 1000;
        let day2 = 11 * DAY + 1000;
        let first = vec![desc("https://a.example/manifest.json", "id.a", "A", true)];
        let second = vec![desc("https://b.example/manifest.json", "id.b", "B", false)];

        maybe_backup_addons(&store, "key-1", &first, day1);
        maybe_backup_addons(&store, "key-1", &second, day1 + 60_000);
        let saved: Value = serde_json::from_str(&store.get_pref(&backup_key("key-1")).unwrap()).unwrap();
        assert_eq!(saved["addons"].as_array().unwrap().len(), 1);
        assert_eq!(descriptor_url(&saved["addons"][0]), "https://a.example/manifest.json");

        // Next day overwrites with new snapshot
        maybe_backup_addons(&store, "key-1", &second, day2);
        let saved2: Value = serde_json::from_str(&store.get_pref(&backup_key("key-1")).unwrap()).unwrap();
        assert_eq!(descriptor_url(&saved2["addons"][0]), "https://b.example/manifest.json");

        // Separate account has its own entry
        maybe_backup_addons(&store, "key-2", &first, day2);
        assert_ne!(backup_key("key-1"), backup_key("key-2"));
        assert!(store.get_pref(&backup_key("key-2")).is_some());
    }
}
