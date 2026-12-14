/** Pure helpers for Phase 2 pages: hero choice, row prefs, selection ranges, resume labels. */

import type { Row, Title, TitleState, Video } from './api';

export function titleKey(t: Pick<Title, 'type' | 'id'>): string {
  return `${t.type}:${t.id}`;
}

/**
 * Picks up to `limit` unique titles for the Home hero.
 * Never includes the first item of row 1 (rows[0].items[0]).
 * Prefers titles with a wide backdrop, spreading picks across rows.
 */
export function pickHeroTitles(rows: readonly Row[], limit = 5): Title[] {
  if (limit <= 0 || rows.length === 0) return [];
  const forbidden = rows[0]?.items[0] ? titleKey(rows[0].items[0]) : null;
  const seen = new Set<string>();
  const withBg: Title[] = [];
  const withoutBg: Title[] = [];

  const maxLen = rows.reduce((m, r) => Math.max(m, r.items.length), 0);
  for (let col = 0; col < maxLen; col++) {
    for (let r = 0; r < rows.length; r++) {
      if (r === 0 && col === 0) continue;
      const item = rows[r].items[col];
      if (!item) continue;
      const key = titleKey(item);
      if (key === forbidden || seen.has(key)) continue;
      seen.add(key);
      if (item.background) withBg.push(item);
      else withoutBg.push(item);
    }
  }

  return [...withBg, ...withoutBg].slice(0, limit);
}

export interface RowPrefs {
  order: string[];
  hidden: string[];
  /** The user's own names, by the row's real title. */
  names: Record<string, string>;
}

export function parseRowPrefs(raw: string | undefined | null): RowPrefs {
  if (!raw) return { order: [], hidden: [], names: {} };
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return { order: [], hidden: [], names: {} };
    const obj = parsed as Record<string, unknown>;
    const order = Array.isArray(obj.order) ? obj.order.filter((x): x is string => typeof x === 'string') : [];
    const hidden = Array.isArray(obj.hidden) ? obj.hidden.filter((x): x is string => typeof x === 'string') : [];
    const names = Object.fromEntries(
      Object.entries(obj.names && typeof obj.names === 'object' ? obj.names : {}).filter(
        (e): e is [string, string] => typeof e[1] === 'string' && !!e[1].trim(),
      ),
    );
    return { order: dedupeStrings(order), hidden: dedupeStrings(hidden), names };
  } catch {
    return { order: [], hidden: [], names: {} };
  }
}

export function serializeRowPrefs(prefs: RowPrefs): string {
  return JSON.stringify({ order: dedupeStrings(prefs.order), hidden: dedupeStrings(prefs.hidden), names: prefs.names });
}

export function rowName(prefs: RowPrefs, title: string): string {
  return Object.prototype.hasOwnProperty.call(prefs.names, title) ? prefs.names[title] : title;
}

/** An empty name, or the real one, brings back the row's own title. */
export function renameRowPref(prefs: RowPrefs, title: string, name: string): RowPrefs {
  const names = { ...prefs.names };
  const clean = name.trim();
  if (clean && clean !== title) names[title] = clean;
  else delete names[title];
  return { ...prefs, names };
}

function dedupeStrings(list: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const s of list) {
    if (!seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  }
  return out;
}

export interface OrderedRow {
  row: Row;
  hidden: boolean;
}

/** Orders rows using saved prefs, appending any newly discovered rows at the end in original order. */
export function applyRowPrefs(rows: readonly Row[], prefs: RowPrefs): { all: OrderedRow[]; visible: Row[] } {
  const byTitle = new Map<string, Row>();
  for (const r of rows) {
    if (!byTitle.has(r.title)) byTitle.set(r.title, r);
  }
  const hiddenSet = new Set(prefs.hidden);
  const all: OrderedRow[] = [];
  const placed = new Set<string>();

  for (const name of prefs.order) {
    const row = byTitle.get(name);
    if (row && !placed.has(name)) {
      placed.add(name);
      all.push({ row, hidden: hiddenSet.has(name) });
    }
  }
  for (const row of rows) {
    if (!placed.has(row.title)) {
      placed.add(row.title);
      all.push({ row, hidden: hiddenSet.has(row.title) });
    }
  }

  return {
    all,
    visible: all.filter((entry) => !entry.hidden).map((entry) => entry.row),
  };
}

/** Moves a row up (-1) or down (+1) within the current ordered list of row titles. */
export function moveRowPref(currentOrder: readonly string[], prefs: RowPrefs, title: string, delta: -1 | 1): RowPrefs {
  const order = [...currentOrder];
  const idx = order.indexOf(title);
  const target = idx + delta;
  if (idx < 0 || target < 0 || target >= order.length) return prefs;
  [order[idx], order[target]] = [order[target], order[idx]];
  return { ...prefs, order };
}

/** Toggles whether a row title is hidden in prefs. */
export function toggleRowHiddenPref(prefs: RowPrefs, title: string): RowPrefs {
  const hidden = new Set(prefs.hidden);
  if (hidden.has(title)) hidden.delete(title);
  else hidden.add(title);
  return { ...prefs, hidden: [...hidden] };
}

export interface SelectionState {
  selected: Set<string>;
  anchor: string | null;
}

export function emptySelection(): SelectionState {
  return { selected: new Set(), anchor: null };
}

/** Updates multi-selection for Ctrl+click (toggle) and Shift+click (contiguous range). */
export function updateSelection(
  state: SelectionState,
  orderedKeys: readonly string[],
  key: string,
  mods: { ctrl: boolean; shift: boolean },
): SelectionState {
  if (mods.shift) {
    const endIdx = orderedKeys.indexOf(key);
    const startIdx = state.anchor !== null ? orderedKeys.indexOf(state.anchor) : -1;
    if (endIdx === -1) return state;
    if (startIdx === -1) {
      return { selected: new Set([key]), anchor: key };
    }
    const lo = Math.min(startIdx, endIdx);
    const hi = Math.max(startIdx, endIdx);
    const next = mods.ctrl ? new Set(state.selected) : new Set<string>();
    for (let i = lo; i <= hi; i++) next.add(orderedKeys[i]);
    return { selected: next, anchor: state.anchor };
  }
  if (mods.ctrl) {
    const next = new Set(state.selected);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return { selected: next, anchor: key };
  }
  return { selected: new Set([key]), anchor: key };
}

export function formatEpisodeCode(season: number, episode: number): string {
  return `S${season} E${episode}`;
}

export function minutesLeft(offsetMs: number, durationMs: number): number | null {
  if (offsetMs <= 0 || durationMs <= 0 || offsetMs >= durationMs) return null;
  return Math.max(1, Math.ceil((durationMs - offsetMs) / 60_000));
}

/** Primary Play / Resume button text on the Title page. */
export function resumeLabel(
  state: Pick<TitleState, 'offsetMs' | 'durationMs' | 'videoId'> | null,
  selectedVideo: Pick<Video, 'id' | 'season' | 'episode'> | null,
  isSeries: boolean,
): string {
  const left = state ? minutesLeft(state.offsetMs, state.durationMs) : null;
  if (isSeries) {
    if (!selectedVideo) return 'Play';
    const code = formatEpisodeCode(selectedVideo.season, selectedVideo.episode);
    const matchesProgress = left !== null && state?.videoId === selectedVideo.id;
    return matchesProgress ? `Resume ${code} · ${left} min left` : `Play ${code}`;
  }
  return left !== null ? `Resume · ${left} min left` : 'Play';
}

/** Returns IDs of all episodes up to and including `targetId` in season/episode order. */
export function episodesUpTo(videos: readonly Video[], targetId: string): string[] {
  const target = videos.find((v) => v.id === targetId);
  if (!target) return [];
  const includeSpecials = target.season === 0;
  const sorted = videos
    .filter((v) => includeSpecials || v.season > 0)
    .sort((a, b) => a.season - b.season || a.episode - b.episode);
  const idx = sorted.findIndex((v) => v.id === targetId);
  return idx < 0 ? [] : sorted.slice(0, idx + 1).map((v) => v.id);
}

const YT_ID_RE = /^[A-Za-z0-9_-]{6,20}$/;

/** Builds a safe YouTube watch URL from a video ID or YouTube URL, or null if invalid. */
export function youtubeUrl(trailer: string | null | undefined): string | null {
  if (!trailer) return null;
  const trimmed = trailer.trim();
  if (YT_ID_RE.test(trimmed)) {
    return `https://www.youtube.com/watch?v=${trimmed}`;
  }
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'https:') return null;
    if (u.hostname === 'www.youtube.com' || u.hostname === 'youtube.com') {
      const id = u.searchParams.get('v');
      if (id && YT_ID_RE.test(id)) return `https://www.youtube.com/watch?v=${id}`;
    }
    if (u.hostname === 'youtu.be') {
      const id = u.pathname.replace(/^\/+/, '');
      if (YT_ID_RE.test(id)) return `https://www.youtube.com/watch?v=${id}`;
    }
  } catch {
    return null;
  }
  return null;
}

const DATE_FMT = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric' });

export function formatReleaseDate(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  return DATE_FMT.format(new Date(ms));
}

/** Never show a raw error without saying what the user can do next. */
export function friendlyError(err: unknown, actionHint: string): string {
  const raw = err instanceof Error ? err.message : String(err ?? '');
  const clean = raw.replace(/^Error:\s*/i, '').trim();
  if (!clean) return actionHint;
  const ended = /[.!?]$/.test(clean) ? clean : `${clean}.`;
  return `${ended} ${actionHint}`;
}
