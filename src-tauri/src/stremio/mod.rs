pub mod account;
pub mod addon;
pub mod library;
pub mod meta;
pub mod next;
pub mod progress;
pub mod rows;
pub mod search;
pub mod season_plan;
pub mod server;
pub mod similar;
pub mod streams;
pub mod watched;

use serde_json::Value;

// Trimmed non-empty string representation of a JSON field, ignoring null.
pub(crate) fn str_field(obj: &Value, key: &str) -> Option<String> {
    let v = obj.get(key)?;
    let raw = match v {
        Value::Null => return None,
        Value::String(s) => s.as_str().trim().to_string(),
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => b.to_string(),
        _ => return None,
    };
    if raw.is_empty() { None } else { Some(raw) }
}

pub(crate) fn url_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push('%');
            out.push(hex_digit(b >> 4));
            out.push(hex_digit(b & 0x0f));
        }
    }
    out
}

fn hex_digit(n: u8) -> char {
    match n {
        0..=9 => (b'0' + n) as char,
        _ => (b'A' + (n - 10)) as char,
    }
}
