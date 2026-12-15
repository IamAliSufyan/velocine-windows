/** The pages, their history and the themes: plain functions, tested in shell.test.ts. */

export type Page =
  | { name: 'home' | 'discover' | 'library' | 'downloads' | 'calendar' | 'addons' | 'settings' | 'signin' }
  | { name: 'search'; query: string }
  | { name: 'title'; type: string; id: string; title: string; videoId?: string | null };

export interface History {
  pages: Page[];
  at: number;
  autoPlay?: boolean;
}

export const newHistory = (page: Page): History => ({ pages: [page], at: 0 });
export const current = (h: History) => h.pages[h.at];
export const canGoBack = (h: History) => h.at > 0;
export const canGoForward = (h: History) => h.at < h.pages.length - 1;

/** Opens a page; whatever was ahead is forgotten. Opening the page already shown changes nothing. */
export function open(h: History, page: Page, autoPlay?: boolean): History {
  if (samePage(current(h), page)) return h;
  const pages = [...h.pages.slice(0, h.at + 1), page].slice(-50);
  return autoPlay && page.name === 'title' ? { pages, at: pages.length - 1, autoPlay: true } : { pages, at: pages.length - 1 };
}

export function move(h: History, step: 1 | -1): History {
  const at = h.at + step;
  return at < 0 || at >= h.pages.length ? h : { pages: h.pages, at };
}

/** Whether the current title page should auto-play on mount (once per Play press). */
export const shouldAutoPlay = (h: History) => Boolean(h.autoPlay && current(h).name === 'title');

/** Clears a pending one-shot auto-play without changing history entries or position. */
export const consumeAutoPlay = (h: History): History => (h.autoPlay ? { pages: h.pages, at: h.at } : h);

function samePage(a: Page, b: Page) {
  if (a.name !== b.name) return false;
  if (a.name === 'title' && b.name === 'title') {
    return a.id === b.id && a.type === b.type && (a.videoId ?? null) === (b.videoId ?? null);
  }
  if (a.name === 'search' && b.name === 'search') {
    return a.query === b.query;
  }
  return true;
}

export interface Theme {
  id: string;
  name: string;
  accent: string;
  bg: string;
  bg2: string;
}

/** The same themes, with the same ids, as Velocine on Android TV. */
export const THEMES: Theme[] = [
  { id: 'stremio', name: 'Stremio', accent: '#7b5bf5', bg: '#0c0b11', bg2: '#1a173e' },
  { id: 'ocean', name: 'Ocean', accent: '#3b82f6', bg: '#090c14', bg2: '#12264a' },
  { id: 'forest', name: 'Forest', accent: '#059669', bg: '#080f0b', bg2: '#0f2e1e' },
  { id: 'teal', name: 'Teal', accent: '#0e9aa7', bg: '#070f11', bg2: '#0d2c32' },
  { id: 'sunset', name: 'Sunset', accent: '#ea580c', bg: '#110b08', bg2: '#38190d' },
  { id: 'rose', name: 'Rose', accent: '#db2777', bg: '#11090f', bg2: '#38112d' },
  { id: 'graphite', name: 'Graphite', accent: '#64748b', bg: '#0b0c0e', bg2: '#23272e' },
  { id: 'oled', name: 'OLED Black', accent: '#7b5bf5', bg: '#000000', bg2: '#000000' },
];

export const themeById = (id: string | undefined) => THEMES.find((t) => t.id === id) ?? THEMES[0];

/** 3725 → "1:02:05" */
export function clock(seconds: number): string {
  const s = Math.floor(seconds % 60);
  const m = Math.floor(seconds / 60) % 60;
  const h = Math.floor(seconds / 3600);
  const two = (n: number) => String(n).padStart(2, '0');
  return h ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`;
}

/** 1536000 → "1.5 MB" */
export function fileSize(bytes: number): string {
  if (bytes < 1e6) return `${Math.round(bytes / 1e3)} KB`;
  return bytes < 1e9 ? `${(bytes / 1e6).toFixed(1)} MB` : `${(bytes / 1e9).toFixed(1)} GB`;
}

/** Commands whose name holds every word typed, in any order. */
export function matchCommands<T extends { name: string }>(commands: T[], typed: string): T[] {
  const words = typed.toLowerCase().split(/\s+/).filter(Boolean);
  return commands.filter((c) => words.every((w) => c.name.toLowerCase().includes(w)));
}
