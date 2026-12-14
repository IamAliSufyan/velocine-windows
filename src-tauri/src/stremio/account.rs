use serde::Serialize;
use serde_json::{Value, json};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crate::http;

use super::addon::{self, Addon};
use super::library::LibraryItem;
use super::{str_field, url_encode};

const STREMIO_API: &str = "https://api.strem.io/api/";
const LINK_API: &str = "https://link.stremio.com/api/v2/";
const API_TIMEOUT: Duration = Duration::from_secs(15);
const LINK_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkCode {
    pub code: String,
    pub link: String,
    pub qr_url: Option<String>,
    pub expires_at_ms: i64,
}

/// Returns the sign-in key.
pub fn login(email: &str, password: &str) -> Result<String, String> {
    let body = json!({
        "type": "Login",
        "email": email,
        "password": password,
        "facebook": false
    });
    let res = http::post_json(&format!("{STREMIO_API}login"), &body, API_TIMEOUT)?;
    parse_login(&res)
}

pub fn user_email(key: &str) -> Result<Option<String>, String> {
    require_auth(key)?;
    let body = json!({ "type": "GetUser", "authKey": key });
    let res = http::post_json(&format!("{STREMIO_API}getUser"), &body, API_TIMEOUT)?;
    parse_user_email(&res)
}

pub fn addons(key: &str) -> Result<Vec<Addon>, String> {
    require_auth(key)?;
    let body = json!({ "type": "AddonCollectionGet", "authKey": key, "update": true });
    let res = http::post_json(
        &format!("{STREMIO_API}addonCollectionGet"),
        &body,
        API_TIMEOUT,
    )?;
    parse_addons(&res)
}

pub fn library(key: &str) -> Result<Vec<LibraryItem>, String> {
    require_auth(key)?;
    let body = json!({
        "authKey": key,
        "collection": "libraryItem",
        "ids": [],
        "all": true
    });
    let res = http::post_json(&format!("{STREMIO_API}datastoreGet"), &body, API_TIMEOUT)?;
    parse_library(&res)
}

pub fn new_link_code() -> Result<LinkCode, String> {
    let res = http::get_json(&format!("{LINK_API}create?type=Create"), LINK_TIMEOUT)?;
    parse_link_create(&res, now_ms()).ok_or_else(|| "No link code".to_string())
}

pub fn check_link_code(code: &str) -> Result<Option<String>, String> {
    let url = format!("{LINK_API}read?type=Read&code={}", url_encode(code));
    let res = http::get_json(&url, LINK_TIMEOUT)?;
    Ok(parse_link_read(&res))
}

pub fn parse_login(res: &Value) -> Result<String, String> {
    let r = extract_result(res)?;
    str_field(r, "authKey").ok_or_else(|| "Stremio: no auth key".to_string())
}

pub fn parse_user_email(res: &Value) -> Result<Option<String>, String> {
    let r = extract_result(res)?;
    Ok(str_field(r, "email"))
}

pub fn parse_addons(res: &Value) -> Result<Vec<Addon>, String> {
    let r = extract_result(res)?;
    Ok(addon::parse_collection(r))
}

pub fn parse_library(res: &Value) -> Result<Vec<LibraryItem>, String> {
    check_error(res)?;
    let items = res
        .get("result")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter(|v| v.is_object())
                .map(LibraryItem::parse)
                .collect()
        })
        .unwrap_or_default();
    Ok(items)
}

pub fn parse_link_create(res: &Value, now_ms: i64) -> Option<LinkCode> {
    let r = res.get("result").filter(|v| v.is_object())?;
    let code = str_field(r, "code")?;
    let raw_link = str_field(r, "link")?;
    let link = raw_link
        .strip_prefix("https://")
        .or_else(|| raw_link.strip_prefix("http://"))
        .unwrap_or(&raw_link)
        .to_string();
    Some(LinkCode {
        code,
        link,
        qr_url: str_field(r, "qrcode"),
        expires_at_ms: parse_expiry(r, now_ms),
    })
}

pub fn parse_link_read(res: &Value) -> Option<String> {
    let r = res.get("result").filter(|v| v.is_object())?;
    str_field(r, "authKey")
}

fn parse_expiry(r: &Value, now_ms: i64) -> i64 {
    for key in ["expiresAt", "expires", "validUntil"] {
        let Some(v) = r.get(key) else {
            continue;
        };
        if let Some(n) = v.as_i64().or_else(|| v.as_f64().map(|f| f as i64)) {
            if n > 0 {
                return if n < 1_000_000_000_000 { n * 1000 } else { n };
            }
        } else if let Some(s) = v.as_str()
            && let Some(ms) = parse_iso_ms(s)
        {
            return ms;
        }
    }
    let ttl = r.get("ttl").and_then(Value::as_i64).unwrap_or(0);
    if ttl > 0 {
        return now_ms + if ttl < 86_400 { ttl * 1000 } else { ttl };
    }
    0
}

// Parses ISO-8601 UTC/offset timestamps like "2026-12-14T12:00:00Z" or "...00.123Z" into epoch ms.
pub(crate) fn parse_iso_ms(s: &str) -> Option<i64> {
    let b = s.trim().as_bytes();
    if b.len() < 20 || b[4] != b'-' || b[7] != b'-' || !matches!(b[10], b'T' | b't') || b[13] != b':' || b[16] != b':' {
        return None;
    }
    let year: i64 = parse_digits(&b[0..4])?;
    let month: i64 = parse_digits(&b[5..7])?;
    let day: i64 = parse_digits(&b[8..10])?;
    let hour: i64 = parse_digits(&b[11..13])?;
    let min: i64 = parse_digits(&b[14..16])?;
    let sec: i64 = parse_digits(&b[17..19])?;

    if !(1..=12).contains(&month) || !(1..=31).contains(&day) || hour > 23 || min > 59 || sec > 59 {
        return None;
    }

    let mut pos = 19;
    let mut ms: i64 = 0;
    if pos < b.len() && b[pos] == b'.' {
        pos += 1;
        let start = pos;
        let mut scale = 100;
        while pos < b.len() && b[pos].is_ascii_digit() {
            if scale > 0 {
                ms += i64::from(b[pos] - b'0') * scale;
                scale /= 10;
            }
            pos += 1;
        }
        if pos == start {
            return None;
        }
    }

    let tz_offset_secs = match b.get(pos) {
        Some(b'Z' | b'z') if pos + 1 == b.len() => 0,
        Some(sign @ (b'+' | b'-')) if pos + 6 == b.len() && b[pos + 3] == b':' => {
            let tzh: i64 = parse_digits(&b[pos + 1..pos + 3])?;
            let tzm: i64 = parse_digits(&b[pos + 4..pos + 6])?;
            if tzh > 23 || tzm > 59 {
                return None;
            }
            let secs = tzh * 3600 + tzm * 60;
            if *sign == b'+' { secs } else { -secs }
        }
        _ => return None,
    };

    // Howard Hinnant's civil-to-days algorithm for days since 1970-01-01.
    let y = year - if month <= 2 { 1 } else { 0 };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let doy = (153 * (month + if month > 2 { -3 } else { 9 }) + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;

    let secs = days * 86_400 + hour * 3600 + min * 60 + sec - tz_offset_secs;
    Some(secs * 1000 + ms)
}

fn parse_digits(bytes: &[u8]) -> Option<i64> {
    let mut val: i64 = 0;
    for &b in bytes {
        if !b.is_ascii_digit() {
            return None;
        }
        val = val * 10 + i64::from(b - b'0');
    }
    Some(val)
}

fn require_auth(key: &str) -> Result<(), String> {
    if key.is_empty() {
        return Err("Not signed in".to_string());
    }
    Ok(())
}

fn check_error(res: &Value) -> Result<(), String> {
    if let Some(err) = res.get("error").filter(|v| !v.is_null()) {
        if let Some(msg) = err.get("message").and_then(Value::as_str) {
            return Err(format!("Stremio: {msg}"));
        }
        return Err("Stremio error".to_string());
    }
    Ok(())
}

fn extract_result(res: &Value) -> Result<&Value, String> {
    check_error(res)?;
    res.get("result")
        .filter(|v| v.is_object())
        .ok_or_else(|| "Stremio: empty result".to_string())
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

    #[test]
    fn parses_link_code() {
        let c = parse_link_create(
            &json!({
                "result": {
                    "code": "ABCD",
                    "link": "https://link.example.com/ABCD",
                    "qrcode": "https://link.example.com/qr/ABCD.png"
                }
            }),
            0,
        )
        .expect("link code");
        assert_eq!(c.code, "ABCD");
        assert_eq!(c.link, "link.example.com/ABCD");
        assert_eq!(
            c.qr_url.as_deref(),
            Some("https://link.example.com/qr/ABCD.png")
        );
        assert_eq!(c.expires_at_ms, 0);
        assert!(parse_link_create(&json!({"result": {}}), 0).is_none());
    }

    #[test]
    fn parses_real_expiry_when_present() {
        let iso = parse_link_create(
            &json!({
                "result": {
                    "code": "WXYZ",
                    "link": "https://link.example.com/WXYZ",
                    "expiresAt": "2026-12-14T12:00:00Z"
                }
            }),
            0,
        )
        .expect("iso link");
        assert_eq!(iso.expires_at_ms, 1_797_249_600_000);

        let ttl = parse_link_create(
            &json!({
                "result": {
                    "code": "WXYZ",
                    "link": "https://link.example.com/WXYZ",
                    "ttl": 300
                }
            }),
            1_000_000,
        )
        .expect("ttl link");
        assert_eq!(ttl.expires_at_ms, 1_300_000);
    }

    #[test]
    fn read_returns_key_only_when_present() {
        assert_eq!(
            parse_link_read(&json!({"result": {"authKey": "k1"}})).as_deref(),
            Some("k1")
        );
        assert!(parse_link_read(&json!({"error": {"code": 101}})).is_none());
        assert!(parse_link_read(&json!({"result": {"authKey": ""}})).is_none());
    }

    #[test]
    fn parses_login_and_user_email() {
        let login = parse_login(&json!({
            "result": {
                "authKey": "key-1",
                "user": {"email": "user@example.com"}
            }
        }))
        .expect("login");
        assert_eq!(login, "key-1");

        assert!(parse_login(&json!({"error": {"message": "Bad password"}})).is_err());
        assert_eq!(
            parse_user_email(&json!({"result": {"email": "user@example.com"}}))
                .expect("email")
                .as_deref(),
            Some("user@example.com")
        );
    }

    #[test]
    fn parses_iso_dates() {
        assert_eq!(parse_iso_ms("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(parse_iso_ms("1970-01-01T00:00:01.250Z"), Some(1250));
        assert_eq!(parse_iso_ms("2026-12-14T12:00:00Z"), Some(1_797_249_600_000));
        assert_eq!(parse_iso_ms("2026-12-14T14:00:00+02:00"), Some(1_797_249_600_000));
        assert_eq!(parse_iso_ms("not-a-date"), None);
    }
}
