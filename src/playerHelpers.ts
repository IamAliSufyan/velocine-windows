/** Pure helpers for the player: track/codec formatting, chapters, timing, speed, stats. */

import type { AddonSubtitle, Chapter, FitMode, PlayerStats, Track } from './api';
import { clock } from './shell';

export type PanelKind = 'subtitles' | 'audio' | 'playback';

export const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2] as const;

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
