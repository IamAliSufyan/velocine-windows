import { describe, expect, it } from 'vitest';
import type { DownloadItem, DownloadProgress, Title } from './api';
import {
  applyDownloadProgress,
  bulkButtonAction,
  CLOSE_BUTTON_OPTIONS,
  formatBadgeCount,
  formatBytes,
  formatDownloadMediaTitle,
  formatEpisodeSubtitle,
  formatHeaderSummary,
  formatPopoverItemName,
  formatPopoverItemStatus,
  formatProgressLine,
  formatSeriesGroupMeta,
  formatSeriesGroupSummary,
  formatSpeed,
  formatTimeLeft,
  formatTopbarDownloadLabel,
  groupDownloads,
  hasFinishedDownloads,
  isUnfinishedDownload,
  normalizeCloseButtonPref,
  overallDownloadProgress,
  plainDownloadError,
  popoverDownloadItems,
  progressRatio,
  seriesGroupProgressRatio,
  unfinishedDownloadCount,
} from './downloadsText';

const GB = 1024 ** 3;
const MB = 1024 ** 2;

const movieTitle: Title = {
  id: 'tt0013442',
  type: 'movie',
  name: 'Nosferatu',
};

const seriesTitle: Title = {
  id: 'tt9900001',
  type: 'series',
  name: 'Test Series 1',
};

const otherSeriesTitle: Title = {
  id: 'mock:series',
  type: 'series',
  name: 'The Lantern Keepers',
};

function makeItem(overrides: Partial<DownloadItem> = {}): DownloadItem {
  return {
    id: overrides.id ?? 'dl-1',
    title: overrides.title ?? movieTitle,
    videoId: overrides.videoId ?? 'tt0013442',
    season: overrides.season ?? null,
    episode: overrides.episode ?? null,
    episodeName: overrides.episodeName ?? null,
    source: overrides.source ?? {
      name: '1080p',
      title: '1080p',
      addonName: 'Mock Source',
      url: 'https://example.invalid/video.mkv',
      facts: {
        lines: [],
        chips: [],
        quality: 3,
        resolution: '1080p',
        hdr: false,
        dv: false,
        hevc: true,
        atmos: false,
        channels: null,
        sizeGb: 2.1,
        seeders: null,
        heavy: false,
      },
    },
    filePath: overrides.filePath ?? 'C:\\Videos\\file.mkv',
    fileName: overrides.fileName ?? 'file.mkv',
    size: overrides.size !== undefined ? overrides.size : Math.round(2.1 * GB),
    done: overrides.done ?? 0,
    state: overrides.state ?? 'queued',
    error: overrides.error ?? null,
    addedAt: overrides.addedAt ?? 1000,
    speed: overrides.speed ?? 0,
    secondsLeft: overrides.secondsLeft ?? null,
  };
}

describe('formatting helpers', () => {
  it('formats byte counts cleanly across scales', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(-10)).toBe('0 B');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(64 * 1024)).toBe('64 KB');
    expect(formatBytes(8.4 * MB)).toBe('8.4 MB');
    expect(formatBytes(640 * MB)).toBe('640 MB');
    expect(formatBytes(1.4 * GB)).toBe('1.4 GB');
    expect(formatBytes(8.6 * GB)).toBe('8.6 GB');
    expect(formatBytes(142 * GB)).toBe('142 GB');
  });

  it('formats speed and time remaining', () => {
    expect(formatSpeed(0)).toBeNull();
    expect(formatSpeed(8.4 * MB)).toBe('8.4 MB/s');
    expect(formatTimeLeft(null)).toBeNull();
    expect(formatTimeLeft(0)).toBeNull();
    expect(formatTimeLeft(45)).toBe('45 s left');
    expect(formatTimeLeft(80)).toBe('1 min 20 s left');
    expect(formatTimeLeft(120)).toBe('2 min left');
    expect(formatTimeLeft(3600)).toBe('1 h left');
    expect(formatTimeLeft(5400)).toBe('1 h 30 min left');
  });

  it('formats header summary line with singular/plural and optional free space', () => {
    expect(formatHeaderSummary(4, { usedBytes: 8.6 * GB, freeBytes: 142 * GB })).toBe(
      '4 downloads · 8.6 GB used · 142 GB free',
    );
    expect(formatHeaderSummary(1, { usedBytes: 2.1 * GB, freeBytes: null })).toBe(
      '1 download · 2.1 GB used',
    );
  });

  it('formats episode subtitles and player display names', () => {
    const ep = makeItem({
      title: seriesTitle,
      season: 1,
      episode: 4,
      episodeName: 'North Pier',
    });
    expect(formatEpisodeSubtitle(ep)).toBe('S1 E4 · North Pier');
    expect(formatDownloadMediaTitle(ep)).toBe('Test Series 1 · S1 E4 North Pier');

    const unnamedEp = makeItem({
      title: seriesTitle,
      season: 2,
      episode: 1,
      episodeName: null,
    });
    expect(formatEpisodeSubtitle(unnamedEp)).toBe('S2 E1');
    expect(formatDownloadMediaTitle(unnamedEp)).toBe('Test Series 1 · S2 E1');

    const movie = makeItem();
    expect(formatEpisodeSubtitle(movie)).toBeNull();
    expect(formatDownloadMediaTitle(movie)).toBe('Nosferatu');
  });

  it('formats progress lines for every state including unknown size', () => {
    expect(
      formatProgressLine(
        makeItem({
          state: 'running',
          done: 1.4 * GB,
          size: 2.1 * GB,
          speed: 8.4 * MB,
          secondsLeft: 80,
        }),
      ),
    ).toBe('1.4 GB of 2.1 GB · 8.4 MB/s · 1 min 20 s left');

    expect(
      formatProgressLine(
        makeItem({
          state: 'running',
          done: 640 * MB,
          size: null,
          speed: 0,
          secondsLeft: null,
        }),
      ),
    ).toBe('640 MB so far');

    expect(
      formatProgressLine(
        makeItem({
          state: 'running',
          done: 640 * MB,
          size: null,
          speed: 8.4 * MB,
          secondsLeft: 120,
        }),
      ),
    ).toBe('640 MB so far · 8.4 MB/s');

    expect(formatProgressLine(makeItem({ state: 'queued', size: 2.1 * GB, done: 0 }))).toBe('Queued · 2.1 GB');
    expect(formatProgressLine(makeItem({ state: 'paused', size: 2.1 * GB, done: 1.4 * GB }))).toBe(
      'Paused · 1.4 GB of 2.1 GB',
    );
    expect(formatProgressLine(makeItem({ state: 'paused', size: null, done: 640 * MB }))).toBe(
      'Paused · 640 MB so far',
    );
    expect(formatProgressLine(makeItem({ state: 'failed', size: 2.1 * GB, done: 0 }))).toBe('Failed');
    expect(formatProgressLine(makeItem({ state: 'done', size: 2.1 * GB, done: 2.1 * GB }))).toBe('2.1 GB');
  });

  it('computes progress ratio or null for unknown size', () => {
    expect(progressRatio({ done: 50, size: 100 })).toBe(0.5);
    expect(progressRatio({ done: 150, size: 100 })).toBe(1);
    expect(progressRatio({ done: 640 * MB, size: null })).toBeNull();
    expect(progressRatio({ done: 100, size: 0 })).toBeNull();
  });

  it('turns raw errors into plain English without em dashes', () => {
    expect(plainDownloadError(null)).toBe('Download stopped unexpectedly.');
    expect(plainDownloadError('HTTP status 404')).toBe('The source file could not be found.');
    expect(plainDownloadError('Error: ETIMEDOUT while reading')).toBe('The connection timed out.');
    expect(plainDownloadError('ENOSPC: disk full')).toBe('Not enough free space on disk.');
    expect(plainDownloadError('Could not save — try again')).toBe('Could not save, try again.');
    expect(plainDownloadError('Could not save — try again')).not.toContain('—');
  });
});

describe('bulk button selection', () => {
  it('picks Pause all whenever anything is running or queued', () => {
    const items = [
      makeItem({ id: 'a', state: 'running' }),
      makeItem({ id: 'b', state: 'queued' }),
      makeItem({ id: 'c', state: 'paused' }),
      makeItem({ id: 'd', state: 'done' }),
    ];
    expect(bulkButtonAction(items)).toEqual({
      kind: 'pause',
      label: 'Pause all',
      ids: ['a', 'b'],
    });
    expect(hasFinishedDownloads(items)).toBe(true);
  });

  it('picks Resume all when nothing is running or queued and at least one is paused', () => {
    const items = [
      makeItem({ id: 'a', state: 'paused' }),
      makeItem({ id: 'b', state: 'done' }),
      makeItem({ id: 'c', state: 'failed' }),
    ];
    expect(bulkButtonAction(items)).toEqual({
      kind: 'resume',
      label: 'Resume all',
      ids: ['a'],
    });
  });

  it('returns null when only finished or failed downloads exist', () => {
    const items = [
      makeItem({ id: 'a', state: 'done' }),
      makeItem({ id: 'b', state: 'failed' }),
    ];
    expect(bulkButtonAction(items)).toBeNull();
    expect(hasFinishedDownloads([makeItem({ id: 'b', state: 'failed' })])).toBe(false);
  });
});

describe('series grouping', () => {
  it('folds multiple episodes of one series in episode order and keeps single episodes plain', () => {
    const items = [
      makeItem({
        id: 'ep4',
        title: seriesTitle,
        season: 1,
        episode: 4,
        episodeName: 'North Pier',
        state: 'running',
        size: 1.4 * GB,
        done: 0.9 * GB,
        speed: 8.4 * MB,
      }),
      makeItem({
        id: 'lone-ep',
        title: otherSeriesTitle,
        season: 1,
        episode: 2,
        episodeName: 'The Blue Lantern',
        state: 'failed',
      }),
      makeItem({
        id: 'ep1',
        title: seriesTitle,
        season: 1,
        episode: 1,
        episodeName: 'The Signal Tower',
        state: 'done',
        size: 1.3 * GB,
        done: 1.3 * GB,
      }),
      makeItem({
        id: 'ep2',
        title: seriesTitle,
        season: 1,
        episode: 2,
        episodeName: 'Harbor Fog',
        state: 'done',
        size: 1.3 * GB,
        done: 1.3 * GB,
      }),
      makeItem({
        id: 'ep3',
        title: seriesTitle,
        season: 1,
        episode: 3,
        episodeName: 'Clockwork Alley',
        state: 'done',
        size: 1.2 * GB,
        done: 1.2 * GB,
      }),
      makeItem({
        id: 'ep5',
        title: seriesTitle,
        season: 1,
        episode: 5,
        episodeName: 'Paper Boats',
        state: 'queued',
        size: 1.2 * GB,
        done: 0,
      }),
      makeItem({ id: 'movie', title: movieTitle, state: 'done' }),
    ];

    const grouped = groupDownloads(items);
    expect(grouped.map((g) => g.kind)).toEqual(['series', 'item', 'item']);

    const seriesGroup = grouped[0];
    expect(seriesGroup.kind).toBe('series');
    if (seriesGroup.kind === 'series') {
      expect(seriesGroup.items.map((i) => i.episode)).toEqual([1, 2, 3, 4, 5]);
      expect(seriesGroup.doneCount).toBe(3);
      expect(formatSeriesGroupMeta(seriesGroup)).toBe('5 episodes · 3 done · 6.4 GB');
      expect(formatSeriesGroupSummary(seriesGroup)).toBe('Test Series 1 · 5 episodes · 3 done · 6.4 GB');
      const ratio = seriesGroupProgressRatio(seriesGroup);
      expect(ratio).not.toBeNull();
      expect(ratio!).toBeCloseTo((1.3 + 1.3 + 1.2 + 0.9) / 6.4, 2);
    }

    const lone = grouped[1];
    expect(lone.kind).toBe('item');
    if (lone.kind === 'item') {
      expect(lone.item.id).toBe('lone-ep');
    }
  });
});

describe('applyDownloadProgress', () => {
  it('updates running numbers in place without flagging state change', () => {
    const items = [makeItem({ id: 'a', state: 'running', done: 100, speed: 50, secondsLeft: 20 })];
    const updates: DownloadProgress[] = [
      { id: 'a', state: 'running', done: 150, size: items[0].size, speed: 60, secondsLeft: 18, error: null },
    ];
    const res = applyDownloadProgress(items, updates);
    expect(res.changed).toBe(true);
    expect(res.stateChanged).toBe(false);
    expect(res.unknownId).toBe(false);
    expect(res.items[0].done).toBe(150);
    expect(res.items[0].speed).toBe(60);
  });

  it('flags stateChanged and unknownId so the store refreshes from backend', () => {
    const items = [makeItem({ id: 'a', state: 'running', done: 100 })];
    const res = applyDownloadProgress(items, [
      { id: 'a', state: 'done', done: items[0].size ?? 100, size: items[0].size, speed: 0, secondsLeft: null, error: null },
      { id: 'new-item', state: 'queued', done: 0, size: null, speed: 0, secondsLeft: null, error: null },
    ]);
    expect(res.changed).toBe(true);
    expect(res.stateChanged).toBe(true);
    expect(res.unknownId).toBe(true);
  });

  it('keeps the same array reference when nothing changed', () => {
    const items = [makeItem({ id: 'a', state: 'paused', done: 100, speed: 0, secondsLeft: null })];
    const res = applyDownloadProgress(items, [
      { id: 'a', state: 'paused', done: 100, size: items[0].size, speed: 0, secondsLeft: null, error: null },
    ]);
    expect(res.changed).toBe(false);
    expect(res.items).toBe(items);
  });
});

describe('topbar, badge, popover and close preference helpers', () => {
  it('counts unfinished downloads and formats badge counts', () => {
    const items = [
      makeItem({ id: 'a', state: 'done' }),
      makeItem({ id: 'b', state: 'running' }),
      makeItem({ id: 'c', state: 'queued' }),
      makeItem({ id: 'd', state: 'paused' }),
      makeItem({ id: 'e', state: 'failed' }),
    ];
    expect(isUnfinishedDownload(items[0])).toBe(false);
    expect(isUnfinishedDownload(items[1])).toBe(true);
    expect(unfinishedDownloadCount(items)).toBe(4);
    expect(unfinishedDownloadCount([items[0]])).toBe(0);

    expect(formatBadgeCount(0)).toBe('');
    expect(formatBadgeCount(-2)).toBe('');
    expect(formatBadgeCount(4)).toBe('4');
    expect(formatBadgeCount(99)).toBe('99');
    expect(formatBadgeCount(120)).toBe('99+');
  });

  it('computes overall progress across unfinished downloads and handles unknown sizes', () => {
    const items = [
      makeItem({ id: 'done', state: 'done', size: 2 * GB, done: 2 * GB }),
      makeItem({ id: 'run', state: 'running', size: 2 * GB, done: 1 * GB, speed: 8 * MB }),
      makeItem({ id: 'q', state: 'queued', size: 2 * GB, done: 0 }),
      makeItem({ id: 'unk', state: 'paused', size: null, done: 500 * MB }),
    ];
    const overall = overallDownloadProgress(items);
    expect(overall.hasUnfinished).toBe(true);
    expect(overall.unfinishedCount).toBe(3);
    expect(overall.runningCount).toBe(1);
    expect(overall.queuedCount).toBe(1);
    expect(overall.pausedCount).toBe(1);
    expect(overall.failedCount).toBe(0);
    expect(overall.speed).toBe(8 * MB);
    expect(overall.tone).toBe('running');
    expect(overall.ratio).toBeCloseTo(0.25, 3);
    expect(formatTopbarDownloadLabel(overall)).toBe('3 downloads in progress, 25%');

    const onlyUnknown = overallDownloadProgress([
      makeItem({ id: 'u', state: 'paused', size: null, done: 300 * MB }),
    ]);
    expect(onlyUnknown.ratio).toBeNull();
    expect(onlyUnknown.tone).toBe('paused');
    expect(formatTopbarDownloadLabel(onlyUnknown)).toBe('1 download paused');

    const onlyFailed = overallDownloadProgress([
      makeItem({ id: 'f', state: 'failed', size: 1 * GB, done: 0 }),
    ]);
    expect(onlyFailed.tone).toBe('failed');
    expect(formatTopbarDownloadLabel(onlyFailed)).toBe('1 download failed, 0%');

    const allDone = overallDownloadProgress([makeItem({ id: 'd', state: 'done' })]);
    expect(allDone.hasUnfinished).toBe(false);
    expect(allDone.unfinishedCount).toBe(0);
    expect(formatTopbarDownloadLabel(allDone)).toBe('Downloads');
  });

  it('prioritizes popover rows by state and caps them at 5', () => {
    const items = [
      makeItem({ id: 'done-1', state: 'done' }),
      makeItem({ id: 'fail-1', state: 'failed' }),
      makeItem({ id: 'pause-1', state: 'paused' }),
      makeItem({ id: 'queue-1', state: 'queued' }),
      makeItem({ id: 'run-1', state: 'running' }),
      makeItem({ id: 'queue-2', state: 'queued' }),
      makeItem({ id: 'fail-2', state: 'failed' }),
    ];
    const picked = popoverDownloadItems(items, 5);
    expect(picked.map((i) => i.id)).toEqual(['run-1', 'queue-1', 'queue-2', 'pause-1', 'fail-1']);
    expect(popoverDownloadItems(items, 0)).toEqual([]);
  });

  it('formats popover item names and statuses cleanly', () => {
    const ep = makeItem({
      title: seriesTitle,
      season: 1,
      episode: 4,
      episodeName: 'North Pier',
      state: 'running',
      size: 2 * GB,
      done: 1 * GB,
      speed: 8.4 * MB,
    });
    expect(formatPopoverItemName(ep)).toBe('Test Series 1 · S1 E4 North Pier');
    expect(formatPopoverItemStatus(ep)).toBe('50% · 8.4 MB/s');

    expect(
      formatPopoverItemStatus(makeItem({ state: 'running', size: null, done: 640 * MB, speed: 5 * MB })),
    ).toBe('640 MB · 5.0 MB/s');
    expect(formatPopoverItemStatus(makeItem({ state: 'queued' }))).toBe('Queued');
    expect(formatPopoverItemStatus(makeItem({ state: 'paused', size: 2 * GB, done: 1 * GB }))).toBe('Paused · 50%');
    expect(formatPopoverItemStatus(makeItem({ state: 'paused', size: null, done: 640 * MB }))).toBe('Paused · 640 MB');
    expect(formatPopoverItemStatus(makeItem({ state: 'failed' }))).toBe('Failed');
  });

  it('normalizes closeButton preference and keeps plain-English labels without em dashes', () => {
    expect(normalizeCloseButtonPref(undefined)).toBe('ask');
    expect(normalizeCloseButtonPref('')).toBe('ask');
    expect(normalizeCloseButtonPref('unknown')).toBe('ask');
    expect(normalizeCloseButtonPref('tray')).toBe('tray');
    expect(normalizeCloseButtonPref('quit')).toBe('quit');
    expect(CLOSE_BUTTON_OPTIONS.map((o) => o.value)).toEqual(['ask', 'tray', 'quit']);
    for (const opt of CLOSE_BUTTON_OPTIONS) {
      expect(opt.label).not.toContain('—');
      expect(opt.note).not.toContain('—');
    }
  });
});
