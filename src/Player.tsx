import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import {
  Activity,
  ArrowLeft,
  AudioLines,
  Maximize,
  Minimize,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  SlidersHorizontal,
  Subtitles,
  Volume2,
  VolumeX,
} from 'lucide-preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import * as api from './api';
import { friendlyError } from './pages';
import {
  chapterAt,
  clampBubbleX,
  cycleSubtitleTrack,
  DEFAULT_SETTINGS,
  fitLabel,
  formatDelay,
  formatRemaining,
  formatSpeed,
  formatSubtitleTrack,
  type PanelKind,
  type PlayerSettings,
  stepSpeed,
} from './playerHelpers';
import { AudioPanel, PlaybackPanel, PlayerPanel, StatsCard, SubtitlesPanel } from './PlayerPanels';
import { clock } from './shell';

const REST_AFTER = 2500;
const FEEDBACK_MS = 900;
const SKIP = 10;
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

interface HoverSeek {
  time: number;
  pointerX: number;
  trackWidth: number;
}

const PANEL_TITLES: Record<PanelKind, string> = {
  subtitles: 'Subtitles',
  audio: 'Audio',
  playback: 'Playback',
};

/** The controls over the video. The video itself is a native window under this page. */
export function Player(props: { name: string; startPlay?: () => Promise<void>; onClose: () => void }) {
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState('');
  const [paused, setPaused] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [buffered, setBuffered] = useState(0);
  const [volume, setVolume] = useState(100);
  const [tracks, setTracks] = useState<api.Track[]>([]);
  const [chapters, setChapters] = useState<api.Chapter[]>([]);
  const [settings, setSettings] = useState<PlayerSettings>(DEFAULT_SETTINGS);

  const [full, setFull] = useState(false);
  const [resting, setResting] = useState(false);
  const [overBars, setOverBars] = useState(false);
  const [scrubbing, setScrubbing] = useState(false);
  const [panel, setPanel] = useState<OpenPanel | null>(null);
  const [showStats, setShowStats] = useState(false);
  const [stats, setStats] = useState<api.PlayerStats | null>(null);
  const [showRemaining, setShowRemaining] = useState(readTimeLeftPref);
  const [feedback, setFeedback] = useState('');
  const [hoverSeek, setHoverSeek] = useState<HoverSeek | null>(null);

  const [addonSubs, setAddonSubs] = useState<api.AddonSubtitle[] | null>(null);
  const [addonLoading, setAddonLoading] = useState(false);
  const [activeAddonPrimary, setActiveAddonPrimary] = useState<number | null>(null);
  const [activeAddonSecondary, setActiveAddonSecondary] = useState<number | null>(null);
  const [devices, setDevices] = useState<api.AudioDevice[] | null>(null);
  const [devicesLoading, setDevicesLoading] = useState(false);

  const lastVolume = useRef(100);
  const restTimer = useRef(0);
  const feedbackTimer = useRef(0);
  const addonLoadedRef = useRef(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const bubbleRef = useRef<HTMLDivElement>(null);
  const triggerRefs = useRef<Record<PanelKind, HTMLButtonElement | null>>({
    subtitles: null,
    audio: null,
    playback: null,
  });
  const lastPanelKind = useRef<PanelKind | null>(null);
  const returnFocusRef = useRef(false);
  const keepShownRef = useRef(true);
  const win = getCurrentWindow();

  const keepShown = !loaded || paused || panel !== null || overBars || scrubbing;
  keepShownRef.current = keepShown;

  function wake() {
    setResting(false);
    clearTimeout(restTimer.current);
    if (!keepShownRef.current) {
      restTimer.current = window.setTimeout(() => setResting(true), REST_AFTER);
    }
  }

  function showFeedback(text: string) {
    setFeedback(text);
    clearTimeout(feedbackTimer.current);
    feedbackTimer.current = window.setTimeout(() => setFeedback(''), FEEDBACK_MS);
  }

  async function fullscreen(on: boolean) {
    await win.setFullscreen(on);
    setFull(on);
  }

  function changeVolume(percent: number, announce = false) {
    const v = Math.max(0, Math.min(100, Math.round(percent)));
    if (v) lastVolume.current = v;
    setVolume(v);
    void api.setVolume(v);
    if (announce) showFeedback(v === 0 ? 'Muted' : `Volume ${v}%`);
  }

  const mute = (announce = false) => changeVolume(volume ? 0 : lastVolume.current, announce);

  function closePanel(returnFocus: boolean) {
    returnFocusRef.current = returnFocus;
    setPanel(null);
  }

  function togglePanel(kind: PanelKind, byKey: boolean) {
    setPanel((prev) => {
      if (prev?.kind === kind) {
        returnFocusRef.current = true;
        return null;
      }
      return { kind, byKey };
    });
  }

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
    else setActiveAddonPrimary(sub.index);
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

  useEffect(() => {
    let closed = false;
    const stop = listen<api.PlayerEvent>('player', ({ payload: e }) => {
      if (e.kind === 'loaded') setLoaded(true);
      else if (e.kind === 'paused') setPaused(e.value);
      else if (e.kind === 'time') setTime(e.value);
      else if (e.kind === 'duration') setDuration(e.value);
      else if (e.kind === 'buffered') setBuffered(e.value);
      else if (e.kind === 'volume') {
        if (e.value > 0) lastVolume.current = e.value;
        setVolume(e.value);
      } else if (e.kind === 'speed') setSettings((prev) => ({ ...prev, speed: e.value }));
      else if (e.kind === 'tracks') setTracks(e.value);
      else if (e.kind === 'chapters') setChapters(e.value);
      else if (e.kind === 'ended') props.onClose();
      else if (e.kind === 'failed') setError(friendlyError(e.value, 'Choose another source or try again later.'));
    });
    // Asked to play only once the events are being listened to.
    const begin = props.startPlay ?? api.playFile;
    stop.then(() => (closed ? undefined : begin())).catch((e) => setError(friendlyError(e, 'Choose another source or try again later.')));
    return () => {
      closed = true;
      clearTimeout(restTimer.current);
      clearTimeout(feedbackTimer.current);
      void stop.then((s) => s());
      void win.setFullscreen(false);
      void api.closePlayer();
    };
  }, []);

  // Poll stats once a second only while the stats card is shown.
  useEffect(() => {
    if (!showStats) return;
    let cancelled = false;
    const poll = () => {
      void api.playerStats().then(
        (s) => { if (!cancelled) setStats(s); },
        () => {},
      );
    };
    poll();
    const timer = window.setInterval(poll, 1000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [showStats]);

  // Lazy-load addon subtitles on first Subtitles open, and refresh audio devices on Audio open.
  useEffect(() => {
    let cancelled = false;
    if (panel?.kind === 'subtitles' && !addonLoadedRef.current) {
      addonLoadedRef.current = true;
      setAddonLoading(true);
      void api.addonSubtitles().then(
        (list) => { if (!cancelled) { setAddonSubs(list); setAddonLoading(false); } },
        () => { if (!cancelled) { setAddonSubs([]); setAddonLoading(false); } },
      );
    }
    if (panel?.kind === 'audio') {
      setDevicesLoading(true);
      void api.audioDevices().then(
        (list) => { if (!cancelled) { setDevices(list); setDevicesLoading(false); } },
        () => { if (!cancelled) { setDevices([]); setDevicesLoading(false); } },
      );
    }
    return () => { cancelled = true; };
  }, [panel?.kind]);

  // Move focus into an opened panel, and back to its button when closed.
  useEffect(() => {
    if (panel) {
      lastPanelKind.current = panel.kind;
      const el = panelRef.current;
      if (!el) return;
      // The choice in use first, so the arrows start from it.
      const target =
        el.querySelector<HTMLElement>('.panel-body [aria-pressed="true"]') ??
        el.querySelector<HTMLElement>('.panel-body button:not(:disabled), .panel-body input:not(:disabled)') ??
        el.querySelector<HTMLElement>('button:not(:disabled)');
      target?.focus();
    } else if (returnFocusRef.current && lastPanelKind.current) {
      returnFocusRef.current = false;
      triggerRefs.current[lastPanelKind.current]?.focus();
    }
  }, [panel?.kind]);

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
        e.preventDefault();
        e.stopPropagation();
        setShowStats((s) => !s);
        wake();
        return;
      }

      if (e.ctrlKey || e.altKey || e.metaKey) return;

      const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;

      if (k === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (panel) closePanel(true);
        else if (full) void fullscreen(false);
        else props.onClose();
        return;
      }

      if (k === 'c' || k === 'a' || k === 's') {
        e.preventDefault();
        e.stopPropagation();
        wake();
        togglePanel(k === 'c' ? 'subtitles' : k === 'a' ? 'audio' : 'playback', true);
        return;
      }

      if (panel) {
        if (k === 'ArrowDown' || k === 'ArrowUp') {
          const el = panelRef.current;
          if (!el) return;
          const items = [...el.querySelectorAll<HTMLElement>('.panel-body button:not(:disabled), .panel-body input:not(:disabled)')];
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
        // Space and horizontal arrows stay with the focused control inside the open panel.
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
        void api.seekBy(-SKIP);
        showFeedback(`-${SKIP} s`);
      } else if (k === 'ArrowRight') {
        e.preventDefault();
        e.stopPropagation();
        wake();
        void api.seekBy(SKIP);
        showFeedback(`+${SKIP} s`);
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
      } else if (k === '[' || k === ']') {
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
  }, [error, full, volume, paused, panel, duration, tracks, settings.speed, settings.subtitleDelay]);

  if (error) {
    return (
      <div class="player">
        <div class="message">
          <h2>This video can't be played</h2>
          <p class="note">{error}</p>
          <button type="button" class="button" onClick={props.onClose}>Go back</button>
        </div>
      </div>
    );
  }

  const hide = resting && !keepShown;
  const donePct = duration > 0 ? Math.max(0, Math.min(100, (time / duration) * 100)) : 0;
  const bufferedPct = duration > 0 ? Math.max(donePct, Math.min(100, (buffered / duration) * 100)) : 0;
  const subTracks = tracks.filter((t) => t.kind === 'sub');
  const audioTracks = tracks.filter((t) => t.kind === 'audio');
  const hoverChapter = hoverSeek ? chapterAt(chapters, hoverSeek.time) : null;
  const estBubbleWidth = Math.min(240, Math.max(72, (hoverChapter?.title?.length ?? 0) * 7 + 28));
  const bubbleWidth = bubbleRef.current?.offsetWidth || estBubbleWidth;
  const bubbleLeft = hoverSeek ? clampBubbleX(hoverSeek.pointerX, hoverSeek.trackWidth, bubbleWidth, 8) : 0;

  return (
    <div
      class={`player ${hide ? 'resting' : ''}`}
      onMouseMove={wake}
      onMouseDown={(e) => {
        if (!panel) return;
        const target = e.target as Element | null;
        if (target?.closest('.player-panel, [data-panel-trigger]')) return;
        const onControl = Boolean(target?.closest('button, input'));
        if (!onControl) e.preventDefault();
        closePanel(!onControl);
      }}
      onWheel={(e) => {
        if ((e.target as Element | null)?.closest('.player-panel')) return;
        wake();
        changeVolume(volume + (e.deltaY < 0 ? 5 : -5), true);
      }}
      onDblClick={(e) => {
        if (e.target === e.currentTarget && !panel) void fullscreen(!full);
      }}
    >
      {!loaded && <div class="message"><h2 class="pulse">{props.name}</h2></div>}

      <div class={`feedback-pill ${feedback ? 'shown' : ''}`} role="status" aria-live="polite">
        {feedback}
      </div>

      {showStats && <StatsCard stats={stats} onClose={() => setShowStats(false)} />}

      <div
        class="bar"
        data-tauri-drag-region
        onMouseEnter={() => setOverBars(true)}
        onMouseLeave={() => setOverBars(false)}
      >
        <button type="button" class="icon-button" title="Back (Esc)" aria-label="Back" onClick={props.onClose}>
          <ArrowLeft size={22} />
        </button>
        <span class="name" data-tauri-drag-region>{props.name}</span>
        <div class="bar-right">
          <button
            type="button"
            class={`icon-button ${showStats ? 'active' : ''}`}
            title="Stats (Ctrl+Shift+D)"
            aria-label="Stats"
            aria-pressed={showStats}
            onClick={() => setShowStats((s) => !s)}
          >
            <Activity size={19} />
          </button>
          <button
            type="button"
            class="icon-button"
            title="Full screen (F)"
            aria-label={full ? 'Exit full screen' : 'Full screen'}
            onClick={() => void fullscreen(!full)}
          >
            {full ? <Minimize size={20} /> : <Maximize size={20} />}
          </button>
        </div>
      </div>

      {panel && (
        <PlayerPanel
          title={PANEL_TITLES[panel.kind]}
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
          {panel.kind === 'playback' && (
            <PlaybackPanel
              settings={settings}
              onSpeed={(rate) => setSpeed(rate)}
              onFit={(mode) => setFit(mode)}
            />
          )}
        </PlayerPanel>
      )}

      <div
        class="controls"
        onMouseEnter={() => setOverBars(true)}
        onMouseLeave={() => setOverBars(false)}
      >
        <div
          class={`seek-wrap ${scrubbing ? 'scrubbing' : ''}`}
          onMouseMove={(e) => {
            if (duration <= 0) return;
            const rect = e.currentTarget.getBoundingClientRect();
            const pointerX = Math.max(0, Math.min(rect.width, e.clientX - rect.left));
            const ratio = rect.width > 0 ? pointerX / rect.width : 0;
            setHoverSeek({ time: ratio * duration, pointerX, trackWidth: rect.width });
          }}
          onMouseLeave={() => setHoverSeek(null)}
        >
          {hoverSeek && duration > 0 && (
            <div ref={bubbleRef} class="seek-bubble" style={{ left: `${bubbleLeft}px` }}>
              <span class="seek-bubble-time">{clock(hoverSeek.time)}</span>
              {hoverChapter?.title && <span class="seek-bubble-chapter">{hoverChapter.title}</span>}
            </div>
          )}
          <div class="seek-rail" aria-hidden="true">
            <div class="seek-buffered" style={{ width: `${bufferedPct}%` }} />
            <div class="seek-played" style={{ width: `${donePct}%` }} />
            {duration > 0 && chapters.map((ch, idx) => {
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
              void api.seekTo(t);
            }}
          />
        </div>

        <div class="line">
          <div class="line-left">
            <button
              type="button"
              class="icon-button"
              title={paused ? 'Play (Space)' : 'Pause (Space)'}
              aria-label={paused ? 'Play' : 'Pause'}
              onClick={() => void api.togglePause()}
            >
              {paused ? <Play size={24} fill="currentColor" /> : <Pause size={24} fill="currentColor" />}
            </button>
            <button
              type="button"
              class="icon-button"
              title="Back 10 seconds (←)"
              aria-label="Back 10 seconds"
              onClick={() => void api.seekBy(-SKIP)}
            >
              <RotateCcw size={20} />
            </button>
            <button
              type="button"
              class="icon-button"
              title="Forward 10 seconds (→)"
              aria-label="Forward 10 seconds"
              onClick={() => void api.seekBy(SKIP)}
            >
              <RotateCw size={20} />
            </button>
            <button
              type="button"
              class="icon-button"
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
            <button
              type="button"
              class="player-time"
              title={showRemaining ? 'Show elapsed time' : 'Show time remaining'}
              onClick={toggleTimeDisplay}
            >
              {showRemaining && duration > 0
                ? formatRemaining(time, duration, settings.speed, Date.now())
                : `${clock(time)} / ${clock(duration)}`}
            </button>
          </div>

          <div class="line-right">
            <button
              ref={(el) => { triggerRefs.current.subtitles = el; }}
              type="button"
              data-panel-trigger="subtitles"
              class={`icon-button ${panel?.kind === 'subtitles' ? 'active' : ''}`}
              title="Subtitles (C)"
              aria-label="Subtitles"
              aria-expanded={panel?.kind === 'subtitles'}
              onClick={() => togglePanel('subtitles', false)}
            >
              <Subtitles size={20} />
            </button>
            <button
              ref={(el) => { triggerRefs.current.audio = el; }}
              type="button"
              data-panel-trigger="audio"
              class={`icon-button ${panel?.kind === 'audio' ? 'active' : ''}`}
              title="Audio (A)"
              aria-label="Audio"
              aria-expanded={panel?.kind === 'audio'}
              onClick={() => togglePanel('audio', false)}
            >
              <AudioLines size={20} />
            </button>
            <button
              ref={(el) => { triggerRefs.current.playback = el; }}
              type="button"
              data-panel-trigger="playback"
              class={`icon-button ${panel?.kind === 'playback' ? 'active' : ''}`}
              title="Playback (S)"
              aria-label="Playback"
              aria-expanded={panel?.kind === 'playback'}
              onClick={() => togglePanel('playback', false)}
            >
              <SlidersHorizontal size={20} />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
