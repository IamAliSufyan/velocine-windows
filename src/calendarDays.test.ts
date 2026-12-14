import { describe, expect, it } from 'vitest';
import type { Release } from './api';
import { byDay, dayOf, daysFrom, localDay, monthDays } from './calendarDays';

const release = (id: string, season: number, episode: number, at: string): Release => ({
  title: { id, type: season ? 'series' : 'movie', name: id } as Release['title'],
  videoId: `${id}:${season}:${episode}`,
  episodeName: null,
  season,
  episode,
  image: null,
  at: Date.parse(at),
});

describe('calendar', () => {
  it('keeps a date without a time on its own day everywhere', () => {
    expect(dayOf(Date.parse('2026-12-14T00:00:00Z'))).toBe('2026-12-14');
  });
  it('fills whole weeks', () => {
    const december = monthDays(2026, 11, 1);
    expect(december.length).toBe(35);
    expect(localDay(december[0])).toBe('2026-11-30');
    expect(localDay(december[34])).toBe('2027-01-03');
    expect(monthDays(2026, 1, 0).length).toBe(28);
  });
  it('shows a season that comes out at once as one entry', () => {
    const days = byDay([
      release('a', 2, 1, '2026-12-14T00:00:00Z'),
      release('a', 2, 2, '2026-12-14T00:00:00Z'),
      release('b', 1, 5, '2026-12-14T00:00:00Z'),
      release('c', 0, 0, '2026-12-15T00:00:00Z'),
    ]);
    expect(days.get('2026-12-14')?.map((e) => e.label)).toEqual(['S2 E1–2', 'S1 E5']);
    expect(days.get('2026-12-15')?.[0].label).toBe('Film');
  });
  it('counts days over the end of a month', () => {
    expect(daysFrom(new Date(2026, 11, 30), 3).map(localDay)).toEqual(['2026-12-30', '2026-12-31', '2027-01-01']);
  });
});
