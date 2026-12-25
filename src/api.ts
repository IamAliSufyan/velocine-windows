import { Channel, invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { StreamItem } from './sources';

export type { StreamItem } from './sources';

/** A title as an addon or the library describes it. */
export interface Title {
  id: string;
  type: string;
  name: string;
  poster?: string | null;
  background?: string | null;
  logo?: string | null;
  description?: string | null;
  releaseInfo?: string | null;
  imdbRating?: string | null;
  runtime?: string | null;
  genres?: string[];
}

export interface Video {
  id: string;
  title: string | null;
  season: number;
  episode: number;
  released: string | null;
  overview: string | null;
  thumbnail: string | null;
}

export interface TitleDetail extends Title {
  videos: Video[];
  cast: string[];
  trailer: string | null;
}

export interface Row {
  title: string;
  items: Title[];
}

export interface ContinueCard {
  title: Title;
  subtitle: string | null;
  image: string | null;
  progress: number;
  videoId: string | null;
}

export interface CatalogInfo {
  addon: number;
  addonName: string;
  type: string;
  id: string;
  name: string;
  genres: string[];
  genreRequired: boolean;
}

export interface LibraryEntry extends Title {
  progress: number;
  watched: boolean;
  mtime: number;
}

export interface TitleState {
  inLibrary: boolean;
  watched: boolean;
  watchedIds: string[];
  nextId: string | null;
  season: number;
  seasons: number[];
  offsetMs: number;
  durationMs: number;
  videoId: string | null;
}

export type LibraryEdit =
  | { kind: 'added' | 'watched'; value: boolean }
  | { kind: 'clearProgress' }
  | { kind: 'episodes'; ids: string[]; value: boolean };

export interface Streams {
  items: StreamItem[];
  done: boolean;
}

export interface Guess {
  title: string;
  year: string | null;
  season: number | null;
  episode: number | null;
}

export interface LocalEntry {
  path: string;
  name: string;
  size: number;
  modifiedMs: number;
  guess: Guess;
  title: Title | null;
}

export interface Start {
  signedIn: boolean;
  prefs: Record<string, string>;
  version: string;
  /** Name of the video file the app was opened with. */
  file: string | null;
}

export interface Profile {
  id: string;
  name: string;
  pin: boolean;
}

export interface Profiles {
  list: Profile[];
  current: string;
  /** The current profile waits for its PIN. */
  locked: boolean;
}

export interface LinkCode {
  code: string;
  link: string;
  qrUrl: string | null;
  expiresAtMs: number;
}

export type TrackKind = 'audio' | 'sub' | 'video';

export interface Track {
  id: number;
  kind: TrackKind;
  lang: string | null;
  title: string | null;
  codec: string | null;
  channels: string | null;
  selected: boolean;
  secondary: boolean;
  external: boolean;
  forced: boolean;
  default: boolean;
  filename: string | null;
}

export interface SkipSegment {
  kind: 'intro' | 'recap' | 'outro';
  start: number;
  end: number;
}

export const skipTimes = (videoId: string) => invoke<SkipSegment[]>('skip_times', { videoId });

/** A new episode or film of the library, with its release time. */
export interface Release {
  title: Title;
  videoId: string;
  episodeName: string | null;
  season: number;
  episode: number;
  image: string | null;
  at: number;
}

export const profiles = () => invoke<Profiles>('profiles');
export const profileOpen = (id: string, pin: string | null) => invoke<void>('profile_open', { id, pin });
export const profileAdd = (name: string) => invoke<void>('profile_add', { name });
export const profileRename = (id: string, name: string) => invoke<Profiles>('profile_rename', { id, name });
export const profileSetPin = (pin: string | null) => invoke<Profiles>('profile_set_pin', { pin });
export const profileRemove = (id: string) => invoke<Profiles>('profile_remove', { id });
export const hasRtx = () => invoke<boolean>('has_rtx');
export const openMpvConf = () => invoke<void>('open_mpv_conf');
export const calendar = () => invoke<Release[]>('calendar');
export const checkNewEpisodes = () => invoke<void>('check_new_episodes');

export interface Chapter {
  title: string;
  time: number;
}

export type FitMode = 'fit' | 'fill' | '16:9' | '21:9' | 'stretch';

export type PlayerSetting =
  | { kind: 'audio' | 'subtitle' | 'secondSubtitle'; value: number | null }
  | { kind: 'audioDelay' | 'subtitleDelay' | 'subtitleSize' | 'subtitlePosition' | 'speed' | 'sideRoom'; value: number }
  | { kind: 'subtitleBox' | 'nightMode' | 'dialogueBoost'; value: boolean }
  | { kind: 'fit'; value: FitMode }
  | { kind: 'audioDevice'; value: string | null };

export interface AudioDevice {
  name: string;
  description: string;
}

export interface TorrentStats {
  speed: number;
  peers: number;
}

export interface PlayerStats {
  videoCodec: string | null;
  hwdec: string | null;
  width: number | null;
  height: number | null;
  fps: number | null;
  droppedFrames: number;
  audioCodec: string | null;
  audioChannels: string | null;
  videoBitrate: number | null;
  cacheSeconds: number | null;
  hdr: string | null;
  torrent: TorrentStats | null;
}

export interface AddonSubtitle {
  index: number;
  lang: string;
  addonName: string;
  fileName: string;
}

export interface UpNext {
  video: Video;
  source: StreamItem | null;
}

export interface CastDevice {
  id: string;
  name: string;
}

/** Casting to a TV; null in the "cast" event means the video plays here again. */
export interface CastState {
  device: CastDevice;
  connected: boolean;
}

export type PlayerEvent =
  | { kind: 'loaded' | 'ended' | 'next' | 'previous' }
  | { kind: 'paused' | 'buffering'; value: boolean }
  | { kind: 'time' | 'duration' | 'buffered' | 'volume' | 'speed'; value: number }
  | { kind: 'tracks'; value: Track[] }
  | { kind: 'chapters'; value: Chapter[] }
  | { kind: 'failed'; value: string };

export const start = () => invoke<Start>('start');
export const setPref = (key: string, value: string) => invoke<void>('set_pref', { key, value });

export const signIn = (email: string, password: string) => invoke<void>('sign_in', { email, password });
export const newLinkCode = () => invoke<LinkCode>('new_link_code');
export const checkLinkCode = (code: string) => invoke<boolean>('check_link_code', { code });
export const signOut = () => invoke<void>('sign_out');
export const accountEmail = () => invoke<string | null>('account_email');

export const homeRows = () => invoke<Row[]>('home_rows');
export const continueWatching = () => invoke<ContinueCard[]>('continue_watching');
export const catalogs = () => invoke<CatalogInfo[]>('catalogs');
export const discover = (addon: number, type: string, id: string, genre: string | null = null, skip = 0) => invoke<Title[]>('discover', { addon, kind: type, id, genre, skip });
export const libraryItems = () => invoke<LibraryEntry[]>('library_items');
export const refreshLibraryFacts = () => invoke<boolean>('refresh_library_facts');
export const getTitle = (type: string, id: string) => invoke<TitleDetail>('get_title', { kind: type, id });
export const titleState = (type: string, id: string) => invoke<TitleState>('title_state', { kind: type, id });
export const editLibrary = (titles: Title[], edit: LibraryEdit) => invoke<void>('edit_library', { titles, edit });
export const similarTitles = (title: Title) => invoke<Title[]>('similar_titles', { title });
export const loadStreams = (type: string, videoId: string, onUpdate: (s: Streams) => void) => invoke<void>('load_streams', { kind: type, videoId, onUpdate: new Channel<Streams>(onUpdate) });

export const searchLibrary = (query: string) => invoke<Title[]>('search_library', { query });
export const searchAddons = (query: string) => invoke<Title[]>('search_addons', { query });
export const recentSearches = () => invoke<string[]>('recent_searches');
export const addRecentSearch = (query: string) => invoke<void>('add_recent_search', { query });

export const localFolders = () => invoke<string[]>('local_folders');
export const addLocalFolder = () => invoke<string | null>('add_local_folder');
export const removeLocalFolder = (path: string) => invoke<void>('remove_local_folder', { path });
export const localFiles = () => invoke<LocalEntry[]>('local_files');
export const matchLocalFiles = () => invoke<boolean>('match_local_files');
export const revealLocal = (path: string) => invoke<void>('reveal_local', { path });
export const recycleLocal = (paths: string[]) => invoke<void>('recycle_local', { paths });

export const castDevices = () => invoke<CastDevice[]>('cast_devices');
export const castTo = (id: string | null) => invoke<void>('cast_to', { id });
export const serverOnline = () => invoke<boolean>('server_online');
/** Resolves to the address as saved. */
export const setServer = (address: string) => invoke<string>('set_server', { address });
export const cacheSize = () => invoke<number>('cache_size');
export const clearCache = () => invoke<void>('clear_cache');

/** Plays the file the app was opened with. */
export const playFile = () => invoke<void>('play_file');
export const playSource = (
  title: Title,
  videoId: string,
  name: string,
  source: StreamItem,
  fromStart = false,
  startMs?: number | null,
  saveProgress = true,
  /** A finished download of another source may not be played instead. */
  onlySource = false,
) =>
  invoke<void>('play_source', { title, videoId, name, source, fromStart, startMs: startMs ?? null, saveProgress, onlySource });
export const playLocal = (path: string) => invoke<void>('play_local', { path });
export const closePlayer = () => invoke<void>('close_player');
export const togglePause = () => invoke<void>('toggle_pause');
export const seekBy = (seconds: number) => invoke<void>('seek_by', { seconds });
export const seekTo = (seconds: number) => invoke<void>('seek_to', { seconds });
export const setVolume = (percent: number) => invoke<void>('set_volume', { percent });
export const playerSet = (setting: PlayerSetting) => invoke<void>('player_set', { setting });
export const audioDevices = () => invoke<AudioDevice[]>('audio_devices');
export const playerStats = () => invoke<PlayerStats | null>('player_stats');
export const loadingProgress = () => invoke<number | null>('loading_progress');
export const addonSubtitles = () => invoke<AddonSubtitle[]>('addon_subtitles');
export const useAddonSubtitle = (index: number, second = false) => invoke<void>('use_addon_subtitle', { index, second });
export const upNext = () => invoke<UpNext | null>('up_next');
export const hoverPicture = (seconds: number) => invoke<string | null>('hover_picture', { seconds });
export const setMini = (on: boolean) => invoke<void>('set_mini', { on });

export type DownloadState = 'queued' | 'running' | 'paused' | 'done' | 'failed';
export type CloseButtonPref = 'ask' | 'tray' | 'quit';

export interface DownloadItem {
  id: string;
  title: Title;
  videoId: string;
  season: number | null;
  episode: number | null;
  episodeName: string | null;
  source: StreamItem;
  filePath: string;
  fileName: string;
  size: number | null;
  done: number;
  state: DownloadState;
  error: string | null;
  addedAt: number;
  speed: number;
  secondsLeft: number | null;
}

export interface DownloadProgress {
  id: string;
  state: DownloadState;
  done: number;
  size: number | null;
  speed: number;
  secondsLeft: number | null;
  error: string | null;
}

export interface DownloadsSummary {
  usedBytes: number;
  freeBytes: number | null;
  folder: string;
}

export interface DownloadsResponse {
  items: DownloadItem[];
  summary: DownloadsSummary;
}

export interface SeasonPick {
  video: Video;
  source: StreamItem;
}

export interface SeasonPlan {
  picks: SeasonPick[];
  missing: Video[];
  have: Video[];
  totalGb: number;
  unknownSizes: number;
}

export const downloadAdd = (title: Title, video: Video | null, source: StreamItem) =>
  invoke<DownloadItem>('download_add', { title, video, source });
export const downloadSeason = (title: Title, season: number) =>
  invoke<SeasonPlan>('download_season', { title, season });
export const downloadSeasonStart = (title: Title, picks: SeasonPick[]) =>
  invoke<DownloadItem[]>('download_season_start', { title, picks });
export const downloads = () => invoke<DownloadsResponse>('downloads');
export const downloadPause = (ids: string[]) => invoke<void>('download_pause', { ids });
export const downloadResume = (ids: string[]) => invoke<void>('download_resume', { ids });
export const downloadRemove = (ids: string[], deleteFile: boolean) =>
  invoke<void>('download_remove', { ids, deleteFile });
export const downloadClearDone = () => invoke<void>('download_clear_done');
export const downloadReveal = (id: string) => invoke<void>('download_reveal', { id });
export const downloadFolderOpen = () => invoke<void>('download_folder_open');
export const downloadFolderChoose = () => invoke<string | null>('download_folder_choose');
export const playDownload = (id: string) => invoke<void>('play_download', { id });
export const closeToTray = () => invoke<void>('close_to_tray');
export const quitApp = () => invoke<void>('quit_app');
export const onDownloads = (callback: (updates: DownloadProgress[]) => void) =>
  listen<DownloadProgress[]>('downloads', ({ payload }) => callback(payload));
export const onAskClose = (callback: () => void) =>
  listen<void>('ask-close', () => callback());

export interface UpdateInfo {
  version: string;
  notes: string;
  ready: boolean;
}

export const taskbarButtons = (playing: boolean, paused: boolean, hasPrevious: boolean, hasNext: boolean) =>
  invoke<void>('taskbar_buttons', { playing, paused, hasPrevious, hasNext });

export const checkUpdate = (asked: boolean) => invoke<UpdateInfo | null>('check_update', { asked });
export const downloadUpdate = () => invoke<void>('download_update');
export const installUpdate = () => invoke<void>('install_update');
export const onUpdateProgress = (callback: (percent: number) => void) =>
  listen<number>('update-progress', ({ payload }) => callback(payload));

export interface AddonInfo {
  url: string;
  name: string;
  version: string;
  description: string | null;
  logo: string | null;
  kinds: string[];
  isProtected: boolean;
  configureUrl: string | null;
  personal: boolean;
}

export interface SharedAddon {
  url: string;
  name: string;
  personal: boolean;
  installed: boolean;
}

export interface InstallResult {
  added: number;
  kept: number;
  failed: string[];
}

export const addonList = () => invoke<AddonInfo[]>('addon_list');
export const addonLook = (link: string) => invoke<AddonInfo>('addon_look', { link });
export const addonAdd = (link: string) => invoke<AddonInfo[]>('addon_add', { link });
export const addonRemove = (url: string) => invoke<AddonInfo[]>('addon_remove', { url });
export const addonMove = (url: string, to: number) => invoke<AddonInfo[]>('addon_move', { url, to });
export const addonsUndo = () => invoke<AddonInfo[]>('addons_undo');
export const addonsShare = (urls: string[]) => invoke<string>('addons_share', { urls });
export const addonsShareRead = (text: string) => invoke<SharedAddon[]>('addons_share_read', { text });
export const addonsInstall = (urls: string[], names?: string[]) =>
  invoke<InstallResult>('addons_install', { urls, names: names ?? null });
