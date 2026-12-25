import { listen } from '@tauri-apps/api/event';
import { enterFullscreen, leaveFullscreen } from './fullscreen';
import {
  Activity,
  ArrowLeft,
  Cast,
  Download,
  Ellipsis,
  Gauge,
  Languages,
  Layers,
  ListVideo,
  Maximize,
  Minimize,
  Pause,
  PictureInPicture2,
  Play,
  Proportions,
  RotateCcw,
  RotateCw,
  SkipForward,
  Volume2,
  VolumeX,
} from 'lucide-preact';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import * as api from './api';
import type { DownloadsStore } from './Downloads';
import { findDoneDownloadForVideo } from './downloadsText';
import { Menu, type MenuAnchor, type MenuItem } from './Menu';
import { friendlyError } from './pages';
import { EpisodesDrawer, MiniPlayer, SourcesDrawer, UpNextCard } from './PlayerDrawers';
import {
  activeLanguageLabel,
  chapterAt,
  subtitlePositionForControls,
  segmentAt,
  type SkipMode,
  skipSegments,
  clampBubbleX,
  cycleSubtitleTrack,
  DEFAULT_SETTINGS,
  type DrawerKind,
  episodeBefore,
  FIT_MODES,
  fitLabel,
  formatDelay,
  formatEpisodeDisplayName,
  formatRemaining,
  formatSpeed,
  formatSubtitleTrack,
  hoverBucket,
  isTextInput,
  keptSettings,
  type LanguageChoice,
  languageChoices,
  matchEpisodeSource,
  nextFit,
  type PanelKind,
  playerEpisodeSubtitle,
  type PlayerSettings,
  type PlayingWhat,
  previousAction,
  shouldAutoAdvance,
  stepSpeed,
  upNextSecondsLeft,
} from './playerHelpers';
import { AudioPanel, CastPanel, PlayerPanel, SpeedPanel, StatsCard, SubtitlesPanel } from './PlayerPanels';
import { clock } from './shell';
import { toast } from './Toast';

const REST_AFTER = 2500;
const FEEDBACK_MS = 900;
const HOVER_DELAY_MS = 120;
const TIME_LEFT_KEY = 'velocine.player.timeLeft';

function readTimeLeftPref(): boolean {
  try {
    return localStorage.getItem(TIME_LEFT_KEY) === '1';
  } catch {
    return false;
  }
}

function writeTimeLeftPref(on: boolean) {
  try {
    localStorage.setItem(TIME_LEFT_KEY, on ? '1' : '0');
  } catch {
    // Ignore storage failures in restricted contexts.
  }
}

interface OpenPanel {
  kind: PanelKind;
  byKey: boolean;
}

type OpenDrawer =
  | {
      kind: 'sources';
      byKey: boolean;
      targetVideo?: api.Video | null;
      initialStreams?: api.StreamItem[] | null;
    }
  | {
      kind: 'episodes';
      byKey: boolean;
    };

interface HoverSeek {
  time: number;
  pointerX: number;
  trackWidth: number;
}

type TriggerKind = PanelKind | DrawerKind;

const PANEL_TITLES: Record<PanelKind, string> = {
  subtitles: 'Subtitles',
  audio: 'Audio',
  speed: 'Speed',
  cast: 'Cast to a TV',
};

function LoadingLogo(props: { logo: string; name: string; torrent: boolean; onBroken: () => void }) {
  const [percent, setPercent] = useState(() => (props.torrent ? 0 : 100));

  useEffect(() => {
    if (!props.torrent) {
      setPercent(100);
      return;
    }
    setPercent(0);
    let cancelled = false;
    let timer = 0;
    const poll = () => {
      void api.loadingProgress().then(
        (p) => {
          if (cancelled) return;
          if (p !== null && Number.isFinite(p)) {
            setPercent((prev) => Math.max(prev, Math.min(100, p)));
          }
          timer = window.setTimeout(poll, 500);
        },
        () => {
          if (!cancelled) timer = window.setTimeout(poll, 500);
        },
      );
    };
    poll();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [props.torrent]);

  return (
    <>
      <div
        class="loading-logo"
        role="progressbar"
        aria-label="Loading"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={props.torrent ? Math.round(percent) : undefined}
      >
        <img class="loading-logo-base" src={props.logo} alt="" onError={props.onBroken} />
        <img
          class="loading-logo-fill"
          src={props.logo}
          alt=""
          style={{ clipPath: `inset(0 ${100 - percent}% 0 0)` }}
          onError={props.onBroken}
        />
      </div>
      <h2 class="loading-name">{props.name}</h2>
    </>
  );
}

/** The controls over the video. The video itself is a native window under this page. */
export function Player(props: {
  playKey?: string;
  name: string;
  startPlay?: () => Promise<void>;
  what?: PlayingWhat;
  autoNext?: boolean;
  skipStep: number;
  fullscreenScreen?: string;
  /** Big-screen mode: the app is full screen already and stays that way. */
  big: boolean;
  skipMode: SkipMode;
  subtitlesOff: boolean;
  onPlay?: (
    title: api.Title,
    videoId: string,
    name: string,
    source: api.StreamItem,
    opts?: { startMs?: number; onlySource?: boolean },
  ) => void;
  downloads: DownloadsStore;
  onClose: () => void;
}) {
  const playKey = props.playKey ?? props.name;
  const autoNext = props.autoNext !== false;
  const skipStep = props.skipStep;
  const isSeries = Boolean(props.what && props.what.title.type === 'series');

  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState('');
  const [paused, setPaused] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [buffered, setBuffered] = useState(0);
  const [volume, setVolume] = useState(100);
  const [tracks, setTracks] = useState<api.Track[]>([]);
  const [chapters, setChapters] = useState<api.Chapter[]>([]);
  const [onlineSegments, setOnlineSegments] = useState<api.SkipSegment[]>([]);
  const skippedByItself = useRef(new Set<number>());
  const [settings, setSettings] = useState<PlayerSettings>(DEFAULT_SETTINGS);

  const [full, setFull] = useState(false);
  const [mini, setMini] = useState(false);
  const [playerGeometry, setPlayerGeometry] = useState(0);
  const [playerSize, setPlayerSize] = useState(() => ({
    width: typeof window !== 'undefined' ? window.innerWidth : 0,
    height: typeof window !== 'undefined' ? window.innerHeight : 0,
  }));
  const [resting, setResting] = useState(false);
  const [overBars, setOverBars] = useState(false);
  const [scrubbing, setScrubbing] = useState(false);
  const [panel, setPanel] = useState<OpenPanel | null>(null);
  const [drawer, setDrawer] = useState<OpenDrawer | null>(null);
  const [moreAnchor, setMoreAnchor] = useState<MenuAnchor | null>(null);
  const [moreView, setMoreView] = useState<'root' | 'fit'>('root');
  const [rememberedSubId, setRememberedSubId] = useState<number | null>(null);
  const [logoBroken, setLogoBroken] = useState(false);
  const [showStats, setShowStats] = useState(false);
  const [stats, setStats] = useState<api.PlayerStats | null>(null);
  const [showRemaining, setShowRemaining] = useState(readTimeLeftPref);
  const [feedback, setFeedback] = useState('');
  const [skipped, setSkipped] = useState(0);
  const [hoverSeek, setHoverSeek] = useState<HoverSeek | null>(null);
  const [hoverImg, setHoverImg] = useState<string | null>(null);

  const [upNext, setUpNext] = useState<api.UpNext | null>(null);
  const [upNextRefused, setUpNextRefused] = useState(false);

  const [detail, setDetail] = useState<api.TitleDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState('');
  const [watchedIds, setWatchedIds] = useState<Set<string>>(() => new Set());

  const [addonSubs, setAddonSubs] = useState<api.AddonSubtitle[] | null>(null);
  const [addonLoading, setAddonLoading] = useState(false);
  const [activeAddonPrimary, setActiveAddonPrimary] = useState<number | null>(null);
  const [activeAddonSecondary, setActiveAddonSecondary] = useState<number | null>(null);
  const [devices, setDevices] = useState<api.AudioDevice[] | null>(null);
  const [devicesLoading, setDevicesLoading] = useState(false);

  const [casting, setCasting] = useState<api.CastState | null>(null);
  const [tvs, setTvs] = useState<api.CastDevice[] | null>(null);
  const [tvsError, setTvsError] = useState('');

  const lastVolume = useRef(100);
  const restTimer = useRef(0);
  const feedbackTimer = useRef(0);
  const skippedTimer = useRef(0);
  const addonLoadedRef = useRef(false);
  const upNextAskedRef = useRef(false);
  const fullscreenScreenRef = useRef(props.fullscreenScreen);
  fullscreenScreenRef.current = props.fullscreenScreen;
  const bigRef = useRef(props.big);
  bigRef.current = props.big;
  const listenerReadyRef = useRef<Promise<unknown>>(Promise.resolve());
  const detailTitleKeyRef = useRef('');
  const detailSeqRef = useRef(0);
  const prevLookupSeqRef = useRef(0);
  const addingDownloadRef = useRef(false);

  // Hover picture state: 120 ms rest, one request at a time, newest wins, 10 s buckets.
  const hoverCacheRef = useRef<Map<number, string>>(new Map());
  const hoverTimerRef = useRef(0);
  const hoverReqIdRef = useRef(0);
  const hoverInFlightIdRef = useRef(0);
  const hoverWantedRef = useRef<number | null>(null);
  const hoverCurrentBucketRef = useRef<number | null>(null);
  const hoverBlockedRef = useRef(false);

  const panelRef = useRef<HTMLDivElement>(null);
  const drawerRef = useRef<HTMLDivElement>(null);
  const bubbleRef = useRef<HTMLDivElement>(null);
  const moreBtnRef = useRef<HTMLButtonElement>(null);
  const subtitlesExpandedBtnRef = useRef<HTMLButtonElement>(null);
  const subtitlesCompactBtnRef = useRef<HTMLButtonElement>(null);
  const triggerRefs = useRef<Record<TriggerKind, HTMLButtonElement | null>>({
    subtitles: null,
    audio: null,
    speed: null,
    cast: null,
    sources: null,
    episodes: null,
  });
  const lastPanelKind = useRef<PanelKind | null>(null);
  const lastDrawerKind = useRef<DrawerKind | null>(null);
  const returnPanelFocusRef = useRef(false);
  const returnDrawerFocusRef = useRef(false);
  const lastSentSideRoomRef = useRef(-1);

  // Live refs for event listeners and async callbacks.
  const playKeyRef = useRef(playKey);
  playKeyRef.current = playKey;
  const whatRef = useRef(props.what);
  whatRef.current = props.what;
  const startPlayRef = useRef(props.startPlay);
  startPlayRef.current = props.startPlay;
  const onPlayRef = useRef(props.onPlay);
  onPlayRef.current = props.onPlay;
  const onCloseRef = useRef(props.onClose);
  onCloseRef.current = props.onClose;
  const autoNextRef = useRef(autoNext);
  autoNextRef.current = autoNext;
  // Starts with the choice in Settings; a choice in the player then counts for the next episodes.
  const subtitlesOffRef = useRef(props.subtitlesOff);
  const timeRef = useRef(time);
  timeRef.current = time;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const durationRef = useRef(duration);
  durationRef.current = duration;
  const fullRef = useRef(full);
  fullRef.current = full;
  const miniRef = useRef(mini);
  miniRef.current = mini;
  const playerRootRef = useRef<HTMLDivElement>(null);
  const controlsRef = useRef<HTMLDivElement>(null);
  const upNextRef = useRef(upNext);
  upNextRef.current = upNext;
  const upNextRefusedRef = useRef(upNextRefused);
  upNextRefusedRef.current = upNextRefused;
  const detailRef = useRef(detail);
  detailRef.current = detail;

  const keepShown =
    !loaded ||
    paused ||
    casting !== null ||
    panel !== null ||
    drawer !== null ||
    moreAnchor !== null ||
    overBars ||
    scrubbing;
  const keepShownRef = useRef(keepShown);
  keepShownRef.current = keepShown;

  function wake() {
    setResting(false);
    clearTimeout(restTimer.current);
    if (!keepShownRef.current) {
      restTimer.current = window.setTimeout(() => setResting(true), REST_AFTER);
    }
  }

  /** The source of an episode's finished download: it plays without asking the addons first. */
  function downloadedSource(videoId: string): api.StreamItem | null {
    const currentWhat = whatRef.current;
    return currentWhat
      ? (findDoneDownloadForVideo(props.downloads.items, currentWhat.title.id, videoId)?.source ?? null)
      : null;
  }
  const downloadedSourceRef = useRef(downloadedSource);
  downloadedSourceRef.current = downloadedSource;

  /** Skips and says by how much; quick presses the same way add up. */
  function skip(seconds: number) {
    void api.seekBy(seconds);
    clearTimeout(skippedTimer.current);
    skippedTimer.current = window.setTimeout(() => setSkipped(0), FEEDBACK_MS);
    setSkipped((sum) => (Math.sign(sum) === Math.sign(seconds) ? sum + seconds : seconds));
  }

  function showFeedback(text: string) {
    setFeedback(text);
    clearTimeout(feedbackTimer.current);
    feedbackTimer.current = window.setTimeout(() => setFeedback(''), FEEDBACK_MS);
  }

  function clearHover() {
    clearTimeout(hoverTimerRef.current);
    hoverCurrentBucketRef.current = null;
    hoverWantedRef.current = null;
    setHoverSeek(null);
    setHoverImg(null);
  }

  function pumpHover() {
    if (hoverInFlightIdRef.current !== 0 || hoverBlockedRef.current) return;
    const target = hoverWantedRef.current;
    if (target === null) return;
    hoverWantedRef.current = null;

    const cached = hoverCacheRef.current.get(target);
    if (cached) {
      if (hoverCurrentBucketRef.current === target) setHoverImg(cached);
      return;
    }

    const reqId = ++hoverReqIdRef.current;
    hoverInFlightIdRef.current = reqId;
    const reqKey = playKeyRef.current;

    void api
      .hoverPicture(target)
      .then(
        (pic) => pic ?? null,
        () => null,
      )
      .then((pic) => {
        if (hoverInFlightIdRef.current === reqId) hoverInFlightIdRef.current = 0;
        if (playKeyRef.current !== reqKey) return;
        if (pic) {
          hoverCacheRef.current.set(target, pic);
          if (hoverCurrentBucketRef.current === target) setHoverImg(pic);
        } else if (whatRef.current?.source.infoHash && hoverCacheRef.current.size === 0) {
          hoverBlockedRef.current = true;
          hoverWantedRef.current = null;
          return;
        }
        if (hoverWantedRef.current !== null && !hoverBlockedRef.current) {
          pumpHover();
        }
      });
  }

  function handleSeekHover(hoverTime: number, pointerX: number, trackWidth: number) {
    setHoverSeek({ time: hoverTime, pointerX, trackWidth });
    const bucket = hoverBucket(hoverTime, durationRef.current);
    const prevBucket = hoverCurrentBucketRef.current;
    hoverCurrentBucketRef.current = bucket;

    const cached = hoverCacheRef.current.get(bucket);
    if (cached) {
      clearTimeout(hoverTimerRef.current);
      hoverWantedRef.current = null;
      setHoverImg(cached);
      return;
    }
    if (prevBucket !== bucket) {
      setHoverImg(null);
    }
    if (hoverBlockedRef.current) return;

    clearTimeout(hoverTimerRef.current);
    hoverTimerRef.current = window.setTimeout(() => {
      if (hoverCurrentBucketRef.current !== bucket) return;
      hoverWantedRef.current = bucket;
      pumpHover();
    }, HOVER_DELAY_MS);
  }

  async function fullscreen(on: boolean) {
    if (bigRef.current) return;
    if (on && miniRef.current) {
      await api.setMini(false);
      setMini(false);
      miniRef.current = false;
    }
    await (on ? enterFullscreen(fullscreenScreenRef.current) : leaveFullscreen());
    setFull(on);
    fullRef.current = on;
  }

  async function setMiniMode(on: boolean) {
    if (on === miniRef.current || bigRef.current) return;
    if (on) {
      if (fullRef.current) {
        await leaveFullscreen();
        setFull(false);
        fullRef.current = false;
      }
      setPanel(null);
      setDrawer(null);
      setMoreAnchor(null);
      setMoreView('root');
      clearHover();
      lastSentSideRoomRef.current = 0;
      void api.playerSet({ kind: 'sideRoom', value: 0 });
      await api.setMini(true);
      setMini(true);
      miniRef.current = true;
    } else {
      await api.setMini(false);
      setMini(false);
      miniRef.current = false;
      wake();
    }
  }

  function changeVolume(percent: number, announce = false) {
    const v = Math.max(0, Math.min(100, Math.round(percent)));
    if (v) lastVolume.current = v;
    setVolume(v);
    void api.setVolume(v);
    if (announce) showFeedback(v === 0 ? 'Muted' : `Volume ${v}%`);
  }

  const mute = (announce = false) => changeVolume(volume ? 0 : lastVolume.current, announce);

  function closeMore() {
    setMoreAnchor(null);
    setMoreView('root');
  }

  function focusTrigger(kind: TriggerKind) {
    if (kind === 'cast' || kind === 'sources') {
      moreBtnRef.current?.focus();
      return;
    }
    if (kind === 'subtitles' || kind === 'audio') {
      const expanded = subtitlesExpandedBtnRef.current;
      const compact = subtitlesCompactBtnRef.current;
      const visible =
        (expanded && expanded.offsetParent !== null ? expanded : null) ??
        (compact && compact.offsetParent !== null ? compact : null) ??
        expanded ??
        compact;
      visible?.focus();
      return;
    }
    triggerRefs.current[kind]?.focus();
  }

  function startOver() {
    setTime(0);
    timeRef.current = 0;
    void api.seekTo(0);
    wake();
  }

  function closePanel(returnFocus: boolean) {
    returnPanelFocusRef.current = returnFocus;
    setPanel(null);
  }

  function closeDrawer(returnFocus: boolean) {
    returnDrawerFocusRef.current = returnFocus;
    setDrawer(null);
  }

  function togglePanel(kind: PanelKind, byKey: boolean) {
    closeMore();
    // The speed and cast panels fit next to a drawer; audio and subtitles take its place.
    if (!sideOpen || kind === 'subtitles' || kind === 'audio') setDrawer(null);
    setPanel((prev) => {
      if (prev?.kind === kind) {
        returnPanelFocusRef.current = true;
        return null;
      }
      return { kind, byKey };
    });
  }

  function toggleDrawer(kind: DrawerKind, byKey: boolean) {
    closeMore();
    setPanel(null);
    setDrawer((prev) => {
      if (
        prev?.kind === kind &&
        (kind !== 'sources' || (prev.kind === 'sources' && !prev.targetVideo))
      ) {
        returnDrawerFocusRef.current = true;
        return null;
      }
      return { kind, byKey };
    });
  }

  function openSourcesFor(targetVideo: api.Video, initialStreams: api.StreamItem[] | null, byKey: boolean) {
    closeMore();
    setPanel(null);
    setDrawer({ kind: 'sources', byKey, targetVideo, initialStreams });
  }

  const loadSeriesDetail = useCallback(() => {
    const currentWhat = whatRef.current;
    if (!currentWhat || currentWhat.title.type !== 'series') return;
    const key = `${currentWhat.title.type}:${currentWhat.title.id}`;
    const seq = ++detailSeqRef.current;
    detailTitleKeyRef.current = key;
    setDetailLoading(true);
    setDetailError('');
    Promise.all([
      api.getTitle(currentWhat.title.type, currentWhat.title.id),
      api.titleState(currentWhat.title.type, currentWhat.title.id).catch(() => null),
    ]).then(
      ([d, st]) => {
        if (detailSeqRef.current !== seq) return;
        setDetail(d);
        detailRef.current = d;
        setWatchedIds(new Set(st?.watchedIds ?? []));
        setDetailLoading(false);
      },
      (err) => {
        if (detailSeqRef.current !== seq) return;
        setDetailError(friendlyError(err, 'Check your internet connection and try again.'));
        setDetailLoading(false);
      },
    );
  }, []);

  function goNext(byKey: boolean) {
    const next = upNextRef.current;
    const currentWhat = whatRef.current;
    const onPlay = onPlayRef.current;
    if (!next || !currentWhat || !onPlay) return;
    if (next.source) {
      setPanel(null);
      setDrawer(null);
      const displayName = formatEpisodeDisplayName(currentWhat.title.name, next.video);
      onPlay(currentWhat.title, next.video.id, displayName, next.source);
    } else {
      if (miniRef.current) void setMiniMode(false);
      openSourcesFor(next.video, null, byKey);
    }
  }

  async function goPrevious() {
    if (previousAction(timeRef.current) === 'restart') {
      setTime(0);
      timeRef.current = 0;
      void api.seekTo(0);
      showFeedback('0:00');
      wake();
      return;
    }
    const currentWhat = whatRef.current;
    const onPlay = onPlayRef.current;
    if (!currentWhat || currentWhat.title.type !== 'series' || !onPlay) return;

    const reqKey = playKeyRef.current;
    const seq = ++prevLookupSeqRef.current;
    let d = detailRef.current;
    if (!d || d.id !== currentWhat.title.id) {
      try {
        d = await api.getTitle(currentWhat.title.type, currentWhat.title.id);
        if (playKeyRef.current !== reqKey || prevLookupSeqRef.current !== seq) return;
        setDetail(d);
        detailRef.current = d;
      } catch {
        return;
      }
    }
    const prevEp = episodeBefore(d.videos, currentWhat.videoId);
    if (!prevEp) return;
    const downloaded = downloadedSource(prevEp.id);
    if (downloaded) {
      setPanel(null);
      setDrawer(null);
      onPlay(currentWhat.title, prevEp.id, formatEpisodeDisplayName(currentWhat.title.name, prevEp), downloaded);
      return;
    }

    let latestItems: api.StreamItem[] = [];
    api
      .loadStreams(currentWhat.title.type, prevEp.id, (update) => {
        if (playKeyRef.current !== reqKey || prevLookupSeqRef.current !== seq) return;
        latestItems = update.items;
        if (!update.done) return;
        const matched = matchEpisodeSource(currentWhat.source, latestItems);
        if (matched) {
          setPanel(null);
          setDrawer(null);
          const displayName = formatEpisodeDisplayName(currentWhat.title.name, prevEp);
          onPlay(currentWhat.title, prevEp.id, displayName, matched);
        } else {
          if (miniRef.current) void setMiniMode(false);
          openSourcesFor(prevEp, latestItems, true);
        }
      })
      .catch(() => {
        if (playKeyRef.current !== reqKey || prevLookupSeqRef.current !== seq) return;
        if (miniRef.current) void setMiniMode(false);
        openSourcesFor(prevEp, null, true);
      });
  }

  const loadedRef = useRef(false);
  const setMiniModeRef = useRef(setMiniMode);
  setMiniModeRef.current = setMiniMode;
  const goNextRef = useRef(goNext);
  goNextRef.current = goNext;
  const goPreviousRef = useRef(goPrevious);
  goPreviousRef.current = goPrevious;

  function applySetting(setting: api.PlayerSetting, patch: Partial<PlayerSettings>) {
    setSettings((prev) => ({ ...prev, ...patch }));
    void api.playerSet(setting);
  }

  function setSpeed(rate: number, announce = false) {
    applySetting({ kind: 'speed', value: rate }, { speed: rate });
    if (announce) showFeedback(`Speed ${formatSpeed(rate)}`);
  }

  function setFit(mode: api.FitMode, announce = false) {
    applySetting({ kind: 'fit', value: mode }, { fit: mode });
    if (announce) showFeedback(`Picture: ${fitLabel(mode)}`);
  }

  function setSubtitleDelay(ms: number, announce = false) {
    const clamped = Math.max(-60_000, Math.min(60_000, ms));
    applySetting({ kind: 'subtitleDelay', value: clamped }, { subtitleDelay: clamped });
    if (announce) showFeedback(`Subtitle delay ${formatDelay(clamped)}`);
  }

  function selectPrimarySub(id: number | null) {
    setActiveAddonPrimary(null);
    subtitlesOffRef.current = id === null;
    if (id !== null) setRememberedSubId(id);
    void api.playerSet({ kind: 'subtitle', value: id });
    if (id === null) {
      setActiveAddonSecondary(null);
      setSettings((prev) => (prev.secondSubOn ? { ...prev, secondSubOn: false } : prev));
      void api.playerSet({ kind: 'secondSubtitle', value: null });
    }
  }

  function selectSecondarySub(id: number | null) {
    setActiveAddonSecondary(null);
    void api.playerSet({ kind: 'secondSubtitle', value: id });
  }

  function pickAddonSub(sub: api.AddonSubtitle, second: boolean) {
    if (second) setActiveAddonSecondary(sub.index);
    else {
      setActiveAddonPrimary(sub.index);
      subtitlesOffRef.current = false;
    }
    void api.useAddonSubtitle(sub.index, second);
  }

  function toggleSecondSub(on: boolean) {
    setSettings((prev) => ({ ...prev, secondSubOn: on }));
    if (!on) {
      setActiveAddonSecondary(null);
      void api.playerSet({ kind: 'secondSubtitle', value: null });
    }
  }

  function toggleTimeDisplay() {
    setShowRemaining((prev) => {
      const next = !prev;
      writeTimeLeftPref(next);
      return next;
    });
  }

  async function addCurrentDownload() {
    const current = whatRef.current;
    if (!current || addingDownloadRef.current) return;
    addingDownloadRef.current = true;
    try {
      let video: api.Video | null = null;
      if (current.title.type === 'series') {
        let currentDetail = detailRef.current;
        if (!currentDetail || currentDetail.id !== current.title.id) {
          try {
            currentDetail = await api.getTitle(current.title.type, current.title.id);
          } catch (err) {
            toast(friendlyError(err, 'Try again in a moment.'));
            return;
          }
        }
        video = currentDetail.videos.find((entry) => entry.id === current.videoId) ?? null;
        if (!video) {
          toast('This episode could not be found. Try again in a moment.');
          return;
        }
      }
      const result = await props.downloads.add(current.title, video, current.source);
      if (result === 'added') showFeedback('Added to Downloads');
      else if (result === 'existing') showFeedback('Already in Downloads');
    } finally {
      addingDownloadRef.current = false;
    }
  }

  useEffect(() => {
    if (keepShown) {
      clearTimeout(restTimer.current);
      setResting(false);
      return;
    }
    clearTimeout(restTimer.current);
    restTimer.current = window.setTimeout(() => setResting(true), REST_AFTER);
    return () => clearTimeout(restTimer.current);
  }, [keepShown]);

  // Subtitles move up while the controls are on the picture, also while the Subtitles panel is open.
  const barShown = (!resting || keepShown) && !mini && !casting;
  useEffect(() => {
    const player = playerRootRef.current;
    const controls = controlsRef.current;
    if (!player || !controls) return;
    const measure = () => {
      const rect = player.getBoundingClientRect();
      const width = Math.round(rect.width);
      const height = Math.round(rect.height);
      setPlayerSize((prev) => (prev.width === width && prev.height === height ? prev : { width, height }));
      setPlayerGeometry((v) => v + 1);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(player);
    observer.observe(controls);
    return () => observer.disconnect();
  }, [mini]);
  useEffect(() => {
    if (!loaded || casting) return;
    const chosen = 100 - settings.subtitleHeight;
    const player = playerRootRef.current?.getBoundingClientRect();
    // Row 1 (Play + seek bar), not the fade above it.
    const controls = controlsRef.current?.firstElementChild?.getBoundingClientRect();
    const value = subtitlePositionForControls(chosen, barShown, controls && player ? controls.top - player.top : 0, player?.height ?? 0);
    void api.playerSet({ kind: 'subtitlePosition', value });
  }, [loaded, barShown, settings.subtitleHeight, casting, playerGeometry]);

  const hasSidePanel = drawer !== null || panel?.kind === 'subtitles' || panel?.kind === 'audio';
  const sideOpen = hasSidePanel && playerSize.width >= 900;
  const sideRoomRatio = sideOpen && playerSize.width > 0 ? 400 / playerSize.width : 0;

  useEffect(() => {
    if (!loaded || casting || mini) {
      if (!loaded || casting) lastSentSideRoomRef.current = -1;
      return;
    }
    if (lastSentSideRoomRef.current === sideRoomRatio) return;
    lastSentSideRoomRef.current = sideRoomRatio;
    void api.playerSet({ kind: 'sideRoom', value: sideRoomRatio });
  }, [loaded, casting, mini, sideRoomRatio]);

  useEffect(() => {
    const primarySub = tracks.find((t) => t.kind === 'sub' && t.selected && !t.secondary);
    if (primarySub) setRememberedSubId(primarySub.id);
  }, [tracks]);

  useEffect(() => {
    setLogoBroken(false);
  }, [props.what?.title.logo]);

  // Listen to player events once for the lifetime of the Player mount, and clean up on unmount.
  useEffect(() => {
    const stop = listen<api.PlayerEvent>('player', ({ payload: e }) => {
      if (e.kind === 'loaded') {
        loadedRef.current = true;
        setLoaded(true);
        // Every video gets a new mpv: what was chosen for the last one is sent again.
        for (const setting of keptSettings(settingsRef.current)) void api.playerSet(setting);
        if (subtitlesOffRef.current) void api.playerSet({ kind: 'subtitle', value: null });
      }
      else if (e.kind === 'paused') setPaused(e.value);
      else if (e.kind === 'time') {
        setTime(e.value);
        timeRef.current = e.value;
      } else if (e.kind === 'duration') {
        setDuration(e.value);
        durationRef.current = e.value;
        if (e.value > 0 && !upNextAskedRef.current && whatRef.current?.title.type === 'series') {
          upNextAskedRef.current = true;
          const reqKey = playKeyRef.current;
          void api.upNext().then(
            (next) => {
              if (playKeyRef.current !== reqKey) return;
              setUpNext(next && { ...next, source: next.source ?? downloadedSourceRef.current(next.video.id) });
            },
            () => {},
          );
        }
      } else if (e.kind === 'buffered') setBuffered(e.value);
      else if (e.kind === 'volume') {
        if (e.value > 0) lastVolume.current = e.value;
        setVolume(e.value);
      } else if (e.kind === 'speed') setSettings((prev) => ({ ...prev, speed: e.value }));
      else if (e.kind === 'tracks') setTracks(e.value);
      else if (e.kind === 'chapters') setChapters(e.value);
      else if (e.kind === 'next') goNextRef.current(true);
      else if (e.kind === 'previous') void goPreviousRef.current();
      else if (e.kind === 'ended') {
        // A late end of the video before must not skip or close the one being opened.
        if (!loadedRef.current) return;
        if (
          shouldAutoAdvance({
            hasUpNext: Boolean(upNextRef.current),
            refused: upNextRefusedRef.current,
            autoNext: autoNextRef.current,
            duration: durationRef.current,
          })
        ) {
          goNextRef.current(true);
        } else {
          onCloseRef.current();
        }
      } else if (e.kind === 'failed') {
        // The message needs the big window.
        if (miniRef.current) void setMiniModeRef.current(false);
        setError(friendlyError(e.value, 'Choose another source or try again later.'));
      }
    });
    listenerReadyRef.current = stop;
    return () => {
      clearTimeout(restTimer.current);
      clearTimeout(feedbackTimer.current);
      clearTimeout(skippedTimer.current);
      clearTimeout(hoverTimerRef.current);
      prevLookupSeqRef.current += 1;
      void stop.then((s) => s());
      if (!bigRef.current) void leaveFullscreen();
      void api.closePlayer();
      void api.taskbarButtons(false, false, false, false);
    };
  }, []);

  // Skip intro, recap and credits.
  const segments = useMemo(() => skipSegments(chapters, duration, onlineSegments), [chapters, duration, onlineSegments]);
  const segment = loaded && props.skipMode !== 'off' ? segmentAt(segments, time) : null;
  const skipVideoId = isSeries && props.skipMode !== 'off' ? props.what?.videoId : undefined;
  useEffect(() => {
    setOnlineSegments([]);
    if (!skipVideoId) return;
    let stale = false;
    api.skipTimes(skipVideoId).then((s) => !stale && setOnlineSegments(s), () => {});
    return () => {
      stale = true;
    };
  }, [skipVideoId]);
  function skipSegment() {
    if (!segment) return;
    setTime(segment.end);
    timeRef.current = segment.end;
    void api.seekTo(segment.end);
  }
  useEffect(() => {
    // Only once each, so going back to watch the intro works. The credits stay: the next episode has its own card.
    if (props.skipMode !== 'auto' || !segment || segment.kind === 'outro' || skippedByItself.current.has(segment.start)) return;
    skippedByItself.current.add(segment.start);
    skipSegment();
    showFeedback(segment.kind === 'intro' ? 'Intro skipped' : 'Recap skipped');
  }, [segment, props.skipMode]);

  // The buttons on the Windows taskbar preview.
  const hasNext = !!props.what && !!upNext;
  useEffect(() => {
    if (loaded) void api.taskbarButtons(true, paused, isSeries, hasNext);
  }, [loaded, paused, isSeries, hasNext]);
  useEffect(() => {
    const stop = listen<string>('media-button', ({ payload }) => {
      if (payload === 'toggle') void api.togglePause();
      else if (payload === 'next') goNextRef.current(false);
      else if (payload === 'previous') void goPreviousRef.current();
    });
    return () => void stop.then((s) => s());
  }, []);

  // Start (or replace) the playing video whenever playKey changes.
  useEffect(() => {
    let cancelled = false;
    loadedRef.current = false;
    setLoaded(false);
    setError('');
    setPaused(false);
    setTime(0);
    timeRef.current = 0;
    setDuration(0);
    durationRef.current = 0;
    setBuffered(0);
    setTracks([]);
    setChapters([]);
    skippedByItself.current.clear();
    setSettings((prev) => ({ ...prev, subtitleDelay: 0, audioDelay: 0, secondSubOn: false }));
    setAddonSubs(null);
    setAddonLoading(false);
    addonLoadedRef.current = false;
    setActiveAddonPrimary(null);
    setActiveAddonSecondary(null);
    setRememberedSubId(null);
    setUpNext(null);
    upNextAskedRef.current = false;
    setUpNextRefused(false);
    setPanel(null);
    setDrawer(null);
    setMoreAnchor(null);
    setMoreView('root');
    lastSentSideRoomRef.current = -1;
    prevLookupSeqRef.current += 1;

    clearTimeout(hoverTimerRef.current);
    hoverCacheRef.current.clear();
    hoverReqIdRef.current += 1;
    hoverInFlightIdRef.current = 0;
    hoverWantedRef.current = null;
    hoverCurrentBucketRef.current = null;
    hoverBlockedRef.current = false;
    setHoverSeek(null);
    setHoverImg(null);

    const nextTitleKey = props.what ? `${props.what.title.type}:${props.what.title.id}` : '';
    if (detailTitleKeyRef.current !== nextTitleKey) {
      detailTitleKeyRef.current = '';
      setDetail(null);
      detailRef.current = null;
      setDetailError('');
      setWatchedIds(new Set());
    }

    const begin = startPlayRef.current ?? api.playFile;
    listenerReadyRef.current
      .then(() => (cancelled ? undefined : begin()))
      .catch((e) => {
        if (!cancelled) setError(friendlyError(e, 'Choose another source or try again later.'));
      });
    return () => {
      cancelled = true;
    };
  }, [playKey]);

  // Poll stats once a second only while the stats card is shown and not in mini mode.
  useEffect(() => {
    if (!showStats || mini) return;
    let cancelled = false;
    const poll = () => {
      void api.playerStats().then(
        (s) => {
          if (!cancelled) setStats(s);
        },
        () => {},
      );
    };
    poll();
    const timer = window.setInterval(poll, 1000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [showStats, mini]);

  // Lazy-load addon subtitles on first Subtitles open, and refresh audio devices on Audio open.
  useEffect(() => {
    let cancelled = false;
    if (panel?.kind === 'subtitles' && !addonLoadedRef.current) {
      addonLoadedRef.current = true;
      setAddonLoading(true);
      void api.addonSubtitles().then(
        (list) => {
          if (!cancelled) {
            setAddonSubs(list);
            setAddonLoading(false);
          }
        },
        () => {
          if (!cancelled) {
            setAddonSubs([]);
            setAddonLoading(false);
          }
        },
      );
    }
    if (panel?.kind === 'audio') {
      setDevicesLoading(true);
      void api.audioDevices().then(
        (list) => {
          if (!cancelled) {
            setDevices(list);
            setDevicesLoading(false);
          }
        },
        () => {
          if (!cancelled) {
            setDevices([]);
            setDevicesLoading(false);
          }
        },
      );
    }
    return () => {
      cancelled = true;
    };
  }, [panel?.kind]);

  // TVs turn up over time, so the list is asked for again while it is open.
  useEffect(() => {
    if (panel?.kind !== 'cast') return;
    let stale = false;
    const look = () =>
      api.castDevices().then(
        (list) => {
          if (stale) return;
          setTvs(list);
          setTvsError('');
        },
        (e) => {
          if (!stale) setTvsError(friendlyError(e, 'Try again in a moment.'));
        },
      );
    void look();
    const timer = window.setInterval(look, 3000);
    return () => {
      stale = true;
      clearInterval(timer);
    };
  }, [panel?.kind]);
  useEffect(() => {
    const stop = listen<api.CastState | null>('cast', ({ payload }) => setCasting(payload));
    return () => void stop.then((s) => s());
  }, []);

  // Lazy-load series detail when Episodes drawer opens.
  useEffect(() => {
    if (drawer?.kind !== 'episodes' || !props.what || props.what.title.type !== 'series') return;
    const key = `${props.what.title.type}:${props.what.title.id}`;
    if (detailTitleKeyRef.current === key && (detail || detailLoading)) return;
    loadSeriesDetail();
  }, [drawer?.kind, props.what?.title.id, props.what?.title.type, detail, detailLoading, loadSeriesDetail]);

  // Load series detail once when paused so the pause screen can show the episode overview.
  useEffect(() => {
    if (!paused || !loaded || !props.what || props.what.title.type !== 'series') return;
    const key = `${props.what.title.type}:${props.what.title.id}`;
    if (detailTitleKeyRef.current === key) return;
    loadSeriesDetail();
  }, [paused, loaded, props.what?.title.id, props.what?.title.type, loadSeriesDetail]);

  // Move focus into an opened panel, and back to its button when closed.
  useEffect(() => {
    if (panel) {
      lastPanelKind.current = panel.kind;
      const el = panelRef.current;
      if (!el) return;
      const target =
        el.querySelector<HTMLElement>('.panel-body [aria-pressed="true"]') ??
        el.querySelector<HTMLElement>('.panel-body button:not(:disabled), .panel-body input:not(:disabled)') ??
        el.querySelector<HTMLElement>('button:not(:disabled)');
      target?.focus();
    } else if (returnPanelFocusRef.current && lastPanelKind.current) {
      returnPanelFocusRef.current = false;
      focusTrigger(lastPanelKind.current);
    }
  }, [panel?.kind]);

  // Move focus into an opened drawer, and back to its button when closed.
  useEffect(() => {
    if (drawer) {
      lastDrawerKind.current = drawer.kind;
      const el = drawerRef.current;
      if (!el) return;
      const target =
        el.querySelector<HTMLElement>('.drawer-body [aria-current="true"]') ??
        el.querySelector<HTMLElement>('.drawer-body button:not(:disabled)') ??
        el.querySelector<HTMLElement>('button:not(:disabled)');
      target?.focus();
    } else if (returnDrawerFocusRef.current && lastDrawerKind.current) {
      returnDrawerFocusRef.current = false;
      focusTrigger(lastDrawerKind.current);
    }
  }, [drawer?.kind]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (error) {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          props.onClose();
        }
        return;
      }

      if (e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey && e.key.toLowerCase() === 'd') {
        if (mini) return;
        e.preventDefault();
        e.stopPropagation();
        setShowStats((s) => !s);
        wake();
        return;
      }

      if (e.ctrlKey || e.altKey || e.metaKey) return;

      const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;

      // Let an open popover Menu handle Escape and its own navigation/selection first.
      if (document.querySelector('.menu-popover')) {
        if (
          k === 'Escape' ||
          k === 'ArrowDown' ||
          k === 'ArrowUp' ||
          k === 'Home' ||
          k === 'End' ||
          k === ' ' ||
          k === 'Enter' ||
          k === 'Tab'
        ) {
          return;
        }
      }

      if (k === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (mini) void setMiniMode(false);
        else if (drawer) closeDrawer(true);
        else if (panel) closePanel(true);
        else if (full) void fullscreen(false);
        else props.onClose();
        return;
      }

      // Keys C A S O E N P (and other playback keys) do nothing while a text box has focus.
      if (isTextInput(document.activeElement as HTMLElement | null) || isTextInput(e.target as HTMLElement | null)) {
        return;
      }

      if (k === 'p') {
        e.preventDefault();
        e.stopPropagation();
        void setMiniMode(!mini);
        return;
      }

      if (k === 'd' && props.what) {
        e.preventDefault();
        e.stopPropagation();
        wake();
        void addCurrentDownload();
        return;
      }

      if (mini) {
        if (k === ' ') {
          e.preventDefault();
          e.stopPropagation();
          void api.togglePause();
        } else if (k === 'f') {
          e.preventDefault();
          e.stopPropagation();
          void fullscreen(true);
        } else if (k === 'n' && upNext) {
          e.preventDefault();
          e.stopPropagation();
          goNext(true);
        }
        return;
      }

      if (k === 't' || (!casting && (k === 'c' || k === 'a' || k === 's'))) {
        e.preventDefault();
        e.stopPropagation();
        wake();
        togglePanel(k === 'c' ? 'subtitles' : k === 'a' ? 'audio' : k === 's' ? 'speed' : 'cast', true);
        return;
      }

      // The button itself, as it is only there while there is something to skip.
      const skipButton = document.querySelector<HTMLElement>('.skip-segment');
      if (k === 'Enter' && skipButton && (e.target as HTMLElement | null)?.tagName !== 'BUTTON') {
        e.preventDefault();
        e.stopPropagation();
        skipButton.click();
        return;
      }

      if (k === 'o') {
        if (!props.what) return;
        e.preventDefault();
        e.stopPropagation();
        wake();
        toggleDrawer('sources', true);
        return;
      }

      if (k === 'e') {
        if (!isSeries) return;
        e.preventDefault();
        e.stopPropagation();
        wake();
        toggleDrawer('episodes', true);
        return;
      }

      if (k === 'n') {
        if (!upNext) return;
        e.preventDefault();
        e.stopPropagation();
        wake();
        goNext(true);
        return;
      }

      if (panel) {
        if (k === 'ArrowDown' || k === 'ArrowUp') {
          const el = panelRef.current;
          if (!el) return;
          const items = [
            ...el.querySelectorAll<HTMLElement>('.panel-body button:not(:disabled), .panel-body input:not(:disabled)'),
          ];
          if (!items.length) return;
          e.preventDefault();
          e.stopPropagation();
          const idx = items.indexOf(document.activeElement as HTMLElement);
          const step = k === 'ArrowDown' ? 1 : -1;
          const next = idx < 0 ? (step > 0 ? 0 : items.length - 1) : (idx + step + items.length) % items.length;
          items[next].focus();
          items[next].scrollIntoView({ block: 'nearest' });
          return;
        }
        if (k === ' ' || k === 'Enter' || k === 'ArrowLeft' || k === 'ArrowRight' || k === 'Tab') {
          return;
        }
      }

      if (drawer) {
        if (k === 'ArrowDown' || k === 'ArrowUp') {
          const el = drawerRef.current;
          if (!el) return;
          const items = [...el.querySelectorAll<HTMLElement>('.drawer-list button:not(:disabled)')];
          if (!items.length) return;
          e.preventDefault();
          e.stopPropagation();
          const idx = items.indexOf(document.activeElement as HTMLElement);
          const step = k === 'ArrowDown' ? 1 : -1;
          const next = idx < 0 ? (step > 0 ? 0 : items.length - 1) : (idx + step + items.length) % items.length;
          items[next].focus();
          items[next].scrollIntoView({ block: 'nearest' });
          return;
        }
        if (k === ' ' || k === 'Enter' || k === 'ArrowLeft' || k === 'ArrowRight' || k === 'Tab') {
          return;
        }
      }

      if (k === ' ') {
        e.preventDefault();
        e.stopPropagation();
        wake();
        void api.togglePause();
        showFeedback(paused ? 'Playing' : 'Paused');
      } else if (k === 'ArrowLeft') {
        e.preventDefault();
        e.stopPropagation();
        wake();
        skip(-skipStep);
      } else if (k === 'ArrowRight') {
        e.preventDefault();
        e.stopPropagation();
        wake();
        skip(skipStep);
      } else if (k === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        wake();
        changeVolume(volume + 5, true);
      } else if (k === 'ArrowDown') {
        e.preventDefault();
        e.stopPropagation();
        wake();
        changeVolume(volume - 5, true);
      } else if (k === 'm') {
        e.preventDefault();
        e.stopPropagation();
        wake();
        mute(true);
      } else if (k === 'f') {
        e.preventDefault();
        e.stopPropagation();
        wake();
        void fullscreen(!full);
      } else if (k === 'v' && !casting) {
        e.preventDefault();
        e.stopPropagation();
        wake();
        setFit(nextFit(settings.fit), true);
      } else if ((k === '[' || k === ']') && !casting) {
        e.preventDefault();
        e.stopPropagation();
        wake();
        setSpeed(stepSpeed(settings.speed, k === ']' ? 1 : -1), true);
      } else if (k === 'g' || k === 'h') {
        e.preventDefault();
        e.stopPropagation();
        wake();
        setSubtitleDelay(settings.subtitleDelay + (k === 'h' ? 250 : -250), true);
      } else if (k === 'j' || k === 'k') {
        e.preventDefault();
        e.stopPropagation();
        wake();
        const subTracks = tracks.filter((t) => t.kind === 'sub');
        if (!subTracks.length) {
          showFeedback('No subtitles');
          return;
        }
        const current = subTracks.find((t) => t.selected && !t.secondary)?.id ?? null;
        const next = cycleSubtitleTrack(tracks, current, k === 'k' ? 1 : -1);
        selectPrimarySub(next ? next.id : null);
        showFeedback(next ? `Subtitles: ${formatSubtitleTrack(next).primary}` : 'Subtitles: Off');
      } else if (k >= '0' && k <= '9') {
        e.preventDefault();
        e.stopPropagation();
        wake();
        if (duration > 0) {
          const target = Math.floor((Number(k) / 10) * duration);
          setTime(target);
          void api.seekTo(target);
          showFeedback(clock(target));
        }
      }
    };
    addEventListener('keydown', onKey, true);
    return () => removeEventListener('keydown', onKey, true);
  }, [
    error,
    full,
    mini,
    volume,
    paused,
    panel,
    drawer,
    duration,
    tracks,
    casting,
    settings.speed,
    settings.fit,
    settings.subtitleDelay,
    props.what,
    isSeries,
    upNext,
    props.downloads,
  ]);

  if (error) {
    return (
      <div class="player">
        <div class="message">
          <h2>This video can't be played</h2>
          <p class="note">{error}</p>
          <button type="button" class="button" onClick={props.onClose}>
            Go back
          </button>
        </div>
      </div>
    );
  }

  const donePct = duration > 0 ? Math.max(0, Math.min(100, (time / duration) * 100)) : 0;

  if (mini) {
    return (
      <MiniPlayer
        paused={paused}
        donePct={donePct}
        onExpand={() => void setMiniMode(false)}
        onTogglePause={() => void api.togglePause()}
        onClose={props.onClose}
      />
    );
  }

  const hide = resting && !keepShown;
  const bufferedPct = duration > 0 ? Math.max(donePct, Math.min(100, (buffered / duration) * 100)) : 0;
  const subTracks = tracks.filter((t) => t.kind === 'sub');
  const audioTracks = tracks.filter((t) => t.kind === 'audio');
  const selectedAudioId = audioTracks.find((t) => t.selected)?.id ?? null;
  const selectedSubId = subTracks.find((t) => t.selected && !t.secondary)?.id ?? null;
  const hasSelectedSub = selectedSubId !== null || activeAddonPrimary !== null;
  const langChoices = languageChoices(audioTracks, subTracks, rememberedSubId);
  const compactLangLabel = activeLanguageLabel(audioTracks, subTracks, langChoices, activeAddonPrimary !== null);
  const isSubAudioOpen = panel?.kind === 'subtitles' || panel?.kind === 'audio';
  const currentVideo =
    isSeries && props.what && detail ? (detail.videos.find((v) => v.id === props.what?.videoId) ?? null) : null;
  const episodeSubtitle =
    isSeries && props.what
      ? playerEpisodeSubtitle(props.what.title.name, props.name, props.what.videoId, currentVideo)
      : null;
  const pauseDesc = props.what
    ? isSeries
      ? (currentVideo?.overview?.trim() || null)
      : ((detail?.description ?? props.what.title.description)?.trim() || null)
    : null;
  const showPauseInfo = Boolean(
    props.what &&
      paused &&
      loaded &&
      !casting &&
      !scrubbing &&
      !panel &&
      !drawer &&
      !moreAnchor &&
      !showStats &&
      playerSize.width >= 820 &&
      playerSize.height >= 560,
  );
  const hoverChapter = hoverSeek ? chapterAt(chapters, hoverSeek.time) : null;
  const estTextWidth = Math.min(240, Math.max(72, (hoverChapter?.title?.length ?? 0) * 7 + 28));
  const estBubbleWidth = hoverImg ? Math.max(176, estTextWidth) : estTextWidth;
  const bubbleWidth = bubbleRef.current?.offsetWidth || estBubbleWidth;
  const bubbleLeft = hoverSeek ? clampBubbleX(hoverSeek.pointerX, hoverSeek.trackWidth, bubbleWidth, 8) : 0;
  const secondsLeft = upNext && !upNextRefused ? upNextSecondsLeft(time, duration) : null;
  const showUpNextCard = Boolean(upNext && secondsLeft !== null && !panel && !drawer);
  const speedDisplay = `${Math.round(settings.speed * 100) / 100}×`;

  const isChoiceActive = (choice: LanguageChoice) =>
    choice.audioId === selectedAudioId &&
    choice.subId === selectedSubId &&
    (choice.subId !== null || activeAddonPrimary === null);

  function applyLanguageChoice(choice: LanguageChoice) {
    if (choice.audioId !== selectedAudioId) {
      void api.playerSet({ kind: 'audio', value: choice.audioId });
    }
    selectPrimarySub(choice.subId);
  }

  function toggleAudioSubPanel() {
    if (isSubAudioOpen) closePanel(true);
    else togglePanel('subtitles', false);
  }

  const moreMenuItems: MenuItem[] =
    moreView === 'fit'
      ? FIT_MODES.map((m) => ({
          id: m.value,
          label: m.label,
          checked: settings.fit === m.value,
          onSelect: () => setFit(m.value, true),
        }))
      : [
          {
            id: 'picture-size',
            label: 'Picture size',
            icon: <Proportions size={20} />,
            value: fitLabel(settings.fit),
            disabled: casting !== null,
            keepOpen: true,
            onSelect: () => setMoreView('fit'),
          },
          ...(props.what
            ? [
                {
                  id: 'sources',
                  label: 'Sources',
                  icon: <Layers size={20} />,
                  value: props.what.source.facts.resolution ?? undefined,
                  onSelect: () => toggleDrawer('sources', false),
                },
              ]
            : []),
          {
            id: 'cast',
            label: 'Cast to a TV',
            icon: <Cast size={20} />,
            value: casting ? casting.device.name : undefined,
            onSelect: () => togglePanel('cast', false),
          },
          ...(props.what
            ? [
                {
                  id: 'download',
                  label: 'Download',
                  icon: <Download size={20} />,
                  onSelect: () => void addCurrentDownload(),
                },
              ]
            : []),
          {
            id: 'mini',
            label: 'Mini window',
            icon: <PictureInPicture2 size={20} />,
            disabled: props.big,
            onSelect: () => void setMiniMode(true),
          },
          {
            id: 'stats',
            label: 'Playback details',
            icon: <Activity size={20} />,
            value: showStats ? 'On' : undefined,
            onSelect: () => setShowStats((s) => !s),
          },
        ];

  return (
    <div
      ref={playerRootRef}
      class={`player ${hide ? 'resting' : ''} ${sideOpen ? 'side-open' : ''} ${showPauseInfo ? 'pause-info-shown' : ''}`}
      onMouseMove={wake}
      onMouseDown={(e) => {
        if (!panel && !drawer) return;
        const target = e.target as Element | null;
        if (target?.closest('.player-panel, .player-drawer, .menu-popover, [data-panel-trigger], [data-drawer-trigger]')) {
          return;
        }
        if (sideOpen && target?.closest('.bar, .controls')) {
          return;
        }
        const onControl = Boolean(target?.closest('button, input'));
        if (!onControl) e.preventDefault();
        if (panel) closePanel(!onControl);
        if (drawer) closeDrawer(!onControl);
      }}
      onWheel={(e) => {
        if ((e.target as Element | null)?.closest('.player-panel, .player-drawer, .menu-popover')) return;
        wake();
        changeVolume(volume + (e.deltaY < 0 ? 5 : -5), true);
      }}
      onDblClick={(e) => {
        if (e.target === e.currentTarget && !panel && !drawer) void fullscreen(!full);
      }}
    >
      {!loaded && (
        <div class="message">
          {props.what?.title.logo && !logoBroken ? (
            <LoadingLogo
              key={playKey}
              logo={props.what.title.logo}
              name={props.name}
              torrent={Boolean(props.what?.source.infoHash)}
              onBroken={() => setLogoBroken(true)}
            />
          ) : (
            <h2 class="pulse">{props.name}</h2>
          )}
        </div>
      )}

      {casting && (
        <div class="casting">
          <Cast size={56} strokeWidth={1.5} />
          <h2>{casting.device.name}</h2>
          <p class="note">{casting.connected ? 'Playing on this TV' : 'Connecting…'}</p>
          <button type="button" class="button" onClick={() => void api.castTo(null)}>
            Play on this computer
          </button>
        </div>
      )}

      {props.what && (
        <>
          <div class={`pause-shade ${showPauseInfo ? 'shown' : ''}`} aria-hidden="true" />
          <div
            class={`pause-info ${showPauseInfo ? 'shown' : ''} ${hasSelectedSub ? 'lifted' : ''}`}
            aria-hidden={!showPauseInfo || undefined}
          >
            {props.what.title.logo && !logoBroken ? (
              <img
                class="pause-info-logo"
                src={props.what.title.logo}
                alt={props.what.title.name}
                onError={() => setLogoBroken(true)}
              />
            ) : (
              <div class="pause-info-title">{props.what.title.name}</div>
            )}
            {isSeries && episodeSubtitle && <div class="pause-info-sub">{episodeSubtitle}</div>}
            {pauseDesc && <p class="pause-info-desc">{pauseDesc}</p>}
          </div>
        </>
      )}

      <div class={`feedback-pill ${feedback ? 'shown' : ''}`} role="status" aria-live="polite">
        {feedback}
      </div>

      {skipped !== 0 && (
        <div class={`skip-note ${skipped < 0 ? 'back' : 'forward'}`} role="status">
          {skipped < 0 ? <RotateCcw size={40} /> : <RotateCw size={40} />}
          <span>{`${skipped < 0 ? '−' : '+'}${Math.abs(skipped)} seconds`}</span>
        </div>
      )}

      {showStats && <StatsCard stats={stats} onClose={() => setShowStats(false)} />}

      <div
        class="bar"
        data-tauri-drag-region
        onMouseEnter={() => setOverBars(true)}
        onMouseLeave={() => setOverBars(false)}
      >
        <button type="button" class="pbtn bar-back" title="Back (Esc)" aria-label="Back" onClick={props.onClose}>
          <ArrowLeft size={22} />
          <span class="pbtn-label">Back</span>
        </button>
        <button type="button" class="pbtn" title="Start over (0)" aria-label="Start over" onClick={startOver}>
          <RotateCcw size={19} />
          <span class="pbtn-label">Start over</span>
        </button>
        {props.what && upNext && (
          <button
            type="button"
            class="pbtn"
            title="Next episode (N)"
            aria-label="Next episode"
            onClick={() => goNext(false)}
          >
            <SkipForward size={19} />
            <span class="pbtn-label">Next episode</span>
          </button>
        )}
        <span class="bar-spacer" data-tauri-drag-region />
        <div class="name" data-tauri-drag-region>
          <span class="name-title" data-tauri-drag-region>
            {props.what ? props.what.title.name : props.name}
          </span>
          {isSeries && episodeSubtitle && (
            <span class="name-sub" data-tauri-drag-region>
              {episodeSubtitle}
            </span>
          )}
        </div>
      </div>

      {panel && (
        <PlayerPanel
          title={PANEL_TITLES[panel.kind]}
          side={isSubAudioOpen}
          tabs={
            isSubAudioOpen
              ? [
                  {
                    id: 'audio',
                    label: 'Audio',
                    active: panel.kind === 'audio',
                    onSelect: () => setPanel((p) => (p ? { ...p, kind: 'audio' } : { kind: 'audio', byKey: false })),
                  },
                  {
                    id: 'subtitles',
                    label: 'Subtitles',
                    active: panel.kind === 'subtitles',
                    onSelect: () =>
                      setPanel((p) => (p ? { ...p, kind: 'subtitles' } : { kind: 'subtitles', byKey: false })),
                  },
                ]
              : undefined
          }
          animate={!panel.byKey}
          panelRef={panelRef}
          onClose={() => closePanel(true)}
        >
          {panel.kind === 'subtitles' && (
            <SubtitlesPanel
              tracks={subTracks}
              addonSubs={addonSubs}
              addonLoading={addonLoading}
              activeAddonPrimary={activeAddonPrimary}
              activeAddonSecondary={activeAddonSecondary}
              settings={settings}
              onSelectPrimary={selectPrimarySub}
              onSelectSecondary={selectSecondarySub}
              onPickAddon={pickAddonSub}
              onToggleSecond={toggleSecondSub}
              onDelay={(ms) => setSubtitleDelay(ms)}
              onSize={(pct) => applySetting({ kind: 'subtitleSize', value: pct / 100 }, { subtitleSize: pct })}
              onHeight={(h) => applySetting({ kind: 'subtitlePosition', value: 100 - h }, { subtitleHeight: h })}
              onBox={(on) => applySetting({ kind: 'subtitleBox', value: on }, { subtitleBox: on })}
            />
          )}
          {panel.kind === 'audio' && (
            <AudioPanel
              tracks={audioTracks}
              devices={devices}
              devicesLoading={devicesLoading}
              settings={settings}
              onSelectTrack={(id) => void api.playerSet({ kind: 'audio', value: id })}
              onDelay={(ms) => {
                const clamped = Math.max(-60_000, Math.min(60_000, ms));
                applySetting({ kind: 'audioDelay', value: clamped }, { audioDelay: clamped });
              }}
              onNightMode={(on) => applySetting({ kind: 'nightMode', value: on }, { nightMode: on })}
              onDialogueBoost={(on) => applySetting({ kind: 'dialogueBoost', value: on }, { dialogueBoost: on })}
              onSelectDevice={(name) => applySetting({ kind: 'audioDevice', value: name }, { audioDevice: name })}
            />
          )}
          {panel.kind === 'speed' && <SpeedPanel speed={settings.speed} onSpeed={(rate) => setSpeed(rate)} />}
          {panel.kind === 'cast' && (
            <CastPanel
              devices={tvs}
              error={tvsError}
              active={casting?.device.id ?? null}
              onPick={(id) => {
                closePanel(true);
                if (id !== (casting?.device.id ?? null)) {
                  api.castTo(id).catch((e) => toast(friendlyError(e, 'Try again in a moment.')));
                }
              }}
            />
          )}
        </PlayerPanel>
      )}

      {drawer?.kind === 'sources' && props.what && (
        <SourcesDrawer
          key={`sources:${drawer.targetVideo?.id ?? props.what.videoId}`}
          title={props.what.title}
          videoId={drawer.targetVideo?.id ?? props.what.videoId}
          targetVideo={drawer.targetVideo ?? null}
          initialStreams={drawer.initialStreams ?? null}
          playingVideoId={props.what.videoId}
          playingSource={props.what.source}
          animate={!drawer.byKey}
          drawerRef={drawerRef}
          onClose={() => closeDrawer(true)}
          onPickSource={(videoId, targetVideo, source) => {
            const currentWhat = props.what;
            if (!currentWhat || !props.onPlay) return;
            setDrawer(null);
            if (targetVideo && targetVideo.id !== currentWhat.videoId) {
              const displayName = formatEpisodeDisplayName(currentWhat.title.name, targetVideo);
              props.onPlay(currentWhat.title, videoId, displayName, source);
            } else {
              const startMs = Math.max(0, Math.floor(timeRef.current * 1000));
              props.onPlay(currentWhat.title, videoId, props.name, source, { startMs, onlySource: true });
            }
          }}
        />
      )}

      {drawer?.kind === 'episodes' && props.what && isSeries && (
        <EpisodesDrawer
          title={props.what.title}
          playingVideoId={props.what.videoId}
          playingSource={props.what.source}
          detail={detail}
          detailLoading={detailLoading}
          detailError={detailError}
          watchedIds={watchedIds}
          downloadedSource={downloadedSource}
          animate={!drawer.byKey}
          drawerRef={drawerRef}
          onRetry={loadSeriesDetail}
          onClose={() => closeDrawer(true)}
          onStartEpisode={(video, source) => {
            const currentWhat = props.what;
            if (!currentWhat || !props.onPlay) return;
            setDrawer(null);
            const displayName = formatEpisodeDisplayName(currentWhat.title.name, video);
            props.onPlay(currentWhat.title, video.id, displayName, source);
          }}
          onOpenSourcesForEpisode={(video, streams) => {
            openSourcesFor(video, streams, false);
          }}
        />
      )}

      {segment && !showUpNextCard && !panel && !drawer && !mini && (
        <button type="button" class="button primary skip-segment" onClick={skipSegment}>
          Skip {segment.kind === 'outro' ? 'credits' : segment.kind}
          <kbd>Enter</kbd>
        </button>
      )}

      {showUpNextCard && upNext && secondsLeft !== null && (
        <UpNextCard
          video={upNext.video}
          secondsLeft={secondsLeft}
          autoNext={autoNext}
          hasSource={Boolean(upNext.source)}
          onPlayNow={() => goNext(false)}
          onNotNow={() => setUpNextRefused(true)}
        />
      )}

      <div
        class="controls"
        ref={controlsRef}
        onMouseEnter={() => setOverBars(true)}
        onMouseLeave={() => setOverBars(false)}
      >
        <div class="controls-row-1">
          <button
            type="button"
            class="pbtn icon play-btn"
            title={paused ? 'Play (Space)' : 'Pause (Space)'}
            aria-label={paused ? 'Play' : 'Pause'}
            onClick={() => void api.togglePause()}
          >
            {paused ? <Play size={26} fill="currentColor" /> : <Pause size={26} fill="currentColor" />}
          </button>
          <button
            type="button"
            class="pbtn icon"
            title={`Back ${skipStep} seconds (Left)`}
            aria-label={`Back ${skipStep} seconds`}
            onClick={() => skip(-skipStep)}
          >
            <span class="jump-icon" aria-hidden="true">
              <RotateCcw size={28} strokeWidth={1.7} />
              <b>{skipStep}</b>
            </span>
          </button>
          <button
            type="button"
            class="pbtn icon"
            title={`Forward ${skipStep} seconds (Right)`}
            aria-label={`Forward ${skipStep} seconds`}
            onClick={() => skip(skipStep)}
          >
            <span class="jump-icon" aria-hidden="true">
              <RotateCw size={28} strokeWidth={1.7} />
              <b>{skipStep}</b>
            </span>
          </button>
          <time class="player-elapsed">{clock(time)}</time>
          <div
            class={`seek-wrap ${scrubbing ? 'scrubbing' : ''}`}
            onMouseMove={(e) => {
              if (duration <= 0) return;
              const rect = e.currentTarget.getBoundingClientRect();
              const pointerX = Math.max(0, Math.min(rect.width, e.clientX - rect.left));
              const ratio = rect.width > 0 ? pointerX / rect.width : 0;
              handleSeekHover(ratio * duration, pointerX, rect.width);
            }}
            onMouseLeave={clearHover}
          >
            {hoverSeek && duration > 0 && (
              <div ref={bubbleRef} class={`seek-bubble ${hoverImg ? 'has-img' : ''}`} style={{ left: `${bubbleLeft}px` }}>
                {hoverImg && <img class="seek-bubble-img" src={hoverImg} width={160} height={90} alt="" />}
                <span class="seek-bubble-time">{clock(hoverSeek.time)}</span>
                {hoverChapter?.title && <span class="seek-bubble-chapter">{hoverChapter.title}</span>}
              </div>
            )}
            <div class="seek-rail" aria-hidden="true">
              <div class="seek-buffered" style={{ width: `${bufferedPct}%` }} />
              <div class="seek-played" style={{ width: `${donePct}%` }} />
              {duration > 0 &&
                chapters.map((ch, idx) => {
                  if (ch.time <= 0 || ch.time >= duration) return null;
                  return <i key={idx} class="seek-tick" style={{ left: `${(ch.time / duration) * 100}%` }} />;
                })}
            </div>
            <div class="seek-thumb" style={{ left: `${donePct}%` }} aria-hidden="true" />
            <input
              class="seek-input"
              type="range"
              min={0}
              max={duration || 1}
              value={time}
              aria-label="Position"
              aria-valuetext={clock(time)}
              onPointerDown={() => setScrubbing(true)}
              onPointerUp={() => setScrubbing(false)}
              onPointerCancel={() => setScrubbing(false)}
              onChange={() => setScrubbing(false)}
              onBlur={() => setScrubbing(false)}
              onInput={(e) => {
                const t = +e.currentTarget.value;
                setTime(t);
                timeRef.current = t;
                void api.seekTo(t);
              }}
            />
          </div>
          <button
            type="button"
            class="player-time"
            title={showRemaining ? 'Hide end time' : 'Show end time'}
            onClick={toggleTimeDisplay}
          >
            {showRemaining && duration > 0
              ? formatRemaining(time, duration, settings.speed, Date.now())
              : `-${clock(Math.max(0, duration - time))}`}
          </button>
        </div>

        <div class="controls-row-2">
          <div class="row2-left">
            {langChoices.length > 0 ? (
              <>
                <div class="lang-expanded">
                  {langChoices.map((choice) => {
                    const active = isChoiceActive(choice);
                    return (
                      <button
                        key={choice.key}
                        type="button"
                        class={`pbtn lang ${active ? 'active' : ''}`}
                        aria-pressed={active}
                        disabled={casting !== null}
                        onClick={() => applyLanguageChoice(choice)}
                      >
                        {choice.label}
                      </button>
                    );
                  })}
                  <button
                    ref={subtitlesExpandedBtnRef}
                    type="button"
                    data-panel-trigger="subtitles"
                    class={`pbtn lang ${isSubAudioOpen ? 'active' : ''}`}
                    title="Audio & subtitles (C)"
                    aria-expanded={isSubAudioOpen}
                    disabled={casting !== null}
                    onClick={toggleAudioSubPanel}
                  >
                    Other…
                  </button>
                </div>
                <button
                  ref={subtitlesCompactBtnRef}
                  type="button"
                  data-panel-trigger="subtitles"
                  class={`pbtn lang lang-compact ${isSubAudioOpen ? 'active' : ''}`}
                  title="Audio & subtitles (C)"
                  aria-label={`Audio & subtitles: ${compactLangLabel}`}
                  aria-expanded={isSubAudioOpen}
                  disabled={casting !== null}
                  onClick={toggleAudioSubPanel}
                >
                  <Languages size={20} />
                  <span class="pbtn-trunc">{compactLangLabel}</span>
                </button>
              </>
            ) : (
              <button
                ref={subtitlesExpandedBtnRef}
                type="button"
                data-panel-trigger="subtitles"
                class={`pbtn lang lang-single ${isSubAudioOpen ? 'active' : ''}`}
                title="Audio & subtitles (C)"
                aria-expanded={isSubAudioOpen}
                disabled={casting !== null}
                onClick={toggleAudioSubPanel}
              >
                <Languages size={20} class="lang-single-icon" />
                <span class="pbtn-trunc">Audio &amp; subtitles</span>
              </button>
            )}
          </div>

          <div class="row2-right">
            <button
              type="button"
              class="pbtn icon"
              title="Mute (M)"
              aria-label={volume ? 'Mute' : 'Unmute'}
              onClick={() => mute(false)}
            >
              {volume ? <Volume2 size={20} /> : <VolumeX size={20} />}
            </button>
            <div class="vol-wrap">
              <div class="vol-rail" aria-hidden="true">
                <div class="vol-fill" style={{ width: `${volume}%` }} />
              </div>
              <div class="vol-thumb" style={{ left: `${volume}%` }} aria-hidden="true" />
              <input
                class="vol-input"
                type="range"
                min={0}
                max={100}
                value={volume}
                aria-label="Volume"
                aria-valuetext={`${volume}%`}
                onInput={(e) => changeVolume(+e.currentTarget.value, false)}
              />
            </div>
            {isSeries && (
              <button
                ref={(el) => {
                  triggerRefs.current.episodes = el;
                }}
                type="button"
                data-drawer-trigger="episodes"
                class={`pbtn episodes-btn ${drawer?.kind === 'episodes' ? 'active' : ''}`}
                title="Episodes (E)"
                aria-label="Episodes"
                aria-expanded={drawer?.kind === 'episodes'}
                onClick={() => toggleDrawer('episodes', false)}
              >
                <ListVideo size={20} />
                <span class="pbtn-label">Episodes</span>
              </button>
            )}
            <button
              ref={(el) => {
                triggerRefs.current.speed = el;
              }}
              type="button"
              data-panel-trigger="speed"
              class={`pbtn speed-btn ${panel?.kind === 'speed' ? 'active' : ''}`}
              title="Speed (S)"
              aria-label={`Speed: ${formatSpeed(settings.speed)}`}
              aria-expanded={panel?.kind === 'speed'}
              disabled={casting !== null}
              onClick={() => togglePanel('speed', false)}
            >
              <Gauge size={20} />
              <span>{speedDisplay}</span>
            </button>
            <button
              ref={moreBtnRef}
              type="button"
              data-panel-trigger="more"
              class={`pbtn icon ${moreAnchor ? 'active' : ''}`}
              title="More"
              aria-label="More"
              aria-haspopup="menu"
              aria-expanded={Boolean(moreAnchor)}
              onClick={() => {
                if (moreAnchor) {
                  closeMore();
                } else if (moreBtnRef.current) {
                  if (panel && !isSubAudioOpen) closePanel(false);
                  setMoreView('root');
                  setMoreAnchor({ kind: 'element', el: moreBtnRef.current, align: 'right' });
                }
              }}
            >
              <Ellipsis size={22} />
            </button>
            <button
              type="button"
              class="pbtn icon"
              title="Full screen (F)"
              aria-label={full ? 'Exit full screen' : 'Full screen'}
              onClick={() => void fullscreen(!full)}
            >
              {full ? <Minimize size={20} /> : <Maximize size={20} />}
            </button>
          </div>
        </div>
      </div>

      <Menu
        anchor={moreAnchor}
        label={moreView === 'fit' ? 'Picture size' : 'More'}
        class="player-more-menu"
        width={moreView === 'fit' ? 220 : 310}
        items={moreMenuItems}
        onClose={() => {
          closeMore();
          moreBtnRef.current?.focus();
        }}
      />
    </div>
  );
}
