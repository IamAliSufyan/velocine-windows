/** Days, months and groups for the Calendar page: plain functions, tested in calendarDays.test.ts. */

import type { Release } from './api';

const DAY = 86_400_000;

/** "2026-12-14". A date without a time comes as midnight in UTC, and must not become the day before in America. */
export function dayOf(at: number): string {
  const d = new Date(at);
  return at % DAY === 0 ? d.toISOString().slice(0, 10) : localDay(d);
}

export function localDay(d: Date): string {
  const two = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

/** All days of the weeks a month touches. `firstDay`: 0 is Sunday. */
export function monthDays(year: number, month: number, firstDay: number): Date[] {
  const lead = (new Date(year, month, 1).getDay() - firstDay + 7) % 7;
  const weeks = Math.ceil((lead + new Date(year, month + 1, 0).getDate()) / 7);
  return Array.from({ length: weeks * 7 }, (_, i) => new Date(year, month, 1 - lead + i));
}

export interface DayEntry {
  first: Release;
  /** "S2 E3", "S2 E1–8" for a whole season, "Film". */
  label: string;
  /** The episode's name, when the entry is one episode. */
  name: string | null;
}

/** The releases by day. Episodes of one season that come out together are one entry. */
export function byDay(releases: readonly Release[]): Map<string, DayEntry[]> {
  const days = new Map<string, Map<string, Release[]>>();
  for (const r of releases) {
    const day = dayOf(r.at);
    const groups = days.get(day) ?? new Map<string, Release[]>();
    days.set(day, groups);
    const key = `${r.title.id}:${r.season}`;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  return new Map(
    [...days].map(([day, groups]) => [
      day,
      [...groups.values()].map((list) => {
        const [first, last] = [list[0], list[list.length - 1]];
        const episodes = first === last ? first.episode : `${first.episode}–${last.episode}`;
        return {
          first,
          label: first.season > 0 ? `S${first.season} E${episodes}` : 'Film',
          name: first === last ? first.episodeName : null,
        };
      }),
    ]),
  );
}

/** The next `count` days from `today`, today included. */
export function daysFrom(today: Date, count: number): Date[] {
  return Array.from({ length: count }, (_, i) => new Date(today.getFullYear(), today.getMonth(), today.getDate() + i));
}
