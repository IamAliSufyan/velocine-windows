use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::http;

use super::addon::{self, Addon, Catalog};
use super::meta::MetaItem;
use super::url_encode;

const CATALOG_TIMEOUT: Duration = Duration::from_secs(8);

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    pub title: String,
    pub items: Vec<MetaItem>,
}

/// Fetches every listable catalog (no required extra) at once, keeping addon and catalog order.
/// Failed or empty catalogs are left out; errors only when every catalog failed.
pub fn home(addons: &[Addon]) -> Result<Vec<Row>, String> {
    home_with(addons, |a, c, timeout| {
        let url = addon::catalog_url(a, c, None);
        let res = http::get_json(&url, timeout)?;
        Ok(addon::parse_metas(&res))
    })
}

fn home_with<F>(addons: &[Addon], fetch: F) -> Result<Vec<Row>, String>
where
    F: Fn(&Addon, &Catalog, Duration) -> Result<Vec<MetaItem>, String> + Sync,
{
    let targets: Vec<(&Addon, &Catalog)> = addons
        .iter()
        .flat_map(|a| {
            a.catalogs
                .iter()
                .filter(|c| !c.needs_extra)
                .map(move |c| (a, c))
        })
        .collect();
    if targets.is_empty() {
        return Ok(Vec::new());
    }

    let answers: Vec<Result<Vec<MetaItem>, String>> = std::thread::scope(|scope| {
        let handles: Vec<_> = targets
            .iter()
            .map(|&(a, c)| {
                let fetch = &fetch;
                scope.spawn(move || fetch(a, c, CATALOG_TIMEOUT))
            })
            .collect();
        handles
            .into_iter()
            .map(|h| h.join().unwrap_or_else(|_| Err("Request failed".to_string())))
            .collect()
    });

    if let Some(err) = answers.iter().find_map(|a| a.as_ref().err())
        && answers.iter().all(Result::is_err)
    {
        return Err(err.clone());
    }

    let mut rows = Vec::new();
    for ((_, cat), items) in targets.into_iter().zip(answers) {
        if let Ok(items) = items
            && !items.is_empty()
        {
            rows.push(Row {
                title: row_title(cat),
                items,
            });
        }
    }
    Ok(rows)
}

/// Builds the Stremio Discover catalog URL with optional genre and skip offset.
pub fn discover_url(addon: &Addon, catalog: &Catalog, genre: Option<&str>, skip: u32) -> String {
    let mut extra = String::new();
    if let Some(g) = genre.filter(|s| !s.is_empty()) {
        extra.push_str("genre=");
        extra.push_str(&url_encode(g));
    }
    if skip > 0 {
        if !extra.is_empty() {
            extra.push('&');
        }
        extra.push_str(&format!("skip={skip}"));
    }
    if extra.is_empty() {
        format!(
            "{}/catalog/{}/{}.json",
            addon.base(),
            catalog.kind,
            url_encode(&catalog.id)
        )
    } else {
        format!(
            "{}/catalog/{}/{}/{}.json",
            addon.base(),
            catalog.kind,
            url_encode(&catalog.id),
            extra
        )
    }
}

/// Fetches one Discover page for a catalog, optionally filtered by genre and offset by skip.
pub fn discover(
    addon: &Addon,
    catalog: &Catalog,
    genre: Option<&str>,
    skip: u32,
    timeout: Duration,
) -> Result<Vec<MetaItem>, String> {
    let res = http::get_json(&discover_url(addon, catalog, genre, skip), timeout)?;
    Ok(addon::parse_metas(&res))
}

fn row_title(catalog: &Catalog) -> String {
    let kind = match catalog.kind.as_str() {
        "movie" => "Movies",
        "series" => "Series",
        other => other,
    };
    format!("{} · {kind}", catalog.name)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::Mutex;

    fn sample_addons() -> Vec<Addon> {
        addon::parse_collection(&json!({
            "addons": [{
                "transportUrl": "https://a.example.com/manifest.json",
                "manifest": {
                    "id": "a",
                    "name": "A",
                    "resources": ["catalog"],
                    "types": ["movie"],
                    "catalogs": [
                        {"type": "movie", "id": "broken", "name": "Broken"},
                        {"type": "movie", "id": "empty", "name": "Empty"},
                        {"type": "movie", "id": "search", "name": "Search", "extra": [{"name": "search", "isRequired": true}]},
                        {"type": "movie", "id": "good", "name": "Good"}
                    ]
                }
            }]
        }))
    }

    #[test]
    fn home_skips_failed_empty_and_required_extra_catalogs() {
        let asked = Mutex::new(Vec::new());
        let rows = home_with(&sample_addons(), |_, c, _| {
            asked.lock().unwrap().push(c.id.clone());
            if c.id == "broken" {
                return Err("down".to_string());
            }
            if c.id == "good" {
                return Ok(vec![
                    MetaItem { id: "tt0013442".into(), kind: "movie".into(), name: "Nosferatu".into(), ..MetaItem::default() },
                    MetaItem { id: "tt0000001".into(), kind: "movie".into(), name: "Carmencita".into(), ..MetaItem::default() },
                ]);
            }
            Ok(Vec::new())
        })
        .expect("rows");

        let asked = asked.lock().unwrap();
        assert!(!asked.iter().any(|id| id == "search"));
        assert_eq!(asked.len(), 3);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].title, "Good · Movies");
        assert_eq!(rows[0].items.len(), 2);

        let all_failed = home_with(&sample_addons(), |_, _, _| Err("offline".to_string()));
        assert_eq!(all_failed, Err("offline".to_string()));
    }

    #[test]
    fn discover_url_formats_genre_and_skip() {
        let addons = addon::parse_collection(&json!({
            "addons": [{
                "transportUrl": "https://catalog.example.com/manifest.json",
                "manifest": {
                    "id": "c",
                    "name": "Catalog",
                    "types": ["movie"],
                    "resources": ["catalog"],
                    "catalogs": [
                        {"type": "movie", "id": "top", "name": "Popular", "extra": [{"name": "genre", "options": ["Action", "Sci-Fi"]}, {"name": "skip"}]},
                        {"type": "movie", "id": "year", "name": "New", "extra": [{"name": "genre", "isRequired": true, "options": ["1922", "1968"]}]},
                        {"type": "movie", "id": "s", "name": "S", "extra": [{"name": "search", "isRequired": true}]}
                    ]
                }
            }]
        }));
        let a = &addons[0];
        let top = &a.catalogs[0];
        assert!(top.discoverable);
        assert!(!top.genre_required);
        assert!(a.catalogs[1].discoverable);
        assert!(a.catalogs[1].genre_required);
        assert!(!a.catalogs[2].discoverable);
        assert_eq!(
            discover_url(a, top, Some("Sci-Fi"), 100),
            "https://catalog.example.com/catalog/movie/top/genre=Sci-Fi&skip=100.json"
        );
        assert_eq!(
            discover_url(a, top, None, 0),
            "https://catalog.example.com/catalog/movie/top.json"
        );
        assert_eq!(
            discover_url(a, top, None, 50),
            "https://catalog.example.com/catalog/movie/top/skip=50.json"
        );
    }
}