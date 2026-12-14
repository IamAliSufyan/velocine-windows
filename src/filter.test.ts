import { describe, expect, it } from 'vitest';
import type { Title } from './api';
import {
  applyFilter,
  availableDecades,
  availableGenres,
  defaultFilter,
  isDefaultFilter,
  nextWatched,
  sortLabel,
  watchedLabel,
} from './filter';

function title(id: string, name: string, imdbRating: string | null, releaseInfo: string | null, genres: string[] = []): Title {
  return { id, type: 'movie', name, imdbRating, releaseInfo, genres };
}

const ids = (list: Title[]) => list.map((t) => t.id);

describe('filter', () => {
  it('filters by genre, decade and minimum rating, and sorts by IMDb rating', () => {
    const all = [
      title('tt0063350', 'Night of the Living Dead', '6.5', '1968', ['Horror']),
      title('tt0017136', 'Sample Sci-Fi', '8.1', '1927', ['Drama', 'Sci-Fi']),
      title('tt0013442', 'Nosferatu', '7.2', '1922', ['Horror']),
      title('tt0000001', 'Carmencita', null, '1925', ['Drama']),
    ];

    expect(availableGenres(all)).toEqual(['Drama', 'Horror', 'Sci-Fi']);
    expect(availableDecades(all)).toEqual([1960, 1920]);

    const f = defaultFilter();
    expect(isDefaultFilter(f)).toBe(true);

    expect(ids(applyFilter(all, { ...f, genre: 'Horror' }))).toEqual(['tt0063350', 'tt0013442']);
    expect(ids(applyFilter(all, { ...f, decade: 1920 }))).toEqual(['tt0017136', 'tt0013442', 'tt0000001']);
    expect(ids(applyFilter(all, { ...f, decade: 1920, minRating: 7 }))).toEqual(['tt0017136', 'tt0013442']);
    expect(ids(applyFilter(all, { ...f, decade: 1920, byRating: true }))).toEqual(['tt0017136', 'tt0013442', 'tt0000001']);
  });

  it('cycles watched filter across all, hide, and only', () => {
    const all = [
      title('tt0013442', 'Nosferatu', '7.9', '1922'),
      title('tt0000001', 'Carmencita', '5.7', '1894'),
    ];
    const watched = new Set(['tt0000001']);
    let mode = defaultFilter().watched;

    expect(watchedLabel(mode)).toBe('All titles');
    expect(applyFilter(all, { ...defaultFilter(), watched: mode }, watched)).toHaveLength(2);

    mode = nextWatched(mode);
    expect(watchedLabel(mode)).toBe('Hiding watched');
    expect(ids(applyFilter(all, { ...defaultFilter(), watched: mode }, watched))).toEqual(['tt0013442']);

    mode = nextWatched(mode);
    expect(watchedLabel(mode)).toBe('Only watched');
    expect(ids(applyFilter(all, { ...defaultFilter(), watched: mode }, watched))).toEqual(['tt0000001']);

    mode = nextWatched(mode);
    expect(watchedLabel(mode)).toBe('All titles');
  });

  it('sorts by year and title and reports sort labels', () => {
    const all = [
      title('tt0013442', 'Nosferatu', '7.9', '1922'),
      title('tt0000001', 'Carmencita', '5.7', '1894'),
      title('tt0063350', 'Night of the Living Dead', '7.8', '1968'),
    ];
    expect(ids(applyFilter(all, { ...defaultFilter(), sort: 'year' }))).toEqual(['tt0063350', 'tt0013442', 'tt0000001']);
    expect(ids(applyFilter(all, { ...defaultFilter(), sort: 'title' }))).toEqual(['tt0000001', 'tt0063350', 'tt0013442']);
    expect(sortLabel({ byRating: false, sort: 'recent' })).toBe('Recently Added');
    expect(sortLabel({ byRating: true, sort: 'recent' })).toBe('IMDb Rating');
    expect(sortLabel({ byRating: false, sort: 'year' })).toBe('Release Year');
    expect(sortLabel({ byRating: false, sort: 'title' })).toBe('A-Z');
  });
});
