use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::str_field;

#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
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
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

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
}
