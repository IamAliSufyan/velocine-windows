use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::http;

use super::addon::Addon;
use super::{str_field, url_encode};

const META_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MetaItem {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub name: String,
    pub poster: Option<String>,
    pub background: Option<String>,
    pub logo: Option<String>,
    pub description: Option<String>,
    pub release_info: Option<String>,
    pub imdb_rating: Option<String>,
    pub runtime: Option<String>,
    pub genres: Vec<String>,
}

#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Video {
    pub id: String,
    pub title: Option<String>,
    pub season: i32,
    pub episode: i32,
    pub released: Option<String>,
    pub overview: Option<String>,
    pub thumbnail: Option<String>,
}

#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MetaDetail {
    #[serde(flatten)]
    pub item: MetaItem,
    pub videos: Vec<Video>,
    pub cast: Vec<String>,
    /// When a film comes out.
    pub released: Option<String>,
    /// YouTube id of the first trailer.
    pub trailer: Option<String>,
}

impl MetaItem {
    pub fn parse(obj: &Value) -> Self {
        let genre_arr = obj
            .get("genres")
            .and_then(Value::as_array)
            .or_else(|| obj.get("genre").and_then(Value::as_array));
        let genres = genre_arr
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(String::from)
                    .collect()
            })
            .unwrap_or_default();

        Self {
            id: obj.get("id").and_then(Value::as_str).unwrap_or("").to_string(),
            kind: obj.get("type").and_then(Value::as_str).unwrap_or("").to_string(),
            name: obj.get("name").and_then(Value::as_str).unwrap_or("").to_string(),
            poster: str_field(obj, "poster"),
            background: str_field(obj, "background"),
            logo: str_field(obj, "logo"),
            description: str_field(obj, "description"),
            release_info: str_field(obj, "releaseInfo"),
            imdb_rating: str_field(obj, "imdbRating"),
            runtime: str_field(obj, "runtime"),
            genres,
        }
    }

    pub(crate) fn is_imdb(&self) -> bool {
        self.id
            .strip_prefix("tt")
            .is_some_and(|rest| !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit()))
    }

    pub(crate) fn wide_image(&self) -> Option<String> {
        if let Some(bg) = &self.background {
            return Some(bg.clone());
        }
        if self.is_imdb() {
            return Some(format!(
                "https://images.metahub.space/background/medium/{}/img",
                self.id
            ));
        }
        self.poster.clone()
    }
}

impl MetaDetail {
    pub fn parse(obj: &Value) -> Self {
        let videos = obj
            .get("videos")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter(|v| v.is_object())
                    .map(parse_video)
                    .collect()
            })
            .unwrap_or_default();
        let cast = string_list(obj, "cast");
        Self {
            item: MetaItem::parse(obj),
            videos,
            cast,
            released: str_field(obj, "released"),
            trailer: obj.pointer("/trailers/0").and_then(|t| str_field(t, "source")),
        }
    }
}

/// Fetches a full MetaDetail from addons serving meta for kind and id (first good answer in addon order).
pub fn fetch(addons: &[Addon], kind: &str, id: &str) -> Result<MetaDetail, String> {
    fetch_with(addons, kind, id, http::get_json)
}

fn fetch_with(
    addons: &[Addon],
    kind: &str,
    id: &str,
    get: impl Fn(&str, Duration) -> Result<Value, String>,
) -> Result<MetaDetail, String> {
    let mut problem = "No addon knows this title".to_string();
    for addon in addons.iter().filter(|a| a.serves("meta", kind, id)) {
        let url = format!(
            "{}/meta/{}/{}.json",
            addon.base(),
            url_encode(kind),
            url_encode(id)
        );
        match get(&url, META_TIMEOUT) {
            Ok(answer) => {
                if let Some(meta) = answer.get("meta").filter(|v| v.is_object()) {
                    return Ok(MetaDetail::parse(meta));
                }
            }
            Err(e) => problem = e,
        }
    }
    Err(problem)
}

fn parse_video(v: &Value) -> Video {
    let season = v.get("season").and_then(Value::as_i64).unwrap_or(0) as i32;
    let episode = v
        .get("episode")
        .or_else(|| v.get("number"))
        .and_then(Value::as_i64)
        .unwrap_or(0) as i32;
    Video {
        id: v.get("id").and_then(Value::as_str).unwrap_or("").to_string(),
        title: str_field(v, "title").or_else(|| str_field(v, "name")),
        season,
        episode,
        released: str_field(v, "released"),
        overview: str_field(v, "overview").or_else(|| str_field(v, "description")),
        thumbnail: str_field(v, "thumbnail"),
    }
}

fn string_list(obj: &Value, key: &str) -> Vec<String> {
    let mut out = Vec::new();
    if let Some(arr) = obj.get(key).and_then(Value::as_array) {
        for item in arr {
            if let Some(s) = item.as_str().map(str::trim).filter(|s| !s.is_empty())
                && !out.iter().any(|x| x == s)
            {
                out.push(s.to_string());
            }
        }
        return out;
    }
    if let Some(single) = str_field(obj, key) {
        for part in single.split(',') {
            let s = part.trim();
            if !s.is_empty() && !out.iter().any(|x| x == s) {
                out.push(s.to_string());
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::stremio::addon;
    use serde_json::json;
    use std::cell::RefCell;

    #[test]
    fn parses_meta_item() {
        let raw = json!({
            "id": "tt0013442",
            "type": "movie",
            "name": "Nosferatu",
            "imdbRating": "7.9",
            "releaseInfo": "1922",
            "runtime": "94 min",
            "genre": ["Horror", "  ", "Fantasy"]
        });
        let m = MetaItem::parse(&raw);
        assert_eq!(m.id, "tt0013442");
        assert_eq!(m.kind, "movie");
        assert_eq!(m.name, "Nosferatu");
        assert_eq!(m.imdb_rating.as_deref(), Some("7.9"));
        assert_eq!(m.release_info.as_deref(), Some("1922"));
        assert_eq!(m.runtime.as_deref(), Some("94 min"));
        assert_eq!(m.genres, vec!["Horror", "Fantasy"]);
        assert!(m.poster.is_none());
    }

    #[test]
    fn serializes_camel_case_with_type_key() {
        let m = MetaItem::parse(&json!({
            "id": "tt0000001",
            "type": "movie",
            "name": "Carmencita",
            "releaseInfo": "1894"
        }));
        let v = serde_json::to_value(&m).expect("serialize");
        assert_eq!(v["type"], "movie");
        assert_eq!(v["releaseInfo"], "1894");
    }

    #[test]
    fn parses_meta_detail_videos_and_cast() {
        let d = MetaDetail::parse(&json!({
            "id": "tt0013442",
            "type": "series",
            "name": "Nosferatu",
            "cast": ["Max Schreck", "Gustav von Wangenheim", "Max Schreck"],
            "videos": [
                {
                    "id": "tt0013442:1:1",
                    "name": "Act One",
                    "season": 1,
                    "number": 1,
                    "released": "1922-03-04T00:00:00.000Z",
                    "description": "Opening act",
                    "thumbnail": "https://img.example.com/1.jpg"
                }
            ]
        }));
        assert_eq!(d.item.name, "Nosferatu");
        assert_eq!(d.cast, vec!["Max Schreck", "Gustav von Wangenheim"]);
        assert_eq!(d.videos.len(), 1);
        assert_eq!(d.videos[0].title.as_deref(), Some("Act One"));
        assert_eq!(d.videos[0].episode, 1);
        assert_eq!(d.videos[0].overview.as_deref(), Some("Opening act"));

        let v = serde_json::to_value(&d).expect("serialize");
        assert_eq!(v["id"], "tt0013442");
        assert_eq!(v["type"], "series");
        assert_eq!(v["videos"][0]["id"], "tt0013442:1:1");
        assert_eq!(v["cast"][0], "Max Schreck");
    }

    #[test]
    fn fetches_first_good_meta_in_addon_order() {
        let addons = addon::parse_collection(&json!({
            "addons": [
                {
                    "transportUrl": "https://stream.example.com/manifest.json",
                    "manifest": {"id": "s", "name": "Stream", "resources": ["stream"], "types": ["movie"]}
                },
                {
                    "transportUrl": "https://down.example.com/manifest.json",
                    "manifest": {"id": "d", "name": "Down", "resources": ["meta"], "types": ["movie"], "idPrefixes": ["tt"]}
                },
                {
                    "transportUrl": "https://empty.example.com/manifest.json",
                    "manifest": {"id": "e", "name": "Empty", "resources": ["meta"], "types": ["movie"], "idPrefixes": ["tt"]}
                },
                {
                    "transportUrl": "https://good.example.com/manifest.json",
                    "manifest": {"id": "g", "name": "Good", "resources": ["meta"], "types": ["movie"], "idPrefixes": ["tt"]}
                },
                {
                    "transportUrl": "https://later.example.com/manifest.json",
                    "manifest": {"id": "l", "name": "Later", "resources": ["meta"], "types": ["movie"], "idPrefixes": ["tt"]}
                }
            ]
        }));

        let asked = RefCell::new(Vec::new());
        let got = fetch_with(&addons, "movie", "tt0013442", |url, _| {
            asked.borrow_mut().push(url.to_string());
            if url.starts_with("https://down.example.com") {
                return Err("HTTP 503".to_string());
            }
            if url.starts_with("https://empty.example.com") {
                return Ok(json!({}));
            }
            Ok(json!({
                "meta": {
                    "id": "tt0013442",
                    "type": "movie",
                    "name": "Nosferatu",
                    "cast": "Max Schreck, Greta Schroder"
                }
            }))
        })
        .expect("meta detail");

        assert_eq!(got.item.name, "Nosferatu");
        assert_eq!(got.cast, vec!["Max Schreck", "Greta Schroder"]);
        assert_eq!(
            *asked.borrow(),
            vec![
                "https://down.example.com/meta/movie/tt0013442.json",
                "https://empty.example.com/meta/movie/tt0013442.json",
                "https://good.example.com/meta/movie/tt0013442.json",
            ]
        );
    }
}
