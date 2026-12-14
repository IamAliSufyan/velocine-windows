use std::collections::HashSet;

use super::library::LibraryItem;
use super::meta::{MetaDetail, Video};
use super::streams::StreamItem;

const MONTHS: [&str; 12] = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

/// A series' episodes in watching order: season 1 first, specials (season 0) last.
pub fn episodes(detail: &MetaDetail) -> Vec<Video> {
    let mut list = detail.videos.clone();
    list.sort_by_key(|v| (if v.season == 0 { i32::MAX } else { v.season }, v.episode));
    list
}

/// Unique season numbers in watching order: season 1 first, specials (0) last.
pub fn seasons(detail: &MetaDetail) -> Vec<i32> {
    let mut out = Vec::new();
    for v in episodes(detail) {
        if !out.contains(&v.season) {
            out.push(v.season);
        }
    }
    out
}

/// The episode Play should start: the one in progress, else the one after the last watched, else the first.
pub fn next_episode(detail: &MetaDetail, item: Option<&LibraryItem>) -> Option<Video> {
    let list = episodes(detail);
    if list.is_empty() {
        return None;
    }
    if let Some(lib) = item
        && let Some(vid) = lib.video_id.as_deref()
        && let Some(pos) = list.iter().position(|v| v.id == vid)
    {
        if lib.time_offset > 0.0 || pos == list.len() - 1 {
            return Some(list[pos].clone());
        }
        let next = &list[pos + 1];
        // Finished the last regular episode: stay on it rather than jump into specials.
        return if next.season == 0 && list[pos].season != 0 {
            Some(list[pos].clone())
        } else {
            Some(next.clone())
        };
    }
    Some(list[0].clone())
}

/// The season Episodes opens on: next_episode's season, else the first season, else 1.
pub fn initial_season(detail: &MetaDetail, item: Option<&LibraryItem>) -> i32 {
    if let Some(next) = next_episode(detail, item) {
        return next.season;
    }
    seasons(detail).first().copied().unwrap_or(1)
}

/// The episode after video_id; None after the last regular episode (specials are not "next").
pub fn after(detail: &MetaDetail, video_id: &str) -> Option<Video> {
    let list = episodes(detail);
    let pos = list.iter().position(|v| v.id == video_id)?;
    let next = list.get(pos + 1)?;
    if list[pos].season == 0 || next.season == 0 {
        None
    } else {
        Some(next.clone())
    }
}

/// The next episode's source most like `was`: same bingeGroup, then same addon+name, then same addon, then first.
pub fn same_kind<'a>(was: &StreamItem, list: &'a [StreamItem]) -> Option<&'a StreamItem> {
    if list.is_empty() {
        return None;
    }
    if let Some(group) = was.binge_group.as_deref()
        && let Some(found) = list.iter().find(|s| s.binge_group.as_deref() == Some(group))
    {
        return Some(found);
    }
    if let Some(found) = list
        .iter()
        .find(|s| s.addon_name == was.addon_name && s.name == was.name)
    {
        return Some(found);
    }
    if let Some(found) = list.iter().find(|s| s.addon_name == was.addon_name) {
        return Some(found);
    }
    list.first()
}

/// Index of the first episode in season_episodes not in watched_ids.
pub fn first_unwatched(season_episodes: &[Video], watched_ids: &HashSet<String>) -> Option<usize> {
    season_episodes
        .iter()
        .position(|v| !watched_ids.contains(&v.id))
}

/// Locale-independent human date ("2011-12-11T00:00:00.000Z" -> "Dec 11, 2011"); None when empty.
pub fn format_date(iso: Option<&str>) -> Option<String> {
    let s = iso?.trim();
    if s.is_empty() {
        return None;
    }
    if s.len() < 10 {
        return Some(s.to_string());
    }
    let b = s.as_bytes();
    if b[4] == b'-' && b[7] == b'-' {
        let year: Option<i32> = s.get(0..4).and_then(|x| x.parse().ok());
        let month: Option<usize> = s.get(5..7).and_then(|x| x.parse().ok());
        let day: Option<u32> = s.get(8..10).and_then(|x| x.parse().ok());
        if let (Some(y), Some(m), Some(d)) = (year, month, day)
            && (1..=12).contains(&m)
            && (1..=31).contains(&d)
        {
            return Some(format!("{} {d}, {y}", MONTHS[m - 1]));
        }
    }
    s.get(0..10).map(String::from)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn sample_show() -> MetaDetail {
        MetaDetail::parse(&json!({
            "id": "tt9",
            "type": "series",
            "name": "Sample Show",
            "videos": [
                {"id": "tt9:1:2", "season": 1, "episode": 2},
                {"id": "tt9:1:1", "season": 1, "episode": 1},
                {"id": "tt9:2:1", "season": 2, "episode": 1},
                {"id": "tt9:0:1", "season": 0, "episode": 1}
            ]
        }))
    }

    fn lib(video_id: &str, offset: f64) -> LibraryItem {
        LibraryItem::parse(&json!({
            "_id": "tt9",
            "type": "series",
            "name": "Sample Show",
            "state": { "video_id": video_id, "timeOffset": offset }
        }))
    }

    fn src(addon: &str, name: &str, binge: Option<&str>) -> StreamItem {
        let mut obj = json!({ "name": name, "infoHash": format!("h{name}") });
        if let Some(bg) = binge {
            obj["behaviorHints"] = json!({ "bingeGroup": bg });
        }
        StreamItem::parse(&obj, addon)
    }

    #[test]
    fn next_episode_resumes_in_progress_and_skips_specials() {
        let show = sample_show();
        assert_eq!(next_episode(&show, None).expect("first").id, "tt9:1:1");
        assert_eq!(episodes(&show)[0].season, 1);
        assert_eq!(episodes(&show)[3].season, 0);

        assert_eq!(next_episode(&show, Some(&lib("tt9:1:2", 5000.0))).expect("resume").id, "tt9:1:2");
        assert_eq!(next_episode(&show, Some(&lib("tt9:1:2", 0.0))).expect("advance").id, "tt9:2:1");
        assert_eq!(next_episode(&show, Some(&lib("tt9:2:1", 0.0))).expect("stay").id, "tt9:2:1");
    }

    #[test]
    fn episode_after_skips_into_next_season_but_not_specials() {
        let show = sample_show();
        assert_eq!(after(&show, "tt9:1:1").expect("e2").id, "tt9:1:2");
        assert_eq!(after(&show, "tt9:1:2").expect("s2e1").id, "tt9:2:1");
        assert!(after(&show, "tt9:2:1").is_none());
        assert!(after(&show, "tt9:0:1").is_none());
        assert!(after(&show, "nope").is_none());
    }

    #[test]
    fn next_source_keeps_same_release() {
        let was = src("Sample Addon", "Sample Addon 1080p", Some("sample addon|1080p|WEB"));
        let list = vec![
            src("Other", "Other 1080p", None),
            src("Sample Addon", "Sample Addon 4k", Some("sample addon|4k")),
            src("Sample Addon", "Sample Addon 1080p", Some("sample addon|1080p|WEB")),
        ];
        assert_eq!(same_kind(&was, &list).expect("group").binge_group.as_deref(), Some("sample addon|1080p|WEB"));
        let plain = src("Sample Addon", "Sample Addon 4k", None);
        assert_eq!(same_kind(&plain, &list).expect("name").name.as_deref(), Some("Sample Addon 4k"));
        assert_eq!(same_kind(&src("Sample Addon", "Sample Addon 720p", None), &list).expect("addon").addon_name, "Sample Addon");
        assert_eq!(same_kind(&src("Gone", "X", None), &list).expect("first").addon_name, "Other");
        assert!(same_kind(&was, &[]).is_none());
    }

    #[test]
    fn initial_season_first_unwatched_and_format_date() {
        let show = sample_show();
        assert_eq!(seasons(&show), vec![1, 2, 0]);
        assert_eq!(initial_season(&show, None), 1);
        assert_eq!(initial_season(&show, Some(&lib("tt9:2:1", 5000.0))), 2);

        assert_eq!(format_date(Some("2011-12-11T00:00:00.000Z")).as_deref(), Some("Dec 11, 2011"));
        assert_eq!(format_date(Some("1922-01-05")).as_deref(), Some("Jan 5, 1922"));
        assert!(format_date(None).is_none());
        assert!(format_date(Some("")).is_none());

        let s1 = vec![
            Video { id: "tt9:1:1".into(), season: 1, episode: 1, ..Video::default() },
            Video { id: "tt9:1:2".into(), season: 1, episode: 2, ..Video::default() },
        ];
        assert_eq!(first_unwatched(&s1, &HashSet::from(["tt9:1:1".into()])), Some(1));
        assert_eq!(first_unwatched(&s1, &HashSet::from(["tt9:1:1".into(), "tt9:1:2".into()])), None);
    }
}