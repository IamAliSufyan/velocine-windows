use std::time::Duration;

use crate::http;

pub const LOCAL: &str = "http://127.0.0.1:11470/";
pub const DEFAULT_PORT: u16 = 11470;

/// The port of a server on this computer, None for another computer's.
pub fn local_port(address: &str) -> Option<u16> {
    let rest = address.trim_end_matches('/').strip_prefix("http://")?;
    let (host, port) = rest.rsplit_once(':')?;
    matches!(host, "127.0.0.1" | "localhost").then(|| port.parse().ok())?
}

pub fn normalise(address: &str) -> String {
    let mut s = address.trim().to_string();
    let lower = s.to_ascii_lowercase();
    if !lower.starts_with("http://") && !lower.starts_with("https://") {
        s.insert_str(0, "http://");
    }
    let trimmed = s.trim_end_matches('/');
    let rest = trimmed
        .split_once("://")
        .map(|(_, r)| r)
        .unwrap_or(trimmed);
    let has_port = rest
        .rsplit_once(':')
        .is_some_and(|(_, port)| !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()));
    if has_port {
        format!("{trimmed}/")
    } else {
        format!("{trimmed}:11470/")
    }
}

pub fn check(address: &str, timeout: Duration) -> bool {
    let base = address.trim_end_matches('/');
    http::status_ok(&format!("{base}/settings"), timeout)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    #[test]
    fn normalises_address() {
        assert_eq!(normalise("192.0.2.5"), "http://192.0.2.5:11470/");
        assert_eq!(
            normalise("http://192.0.2.5:11470"),
            "http://192.0.2.5:11470/"
        );
        assert_eq!(
            normalise("https://box.example.com:8443/"),
            "https://box.example.com:8443/"
        );
    }

    #[test]
    fn knows_this_computers_server() {
        assert_eq!(local_port(LOCAL), Some(DEFAULT_PORT));
        assert_eq!(local_port("http://localhost:8080/"), Some(8080));
        assert_eq!(local_port("http://192.0.2.5:11470/"), None);
    }

    #[test]
    fn server_check_times_out() {
        let start = Instant::now();
        assert!(!check(
            "http://10.255.255.1:11470/",
            Duration::from_millis(500)
        ));
        assert!(start.elapsed() < Duration::from_millis(1500));
    }
}
