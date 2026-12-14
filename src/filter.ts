/** Pure Library and Discover filters: genre, decade, minimum rating, watched mode and sort. */

import type { Title } from './api';

export type WatchedMode = 'all' | 'hide' | 'only';
export type SortMode = 'recent' | 'rating' | 'year' | 'title';

export interface TitleFilter {
  genre: string | null;
  decade: number;
  minRating: number;
  byRating: boolean;
  sort: SortMode;
  watched: WatchedMode;
}

export function defaultFilter(): TitleFilter {
  return {
    genre: null,
    decade: 0,
    minRating: 0,
    byRating: false,
    sort: 'recent',
    watched: 'all',
  };
}

export function isDefaultFilter(f: TitleFilter): boolean {
  return (
    f.genre === null &&
    f.decade === 0 &&
    f.minRating === 0 &&
    !f.byRating &&
    f.sort === 'recent' &&
    f.watched === 'all'
  );
}

export function nextWatched(mode: WatchedMode): WatchedMode {
  return mode === 'all' ? 'hide' : mode === 'hide' ? 'only' : 'all';
}

export function watchedLabel(mode: WatchedMode): string {
  return mode === 'hide' ? 'Hiding watched' : mode === 'only' ? 'Only watched' : 'All titles';
}

export function sortLabel(f: Pick<TitleFilter, 'byRating' | 'sort'>): string {
  const mode = f.byRating ? 'rating' : f.sort;
  if (mode === 'rating') return 'IMDb Rating';
  if (mode === 'year') return 'Release Year';
  if (mode === 'title') return 'A-Z';
  return 'Recently Added';
}

export function titleYear(t: Pick<Title, 'releaseInfo'>): number {
  const s = t.releaseInfo?.trim() ?? '';
  const m = /^\d{4}/.exec(s);
  return m ? Number.parseInt(m[0], 10) : 0;
}

export function titleRating(t: Pick<Title, 'imdbRating'>): number {
  const s = t.imdbRating?.trim() ?? '';
  if (!s) return 0;
  const n = Number.parseFloat(s);
  return Number.isFinite(n) ? n : 0;
}

export function availableGenres(items: readonly Title[]): string[] {
  const set = new Set<string>();
  for (const item of items) {
    for (const g of item.genres ?? []) set.add(g);
  }
  return [...set].sort();
}

/** Unique decades present in items, newest first. */
export function availableDecades(items: readonly Title[]): number[] {
  const set = new Set<number>();
  for (const item of items) {
    const y = titleYear(item);
    if (y > 0) set.add(Math.floor(y / 10) * 10);
  }
  return [...set].sort((a, b) => b - a);
}

export function applyFilter<T extends Title>(
  items: readonly T[],
  filter: TitleFilter,
  watchedIds?: ReadonlySet<string> | null,
): T[] {
  const out = items.filter((m) => {
    if (filter.genre !== null && !(m.genres ?? []).includes(filter.genre)) return false;
    if (filter.decade !== 0 && Math.floor(titleYear(m) / 10) * 10 !== filter.decade) return false;
    if (filter.minRating > 0 && titleRating(m) < filter.minRating) return false;
    if (watchedIds && filter.watched !== 'all') {
      const isWatched = watchedIds.has(m.id);
      if (filter.watched === 'hide' && isWatched) return false;
      if (filter.watched === 'only' && !isWatched) return false;
    }
    return true;
  });

  const mode: SortMode = filter.byRating ? 'rating' : filter.sort;
  if (mode === 'rating') {
    out.sort((a, b) => titleRating(b) - titleRating(a));
  } else if (mode === 'year') {
    out.sort((a, b) => titleYear(b) - titleYear(a));
  } else if (mode === 'title') {
    out.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  }
  return out;
}
