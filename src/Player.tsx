import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { ArrowLeft, Maximize, Minimize, Pause, Play, RotateCcw, RotateCw, Volume2, VolumeX } from 'lucide-preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import * as api from './api';
import { friendlyError } from './pages';
import { clock } from './shell';

const REST_AFTER = 2500;
const SKIP = 10;

/** The controls over the video. The video itself is a native window under this page. */
export function Player(props: { name: string; startPlay?: () => Promise<void>; onClose: () => void }) {
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState('');
  const [paused, setPaused] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState(100);
  const [full, setFull] = useState(false);
  const [resting, setResting] = useState(false);
  const lastVolume = useRef(100);
  const rest = useRef(0);
  const win = getCurrentWindow();

  function wake() {
    setResting(false);
    clearTimeout(rest.current);
    rest.current = window.setTimeout(() => setResting(true), REST_AFTER);
  }

  async function fullscreen(on: boolean) {
    await win.setFullscreen(on);
    setFull(on);
  }

  function changeVolume(percent: number) {
    const v = Math.max(0, Math.min(100, percent));
    if (v) lastVolume.current = v;
    setVolume(v);
    void api.setVolume(v);
  }

  const mute = () => changeVolume(volume ? 0 : lastVolume.current);

  useEffect(() => {
    let closed = false;
    const stop = listen<api.PlayerEvent>('player', ({ payload: e }) => {
      if (e.kind === 'loaded') setLoaded(true);
      else if (e.kind === 'paused') setPaused(e.value);
      else if (e.kind === 'time') setTime(e.value);
      else if (e.kind === 'duration') setDuration(e.value);
      else if (e.kind === 'volume') setVolume(e.value);
      else if (e.kind === 'ended') props.onClose();
      else if (e.kind === 'failed') setError(friendlyError(e.value, 'Choose another source or try again later.'));
    });
    // Asked to play only once the events are being listened to.
    const begin = props.startPlay ?? api.playFile;
    stop.then(() => (closed ? undefined : begin())).catch((e) => setError(friendlyError(e, 'Choose another source or try again later.')));
    wake();
    return () => {
      closed = true;
      clearTimeout(rest.current);
      void stop.then((s) => s());
      void win.setFullscreen(false);
      void api.closePlayer();
    };
  }, []);

  useEffect(() => {
    const keys: Record<string, () => void> = {
      ' ': () => void api.togglePause(),
      ArrowLeft: () => void api.seekBy(-SKIP),
      ArrowRight: () => void api.seekBy(SKIP),
      ArrowUp: () => changeVolume(volume + 5),
      ArrowDown: () => changeVolume(volume - 5),
      m: mute,
      f: () => void fullscreen(!full),
      Escape: () => (full ? void fullscreen(false) : props.onClose()),
    };
    const onKey = (e: KeyboardEvent) => {
      const action = keys[e.key.length === 1 ? e.key.toLowerCase() : e.key];
      if (!action || e.ctrlKey || e.altKey) return;
      // Also keeps Space from pressing whichever button was clicked last.
      e.preventDefault();
      e.stopPropagation();
      wake();
      action();
    };
    addEventListener('keydown', onKey, true);
    return () => removeEventListener('keydown', onKey, true);
  }, [full, volume]);

  if (error) {
    return (
      <div class="player">
        <div class="message">
          <h2>This video can't be played</h2>
          <p class="note">{error}</p>
          <button class="button" onClick={props.onClose}>Go back</button>
        </div>
      </div>
    );
  }

  const hide = resting && loaded && !paused;
  return (
    <div
      class={`player ${hide ? 'resting' : ''}`}
      onMouseMove={wake}
      onWheel={(e) => { wake(); changeVolume(volume + (e.deltaY < 0 ? 5 : -5)); }}
      onDblClick={(e) => e.target === e.currentTarget && void fullscreen(!full)}
    >
      {!loaded && <div class="message"><h2 class="pulse">{props.name}</h2></div>}
      <div class="bar" data-tauri-drag-region>
        <button class="icon-button" title="Back (Esc)" aria-label="Back" onClick={props.onClose}><ArrowLeft size={22} /></button>
        <span class="name">{props.name}</span>
      </div>
      <div class="controls">
        <input
          type="range" min={0} max={duration || 1} value={time} aria-label="Position" aria-valuetext={clock(time)}
          style={{ '--done': `${duration ? (time / duration) * 100 : 0}%` }}
          onInput={(e) => { const t = +e.currentTarget.value; setTime(t); void api.seekTo(t); }}
        />
        <div class="line">
          <button class="icon-button" title={paused ? 'Play (Space)' : 'Pause (Space)'} aria-label={paused ? 'Play' : 'Pause'} onClick={() => void api.togglePause()}>
            {paused ? <Play size={24} fill="currentColor" /> : <Pause size={24} fill="currentColor" />}
          </button>
          <button class="icon-button" title="Back 10 seconds (←)" aria-label="Back 10 seconds" onClick={() => void api.seekBy(-SKIP)}><RotateCcw size={20} /></button>
          <button class="icon-button" title="Forward 10 seconds (→)" aria-label="Forward 10 seconds" onClick={() => void api.seekBy(SKIP)}><RotateCw size={20} /></button>
          <button class="icon-button" title="Mute (M)" aria-label={volume ? 'Mute' : 'Unmute'} onClick={mute}>{volume ? <Volume2 size={20} /> : <VolumeX size={20} />}</button>
          <input class="volume" type="range" min={0} max={100} value={volume} aria-label="Volume" style={{ '--done': `${volume}%` }} onInput={(e) => changeVolume(+e.currentTarget.value)} />
          <time>{clock(time)} / {clock(duration)}</time>
          <button class="icon-button" title="Full screen (F)" aria-label="Full screen" onClick={() => void fullscreen(!full)}>{full ? <Minimize size={20} /> : <Maximize size={20} />}</button>
        </div>
      </div>
    </div>
  );
}
