import { render } from 'preact';
import { useState } from 'preact/hooks';
import * as api from './api';
import { App } from './App';
import './styles.css';

/** Windows 11 draws its own backdrop behind the side rail; anything older gets a solid colour. */
async function isWindows11() {
  const agent = (navigator as { userAgentData?: { platform: string; getHighEntropyValues(k: string[]): Promise<{ platformVersion: string }> } }).userAgentData;
  if (agent?.platform !== 'Windows') return false;
  return parseInt((await agent.getHighEntropyValues(['platformVersion'])).platformVersion) >= 13;
}

const load = () => Promise.all([api.start(), api.profiles()]);

/** Another profile starts the page over, so nothing of the one before is left in it. */
function Root(props: { first: Awaited<ReturnType<typeof load>>; backdrop: boolean }) {
  const [[start, profiles], setLoaded] = useState(props.first);
  const [round, setRound] = useState(0);
  const reopen = async () => {
    const [start, profiles] = await load();
    setLoaded([{ ...start, file: null }, profiles]);
    setRound((n) => n + 1);
  };
  return <App key={round} start={start} profiles={profiles} onReopen={reopen} backdrop={props.backdrop} />;
}

const root = document.getElementById('root')!;
Promise.all([load(), isWindows11()]).then(
  ([first, backdrop]) => render(<Root first={first} backdrop={backdrop} />, root),
  (e) => render(<div class="app solid"><p class="empty">Velocine could not start. {String(e)}</p></div>, root),
);
