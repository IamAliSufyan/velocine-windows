use std::collections::HashSet;

use super::library::LibraryItem;
use super::meta::MetaItem;

/// The library's titles whose name holds the query.
pub fn match_local(query: &str, library: Vec<LibraryItem>) -> Vec<MetaItem> {
    let q = query.trim().to_lowercase();
    library
        .into_iter()
        .filter(|i| !i.removed && !q.is_empty() && i.name.to_lowercase().contains(&q))
        .map(|i| MetaItem { id: i.id, kind: i.kind, name: i.name, poster: i.poster, ..MetaItem::default() })
        .collect()
}

/// One list from many: the first answer of every catalog, then the second ones, without repeats.
pub fn merge(catalogs: &[Vec<MetaItem>]) -> Vec<MetaItem> {
    let mut seen = HashSet::new();
    let longest = catalogs.iter().map(Vec::len).max().unwrap_or(0);
    (0..longest)
        .flat_map(|i| catalogs.iter().filter_map(move |c| c.get(i)))
        .filter(|item| seen.insert((&item.kind, &item.id)))
        .cloned()
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn meta(id: &str) -> MetaItem {
        MetaItem { id: id.into(), kind: "movie".into(), ..MetaItem::default() }
    }

    #[test]
    fn finds_library_titles_by_part_of_the_name_but_not_removed_ones() {
        let item = |id: &str, name: &str, removed: bool| {
            LibraryItem::parse(&json!({ "_id": id, "type": "movie", "name": name, "removed": removed }))
        };
        let library = vec![item("1", "Nosferatu", false), item("2", "Nosferatu", true), item("3", "Carmencita", false)];
        let found = match_local(" FERA ", library.clone());
        assert_eq!(found.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), ["1"]);
        assert!(match_local("  ", library).is_empty());
    }

    #[test]
    fn merges_in_turns_without_repeats() {
        let merged = merge(&[vec![meta("a"), meta("b")], vec![], vec![meta("c"), meta("a"), meta("d")]]);
        assert_eq!(merged.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), ["a", "c", "b", "d"]);
    }
}
