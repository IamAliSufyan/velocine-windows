/** Pure helpers for Downloads: formatting, grouping, totals, bulk action, progress merge, and title-page state. */

import type { CloseButtonPref, DownloadItem, DownloadProgress, DownloadsSummary, SeasonPlan, StreamItem, Title, Video } from './api';

const KB = 1024;
const MB = KB * 1024;
const GB = MB * 1024;
const TB = GB * 1024;

export interface BulkAction {
  kind: 'pause' | 'resume';
  label: 'Pause all' | 'Resume all';
  ids: string[];
}

export interface SeriesDownloadGroup {
  kind: 'series';
  key: string;
  seriesId: string;
  title: Title;
  items: DownloadItem[];
  doneCount: number;
  runningCount: number;
  pausedCount: number;
  queuedCount: number;
  failedCount: number;
  totalBytes: number;
  knownTotalBytes: number;
  doneBytes: number;
  allSizesKnown: boolean;
  speed: number;
}

export interface SingleDownloadEntry {
  kind: 'item';
  key: string;
  item: DownloadItem;
}

export type DownloadEntry = SeriesDownloadGroup | SingleDownloadEntry;

export interface ProgressMergeResult {
  items: DownloadItem[];
  changed: boolean;
  stateChanged: boolean;
  unknownId: boolean;
}

/** Formats byte counts using compact units (e.g. "640 MB", "8.6 GB", "142 GB"). */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < KB) return `${Math.round(bytes)} B`;
  if (bytes < MB) return `${Math.round(bytes / KB)} KB`;
  if (bytes < GB) {
    const mb = bytes / MB;
    return mb >= 100 ? `${Math.round(mb)} MB` : `${mb.toFixed(1)} MB`;
  }
  if (bytes < TB) {
    const gb = bytes / GB;
    return gb >= 100 ? `${Math.round(gb)} GB` : `${gb.toFixed(1)} GB`;
  }
  const tb = bytes / TB;
  return tb >= 100 ? `${Math.round(tb)} TB` : `${tb.toFixed(1)} TB`;
}

/** Formats transfer rate (e.g. "8.4 MB/s"), or null when idle. */
export function formatSpeed(bytesPerSec: number): string | null {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return null;
  return `${formatBytes(bytesPerSec)}/s`;
}

/** Formats remaining download time (e.g. "1 min 20 s left", "45 s left", "2 h 10 min left"). */
export function formatTimeLeft(seconds: number | null): string | null {
  if (seconds === null || !Number.isFinite(seconds) || seconds <= 0) return null;
  const total = Math.max(1, Math.round(seconds));
  if (total < 60) return `${total} s left`;
  if (total < 3600) {
    const m = Math.floor(total / 60);
    const s = total % 60;
    return s > 0 ? `${m} min ${s} s left` : `${m} min left`;
  }
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  return m > 0 ? `${h} h ${m} min left` : `${h} h left`;
}

/** Formats the header totals line: "4 downloads · 8.6 GB used · 142 GB free". */
export function formatHeaderSummary(
  count: number,
  summary: Pick<DownloadsSummary, 'usedBytes' | 'freeBytes'>,
): string {
  const countText = count === 1 ? '1 download' : `${count} downloads`;
  const parts = [countText, `${formatBytes(summary.usedBytes)} used`];
  if (summary.freeBytes !== null && Number.isFinite(summary.freeBytes)) {
    parts.push(`${formatBytes(summary.freeBytes)} free`);
  }
  return parts.join(' · ');
}

/** Formats an episode subtitle ("S1 E4 · North Pier"), or null for movies. */
export function formatEpisodeSubtitle(
  item: Pick<DownloadItem, 'season' | 'episode' | 'episodeName'>,
): string | null {
  if (item.season === null || item.episode === null) return null;
  const code = `S${item.season} E${item.episode}`;
  const cleanName = item.episodeName?.trim();
  return cleanName ? `${code} · ${cleanName}` : code;
}

/** Formats the media title passed to the player for a finished download. */
export function formatDownloadMediaTitle(
  item: Pick<DownloadItem, 'title' | 'season' | 'episode' | 'episodeName'>,
): string {
  if (item.season !== null && item.episode !== null) {
    const code = `S${item.season} E${item.episode}`;
    const cleanName = item.episodeName?.trim();
    return cleanName ? `${item.title.name} · ${code} ${cleanName}` : `${item.title.name} · ${code}`;
  }
  return item.title.name;
}

/** Turns a raw download error into calm, plain English without em dashes. */
export function plainDownloadError(error: string | null | undefined): string {
  const raw = (error ?? '')
    .replace(/\s*[\u2013\u2014]\s*/g, ', ')
    .replace(/^Error:\s*/i, '')
    .trim();
  if (!raw) return 'Download stopped unexpectedly.';

  const lower = raw.toLowerCase();
  if (lower.includes('enospc') || lower.includes('no space') || lower.includes('disk full')) {
    return 'Not enough free space on disk.';
  }
  if (lower.includes('etimedout') || lower.includes('timed out') || lower.includes('timeout')) {
    return 'The connection timed out.';
  }
  if (/\b404\b/.test(lower) || lower.includes('not found')) {
    return 'The source file could not be found.';
  }
  if (/\b(401|403)\b/.test(lower) || lower.includes('forbidden') || lower.includes('unauthorized')) {
    return 'The source refused this download.';
  }
  if (/\b50[0-4]\b/.test(lower)) {
    return 'The source server had an error.';
  }
  if (
    lower.includes('econnrefused') ||
    lower.includes('econnreset') ||
    lower.includes('enotfound') ||
    lower.includes('dns error') ||
    lower.includes('connection refused') ||
    lower.includes('connection reset')
  ) {
    return 'Could not reach the source server.';
  }

  return /[.!?]$/.test(raw) ? raw : `${raw}.`;
}

/** Formats the status/progress line for a single download row. */
export function formatProgressLine(
  item: Pick<DownloadItem, 'state' | 'done' | 'size' | 'speed' | 'secondsLeft'>,
): string {
  const hasSize = item.size !== null && item.size > 0;
  const knownSize = hasSize ? item.size! : 0;

  switch (item.state) {
    case 'running': {
      const parts: string[] = [
        hasSize ? `${formatBytes(item.done)} of ${formatBytes(knownSize)}` : `${formatBytes(item.done)} so far`,
      ];
      const speed = formatSpeed(item.speed);
      if (speed) parts.push(speed);
      if (hasSize) {
        const eta = formatTimeLeft(item.secondsLeft);
        if (eta) parts.push(eta);
      }
      return parts.join(' · ');
    }
    case 'queued': {
      if (item.done > 0 && hasSize) {
        return `Queued · ${formatBytes(item.done)} of ${formatBytes(knownSize)}`;
      }
      if (hasSize) return `Queued · ${formatBytes(knownSize)}`;
      if (item.done > 0) return `Queued · ${formatBytes(item.done)} so far`;
      return 'Queued';
    }
    case 'paused': {
      if (hasSize) return `Paused · ${formatBytes(item.done)} of ${formatBytes(knownSize)}`;
      if (item.done > 0) return `Paused · ${formatBytes(item.done)} so far`;
      return 'Paused';
    }
    case 'failed': {
      if (item.done > 0 && hasSize) {
        return `Failed · ${formatBytes(item.done)} of ${formatBytes(knownSize)}`;
      }
      if (item.done > 0) return `Failed · ${formatBytes(item.done)} so far`;
      return 'Failed';
    }
    case 'done': {
      const bytes = hasSize ? knownSize : item.done;
      return bytes > 0 ? formatBytes(bytes) : 'Ready';
    }
  }
}

/** Returns progress ratio in [0, 1] when total size is known, or null when size is unknown. */
export function progressRatio(item: Pick<DownloadItem, 'done' | 'size'>): number | null {
  if (item.size === null || item.size <= 0) return null;
  return Math.max(0, Math.min(1, item.done / item.size));
}

/** Picks the single bulk header action (Pause all or Resume all), or null when neither applies. */
export function bulkButtonAction(items: readonly DownloadItem[]): BulkAction | null {
  const activeIds = items
    .filter((i) => i.state === 'running' || i.state === 'queued')
    .map((i) => i.id);
  if (activeIds.length > 0) {
    return { kind: 'pause', label: 'Pause all', ids: activeIds };
  }
  const pausedIds = items.filter((i) => i.state === 'paused').map((i) => i.id);
  if (pausedIds.length > 0) {
    return { kind: 'resume', label: 'Resume all', ids: pausedIds };
  }
  return null;
}

export function hasFinishedDownloads(items: readonly DownloadItem[]): boolean {
  return items.some((i) => i.state === 'done');
}

function isEpisode(item: DownloadItem): boolean {
  return item.season !== null && item.episode !== null;
}

function compareEpisodes(a: DownloadItem, b: DownloadItem): number {
  const seasonDiff = (a.season ?? 0) - (b.season ?? 0);
  if (seasonDiff !== 0) return seasonDiff;
  const epDiff = (a.episode ?? 0) - (b.episode ?? 0);
  if (epDiff !== 0) return epDiff;
  return a.addedAt - b.addedAt;
}

/**
 * Folds multiple episodes of the same series into one group row.
 * A single episode on its own stays a plain item row.
 */
export function groupDownloads(items: readonly DownloadItem[]): DownloadEntry[] {
  const episodeBuckets = new Map<string, DownloadItem[]>();
  for (const item of items) {
    if (!isEpisode(item)) continue;
    const list = episodeBuckets.get(item.title.id);
    if (list) list.push(item);
    else episodeBuckets.set(item.title.id, [item]);
  }

  const emittedSeries = new Set<string>();
  const entries: DownloadEntry[] = [];

  for (const item of items) {
    if (isEpisode(item)) {
      const bucket = episodeBuckets.get(item.title.id);
      if (bucket && bucket.length >= 2) {
        if (emittedSeries.has(item.title.id)) continue;
        emittedSeries.add(item.title.id);
        const sorted = [...bucket].sort(compareEpisodes);
        let doneCount = 0;
        let runningCount = 0;
        let pausedCount = 0;
        let queuedCount = 0;
        let failedCount = 0;
        let totalBytes = 0;
        let knownTotalBytes = 0;
        let doneBytes = 0;
        let allSizesKnown = true;
        let speed = 0;

        for (const ep of sorted) {
          if (ep.state === 'done') doneCount++;
          else if (ep.state === 'running') {
            runningCount++;
            speed += ep.speed;
          } else if (ep.state === 'paused') pausedCount++;
          else if (ep.state === 'queued') queuedCount++;
          else if (ep.state === 'failed') failedCount++;

          const hasSize = ep.size !== null && ep.size > 0;
          if (hasSize) {
            knownTotalBytes += ep.size!;
            totalBytes += ep.size!;
            doneBytes += ep.state === 'done' ? ep.size! : Math.min(ep.done, ep.size!);
          } else {
            allSizesKnown = false;
            totalBytes += ep.done;
            doneBytes += ep.done;
          }
        }

        entries.push({
          kind: 'series',
          key: `series:${item.title.id}`,
          seriesId: item.title.id,
          title: sorted[0].title,
          items: sorted,
          doneCount,
          runningCount,
          pausedCount,
          queuedCount,
          failedCount,
          totalBytes,
          knownTotalBytes,
          doneBytes,
          allSizesKnown,
          speed,
        });
        continue;
      }
    }

    entries.push({
      kind: 'item',
      key: `item:${item.id}`,
      item,
    });
  }

  return entries;
}

/** Formats the secondary summary line for a folded series row: "5 episodes · 3 done · 6.4 GB". */
export function formatSeriesGroupMeta(group: SeriesDownloadGroup): string {
  const parts = [`${group.items.length} episodes`, `${group.doneCount} done`];
  if (group.totalBytes > 0) parts.push(formatBytes(group.totalBytes));
  return parts.join(' · ');
}

/** Formats the full folded series row line: "Test Series 1 · 5 episodes · 3 done · 6.4 GB". */
export function formatSeriesGroupSummary(group: SeriesDownloadGroup): string {
  return `${group.title.name} · ${formatSeriesGroupMeta(group)}`;
}

/** Aggregate progress ratio for a folded series group, or null when finished or size is unknown. */
export function seriesGroupProgressRatio(group: SeriesDownloadGroup): number | null {
  if (group.doneCount === group.items.length) return null;
  if (!group.allSizesKnown || group.knownTotalBytes <= 0) return null;
  return Math.max(0, Math.min(1, group.doneBytes / group.knownTotalBytes));
}

/** Applies live progress payloads from api.onDownloads to the current list without mutating it. */
export function applyDownloadProgress(
  items: readonly DownloadItem[],
  updates: readonly DownloadProgress[],
): ProgressMergeResult {
  if (updates.length === 0) {
    return { items: items as DownloadItem[], changed: false, stateChanged: false, unknownId: false };
  }

  const byId = new Map<string, DownloadProgress>();
  for (const u of updates) {
    byId.set(u.id, u);
  }

  const seen = new Set<string>();
  let changed = false;
  let stateChanged = false;

  const next = items.map((item) => {
    const u = byId.get(item.id);
    if (!u) return item;
    seen.add(item.id);
    if (
      item.state === u.state &&
      item.done === u.done &&
      item.size === u.size &&
      item.speed === u.speed &&
      item.secondsLeft === u.secondsLeft &&
      item.error === u.error
    ) {
      return item;
    }
    changed = true;
    if (item.state !== u.state) stateChanged = true;
    return {
      ...item,
      state: u.state,
      done: u.done,
      size: u.size,
      speed: u.speed,
      secondsLeft: u.secondsLeft,
      error: u.error,
    };
  });

  let unknownId = false;
  for (const id of byId.keys()) {
    if (!seen.has(id)) {
      unknownId = true;
      break;
    }
  }

  return {
    items: changed ? next : (items as DownloadItem[]),
    changed,
    stateChanged,
    unknownId,
  };
}

export interface OverallDownloadProgress {
  unfinishedCount: number;
  runningCount: number;
  queuedCount: number;
  pausedCount: number;
  failedCount: number;
  ratio: number | null;
  speed: number;
  hasUnfinished: boolean;
  tone: 'running' | 'paused' | 'failed';
}

export interface CloseButtonOption {
  value: CloseButtonPref;
  label: string;
  note: string;
}

export const CLOSE_BUTTON_OPTIONS: readonly CloseButtonOption[] = [
  {
    value: 'ask',
    label: 'Quit, ask if downloading',
    note: 'Ask what to do when downloads are still running.',
  },
  {
    value: 'tray',
    label: 'Keep running in the tray',
    note: 'Hide Velocine to the system tray while downloads finish.',
  },
  {
    value: 'quit',
    label: 'Always quit',
    note: 'Close Velocine right away. Downloads continue on the next start.',
  },
];

/** Normalizes the saved closeButton preference, defaulting to 'ask'. */
export function normalizeCloseButtonPref(value: string | undefined | null): CloseButtonPref {
  const clean = (value ?? '').trim();
  if (clean === 'tray' || clean === 'quit') return clean;
  return 'ask';
}

/** True for queued, running, paused, or failed downloads. */
export function isUnfinishedDownload(item: Pick<DownloadItem, 'state'>): boolean {
  return item.state !== 'done';
}

/** Counts unfinished downloads (queued, running, paused, or failed). */
export function unfinishedDownloadCount(items: readonly DownloadItem[]): number {
  let count = 0;
  for (const item of items) {
    if (item.state !== 'done') count++;
  }
  return count;
}

/** Formats the compact rail badge count, capping at 99+. */
export function formatBadgeCount(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return '';
  if (count > 99) return '99+';
  return String(Math.floor(count));
}

/** Computes aggregate progress across all unfinished downloads for the top bar ring. */
export function overallDownloadProgress(items: readonly DownloadItem[]): OverallDownloadProgress {
  let unfinishedCount = 0;
  let runningCount = 0;
  let queuedCount = 0;
  let pausedCount = 0;
  let failedCount = 0;
  let knownTotalBytes = 0;
  let knownDoneBytes = 0;
  let speed = 0;

  for (const item of items) {
    if (item.state === 'done') continue;
    unfinishedCount++;
    if (item.state === 'running') {
      runningCount++;
      if (Number.isFinite(item.speed) && item.speed > 0) speed += item.speed;
    } else if (item.state === 'queued') {
      queuedCount++;
    } else if (item.state === 'paused') {
      pausedCount++;
    } else if (item.state === 'failed') {
      failedCount++;
    }

    if (item.size !== null && item.size > 0) {
      knownTotalBytes += item.size;
      knownDoneBytes += Math.max(0, Math.min(item.done, item.size));
    }
  }

  const ratio = knownTotalBytes > 0 ? Math.max(0, Math.min(1, knownDoneBytes / knownTotalBytes)) : null;
  const tone: 'running' | 'paused' | 'failed' =
    runningCount > 0 ? 'running' : failedCount > 0 && queuedCount === 0 && pausedCount === 0 ? 'failed' : 'paused';

  return {
    unfinishedCount,
    runningCount,
    queuedCount,
    pausedCount,
    failedCount,
    ratio,
    speed,
    hasUnfinished: unfinishedCount > 0,
    tone,
  };
}

/** Plain-English label and tooltip for the top bar download ring button. */
export function formatTopbarDownloadLabel(summary: OverallDownloadProgress): string {
  if (!summary.hasUnfinished) return 'Downloads';
  const countText = summary.unfinishedCount === 1 ? '1 download' : `${summary.unfinishedCount} downloads`;
  const stateText =
    summary.runningCount > 0
      ? 'in progress'
      : summary.queuedCount > 0
        ? 'queued'
        : summary.pausedCount > 0
          ? 'paused'
          : 'failed';
  if (summary.ratio !== null) {
    return `${countText} ${stateText}, ${Math.round(summary.ratio * 100)}%`;
  }
  return `${countText} ${stateText}`;
}

const POPOVER_STATE_ORDER: Record<DownloadItem['state'], number> = {
  running: 0,
  queued: 1,
  paused: 2,
  failed: 3,
  done: 4,
};

/** Picks up to `limit` unfinished downloads for the top bar popover, active ones first. */
export function popoverDownloadItems(items: readonly DownloadItem[], limit = 5): DownloadItem[] {
  if (limit <= 0) return [];
  return items
    .map((item, idx) => ({ item, idx }))
    .filter(({ item }) => item.state !== 'done')
    .sort((a, b) => {
      const diff = POPOVER_STATE_ORDER[a.item.state] - POPOVER_STATE_ORDER[b.item.state];
      return diff !== 0 ? diff : a.idx - b.idx;
    })
    .slice(0, limit)
    .map(({ item }) => item);
}

/** Formats a download's display name inside the top bar popover. */
export function formatPopoverItemName(
  item: Pick<DownloadItem, 'title' | 'season' | 'episode' | 'episodeName'>,
): string {
  return formatDownloadMediaTitle(item);
}

/** Formats a short tabular status line for a row inside the top bar popover. */
export function formatPopoverItemStatus(
  item: Pick<DownloadItem, 'state' | 'done' | 'size' | 'speed' | 'secondsLeft'>,
): string {
  const ratio = progressRatio(item);
  const pct = ratio !== null ? `${Math.round(ratio * 100)}%` : null;

  switch (item.state) {
    case 'running': {
      const parts: string[] = [pct ?? formatBytes(item.done)];
      const speed = formatSpeed(item.speed);
      if (speed) parts.push(speed);
      return parts.join(' · ');
    }
    case 'queued':
      return 'Queued';
    case 'paused':
      if (pct !== null) return `Paused · ${pct}`;
      if (item.done > 0) return `Paused · ${formatBytes(item.done)}`;
      return 'Paused';
    case 'failed':
      return 'Failed';
    case 'done':
      return 'Done';
  }
}

export interface SourceDownloadButtonState {
  kind: 'idle' | 'active' | 'done';
  ratio: number | null;
  tone: 'running' | 'paused';
  title: string;
  ariaLabel: string;
}

export interface DownloadedCardMeta {
  quality: string | null;
  size: string | null;
  fileLine: string;
}

export interface DownloadedPosterItem {
  title: Title;
  item: DownloadItem;
}

/** Returns one newest finished download per title for the Library's poster grid. */
export function downloadedPosterItems(items: readonly DownloadItem[]): DownloadedPosterItem[] {
  const newest = new Map<string, DownloadItem>();
  for (const item of items) {
    if (item.state !== 'done') continue;
    const previous = newest.get(item.title.id);
    if (!previous || item.addedAt > previous.addedAt) newest.set(item.title.id, item);
  }
  return [...newest.values()]
    .sort((a, b) => b.addedAt - a.addedAt)
    .map((item) => ({ title: item.title, item }));
}

const SOURCE_STATE_PRIORITY: Record<Exclude<DownloadItem['state'], 'failed'>, number> = {
  done: 0,
  running: 1,
  queued: 2,
  paused: 3,
};

/** Checks whether two StreamItems refer to the exact same source. */
export function isSameDownloadSource(a: StreamItem, b: StreamItem): boolean {
  if (a.infoHash && b.infoHash) {
    return (
      a.infoHash.toLowerCase() === b.infoHash.toLowerCase() &&
      (a.fileIdx ?? -1) === (b.fileIdx ?? -1)
    );
  }
  if (a.url && b.url) {
    return a.url === b.url;
  }
  if (a.infoHash || b.infoHash || a.url || b.url) return false;
  return (
    (a.addonName ?? '') === (b.addonName ?? '') &&
    (a.name ?? '') === (b.name ?? '') &&
    (a.title ?? '') === (b.title ?? '')
  );
}

/** Finds the active or finished download matching a specific title, video, and source. */
export function findSourceDownload(
  items: readonly DownloadItem[],
  titleId: string,
  videoId: string,
  source: StreamItem,
): DownloadItem | null {
  let best: DownloadItem | null = null;
  let bestRank = Number.POSITIVE_INFINITY;

  for (const item of items) {
    if (item.state === 'failed') continue;
    if (item.title.id !== titleId || item.videoId !== videoId) continue;
    if (!isSameDownloadSource(item.source, source)) continue;

    const rank = SOURCE_STATE_PRIORITY[item.state];
    if (best === null || rank < bestRank || (rank === bestRank && item.addedAt > best.addedAt)) {
      best = item;
      bestRank = rank;
    }
  }

  return best;
}

/** Derives the icon state, progress ring ratio, and accessible labels for a source card download button. */
export function sourceDownloadStatus(item: DownloadItem | null): SourceDownloadButtonState {
  if (!item || item.state === 'failed') {
    return {
      kind: 'idle',
      ratio: null,
      tone: 'running',
      title: 'Download',
      ariaLabel: 'Download source',
    };
  }
  if (item.state === 'done') {
    return {
      kind: 'done',
      ratio: 1,
      tone: 'running',
      title: 'Downloaded, open Downloads',
      ariaLabel: 'Downloaded. Open Downloads',
    };
  }
  const ratio = progressRatio(item);
  if (item.state === 'running') {
    const pct = ratio !== null ? Math.round(ratio * 100) : null;
    return {
      kind: 'active',
      ratio,
      tone: 'running',
      title: pct !== null ? `Downloading (${pct}%), open Downloads` : 'Downloading, open Downloads',
      ariaLabel: pct !== null ? `Downloading ${pct}%. Open Downloads` : 'Downloading. Open Downloads',
    };
  }
  if (item.state === 'queued') {
    return {
      kind: 'active',
      ratio: item.done > 0 ? ratio : null,
      tone: 'paused',
      title: 'Waiting in Downloads, open Downloads',
      ariaLabel: 'Waiting in Downloads. Open Downloads',
    };
  }
  return {
    kind: 'active',
    ratio,
    tone: 'paused',
    title: 'Paused in Downloads, open Downloads',
    ariaLabel: 'Paused in Downloads. Open Downloads',
  };
}

/** Maps each finished download of `titleId` by its videoId, keeping the newest if duplicates exist. */
export function doneDownloadsByVideo(
  items: readonly DownloadItem[],
  titleId: string,
): Map<string, DownloadItem> {
  const map = new Map<string, DownloadItem>();
  for (const item of items) {
    if (item.state !== 'done' || item.title.id !== titleId) continue;
    const prev = map.get(item.videoId);
    if (!prev || item.addedAt > prev.addedAt) {
      map.set(item.videoId, item);
    }
  }
  return map;
}

/** Finds a finished download for the given title and video (movie or episode), or null. */
export function findDoneDownloadForVideo(
  items: readonly DownloadItem[],
  titleId: string,
  videoId: string,
): DownloadItem | null {
  let best: DownloadItem | null = null;
  for (const item of items) {
    if (item.state !== 'done' || item.title.id !== titleId || item.videoId !== videoId) continue;
    if (!best || item.addedAt > best.addedAt) best = item;
  }
  return best;
}

/** The finished download that plays when `source` is started, chosen the same way as `finished_download` in store.rs. */
export function finishedDownloadFor(
  items: readonly DownloadItem[],
  titleId: string,
  videoId: string,
  source: StreamItem,
  onlySource: boolean,
): DownloadItem | null {
  const same = findDoneDownloadForVideo(
    items.filter((item) => isSameDownloadSource(item.source, source)),
    titleId,
    videoId,
  );
  return same ?? (onlySource ? null : findDoneDownloadForVideo(items, titleId, videoId));
}

/** Formats quality, size, and file line for the "Downloaded file" source card. */
export function formatDownloadedCardMeta(item: DownloadItem): DownloadedCardMeta {
  const { facts } = item.source;
  const quality =
    facts.resolution ||
    (facts.quality === 4
      ? '4K'
      : facts.quality === 3
        ? '1080p'
        : facts.quality === 2
          ? '720p'
          : facts.quality === 1
            ? '480p'
            : null);
  const bytes = item.size !== null && item.size > 0 ? item.size : item.done;
  const size = bytes > 0 ? formatBytes(bytes) : null;
  const cleanFile = item.fileName?.trim();
  const fileLine =
    cleanFile ||
    (facts.lines.length > 0 ? facts.lines.join(' · ') : formatDownloadMediaTitle(item));
  return { quality, size, fileLine };
}

/** Formats the "Download season N" button and dialog title. */
export function formatSeasonDownloadLabel(season: number): string {
  return season === 0 ? 'Download specials' : `Download season ${season}`;
}

/** Formats the confirm button label inside the season download dialog. */
export function formatSeasonAddButtonLabel(count: number): string {
  return count === 1 ? 'Add 1 download' : `Add ${count} downloads`;
}

/** Formats the summary text in the season download dialog (episode count and total size when known). */
export function formatSeasonPlanSummary(
  plan: Pick<SeasonPlan, 'picks' | 'missing' | 'have' | 'totalGb' | 'unknownSizes'>,
): string {
  const count = plan.picks.length;
  if (count === 0) {
    if (plan.have.length > 0 && plan.missing.length === 0) {
      return 'All episodes in this season are already in Downloads.';
    }
    if (plan.have.length === 0 && plan.missing.length > 0) {
      return 'No sources were found for the episodes in this season.';
    }
    if (plan.have.length > 0 && plan.missing.length > 0) {
      return 'No new episodes can be added from this season.';
    }
    return 'There are no released episodes to download in this season.';
  }

  const epText =
    count === 1 ? '1 episode will be added to Downloads.' : `${count} episodes will be added to Downloads.`;
  if (Number.isFinite(plan.totalGb) && plan.totalGb > 0) {
    const sizeText = formatBytes(plan.totalGb * GB);
    if (plan.unknownSizes > 0) {
      return `${epText} Known size: ${sizeText} (${plan.unknownSizes} with unknown size).`;
    }
    return `${epText} Total size: ${sizeText}.`;
  }
  return epText;
}

/** Formats a single episode entry inside the season download dialog lists. */
export function formatSeasonEpisodeLabel(video: Pick<Video, 'episode' | 'title'>): string {
  const cleanTitle = video.title?.trim();
  return cleanTitle ? `E${video.episode} · ${cleanTitle}` : `Episode ${video.episode}`;
}
