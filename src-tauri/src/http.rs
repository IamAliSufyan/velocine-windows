use serde_json::Value;
use std::collections::BTreeMap;
use std::sync::OnceLock;
use std::time::Duration;
use ureq::Agent;
use ureq::tls::{RootCerts, TlsConfig, TlsProvider};

const MAX_BODY_BYTES: u64 = 32 * 1024 * 1024;
// Node servers, like Stremio's, close an idle connection after 5 seconds. A request sent at that moment fails.
const MAX_IDLE_AGE: Duration = Duration::from_secs(3);
const DOWNLOAD_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const DOWNLOAD_RESPONSE_TIMEOUT: Duration = Duration::from_secs(30);
// Long enough for a slow torrent, short enough that a pause doesn't wait long.
const DOWNLOAD_READ_TIMEOUT: Duration = Duration::from_secs(5);

pub(crate) struct DownloadError {
    pub(crate) retryable: bool,
    pub(crate) message: String,
}

fn agent() -> &'static Agent {
    static AGENT: OnceLock<Agent> = OnceLock::new();
    AGENT.get_or_init(|| {
        let tls = TlsConfig::builder()
            .provider(TlsProvider::NativeTls)
            .root_certs(RootCerts::PlatformVerifier)
            .build();
        let config = Agent::config_builder()
            .tls_config(tls)
            .max_idle_age(MAX_IDLE_AGE)
            .build();
        Agent::new_with_config(config)
    })
}

pub fn get_json(url: &str, timeout: Duration) -> Result<Value, String> {
    let resp = agent()
        .get(url)
        .config()
        .timeout_global(Some(timeout))
        .build()
        .header("Accept", "application/json")
        .call()
        .map_err(safe_error)?;
    read_json(resp)
}

pub fn post_json(url: &str, body: &Value, timeout: Duration) -> Result<Value, String> {
    let resp = agent()
        .post(url)
        .config()
        .timeout_global(Some(timeout))
        .build()
        .header("Accept", "application/json")
        .send_json(body)
        .map_err(safe_error)?;
    read_json(resp)
}

pub(crate) fn status_ok(url: &str, timeout: Duration) -> bool {
    matches!(
        agent()
            .get(url)
            .config()
            .timeout_global(Some(timeout))
            .build()
            .call(),
        Ok(resp) if resp.status().as_u16() == 200
    )
}

/// Opens a streaming GET request for downloads: connect/header/read timeouts, no whole-transfer timeout.
pub(crate) fn download_get(
    url: &str,
    headers: &BTreeMap<String, String>,
    range_start: u64,
) -> Result<ureq::http::Response<ureq::Body>, DownloadError> {
    let mut req = agent()
        .get(url)
        .config()
        .http_status_as_error(false)
        .timeout_connect(Some(DOWNLOAD_CONNECT_TIMEOUT))
        .timeout_recv_response(Some(DOWNLOAD_RESPONSE_TIMEOUT))
        .timeout_per_read(Some(DOWNLOAD_READ_TIMEOUT))
        .timeout_global(None)
        .timeout_recv_body(None)
        .build();
    for (k, v) in headers {
        if (range_start > 0 && k.eq_ignore_ascii_case("range"))
            || k.eq_ignore_ascii_case("accept-encoding")
        {
            continue;
        }
        req = req.header(k.as_str(), v.as_str());
    }
    req = req.header("Accept-Encoding", "identity");
    if range_start > 0 {
        req = req.header("Range", format!("bytes={range_start}-"));
    }
    req.call().map_err(|err| {
        let retryable = matches!(
            err,
            ureq::Error::Timeout(_)
                | ureq::Error::ConnectionFailed
                | ureq::Error::BodyStalled
                | ureq::Error::Io(_)
                | ureq::Error::HostNotFound
        );
        DownloadError {
            retryable,
            message: safe_error(err),
        }
    })
}

fn read_json(resp: ureq::http::Response<ureq::Body>) -> Result<Value, String> {
    resp.into_body()
        .with_config()
        .limit(MAX_BODY_BYTES)
        .read_json::<Value>()
        .map_err(safe_error)
}

// Never expose URLs (which may contain addon tokens) or request bodies in errors.
fn safe_error(err: ureq::Error) -> String {
    match err {
        ureq::Error::StatusCode(code) => format!("HTTP {code}"),
        ureq::Error::Timeout(_) => "Request timed out".to_string(),
        ureq::Error::HostNotFound => "Host not found".to_string(),
        ureq::Error::ConnectionFailed => "Connection failed".to_string(),
        ureq::Error::Tls(_) => "TLS error".to_string(),
        ureq::Error::Json(_) => "Invalid JSON response".to_string(),
        ureq::Error::BadUri(_) => "Invalid URL".to_string(),
        ureq::Error::TooManyRedirects => "Too many redirects".to_string(),
        ureq::Error::BodyStalled => "Response stalled".to_string(),
        ureq::Error::Io(_) => "Network error".to_string(),
        _ => "Request failed".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn errors_never_leak_url_or_body() {
        let secret_url = "https://addon.example.com/secret-token-12345/manifest.json";
        let err = get_json(
            "not a valid url with secret-token-12345",
            Duration::from_millis(200),
        )
        .unwrap_err();
        assert!(!err.is_empty());
        assert!(!err.contains("secret-token-12345"));

        let body = serde_json::json!({ "password": "super-secret-password" });
        let err = post_json("not a valid url", &body, Duration::from_millis(200)).unwrap_err();
        assert!(!err.is_empty());
        assert!(!err.contains("super-secret-password"));
        assert!(!err.contains(secret_url));
    }

    #[test]
    fn status_code_error_is_short() {
        assert_eq!(safe_error(ureq::Error::StatusCode(503)), "HTTP 503");
        assert_eq!(safe_error(ureq::Error::HostNotFound), "Host not found");
    }

    #[test]
    fn download_get_forces_identity_encoding() {
        use std::io::{BufRead, BufReader, Write};
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("addr");
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let mut encodings = Vec::new();
            for line in BufReader::new(stream.try_clone().expect("clone"))
                .lines()
                .map_while(Result::ok)
                .take_while(|l| !l.is_empty())
            {
                let lower = line.to_ascii_lowercase();
                if let Some(val) = lower.strip_prefix("accept-encoding:") {
                    encodings.push(val.trim().to_string());
                }
            }
            let _ = stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok");
            encodings
        });

        let mut headers = BTreeMap::new();
        headers.insert("Accept-Encoding".into(), "gzip, deflate".into());
        headers.insert("accept-encoding".into(), "br".into());
        let resp = download_get(&format!("http://{addr}/video.mkv"), &headers, 0)
            .ok()
            .expect("download_get ok");
        assert_eq!(resp.status().as_u16(), 200);
        let encodings = server.join().expect("server");
        assert_eq!(encodings, vec!["identity"]);
    }

    #[test]
    fn leaves_an_idle_connection_before_the_server_closes_it() {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let url = format!("http://{}/", listener.local_addr().expect("addr"));
        std::thread::spawn(move || {
            // Answers one request on each connection and keeps it open.
            let mut open = Vec::new();
            for stream in listener.incoming() {
                let mut stream = stream.expect("accept");
                let _ = stream.read(&mut [0; 2048]);
                let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}");
                open.push(stream);
            }
        });
        assert!(get_json(&url, Duration::from_secs(2)).is_ok());
        std::thread::sleep(Duration::from_millis(3500));
        assert!(get_json(&url, Duration::from_secs(2)).is_ok());
    }
}
