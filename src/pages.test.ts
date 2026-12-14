import { describe, expect, it } from 'vitest';
import type { Row, Title, Video } from './api';
import {
  applyRowPrefs,
  emptySelection,
  episodesUpTo,
  formatReleaseDate,
  friendlyError,
  moveRowPref,
  parseRowPrefs,
  renameRowPref,
  rowName,
  pickHeroTitles,
  resumeLabel,
  serializeRowPrefs,
  toggleRowHiddenPref,
  updateSelection,
  youtubeUrl,
} from './pages';

function t(id: string, name: string, extra: Partial<Title> = {}): Title {
  return { id, type: 'movie', name, background: `bg://${id}`, ...extra };
}

describe('pickHeroTitles', () => {
  it('picks up to 5 distinct titles and never picks row 1 item #0', () => {
    const first = t('tt0013442', 'Nosferatu');
    const rows: Row[] = [
      { title: 'Popular Movies', items: [first, t('tt0017136', 'Metropolis'), t('tt0000417', 'A Trip to the Moon')] },
      { title: 'Featured Series', items: [t('tt0017925', 'The General'), first, t('tt0010323', 'Caligari')] },
      { title: 'Classics', items: [t('tt0014429', 'Safety Last'), t('tt0018455', 'Sunrise')] },
    ];
    const picked = pickHeroTitles(rows, 5);
    expect(picked).toHaveLength(5);
    expect(picked.some((item) => item.id === first.id)).toBe(false);
    expect(new Set(picked.map((item) => item.id)).size).toBe(5);
  });

  it('prefers titles with backgrounds and handles empty or single-item rows', () => {
    const rows: Row[] = [
      { title: 'Row 1', items: [t('a', 'First'), t('b', 'No Bg', { background: null })] },
      { title: 'Row 2', items: [t('c', 'Has Bg', { background: 'bg://c' })] },
    ];
    expect(pickHeroTitles(rows, 5).map((x) => x.id)).toEqual(['c', 'b']);
    expect(pickHeroTitles([], 5)).toEqual([]);
    expect(pickHeroTitles([{ title: 'Only', items: [t('only', 'Only')] }], 5)).toEqual([]);
  });
});

describe('row order preferences', () => {
  const rows: Row[] = [
    { title: 'Popular Movies', items: [t('1', 'One')] },
    { title: 'Top Series', items: [t('2', 'Two')] },
    { title: 'Classics', items: [t('3', 'Three')] },
  ];

  it('parses invalid JSON safely and round-trips prefs', () => {
    expect(parseRowPrefs(undefined)).toEqual({ order: [], hidden: [], names: {} });
    expect(parseRowPrefs('{bad')).toEqual({ order: [], hidden: [], names: {} });
    const raw = serializeRowPrefs({ order: ['Classics', 'Popular Movies', 'Classics'], hidden: ['Top Series'], names: { Classics: 'Old films' } });
    expect(parseRowPrefs(raw)).toEqual({ order: ['Classics', 'Popular Movies'], hidden: ['Top Series'], names: { Classics: 'Old films' } });
  });

  it('orders rows, appends unknown rows, moves up/down, and hides rows', () => {
    let prefs = parseRowPrefs(undefined);
    let applied = applyRowPrefs(rows, prefs);
    expect(applied.visible.map((r) => r.title)).toEqual(['Popular Movies', 'Top Series', 'Classics']);

    prefs = moveRowPref(applied.all.map((e) => e.row.title), prefs, 'Classics', -1);
    applied = applyRowPrefs(rows, prefs);
    expect(applied.visible.map((r) => r.title)).toEqual(['Popular Movies', 'Classics', 'Top Series']);

    prefs = toggleRowHiddenPref(prefs, 'Classics');
    applied = applyRowPrefs(rows, prefs);
    expect(applied.visible.map((r) => r.title)).toEqual(['Popular Movies', 'Top Series']);
    expect(applied.all.find((e) => e.row.title === 'Classics')?.hidden).toBe(true);

    // Moving past bounds is a no-op
    const unchanged = moveRowPref(applied.all.map((e) => e.row.title), prefs, 'Popular Movies', -1);
    expect(unchanged).toBe(prefs);
  });
});

describe('selection ranges', () => {
  const keys = ['a', 'b', 'c', 'd', 'e'];

  it('supports Ctrl+click toggle and Shift+click range selection', () => {
    let sel = updateSelection(emptySelection(), keys, 'b', { ctrl: true, shift: false });
    expect([...sel.selected]).toEqual(['b']);
    expect(sel.anchor).toBe('b');

    sel = updateSelection(sel, keys, 'd', { ctrl: false, shift: true });
    expect([...sel.selected]).toEqual(['b', 'c', 'd']);
    expect(sel.anchor).toBe('b');

    // Reverse range from same anchor
    sel = updateSelection(sel, keys, 'a', { ctrl: false, shift: true });
    expect([...sel.selected]).toEqual(['a', 'b']);

    // Ctrl+click toggles one off
    sel = updateSelection(sel, keys, 'b', { ctrl: true, shift: false });
    expect([...sel.selected]).toEqual(['a']);

    // Shift+Ctrl extends existing selection
    sel = updateSelection(sel, keys, 'd', { ctrl: true, shift: true });
    expect([...sel.selected].sort()).toEqual(['a', 'b', 'c', 'd']);
  });
});

describe('resumeLabel and episode helpers', () => {
  it('formats movie and series resume labels accurately', () => {
    const ep4 = { id: 's1:1:4', season: 1, episode: 4 };
    const ep5 = { id: 's1:1:5', season: 1, episode: 5 };

    expect(
      resumeLabel({ offsetMs: 1_320_000, durationMs: 2_700_000, videoId: 's1:1:4' }, ep4, true),
    ).toBe('Resume S1 E4 · 23 min left');

    expect(
      resumeLabel({ offsetMs: 1_320_000, durationMs: 2_700_000, videoId: 's1:1:4' }, ep5, true),
    ).toBe('Play S1 E5');

    expect(resumeLabel({ offsetMs: 600_000, durationMs: 5_400_000, videoId: 'tt0013442' }, null, false)).toBe(
      'Resume · 80 min left',
    );

    expect(resumeLabel({ offsetMs: 0, durationMs: 5_400_000, videoId: null }, null, false)).toBe('Play');
    expect(resumeLabel({ offsetMs: 5_400_000, durationMs: 5_400_000, videoId: 'tt0013442' }, null, false)).toBe('Play');
  });

  it('collects episodes up to the chosen episode across seasons', () => {
    const videos: Video[] = [
      { id: 'sp1', title: 'Special', season: 0, episode: 1, released: null, overview: null, thumbnail: null },
      { id: '1:1', title: 'E1', season: 1, episode: 1, released: null, overview: null, thumbnail: null },
      { id: '1:2', title: 'E2', season: 1, episode: 2, released: null, overview: null, thumbnail: null },
      { id: '2:1', title: 'E1', season: 2, episode: 1, released: null, overview: null, thumbnail: null },
      { id: '2:2', title: 'E2', season: 2, episode: 2, released: null, overview: null, thumbnail: null },
    ];
    expect(episodesUpTo(videos, '2:1')).toEqual(['1:1', '1:2', '2:1']);
    expect(episodesUpTo(videos, 'sp1')).toEqual(['sp1']);
  });

  it('validates YouTube trailer URLs and formats dates and errors', () => {
    expect(youtubeUrl('dQw4w9WgXcQ')).toBe('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    expect(youtubeUrl('https://youtu.be/dQw4w9WgXcQ')).toBe('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    expect(youtubeUrl('javascript:alert(1)')).toBeNull();
    expect(youtubeUrl('')).toBeNull();
    expect(formatReleaseDate('1922-03-04T00:00:00Z')).toContain('1922');
    expect(formatReleaseDate('not-a-date')).toBeNull();
    expect(friendlyError('Network timeout', 'Check your connection and try again.')).toBe(
      'Network timeout. Check your connection and try again.',
    );
  });
});

describe('row names', () => {
  it('keeps a new name and goes back to the real one when it is emptied', () => {
    const empty = parseRowPrefs(undefined);
    const named = renameRowPref(empty, 'addon · Movies', '  Films ');
    expect(rowName(named, 'addon · Movies')).toBe('Films');
    expect(rowName(named, 'constructor')).toBe('constructor');
    expect(renameRowPref(named, 'addon · Movies', ' ')).toEqual(empty);
  });
});
