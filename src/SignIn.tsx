import { openUrl } from '@tauri-apps/plugin-opener';
import { useEffect, useState } from 'preact/hooks';
import * as api from './api';

const ASK_EVERY = 3000;
const CODE_LIFETIME = 10 * 60_000;

/** Sign in with a Stremio account: email and password, or a code entered on another device. */
export function SignIn(props: { onSignedIn: () => void; onOffline: () => void }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(e: Event) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await api.signIn(email.trim(), password);
      props.onSignedIn();
    } catch (e) {
      setError(String(e));
      setBusy(false);
    }
  }

  return (
    <div class="signin">
      <div class="signin-card">
        <form onSubmit={submit}>
          <h1>Sign in to Stremio</h1>
          <p>Velocine uses the addons and library of your Stremio account.</p>
          <label class="field">Email<input type="email" required autoComplete="username" value={email} onInput={(e) => setEmail(e.currentTarget.value)} /></label>
          <label class="field">Password<input type="password" required autoComplete="current-password" value={password} onInput={(e) => setPassword(e.currentTarget.value)} /></label>
          {error && <p class="error" role="alert">{error}</p>}
          <button class="button primary" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
          <button type="button" class="text-button" onClick={props.onOffline}>Continue offline</button>
        </form>
        <LinkCode onSignedIn={props.onSignedIn} />
      </div>
    </div>
  );
}

function LinkCode({ onSignedIn }: { onSignedIn: () => void }) {
  const [link, setLink] = useState<api.LinkCode | null>(null);
  const [problem, setProblem] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let gone = false;
    let timer = 0;
    setLink(null);
    setProblem('');
    api.newLinkCode().then(
      (l) => {
        if (gone) return;
        setLink(l);
        const end = l.expiresAtMs || Date.now() + CODE_LIFETIME;
        const ask = async () => {
          // A failed check is not the end of the code: the next one may get through.
          const done = await api.checkLinkCode(l.code).catch(() => false);
          if (gone) return;
          if (done) onSignedIn();
          else if (Date.now() > end) {
            setLink(null);
            setProblem('This code has expired.');
          } else timer = window.setTimeout(ask, ASK_EVERY);
        };
        timer = window.setTimeout(ask, ASK_EVERY);
      },
      () => gone || setProblem('A code could not be made. Check your internet connection.'),
    );
    return () => {
      gone = true;
      clearTimeout(timer);
    };
  }, [attempt]);

  return (
    <div>
      <h2>Or use your phone</h2>
      {problem ? (
        <>
          <p>{problem}</p>
          <button class="button" onClick={() => setAttempt(attempt + 1)}>Get a new code</button>
        </>
      ) : (
        <>
          {link?.qrUrl ? <img class="qr" src={link.qrUrl} alt="QR code that opens the sign-in page" /> : <div class="qr waiting" />}
          <p>
            Scan the code, or enter this one at{' '}
            <button class="text-button" disabled={!link} onClick={() => link && void openUrl(`https://${link.link}`)}>{link?.link ?? 'link.stremio.com'}</button>
          </p>
          <p class="code">{link?.code ?? '····'}</p>
        </>
      )}
    </div>
  );
}
