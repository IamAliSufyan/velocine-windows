import { invoke } from '@tauri-apps/api/core';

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

export interface Start {
  signedIn: boolean;
  prefs: Record<string, string>;
  version: string;
  /** Name of the video file the app was opened with. */
  file: string | null;
}

export interface LinkCode {
  code: string;
  link: string;
  qrUrl: string | null;
  expiresAtMs: number;
}

export type PlayerEvent =
  | { kind: 'loaded' | 'ended' }
  | { kind: 'paused' | 'buffering'; value: boolean }
  | { kind: 'time' | 'duration' | 'volume'; value: number }
  | { kind: 'failed'; value: string };

export const start = () => invoke<Start>('start');
export const setPref = (key: string, value: string) => invoke<void>('set_pref', { key, value });

export const signIn = (email: string, password: string) => invoke<void>('sign_in', { email, password });
export const newLinkCode = () => invoke<LinkCode>('new_link_code');
export const checkLinkCode = (code: string) => invoke<boolean>('check_link_code', { code });
export const signOut = () => invoke<void>('sign_out');
export const accountEmail = () => invoke<string | null>('account_email');

export const searchLibrary = (query: string) => invoke<Title[]>('search_library', { query });
export const searchAddons = (query: string) => invoke<Title[]>('search_addons', { query });
export const recentSearches = () => invoke<string[]>('recent_searches');
export const addRecentSearch = (query: string) => invoke<void>('add_recent_search', { query });
export const getTitle = (type: string, id: string) => invoke<Title>('get_title', { kind: type, id });

export const serverOnline = () => invoke<boolean>('server_online');
/** Resolves to the address as saved. */
export const setServer = (address: string) => invoke<string>('set_server', { address });
export const cacheSize = () => invoke<number>('cache_size');
export const clearCache = () => invoke<void>('clear_cache');

/** Plays the file the app was opened with. */
export const playFile = () => invoke<void>('play_file');
export const closePlayer = () => invoke<void>('close_player');
export const togglePause = () => invoke<void>('toggle_pause');
export const seekBy = (seconds: number) => invoke<void>('seek_by', { seconds });
export const seekTo = (seconds: number) => invoke<void>('seek_to', { seconds });
export const setVolume = (percent: number) => invoke<void>('set_volume', { percent });
