import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import {
  ArrowLeft, ArrowRight, Compass, Copy, Download, House, Library, Minus, PanelLeftClose, PanelLeftOpen, Search, Settings as Cog,
  Square, X,
} from 'lucide-preact';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import * as api from './api';
import { type Command, Palette } from './Palette';
import { Player } from './Player';
import { Settings } from './Settings';
import { canGoBack, canGoForward, current, move, newHistory, open, type Page, THEMES, themeById } from './shell';
import { SignIn } from './SignIn';
import { TitlePage } from './TitlePage';

const TABS = [
  { name: 'home', label: 'Home', icon: House, soon: 'Continue watching and your addons’ rows are not built yet.' },
  { name: 'discover', label: 'Discover', icon: Compass, soon: 'Browsing your addons’ catalogs is not built yet.' },
  { name: 'library', label: 'Library', icon: Library, soon: 'Your library is not shown here yet, but search finds its titles.' },
  { name: 'downloads', label: 'Downloads', icon: Download, soon: 'Downloads are not built yet.' },
] as const;

/** Browser shortcuts that make no sense in an app: reload, print, find, zoom and so on. */
const BROWSER_KEYS = /^(F3|F5|F7|ctrl\+[frpgjuos+=\-0])$/i;

const win = getCurrentWindow();

export function App({ start, backdrop }: { start: api.Start; backdrop: boolean }) {
  const [signedIn, setSignedIn] = useState(start.signedIn);
  const [history, setHistory] = useState(() =>
    newHistory({ name: start.signedIn || start.prefs.offline === 'yes' ? 'home' : 'signin' }),
  );
  const [theme, setTheme] = useState(themeById(start.prefs.theme));
  const [narrow, setNarrow] = useState(start.prefs.rail === 'narrow');
  const [palette, setPalette] = useState(false);
  const [playing, setPlaying] = useState(start.file);
  const [online, setOnline] = useState<boolean | null>(null);
  const page = current(history);
  const pageElement = useRef<HTMLElement>(null);

  const go = useCallback((to: Page) => setHistory((h) => open(h, to)), []);
  const step = useCallback((by: 1 | -1) => setHistory((h) => move(h, by)), []);
  const checkServer = useCallback(() => void api.serverOnline().then(setOnline, () => setOnline(false)), []);

  const pickTheme = useCallback((id: string) => {
    setTheme(themeById(id));
    void api.setPref('theme', id);
  }, []);
  const toggleRail = useCallback(() => {
    setNarrow((n) => {
      void api.setPref('rail', n ? 'wide' : 'narrow');
      return !n;
    });
  }, []);
  // The account is part of the history's pages, so a change starts a new one.
  const accountChanged = useCallback((isIn: boolean) => {
    setSignedIn(isIn);
    setHistory(newHistory({ name: isIn ? 'home' : 'signin' }));
    void api.setPref('offline', 'no');
  }, []);

  useEffect(() => {
    const style = document.documentElement.style;
    style.setProperty('--accent', theme.accent);
    style.setProperty('--bg', theme.bg);
    style.setProperty('--bg2', theme.bg2);
  }, [theme]);

  // The server is checked at start and when the app comes back to the front, never on a timer.
  useEffect(() => {
    checkServer();
    const focus = win.onFocusChanged(({ payload }) => payload && checkServer());
    const file = listen<string>('open-file', (e) => {
      // A second file replaces the one that plays: close first, then open on the next turn.
      setPlaying(null);
      setTimeout(() => setPlaying(e.payload));
    });
    return () => void Promise.all([focus, file]).then((stops) => stops.forEach((s) => s()));
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const name = (e.ctrlKey ? 'ctrl+' : '') + e.key;
      if (name.toLowerCase() === 'ctrl+k') setPalette((p) => !p && !playing);
      else if (name === 'ctrl+,') go({ name: 'settings' });
      else if (e.altKey && e.key === 'ArrowLeft') step(-1);
      else if (e.altKey && e.key === 'ArrowRight') step(1);
      else if (!BROWSER_KEYS.test(name)) return;
      e.preventDefault();
    };
    const onMouse = (e: MouseEvent) => {
      if (e.button !== 3 && e.button !== 4) return;
      e.preventDefault();
      if (playing) setPlaying(null);
      else step(e.button === 3 ? -1 : 1);
    };
    const onMenu = (e: MouseEvent) => e.target instanceof HTMLInputElement || e.preventDefault();
    addEventListener('keydown', onKey);
    addEventListener('mouseup', onMouse);
    addEventListener('contextmenu', onMenu);
    return () => {
      removeEventListener('keydown', onKey);
      removeEventListener('mouseup', onMouse);
      removeEventListener('contextmenu', onMenu);
    };
  }, [playing]);

  useEffect(() => {
    pageElement.current?.scrollTo(0, 0);
  }, [page]);

  const commands = useMemo<Command[]>(
    () => [
      ...TABS.map((t) => ({ name: `Go to ${t.label}`, run: () => go({ name: t.name }) })),
      { name: 'Open Settings', run: () => go({ name: 'settings' }) },
      { name: narrow ? 'Expand the side bar' : 'Collapse the side bar', run: toggleRail },
      ...THEMES.map((t) => ({ name: `Theme: ${t.name}`, run: () => pickTheme(t.id) })),
      signedIn
        ? { name: 'Sign out', run: () => void api.signOut().then(() => accountChanged(false)) }
        : { name: 'Sign in', run: () => go({ name: 'signin' }) },
      { name: 'Close Velocine', run: () => void win.close() },
    ],
    [narrow, signedIn],
  );

  // The video is under the page, so nothing of the app may cover it.
  if (playing) return <Player key={playing} name={playing} onClose={() => setPlaying(null)} />;

  const tab = TABS.find((t) => t.name === page.name);
  return (
    <div class={`app ${narrow ? 'narrow' : ''} ${!backdrop || theme.id === 'oled' ? 'solid' : ''}`}>
      <header class="topbar" data-tauri-drag-region>
        <button class="icon-button" title="Back (Alt+←)" aria-label="Back" disabled={!canGoBack(history)} onClick={() => step(-1)}><ArrowLeft size={18} /></button>
        <button class="icon-button" title="Forward (Alt+→)" aria-label="Forward" disabled={!canGoForward(history)} onClick={() => step(1)}><ArrowRight size={18} /></button>
        <div class="middle" data-tauri-drag-region>
          <button class="search-box" onClick={() => setPalette(true)}>
            <Search size={16} />
            <span>Search titles or type a command</span>
            <kbd>Ctrl K</kbd>
          </button>
        </div>
        <button class="status" title="Streaming server" onClick={() => go({ name: 'settings' })}>
          <i class={`dot ${online ? 'on' : ''}`} />
          <span>{online === null ? 'Checking server' : online ? 'Server online' : 'Server offline'}</span>
        </button>
        <WindowButtons />
      </header>

      <nav class="rail" aria-label="Pages">
        {TABS.map((t) => (
          <button key={t.name} title={narrow ? t.label : undefined} aria-label={t.label} aria-current={page.name === t.name ? 'page' : undefined} onClick={() => go({ name: t.name })}>
            <t.icon size={18} /><span>{t.label}</span>
          </button>
        ))}
        <div class="space" data-tauri-drag-region />
        <button title={narrow ? 'Settings' : undefined} aria-label="Settings" aria-current={page.name === 'settings' ? 'page' : undefined} onClick={() => go({ name: 'settings' })}>
          <Cog size={18} /><span>Settings</span>
        </button>
        <button title={narrow ? 'Expand' : undefined} aria-label={narrow ? 'Expand the side bar' : 'Collapse the side bar'} onClick={toggleRail}>
          {narrow ? <PanelLeftOpen size={18} /> : <PanelLeftClose size={18} />}<span>Collapse</span>
        </button>
      </nav>

      <main class="page" ref={pageElement} tabIndex={-1}>
        {tab && (
          <div class="empty">
            <h1>{tab.label}</h1>
            <p>{tab.soon}</p>
            <button class="button" onClick={() => setPalette(true)}><Search size={16} /> Search titles</button>
          </div>
        )}
        {page.name === 'title' && <TitlePage key={page.type + page.id} type={page.type} id={page.id} name={page.title} />}
        {page.name === 'signin' && (
          <SignIn
            onSignedIn={() => accountChanged(true)}
            onOffline={() => {
              void api.setPref('offline', 'yes');
              setHistory(newHistory({ name: 'home' }));
            }}
          />
        )}
        {page.name === 'settings' && (
          <Settings
            signedIn={signedIn} theme={theme.id} version={start.version} server={start.prefs.server} online={online}
            onTheme={pickTheme} onServer={(a) => { start.prefs.server = a; setOnline(null); checkServer(); }}
            onSignIn={() => go({ name: 'signin' })} onSignedOut={() => accountChanged(false)}
          />
        )}
      </main>

      {palette && (
        <Palette
          commands={commands} onClose={() => setPalette(false)}
          onTitle={(t) => go({ name: 'title', type: t.type, id: t.id, title: t.name })}
        />
      )}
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
