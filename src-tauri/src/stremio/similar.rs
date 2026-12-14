use std::collections::HashSet;
use std::time::Duration;

use crate::http;

use super::addon;
use super::meta::MetaItem;
use super::url_encode;

const CINEMETA: &str = "https://v3-cinemeta.strem.io";
const MAX: usize = 20;
const TIMEOUT: Duration = Duration::from_secs(8);

/// Cinemeta's top and best-rated catalog URLs for the title's first two genres.
pub fn urls(me: &MetaItem) -> Vec<String> {
    if me.kind.is_empty() {
        return Vec::new();
    }
    let kind = url_encode(&me.kind);
    let mut out = Vec::new();
    for genre in me.genres.iter().take(2) {
        let g = url_encode(genre);
        for list in ["top", "imdbRating"] {
            out.push(format!("{CINEMETA}/catalog/{kind}/{list}/genre={g}.json"));
        }
    }
    out
}

/// Score = shared genres * 3 + rating - years apart / 15 (1 when a year is unknown); best 20.
pub fn pick(me: &MetaItem, lists: &[Vec<MetaItem>]) -> Vec<MetaItem> {
    let year = item_year(me);
    let mut seen = HashSet::new();
    let mut scored: Vec<(MetaItem, f64)> = Vec::new();

    for list in lists {
        for m in list {
            if m.id == me.id || !seen.insert(m.id.as_str()) {
                continue;
            }
            let shared = m.genres.iter().filter(|g| me.genres.contains(g)).count() as f64;
            let y = item_year(m);
            let gap = if year != 0 && y != 0 {
                (year - y).abs() as f64 / 15.0
            } else {
                1.0
            };
            let score = shared * 3.0 + item_rating(m) - gap;
            scored.push((m.clone(), score));
        }
    }

    scored.sort_by(|a, b| b.1.total_cmp(&a.1));
    scored.truncate(MAX);
    scored.into_iter().map(|(m, _)| m).collect()
}

/// Asks all similar catalog URLs at once with an 8 s timeout; failures are left out.
pub fn fetch(me: &MetaItem) -> Vec<MetaItem> {
    fetch_with(me, |url, timeout| {
        let res = http::get_json(url, timeout)?;
        Ok(addon::parse_metas(&res))
    })
}

fn fetch_with<F>(me: &MetaItem, get: F) -> Vec<MetaItem>
where
    F: Fn(&str, Duration) -> Result<Vec<MetaItem>, String> + Sync,
{
    let targets = urls(me);
    if targets.is_empty() {
        return Vec::new();
    }
    let lists: Vec<Vec<MetaItem>> = std::thread::scope(|scope| {
        let handles: Vec<_> = targets
            .iter()
            .map(|url| {
                let get = &get;
                scope.spawn(move || get(url, TIMEOUT).ok())
            })
            .collect();
        handles
            .into_iter()
            .filter_map(|h| h.join().ok().flatten())
            .collect()
    });
    pick(me, &lists)
}

fn item_year(m: &MetaItem) -> i32 {
    let Some(info) = m.release_info.as_deref() else {
        return 0;
    };
    let bytes = info.as_bytes();
    for w in bytes.windows(4) {
        if w.iter().all(u8::is_ascii_digit)
            && let Ok(s) = std::str::from_utf8(w)
            && let Ok(y) = s.parse::<i32>()
        {
            return y;
        }
    }
    0
}

fn item_rating(m: &MetaItem) -> f64 {
    m.imdb_rating
        .as_deref()
        .and_then(|s| s.parse::<f64>().ok())
        .filter(|r| r.is_finite())
        .unwrap_or(0.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn meta(id: &str, rating: Option<&str>, year: Option<&str>, genres: &[&str]) -> MetaItem {
        MetaItem {
            id: id.into(),
            kind: "movie".into(),
            name: id.into(),
            imdb_rating: rating.map(String::from),
            release_info: year.map(String::from),
            genres: genres.iter().map(|g| (*g).to_string()).collect(),
            ..MetaItem::default()
        }
    }

    fn ids(list: &[MetaItem]) -> Vec<&str> {
        list.iter().map(|m| m.id.as_str()).collect()
    }

    #[test]
    fn more_like_this_prefers_shared_genres_rating_and_nearby_years() {
        let me = meta("tt4000", Some("7.8"), Some("1968"), &["Horror", "Thriller"]);
        let horror = vec![
            meta("tt4000", Some("7.8"), Some("1968"), &["Horror"]),
            meta("tt4001", Some("7.0"), Some("1970"), &["Horror", "Thriller"]),
            meta("tt4002", Some("8.5"), Some("2019"), &["Horror"]),
        ];
        let thriller = vec![
            meta("tt4001", Some("7.0"), Some("1970"), &["Horror", "Thriller"]),
            meta("tt4003", Some("6.0"), Some("1971"), &["Thriller"]),
        ];
        let picks = pick(&me, &[horror, thriller]);
        assert_eq!(ids(&picks), vec!["tt4001", "tt4003", "tt4002"]);
        let list_urls = urls(&me);
        assert_eq!(list_urls.len(), 4);
        assert!(list_urls[0].ends_with("/catalog/movie/top/genre=Horror.json"));
    }

    #[test]
    fn fetch_drops_failed_urls() {
        let me = meta("tt0013442", Some("7.9"), Some("1922"), &["Horror", "Fantasy"]);
        let picks = fetch_with(&me, |url, timeout| {
            assert_eq!(timeout, Duration::from_secs(8));
            if url.contains("imdbRating") {
                return Err("offline".into());
            }
            if url.contains("Horror") {
                return Ok(vec![meta("tt0063350", Some("7.8"), Some("1968"), &["Horror"])]);
            }
            Ok(vec![meta("tt0017136", Some("8.3"), Some("1927"), &["Fantasy"])])
        });
        assert_eq!(ids(&picks), vec!["tt0017136", "tt0063350"]);
    }
}
