import { describe, expect, it } from 'vitest';
import { canGoBack, canGoForward, clock, current, fileSize, matchCommands, move, newHistory, open, themeById } from './shell';

describe('history', () => {
  it('goes back and forward, and forgets what was ahead after opening a new page', () => {
    let h = open(open(newHistory({ name: 'home' }), { name: 'discover' }), { name: 'library' });
    h = move(move(h, -1), -1);
    expect(current(h)).toEqual({ name: 'home' });
    expect([canGoBack(h), canGoForward(h)]).toEqual([false, true]);
    h = open(h, { name: 'settings' });
    expect(canGoForward(h)).toBe(false);
    expect(current(move(h, -1))).toEqual({ name: 'home' });
  });

  it('does not add the page already shown, but tells two titles apart', () => {
    const h = newHistory({ name: 'home' });
    expect(open(h, { name: 'home' })).toBe(h);
    const one = open(h, { name: 'title', type: 'movie', id: 'tt0013442', title: 'Nosferatu' });
    expect(open(one, { name: 'title', type: 'movie', id: 'tt0013442', title: 'Nosferatu' })).toBe(one);
    expect(open(one, { name: 'title', type: 'movie', id: 'tt0000001', title: 'Carmencita' }).at).toBe(2);
    const s = open(h, { name: 'search', query: 'nosferatu' });
    expect(open(s, { name: 'search', query: 'nosferatu' })).toBe(s);
    expect(open(s, { name: 'search', query: 'metropolis' }).at).toBe(2);
  });

  it('stays put at either end', () => {
    const h = newHistory({ name: 'home' });
    expect(move(h, -1)).toBe(h);
    expect(move(h, 1)).toBe(h);
  });
});

it('writes times and sizes', () => {
  expect([clock(0), clock(65), clock(3725)]).toEqual(['0:00', '1:05', '1:02:05']);
  expect([fileSize(0), fileSize(1536000), fileSize(2.5e9)]).toEqual(['0 KB', '1.5 MB', '2.5 GB']);
});

it('finds commands by words in any order', () => {
  const all = [{ name: 'Theme: OLED Black' }, { name: 'Open Settings' }];
  expect(matchCommands(all, 'oled theme')).toEqual([all[0]]);
  expect(matchCommands(all, '')).toEqual(all);
  expect(matchCommands(all, 'zzz')).toEqual([]);
});

it('falls back to the Stremio theme', () => {
  expect(themeById('gone').id).toBe('stremio');
  expect(themeById('oled').bg).toBe('#000000');
});
