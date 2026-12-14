use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::time::Duration;

use crate::http;

use super::meta::MetaItem;
use super::{str_field, url_encode};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Catalog {
    #[serde(rename = "type")]
    pub kind: String,
    pub id: String,
    pub name: String,
    pub needs_extra: bool,
    pub searchable: bool,
    pub discoverable: bool,
    pub genre_required: bool,
    pub genres: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Resource {
    pub name: String,
    pub types: Vec<String>,
    pub prefixes: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Addon {
    pub transport_url: String,
    pub name: String,
    pub catalogs: Vec<Catalog>,
    pub resources: Vec<Resource>,
}

impl Addon {
    pub fn base(&self) -> &str {
        self.transport_url
            .strip_suffix("/manifest.json")
            .unwrap_or(&self.transport_url)
    }

    pub fn serves(&self, what: &str, kind: &str, id: &str) -> bool {
        for r in &self.resources {
            if r.name != what || !r.types.iter().any(|t| t == kind) {
                continue;
            }
            match &r.prefixes {
                None => return true,
                Some(prefixes) if prefixes.iter().any(|p| id.starts_with(p)) => return true,
                Some(_) => {}
            }
        }
        false
    }
}

pub fn parse_collection(result: &Value) -> Vec<Addon> {
    let mut list = Vec::new();
    let Some(addons) = result.get("addons").and_then(Value::as_array) else {
        return list;
    };

    for a in addons {
        let Some(manifest) = a.get("manifest").filter(|v| v.is_object()) else {
            continue;
        };
        let transport_url = a.get("transportUrl").and_then(Value::as_str).unwrap_or("");
        if transport_url.is_empty() {
            continue;
        }
        let name = str_field(manifest, "name").unwrap_or_else(|| {
            manifest
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string()
        });
        let types = strings(manifest.get("types"));
        let prefixes = manifest
            .get("idPrefixes")
            .filter(|v| !v.is_null())
            .map(|v| strings(Some(v)));

        let mut resources = Vec::new();
        if let Some(res) = manifest.get("resources").and_then(Value::as_array) {
            for entry in res {
                if let Some(rname) = entry.as_str() {
                    resources.push(Resource {
                        name: rname.to_string(),
                        types: types.clone(),
                        prefixes: prefixes.clone(),
                    });
                } else if entry.is_object() {
                    let rname = entry
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let rtypes = match entry.get("types").filter(|v| !v.is_null()) {
                        Some(v) => strings(Some(v)),
                        None => types.clone(),
                    };
                    let rprefixes = match entry.get("idPrefixes").filter(|v| !v.is_null()) {
                        Some(v) => Some(strings(Some(v))),
                        None => prefixes.clone(),
                    };
                    resources.push(Resource {
                        name: rname,
                        types: rtypes,
                        prefixes: rprefixes,
                    });
                }
            }
        }

        let mut catalogs = Vec::new();
        if let Some(cats) = manifest.get("catalogs").and_then(Value::as_array) {
            for cat in cats {
                if !cat.is_object() {
                    continue;
                }
                catalogs.push(parse_catalog(cat));
            }
        }

        list.push(Addon {
            transport_url: transport_url.to_string(),
            name,
            catalogs,
            resources,
        });
    }

    list
}

fn parse_catalog(cat: &Value) -> Catalog {
    let mut needs = false;
    let mut search = false;
    let mut needs_other = false;
    let mut needs_genre = false;
    let mut needs_beyond_genre = false;
    let mut genres = Vec::new();

    if let Some(extra) = cat.get("extra").and_then(Value::as_array) {
        for x in extra {
            if !x.is_object() {
                continue;
            }
            let xn = x.get("name").and_then(Value::as_str).unwrap_or("");
            let is_search = xn == "search";
            let is_genre = xn == "genre";
            if is_search {
                search = true;
            }
            if is_genre {
                genres.extend(strings(x.get("options")));
            }
            if x.get("isRequired").and_then(Value::as_bool).unwrap_or(false) {
                needs = true;
                if !is_search {
                    needs_other = true;
                }
                if is_genre {
                    needs_genre = true;
                } else {
                    needs_beyond_genre = true;
                }
            }
        }
    }

    if genres.is_empty() {
        genres.extend(strings(cat.get("genres")));
    }
    for req in strings(cat.get("extraRequired")) {
        needs = true;
        if req != "search" {
            needs_other = true;
        }
        if req == "genre" {
            needs_genre = true;
        } else {
            needs_beyond_genre = true;
        }
    }
    if strings(cat.get("extraSupported")).iter().any(|s| s == "search") {
        search = true;
    }

    let id = cat.get("id").and_then(Value::as_str).unwrap_or("").to_string();
    let name = str_field(cat, "name").unwrap_or_else(|| id.clone());
    Catalog {
        kind: cat.get("type").and_then(Value::as_str).unwrap_or("").to_string(),
        id,
        name,
        needs_extra: needs,
        searchable: search && !needs_other,
        discoverable: !needs_beyond_genre && (!needs_genre || !genres.is_empty()),
        genre_required: needs_genre,
        genres,
    }
}

pub fn catalog_url(addon: &Addon, catalog: &Catalog, search: Option<&str>) -> String {
    let extra = match search {
        Some(q) => format!("/search={}", url_encode(q)),
        None => String::new(),
    };
    format!(
        "{}/catalog/{}/{}{}.json",
        addon.base(),
        catalog.kind,
        url_encode(&catalog.id),
        extra
    )
}

pub fn search(
    addon: &Addon,
    catalog: &Catalog,
    query: &str,
    timeout: Duration,
) -> Result<Vec<MetaItem>, String> {
    let res = http::get_json(&catalog_url(addon, catalog, Some(query)), timeout)?;
    Ok(parse_metas(&res))
}

pub(crate) fn parse_metas(res: &Value) -> Vec<MetaItem> {
    res.get("metas")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter(|v| v.is_object())
                .map(MetaItem::parse)
                .collect()
        })
        .unwrap_or_default()
}

fn strings(val: Option<&Value>) -> Vec<String> {
    val.and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(String::from)
                .collect()
        })
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_addon_collection() {
        let collection = json!({
            "addons": [
                {
                    "transportUrl": "https://catalog.example.com/manifest.json",
                    "manifest": {
                        "id": "com.example.catalog",
                        "name": "Example Catalog",
                        "resources": [
                            "catalog",
                            {"name": "meta", "types": ["movie", "series"], "idPrefixes": ["tt"]}
                        ],
                        "types": ["movie", "series"],
                        "catalogs": [
                            {"type": "movie", "id": "top", "name": "Popular", "extra": [{"name": "genre"}, {"name": "skip"}]},
                            {"type": "movie", "id": "year", "name": "New", "extra": [{"name": "genre", "isRequired": true}]}
                        ]
                    }
                },
                {
                    "transportUrl": "https://streams.example.com/manifest.json",
                    "manifest": {
                        "id": "com.example.streams",
                        "name": "Example Streams",
                        "resources": ["stream"],
                        "types": ["movie", "series"],
                        "idPrefixes": ["tt"],
                        "catalogs": []
                    }
                }
            ]
        });

        let addons = parse_collection(&collection);
        assert_eq!(addons.len(), 2);
        let catalog_addon = &addons[0];
        let stream_addon = &addons[1];

        assert_eq!(catalog_addon.base(), "https://catalog.example.com");
        assert_eq!(catalog_addon.catalogs.len(), 2);
        assert!(!catalog_addon.catalogs[0].needs_extra);
        assert!(catalog_addon.catalogs[1].needs_extra);
        assert!(catalog_addon.serves("meta", "movie", "tt0013442"));
        assert!(!catalog_addon.serves("stream", "movie", "tt0013442"));
        assert!(stream_addon.serves("stream", "movie", "tt0013442"));
        assert!(!stream_addon.serves("stream", "movie", "kitsu:1"));
        assert!(!stream_addon.serves("stream", "tv", "tt0013442"));
    }

    #[test]
    fn builds_catalog_urls() {
        let addon = &parse_collection(&json!({
            "addons": [{
                "transportUrl": "https://catalog.example.com/manifest.json",
                "manifest": {
                    "id": "com.example.catalog",
                    "name": "Catalog",
                    "catalogs": [{"type": "movie", "id": "top", "name": "Popular"}]
                }
            }]
        }))[0];
        let cat = &addon.catalogs[0];
        assert_eq!(
            catalog_url(addon, cat, None),
            "https://catalog.example.com/catalog/movie/top.json"
        );
        assert_eq!(
            catalog_url(addon, cat, Some("Nosferatu 1922")),
            "https://catalog.example.com/catalog/movie/top/search=Nosferatu%201922.json"
        );
    }
}
