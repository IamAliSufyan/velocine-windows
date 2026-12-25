import { listen } from '@tauri-apps/api/event';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { currentMonitor, getCurrentWindow } from '@tauri-apps/api/window';
import {
  ArrowLeft,
  ArrowRight,
  CalendarDays,
  Compass,
  Copy,
  Download,
  House,
  Library as LibraryIcon,
  Minus,
  PanelLeftClose,
  PanelLeftOpen,
  Puzzle,
  Search,
  Settings as Cog,
  Square,
  Tv,
  X,
} from 'lucide-preact';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { Addons } from './Addons';
import * as api from './api';
import brand from './brand.png';
import { Calendar } from './Calendar';
import type { LibraryActions } from './Card';
import { Discover, PreviewDrawer } from './Discover';
import { CloseDownloadsDialog, Downloads, type DownloadsStore, TopbarDownloadButton } from './Downloads';
import {
  applyDownloadProgress,
  findSourceDownload,
  finishedDownloadFor,
  formatBadgeCount,
  formatDownloadMediaTitle,
  normalizeCloseButtonPref,
  unfinishedDownloadCount,
} from './downloadsText';
import { Home } from './Home';
import { Library } from './Library';
import { friendlyError } from './pages';
import { activeOverlay, bigZoom, sendKey, useGamepad } from './gamepad';
import { enterFullscreen, leaveFullscreen } from './fullscreen';
import { type Command, Palette } from './Palette';
import { Player } from './Player';
import { ProfileButton, ProfileGate } from './Profiles';
import { SearchPage } from './SearchPage';
import { Settings } from './Settings';
import { normalizeSkipMode, normalizeSkipStep } from './playerHelpers';
import { canGoBack, canGoForward, consumeAutoPlay, current, move, newHistory, open, type Page, shouldAutoPlay, THEMES, themeById } from './shell';
import { SignIn } from './SignIn';
import { TitlePage } from './TitlePage';
import { toast, ToastHost } from './Toast';
import { UpdateDialog, UpdateRailItem, useUpdates } from './Updates';

const TABS = [
  { name: 'home', label: 'Home', icon: House },
  { name: 'discover', label: 'Discover', icon: Compass },
  { name: 'library', label: 'Library', icon: LibraryIcon },
  { name: 'downloads', label: 'Downloads', icon: Download },
  { name: 'calendar', label: 'Calendar', icon: CalendarDays },
  { name: 'addons', label: 'Addons', icon: Puzzle },
] as const;

/** Browser shortcuts that make no sense in an app: reload, print, find, zoom and so on. */
const BROWSER_KEYS = /^(F3|F5|F7|ctrl\+[frpgjuos+=\-0])$/i;

const win = getCurrentWindow();

interface Playback {
  key: string;
  name: string;
  startPlay: () => Promise<void>;
  what?: { title: api.Title; videoId: string; source: api.StreamItem };
}

export function App({ start, backdrop, onReopen, ...props }: { start: api.Start; profiles: api.Profiles; backdrop: boolean; onReopen: () => Promise<void> }) {
  const [profiles, setProfiles] = useState(props.profiles);
  /** The profile that asks for its PIN before it opens. */
  const [asking, setAsking] = useState<string | null>(null);
  const [signedIn, setSignedIn] = useState(start.signedIn);
  const [prefs, setPrefs] = useState<Record<string, string>>(() => ({ ...start.prefs }));
  const [history, setHistory] = useState(() =>
    newHistory({ name: start.signedIn || start.prefs.offline === 'yes' ? 'home' : 'signin' }),
  );
  const [palette, setPalette] = useState(false);
  const [big, setBig] = useState(false);
  const fullscreenScreen = useRef(prefs.fullscreenScreen);
  fullscreenScreen.current = prefs.fullscreenScreen;
  const [playing, setPlaying] = useState<Playback | null>(() =>
    start.file ? { key: `file:${start.file}`, name: start.file, startPlay: api.playFile } : null,
  );
  const [online, setOnline] = useState<boolean | null>(null);
  const [inLibrary, setInLibrary] = useState<Set<string>>(() => new Set());
  const [watchedIds, setWatchedIds] = useState<Set<string>>(() => new Set());
  const [downloadItems, setDownloadItems] = useState<api.DownloadItem[]>([]);
  const [downloadSummary, setDownloadSummary] = useState<api.DownloadsSummary>({
    usedBytes: 0,
    freeBytes: null,
    folder: '',
  });
  const [downloadsLoading, setDownloadsLoading] = useState(true);
  const [downloadsError, setDownloadsError] = useState('');
  const [askCloseOpen, setAskCloseOpen] = useState(false);
  const [preview, setPreview] = useState<api.Title | null>(null);
  const [dropping, setDropping] = useState(false);

  const autoUpdate = prefs.autoUpdate !== 'no';
  const showCalendar = prefs.calendar !== 'no';
  const updates = useUpdates(autoUpdate);

  const page = current(history);
  useEffect(() => setPreview(null), [history.at, page]);
  const pageElement = useRef<HTMLElement>(null);
  const scrollMap = useRef<Map<number, number>>(new Map());
  const historyAtRef = useRef(history.at);
  historyAtRef.current = history.at;
  const playSeq = useRef(1);
  const libSyncSeq = useRef(0);
  const downloadItemsRef = useRef<api.DownloadItem[]>([]);
  const downloadsSeq = useRef(0);
  const askCloseOpenRef = useRef(false);
  askCloseOpenRef.current = askCloseOpen;

  const theme = themeById(prefs.theme);
  const narrow = prefs.rail === 'narrow';

  const updatePref = useCallback((key: string, value: string) => {
    setPrefs((prev) => (prev[key] === value ? prev : { ...prev, [key]: value }));
    void api.setPref(key, value).catch(() => {});
  }, []);

  const refreshLibrary = useCallback(() => {
    const seq = ++libSyncSeq.current;
    if (!signedIn) {
      setInLibrary(new Set());
      setWatchedIds(new Set());
      return;
    }
    api.libraryItems().then(
      (items) => {
        if (libSyncSeq.current !== seq) return;
        const inLib = new Set<string>();
        const watched = new Set<string>();
        for (const item of items) {
          inLib.add(item.id);
          if (item.watched) watched.add(item.id);
        }
        setInLibrary(inLib);
        setWatchedIds(watched);
      },
      () => {},
    );
  }, [signedIn]);

  useEffect(() => {
    refreshLibrary();
  }, [refreshLibrary]);

  const refreshDownloads = useCallback(() => {
    const seq = ++downloadsSeq.current;
    api.downloads().then(
      (res) => {
        if (downloadsSeq.current !== seq) return;
        downloadItemsRef.current = res.items;
        setDownloadItems(res.items);
        setDownloadSummary(res.summary);
        setDownloadsError('');
        setDownloadsLoading(false);
      },
      (err) => {
        if (downloadsSeq.current !== seq) return;
        setDownloadsError(friendlyError(err, 'Try again in a moment.'));
        setDownloadsLoading(false);
      },
    );
  }, []);

  useEffect(() => {
    let alive = true;
    refreshDownloads();
    const stop = api.onDownloads((updates) => {
      if (!alive || !Array.isArray(updates) || updates.length === 0) return;
      const merged = applyDownloadProgress(downloadItemsRef.current, updates);
      if (merged.changed) {
        downloadItemsRef.current = merged.items;
        setDownloadItems(merged.items);
      }
      if (merged.stateChanged || merged.unknownId) {
        refreshDownloads();
      }
    });
    return () => {
      alive = false;
      void stop.then((s) => s());
    };
  }, [refreshDownloads]);

  const go = useCallback((to: Page, autoPlay?: boolean) => {
    if (pageElement.current) {
      scrollMap.current.set(historyAtRef.current, pageElement.current.scrollTop);
    }
    setHistory((h) => {
      const next = open(h, to, autoPlay);
      if (next !== h) {
        for (const idx of scrollMap.current.keys()) {
          if (idx >= next.at) scrollMap.current.delete(idx);
        }
      }
      return next;
    });
  }, []);

  const step = useCallback((by: 1 | -1) => {
    if (pageElement.current) {
      scrollMap.current.set(historyAtRef.current, pageElement.current.scrollTop);
    }
    setHistory((h) => move(h, by));
  }, []);

  // Big screen: full screen with everything larger, until it's turned off or the app closes.
  useEffect(() => {
    if (!big) return;
    document.documentElement.dataset.big = 'yes';
    void enterFullscreen(fullscreenScreen.current)
      .then(currentMonitor)
      .then((m) => m && getCurrentWebview().setZoom(bigZoom(m.size.width / m.scaleFactor)))
      .catch((e) => {
        setBig(false);
        toast(friendlyError(e, "Big screen didn't open."));
      });
    return () => {
      delete document.documentElement.dataset.big;
      void getCurrentWebview().setZoom(1);
      void leaveFullscreen();
    };
  }, [big]);

  const checkServer = useCallback(() => void api.serverOnline().then(setOnline, () => setOnline(false)), []);

  useEffect(() => {
    const stop = listen<boolean>('server-online', ({ payload }) => setOnline(payload));
    return () => void stop.then((s) => s());
  }, []);

  const pickTheme = useCallback((id: string) => updatePref('theme', id), [updatePref]);
  const toggleRail = useCallback(() => updatePref('rail', narrow ? 'wide' : 'narrow'), [narrow, updatePref]);

  // The account is part of the history's pages, so a change starts a new one.
  const accountChanged = useCallback((isIn: boolean) => {
    setSignedIn(isIn);
    scrollMap.current.clear();
    setHistory(newHistory({ name: isIn ? 'home' : 'signin' }));
    updatePref('offline', 'no');
  }, [updatePref]);

  useEffect(() => {
    const style = document.documentElement.style;
    style.setProperty('--accent', theme.accent);
    style.setProperty('--bg', theme.bg);
    style.setProperty('--bg2', theme.bg2);
  }, [theme]);

  // The server is checked at start and when the app comes back to the front, never on a timer.
  useEffect(() => {
    const look = () => {
      checkServer();
      void api.checkNewEpisodes().catch(() => {});
    };
    look();
    const focus = win.onFocusChanged(({ payload }) => payload && look());
    const file = listen<string>('open-file', (e) => {
      // A second file replaces the one that plays: close first, then open on the next turn.
      setPlaying(null);
      const key = `file:${++playSeq.current}:${e.payload}`;
      setTimeout(() => setPlaying({ key, name: e.payload, startPlay: api.playFile }));
    });
    const dropped = listen<string>('message', (e) => toast(e.payload));
    const dragging = getCurrentWebview().onDragDropEvent(({ payload }) => setDropping(payload.type === 'enter' || payload.type === 'over'));
    return () => void Promise.all([focus, file, dropped, dragging]).then((stops) => stops.forEach((s) => s()));
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && big && !playing && page.name === 'home') {
        e.preventDefault();
        setBig(false);
        return;
      }
      const lower = e.key.toLowerCase();
      const name = (e.ctrlKey ? 'ctrl+' : '') + e.key;
      if (e.ctrlKey && !e.altKey && !e.shiftKey) {
        if (lower === 'k') {
          setPalette((p) => !p && !playing);
          e.preventDefault();
          return;
        }
        if (e.key === ',') {
          go({ name: 'settings' });
          e.preventDefault();
          return;
        }
        if (e.key === '1') {
          go({ name: 'home' });
          e.preventDefault();
          return;
        }
        if (e.key === '2') {
          go({ name: 'discover' });
          e.preventDefault();
          return;
        }
        if (e.key === '3') {
          go({ name: 'library' });
          e.preventDefault();
          return;
        }
        if (e.key === '4') {
          go({ name: 'downloads' });
          e.preventDefault();
          return;
        }
        if (e.key === '5' && showCalendar) {
          go({ name: 'calendar' });
          e.preventDefault();
          return;
        }
        if (e.key === '6') {
          go({ name: 'addons' });
          e.preventDefault();
          return;
        }
      }
      if (e.altKey && e.key === 'ArrowLeft') {
        step(-1);
        e.preventDefault();
        return;
      }
      if (e.altKey && e.key === 'ArrowRight') {
        step(1);
        e.preventDefault();
        return;
      }
      if (e.key === 'Escape' && asking) {
        setAsking(null);
        return;
      }
      if (e.key === 'Escape' && !playing && !palette) {
        if (preview) {
          setPreview(null);
          return;
        }
        const tag = (e.target as HTMLElement | null)?.tagName;
        if (tag !== 'INPUT' && tag !== 'TEXTAREA' && (page.name === 'title' || page.name === 'search') && canGoBack(history)) {
          step(-1);
          e.preventDefault();
        }
        return;
      }
      if (e.key === '/' && !e.ctrlKey && !e.altKey && !playing) {
        const tag = (e.target as HTMLElement | null)?.tagName;
        if (tag !== 'INPUT' && tag !== 'TEXTAREA') {
          setPalette(true);
          e.preventDefault();
        }
        return;
      }
      if (BROWSER_KEYS.test(name)) e.preventDefault();
    };
    const onMouse = (e: MouseEvent) => {
      if (e.button !== 3 && e.button !== 4) return;
      e.preventDefault();
      if (playing) setPlaying(null);
      else step(e.button === 3 ? -1 : 1);
    };
    const onMenu = (e: MouseEvent) =>
      e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.preventDefault();
    addEventListener('keydown', onKey);
    addEventListener('mouseup', onMouse);
    addEventListener('contextmenu', onMenu);
    return () => {
      removeEventListener('keydown', onKey);
      removeEventListener('mouseup', onMouse);
      removeEventListener('contextmenu', onMenu);
    };
  }, [playing, palette, preview, asking, page.name, history, go, step, big]);

  // Restore saved scroll position when navigating Back / Forward, or scroll to top on new pages.
  useEffect(() => {
    const el = pageElement.current;
    if (!el) return;
    const saved = scrollMap.current.get(history.at) ?? 0;
    el.scrollTop = saved;
    if (saved === 0) return;

    let cancelled = false;
    const onUserScroll = () => {
      cancelled = true;
    };
    el.addEventListener('wheel', onUserScroll, { once: true, passive: true });
    const raf = requestAnimationFrame(() => {
      if (!cancelled && pageElement.current) pageElement.current.scrollTop = saved;
    });
    const retry = window.setTimeout(() => {
      if (!cancelled && pageElement.current) pageElement.current.scrollTop = saved;
    }, 120);
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
      clearTimeout(retry);
      el.removeEventListener('wheel', onUserScroll);
    };
  }, [history.at, page]);

  // Consume one-shot autoPlay after TitlePage mounts so closing the player or Back/Forward won't replay.
  useEffect(() => {
    if (!playing && !profiles.locked && shouldAutoPlay(history)) {
      setHistory(consumeAutoPlay);
    }
  }, [playing, profiles.locked, history]);

  const openTitle = useCallback(
    (t: api.Title, opts?: { videoId?: string | null; autoPlay?: boolean }) => {
      go(
        {
          name: 'title',
          type: t.type,
          id: t.id,
          title: t.name,
          videoId: opts?.videoId ?? null,
        },
        opts?.autoPlay,
      );
    },
    [go],
  );

  const openSearch = useCallback(
    (query: string) => {
      const clean = query.trim();
      if (clean) go({ name: 'search', query: clean });
    },
    [go],
  );

  const playSource = useCallback(
    (
      title: api.Title,
      videoId: string,
      displayName: string,
      source: api.StreamItem,
      fromStart = false,
      opts?: { startMs?: number; onlySource?: boolean },
    ) => {
      const onlySource = opts?.onlySource ?? false;
      const local = finishedDownloadFor(downloadItemsRef.current, title.id, videoId, source, onlySource);
      const key = `source:${++playSeq.current}:${videoId}`;
      setPlaying({
        key,
        name: displayName,
        startPlay: () => api.playSource(title, videoId, displayName, source, fromStart, opts?.startMs, true, onlySource),
        what: { title, videoId, source: local?.source ?? source },
      });
    },
    [],
  );

  const playLocal = useCallback((entry: api.LocalEntry) => {
    const key = `local:${++playSeq.current}:${entry.path}`;
    const displayName = entry.title?.name || entry.name;
    setPlaying({
      key,
      name: displayName,
      startPlay: () => api.playLocal(entry.path),
    });
  }, []);

  const playDownload = useCallback((item: api.DownloadItem) => {
    const key = `download:${++playSeq.current}:${item.id}`;
    const displayName = formatDownloadMediaTitle(item);
    setPlaying({
      key,
      name: displayName,
      startPlay: () => api.playDownload(item.id),
      what: { title: item.title, videoId: item.videoId, source: item.source },
    });
  }, []);

  const downloadsStore = useMemo<DownloadsStore>(
    () => ({
      items: downloadItems,
      summary: downloadSummary,
      loading: downloadsLoading,
      error: downloadsError,
      refresh: refreshDownloads,
      pause: async (ids: string[]) => {
        if (!ids.length) return;
        try {
          await api.downloadPause(ids);
        } catch (err) {
          toast(friendlyError(err, 'Try again in a moment.'));
        } finally {
          refreshDownloads();
        }
      },
      resume: async (ids: string[]) => {
        if (!ids.length) return;
        try {
          await api.downloadResume(ids);
        } catch (err) {
          toast(friendlyError(err, 'Try again in a moment.'));
        } finally {
          refreshDownloads();
        }
      },
      remove: async (ids: string[], deleteFile: boolean) => {
        if (!ids.length) return;
        try {
          await api.downloadRemove(ids, deleteFile);
          if (deleteFile) {
            toast(
              ids.length === 1
                ? 'Removed and moved file to the Recycle Bin.'
                : `Removed ${ids.length} downloads and moved finished files to the Recycle Bin.`,
            );
          } else {
            toast(ids.length === 1 ? 'Removed from downloads.' : `Removed ${ids.length} downloads.`);
          }
        } catch (err) {
          toast(friendlyError(err, 'Try again in a moment.'));
        } finally {
          refreshDownloads();
        }
      },
      clearDone: async () => {
        try {
          await api.downloadClearDone();
          toast('Cleared finished downloads.');
        } catch (err) {
          toast(friendlyError(err, 'Try again in a moment.'));
        } finally {
          refreshDownloads();
        }
      },
      reveal: async (id: string) => {
        try {
          await api.downloadReveal(id);
        } catch (err) {
          toast(friendlyError(err, 'Check that the file is still in your download folder.'));
        }
      },
      openFolder: async () => {
        try {
          await api.downloadFolderOpen();
        } catch (err) {
          toast(friendlyError(err, 'Check that your download folder is accessible.'));
        }
      },
      play: playDownload,
      add: async (title: api.Title, video: api.Video | null, source: api.StreamItem) => {
        const videoId = video?.id ?? title.id;
        if (findSourceDownload(downloadItemsRef.current, title.id, videoId, source)) return 'existing';
        try {
          const added = await api.downloadAdd(title, video, source);
          downloadItemsRef.current = [added, ...downloadItemsRef.current];
          setDownloadItems(downloadItemsRef.current);
          refreshDownloads();
          return 'added';
        } catch (err) {
          toast(friendlyError(err, 'Try again in a moment.'));
          refreshDownloads();
          return 'error';
        }
      },
    }),
    [downloadItems, downloadSummary, downloadsLoading, downloadsError, refreshDownloads, playDownload],
  );

  const lib = useMemo<LibraryActions>(
    () => ({
      signedIn,
      inLibrary,
      watchedIds,
      onSignIn: () => go({ name: 'signin' }),
      preview: setPreview,
      toggleLibrary: (title: api.Title) => {
        if (!signedIn) {
          toast('Sign in to save titles to your library.');
          return;
        }
        const next = !inLibrary.has(title.id);
        setInLibrary((prev) => {
          const copy = new Set(prev);
          if (next) copy.add(title.id);
          else copy.delete(title.id);
          return copy;
        });
        void api.editLibrary([title], { kind: 'added', value: next }).then(
          () => {
            toast(next ? `Added "${title.name}" to your library` : `Removed "${title.name}" from your library`);
            refreshLibrary();
          },
          (err) => {
            toast(friendlyError(err, 'Try again in a moment.'));
            refreshLibrary();
          },
        );
      },
      toggleWatched: (title: api.Title) => {
        if (!signedIn) {
          toast('Sign in to mark titles watched.');
          return;
        }
        const next = !watchedIds.has(title.id);
        setWatchedIds((prev) => {
          const copy = new Set(prev);
          if (next) copy.add(title.id);
          else copy.delete(title.id);
          return copy;
        });
        void api.editLibrary([title], { kind: 'watched', value: next }).then(
          () => {
            toast(next ? `Marked "${title.name}" watched` : `Marked "${title.name}" unwatched`);
            refreshLibrary();
          },
          (err) => {
            toast(friendlyError(err, 'Try again in a moment.'));
            refreshLibrary();
          },
        );
      },
    }),
    [signedIn, inLibrary, watchedIds, go, refreshLibrary],
  );

  const commands = useMemo<Command[]>(
    () => [
      ...TABS.map((t) => ({ name: `Go to ${t.label}`, run: () => go({ name: t.name }) })),
      { name: 'Open Settings', run: () => go({ name: 'settings' }) },
      { name: 'Big screen', run: () => setBig((on) => !on) },
      { name: narrow ? 'Expand the side bar' : 'Collapse the side bar', run: toggleRail },
      {
        name: 'Pause all downloads',
        run: () =>
          void downloadsStore.pause(
            downloadItems
              .filter((item) => item.state === 'running' || item.state === 'queued')
              .map((item) => item.id),
          ),
      },
      {
        name: 'Resume all downloads',
        run: () =>
          void downloadsStore.resume(
            downloadItems
              .filter((item) => item.state === 'paused' || item.state === 'failed')
              .map((item) => item.id),
          ),
      },
      {
        name: prefs.hero === 'off' ? 'Show Home featured banner' : 'Hide Home featured banner',
        run: () => updatePref('hero', prefs.hero === 'off' ? 'on' : 'off'),
      },
      ...THEMES.map((t) => ({ name: `Theme: ${t.name}`, run: () => pickTheme(t.id) })),
      signedIn
        ? { name: 'Sign out', run: () => void api.signOut().then(() => accountChanged(false)) }
        : { name: 'Sign in', run: () => go({ name: 'signin' }) },
      { name: 'Close Velocine', run: () => void win.close() },
    ],
    [narrow, signedIn, prefs.hero, go, toggleRail, pickTheme, accountChanged, updatePref, downloadsStore, downloadItems],
  );

  useGamepad({
    playing: Boolean(playing),
    big,
    onBack: () => {
      if (activeOverlay()) sendKey('Escape', document.activeElement ?? window);
      else if (preview) setPreview(null);
      else if (palette) setPalette(false);
      else if (canGoBack(history)) step(-1);
    },
    onSearch: () => setPalette(true),
    onSwitchPage: (delta) => {
      const tabs = TABS.filter((tab) => tab.name !== 'calendar' || showCalendar).map((tab) => tab.name);
      const index = tabs.indexOf(page.name as (typeof tabs)[number]);
      const next = index < 0 ? (delta > 0 ? 0 : tabs.length - 1) : (index + delta + tabs.length) % tabs.length;
      go({ name: tabs[next] });
    },
    onToggleBig: () => setBig((on) => !on),
  });

  // Closing to the tray ends the video.
  useEffect(() => {
    const stop = listen('player-closed', () => {
      setPlaying(null);
      refreshLibrary();
    });
    return () => void stop.then((s) => s());
  }, [refreshLibrary]);

  // Ask what to do when closing the window while downloads are running.
  useEffect(() => {
    const stop = api.onAskClose(() => {
      setAskCloseOpen(true);
    });
    return () => void stop.then((s) => s());
  }, []);

  // Capture Escape and block player/app shortcuts while the close dialog is open.
  useLayoutEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'F11' && !playing) {
        e.preventDefault();
        e.stopImmediatePropagation();
        setBig((on) => !on);
        return;
      }
      if (!askCloseOpenRef.current) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        setAskCloseOpen(false);
        return;
      }
      e.stopImmediatePropagation();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [playing]);

  const handleCloseToTray = useCallback(async (always: boolean) => {
    if (always) {
      setPrefs((prev) => (prev.closeButton === 'tray' ? prev : { ...prev, closeButton: 'tray' }));
      await api.setPref('closeButton', 'tray').catch(() => {});
    }
    setAskCloseOpen(false);
    try {
      await api.closeToTray();
    } catch (err) {
      toast(friendlyError(err, 'Could not move Velocine to the tray.'));
    }
  }, []);

  const handleCloseQuit = useCallback(async (always: boolean) => {
    if (always) {
      setPrefs((prev) => (prev.closeButton === 'quit' ? prev : { ...prev, closeButton: 'quit' }));
      await api.setPref('closeButton', 'quit').catch(() => {});
    }
    setAskCloseOpen(false);
    try {
      await api.quitApp();
    } catch (err) {
      toast(friendlyError(err, 'Could not quit Velocine.'));
    }
  }, []);

  const unfinishedDownloads = useMemo(() => unfinishedDownloadCount(downloadItems), [downloadItems]);

  const closeDialog = (
    <CloseDownloadsDialog
      open={askCloseOpen}
      onTray={handleCloseToTray}
      onQuit={handleCloseQuit}
      onCancel={() => setAskCloseOpen(false)}
    />
  );

  const openProfile = (profile: api.Profile) => {
    if (profile.pin) setAsking(profile.id);
    else void api.profileOpen(profile.id, null).then(onReopen).catch((e) => toast(String(e)));
  };

  const dropVeil = dropping && (
    <div class="drop-veil" aria-hidden="true">
      <strong>{playing ? 'Drop subtitles or another video' : 'Drop a video to play it'}</strong>
    </div>
  );

  // The video is under the page, so nothing of the app may cover it.
  if (playing) {
    return (
      <>
        <Player
          playKey={playing.key}
          name={playing.name}
          startPlay={playing.startPlay}
          what={playing.what}
          downloads={downloadsStore}
          autoNext={prefs.autoNext !== 'no'}
          skipStep={normalizeSkipStep(prefs.skipStep)}
          fullscreenScreen={prefs.fullscreenScreen}
          big={big}
          skipMode={normalizeSkipMode(prefs.skipMode)}
          subtitlesOff={prefs.subtitles === 'off'}
          onPlay={(title, videoId, name, source, opts) =>
            playSource(title, videoId, name, source, false, opts)
          }
          onClose={() => {
            setPlaying(null);
            refreshLibrary();
          }}
        />
        {closeDialog}
        {dropVeil}
        <ToastHost />
      </>
    );
  }

  if (profiles.locked) {
    return (
      <div class="locked">
        <header data-tauri-drag-region><WindowButtons /></header>
        <ProfileGate profiles={profiles} chosen={profiles.current} onOpened={onReopen} />
        {closeDialog}
        <ToastHost />
      </div>
    );
  }

  return (
    <div class={`app ${narrow ? 'narrow' : ''} ${!backdrop || theme.id === 'oled' ? 'solid' : ''}`}>
      <header class="topbar" data-tauri-drag-region>
        <div class="brand" data-tauri-drag-region>
          <img src={brand} alt="" width={42} height={28} data-tauri-drag-region />
          <span data-tauri-drag-region>Velocine</span>
        </div>
        <button class="icon-button" title="Back (Alt+Left)" aria-label="Back" disabled={!canGoBack(history)} onClick={() => step(-1)}>
          <ArrowLeft size={18} />
        </button>
        <button class="icon-button" title="Forward (Alt+Right)" aria-label="Forward" disabled={!canGoForward(history)} onClick={() => step(1)}>
          <ArrowRight size={18} />
        </button>
        <div class="middle" data-tauri-drag-region>
          <button
            class={`search-box ${page.name === 'search' ? 'has-query' : ''}`}
            onClick={() => setPalette(true)}
            aria-label="Search titles or open command palette"
          >
            <Search size={16} />
            <span>{page.name === 'search' ? page.query : 'Search titles or type a command'}</span>
            <kbd>Ctrl K</kbd>
          </button>
        </div>
        <TopbarDownloadButton store={downloadsStore} onOpenDownloads={() => go({ name: 'downloads' })} />
        <button class="status" title="Streaming server" onClick={() => go({ name: 'settings' })}>
          <i class={`dot ${online ? 'on' : ''}`} />
          <span>{online === null ? 'Checking server' : online ? 'Server online' : 'Server offline'}</span>
        </button>
        {profiles.list.length > 1 && (
          <ProfileButton
            profiles={profiles}
            onOpen={openProfile}
            onManage={() => go({ name: 'settings' })}
          />
        )}
        <WindowButtons />
      </header>

      <nav class="rail" aria-label="Pages">
        {TABS.filter((t) => t.name !== 'calendar' || showCalendar).map((t, idx) => {
          const badge = t.name === 'downloads' && unfinishedDownloads > 0 ? formatBadgeCount(unfinishedDownloads) : '';
          const ariaLabel = badge ? `${t.label} (${unfinishedDownloads} unfinished)` : t.label;
          return (
            <button
              key={t.name}
              title={narrow ? `${ariaLabel} (Ctrl+${idx + 1})` : undefined}
              aria-label={ariaLabel}
              aria-current={page.name === t.name ? 'page' : undefined}
              onClick={() => go({ name: t.name })}
            >
              <t.icon size={18} />
              <span>{t.label}</span>
              {badge && (
                <b class="dl-rail-badge" aria-hidden="true">
                  {badge}
                </b>
              )}
            </button>
          );
        })}
        <div class="space" data-tauri-drag-region />
        {updates.update && (
          <UpdateRailItem updates={updates} narrow={narrow} onOpenSettings={() => go({ name: 'settings' })} />
        )}
        <button
          title={narrow ? 'Settings (Ctrl+,)' : undefined}
          aria-label="Settings"
          aria-current={page.name === 'settings' ? 'page' : undefined}
          onClick={() => go({ name: 'settings' })}
        >
          <Cog size={18} />
          <span>Settings</span>
        </button>
        <button
          title={narrow ? 'Big screen (F11)' : undefined}
          aria-label="Big screen"
          aria-pressed={big}
          onClick={() => setBig((on) => !on)}
        >
          <Tv size={18} />
          <span>Big screen</span>
        </button>
        <button
          title={narrow ? 'Expand' : undefined}
          aria-label={narrow ? 'Expand the side bar' : 'Collapse the side bar'}
          onClick={toggleRail}
        >
          {narrow ? <PanelLeftOpen size={18} /> : <PanelLeftClose size={18} />}
          <span>Collapse</span>
        </button>
      </nav>

      <main
        class="page"
        ref={pageElement}
        tabIndex={-1}
        onScroll={(e) => scrollMap.current.set(history.at, e.currentTarget.scrollTop)}
      >
        {page.name === 'home' && (
          <Home lib={lib} prefs={prefs} onPref={updatePref} onOpenTitle={openTitle} />
        )}
        {page.name === 'discover' && (
          <Discover lib={lib} prefs={prefs} onPref={updatePref} onOpenTitle={openTitle} />
        )}
        {page.name === 'library' && (
          <Library
            lib={lib}
            onLibraryChanged={refreshLibrary}
            onOpenTitle={(t) => openTitle(t)}
            onPlayLocal={playLocal}
            downloads={downloadsStore}
          />
        )}
        {page.name === 'downloads' && (
          <Downloads
            store={downloadsStore}
            onOpenDiscover={() => go({ name: 'discover' })}
          />
        )}
        {page.name === 'calendar' && (
          <Calendar onOpenTitle={openTitle} onOpenDiscover={() => go({ name: 'discover' })} />
        )}
        {page.name === 'addons' && (
          <Addons signedIn={signedIn} onSignIn={() => go({ name: 'signin' })} />
        )}
        {page.name === 'search' && (
          <SearchPage
            query={page.query}
            lib={lib}
            onOpenTitle={(t) => openTitle(t)}
          />
        )}
        {page.name === 'title' && (
          <TitlePage
            key={`${page.type}:${page.id}:${page.videoId ?? ''}`}
            type={page.type}
            id={page.id}
            name={page.title}
            initialVideoId={page.videoId}
            autoPlay={shouldAutoPlay(history)}
            lib={lib}
            downloads={downloadsStore}
            onOpenDownloads={() => go({ name: 'downloads' })}
            onOpenAddons={() => go({ name: 'addons' })}
            onLibraryChanged={refreshLibrary}
            onOpenTitle={(t) => openTitle(t)}
            onSearch={openSearch}
            onPlaySource={playSource}
          />
        )}
        {page.name === 'signin' && (
          <SignIn
            onSignedIn={() => accountChanged(true)}
            onOffline={() => {
              updatePref('offline', 'yes');
              scrollMap.current.clear();
              setHistory(newHistory({ name: 'home' }));
            }}
          />
        )}
        {page.name === 'settings' && (
          <Settings
            signedIn={signedIn}
            profiles={profiles}
            onProfiles={setProfiles}
            onOpenProfile={openProfile}
            onReopen={onReopen}
            theme={theme.id}
            heroOn={prefs.hero !== 'off'}
            autoNext={prefs.autoNext !== 'no'}
            skipStep={normalizeSkipStep(prefs.skipStep)}
            subtitlesOn={prefs.subtitles !== 'off'}
            skipMode={normalizeSkipMode(prefs.skipMode)}
            onSkipMode={(mode) => updatePref('skipMode', mode)}
            skipOnline={prefs.skipOnline !== 'no'}
            onSkipOnline={(on) => updatePref('skipOnline', on ? 'yes' : 'no')}
            fullscreenScreen={prefs.fullscreenScreen ?? ''}
            onFullscreenScreen={(name) => updatePref('fullscreenScreen', name)}
            closeButton={normalizeCloseButtonPref(prefs.closeButton)}
            downloadFolder={downloadSummary.folder || prefs.downloadFolder || ''}
            version={start.version}
            autoUpdate={autoUpdate}
            hdr={prefs.hdr !== 'no'}
            onHdr={(on) => updatePref('hdr', on ? 'yes' : 'no')}
            rtx={prefs.rtx === 'yes'}
            onRtx={(on) => updatePref('rtx', on ? 'yes' : 'no')}
            showCalendar={showCalendar}
            onShowCalendar={(on) => updatePref('calendar', on ? 'yes' : 'no')}
            episodeNotices={prefs.episodeNotices !== 'no'}
            onEpisodeNotices={(on) => updatePref('episodeNotices', on ? 'yes' : 'no')}
            onAutoUpdate={(on) => updatePref('autoUpdate', on ? 'yes' : 'no')}
            updates={updates}
            server={prefs.server}
            online={online}
            onTheme={pickTheme}
            onHero={(on) => updatePref('hero', on ? 'on' : 'off')}
            onAutoNext={(on) => updatePref('autoNext', on ? 'yes' : 'no')}
            onSkipStep={(s) => updatePref('skipStep', String(s))}
            onSubtitles={(on) => updatePref('subtitles', on ? 'on' : 'off')}
            onCloseButton={(val) => updatePref('closeButton', val)}
            onDownloadFolder={(folder) => {
              setDownloadSummary((prev) => ({ ...prev, folder }));
              setPrefs((prev) => (prev.downloadFolder === folder ? prev : { ...prev, downloadFolder: folder }));
              refreshDownloads();
            }}
            onServer={(a) => {
              updatePref('server', a);
              setOnline(null);
              checkServer();
            }}
            onSignIn={() => go({ name: 'signin' })}
            onSignedOut={() => accountChanged(false)}
          />
        )}
      </main>

      {palette && (
        <Palette
          commands={commands}
          initialQuery={page.name === 'search' ? page.query : undefined}
          onClose={() => setPalette(false)}
          onTitle={(t) => openTitle(t)}
          onSearch={openSearch}
        />
      )}

      {closeDialog}

      {preview && (
        <div class="floating-preview">
          <PreviewDrawer
            title={preview}
            lib={lib}
            onOpen={() => openTitle(preview)}
            onPlay={() => openTitle(preview, { autoPlay: true })}
            onHide={() => setPreview(null)}
          />
        </div>
      )}
      {asking && (
        <div class="veil confirm-veil" onMouseDown={(e) => e.target === e.currentTarget && setAsking(null)}>
          <ProfileGate profiles={profiles} chosen={asking} onOpened={onReopen} onCancel={() => setAsking(null)} />
        </div>
      )}
      <UpdateDialog updates={updates} />
      {dropVeil}
      <ToastHost />
    </div>
  );
}

function WindowButtons() {
  const [maximized, setMaximized] = useState(false);
  useEffect(() => {
    const read = () => void win.isMaximized().then(setMaximized);
    read();
    const stop = win.onResized(read);
    return () => void stop.then((s) => s());
  }, []);
  return (
    <div class="caption">
      <button aria-label="Minimize" onClick={() => void win.minimize()}><Minus size={16} strokeWidth={1.5} /></button>
      <button aria-label={maximized ? 'Restore' : 'Maximize'} onClick={() => void win.toggleMaximize()}>
        {maximized ? <Copy size={13} strokeWidth={1.5} class="flip" /> : <Square size={13} strokeWidth={1.5} />}
      </button>
      <button class="close" aria-label="Close" onClick={() => void win.close()}><X size={17} strokeWidth={1.5} /></button>
    </div>
  );
}
