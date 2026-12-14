#![allow(dead_code)] // the player and downloads use it next

use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};

use serde::Serialize;

use super::account::parse_iso_ms;
use super::meta::{MetaDetail, Video};
use super::streams::StreamItem;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Pick {
    pub video: Video,
    pub source: StreamItem,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SeasonPlan {
    pub picks: Vec<Pick>,
    pub have: Vec<Video>,
    pub missing: Vec<Video>,
}

/// The season's episodes already released at `now_ms`, in episode order.
/// Missing or unparseable release dates are included.
pub fn released(detail: &MetaDetail, season: i32, now_ms: i64) -> Vec<Video> {
    let mut out: Vec<Video> = detail
        .videos
        .iter()
        .filter(|v| {
            v.season == season
                && released_at(v.released.as_deref()).is_none_or(|ms| ms <= now_ms)
        })
        .cloned()
        .collect();
    out.sort_by_key(|v| v.episode);
    out
}

/// Picks one source per episode, ranking across all addons and staying with the first pick's bingeGroup.
pub fn make<F>(
    episodes: &[Video],
    found: &[Vec<StreamItem>],
    sort_id: Option<&str>,
    filters: &HashSet<String>,
    have: F,
) -> SeasonPlan
where
    F: Fn(&str) -> bool,
{
    let mut picks = Vec::new();
    let mut have_list = Vec::new();
    let mut missing = Vec::new();
    let sort = sort_id.filter(|s| !s.is_empty()).unwrap_or("seeders");
    let mut prefer_group: Option<String> = None;

    for (i, video) in episodes.iter().enumerate() {
        if have(&video.id) {
            have_list.push(video.clone());
            continue;
        }
        let mut cand: Vec<&StreamItem> = found
            .get(i)
            .map(|list| {
                list.iter()
                    .filter(|s| s.playable() && matches_filters(s, filters))
                    .collect()
            })
            .unwrap_or_default();

        cand.sort_by(|a, b| {
            let ord = compare_sort(sort, a, b);
            if ord != Ordering::Equal || sort == "seeders" {
                ord
            } else {
                compare_sort("seeders", a, b)
            }
        });

        let Some(&first) = cand.first() else {
            missing.push(video.clone());
            continue;
        };

        let pick = prefer_group
            .as_deref()
            .and_then(|g| cand.iter().copied().find(|s| s.binge_group.as_deref() == Some(g)))
            .unwrap_or(first);

        if prefer_group.is_none()
            && let Some(g) = pick.binge_group.as_deref().filter(|s| !s.is_empty())
        {
            prefer_group = Some(g.to_string());
        }
        picks.push(Pick {
            video: video.clone(),
            source: pick.clone(),
        });
    }

    SeasonPlan {
        picks,
        have: have_list,
        missing,
    }
}

impl SeasonPlan {
    /// Sum of known sizes in GB, 0.0 when none are known.
    pub fn total_gb(&self) -> f64 {
        self.picks
            .iter()
            .filter_map(|p| p.source.facts.size_gb)
            .sum()
    }

    pub fn unknown_sizes(&self) -> usize {
        self.picks
            .iter()
            .filter(|p| p.source.facts.size_gb.is_none())
            .count()
    }
}

fn compare_sort(sort: &str, a: &StreamItem, b: &StreamItem) -> Ordering {
    match sort {
        "quality" => b.facts.quality.cmp(&a.facts.quality),
        "size-desc" => {
            let sa = a.facts.size_gb.unwrap_or(-1.0);
            let sb = b.facts.size_gb.unwrap_or(-1.0);
            sb.total_cmp(&sa)
        }
        "size-asc" => {
            let sa = a.facts.size_gb.unwrap_or(1e9);
            let sb = b.facts.size_gb.unwrap_or(1e9);
            sa.total_cmp(&sb)
        }
        _ => {
            let sa = a.facts.seeders.map_or(-1_i64, i64::from);
            let sb = b.facts.seeders.map_or(-1_i64, i64::from);
            sb.cmp(&sa)
        }
    }
}

fn matches_filters(s: &StreamItem, on: &HashSet<String>) -> bool {
    if on.is_empty() {
        return true;
    }
    let mut groups: HashMap<&str, bool> = HashMap::new();
    let mut text_cache: Option<String> = None;
    for id in on {
        let (group, hit) = match id.as_str() {
            "4k" => ("res", s.facts.quality == 4),
            "1080p" => ("res", s.facts.quality == 3),
            "720p" => ("res", s.facts.quality == 2),
            "hdr" => ("hdr", s.facts.hdr),
            "dv" => ("dv", s.facts.dv),
            "hevc" => ("hevc", s.facts.hevc),
            other => {
                let text = text_cache.get_or_insert_with(|| s.full_text());
                let matched = other
                    .strip_prefix("lang:")
                    .is_some_and(|flag| text.contains(flag));
                ("lang", matched)
            }
        };
        let entry = groups.entry(group).or_insert(false);
        *entry = *entry || hit;
    }
    groups.values().all(|&ok| ok)
}

fn released_at(s: Option<&str>) -> Option<i64> {
    let t = s?.trim();
    if t.is_empty() {
        return None;
    }
    if let Some(ms) = parse_iso_ms(t) {
        return Some(ms);
    }
    // Date-only "YYYY-MM-DD" as start of day UTC.
    if t.len() == 10 {
        return parse_iso_ms(&format!("{t}T00:00:00Z"));
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const NOW: i64 = 1_765_300_000_000;

    fn src(name: &str, seeds: u32, size: Option<&str>, group: Option<&str>) -> StreamItem {
        let title = match size {
            Some(sz) => format!("👤 {seeds} 💾 {sz}"),
            None => format!("👤 {seeds}"),
        };
        let mut obj = json!({
            "name": name,
            "title": title,
            "url": format!("http://cdn.example.com/{name}")
        });
        if let Some(g) = group {
            obj["behaviorHints"] = json!({ "bingeGroup": g });
        }
        StreamItem::parse(&obj, "Addon")
    }

    fn ep(season: i32, episode: i32, released: Option<&str>) -> Video {
        Video {
            id: format!("s:{season}:{episode}"),
            title: Some(format!("E{episode}")),
            season,
            episode,
            released: released.map(String::from),
            ..Video::default()
        }
    }

    #[test]
    fn only_this_seasons_released_episodes_in_order() {
        let detail = MetaDetail {
            videos: vec![
                ep(1, 3, Some("2099-01-01")),
                ep(1, 2, None),
                ep(2, 1, Some("2020-01-01")),
                ep(1, 1, Some("2020-01-01T00:00:00.000Z")),
                ep(1, 4, Some("nonsense")),
            ],
            ..MetaDetail::default()
        };
        let got: Vec<i32> = released(&detail, 1, NOW).into_iter().map(|v| v.episode).collect();
        assert_eq!(got, vec![1, 2, 4]);
    }

    #[test]
    fn most_seeders_first_then_same_release() {
        let eps = vec![ep(1, 1, None), ep(1, 2, None)];
        let plan = make(
            &eps,
            &[
                vec![src("a", 5, Some("1 GB"), Some("x")), src("b", 50, Some("2 GB"), Some("y"))],
                vec![src("c", 99, Some("3 GB"), Some("x")), src("d", 1, Some("1.5 GB"), Some("y"))],
            ],
            None,
            &HashSet::new(),
            |_| false,
        );
        assert_eq!(plan.picks[0].source.name.as_deref(), Some("b"));
        assert_eq!(plan.picks[1].source.name.as_deref(), Some("d"));
        assert!((plan.total_gb() - 3.5).abs() < 0.01);
        assert_eq!(plan.unknown_sizes(), 0);
    }

    #[test]
    fn chosen_sort_and_filters_apply() {
        let found = vec![
            src("720p", 90, Some("1 GB"), None),
            src("1080p", 10, Some("2 GB"), None),
            src("2160p", 5, Some("9 GB"), None),
        ];
        let eps = vec![ep(1, 1, None)];
        assert_eq!(
            make(&eps, std::slice::from_ref(&found), Some("quality"), &HashSet::new(), |_| false).picks[0].source.name.as_deref(),
            Some("2160p")
        );
        assert_eq!(
            make(&eps, std::slice::from_ref(&found), Some("size-asc"), &HashSet::new(), |_| false).picks[0].source.name.as_deref(),
            Some("720p")
        );
        assert_eq!(
            make(&eps, &[found], None, &HashSet::from(["1080p".into()]), |_| false).picks[0].source.name.as_deref(),
            Some("1080p")
        );
    }

    #[test]
    fn counts_have_missing_and_unknown_sizes() {
        let eps = vec![ep(1, 1, None), ep(1, 2, None), ep(1, 3, None), ep(1, 4, None)];
        let plan = make(
            &eps,
            &[vec![], vec![], vec![src("a", 1, None, None)]],
            Some(""),
            &HashSet::new(),
            |id| id == "s:1:1",
        );
        assert_eq!(plan.have.len(), 1);
        assert_eq!(plan.missing.len(), 2);
        assert_eq!(plan.picks.len(), 1);
        assert_eq!(plan.unknown_sizes(), 1);
        assert_eq!(plan.total_gb(), 0.0);
    }
}