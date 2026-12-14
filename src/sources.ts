/** Sort, filter chips, word search, quick filter and best-source pick over StreamItem facts. */

export type SortId = 'seeders' | 'quality' | 'size-desc' | 'size-asc';
export type QuickMode = 'all' | '4k' | '1080p' | 'direct';

export interface SortOption {
  id: SortId;
  label: string;
  short: string;
}

export const SORT_OPTIONS: readonly SortOption[] = [
  { id: 'seeders', label: 'Most seeders', short: 'Seeders' },
  { id: 'quality', label: 'Best quality', short: 'Quality' },
  { id: 'size-desc', label: 'Largest first', short: 'Largest' },
  { id: 'size-asc', label: 'Smallest first', short: 'Smallest' },
];

export interface SourceChip {
  kind: string;
  text: string;
}

export interface StreamFacts {
  lines: string[];
  chips: SourceChip[];
  quality: number;
  resolution: string | null;
  hdr: boolean;
  dv: boolean;
  hevc: boolean;
  atmos: boolean;
  channels: string | null;
  sizeGb: number | null;
  seeders: number | null;
  heavy: boolean;
}

export interface StreamItem {
  name?: string | null;
  title?: string | null;
  url?: string | null;
  infoHash?: string | null;
  fileIdx?: number;
  sources?: string[];
  requestHeaders?: Record<string, string>;
  addonName: string;
  bingeGroup?: string | null;
  facts: StreamFacts;
}

export interface FilterChip {
  id: string;
  label: string;
  group: 'Quality' | 'Video' | 'Languages';
}

const FLAG_RE = /[\u{1F1E6}-\u{1F1FF}]{2}/gu;

const FLAG_NAMES: Record<string, string> = {
  GB: 'English', US: 'English (US)', AU: 'English (AU)', CA: 'English / French',
  FR: 'French', DE: 'German', ES: 'Spanish', MX: 'Spanish (Latin)',
  IT: 'Italian', PT: 'Portuguese', BR: 'Portuguese (BR)', RU: 'Russian',
  JP: 'Japanese', KR: 'Korean', CN: 'Chinese', TW: 'Chinese (TW)',
  IN: 'Hindi', PK: 'Urdu', SA: 'Arabic', TR: 'Turkish',
  PL: 'Polish', NL: 'Dutch', SE: 'Swedish', NO: 'Norwegian',
  DK: 'Danish', FI: 'Finnish', GR: 'Greek', CZ: 'Czech',
  HU: 'Hungarian', RO: 'Romanian', UA: 'Ukrainian', IL: 'Hebrew',
  TH: 'Thai', VN: 'Vietnamese', ID: 'Indonesian', PH: 'Tagalog',
  BG: 'Bulgarian', HR: 'Croatian', RS: 'Serbian', SK: 'Slovak',
  SI: 'Slovenian', IR: 'Persian', BD: 'Bengali', MY: 'Malay',
  AR: 'Spanish (AR)', CO: 'Spanish (CO)', AT: 'German (AT)', CH: 'German / French',
};

interface FactFilter {
  id: string;
  label: string;
  group: string;
  chipGroup: 'Quality' | 'Video';
  test: (f: StreamFacts) => boolean;
}

const FACT_FILTERS: readonly FactFilter[] = [
  { id: '4k', label: '4K', group: 'res', chipGroup: 'Quality', test: (f) => f.quality === 4 },
  { id: '1080p', label: '1080p', group: 'res', chipGroup: 'Quality', test: (f) => f.quality === 3 },
  { id: '720p', label: '720p', group: 'res', chipGroup: 'Quality', test: (f) => f.quality === 2 },
  { id: 'hdr', label: 'HDR', group: 'hdr', chipGroup: 'Video', test: (f) => f.hdr },
  { id: 'dv', label: 'Dolby Vision', group: 'dv', chipGroup: 'Video', test: (f) => f.dv },
  { id: 'hevc', label: 'HEVC', group: 'hevc', chipGroup: 'Video', test: (f) => f.hevc },
];

function flagCode(flag: string): string | null {
  const pts = [...flag];
  if (pts.length !== 2) return null;
  const a = pts[0].codePointAt(0);
  const b = pts[1].codePointAt(0);
  if (a === undefined || b === undefined) return null;
  if (a < 0x1f1e6 || a > 0x1f1ff || b < 0x1f1e6 || b > 0x1f1ff) return null;
  return String.fromCharCode(65 + (a - 0x1f1e6), 65 + (b - 0x1f1e6));
}

export function languageName(flag: string | null | undefined): string | null {
  if (!flag) return null;
  const code = flagCode(flag);
  return code ? (FLAG_NAMES[code] ?? null) : null;
}

export function languageLabel(flag: string | null | undefined): string {
  if (!flag) return '';
  const name = languageName(flag);
  return name ? `${flag} ${name}` : flag;
}

export function isDirect(s: StreamItem): boolean {
  return Boolean(s.url) && !s.infoHash;
}

function sourceText(s: StreamItem): string {
  return `${s.name ?? ''}\n${s.title ?? ''}`;
}

function compareFacts(sortId: SortId, a: StreamFacts, b: StreamFacts): number {
  const sa = a.seeders ?? -1;
  const sb = b.seeders ?? -1;
  if (sortId === 'seeders') return sb - sa;
  if (sortId === 'quality') return b.quality - a.quality;
  if (sortId === 'size-desc') return (b.sizeGb ?? -1) - (a.sizeGb ?? -1);
  return (a.sizeGb ?? 1e9) - (b.sizeGb ?? 1e9);
}

/** Groups by addon in first-seen order, sorting inside each group; seeders break ties, then addon order. */
export function sortSources(list: readonly StreamItem[], sortId: SortId | null): StreamItem[] {
  const groups = new Map<string, StreamItem[]>();
  for (const s of list) {
    const key = s.addonName ?? '';
    let g = groups.get(key);
    if (!g) {
      g = [];
      groups.set(key, g);
    }
    g.push(s);
  }
  const out: StreamItem[] = [];
  for (const g of groups.values()) {
    if (sortId) {
      g.sort((a, b) => {
        const d = compareFacts(sortId, a.facts, b.facts);
        return d !== 0 || sortId === 'seeders' ? d : compareFacts('seeders', a.facts, b.facts);
      });
    }
    out.push(...g);
  }
  return out;
}

/** Chips that match at least one item (or are currently on), then present languages by frequency (at most 16). */
export function filterChips(list: readonly StreamItem[], on: ReadonlySet<string>): FilterChip[] {
  const out: FilterChip[] = [];
  for (const f of FACT_FILTERS) {
    if (on.has(f.id) || list.some((s) => f.test(s.facts))) {
      out.push({ id: f.id, label: f.label, group: f.chipGroup });
    }
  }
  const flags = new Map<string, number>();
  for (const s of list) {
    const text = sourceText(s);
    for (const m of text.matchAll(FLAG_RE)) {
      flags.set(m[0], (flags.get(m[0]) ?? 0) + 1);
    }
  }
  for (const id of on) {
    if (id.startsWith('lang:')) {
      const flag = id.slice(5);
      if (!flags.has(flag)) flags.set(flag, 0);
    }
  }
  const sorted = [...flags.entries()].sort((a, b) => b[1] - a[1]).slice(0, 16);
  for (const [flag] of sorted) {
    out.push({ id: `lang:${flag}`, label: languageLabel(flag), group: 'Languages' });
  }
  return out;
}

/** Chips in the same group widen the choice (OR); chips in different groups narrow it (AND); search needs every word. */
export function matchesSource(s: StreamItem, on: ReadonlySet<string>, search: string): boolean {
  const text = sourceText(s);
  const groups = new Map<string, boolean>();
  for (const id of on) {
    const f = FACT_FILTERS.find((x) => x.id === id);
    const group = f ? f.group : 'lang';
    const hit = f ? f.test(s.facts) : id.startsWith('lang:') && text.includes(id.slice(5));
    groups.set(group, (groups.get(group) ?? false) || hit);
  }
  for (const ok of groups.values()) {
    if (!ok) return false;
  }
  const lower = text.toLowerCase();
  const words = search.toLowerCase().trim().split(/\s+/).filter(Boolean);
  return words.every((w) => lower.includes(w));
}

export function filterSources(list: readonly StreamItem[], on: ReadonlySet<string>, search: string): StreamItem[] {
  return list.filter((s) => matchesSource(s, on, search));
}

export function quickFilter(list: readonly StreamItem[], mode: QuickMode): StreamItem[] {
  if (mode === 'all') return [...list];
  if (mode === 'direct') return list.filter(isDirect);
  if (mode === '4k') return list.filter((s) => s.facts.quality === 4);
  return list.filter((s) => s.facts.quality === 3);
}

/** Picks the best playable source: avoids heavy streams when lighter exist, honors language and quality preference. */
export function pickBest(
  list: readonly StreamItem[],
  preferredQuality = '',
  preferredLanguages: readonly string[] = [],
): StreamItem | null {
  const playable = list.filter((s) => Boolean(s.url) || Boolean(s.infoHash));
  if (playable.length === 0) return null;
  const light = playable.filter((s) => !s.facts.heavy);
  const pool = light.length > 0 ? light : playable;

  const wantQ = parseQualityPref(preferredQuality);
  const langs = preferredLanguages.map((l) => l.trim().toLowerCase()).filter(Boolean);

  let best: StreamItem | null = null;
  let bestLang = -1;
  let bestQScore = Number.NEGATIVE_INFINITY;
  let bestRel = Number.NEGATIVE_INFINITY;

  for (const s of pool) {
    const lang = matchesLanguage(sourceText(s), langs) ? 1 : 0;
    const qScore = qualityScore(s.facts.quality, wantQ);
    const seeders = s.facts.seeders ?? -1;
    const rel = isDirect(s) && seeders < 0 ? 1000 : seeders;
    if (
      best === null ||
      lang > bestLang ||
      (lang === bestLang && qScore > bestQScore) ||
      (lang === bestLang && qScore === bestQScore && rel > bestRel)
    ) {
      best = s;
      bestLang = lang;
      bestQScore = qScore;
      bestRel = rel;
    }
  }
  return best;
}

function parseQualityPref(pref: string): number {
  const p = pref.trim().toLowerCase();
  if (p === '4k' || p === '2160p' || p === 'uhd') return 4;
  if (p === '1080p' || p === 'fhd') return 3;
  if (p === '720p' || p === 'hd') return 2;
  if (p === '480p' || p === 'sd') return 1;
  return 0;
}

function qualityScore(actual: number, want: number): number {
  if (want <= 0) return actual;
  if (actual === want) return 100;
  if (actual > 0 && actual < want) return 50 + actual;
  if (actual > want) return 20 - (actual - want);
  return 0;
}

function matchesLanguage(text: string, langs: readonly string[]): boolean {
  if (langs.length === 0) return false;
  const lower = text.toLowerCase();
  if (langs.some((want) => lower.includes(want))) return true;
  for (const m of text.matchAll(FLAG_RE)) {
    const name = languageName(m[0]);
    if (name) {
      const nl = name.toLowerCase();
      if (langs.some((want) => nl.startsWith(want) || nl.includes(want))) return true;
    }
  }
  return false;
}
