import { describe, expect, it } from 'vitest';
import {
  filterChips,
  filterSources,
  isDirect,
  languageLabel,
  languageName,
  pickBest,
  quickFilter,
  sortSources,
  type StreamFacts,
  type StreamItem,
} from './sources';

const flag = (code: string) =>
  String.fromCodePoint(0x1f1e6 + code.charCodeAt(0) - 65, 0x1f1e6 + code.charCodeAt(1) - 65);

function makeStream(
  addonName: string,
  name: string,
  title: string,
  overrides: Partial<StreamFacts> = {},
  extra: Partial<StreamItem> = {},
): StreamItem {
  return {
    addonName,
    name,
    title,
    infoHash: extra.url ? null : `h-${name}`,
    ...extra,
    facts: {
      lines: [],
      chips: [],
      quality: 0,
      resolution: null,
      hdr: false,
      dv: false,
      hevc: false,
      atmos: false,
      channels: null,
      sizeGb: null,
      seeders: null,
      heavy: false,
      ...overrides,
    },
  };
}

const names = (list: StreamItem[]) => list.map((s) => s.name);

describe('sources', () => {
  it('sorts inside each addon keeping addon order and breaking ties by seeders then addon order', () => {
    const list = [
      makeStream('A', 'a1', '1080p', { seeders: 5, sizeGb: 2, quality: 3 }),
      makeStream('A', 'a2', '720p', { seeders: 50, sizeGb: 1, quality: 2 }),
      makeStream('B', 'b1', '2160p', { seeders: 1, sizeGb: 9, quality: 4 }),
      makeStream('A', 'a3', '2160p', { seeders: 50, sizeGb: 4, quality: 4 }),
      makeStream('B', 'b2', 'other', { seeders: 9, sizeGb: 3, quality: 0 }),
    ];
    expect(names(sortSources(list, 'seeders'))).toEqual(['a2', 'a3', 'a1', 'b2', 'b1']);
    expect(names(sortSources(list, 'quality'))).toEqual(['a3', 'a1', 'a2', 'b1', 'b2']);
    expect(names(sortSources(list, 'size-desc'))).toEqual(['a3', 'a1', 'a2', 'b1', 'b2']);
    expect(names(sortSources(list, 'size-asc'))).toEqual(['a2', 'a1', 'a3', 'b2', 'b1']);
    expect(names(sortSources(list, null))).toEqual(['a1', 'a2', 'a3', 'b1', 'b2']);
  });

  it('filters widen in one group, narrow across groups, and match all search words', () => {
    const gb = flag('GB');
    const fr = flag('FR');
    const list = [
      makeStream('A', '4k-hdr', `2160p HDR ${gb}`, { quality: 4, hdr: true }),
      makeStream('A', '4k', `2160p ${fr}`, { quality: 4 }),
      makeStream('A', '1080', '1080p x265', { quality: 3, hevc: true }),
      makeStream('A', '720', '720p', { quality: 2 }),
    ];
    const on = new Set(['4k', '1080p']);
    expect(names(filterSources(list, on, ''))).toEqual(['4k-hdr', '4k', '1080']);
    on.add('hdr');
    expect(names(filterSources(list, on, ''))).toEqual(['4k-hdr']);
    expect(names(filterSources(list, new Set([`lang:${fr}`]), ''))).toEqual(['4k']);
    expect(names(filterSources(list, new Set(), 'X265 1080'))).toEqual(['1080']);
  });

  it('shows chips only for what is present plus any active chip', () => {
    const gb = flag('GB');
    const fr = flag('FR');
    const list = [
      makeStream('A', 'x', `2160p HDR ${gb}`, { quality: 4, hdr: true }),
      makeStream('A', 'y', `1080p ${gb} ${fr}`, { quality: 3 }),
    ];
    const ids = filterChips(list, new Set(['dv'])).map((c) => c.id);
    expect(ids).toEqual(['4k', '1080p', 'hdr', 'dv', `lang:${gb}`, `lang:${fr}`]);
  });

  it('maps known flag codes and keeps unknown flags as-is', () => {
    const gb = flag('GB');
    const de = flag('DE');
    const aq = flag('AQ');
    expect(languageName(gb)).toBe('English');
    expect(languageLabel(gb)).toBe(`${gb} English`);
    expect(languageLabel(de)).toBe(`${de} German`);
    expect(languageName(aq)).toBeNull();
    expect(languageLabel(aq)).toBe(aq);
  });

  it('supports quickFilter and isDirect', () => {
    const big = makeStream('A', 'big', '2160p', { quality: 4, sizeGb: 30, heavy: true });
    const ok = makeStream('A', 'ok', '1080p', { quality: 3, sizeGb: 3 });
    const direct = makeStream(
      'A',
      'dir',
      '720p',
      { quality: 2 },
      { url: 'https://cdn.example.com/a.mp4', infoHash: null },
    );
    expect(isDirect(direct)).toBe(true);
    expect(isDirect(ok)).toBe(false);
    const all = [big, ok, direct];
    expect(names(quickFilter(all, '4k'))).toEqual(['big']);
    expect(names(quickFilter(all, '1080p'))).toEqual(['ok']);
    expect(names(quickFilter(all, 'direct'))).toEqual(['dir']);
    expect(quickFilter(all, 'all')).toHaveLength(3);
  });

  it('pickBest avoids heavy streams when lighter exist and honors language and quality', () => {
    const gb = flag('GB');
    const fr = flag('FR');
    const heavy4k = makeStream('A', 'heavy4k', `2160p ${gb}`, { quality: 4, sizeGb: 40, seeders: 200, heavy: true });
    const light1080En = makeStream('A', 'light1080En', `1080p ${gb}`, { quality: 3, sizeGb: 4, seeders: 50 });
    const light1080Fr = makeStream('A', 'light1080Fr', `1080p ${fr}`, { quality: 3, sizeGb: 4, seeders: 90 });
    const light720En = makeStream('A', 'light720En', `720p ${gb}`, { quality: 2, sizeGb: 1.5, seeders: 80 });

    const list = [heavy4k, light1080Fr, light1080En, light720En];
    expect(pickBest(list, '1080p', ['English'])?.name).toBe('light1080En');
    expect(pickBest(list, '4k', ['English'])?.name).toBe('light1080En');
    expect(pickBest([heavy4k], '1080p')?.name).toBe('heavy4k');
    expect(pickBest([], '1080p')).toBeNull();
  });
});
