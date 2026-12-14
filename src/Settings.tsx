import { availableMonitors, type Monitor } from '@tauri-apps/api/window';
import { useEffect, useState } from 'preact/hooks';
import * as api from './api';
import { ProfileSettings } from './Profiles';
import { CLOSE_BUTTON_OPTIONS } from './downloadsText';
import { SKIP_MODES, type SkipMode, SKIP_STEPS } from './playerHelpers';
import { fileSize, THEMES } from './shell';
import { UpdateRow, type UpdatesStore } from './Updates';

const LOCAL_SERVER = 'http://127.0.0.1:11470/';

function SwitchRow(props: { name: string; note: string; on: boolean; onChange: (on: boolean) => void }) {
  // Pressed with the keyboard it changes at once; only a click slides.
  const [still, setStill] = useState(false);
  return (
    <div class="row">
      <div>
        <strong>{props.name}</strong>
        <p class="note">{props.note}</p>
      </div>
      <button
        type="button"
        class="dl-switch-btn"
        role="switch"
        aria-label={props.name}
        aria-checked={props.on}
        onClick={(e) => {
          setStill(e.detail === 0);
          props.onChange(!props.on);
        }}
      >
        <span class={`switch-track ${props.on ? 'on' : ''} ${still ? 'no-anim' : ''}`} aria-hidden="true">
          <span class="switch-knob" />
        </span>
      </button>
    </div>
  );
}

export function Settings(props: {
  signedIn: boolean;
  theme: string;
  heroOn: boolean;
  autoNext: boolean;
  skipStep: number;
  subtitlesOn: boolean;
  skipMode: SkipMode;
  skipOnline: boolean;
  fullscreenScreen: string;
  closeButton: api.CloseButtonPref;
  downloadFolder: string;
  version: string;
  autoUpdate: boolean;
  profiles: api.Profiles;
  onProfiles: (profiles: api.Profiles) => void;
  onOpenProfile: (profile: api.Profile) => void;
  onReopen: () => Promise<void>;
  hdr: boolean;
  onHdr: (on: boolean) => void;
  rtx: boolean;
  onRtx: (on: boolean) => void;
  showCalendar: boolean;
  onShowCalendar: (on: boolean) => void;
  episodeNotices: boolean;
  onEpisodeNotices: (on: boolean) => void;
  updates: UpdatesStore;
  server: string | undefined;
  online: boolean | null;
  onTheme: (id: string) => void;
  onHero: (on: boolean) => void;
  onAutoNext: (on: boolean) => void;
  onSkipStep: (seconds: number) => void;
  onSubtitles: (on: boolean) => void;
  onSkipMode: (mode: SkipMode) => void;
  onSkipOnline: (on: boolean) => void;
  onFullscreenScreen: (name: string) => void;
  onCloseButton: (value: api.CloseButtonPref) => void;
  onDownloadFolder: (folder: string) => void;
  onServer: (address: string) => void;
  onAutoUpdate: (on: boolean) => void;
  onSignIn: () => void;
  onSignedOut: () => void;
}) {
  const [hasRtx, setHasRtx] = useState(false);
  useEffect(() => void api.hasRtx().then(setHasRtx, () => {}), []);
  const [email, setEmail] = useState('');
  const [size, setSize] = useState<number | null>(null);
  const [address, setAddress] = useState(props.server ?? LOCAL_SERVER);
  const [choosingFolder, setChoosingFolder] = useState(false);
  const [switchNoAnim, setSwitchNoAnim] = useState(false);
  const [error, setError] = useState('');
  const [screens, setScreens] = useState<Monitor[]>([]);
  const fail = (e: unknown) => setError(String(e));
  const readSize = () => void api.cacheSize().then(setSize, fail);
  const closeOption = CLOSE_BUTTON_OPTIONS.find((o) => o.value === props.closeButton) ?? CLOSE_BUTTON_OPTIONS[0];

  useEffect(() => {
    readSize();
    availableMonitors().then(setScreens, () => {});
    if (props.signedIn) api.accountEmail().then((e) => setEmail(e ?? ''), () => {});
  }, []);

  function saveServer(e: Event) {
    e.preventDefault();
    api.setServer(address).then((saved) => { setAddress(saved); props.onServer(saved); }, fail);
  }

  async function chooseDownloadFolder() {
    setChoosingFolder(true);
    setError('');
    try {
      const picked = await api.downloadFolderChoose();
      if (picked) props.onDownloadFolder(picked);
    } catch (e) {
      fail(e);
    } finally {
      setChoosingFolder(false);
    }
  }

  return (
    <div class="settings">
      <h1>Settings</h1>
      {error && <p class="error" role="alert">{error}</p>}

      <section>
        <h2>Account</h2>
        <div class="card">
          <div class="row">
            <div>
              <strong>{props.signedIn ? email || 'Signed in' : 'Not signed in'}</strong>
              <p class="note">{props.signedIn ? 'Your Stremio account' : 'Sign in to use your own addons and library.'}</p>
            </div>
            {props.signedIn
              ? <button class="button" onClick={() => void api.signOut().then(props.onSignedOut, fail)}>Sign out</button>
              : <button class="button primary" onClick={props.onSignIn}>Sign in</button>}
          </div>
        </div>
      </section>

      <ProfileSettings profiles={props.profiles} onChange={props.onProfiles} onOpen={props.onOpenProfile} onReopen={props.onReopen} />

      <section>
        <h2>Theme</h2>
        <div class="swatches" role="radiogroup" aria-label="Theme">
          {THEMES.map((t) => (
            <button key={t.id} class="swatch" role="radio" aria-checked={t.id === props.theme} style={{ background: `linear-gradient(120deg, ${t.bg}, ${t.bg2})` }} onClick={() => props.onTheme(t.id)}>
              <i style={{ background: t.accent }} />{t.name}
            </button>
          ))}
        </div>
      </section>

      <section>
        <h2>Home</h2>
        <div class="card">
          <div class="row">
            <div>
              <strong>Featured banner</strong>
              <p class="note">Show the rotating spotlight banner at the top of Home.</p>
            </div>
            <button
              type="button"
              class={`button ${props.heroOn ? 'primary' : ''}`}
              aria-pressed={props.heroOn}
              onClick={() => props.onHero(!props.heroOn)}
            >
              {props.heroOn ? 'On' : 'Off'}
            </button>
          </div>
        </div>
      </section>

      <section>
        <h2>Calendar</h2>
        <div class="card">
          <SwitchRow name="Calendar page" note="Shows when new episodes and films of your library come out." on={props.showCalendar} onChange={props.onShowCalendar} />
          <SwitchRow name="Tell me about new episodes" note="A Windows notification when something in your library comes out." on={props.episodeNotices} onChange={props.onEpisodeNotices} />
        </div>
      </section>

      <section>
        <h2>Playback</h2>
        <div class="card">
          <div class="row dl-setting-stack">
            <div>
              <strong>Skip intro, recap and credits</strong>
              <p class="note">Press Enter or click the button. By itself, only intros and recaps are skipped.</p>
            </div>
            <div class="dl-close-choices" role="radiogroup" aria-label="Skip intro, recap and credits">
              {SKIP_MODES.map((m) => (
                <button
                  key={m.value}
                  type="button"
                  role="radio"
                  aria-checked={m.value === props.skipMode}
                  class={`choice-btn dl-close-choice ${m.value === props.skipMode ? 'active' : ''}`}
                  onClick={() => props.onSkipMode(m.value)}
                >
                  {m.label}
                </button>
              ))}
            </div>
          </div>
          {props.skipMode !== 'off' && (
            <SwitchRow name="Look up intro times online" note="When a file has no chapters, IntroDB is asked. It sees which episode plays, not your account." on={props.skipOnline} onChange={props.onSkipOnline} />
          )}
          {screens.length > 1 && (
            <div class="row dl-setting-stack">
              <div>
                <strong>Full-screen monitor</strong>
                <p class="note">Where a video opens when you go full screen.</p>
              </div>
              <div class="dl-close-choices" role="radiogroup" aria-label="Full-screen monitor">
                {['', ...screens.map((m) => m.name ?? '').filter(Boolean)].map((name, n) => (
                  <button
                    key={name}
                    type="button"
                    role="radio"
                    aria-checked={name === props.fullscreenScreen}
                    class={`choice-btn dl-close-choice ${name === props.fullscreenScreen ? 'active' : ''}`}
                    onClick={() => props.onFullscreenScreen(name)}
                  >
                    {name ? `Monitor ${n} (${screens[n - 1].size.width} × ${screens[n - 1].size.height})` : 'Where the window is'}
                  </button>
                ))}
              </div>
            </div>
          )}
          <div class="row">
            <div>
              <strong>Play the next episode by itself</strong>
              <p class="note">Start the next episode automatically when the current one ends.</p>
            </div>
            <button
              type="button"
              role="switch"
              class="dl-switch-btn"
              aria-checked={props.autoNext}
              aria-label="Play the next episode by itself"
              onClick={(e) => {
                setSwitchNoAnim(e.detail === 0);
                props.onAutoNext(!props.autoNext);
              }}
            >
              <span class={`switch-track ${props.autoNext ? 'on' : ''} ${switchNoAnim ? 'no-anim' : ''}`} aria-hidden="true">
                <span class="switch-knob" />
              </span>
            </button>
          </div>
          <div class="row">
            <div>
              <strong>Subtitles</strong>
              <p class="note">Show subtitles when a video starts, if it has them. C opens them in the player.</p>
            </div>
            <button
              type="button"
              role="switch"
              class="dl-switch-btn"
              aria-checked={props.subtitlesOn}
              aria-label="Subtitles"
              onClick={(e) => {
                setSwitchNoAnim(e.detail === 0);
                props.onSubtitles(!props.subtitlesOn);
              }}
            >
              <span class={`switch-track ${props.subtitlesOn ? 'on' : ''} ${switchNoAnim ? 'no-anim' : ''}`} aria-hidden="true">
                <span class="switch-knob" />
              </span>
            </button>
          </div>
          <div class="row dl-setting-stack">
            <div>
              <strong>Skip step</strong>
              <p class="note">How far the left and right arrow keys and the skip buttons jump.</p>
            </div>
            <div class="dl-close-choices" role="radiogroup" aria-label="Skip step">
              {SKIP_STEPS.map((step) => (
                <button
                  key={step}
                  type="button"
                  role="radio"
                  aria-checked={step === props.skipStep}
                  class={`choice-btn dl-close-choice ${step === props.skipStep ? 'active' : ''}`}
                  onClick={() => props.onSkipStep(step)}
                >
                  {step} s
                </button>
              ))}
            </div>
          </div>
        </div>
      </section>

      <section>
        <h2>Picture</h2>
        <div class="card">
          <SwitchRow name="Show HDR on an HDR screen" note="Off always converts HDR to normal colours. Other screens get that by themselves." on={props.hdr} onChange={props.onHdr} />
          {hasRtx && (
            <SwitchRow name="RTX Video Super Resolution" note="Your NVIDIA card sharpens videos below 4K. It also has to be on in the NVIDIA app, and uses more power." on={props.rtx} onChange={props.onRtx} />
          )}
          <div class="row">
            <div>
              <strong>Your own mpv.conf</strong>
              <p class="note">For anyone who knows mpv. Used from the next video on.</p>
            </div>
            <button type="button" class="button" onClick={() => void api.openMpvConf().catch(fail)}>Open</button>
          </div>
        </div>
      </section>

      <section>
        <h2>Downloads</h2>
        <div class="card">
          <div class="row">
            <div>
              <strong>Download folder</strong>
              <p class="note dl-setting-path" title={props.downloadFolder || undefined}>
                {props.downloadFolder || 'Default folder'}
              </p>
            </div>
            <button
              type="button"
              class="button"
              disabled={choosingFolder}
              onClick={() => void chooseDownloadFolder()}
            >
              Change
            </button>
          </div>
          <div class="row dl-setting-stack">
            <div>
              <strong>Close button</strong>
              <p class="note">{closeOption.note}</p>
            </div>
            <div class="dl-close-choices" role="radiogroup" aria-label="Close button">
              {CLOSE_BUTTON_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  role="radio"
                  aria-checked={opt.value === props.closeButton}
                  class={`choice-btn dl-close-choice ${opt.value === props.closeButton ? 'active' : ''}`}
                  onClick={() => props.onCloseButton(opt.value)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        </div>
      </section>

      <section>
        <h2>Streaming server</h2>
        <form class="card" onSubmit={saveServer}>
          <div class="row">
            <div>
              <strong>{props.online === null ? 'Checking…' : props.online ? 'Online' : 'Offline'}</strong>
              <p class="note">{props.online === false ? 'Open the Stremio app on this computer to start its server, or enter another address.' : 'The server that Stremio runs on this computer, or another one.'}</p>
            </div>
            <label class="field"><input aria-label="Server address" value={address} spellcheck={false} onInput={(e) => setAddress(e.currentTarget.value)} /></label>
            <button class="button">Save</button>
          </div>
        </form>
      </section>

      <section>
        <h2>Storage</h2>
        <div class="card">
          <div class="row">
            <div>
              <strong>Cache</strong>
              <p class="note">{size === null ? ' ' : `${fileSize(size)} of saved addon answers`}</p>
            </div>
            <button class="button" disabled={!size} onClick={() => void api.clearCache().then(readSize, fail)}>Clear</button>
          </div>
        </div>
      </section>

      <section>
        <h2>About</h2>
        <div class="card">
          <UpdateRow version={props.version} updates={props.updates} />
          <SwitchRow name="Automatic updates" note="New versions install when you close Velocine. When off, you're asked first." on={props.autoUpdate} onChange={props.onAutoUpdate} />
        </div>
      </section>
    </div>
  );
}
