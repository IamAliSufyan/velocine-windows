use serde_json::Value;
use std::sync::OnceLock;
use std::time::Duration;
use ureq::Agent;
use ureq::tls::{RootCerts, TlsConfig, TlsProvider};

const MAX_BODY_BYTES: u64 = 32 * 1024 * 1024;

fn agent() -> &'static Agent {
    static AGENT: OnceLock<Agent> = OnceLock::new();
    AGENT.get_or_init(|| {
        let tls = TlsConfig::builder()
            .provider(TlsProvider::NativeTls)
            .root_certs(RootCerts::PlatformVerifier)
            .build();
        let config = Agent::config_builder().tls_config(tls).build();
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
        let err = get_json("not a valid url with secret-token-12345", Duration::from_millis(200))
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
}
