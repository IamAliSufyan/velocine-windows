//! Where the intro, recap and credits of an episode are, from IntroDB (introdb.app). It is asked with the
//! episode's IMDb id and numbers only: nothing about the account or this computer.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::AppHandle;

use crate::commands::{ADDON_TIMEOUT, DAY, work};
use crate::http;

const SERVICE: &str = "https://api.introdb.app/segments";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Segment {
    kind: String,
    start: f64,
    end: f64,
}

/// `tt0903747:1:2` is what most addons call an episode. Other ids are unknown to IntroDB.
fn address(video_id: &str) -> Option<String> {
    let mut parts = video_id.split(':');
    let (id, season, episode) = (parts.next()?, parts.next()?, parts.next()?);
    let digits = id.strip_prefix("tt")?;
    let is_id = (7..=8).contains(&digits.len()) && digits.bytes().all(|b| b.is_ascii_digit());
    let season: u32 = season.parse().ok()?;
    let episode: u32 = episode.parse().ok()?;
    (is_id && parts.next().is_none())
        .then(|| format!("{SERVICE}?imdb_id={id}&season={season}&episode={episode}"))
}

fn parse(answer: &Value) -> Vec<Segment> {
    ["intro", "recap", "outro"]
        .into_iter()
        .filter_map(|kind| {
            let found = answer.get(kind)?;
            let start = found.get("start_ms")?.as_f64()? / 1000.0;
            let end = found.get("end_ms")?.as_f64()? / 1000.0;
            (start >= 0.0 && end > start).then(|| Segment { kind: kind.into(), start, end })
        })
        .collect()
}

#[tauri::command]
pub async fn skip_times(app: AppHandle, video_id: String) -> Result<Vec<Segment>, String> {
    work(app, move |_, s| {
        let allowed = s.store.get_pref("skipOnline").as_deref() != Some("no");
        let Some(url) = address(&video_id).filter(|_| allowed) else {
            return Ok(Vec::new());
        };
        s.cached(&format!("skip:{video_id}"), 7 * DAY, || Ok(parse(&http::get_json(&url, ADDON_TIMEOUT)?)))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_imdb_episodes_are_asked_about() {
        assert_eq!(
            address("tt0903747:1:2").as_deref(),
            Some("https://api.introdb.app/segments?imdb_id=tt0903747&season=1&episode=2")
        );
        for other in ["tt0903747", "kitsu:12:3", "tt12&x=1:1:2", "tt0903747:1:2:3", "tt0903747:a:2"] {
            assert_eq!(address(other), None, "{other}");
        }
    }

    #[test]
    fn missing_and_impossible_parts_are_left_out() {
        let answer = json!({
            "intro": { "start_ms": 2500, "end_ms": 58000 },
            "recap": null,
            "outro": { "start_ms": 9000, "end_ms": 9000 },
        });
        assert_eq!(parse(&answer), [Segment { kind: "intro".into(), start: 2.5, end: 58.0 }]);
    }
}
