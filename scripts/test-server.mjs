// Local stand-in for Stremio's HTTPS endpoints and the 127.0.0.1 streaming server, for automated checks.
// Usage: node test-server.mjs <pfx file> <pfx password> [https port=443] [http port=11470]
import { randomBytes } from 'node:crypto';
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { basename, join, resolve } from 'node:path';
import { deflateSync } from 'node:zlib';

// Node's test runner discovers test-*.mjs; exit cleanly when run by `node --test scripts/` without CLI args.
if (process.env.NODE_TEST_CONTEXT && process.argv.length <= 2) process.exit(0);

const [pfxPath, pfxPass, httpsArg, httpArg] = process.argv.slice(2);
if (!pfxPath || pfxPass === undefined) {
  console.error('Usage: node test-server.mjs <pfx file> <pfx password> [https port=443] [http port=11470]');
  process.exit(2);
}

const httpsPort = Number(httpsArg ?? 443);
const httpPort = Number(httpArg ?? 11470);
const media = (name) => {
  const file = resolve(import.meta.dirname, 'media', name);
  return { name, file, size: statSync(file).size, type: name.endsWith('.mkv') ? 'video/x-matroska' : 'video/mp4' };
};
const pattern = media('test-pattern.mp4');
// 330 s with two sound tracks, two subtitle tracks and three chapters.
const tracks = media('test-tracks.mkv');
const SHOWCASE_MODE = process.env.SHOWCASE_MODE === '1' || process.env.SHOWCASE_MODE === 'true';
const SHOWCASE_POSTERS_DIR = process.env.SHOWCASE_POSTERS_DIR ? resolve(process.env.SHOWCASE_POSTERS_DIR) : null;
const SHOWCASE_CLIP = process.env.SHOWCASE_CLIP ? resolve(process.env.SHOWCASE_CLIP) : null;
const SHOWCASE_IDS = ['tt0063350', 'tt0017925', 'tt0013442'];

function detectImageType(buf) {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  if (buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === 'GIF8') return 'image/gif';
  return 'image/jpeg';
}

const showcasePosters = new Map();
let showcaseVideo = null;
if (SHOWCASE_MODE) {
  if (!SHOWCASE_POSTERS_DIR || !existsSync(SHOWCASE_POSTERS_DIR)) {
    throw new Error(`SHOWCASE_POSTERS_DIR is required in SHOWCASE_MODE (got ${SHOWCASE_POSTERS_DIR ?? 'unset'})`);
  }
  for (const id of SHOWCASE_IDS) {
    const candidate = [join(SHOWCASE_POSTERS_DIR, id), join(SHOWCASE_POSTERS_DIR, `${id}.img`), join(SHOWCASE_POSTERS_DIR, `${id}.jpg`)].find((p) => existsSync(p));
    if (!candidate) throw new Error(`Missing downloaded poster for ${id} in ${SHOWCASE_POSTERS_DIR}`);
    const data = readFileSync(candidate);
    if (data.length === 0) throw new Error(`Downloaded poster for ${id} is empty (${candidate})`);
    showcasePosters.set(id, { data, type: detectImageType(data) });
  }
  if (!SHOWCASE_CLIP || !existsSync(SHOWCASE_CLIP)) {
    throw new Error(`SHOWCASE_CLIP is required in SHOWCASE_MODE (got ${SHOWCASE_CLIP ?? 'unset'})`);
  }
  showcaseVideo = {
    name: basename(SHOWCASE_CLIP),
    file: SHOWCASE_CLIP,
    size: statSync(SHOWCASE_CLIP).size,
    type: 'video/mp4',
  };
}

let slow = false; // POST /test/slow?on=1: videos arrive at 20 KB/s (or custom bps when ?bps=N is given)
let slowRateBps = 0;
const TV_LENGTH = 330_000;
const tv = { state: 0, source: null, paused: false, volume: 1, base: 0, since: 0, length: 0 };
const tvLog = [];

function tvStatus() {
  let time = tv.base;
  if (tv.state === 3) {
    time += Date.now() - tv.since;
    if (tv.length > 0 && time >= tv.length) {
      time = tv.length;
      tv.base = tv.length;
      tv.state = 6;
      tv.paused = false;
    }
  }
  return { time: Math.round(time), length: tv.length, paused: tv.paused, state: tv.state, volume: tv.volume, source: tv.source };
}

function tvCommand(body) {
  tvLog.push(body);
  const now = tvStatus();
  tv.base = now.time;
  tv.since = Date.now();
  if (body?.stop === true) {
    tv.state = 5;
    tv.source = null;
    tv.paused = false;
    tv.base = 0;
    return tvStatus();
  }
  if (body && typeof body.source === 'string') {
    tv.source = body.source;
    tv.length = TV_LENGTH;
    tv.base = Math.max(0, Math.min(TV_LENGTH, Number(body.time) || 0));
    tv.since = Date.now();
    tv.paused = false;
    tv.state = tv.base >= TV_LENGTH ? 6 : 3;
    return tvStatus();
  }
  if (typeof body?.time === 'number') {
    const max = tv.length || TV_LENGTH;
    tv.base = Math.max(0, Math.min(max, body.time));
    tv.since = Date.now();
    if (tv.length > 0 && tv.base >= tv.length) tv.state = 6;
    else if (tv.state === 6) tv.state = tv.paused ? 4 : 3;
  }
  if (typeof body?.paused === 'boolean') {
    tv.paused = body.paused;
    if (tv.state === 3 || tv.state === 4) {
      tv.state = body.paused ? 4 : 3;
      tv.since = Date.now();
    }
  }
  if (typeof body?.volume === 'number') {
    tv.volume = Math.max(0, Math.min(1, body.volume));
  }
  return tvStatus();
}

const httpsOrigin = (host) => (httpsPort === 443 ? `https://${host}` : `https://${host}:${httpsPort}`);
const CINEMETA = httpsOrigin('v3-cinemeta.strem.io');
const LINK = httpsOrigin('link.stremio.com');
const METAHUB = httpsOrigin('images.metahub.space');
const STREAM_BASE = `http://127.0.0.1:${httpPort}`;

const GENRES = [
  'Action', 'Adventure', 'Comedy', 'Documentary', 'Drama', 'Fantasy',
  'History', 'Horror', 'Mystery', 'Romance', 'Sci-Fi', 'Thriller',
];
const PAGE_SIZE = 50;
const DAY_MS = 86_400_000;

const PUBLIC_FILMS = [
  ['tt0013442', 'Nosferatu', '1922', '7.9', '94 min', ['Horror', 'Fantasy'], ['Max Schreck', 'Gustav von Wangenheim', 'Greta Schroder'], 'A real estate agent travels to a remote castle in the Carpathian Mountains.'],
  ['tt0000001', 'Carmencita', '1894', '5.7', '1 min', ['Documentary'], ['Carmencita'], 'A dancer performs before an early motion picture camera.'],
  ['tt0017136', 'Metropolis', '1927', '8.3', '153 min', ['Sci-Fi', 'Drama'], ['Brigitte Helm', 'Alfred Abel', 'Gustav Frohlich'], 'In a futuristic city divided by class, the founder son discovers the workers below.'],
  ['tt0017925', 'The General', '1926', '8.1', '78 min', ['Comedy', 'Action', 'Adventure'], ['Buster Keaton', 'Marion Mack'], 'An engineer pursues his stolen locomotive across enemy lines.'],
  ['tt0010323', 'The Cabinet of Dr. Caligari', '1920', '8.0', '76 min', ['Horror', 'Mystery', 'Thriller'], ['Werner Krauss', 'Conrad Veidt', 'Lil Dagover'], 'A carnival hypnotist uses a sleepwalker to commit crimes in a small town.'],
  ['tt0000417', 'A Trip to the Moon', '1902', '8.1', '13 min', ['Sci-Fi', 'Adventure', 'Fantasy'], ['Georges Melies', 'Victor Andre'], 'A group of astronomers builds a capsule and launches themselves to the Moon.'],
  ['tt0015864', 'The Gold Rush', '1925', '8.1', '95 min', ['Comedy', 'Adventure', 'Drama'], ['Charlie Chaplin', 'Mack Swain', 'Georgia Hale'], 'A lone prospector heads to the Klondike in search of fortune.'],
  ['tt0014429', 'Safety Last!', '1923', '8.1', '74 min', ['Comedy', 'Action', 'Thriller'], ['Harold Lloyd', 'Mildred Davis'], 'A store clerk ends up scaling the outside of a tall city building.'],
  ['tt0015648', 'Battleship Potemkin', '1925', '7.9', '75 min', ['Drama', 'History'], ['Aleksandr Antonov', 'Vladimir Barsky'], 'Sailors aboard a naval ship revolt against harsh conditions at sea.'],
  ['tt0012349', 'The Kid', '1921', '8.2', '68 min', ['Comedy', 'Drama'], ['Charlie Chaplin', 'Jackie Coogan'], 'A tramp takes in an abandoned child and raises him as his own.'],
  ['tt0019254', 'The Passion of Joan of Arc', '1928', '8.1', '114 min', ['Drama', 'History'], ['Renee Jeanne Falconetti', 'Eugene Silvain'], 'The trial of Joan of Arc unfolds in close-up questioning.'],
  ['tt0063350', 'Night of the Living Dead', '1968', '7.8', '96 min', ['Horror', 'Thriller'], ['Duane Jones', 'Judith ODea'], 'Strangers shelter in a rural farmhouse as the dead rise outside.'],
  ['tt0056923', 'Charade', '1963', '7.9', '113 min', ['Comedy', 'Mystery', 'Thriller'], ['Cary Grant', 'Audrey Hepburn'], 'A woman in Paris is pursued by several men looking for a missing fortune.'],
  ['tt0032599', 'His Girl Friday', '1940', '7.8', '92 min', ['Comedy', 'Drama', 'Romance'], ['Cary Grant', 'Rosalind Russell'], 'A newspaper editor tries to keep his star reporter from leaving the paper.'],
  ['tt0016220', 'The Phantom of the Opera', '1925', '7.5', '93 min', ['Horror', 'Drama'], ['Lon Chaney', 'Mary Philbin'], 'A mysterious figure haunts the cellars beneath the Paris Opera House.'],
  ['tt0015324', 'Sherlock Jr.', '1924', '8.2', '45 min', ['Comedy', 'Action', 'Romance'], ['Buster Keaton', 'Kathryn McGuire'], 'A film projectionist dreams of stepping inside the movie to solve a theft.'],
];

const SHOWCASE_FILMS = [
  ['tt0063350', 'Night of the Living Dead', '1968', '7.8', '96 min', ['Horror', 'Thriller'], ['Duane Jones', "Judith O'Dea", 'Karl Hardman', 'Marilyn Eastman'], 'Strangers shelter in a rural farmhouse as the dead rise outside.'],
  ['tt0017925', 'The General', '1926', '8.1', '78 min', ['Comedy', 'Action', 'Adventure'], ['Buster Keaton', 'Marion Mack'], 'An engineer pursues his stolen locomotive across enemy lines.'],
  ['tt0013442', 'Nosferatu', '1922', '7.9', '94 min', ['Horror', 'Fantasy'], ['Max Schreck', 'Gustav von Wangenheim', 'Greta Schröder'], 'A real estate agent travels to a remote castle in the Carpathian Mountains.'],
];

const movies = [];
const movieById = new Map();

for (const [id, name, releaseInfo, imdbRating, runtime, genres, cast, description] of SHOWCASE_MODE ? SHOWCASE_FILMS : PUBLIC_FILMS) {
  const m = {
    id,
    type: 'movie',
    name,
    poster: SHOWCASE_MODE ? `${METAHUB}/poster/medium/${id}/img` : `${CINEMETA}/img/poster/${id}.svg`,
    background: SHOWCASE_MODE ? `${METAHUB}/poster/medium/${id}/img` : `${CINEMETA}/img/backdrop/${id}.svg`,
    description,
    releaseInfo,
    imdbRating,
    runtime,
    genres,
    cast,
  };
  movies.push(m);
  movieById.set(id, m);
}

if (!SHOWCASE_MODE) {
  for (let n = PUBLIC_FILMS.length + 1; n <= 120; n++) {
    const id = `tt900${String(n).padStart(4, '0')}`;
    const g1 = GENRES[(n - 1) % GENRES.length];
    const g2 = GENRES[(n + 3) % GENRES.length];
    const m = {
      id,
      type: 'movie',
      name: `Test Film ${n}`,
      poster: `${CINEMETA}/img/poster/${id}.svg`,
      background: `${CINEMETA}/img/backdrop/${id}.svg`,
      description: `Synthetic test film number ${n} for catalog paging and filtering.`,
      releaseInfo: String(1920 + (n % 80)),
      imdbRating: (6.0 + ((n * 7) % 30) / 10).toFixed(1),
      runtime: `${80 + (n % 45)} min`,
      genres: g1 === g2 ? [g1] : [g1, g2],
      cast: [`Test Actor ${n}`, `Test Performer ${n + 1}`],
    };
    movies.push(m);
    movieById.set(id, m);
  }
}

function makeEpisodes(seriesId, seasons, perSeason) {
  const start = Date.UTC(2020, 0, 5);
  const videos = [];
  let seq = 0;
  for (let s = 1; s <= seasons; s++) {
    for (let e = 1; e <= perSeason; e++) {
      seq++;
      const id = `${seriesId}:${s}:${e}`;
      videos.push({
        id,
        title: `Episode ${e}`,
        season: s,
        episode: e,
        released: new Date(start + seq * 7 * DAY_MS).toISOString(),
        overview: `Season ${s}, episode ${e} of ${seriesId}.`,
        thumbnail: `${CINEMETA}/img/thumb/${seriesId}-${s}-${e}.svg`,
      });
    }
  }
  return videos;
}

const series = [];
const seriesById = new Map();
const episodeIds = new Set();

if (!SHOWCASE_MODE) {
  for (let n = 1; n <= 12; n++) {
    const id = `tt990${String(n).padStart(4, '0')}`;
    const isMain = n === 1;
    const videos = makeEpisodes(id, isMain ? 3 : 1, isMain ? 8 : 4);
    for (const v of videos) episodeIds.add(v.id);
    const g1 = isMain ? 'Drama' : GENRES[(n + 2) % GENRES.length];
    const g2 = isMain ? 'Mystery' : GENRES[(n + 6) % GENRES.length];
    const s = {
      id,
      type: 'series',
      name: `Test Series ${n}`,
      poster: `${CINEMETA}/img/poster/${id}.svg`,
      background: `${CINEMETA}/img/backdrop/${id}.svg`,
      description: isMain
        ? 'A three-season test series with twenty-four episodes.'
        : `Synthetic test series number ${n}.`,
      releaseInfo: isMain ? '2020-2022' : `${2018 + (n % 5)}`,
      imdbRating: isMain ? '8.4' : (6.5 + (n % 20) / 10).toFixed(1),
      runtime: '45 min',
      genres: g1 === g2 ? [g1] : [g1, g2],
      cast: [`Series Lead ${n}`, `Series Co-Star ${n}`],
      videos,
    };
    series.push(s);
    seriesById.set(id, s);
  }
}

// For the Calendar: dates around today. In no catalog, only in the library.
const today = Math.floor(Date.now() / DAY_MS) * DAY_MS;
function makeUpcoming(id, type, name, days) {
  const released = (day) => new Date(today + day * DAY_MS).toISOString();
  const meta = {
    ...(type === 'series' ? seriesById.get('tt9900002') : movieById.get('tt0010323')),
    id,
    type,
    name,
    poster: `${CINEMETA}/img/poster/${id}.svg`,
    background: `${CINEMETA}/img/backdrop/${id}.svg`,
    releaseInfo: type === 'series' ? '2026-' : '2027',
  };
  if (type === 'series') {
    meta.videos = makeEpisodes(id, 1, days.length).map((v, i) => ({ ...v, released: released(days[i]) }));
  } else {
    meta.released = released(days[0]);
  }
  (type === 'series' ? seriesById : movieById).set(id, meta);
  return makeLibraryItem(meta, { mtime: '2026-11-30T12:00:00.000Z' });
}

// Matches src-tauri/src/stremio/watched.rs (anchorId:anchorLen:base64(zlib(bits))).
function encodeWatched(ids, count) {
  const raw = Buffer.alloc(Math.ceil(ids.length / 8));
  for (let i = 0; i < count; i++) raw[i >> 3] |= 1 << (i & 7);
  const last = count - 1;
  return `${ids[last]}:${last + 1}:${deflateSync(raw).toString('base64')}`;
}

function makeLibraryItem(meta, opts = {}) {
  const mtime = opts.mtime ?? '2026-12-01T12:00:00.000Z';
  return {
    _id: meta.id,
    name: meta.name,
    type: meta.type,
    poster: meta.poster,
    posterShape: 'poster',
    removed: false,
    temp: false,
    _ctime: '2026-11-01T10:00:00.000Z',
    _mtime: mtime,
    state: {
      lastWatched: opts.lastWatched ?? null,
      timeWatched: opts.timeWatched ?? 0,
      timeOffset: opts.timeOffset ?? 0,
      overallTimeWatched: opts.overallTimeWatched ?? opts.timeWatched ?? 0,
      timesWatched: opts.timesWatched ?? 0,
      flaggedWatched: opts.flaggedWatched ?? 0,
      duration: opts.duration ?? 0,
      video_id: opts.videoId ?? null,
      watched: opts.watched ?? null,
      noNotif: false,
    },
    behaviorHints: {
      defaultVideoId: null,
      featuredVideoId: null,
      hasScheduledVideos: false,
    },
  };
}

const mainSeries = seriesById.get('tt9900001');
const initialLibrary = SHOWCASE_MODE
  ? [
      makeLibraryItem(movieById.get('tt0063350'), { mtime: '2026-12-12T18:00:00.000Z' }),
      makeLibraryItem(movieById.get('tt0017925'), { mtime: '2026-12-11T18:00:00.000Z' }),
      makeLibraryItem(movieById.get('tt0013442'), { mtime: '2026-12-10T18:00:00.000Z' }),
    ]
  : [
      makeLibraryItem(movieById.get('tt0013442'), {
        mtime: '2026-12-12T18:00:00.000Z',
        lastWatched: '2026-12-12T18:00:00.000Z',
        videoId: 'tt0013442',
        timeOffset: 1_800_000,
        duration: 5_640_000,
        timeWatched: 1_800_000,
      }),
      makeLibraryItem(mainSeries, {
        mtime: '2026-12-11T20:00:00.000Z',
        lastWatched: '2026-12-11T20:00:00.000Z',
        videoId: 'tt9900001:1:4',
        timeOffset: 900_000,
        duration: 2_700_000,
        timeWatched: 900_000,
        overallTimeWatched: 9_000_000,
        watched: encodeWatched(mainSeries.videos.map((v) => v.id), 3),
      }),
      makeLibraryItem(movieById.get('tt0017136'), {
        mtime: '2026-12-10T19:30:00.000Z',
        lastWatched: '2026-12-10T19:30:00.000Z',
        videoId: 'tt0017136',
        timeOffset: 3_000_000,
        duration: 9_180_000,
        timeWatched: 3_000_000,
      }),
      makeLibraryItem(movieById.get('tt0000001'), {
        mtime: '2026-12-09T15:00:00.000Z',
        lastWatched: '2026-12-09T15:00:00.000Z',
        videoId: 'tt0000001',
        duration: 60_000,
        timesWatched: 1,
        flaggedWatched: 1,
      }),
      makeLibraryItem(movieById.get('tt0017925'), {
        mtime: '2026-12-08T14:00:00.000Z',
        lastWatched: '2026-12-08T14:00:00.000Z',
        videoId: 'tt0017925',
        duration: 4_680_000,
        timesWatched: 1,
        flaggedWatched: 1,
      }),
      makeLibraryItem(movieById.get('tt0010323'), { mtime: '2026-12-07T12:00:00.000Z' }),
      makeLibraryItem(movieById.get('tt0000417'), {
        mtime: '2026-12-06T12:00:00.000Z',
        lastWatched: '2026-12-06T12:00:00.000Z',
        videoId: 'tt0000417',
        duration: 780_000,
        timesWatched: 1,
        flaggedWatched: 1,
      }),
      makeLibraryItem(movieById.get('tt0015864'), { mtime: '2026-12-05T12:00:00.000Z' }),
      makeLibraryItem(movieById.get('tt0014429'), { mtime: '2026-12-04T12:00:00.000Z' }),
      makeLibraryItem(movieById.get('tt0015648'), { mtime: '2026-12-03T12:00:00.000Z' }),
      makeLibraryItem(movieById.get('tt0012349'), {
        mtime: '2026-12-02T12:00:00.000Z',
        lastWatched: '2026-12-02T12:00:00.000Z',
        videoId: 'tt0012349',
        duration: 4_080_000,
        timesWatched: 1,
        flaggedWatched: 1,
      }),
      makeLibraryItem(seriesById.get('tt9900002'), { mtime: '2026-12-01T12:00:00.000Z' }),
      makeUpcoming('tt9910001', 'series', 'Weekly Test Show', [-14, -7, 0, 7, 14]),
      makeUpcoming('tt9910002', 'series', 'Whole Season Test Show', [3, 3, 3, 3]),
      makeUpcoming('tt9910003', 'movie', 'Coming Test Film', [5]),
    ];

const library = new Map(initialLibrary.map((item) => [item._id, item]));
const changedLibrary = new Map();
const tokens = new Set();

const catalogManifest = SHOWCASE_MODE
  ? {
      id: 'org.velocine.showcase.catalog',
      version: '1.0.0',
      name: 'Public Domain',
      description: 'Public domain film catalog',
      types: ['movie'],
      idPrefixes: ['tt'],
      resources: ['catalog', 'meta'],
      catalogs: [
        {
          type: 'movie',
          id: 'top',
          name: 'Popular',
          extra: [{ name: 'search' }, { name: 'genre', options: GENRES }, { name: 'skip' }],
        },
      ],
    }
  : {
      id: 'org.velocine.test.catalog',
      version: '1.0.0',
      name: 'Test Catalog',
      description: 'Local test catalog for automated checks',
      types: ['movie', 'series'],
      idPrefixes: ['tt'],
      resources: ['catalog', 'meta'],
      catalogs: [
        {
          type: 'movie',
          id: 'top',
          name: 'Popular',
          extra: [{ name: 'search' }, { name: 'genre', options: GENRES }, { name: 'skip' }],
        },
        {
          type: 'series',
          id: 'top',
          name: 'Popular',
          extra: [{ name: 'search' }, { name: 'genre', options: GENRES }, { name: 'skip' }],
        },
      ],
    };

const sourceManifest = SHOWCASE_MODE
  ? {
      id: 'org.velocine.showcase.sources',
      version: '1.0.0',
      name: 'Public Domain',
      description: 'Direct public domain film streams',
      types: ['movie'],
      idPrefixes: ['tt'],
      resources: ['stream'],
      catalogs: [],
    }
  : {
      id: 'org.velocine.test.sources',
      version: '1.0.0',
      name: 'Test Sources',
      description: 'Local test stream sources for automated checks',
      types: ['movie', 'series'],
      idPrefixes: ['tt'],
      resources: ['stream', 'subtitles'],
      catalogs: [],
    };

const extraManifest = {
  id: 'org.velocine.test.extra',
  version: '1.0.0',
  name: 'Test Extra',
  description: 'Extra test addon for automated checks',
  types: ['movie'],
  resources: ['subtitles'],
  catalogs: [],
  behaviorHints: { configurable: true },
};

const personalManifest = {
  id: 'org.velocine.test.personal',
  version: '1.0.0',
  name: 'Test Personal',
  description: 'Configured test addon with personal settings',
  types: ['movie'],
  resources: ['stream'],
  catalogs: [],
  behaviorHints: { configurable: true },
};

let addonCollection = [
  { transportUrl: `${CINEMETA}/manifest.json`, manifest: catalogManifest, flags: { official: true, protected: true } },
  { transportUrl: `${CINEMETA}/sources/manifest.json`, manifest: sourceManifest, flags: { official: false, protected: false } },
];

const QUALITIES = ['2160p', '1080p', '720p', '480p'];
const TAGS = ['DV.HDR10.HEVC.Atmos.7.1', 'HDR.HEVC.5.1', 'BluRay.5.1', 'WEB-DL'];
const LANGS = ['\u{1F1EC}\u{1F1E7}', '\u{1F1FA}\u{1F1F8}', '\u{1F1E9}\u{1F1EA}', '\u{1F1EB}\u{1F1F7}'];

function makeSources(videoId) {
  const label = videoId.replaceAll(':', '.');
  const out = [];
  for (let i = 0; i < 30; i++) {
    const q = QUALITIES[i % QUALITIES.length];
    const tag = TAGS[i % TAGS.length];
    const lang = LANGS[i % LANGS.length];
    const sizeGb = q === '2160p' ? (i === 0 ? 31.4 : 14.2 + i * 0.4) : q === '1080p' ? 3.2 + i * 0.2 : 1.1 + i * 0.1;
    const direct = i % 3 === 0;
    const seeders = 420 - i * 11;
    const base = {
      name: `Test Sources ${q}`,
      title: `${label}.${q}.${tag}.Source${i + 1}\n\u{1F464} ${seeders} \u{1F4BE} ${sizeGb.toFixed(1)} GB \u2699\uFE0F ${direct ? 'TestDirect' : 'TestPeer'} \u{1F310} ${lang}`,
      behaviorHints: { bingeGroup: `test-sources|${q}|${direct ? 'direct' : 'peer'}` },
    };
    if (direct) {
      out.push({ ...base, url: `${STREAM_BASE}/direct/${videoId.includes(':') ? tracks.name : pattern.name}?source=${i + 1}` });
    } else {
      const hash = Buffer.from(`${videoId}:${i}`).toString('hex').padEnd(40, 'a').slice(0, 40);
      const entry = { ...base, infoHash: hash };
      // Omit fileIdx on half the torrent sources so /create guessedFileIdx is exercised too.
      if (i % 2 === 0) entry.fileIdx = 0;
      out.push(entry);
    }
  }
  return out;
}

function makeShowcaseSources(id) {
  const film = movieById.get(id);
  const video = showcaseVideo ?? pattern;
  const mb = Math.max(1, Math.round(video.size / (1024 * 1024)));
  const sizeLabel = video.size >= 1024 ** 3 ? `${(video.size / 1024 ** 3).toFixed(1)} GB` : `${mb} MB`;
  const titleText = film ? `${film.name} (${film.releaseInfo})` : id;
  return [
    {
      name: '1080p',
      title: `${titleText}\n\u{1F4BE} ${sizeLabel}`,
      url: `${STREAM_BASE}/direct/showcase/${id}.mp4?q=1080p`,
    },
    {
      name: '720p',
      title: `${titleText}\n\u{1F4BE} ${sizeLabel}`,
      url: `${STREAM_BASE}/direct/showcase/${id}.mp4?q=720p`,
    },
  ];
}

function escapeXml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function colorFromId(id) {
  let h = 0;
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return h;
}

function svgImage(kind, id) {
  const [w, h] = kind === 'poster' ? [300, 450] : kind === 'thumb' ? [480, 270] : [960, 540];
  const hue = colorFromId(id);
  const title = movieById.get(id)?.name ?? seriesById.get(id)?.name ?? id;
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">`,
    `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">`,
    `<stop offset="0%" stop-color="hsl(${hue}, 45%, 24%)"/>`,
    `<stop offset="100%" stop-color="hsl(${(hue + 50) % 360}, 50%, 10%)"/>`,
    `</linearGradient></defs>`,
    `<rect width="${w}" height="${h}" fill="url(#g)"/>`,
    `<text x="50%" y="50%" fill="#f4f4f8" font-family="sans-serif" font-size="${kind === 'poster' ? 24 : 36}" text-anchor="middle" dominant-baseline="middle">${escapeXml(title)}</text>`,
    `</svg>`,
  ].join('');
}

function qrSvg(code) {
  const cells = [];
  for (let y = 0; y < 9; y++) {
    for (let x = 0; x < 9; x++) {
      if ((x + y * 3 + code.charCodeAt((x + y) % code.length)) % 2 === 0) {
        cells.push(`<rect x="${18 + x * 16}" y="${18 + y * 16}" width="14" height="14" fill="#111"/>`);
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="180" height="180" viewBox="0 0 180 180"><rect width="180" height="180" fill="#fff"/>${cells.join('')}</svg>`;
}

function decode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return null;
  }
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function sendSvg(res, svg) {
  res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8', 'Content-Length': Buffer.byteLength(svg) });
  res.end(svg);
}

function sendImage(res, img) {
  res.writeHead(200, { 'Content-Type': img.type, 'Content-Length': img.data.length });
  res.end(img.data);
}

function notFound(req, res) {
  console.log(`404 ${req.method} ${req.headers.host ?? ''}${req.url}`);
  sendJson(res, 404, { error: 'Not found' });
}

function readJson(req) {
  return new Promise((ok, no) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > 4 * 1024 * 1024) {
        req.destroy();
        no(new Error('Body too large'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        ok(text ? JSON.parse(text) : {});
      } catch (e) {
        no(e);
      }
    });
    req.on('error', no);
  });
}

function catalogPreview(m) {
  return {
    id: m.id,
    type: m.type,
    name: m.name,
    poster: m.poster,
    background: m.background,
    description: m.description,
    releaseInfo: m.releaseInfo,
    imdbRating: m.imdbRating,
    runtime: m.runtime,
    genres: m.genres,
  };
}

function handleCatalog(type, catalogId, extraRaw, res) {
  if (catalogId !== 'top' && catalogId !== 'imdbRating') return false;
  let list = type === 'movie' ? movies : type === 'series' ? series : null;
  if (!list) return false;
  if (catalogId === 'imdbRating') {
    list = [...list].sort((a, b) => Number(b.imdbRating) - Number(a.imdbRating));
  }
  const extra = new URLSearchParams(extraRaw ?? '');
  const genre = extra.get('genre');
  if (genre) {
    const want = genre.toLowerCase();
    list = list.filter((m) => m.genres.some((g) => g.toLowerCase() === want));
  }
  const query = extra.get('search');
  if (query) {
    const want = query.toLowerCase();
    list = list.filter((m) => m.name.toLowerCase().includes(want) || m.id.toLowerCase() === want);
  }
  const skip = Math.max(0, Number.parseInt(extra.get('skip') ?? '0', 10) || 0);
  sendJson(res, 200, { metas: list.slice(skip, skip + PAGE_SIZE).map(catalogPreview) });
  return true;
}

function requireAuth(body, res) {
  if (!body?.authKey || !tokens.has(body.authKey)) {
    sendJson(res, 200, { error: { code: 1, message: 'Session does not exist' } });
    return false;
  }
  return true;
}

async function handleHttps(req, res) {
  const url = new URL(req.url, 'https://localhost');
  const path = url.pathname;

  if (req.method === 'GET' && path === '/test/log') {
    return sendJson(res, 200, [...changedLibrary.values()]);
  }
  if (req.method === 'GET' && path === '/test/tv') {
    return sendJson(res, 200, { log: tvLog, status: tvStatus() });
  }
  if (req.method === 'GET' && path === '/test/addons') {
    return sendJson(res, 200, addonCollection);
  }
  if (req.method === 'POST' && path === '/test/stream-server') {
    await setStreamServer(url.searchParams.get('on') === '1');
    return sendJson(res, 200, { on: httpServer.listening });
  }

  // IntroDB: only season 2, episode 1 of the test series has a timed intro.
  if (req.method === 'GET' && path === '/segments') {
    const known = url.search === '?imdb_id=tt9900001&season=2&episode=1';
    return sendJson(res, 200, { intro: known ? { start_ms: 500, end_ms: 10_000 } : null, recap: null, outro: null });
  }

  if (req.method === 'POST' && path.startsWith('/api/')) {
    let body;
    try {
      body = await readJson(req);
    } catch {
      return sendJson(res, 400, { error: { code: 400, message: 'Invalid JSON' } });
    }
    if (path === '/api/login') {
      if (body.email !== 'test@example.com' || body.password !== 'velocine-test') {
        return sendJson(res, 200, { error: { code: 2, message: 'Wrong email or password' } });
      }
      const authKey = `test-auth-${randomBytes(12).toString('hex')}`;
      tokens.add(authKey);
      return sendJson(res, 200, {
        result: { authKey, user: { _id: 'test-user', email: 'test@example.com', fullname: 'Test User' } },
      });
    }
    if (path === '/api/getUser') {
      if (!requireAuth(body, res)) return;
      return sendJson(res, 200, {
        result: { _id: 'test-user', email: 'test@example.com', fullname: 'Test User' },
      });
    }
    if (path === '/api/logout') {
      if (!requireAuth(body, res)) return;
      tokens.delete(body.authKey);
      return sendJson(res, 200, { result: { success: true } });
    }
    if (path === '/api/addonCollectionGet') {
      if (!requireAuth(body, res)) return;
      return sendJson(res, 200, {
        result: { addons: addonCollection, lastModified: '2026-12-01T00:00:00.000Z' },
      });
    }
    if (path === '/api/addonCollectionSet') {
      if (!requireAuth(body, res)) return;
      if (!Array.isArray(body.addons) || body.addons.length === 0) {
        return sendJson(res, 200, { error: { code: 400, message: 'Addon list cannot be empty' } });
      }
      addonCollection = body.addons;
      return sendJson(res, 200, { result: { success: true } });
    }
    if (path === '/api/datastoreGet') {
      if (!requireAuth(body, res)) return;
      if (body.collection !== 'libraryItem') return sendJson(res, 200, { result: [] });
      if (body.all) return sendJson(res, 200, { result: [...library.values()] });
      const ids = Array.isArray(body.ids) ? body.ids : [];
      return sendJson(res, 200, { result: ids.map((id) => library.get(id)).filter(Boolean) });
    }
    if (path === '/api/datastorePut') {
      if (!requireAuth(body, res)) return;
      const changes = Array.isArray(body.changes) ? body.changes : [];
      if (body.collection === 'libraryItem') {
        for (const item of changes) {
          if (item && typeof item === 'object' && typeof item._id === 'string') {
            library.set(item._id, item);
            changedLibrary.set(item._id, item);
          }
        }
      }
      return sendJson(res, 200, { result: { success: true } });
    }
    return notFound(req, res);
  }

  if (req.method !== 'GET') return notFound(req, res);

  if (path === '/manifest.json') return sendJson(res, 200, catalogManifest);
  if (path === '/sources/manifest.json') return sendJson(res, 200, sourceManifest);
  if (path === '/extra/manifest.json') return sendJson(res, 200, extraManifest);
  if (path === '/key=test-secret-token-1234/manifest.json') return sendJson(res, 200, personalManifest);

  if (path === '/api/v2/create') {
    return sendJson(res, 200, {
      result: {
        code: 'TEST1234',
        link: `${LINK}/TEST1234`,
        qrcode: `${LINK}/qr/TEST1234.svg`,
        ttl: 600,
      },
    });
  }
  if (path === '/api/v2/read') {
    return sendJson(res, 200, { error: { code: 101, message: 'Code not linked yet' } });
  }

  let m;
  if ((m = path.match(/^\/qr\/([A-Za-z0-9]+)\.svg$/))) {
    return sendSvg(res, qrSvg(m[1]));
  }
  if ((m = path.match(/^\/img\/(poster|backdrop|thumb)\/([^/]+)\.svg$/))) {
    const id = decode(m[2]);
    if (id !== null) return sendSvg(res, svgImage(m[1], id));
  }
  if ((m = path.match(/^\/poster\/medium\/([^/]+)\/img$/))) {
    const id = decode(m[1]);
    const img = id !== null ? showcasePosters.get(id) : null;
    if (img) return sendImage(res, img);
  }
  if ((m = path.match(/^\/background\/medium\/([^/]+)\/img$/))) {
    const id = decode(m[1]);
    const img = id !== null ? showcasePosters.get(id) : null;
    if (img) return sendImage(res, img);
    if (id !== null) return sendSvg(res, svgImage('backdrop', id));
  }
  if ((m = path.match(/^\/catalog\/([^/]+)\/([^/]+)(?:\/(.+))?\.json$/))) {
    const type = decode(m[1]);
    const catalogId = decode(m[2]);
    if (type !== null && catalogId !== null && handleCatalog(type, catalogId, m[3], res)) return;
  }
  if ((m = path.match(/^\/meta\/([^/]+)\/([^/]+)\.json$/))) {
    const type = decode(m[1]);
    const id = decode(m[2]);
    const item = type === 'movie' ? movieById.get(id) : type === 'series' ? seriesById.get(id) : null;
    if (item) return sendJson(res, 200, { meta: item });
  }
  if (/^\/sources\/subtitles\/.+\.json$/.test(path)) {
    return sendJson(res, 200, { subtitles: [{ id: 'test-fr', lang: 'fre', url: `${STREAM_BASE}/direct/subtitles.srt` }] });
  }
  if ((m = path.match(/^\/sources\/stream\/([^/]+)\/([^/]+)\.json$/))) {
    const type = decode(m[1]);
    const id = decode(m[2]);
    if (SHOWCASE_MODE && type === 'movie' && id !== null && movieById.has(id)) {
      return sendJson(res, 200, { streams: makeShowcaseSources(id) });
    }
    if (type === 'movie' && id === 'tt0013442') return sendJson(res, 200, { streams: makeSources(id) });
    if (type === 'series' && id !== null && episodeIds.has(id)) return sendJson(res, 200, { streams: makeSources(id) });
    if (id !== null && ((type === 'movie' && movieById.has(id)) || (type === 'series' && seriesById.has(id.split(':')[0])))) {
      return sendJson(res, 200, { streams: [] });
    }
  }
  return notFound(req, res);
}

async function send(stream, res) {
  if (!slow) return stream.pipe(res);
  stream.on('error', () => res.destroy());
  if (!slowRateBps) {
    for await (const chunk of stream) {
      for (let at = 0; at < chunk.length; at += 5000) {
        if (res.destroyed) return stream.destroy();
        res.write(chunk.subarray(at, at + 5000));
        if (slow) await new Promise((ok) => setTimeout(ok, 250));
      }
    }
    res.end();
    return;
  }
  const sliceBytes = Math.max(4096, Math.min(65536, Math.round(slowRateBps / 10)));
  const started = Date.now();
  let sent = 0;
  for await (const chunk of stream) {
    for (let at = 0; at < chunk.length; at += sliceBytes) {
      if (res.destroyed || res.writableEnded) return stream.destroy();
      const piece = chunk.subarray(at, at + sliceBytes);
      if (!res.write(piece)) {
        await new Promise((ok) => {
          res.once('drain', ok);
          res.once('close', ok);
        });
      }
      sent += piece.length;
      if (slow && slowRateBps) {
        const expectedMs = (sent / slowRateBps) * 1000;
        const delayMs = expectedMs - (Date.now() - started);
        if (delayMs > 5) await new Promise((ok) => setTimeout(ok, Math.min(delayMs, 250)));
      }
    }
  }
  res.end();
}

function serveVideo(video, req, res) {
  const range = req.headers.range;
  const head = req.method === 'HEAD';
  if (!range) {
    res.writeHead(200, {
      'Content-Type': video.type,
      'Content-Length': video.size,
      'Accept-Ranges': 'bytes',
    });
    if (head) return res.end();
    return send(createReadStream(video.file), res);
  }
  const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
  if (!m || (!m[1] && !m[2])) {
    res.writeHead(416, { 'Content-Range': `bytes */${video.size}` });
    return res.end();
  }
  let start;
  let end;
  if (!m[1]) {
    const suffix = Number(m[2]);
    if (suffix <= 0) {
      res.writeHead(416, { 'Content-Range': `bytes */${video.size}` });
      return res.end();
    }
    start = Math.max(0, video.size - suffix);
    end = video.size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] ? Math.min(Number(m[2]), video.size - 1) : video.size - 1;
  }
  if (start >= video.size || start > end) {
    res.writeHead(416, { 'Content-Range': `bytes */${video.size}` });
    return res.end();
  }
  res.writeHead(206, {
    'Content-Type': video.type,
    'Accept-Ranges': 'bytes',
    'Content-Range': `bytes ${start}-${end}/${video.size}`,
    'Content-Length': end - start + 1,
  });
  if (head) return res.end();
  send(createReadStream(video.file, { start, end }), res);
}

const srtTime = (t) => `00:${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')},000`;

async function handleHttp(req, res) {
  const path = new URL(req.url, 'http://127.0.0.1').pathname;
  if (req.method === 'GET' && path === '/settings') {
    return sendJson(res, 200, { values: { cacheSize: 0 }, options: [] });
  }
  if (req.method === 'GET' && path === '/test/log') {
    return sendJson(res, 200, [...changedLibrary.values()]);
  }
  if (req.method === 'GET' && path === '/test/tv') {
    return sendJson(res, 200, { log: tvLog, status: tvStatus() });
  }
  if (req.method === 'GET' && path === '/test/addons') {
    return sendJson(res, 200, addonCollection);
  }
  if (req.method === 'GET' && (path === '/casting' || path === '/casting/')) {
    if (SHOWCASE_MODE) {
      return sendJson(res, 200, [
        { id: 'living-room-tv', name: 'Living Room TV', type: 'chromecast' },
        { id: 'vlc', name: 'VLC', type: 'external' },
      ]);
    }
    return sendJson(res, 200, [
      { id: 'test-tv', name: 'Test TV', type: 'chromecast' },
      { id: 'vlc', name: 'VLC', type: 'external' },
    ]);
  }
  if (path === '/casting/test-tv/player') {
    if (req.method === 'GET') return sendJson(res, 200, tvStatus());
    if (req.method === 'POST') {
      let body;
      try {
        body = await readJson(req);
      } catch {
        return sendJson(res, 400, { error: 'Invalid JSON' });
      }
      return sendJson(res, 200, tvCommand(body));
    }
  }
  let m;
  if (req.method === 'GET' && /^\/[0-9a-fA-F]+\/\d+\/stats\.json$/.test(path)) {
    return sendJson(res, 200, { downloadSpeed: 2_500_000, peers: 12 });
  }
  if (req.method === 'POST' && (m = path.match(/^\/([0-9a-fA-F]+)\/create$/))) {
    try {
      await readJson(req);
    } catch {
      return sendJson(res, 400, { error: 'Invalid JSON' });
    }
    return sendJson(res, 200, {
      infoHash: m[1].toLowerCase(),
      guessedFileIdx: 0,
      files: [{ name: pattern.name, path: pattern.name, length: pattern.size }],
    });
  }
  if (req.method === 'POST' && path === '/test/slow') {
    const params = new URL(req.url, 'http://127.0.0.1').searchParams;
    slow = params.get('on') === '1';
    const bps = Number(params.get('bps'));
    slowRateBps = slow && Number.isFinite(bps) && bps > 0 ? bps : 0;
    return sendJson(res, 200, { slow, bps: slowRateBps });
  }
  if (req.method === 'GET' || req.method === 'HEAD') {
    if (SHOWCASE_MODE && showcaseVideo && /^\/direct\/showcase\/tt\d+\.mp4$/.test(path)) {
      return serveVideo(showcaseVideo, req, res);
    }
    if (path === `/direct/${tracks.name}`) return serveVideo(tracks, req, res);
    if (path === `/direct/${pattern.name}` || /^\/[0-9a-fA-F]+\/\d+$/.test(path)) return serveVideo(pattern, req, res);
  }
  if (req.method === 'GET' && path === '/direct/subtitles.srt') {
    res.writeHead(200, { 'Content-Type': 'application/x-subrip' });
    return res.end(Array.from({ length: 66 }, (_, n) => `${n + 1}\n${srtTime(n * 5)} --> ${srtTime(n * 5 + 4)}\nAddon line ${n + 1}\n`).join('\n'));
  }
  return notFound(req, res);
}

const httpsServer = https.createServer({ pfx: readFileSync(pfxPath), passphrase: pfxPass }, (req, res) => {
  handleHttps(req, res).catch((e) => {
    console.error(e);
    if (!res.headersSent) sendJson(res, 500, { error: 'Server error' });
  });
});

const httpServer = http.createServer((req, res) => {
  handleHttp(req, res).catch((e) => {
    console.error(e);
    if (!res.headersSent) sendJson(res, 500, { error: 'Server error' });
  });
});

function listen(server, port) {
  return new Promise((ok, no) => {
    const onError = (e) => { server.off('listening', onListening); no(e); };
    const onListening = () => { server.off('error', onError); ok(); };
    server.once('error', onError).once('listening', onListening).listen(port, '127.0.0.1');
  });
}

async function setStreamServer(on) {
  if (on) {
    if (!httpServer.listening) await listen(httpServer, httpPort);
  } else if (httpServer.listening) {
    const closed = new Promise((ok) => httpServer.close(ok));
    httpServer.closeAllConnections();
    await closed;
  }
}

await Promise.all([listen(httpsServer, httpsPort), listen(httpServer, httpPort)]);
console.log(`ready https=127.0.0.1:${httpsPort} http=127.0.0.1:${httpPort}`);
