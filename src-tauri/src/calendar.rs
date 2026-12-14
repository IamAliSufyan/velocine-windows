//! When new episodes and films of the library come out.

use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};

use serde::Serialize;
use tauri::AppHandle;
use tauri_plugin_notification::NotificationExt;

use crate::browse::merge_facts;
use crate::commands::{DAY, State, lock, now, work};
use crate::player_tools::released_at;
use crate::stremio::library::LibraryItem;
use crate::stremio::meta::{MetaDetail, MetaItem};

/// The calendar can go this far back.
const PAST: i64 = 62 * DAY;
const CHECK_AGAIN: i64 = 6 * 60 * 60 * 1000;
const FETCHERS: usize = 6;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Release {
    title: MetaItem,
    video_id: String,
    episode_name: Option<String>,
    season: i32,
    episode: i32,
    image: Option<String>,
    at: i64,
}

/// "2008-2013" is over; "2019-" goes on.
fn may_have_news(kind: &str, release_info: Option<&str>, this_year: i32) -> bool {
    let years: Vec<&str> = release_info.unwrap_or("").split(['-', '–']).map(str::trim).collect();
    let year = |s: &str| s.parse::<i32>().ok();
    match years.as_slice() {
        [only] if kind == "movie" => year(only).is_none_or(|y| y >= this_year - 1),
        [_, last] => year(last).is_none_or(|y| y >= this_year - 1),
        _ => true,
    }
}

fn releases_of(detail: &MetaDetail, title: &MetaItem, from: i64) -> Vec<Release> {
    let release = |video_id: &str, at: i64| Release {
        title: title.clone(),
        video_id: video_id.to_string(),
        episode_name: None,
        season: 0,
        episode: 0,
        image: title.wide_image(),
        at,
    };
    if title.kind == "movie" {
        let at = released_at(detail.released.as_deref()).filter(|at| *at >= from);
        return at.map(|at| release(&title.id, at)).into_iter().collect();
    }
    detail
        .videos
        .iter()
        .filter(|v| v.season > 0)
        .filter_map(|v| {
            let at = released_at(v.released.as_deref()).filter(|at| *at >= from)?;
            Some(Release {
                episode_name: v.title.clone(),
                season: v.season,
                episode: v.episode,
                image: v.thumbnail.clone().or_else(|| title.wide_image()),
                ..release(&v.id, at)
            })
        })
        .collect()
}

fn library_releases(s: &State) -> Result<Vec<Release>, String> {
    let known: HashMap<String, MetaItem> = s.store.known_titles();
    // 1970 plus days / 365.2425 is exact enough to leave out shows that ended years ago.
    let this_year = 1970 + (now() as f64 / DAY as f64 / 365.2425) as i32;
    let titles: Vec<MetaItem> = s
        .library()?
        .iter()
        .filter(|i: &&LibraryItem| !i.removed && !i.temp)
        .map(|i| merge_facts(i, known.get(&i.id)))
        .filter(|t| may_have_news(&t.kind, t.release_info.as_deref(), this_year))
        .collect();
    let next = AtomicUsize::new(0);
    let found = std::sync::Mutex::new((Vec::new(), None));
    std::thread::scope(|scope| {
        for _ in 0..FETCHERS.min(titles.len()) {
            scope.spawn(|| {
                while let Some(title) = titles.get(next.fetch_add(1, Ordering::Relaxed)) {
                    match s.meta_detail(&title.kind, &title.id) {
                        Ok(detail) => lock(&found).0.extend(releases_of(&detail, title, now() - PAST)),
                        Err(e) => lock(&found).1 = Some(e),
                    }
                }
            });
        }
    });
    let (mut list, problem) = std::mem::take(&mut *lock(&found));
    if let Some(problem) = problem.filter(|_| list.is_empty()) {
        return Err(problem);
    }
    list.sort_by(|a, b| (a.at, &a.title.name, a.season, a.episode).cmp(&(b.at, &b.title.name, b.season, b.episode)));
    Ok(list)
}

#[tauri::command]
pub async fn calendar(app: AppHandle) -> Result<Vec<Release>, String> {
    work(app, |_, s| library_releases(s)).await
}

/// The title and text of the Windows notification for what came out after `from`, up to `to`.
fn notice(list: &[Release], from: i64, to: i64) -> Option<(String, String)> {
    let new: Vec<&Release> = list.iter().filter(|r| r.at > from && r.at <= to).collect();
    let what = |r: &Release| if r.season > 0 { format!("S{} E{}", r.season, r.episode) } else { "Out now".into() };
    match new.as_slice() {
        [] => None,
        [one] => {
            let name = one.episode_name.as_deref().map(|n| format!(" · {n}")).unwrap_or_default();
            Some((one.title.name.clone(), format!("{}{name}", what(one))))
        }
        many => {
            let mut lines: Vec<String> =
                many.iter().take(3).map(|r| format!("{} · {}", r.title.name, what(r))).collect();
            if many.len() > 3 {
                lines.push(format!("and {} more", many.len() - 3));
            }
            Some(("New in your library".into(), lines.join("\n")))
        }
    }
}

/// Asked at start and when the app comes to the front. Looks at most every six hours, and tells each release once.
#[tauri::command]
pub async fn check_new_episodes(app: AppHandle) -> Result<(), String> {
    work(app, |app, s| {
        let time = now();
        let last = s.store.get_pref("episodesSeen").and_then(|v| v.parse::<i64>().ok());
        let off = s.store.get_pref("episodeNotices").as_deref() == Some("no");
        if s.key().is_none() || off || last.is_some_and(|l| time - l < CHECK_AGAIN) {
            return Ok(());
        }
        let seen = || s.store.set_pref("episodesSeen", &time.to_string());
        // The first time there is nothing to compare with: only what comes out from now on is news.
        let Some(last) = last else { return seen() };
        let list = library_releases(s)?;
        seen()?;
        if let Some((title, body)) = notice(&list, last, time) {
            let _ = app.notification().builder().title(title).body(body).show();
        }
        Ok(())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn series() -> (MetaDetail, MetaItem) {
        let detail = MetaDetail::parse(&json!({
            "id": "tt1", "type": "series", "name": "Show",
            "videos": [
                { "id": "tt1:0:1", "season": 0, "episode": 1, "released": "2026-12-14T00:00:00.000Z" },
                { "id": "tt1:1:1", "season": 1, "episode": 1, "title": "Pilot", "released": "2026-12-01T00:00:00.000Z" },
                { "id": "tt1:1:2", "season": 1, "episode": 2, "title": "Second", "released": "2026-12-14T00:00:00.000Z" },
                { "id": "tt1:1:3", "season": 1, "episode": 3 },
            ]
        }));
        let title = detail.item.clone();
        (detail, title)
    }

    #[test]
    fn finished_shows_and_old_films_are_not_asked_about() {
        assert!(!may_have_news("series", Some("2008-2013"), 2026));
        assert!(!may_have_news("series", Some("2008–2013"), 2026));
        assert!(may_have_news("series", Some("2019-"), 2026));
        assert!(may_have_news("series", Some("2019–2026"), 2026));
        assert!(!may_have_news("movie", Some("1922"), 2026));
        assert!(may_have_news("movie", Some("2027"), 2026));
        assert!(may_have_news("movie", None, 2026));
    }

    #[test]
    fn specials_and_undated_episodes_are_left_out() {
        let (detail, title) = series();
        let from = released_at(Some("2026-12-02T00:00:00Z")).unwrap();
        let list = releases_of(&detail, &title, from);
        assert_eq!(list.iter().map(|r| r.video_id.as_str()).collect::<Vec<_>>(), ["tt1:1:2"]);
    }

    #[test]
    fn a_notice_names_only_what_came_out_since_the_last_look() {
        let (detail, title) = series();
        let list = releases_of(&detail, &title, 0);
        let at = |day: &str| released_at(Some(day)).unwrap();
        assert_eq!(notice(&list, at("2026-12-14T00:00:00Z"), at("2026-12-20T00:00:00Z")), None);
        assert_eq!(
            notice(&list, at("2026-12-13T00:00:00Z"), at("2026-12-14T05:00:00Z")),
            Some(("Show".into(), "S1 E2 · Second".into()))
        );
        let both = notice(&list, 0, at("2026-12-20T00:00:00Z")).unwrap();
        assert_eq!(both.1, "Show · S1 E1\nShow · S1 E2");
    }
}
