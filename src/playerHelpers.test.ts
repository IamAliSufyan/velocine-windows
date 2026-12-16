import { describe, expect, it } from 'vitest';
import type { AddonSubtitle, Chapter, PlayerStats, StreamItem, Track, Video } from './api';
import {
  buildStatsRows,
  chapterAt,
  segmentAt,
  skipSegments,
  subtitlePositionForControls,
  clampBubbleX,
  cleanAudioCodec,
  cleanSubtitleCodec,
  cleanVideoCodec,
  cycleSubtitleTrack,
  episodeBefore,
  episodesInSeason,
  formatAudioTrack,
  formatDelay,
  formatEpisodeDisplayName,
  formatEpisodeShort,
  formatRemaining,
  formatSpeed,
  formatSubtitleTrack,
  groupAddonSubtitles,
  hoverBucket,
  isSameSource,
  isTextInput,
  languageChoices,
  languageName,
  languagesFromSource,
  matchEpisodeSource,
  normalizeSkipStep,
  playerEpisodeSubtitle,
  previousAction,
  qualityPrefFromSource,
  shouldAutoAdvance,
  sortSeasons,
  stepSpeed,
  upNextSecondsLeft,
  DEFAULT_SETTINGS,
  keptSettings,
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
    expect(stepSpeed(2, 1)).toBe(2.5);
    expect(stepSpeed(4, 1)).toBe(4);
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
      hdr: 'HDR10, shown in HDR',
      torrent: { speed: 4_800_000, peers: 34 },
    };
    expect(buildStatsRows(full)).toEqual([
      { label: 'Codec', value: 'HEVC' },
      { label: 'Decoder', value: 'Hardware (d3d11va)' },
      { label: 'Size', value: '3840×2160' },
      { label: 'FPS', value: '23.98' },
      { label: 'Dropped', value: '2' },
      { label: 'HDR', value: 'HDR10, shown in HDR' },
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

function makeSource(
  overrides: Omit<Partial<StreamItem>, 'facts'> & { facts?: Partial<StreamItem['facts']> } = {},
): StreamItem {
  const { facts, ...rest } = overrides;
  return {
    name: '1080p HEVC',
    title: 'Sample.S01E01.1080p.mkv',
    url: 'https://example.invalid/stream.mp4',
    addonName: 'Mock Source 1',
    ...rest,
    facts: {
      lines: ['Sample 1080p'],
      chips: [],
      quality: 3,
      resolution: '1080p',
      hdr: false,
      dv: false,
      hevc: true,
      atmos: false,
      channels: '5.1',
      sizeGb: 3.2,
      seeders: 120,
      heavy: false,
      ...facts,
    },
  };
}

function makeVideo(season: number, episode: number, title: string | null = `Episode ${episode}`): Video {
  return {
    id: `show:${season}:${episode}`,
    season,
    episode,
    title,
    released: '2024-01-01',
    overview: null,
    thumbnail: null,
  };
}

describe('source identity and episode source matching', () => {
  it('identifies matching sources by infoHash/fileIdx or url and addon', () => {
    const t1 = makeSource({ url: null, infoHash: 'ABC123', fileIdx: 2, addonName: 'A' });
    const t2 = makeSource({ url: null, infoHash: 'abc123', fileIdx: 2, addonName: 'A' });
    const t3 = makeSource({ url: null, infoHash: 'abc123', fileIdx: 3, addonName: 'A' });
    const t4 = makeSource({ url: null, infoHash: 'abc123', fileIdx: 2, addonName: 'B' });
    expect(isSameSource(t1, t2)).toBe(true);
    expect(isSameSource(t1, t3)).toBe(false);
    expect(isSameSource(t1, t4)).toBe(false);

    const h1 = makeSource({ url: 'https://example.invalid/1.mp4', addonName: 'A' });
    const h2 = makeSource({ url: 'https://example.invalid/1.mp4', addonName: 'A' });
    const h3 = makeSource({ url: 'https://example.invalid/2.mp4', addonName: 'A' });
    expect(isSameSource(h1, h2)).toBe(true);
    expect(isSameSource(h1, h3)).toBe(false);
    expect(isSameSource(h1, t1)).toBe(false);
  });

  it('extracts quality and language preferences from a playing source', () => {
    const s = makeSource({ name: '2160p 🇬🇧 🇫🇷', facts: { quality: 4 } });
    expect(qualityPrefFromSource(s)).toBe('4k');
    expect(languagesFromSource(s)).toEqual(['English', 'French']);
  });

  it('matches episode sources with pickBest and rejects poor fits', () => {
    const playing = makeSource({ bingeGroup: 'group-1080', facts: { quality: 3, heavy: false } });
    const bingeMatch = makeSource({
      url: 'https://example.invalid/ep2-binge.mp4',
      bingeGroup: 'group-1080',
      facts: { quality: 3, seeders: 40 },
    });
    const other1080 = makeSource({
      url: 'https://example.invalid/ep2-other.mp4',
      bingeGroup: 'other',
      facts: { quality: 3, seeders: 900 },
    });
    expect(matchEpisodeSource(playing, [other1080, bingeMatch])).toBe(bingeMatch);

    // Without bingeGroup, picks closest quality via pickBest.
    const plainPlaying = makeSource({ bingeGroup: null, facts: { quality: 3, heavy: false } });
    const ep720 = makeSource({ url: 'https://example.invalid/720.mp4', facts: { quality: 2, seeders: 200 } });
    expect(matchEpisodeSource(plainPlaying, [ep720, other1080])).toBe(other1080);
    expect(matchEpisodeSource(plainPlaying, [ep720])).toBe(ep720);

    // Rejects heavy-only candidate when playing source was not heavy.
    const heavyOnly = makeSource({ url: 'https://example.invalid/heavy.mp4', facts: { quality: 3, heavy: true } });
    expect(matchEpisodeSource(plainPlaying, [heavyOnly])).toBeNull();

    // Rejects 0-seeder torrent-only candidate.
    const deadTorrent = makeSource({
      url: null,
      infoHash: 'dead00',
      facts: { quality: 3, seeders: 0, heavy: false },
    });
    expect(matchEpisodeSource(plainPlaying, [deadTorrent])).toBeNull();

    // Rejects large quality tier jump (> 1 step).
    const playing4k = makeSource({ facts: { quality: 4, heavy: false } });
    const sdOnly = makeSource({ url: 'https://example.invalid/sd.mp4', facts: { quality: 1, seeders: 100 } });
    expect(matchEpisodeSource(playing4k, [sdOnly])).toBeNull();
    expect(matchEpisodeSource(playing4k, [])).toBeNull();
  });
});

describe('episodes ordering, previous, up next, hover buckets and text input guard', () => {
  const videos: Video[] = [
    makeVideo(2, 2, 'S2 Second'),
    makeVideo(0, 1, 'Special'),
    makeVideo(1, 2, 'Second'),
    makeVideo(1, 1, 'First'),
    makeVideo(2, 1, 'S2 First'),
  ];

  it('sorts seasons with specials last and filters season episodes', () => {
    expect(sortSeasons(videos)).toEqual([1, 2, 0]);
    expect(episodesInSeason(videos, 1).map((v) => v.episode)).toEqual([1, 2]);
  });

  it('finds the previous regular episode across season boundaries', () => {
    expect(episodeBefore(videos, 'show:1:1')).toBeNull();
    expect(episodeBefore(videos, 'show:1:2')?.id).toBe('show:1:1');
    expect(episodeBefore(videos, 'show:2:1')?.id).toBe('show:1:2');
    expect(episodeBefore(videos, 'show:2:2')?.id).toBe('show:2:1');
    expect(episodeBefore(videos, 'show:0:1')).toBeNull();
  });

  it('formats episode labels cleanly without em dashes', () => {
    expect(formatEpisodeDisplayName('Test Series 1', makeVideo(1, 4, 'North Pier'))).toBe(
      'Test Series 1 · S1 E4 North Pier',
    );
    expect(formatEpisodeDisplayName('Test Series 1', makeVideo(1, 4, null))).toBe('Test Series 1 · S1 E4');
    expect(formatEpisodeShort(makeVideo(1, 4, 'North Pier'))).toBe('S1 E4 · North Pier');
    expect(formatEpisodeShort(makeVideo(1, 4, ''))).toBe('S1 E4');
  });

  it('computes Up Next countdown window and auto-advance rules', () => {
    expect(upNextSecondsLeft(280, 300)).toBeNull(); // exactly 5 min: not over 5 min
    expect(upNextSecondsLeft(2669, 2700)).toBeNull(); // 31 s left: not yet
    expect(upNextSecondsLeft(2670, 2700)).toBe(30);
    expect(upNextSecondsLeft(2685.2, 2700)).toBe(15);
    expect(upNextSecondsLeft(2700, 2700)).toBe(0);
    expect(upNextSecondsLeft(2600, 2700)).toBeNull(); // sought back

    expect(shouldAutoAdvance({ hasUpNext: true, refused: false, autoNext: true, duration: 2700 })).toBe(true);
    expect(shouldAutoAdvance({ hasUpNext: true, refused: true, autoNext: true, duration: 2700 })).toBe(false);
    expect(shouldAutoAdvance({ hasUpNext: true, refused: false, autoNext: false, duration: 2700 })).toBe(false);
    expect(shouldAutoAdvance({ hasUpNext: true, refused: false, autoNext: true, duration: 300 })).toBe(false);
    expect(shouldAutoAdvance({ hasUpNext: false, refused: false, autoNext: true, duration: 2700 })).toBe(false);
  });

  it('buckets hover timestamps in 10 s steps and chooses previous action', () => {
    expect(hoverBucket(0)).toBe(0);
    expect(hoverBucket(9.9)).toBe(0);
    expect(hoverBucket(10)).toBe(10);
    expect(hoverBucket(147.6, 2700)).toBe(140);
    expect(hoverBucket(2800, 2700)).toBe(2700);
    expect(hoverBucket(-5)).toBe(0);

    expect(previousAction(10)).toBe('previous');
    expect(previousAction(10.1)).toBe('restart');
    expect(previousAction(45)).toBe('restart');
  });

  it('detects focused text inputs while ignoring sliders and buttons', () => {
    expect(isTextInput({ tagName: 'INPUT', type: 'search' })).toBe(true);
    expect(isTextInput({ tagName: 'INPUT', type: 'text' })).toBe(true);
    expect(isTextInput({ tagName: 'TEXTAREA' })).toBe(true);
    expect(isTextInput({ tagName: 'DIV', isContentEditable: true })).toBe(true);
    expect(isTextInput({ tagName: 'INPUT', type: 'range' })).toBe(false);
    expect(isTextInput({ tagName: 'BUTTON' })).toBe(false);
    expect(isTextInput(null)).toBe(false);
  });
});

describe('settings in the next video', () => {
  it('sends only what differs from a fresh player', () => {
    expect(keptSettings(DEFAULT_SETTINGS)).toEqual([]);
    expect(keptSettings({ ...DEFAULT_SETTINGS, subtitleSize: 150, subtitleDelay: 500, nightMode: true, fit: 'fill' })).toEqual([
      { kind: 'subtitleSize', value: 1.5 },
      { kind: 'nightMode', value: true },
      { kind: 'fit', value: 'fill' },
    ]);
  });
});

describe('normalizeSkipStep', () => {
  it('keeps the offered steps and falls back to 10', () => {
    expect(normalizeSkipStep('30')).toBe(30);
    expect(normalizeSkipStep(undefined)).toBe(10);
    expect(normalizeSkipStep('7')).toBe(10);
  });
});

describe('skipping the intro', () => {
  it('uses the file\'s chapters first and the online times for the rest', () => {
    const chapters = [{ title: 'Intro', time: 30 }, { title: 'Castle', time: 90 }];
    const found = skipSegments(chapters, 1200, [
      { kind: 'intro', start: 5, end: 50 },
      { kind: 'outro', start: 1100, end: 1300 },
    ]);
    expect(found).toEqual([{ kind: 'intro', start: 30, end: 90 }, { kind: 'outro', start: 1100, end: 1200 }]);
    expect(segmentAt(found, 29)).toBeNull();
    expect(segmentAt(found, 30)?.kind).toBe('intro');
    expect(segmentAt(found, 89)).toBeNull();
  });
  it('leaves a long first chapter called Intro alone', () => {
    expect(skipSegments([{ title: 'Intro', time: 0 }, { title: 'Two', time: 900 }], 1800, [])).toEqual([]);
  });
});

describe('subtitlePositionForControls', () => {
  it('uses the chosen height while controls are hidden', () => {
    expect(subtitlePositionForControls(100, false, 700, 800)).toBe(100);
  });

  it('raises bottom subtitles above visible controls at 0%', () => {
    expect(subtitlePositionForControls(100, true, 700, 800)).toBe(87.5);
  });

  it('leaves a chosen height already above the controls unchanged', () => {
    expect(subtitlePositionForControls(80, true, 700, 800)).toBe(80);
  });

  it('clamps controls to the top in a tiny window', () => {
    expect(subtitlePositionForControls(100, true, 0, 120)).toBe(0);
  });

  it('uses measured fullscreen geometry', () => {
    expect(subtitlePositionForControls(100, true, 980, 1080)).toBeCloseTo(90.74);
  });
});

describe('languageChoices', () => {
  it('returns nothing when there is only one possible choice', () => {
    const audio = [makeTrack({ id: 1, kind: 'audio', lang: 'en', selected: true })];
    expect(languageChoices(audio, [], null)).toEqual([]);
    expect(languageChoices([], [], null)).toEqual([]);
  });

  it('builds two choices for one audio track with subtitles', () => {
    const audio = [makeTrack({ id: 1, kind: 'audio', lang: 'eng', selected: true })];
    const subs = [makeTrack({ id: 10, kind: 'sub', lang: 'en' })];
    expect(languageChoices(audio, subs, null)).toEqual([
      { key: '1:off', label: 'English', audioId: 1, subId: null },
      { key: '1:10', label: 'English + subtitles', audioId: 1, subId: 10 },
    ]);
  });

  it('builds two choices for two audio languages with no subtitles', () => {
    const audio = [
      makeTrack({ id: 1, kind: 'audio', lang: 'en', selected: true }),
      makeTrack({ id: 2, kind: 'audio', lang: 'de' }),
    ];
    expect(languageChoices(audio, [], null)).toEqual([
      { key: '1:off', label: 'English', audioId: 1, subId: null },
      { key: '2:off', label: 'German', audioId: 2, subId: null },
    ]);
  });

  it('names an other-language subtitle and respects selected and remembered subtitles', () => {
    const audio = [makeTrack({ id: 1, kind: 'audio', lang: 'en', selected: true })];
    const subs = [
      makeTrack({ id: 10, kind: 'sub', lang: 'ur' }),
      makeTrack({ id: 11, kind: 'sub', lang: 'en' }),
    ];
    // Picks same-language subtitle by default when none is selected or remembered.
    expect(languageChoices(audio, subs, null)[1]).toEqual({
      key: '1:11',
      label: 'English + subtitles',
      audioId: 1,
      subId: 11,
    });
    // Remembered subtitle wins over same-language default.
    expect(languageChoices(audio, subs, 10)[1]).toEqual({
      key: '1:10',
      label: 'English + Urdu subtitles',
      audioId: 1,
      subId: 10,
    });
    // Selected subtitle wins over remembered.
    const selectedUrdu = [
      makeTrack({ id: 10, kind: 'sub', lang: 'ur', selected: true }),
      makeTrack({ id: 11, kind: 'sub', lang: 'en' }),
    ];
    expect(languageChoices(audio, selectedUrdu, 11)[1]).toEqual({
      key: '1:10',
      label: 'English + Urdu subtitles',
      audioId: 1,
      subId: 10,
    });
    // Falls back to the first subtitle when none matches the audio language.
    expect(languageChoices(audio, [makeTrack({ id: 10, kind: 'sub', lang: 'ur' })], null)[1]).toEqual({
      key: '1:10',
      label: 'English + Urdu subtitles',
      audioId: 1,
      subId: 10,
    });
  });

  it('uses Original for untagged tracks and always includes a third selected audio language in track order', () => {
    const untagged = [makeTrack({ id: 1, kind: 'audio', lang: null, selected: true })];
    const untaggedSub = [makeTrack({ id: 10, kind: 'sub', lang: null })];
    expect(languageChoices(untagged, untaggedSub, null)).toEqual([
      { key: '1:off', label: 'Original', audioId: 1, subId: null },
      { key: '1:10', label: 'Original + subtitles', audioId: 1, subId: 10 },
    ]);

    const three = [
      makeTrack({ id: 1, kind: 'audio', lang: 'en' }),
      makeTrack({ id: 2, kind: 'audio', lang: 'fr' }),
      makeTrack({ id: 3, kind: 'audio', lang: 'de', selected: true }),
    ];
    expect(languageChoices(three, [], null).map((c) => c.label)).toEqual(['English', 'German']);
  });

  it('keeps the exact same button order after selecting each choice', () => {
    const baseAudio = [
      makeTrack({ id: 1, kind: 'audio', lang: 'en', selected: true }),
      makeTrack({ id: 2, kind: 'audio', lang: 'de', selected: false }),
    ];
    const baseSubs = [
      makeTrack({ id: 10, kind: 'sub', lang: 'en', selected: false }),
      makeTrack({ id: 11, kind: 'sub', lang: 'ur', selected: false }),
    ];
    const initial = languageChoices(baseAudio, baseSubs, null);
    expect(initial.map((c) => c.label)).toEqual(['English', 'English + subtitles', 'German']);

    let remembered: number | null = null;
    for (const choice of initial) {
      if (choice.subId !== null) remembered = choice.subId;
      const nextAudio = baseAudio.map((t) => ({ ...t, selected: t.id === choice.audioId }));
      const nextSubs = baseSubs.map((t) => ({ ...t, selected: t.id === choice.subId }));
      const after = languageChoices(nextAudio, nextSubs, remembered);
      expect(after).toEqual(initial);
    }
  });
});

describe('playerEpisodeSubtitle', () => {
  it('formats S1 E3 · Title from detail or falls back to display name', () => {
    expect(playerEpisodeSubtitle('Hollow Road', 'Hollow Road · S1 E3 The Long Way Home', 'tt1:1:3', makeVideo(1, 3, 'The Long Way Home'))).toBe(
      'S1 E3 · The Long Way Home',
    );
    expect(playerEpisodeSubtitle('Hollow Road', 'Hollow Road · S1 E3 The Long Way Home', 'tt1:1:3', null)).toBe(
      'S1 E3 · The Long Way Home',
    );
    expect(playerEpisodeSubtitle('Hollow Road', 'Hollow Road · S1 E3', 'tt1:1:3', null)).toBe('S1 E3');
  });
});
