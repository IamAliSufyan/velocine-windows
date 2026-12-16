/** Pure helpers for the player: track/codec formatting, chapters, timing, speed, stats. */

import type { AddonSubtitle, Chapter, FitMode, PlayerSetting, PlayerStats, SkipSegment, StreamItem, Title, Track, Video } from './api';
import { clock } from './shell';
import { isDirect, languageName as flagLanguageName, pickBest } from './sources';

export type PanelKind = 'subtitles' | 'audio' | 'speed' | 'cast';
export type DrawerKind = 'sources' | 'episodes';

export interface PlayingWhat {
  title: Title;
  videoId: string;
  source: StreamItem;
}

export const UP_NEXT_MIN_DURATION = 300;
export const UP_NEXT_WINDOW = 30;
export const HOVER_STEP_SECONDS = 10;
export const PREVIOUS_RESTART_SECONDS = 10;

/** mpv subtitle positions are percentages from the top (100 is the bottom); controlsTop is measured from the player top. */
export function subtitlePositionForControls(chosen: number, visible: boolean, controlsTop: number, playerHeight: number): number {
  if (!visible || playerHeight <= 0) return chosen;
  const aboveControls = Math.max(0, Math.min(100, (controlsTop / playerHeight) * 100));
  return Math.min(chosen, aboveControls);
}

export const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3, 3.5, 4] as const;

export const FIT_MODES: readonly { value: FitMode; label: string }[] = [
  { value: 'fit', label: 'Fit' },
  { value: 'fill', label: 'Fill' },
  { value: '16:9', label: '16:9' },
  { value: '21:9', label: '21:9' },
  { value: 'stretch', label: 'Stretch' },
];

export interface PlayerSettings {
  subtitleDelay: number;
  subtitleSize: number;
  subtitleHeight: number;
  subtitleBox: boolean;
  secondSubOn: boolean;
  audioDelay: number;
  nightMode: boolean;
  dialogueBoost: boolean;
  audioDevice: string | null;
  speed: number;
  fit: FitMode;
}

export const DEFAULT_SETTINGS: PlayerSettings = {
  subtitleDelay: 0,
  subtitleSize: 100,
  subtitleHeight: 0,
  subtitleBox: false,
  secondSubOn: false,
  audioDelay: 0,
  nightMode: false,
  dialogueBoost: false,
  audioDevice: null,
  speed: 1,
  fit: 'fit',
};

export const SKIP_STEPS: readonly number[] = [5, 10, 15, 30];

export const normalizeSkipStep = (raw: string | undefined) => (SKIP_STEPS.includes(Number(raw)) ? Number(raw) : 10);

/** The choices that go on in the next video, where they differ from mpv's start. Speed is kept by the backend. */
export function keptSettings(s: PlayerSettings): PlayerSetting[] {
  const out: PlayerSetting[] = [];
  if (s.subtitleSize !== 100) out.push({ kind: 'subtitleSize', value: s.subtitleSize / 100 });
  if (s.subtitleHeight) out.push({ kind: 'subtitlePosition', value: 100 - s.subtitleHeight });
  if (s.subtitleBox) out.push({ kind: 'subtitleBox', value: true });
  if (s.nightMode) out.push({ kind: 'nightMode', value: true });
  if (s.dialogueBoost) out.push({ kind: 'dialogueBoost', value: true });
  if (s.audioDevice) out.push({ kind: 'audioDevice', value: s.audioDevice });
  if (s.fit !== 'fit') out.push({ kind: 'fit', value: s.fit });
  return out;
}

const LANG_NAMES: Record<string, string> = {
  en: 'English', eng: 'English',
  es: 'Spanish', spa: 'Spanish',
  fr: 'French', fre: 'French', fra: 'French',
  de: 'German', ger: 'German', deu: 'German',
  it: 'Italian', ita: 'Italian',
  pt: 'Portuguese', por: 'Portuguese', pob: 'Portuguese (BR)',
  ru: 'Russian', rus: 'Russian',
  ja: 'Japanese', jpn: 'Japanese',
  ko: 'Korean', kor: 'Korean',
  zh: 'Chinese', chi: 'Chinese', zho: 'Chinese', cmn: 'Chinese',
  ar: 'Arabic', ara: 'Arabic',
  hi: 'Hindi', hin: 'Hindi',
  ur: 'Urdu', urd: 'Urdu',
  tr: 'Turkish', tur: 'Turkish',
  pl: 'Polish', pol: 'Polish',
  nl: 'Dutch', dut: 'Dutch', nld: 'Dutch',
  sv: 'Swedish', swe: 'Swedish',
  no: 'Norwegian', nor: 'Norwegian', nob: 'Norwegian',
  da: 'Danish', dan: 'Danish',
  fi: 'Finnish', fin: 'Finnish',
  el: 'Greek', gre: 'Greek', ell: 'Greek',
  cs: 'Czech', cze: 'Czech', ces: 'Czech',
  hu: 'Hungarian', hun: 'Hungarian',
  ro: 'Romanian', rum: 'Romanian', ron: 'Romanian',
  uk: 'Ukrainian', ukr: 'Ukrainian',
  he: 'Hebrew', heb: 'Hebrew',
  th: 'Thai', tha: 'Thai',
  vi: 'Vietnamese', vie: 'Vietnamese',
  id: 'Indonesian', ind: 'Indonesian',
  ms: 'Malay', may: 'Malay', msa: 'Malay',
  fa: 'Persian', per: 'Persian', fas: 'Persian',
  bg: 'Bulgarian', bul: 'Bulgarian',
  hr: 'Croatian', hrv: 'Croatian',
  sr: 'Serbian', srp: 'Serbian',
  sk: 'Slovak', slo: 'Slovak', slk: 'Slovak',
  sl: 'Slovenian', slv: 'Slovenian',
  bn: 'Bengali', ben: 'Bengali',
  ta: 'Tamil', tam: 'Tamil',
  te: 'Telugu', tel: 'Telugu',
  tl: 'Tagalog', tgl: 'Tagalog', fil: 'Filipino',
  und: 'Unknown',
};

let displayNames: Intl.DisplayNames | null | undefined;

function intlLanguage(code: string): string | null {
  if (displayNames === undefined) {
    try {
      displayNames = typeof Intl !== 'undefined' && 'DisplayNames' in Intl
        ? new Intl.DisplayNames(['en'], { type: 'language' })
        : null;
    } catch {
      displayNames = null;
    }
  }
  if (!displayNames) return null;
  try {
    const resolved = displayNames.of(code);
    return resolved && resolved.toLowerCase() !== code.toLowerCase() ? resolved : null;
  } catch {
    return null;
  }
}

export function languageName(code: string | null | undefined): string {
  const raw = code?.trim();
  if (!raw) return 'Unknown';
  const lower = raw.toLowerCase().replace('_', '-');
  if (LANG_NAMES[lower]) return LANG_NAMES[lower];
  const base = lower.split('-')[0];
  if (LANG_NAMES[base]) return LANG_NAMES[base];
  const fromIntl = intlLanguage(raw);
  if (fromIntl) return fromIntl;
  return raw.length <= 3 ? raw.toUpperCase() : raw;
}

export function cleanChannels(channels: string | null | undefined): string {
  const raw = channels?.trim();
  if (!raw) return '';
  const stripped = raw.replace(/\([^)]*\)/g, '').trim().toLowerCase();
  if (stripped === 'mono' || stripped === '1ch' || stripped === '1.0') return 'Mono';
  if (stripped === 'stereo' || stripped === '2ch' || stripped === '2.0') return 'Stereo';
  if (stripped === '6ch') return '5.1';
  if (stripped === '8ch') return '7.1';
  if (/^\d+\.\d+$/.test(stripped)) return stripped;
  return stripped ? stripped.toUpperCase() : '';
}

export function cleanAudioCodec(codec: string | null | undefined, channels?: string | null): string {
  const raw = codec?.trim().toLowerCase() ?? '';
  let name = '';
  if (raw) {
    if (raw === 'eac3' || raw === 'e-ac-3' || raw === 'ec-3' || raw === 'ec3' || raw.includes('eac3')) {
      name = 'Dolby Digital Plus';
    } else if (raw === 'ac3' || raw === 'ac-3' || raw === 'a52') {
      name = 'Dolby Digital';
    } else if (raw === 'truehd' || raw === 'mlp') {
      name = 'Dolby TrueHD';
    } else if (raw.includes('dts') && (raw.includes('ma') || raw === 'dts-hd' || raw === 'dtshd')) {
      name = 'DTS-HD MA';
    } else if (raw.includes('dts') && raw.includes('hra')) {
      name = 'DTS-HD HRA';
    } else if (raw === 'dts' || raw === 'dca') {
      name = 'DTS';
    } else if (raw === 'aac' || raw.startsWith('aac_')) {
      name = 'AAC';
    } else if (raw === 'opus') {
      name = 'Opus';
    } else if (raw === 'flac') {
      name = 'FLAC';
    } else if (raw === 'mp3' || raw === 'mp3float' || raw === 'mp3adu') {
      name = 'MP3';
    } else if (raw === 'vorbis') {
      name = 'Vorbis';
    } else if (raw === 'alac') {
      name = 'ALAC';
    } else if (raw.startsWith('pcm')) {
      name = 'PCM';
    } else {
      name = raw.toUpperCase();
    }
  }
  const ch = cleanChannels(channels);
  if (name && ch) return `${name} ${ch}`;
  return name || ch;
}

export function cleanSubtitleCodec(codec: string | null | undefined): string {
  const raw = codec?.trim().toLowerCase() ?? '';
  if (!raw) return '';
  if (raw === 'subrip' || raw === 'srt') return 'SRT';
  if (raw === 'ass' || raw === 'ssa') return 'ASS';
  if (raw === 'hdmv_pgs_subtitle' || raw === 'pgs' || raw === 'pgssub') return 'PGS';
  if (raw === 'dvd_subtitle' || raw === 'vobsub') return 'VobSub';
  if (raw === 'webvtt' || raw === 'vtt') return 'VTT';
  if (raw === 'mov_text' || raw === 'tx3g') return 'TX3G';
  if (raw === 'dvb_subtitle' || raw === 'dvbsub') return 'DVB';
  return raw.toUpperCase();
}

export function cleanVideoCodec(codec: string | null | undefined): string {
  const raw = codec?.trim() ?? '';
  if (!raw) return '';
  const lower = raw.toLowerCase();
  if (lower.includes('hevc') || lower.includes('h265') || lower.includes('h.265')) return 'HEVC';
  if (lower.includes('h264') || lower.includes('h.264') || lower.includes('avc')) return 'H.264';
  if (lower.includes('av1') || lower.includes('dav1d')) return 'AV1';
  if (lower.includes('vp9')) return 'VP9';
  if (lower.includes('vp8')) return 'VP8';
  if (lower.includes('mpeg2')) return 'MPEG-2';
  if (lower.includes('mpeg4')) return 'MPEG-4';
  return raw.toUpperCase();
}

export interface TrackDisplay {
  primary: string;
  meta: string[];
}

export function formatAudioTrack(track: Track): TrackDisplay {
  const lang = track.lang ? languageName(track.lang) : null;
  const title = track.title?.trim() || null;
  const primary = lang ?? title ?? `Track ${track.id}`;
  const meta: string[] = [];
  if (lang && title && title.toLowerCase() !== lang.toLowerCase()) meta.push(title);
  const codec = cleanAudioCodec(track.codec, track.channels);
  if (codec) meta.push(codec);
  return { primary, meta };
}

export function formatSubtitleTrack(track: Track): TrackDisplay {
  const lang = track.lang ? languageName(track.lang) : null;
  const title = track.title?.trim() || track.filename?.trim() || null;
  const primary = lang ?? title ?? `Subtitle ${track.id}`;
  const meta: string[] = [];
  if (lang && title && title.toLowerCase() !== lang.toLowerCase()) meta.push(title);
  const codec = cleanSubtitleCodec(track.codec);
  if (codec) meta.push(codec);
  if (track.forced) meta.push('Forced');
  return { primary, meta };
}

export interface AddonSubtitleGroup {
  lang: string;
  items: AddonSubtitle[];
}

export function groupAddonSubtitles(subs: readonly AddonSubtitle[]): AddonSubtitleGroup[] {
  const map = new Map<string, AddonSubtitle[]>();
  for (const sub of subs) {
    const lang = languageName(sub.lang);
    const list = map.get(lang);
    if (list) list.push(sub);
    else map.set(lang, [sub]);
  }
  return [...map.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([lang, items]) => ({ lang, items }));
}

export function chapterAt(chapters: readonly Chapter[], seconds: number): Chapter | null {
  if (!chapters.length || !Number.isFinite(seconds) || seconds < 0) return null;
  let found: Chapter | null = null;
  for (const ch of chapters) {
    if (ch.time <= seconds && (!found || ch.time >= found.time)) {
      found = ch;
    }
  }
  return found;
}

export function clampBubbleX(pointerX: number, trackWidth: number, bubbleWidth: number, pad = 8): number {
  if (trackWidth <= 0) return 0;
  const half = bubbleWidth / 2;
  const min = Math.min(trackWidth / 2, half + pad);
  const max = Math.max(trackWidth / 2, trackWidth - half - pad);
  return Math.max(min, Math.min(max, pointerX));
}

export function formatDelay(ms: number): string {
  const rounded = Math.round(ms);
  if (rounded === 0) return '0 ms';
  return `${rounded > 0 ? '+' : ''}${rounded} ms`;
}

export function formatSpeed(speed: number): string {
  const rounded = Math.round(speed * 100) / 100;
  return `${rounded}x`;
}

export function stepSpeed(current: number, dir: -1 | 1): number {
  const eps = 0.001;
  if (dir > 0) {
    for (const s of SPEEDS) {
      if (s > current + eps) return s;
    }
    return SPEEDS[SPEEDS.length - 1];
  }
  for (let i = SPEEDS.length - 1; i >= 0; i--) {
    if (SPEEDS[i] < current - eps) return SPEEDS[i];
  }
  return SPEEDS[0];
}

export function nextFit(mode: FitMode): FitMode {
  return FIT_MODES[(FIT_MODES.findIndex((m) => m.value === mode) + 1) % FIT_MODES.length].value;
}

export function fitLabel(mode: FitMode): string {
  return FIT_MODES.find((m) => m.value === mode)?.label ?? 'Fit';
}

export function formatRemaining(time: number, duration: number, speed: number, nowMs: number): string {
  const left = Math.max(0, duration - time);
  const rate = speed > 0 && Number.isFinite(speed) ? speed : 1;
  const end = new Date(nowMs + (left / rate) * 1000);
  const hh = String(end.getHours()).padStart(2, '0');
  const mm = String(end.getMinutes()).padStart(2, '0');
  return `-${clock(left)} · Ends at ${hh}:${mm}`;
}

export function cycleSubtitleTrack(tracks: readonly Track[], currentId: number | null, dir: -1 | 1): Track | null {
  const subs = tracks.filter((t) => t.kind === 'sub');
  if (!subs.length) return null;
  // Index 0 represents Off; indices 1..subs.length represent subs[0..].
  const currentIdx = currentId === null ? 0 : subs.findIndex((t) => t.id === currentId) + 1;
  const total = subs.length + 1;
  const nextIdx = (currentIdx + dir + total) % total;
  return nextIdx === 0 ? null : subs[nextIdx - 1];
}

export function formatBitrate(bps: number): string {
  if (bps >= 1_000_000) return `${(bps / 1_000_000).toFixed(1)} Mbps`;
  return `${Math.round(bps / 1_000)} kbps`;
}

export function formatTransferRate(bytesPerSec: number): string {
  if (bytesPerSec >= 1_000_000) return `${(bytesPerSec / 1_000_000).toFixed(1)} MB/s`;
  return `${Math.round(bytesPerSec / 1_000)} KB/s`;
}

export interface StatRow {
  label: string;
  value: string;
}

export function buildStatsRows(stats: PlayerStats | null): StatRow[] {
  if (!stats) return [];
  const rows: StatRow[] = [];
  const videoCodec = cleanVideoCodec(stats.videoCodec);
  if (videoCodec) rows.push({ label: 'Codec', value: videoCodec });

  const hasVideo = Boolean(videoCodec || (stats.width && stats.height));
  if (stats.hwdec) {
    rows.push({ label: 'Decoder', value: `Hardware (${stats.hwdec})` });
  } else if (hasVideo) {
    rows.push({ label: 'Decoder', value: 'Software' });
  }

  if (stats.width && stats.height) {
    rows.push({ label: 'Size', value: `${stats.width}×${stats.height}` });
  }
  if (stats.fps && stats.fps > 0) {
    rows.push({ label: 'FPS', value: `${Number(stats.fps.toFixed(2))}` });
  }
  if (hasVideo || stats.droppedFrames > 0) {
    rows.push({ label: 'Dropped', value: String(stats.droppedFrames) });
  }
  if (stats.hdr) {
    rows.push({ label: 'HDR', value: stats.hdr });
  }
  if (stats.videoBitrate && stats.videoBitrate > 0) {
    rows.push({ label: 'Bitrate', value: formatBitrate(stats.videoBitrate) });
  }
  if (stats.cacheSeconds !== null && stats.cacheSeconds >= 0) {
    rows.push({ label: 'Buffer', value: `${stats.cacheSeconds.toFixed(1)} s` });
  }
  if (stats.torrent) {
    rows.push({ label: 'Torrent speed', value: formatTransferRate(stats.torrent.speed) });
    rows.push({ label: 'Peers', value: String(stats.torrent.peers) });
  }
  return rows;
}

const FLAG_RE = /[\u{1F1E6}-\u{1F1FF}]{2}/gu;

/** True when two StreamItems represent the same source entry. */
export function isSameSource(a: StreamItem, b: StreamItem): boolean {
  if (a.addonName && b.addonName && a.addonName !== b.addonName) return false;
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
  return (a.name ?? '') === (b.name ?? '') && (a.title ?? '') === (b.title ?? '');
}

export function qualityPrefFromSource(source: StreamItem): string {
  const q = source.facts.quality;
  if (q === 4) return '4k';
  if (q === 3) return '1080p';
  if (q === 2) return '720p';
  if (q === 1) return '480p';
  return '';
}

export function languagesFromSource(source: StreamItem): string[] {
  const text = `${source.name ?? ''}\n${source.title ?? ''}`;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const m of text.matchAll(FLAG_RE)) {
    const name = flagLanguageName(m[0]);
    if (name && !seen.has(name)) {
      seen.add(name);
      out.push(name);
    }
  }
  return out;
}

/** Picks the best matching source for another episode using pickBest, or null when the user should pick. */
export function matchEpisodeSource(playing: StreamItem, candidates: readonly StreamItem[]): StreamItem | null {
  const playable = candidates.filter((s) => Boolean(s.url) || Boolean(s.infoHash));
  if (playable.length === 0) return null;

  const prefQ = qualityPrefFromSource(playing);
  const prefLangs = languagesFromSource(playing);

  let picked: StreamItem | null = null;
  if (playing.bingeGroup) {
    const sameBinge = playable.filter((s) => s.bingeGroup === playing.bingeGroup);
    if (sameBinge.length > 0) {
      picked = pickBest(sameBinge, prefQ, prefLangs);
    }
  }
  if (!picked) {
    picked = pickBest(playable, prefQ, prefLangs);
  }
  if (!picked) return null;

  if (picked.facts.heavy && !playing.facts.heavy) return null;
  if (!isDirect(picked) && picked.facts.seeders !== null && picked.facts.seeders <= 0) return null;
  if (
    playing.facts.quality > 0 &&
    picked.facts.quality > 0 &&
    Math.abs(picked.facts.quality - playing.facts.quality) > 1
  ) {
    return null;
  }
  return picked;
}

/** Unique season numbers in watching order: season 1 first, specials (0) last. */
export function sortSeasons(videos: readonly Video[]): number[] {
  const set = new Set(videos.map((v) => v.season));
  return [...set].sort((a, b) => (a === 0 ? 1 : b === 0 ? -1 : a - b));
}

export function episodesInSeason(videos: readonly Video[], season: number): Video[] {
  return videos.filter((v) => v.season === season).sort((a, b) => a.episode - b.episode);
}

/** The regular episode before `videoId` in watching order, or null if none (or in specials). */
export function episodeBefore(videos: readonly Video[], videoId: string): Video | null {
  const regular = videos
    .filter((v) => v.season !== 0)
    .sort((a, b) => a.season - b.season || a.episode - b.episode);
  const pos = regular.findIndex((v) => v.id === videoId);
  return pos > 0 ? regular[pos - 1] : null;
}

export function formatEpisodeDisplayName(
  titleName: string,
  video: Pick<Video, 'season' | 'episode' | 'title'>,
): string {
  const code = `S${video.season} E${video.episode}`;
  const epTitle = video.title?.trim();
  return epTitle ? `${titleName} · ${code} ${epTitle}` : `${titleName} · ${code}`;
}

export function formatEpisodeShort(video: Pick<Video, 'season' | 'episode' | 'title'>): string {
  const code = `S${video.season} E${video.episode}`;
  const epTitle = video.title?.trim();
  return epTitle ? `${code} · ${epTitle}` : code;
}

/** Seconds left in the Up Next window (last 30 s when duration > 5 min), or null outside it. */
export function upNextSecondsLeft(time: number, duration: number): number | null {
  if (!Number.isFinite(time) || !Number.isFinite(duration)) return null;
  if (duration <= UP_NEXT_MIN_DURATION || time < 0) return null;
  const remaining = duration - time;
  if (remaining > UP_NEXT_WINDOW || remaining < 0) return null;
  return Math.max(0, Math.ceil(remaining));
}

export function shouldAutoAdvance(opts: {
  hasUpNext: boolean;
  refused: boolean;
  autoNext: boolean;
  duration: number;
}): boolean {
  return opts.hasUpNext && !opts.refused && opts.autoNext && opts.duration > UP_NEXT_MIN_DURATION;
}

/** Quantizes a hover timestamp into 10-second buckets for caching. */
export function hoverBucket(seconds: number, duration?: number): number {
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  const clamped =
    duration !== undefined && Number.isFinite(duration) && duration > 0
      ? Math.min(seconds, duration)
      : seconds;
  return Math.floor(clamped / HOVER_STEP_SECONDS) * HOVER_STEP_SECONDS;
}

export function previousAction(time: number): 'restart' | 'previous' {
  return Number.isFinite(time) && time > PREVIOUS_RESTART_SECONDS ? 'restart' : 'previous';
}

const NON_TEXT_INPUT_TYPES = new Set(['range', 'button', 'checkbox', 'radio', 'submit', 'reset']);

/** True when a text entry field has focus, so letter shortcuts should not hijack typing. */
export function isTextInput(
  el: { tagName?: string; type?: string; isContentEditable?: boolean } | null | undefined,
): boolean {
  if (!el) return false;
  if (el.isContentEditable) return true;
  const tag = el.tagName?.toUpperCase();
  if (tag === 'TEXTAREA') return true;
  if (tag === 'INPUT') {
    const type = (el.type ?? 'text').toLowerCase();
    return !NON_TEXT_INPUT_TYPES.has(type);
  }
  return false;
}

export const SKIP_MODES = [
  { value: 'button', label: 'Show a button' },
  { value: 'auto', label: 'Skip by itself' },
  { value: 'off', label: 'Off' },
] as const;
export type SkipMode = (typeof SKIP_MODES)[number]['value'];

export function normalizeSkipMode(raw: string | undefined): SkipMode {
  return SKIP_MODES.find((m) => m.value === raw)?.value ?? 'button';
}

const CHAPTER_KINDS: [SkipSegment['kind'], RegExp][] = [
  ['recap', /^(recap|previously( on.*)?)$/i],
  ['intro', /^(intro(duction)?|opening( (credits|theme|song))?|op|title sequence)$/i],
  ['outro', /^(outro|ending( (credits|theme|song))?|ed|(end )?credits|end titles)$/i],
];
/** A longer "Intro" chapter is part of the story, not a title sequence. */
const LONGEST_INTRO_S = 240;

/** The parts that can be skipped. Chapters in the file are exact, so they win over the online ones of the same kind. */
export function skipSegments(chapters: readonly Chapter[], duration: number, online: readonly SkipSegment[]): SkipSegment[] {
  const found: SkipSegment[] = [];
  chapters.forEach((ch, i) => {
    const kind = CHAPTER_KINDS.find(([, name]) => name.test((ch.title ?? '').trim()))?.[0];
    const end = chapters[i + 1]?.time ?? duration;
    if (kind && end > ch.time && (kind === 'outro' || end - ch.time <= LONGEST_INTRO_S)) found.push({ kind, start: ch.time, end });
  });
  const known = new Set(found.map((f) => f.kind));
  const extra = online.filter((o) => !known.has(o.kind) && o.start < duration);
  return [...found, ...extra.map((o) => ({ ...o, end: Math.min(o.end, duration) }))];
}

/** The part that plays now, unless it is nearly over. */
export function segmentAt(segments: readonly SkipSegment[], seconds: number): SkipSegment | null {
  return segments.find((s) => seconds >= s.start && seconds < s.end - 2) ?? null;
}

export interface LanguageChoice {
  key: string;
  label: string;
  audioId: number;
  subId: number | null;
}

function trackLanguage(track: Pick<Track, 'lang'>): string | null {
  const raw = track.lang?.trim();
  if (!raw) return null;
  const resolved = languageName(raw);
  return resolved === 'Unknown' ? null : resolved;
}

function withSubtitlesLabel(audioLabel: string, audioLang: string | null, subTrack: Pick<Track, 'lang'>): string {
  const subLang = trackLanguage(subTrack);
  return subLang && subLang !== audioLang ? `${audioLabel} + ${subLang} subtitles` : `${audioLabel} + subtitles`;
}

/** Up to 3 quick audio/subtitle buttons in stable track order; empty when only one choice exists. */
export function languageChoices(
  audioTracks: readonly Track[],
  subTracks: readonly Track[],
  rememberedSubId: number | null = null,
): LanguageChoice[] {
  const distinct: { label: string; lang: string | null; track: Track }[] = [];
  const byLabel = new Map<string, number>();

  for (const track of audioTracks) {
    const lang = trackLanguage(track);
    const label = lang ?? 'Original';
    const existingIdx = byLabel.get(label);
    if (existingIdx === undefined) {
      byLabel.set(label, distinct.length);
      distinct.push({ label, lang, track });
    } else if (track.selected) {
      distinct[existingIdx] = { label, lang, track };
    }
  }

  if (distinct.length === 0) return [];

  let picked = distinct.slice(0, 2);
  const selectedIdx = distinct.findIndex((d) => d.track.selected);
  if (distinct.length > 2 && selectedIdx >= 2) {
    picked = [distinct[0], distinct[selectedIdx]];
  }

  const first = picked[0];
  const selectedSub = subTracks.find((t) => t.selected && !t.secondary) ?? null;
  const rememberedSub = rememberedSubId !== null ? (subTracks.find((t) => t.id === rememberedSubId) ?? null) : null;
  const sameLangSub = first.lang ? (subTracks.find((t) => trackLanguage(t) === first.lang) ?? null) : null;
  const chosenSub = selectedSub ?? rememberedSub ?? sameLangSub ?? subTracks[0] ?? null;

  const out: LanguageChoice[] = [
    { key: `${first.track.id}:off`, label: first.label, audioId: first.track.id, subId: null },
  ];
  if (chosenSub) {
    out.push({
      key: `${first.track.id}:${chosenSub.id}`,
      label: withSubtitlesLabel(first.label, first.lang, chosenSub),
      audioId: first.track.id,
      subId: chosenSub.id,
    });
  }
  if (picked[1]) {
    out.push({
      key: `${picked[1].track.id}:off`,
      label: picked[1].label,
      audioId: picked[1].track.id,
      subId: null,
    });
  }

  return out.length > 1 ? out : [];
}

/** Label for the collapsed language button when narrow. */
export function activeLanguageLabel(
  audioTracks: readonly Track[],
  subTracks: readonly Track[],
  choices: readonly LanguageChoice[],
  hasAddonSub: boolean,
): string {
  const audio = audioTracks.find((t) => t.selected) ?? null;
  const sub = subTracks.find((t) => t.selected && !t.secondary) ?? null;
  if (audio) {
    const match = choices.find(
      (c) => c.audioId === audio.id && c.subId === (sub?.id ?? null) && (c.subId !== null || !hasAddonSub),
    );
    if (match) return match.label;
    const audioLang = trackLanguage(audio);
    const audioLabel = audioLang ?? 'Original';
    if (sub) return withSubtitlesLabel(audioLabel, audioLang, sub);
    if (hasAddonSub) return `${audioLabel} + subtitles`;
    return audioLabel;
  }
  return 'Audio & subtitles';
}

/** Formats "S1 E3 · Episode title" from loaded detail or falls back to the player display name. */
export function playerEpisodeSubtitle(
  titleName: string,
  displayName: string,
  videoId: string,
  video: Pick<Video, 'season' | 'episode' | 'title'> | null,
): string | null {
  if (video) return formatEpisodeShort(video);
  const prefix = `${titleName} · `;
  if (displayName.startsWith(prefix)) {
    const rest = displayName.slice(prefix.length).trim();
    const match = /^(S\d+\s+E\d+)\s+(.+)$/.exec(rest);
    if (match) return `${match[1]} · ${match[2]}`;
    if (rest) return rest;
  }
  const parts = videoId.split(':');
  if (parts.length >= 3) {
    const s = Number(parts[parts.length - 2]);
    const e = Number(parts[parts.length - 1]);
    if (Number.isFinite(s) && Number.isFinite(e)) return `S${s} E${e}`;
  }
  return null;
}
