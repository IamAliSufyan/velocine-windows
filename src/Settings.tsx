import { useEffect, useState } from 'preact/hooks';
import * as api from './api';
import { fileSize, THEMES } from './shell';

const LOCAL_SERVER = 'http://127.0.0.1:11470/';

export function Settings(props: {
  signedIn: boolean;
  theme: string;
  heroOn: boolean;
  version: string;
  server: string | undefined;
  online: boolean | null;
  onTheme: (id: string) => void;
  onHero: (on: boolean) => void;
  onServer: (address: string) => void;
  onSignIn: () => void;
  onSignedOut: () => void;
}) {
  const [email, setEmail] = useState('');
  const [size, setSize] = useState<number | null>(null);
  const [address, setAddress] = useState(props.server ?? LOCAL_SERVER);
  const [error, setError] = useState('');
  const fail = (e: unknown) => setError(String(e));
  const readSize = () => void api.cacheSize().then(setSize, fail);

  useEffect(() => {
    readSize();
    if (props.signedIn) api.accountEmail().then((e) => setEmail(e ?? ''), () => {});
  }, []);

  function saveServer(e: Event) {
    e.preventDefault();
    api.setServer(address).then((saved) => { setAddress(saved); props.onServer(saved); }, fail);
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
          <div class="row">
            <div>
              <strong>Velocine {props.version}</strong>
              <p class="note">An independent app. Not made or endorsed by Stremio. Video is played by libmpv.</p>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
