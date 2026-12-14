import { render } from 'preact';
import * as api from './api';
import { App } from './App';
import './styles.css';

/** Windows 11 draws its own backdrop behind the side rail; anything older gets a solid colour. */
async function isWindows11() {
  const agent = (navigator as { userAgentData?: { platform: string; getHighEntropyValues(k: string[]): Promise<{ platformVersion: string }> } }).userAgentData;
  if (agent?.platform !== 'Windows') return false;
  return parseInt((await agent.getHighEntropyValues(['platformVersion'])).platformVersion) >= 13;
}

const root = document.getElementById('root')!;
Promise.all([api.start(), isWindows11()]).then(
  ([start, backdrop]) => render(<App start={start} backdrop={backdrop} />, root),
  (e) => render(<div class="app solid"><p class="empty">Velocine could not start. {String(e)}</p></div>, root),
);
