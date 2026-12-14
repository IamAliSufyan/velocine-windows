import { describe, expect, it } from 'vitest';
import type { AddonSubtitle, Chapter, PlayerStats, Track } from './api';
import {
  buildStatsRows,
  chapterAt,
  clampBubbleX,
  cleanAudioCodec,
  cleanSubtitleCodec,
  cleanVideoCodec,
  cycleSubtitleTrack,
  formatAudioTrack,
  formatDelay,
  formatRemaining,
  formatSpeed,
  formatSubtitleTrack,
  groupAddonSubtitles,
  languageName,
  stepSpeed,
} from './playerHelpers';

function makeTrack(overrides: Partial<Track>): Track {
  return {
    id: 1,
    kind: 'audio',
    lang: null,
    title: null,
    codec: null,
    channels: null,
    selected: false,
    secondary: false,
    external: false,
    forced: false,
    default: false,
    filename: null,
    ...overrides,
  };
}

describe('codec and language formatting', () => {
  it('cleans audio codec and channel names', () => {
    expect(cleanAudioCodec('eac3', '5.1(side)')).toBe('Dolby Digital Plus 5.1');
    expect(cleanAudioCodec('ac3', '5.1')).toBe('Dolby Digital 5.1');
    expect(cleanAudioCodec('truehd', '7.1')).toBe('Dolby TrueHD 7.1');
    expect(cleanAudioCodec('dts-hd ma', '7.1(wide)')).toBe('DTS-HD MA 7.1');
    expect(cleanAudioCodec('dts', '5.1')).toBe('DTS 5.1');
    expect(cleanAudioCodec('aac', 'stereo')).toBe('AAC Stereo');
    expect(cleanAudioCodec('opus', '2ch')).toBe('Opus Stereo');
    expect(cleanAudioCodec('pcm_s24le', 'mono')).toBe('PCM Mono');
    expect(cleanAudioCodec('flac', null)).toBe('FLAC');
    expect(cleanAudioCodec(null, '5.1')).toBe('5.1');
    expect(cleanAudioCodec(null, null)).toBe('');
  });

  it('cleans subtitle and video codec names', () => {
    expect([
      cleanSubtitleCodec('subrip'),
      cleanSubtitleCodec('ass'),
      cleanSubtitleCodec('hdmv_pgs_subtitle'),
      cleanSubtitleCodec('dvd_subtitle'),
      cleanSubtitleCodec('webvtt'),
    ]).toEqual(['SRT', 'ASS', 'PGS', 'VobSub', 'VTT']);
    expect([
      cleanVideoCodec('hevc'),
      cleanVideoCodec('h264'),
      cleanVideoCodec('av1'),
      cleanVideoCodec('vp9'),
    ]).toEqual(['HEVC', 'H.264', 'AV1', 'VP9']);
  });

  it('resolves 2-letter and 3-letter language codes', () => {
    expect(languageName('en')).toBe('English');
    expect(languageName('eng')).toBe('English');
    expect(languageName('fre')).toBe('French');
    expect(languageName('fra')).toBe('French');
    expect(languageName('deu')).toBe('German');
    expect(languageName('jpn')).toBe('Japanese');
    expect(languageName('und')).toBe('Unknown');
    expect(languageName(null)).toBe('Unknown');
  });

  it('formats audio and subtitle tracks', () => {
    const audio = makeTrack({ id: 1, kind: 'audio', lang: 'eng', title: 'English', codec: 'eac3', channels: '5.1(side)' });
    expect(formatAudioTrack(audio)).toEqual({ primary: 'English', meta: ['Dolby Digital Plus 5.1'] });

    const sub = makeTrack({ id: 2, kind: 'sub', lang: 'eng', title: 'Signs & Songs', codec: 'ass', forced: true });
    expect(formatSubtitleTrack(sub)).toEqual({ primary: 'English', meta: ['Signs & Songs', 'ASS', 'Forced'] });
  });
});

describe('addon subtitles grouping', () => {
  it('groups by resolved language name and sorts alphabetically', () => {
    const subs: AddonSubtitle[] = [
      { index: 0, lang: 'spa', addonName: 'SubA', fileName: 'nosferatu-es.srt' },
      { index: 1, lang: 'en', addonName: 'SubA', fileName: 'nosferatu-en-1.srt' },
      { index: 2, lang: 'eng', addonName: 'SubB', fileName: 'nosferatu-en-2.srt' },
      { index: 3, lang: 'fre', addonName: 'SubA', fileName: 'nosferatu-fr.srt' },
    ];
    const groups = groupAddonSubtitles(subs);
    expect(groups.map((g) => g.lang)).toEqual(['English', 'French', 'Spanish']);
    expect(groups[0].items.map((i) => i.index)).toEqual([1, 2]);
  });
});

describe('chapters and hover bubble clamping', () => {
  const chapters: Chapter[] = [
    { title: 'Opening', time: 0 },
    { title: 'Castle', time: 600 },
    { title: 'Voyage', time: 1800 },
  ];

  it('finds the chapter at a given time', () => {
    expect(chapterAt(chapters, 0)?.title).toBe('Opening');
    expect(chapterAt(chapters, 599)?.title).toBe('Opening');
    expect(chapterAt(chapters, 600)?.title).toBe('Castle');
    expect(chapterAt(chapters, 2400)?.title).toBe('Voyage');
    expect(chapterAt([], 100)).toBeNull();
  });

  it('clamps hover bubble inside track bounds', () => {
    expect(clampBubbleX(10, 800, 120, 8)).toBe(68);
    expect(clampBubbleX(795, 800, 120, 8)).toBe(732);
    expect(clampBubbleX(400, 800, 120, 8)).toBe(400);
  });
});

describe('timing, speed, delay and subtitle cycling', () => {
  it('formats remaining time and end clock', () => {
    const base = new Date(2026, 0, 1, 20, 0, 0).getTime();
    expect(formatRemaining(600, 4200, 1, base)).toBe('-1:00:00 · Ends at 21:00');
    expect(formatRemaining(600, 4200, 2, base)).toBe('-1:00:00 · Ends at 20:30');
  });

  it('steps playback speed within bounds', () => {
    expect(stepSpeed(1, 1)).toBe(1.25);
    expect(stepSpeed(1, -1)).toBe(0.75);
    expect(stepSpeed(2, 1)).toBe(2);
    expect(stepSpeed(0.5, -1)).toBe(0.5);
    expect(formatSpeed(1.25)).toBe('1.25x');
    expect(formatSpeed(1)).toBe('1x');
    expect([formatDelay(0), formatDelay(250), formatDelay(-50)]).toEqual(['0 ms', '+250 ms', '-50 ms']);
  });

  it('cycles subtitle tracks including Off', () => {
    const tracks = [
      makeTrack({ id: 1, kind: 'audio', lang: 'en' }),
      makeTrack({ id: 10, kind: 'sub', lang: 'en' }),
      makeTrack({ id: 11, kind: 'sub', lang: 'es' }),
    ];
    expect(cycleSubtitleTrack(tracks, null, 1)?.id).toBe(10);
    expect(cycleSubtitleTrack(tracks, 10, 1)?.id).toBe(11);
    expect(cycleSubtitleTrack(tracks, 11, 1)).toBeNull();
    expect(cycleSubtitleTrack(tracks, null, -1)?.id).toBe(11);
    expect(cycleSubtitleTrack(tracks, 10, -1)).toBeNull();
  });
});

describe('stats rows', () => {
  it('builds rows and skips empty values', () => {
    const full: PlayerStats = {
      videoCodec: 'hevc',
      hwdec: 'd3d11va',
      width: 3840,
      height: 2160,
      fps: 23.976,
      droppedFrames: 2,
      audioCodec: 'eac3',
      audioChannels: '5.1',
      videoBitrate: 18_400_000,
      cacheSeconds: 12.4,
      hdr: 'pq / bt.2020',
      torrent: { speed: 4_800_000, peers: 34 },
    };
    expect(buildStatsRows(full)).toEqual([
      { label: 'Codec', value: 'HEVC' },
      { label: 'Decoder', value: 'Hardware (d3d11va)' },
      { label: 'Size', value: '3840×2160' },
      { label: 'FPS', value: '23.98' },
      { label: 'Dropped', value: '2' },
      { label: 'HDR', value: 'pq / bt.2020' },
      { label: 'Bitrate', value: '18.4 Mbps' },
      { label: 'Buffer', value: '12.4 s' },
      { label: 'Torrent speed', value: '4.8 MB/s' },
      { label: 'Peers', value: '34' },
    ]);

    const minimal: PlayerStats = {
      videoCodec: 'h264',
      hwdec: null,
      width: 1920,
      height: 1080,
      fps: null,
      droppedFrames: 0,
      audioCodec: null,
      audioChannels: null,
      videoBitrate: null,
      cacheSeconds: null,
      hdr: null,
      torrent: null,
    };
    expect(buildStatsRows(minimal)).toEqual([
      { label: 'Codec', value: 'H.264' },
      { label: 'Decoder', value: 'Software' },
      { label: 'Size', value: '1920×1080' },
      { label: 'Dropped', value: '0' },
    ]);
    expect(buildStatsRows(null)).toEqual([]);
  });
});
