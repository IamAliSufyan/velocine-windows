// Uses the installed app the way a person would, through WebView2's debug port, and takes a picture of each step.
// Usage: node drive.mjs <app.exe> <folder for the pictures>
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const [exe, folder] = process.argv.slice(2);
const PORT = 9222; // opened by prove.ps1
const video = resolve(import.meta.dirname, 'media/test-pattern.mp4');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(what, check, seconds = 20) {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    const value = await Promise.resolve().then(check).catch(() => false);
    if (value) return value;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await sleep(200);
  }
}

async function open(...args) {
  const app = spawn(exe, args, { stdio: 'inherit' });
  let answer = 'nothing';
  app.on('exit', (code) => { answer = `the app ended with ${code}`; });
  const target = await until('the page', async () => {
    const targets = await fetch(`http://127.0.0.1:${PORT}/json`).then((r) => r.json()).catch((e) => void (answer = String(e.cause ?? e)));
    if (targets) answer = JSON.stringify(targets);
    return targets?.find((t) => t.type === 'page' && t.url.includes('tauri.localhost'));
  }, 60).catch((e) => {
    console.log(`The debug port answered: ${answer}`);
    console.log(execFileSync('pwsh', ['-NoProfile', '-Command', "(Get-CimInstance Win32_Process -Filter \"Name='msedgewebview2.exe'\").CommandLine"]).toString());
    throw e;
  });
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((ok, no) => { socket.onopen = ok; socket.onerror = no; });
  const waiting = new Map();
  let id = 0;
  socket.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    waiting.get(m.id)?.(m);
    waiting.delete(m.id);
  };
  const send = (method, params = {}) => new Promise((ok, no) => {
    waiting.set(++id, (m) => (m.error ? no(new Error(m.error.message)) : ok(m.result)));
    socket.send(JSON.stringify({ id, method, params }));
  });
  const page = {
    async run(code) {
      const r = await send('Runtime.evaluate', { expression: code, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result.value;
    },
    see: (text, seconds) => until(`"${text}"`, () => page.run(`document.body.innerText.includes(${JSON.stringify(text)})`), seconds),
    home: () => until('the home page', () => page.run(`!!document.querySelector('.home-page') && !document.querySelector('.player')`)),
    async key(key, code, modifiers = 0) {
      const k = { key, windowsVirtualKeyCode: code, modifiers };
      await send('Input.dispatchKeyEvent', { type: key === ' ' ? 'keyDown' : 'rawKeyDown', ...k });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', ...k });
    },
    type: (text) => send('Input.insertText', { text }),
    click: (selector) => page.run(`document.querySelector(${JSON.stringify(selector)}).click()`),
    clickText: (text) => page.run(`[...document.querySelectorAll('button')].find((b) => b.innerText.trim() === ${JSON.stringify(text)}).click()`),
    async fill(selector, text) {
      await page.run(`document.querySelector(${JSON.stringify(selector)}).focus()`);
      await page.type(text);
    },
    async wakeMouse() {
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 600, y: 300 });
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 620, y: 310 });
      await sleep(300);
    },
    async middleClick(selector) {
      const at = await page.run(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 3 }; })()`);
      for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, ...at, button: 'middle', clickCount: 1 });
    },
    async hoverSeek(part) {
      const { x, y } = await page.run(`(() => { const r = document.querySelector('.seek-wrap').getBoundingClientRect(); return { x: r.x + r.width * ${part}, y: r.y + r.height / 2 }; })()`);
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x + 2, y });
    },
    seconds: () => page.run(`(() => { const [m, s] = document.querySelector('.player time').innerText.split(' / ')[0].split(':'); return m * 60 + +s; })()`),
    async close() {
      const ended = once(app, 'exit');
      // Not awaited: the app can be gone before it answers.
      page.run(`document.querySelector('.caption .close').click()`).catch(() => {});
      await Promise.race([ended, sleep(10_000).then(() => { throw new Error('The app did not close'); })]);
      await sleep(1500);
    },
  };
  return page;
}

const failed = [];
function picture(name, ...options) {
  execFileSync('pwsh', ['-NoProfile', '-File', join(import.meta.dirname, 'screenshot.ps1'), join(folder, `${name}.png`), ...options], { stdio: 'inherit' });
  console.log(`picture: ${name}`);
}

function expect(what, ok) {
  if (!ok) throw new Error(`Failed: ${what}`);
  console.log(`ok: ${what}`);
}

const CTRL = 2;
const ALT = 1;
const SHIFT = 8;
const ESC = ['Escape', 27];

// Node ends the app when it ends itself, so the picture of a failure is taken first.
process.on('uncaughtException', (e) => {
  console.error(e);
  picture('failure');
  process.exit(1);
});

// 1. First start, the palette, a title, settings
let page = await open();
await page.see('Sign in to Stremio');
await until('a link code', () => page.run(`/^[A-Z0-9]{4,}$/i.test(document.querySelector('.code').innerText)`)).catch((e) => console.log(`note: ${e.message}`));
await sleep(1500);
picture('01-sign-in');
await page.clickText('Continue offline');
await page.home();
picture('02-home');

await page.key('k', 75, CTRL);
await page.type('nosferatu');
await page.see('From your addons', 25);
await sleep(2000);
picture('03-search');
await page.key('Enter', 13);
await until('the title', () => page.run(`!!document.querySelector('.title-page-v2 .title-heading, .title-page-v2 .title-logo')`));
await sleep(2500);
picture('04-title');
await page.key('ArrowLeft', 37, ALT);
await page.home();
expect('Alt+Left goes back', true);

await page.key('k', 75, CTRL);
await page.type('>theme');
await page.see('Theme: OLED Black');
picture('05-commands');
await page.key(...ESC);
await page.key(',', 188, CTRL);
await page.see('Streaming server');
picture('06-settings');
await page.click('[aria-label="Collapse the side bar"]');
await page.clickText('OLED Black');
await sleep(400);
picture('07-oled-narrow');
await page.clickText('Stremio');
await page.click('[aria-label="Expand the side bar"]');
await page.click('[aria-label="Maximize"]');
await until('the maximized window', () => page.run(`!!document.querySelector('[aria-label="Restore"]')`));
await sleep(500);
picture('08-maximized');
await page.click('[aria-label="Restore"]');
await page.close();

// 2. A video given on the command line
page = await open(video);
await until('the video', async () => (await page.seconds()) >= 2, 40);
await page.wakeMouse();
picture('09-video', '-Video');
const before = await page.seconds();
await sleep(3000);
expect('the video moves on', (await page.seconds()) > before);
await page.key(' ', 32);
await until('the pause', () => page.run(`!!document.querySelector('[aria-label="Play"]')`));
const paused = await page.seconds();
await sleep(2000);
expect('Space pauses it', (await page.seconds()) === paused);
await page.key('ArrowRight', 39);
await until('the jump', async () => (await page.seconds()) >= paused + 8);
expect('Right skips ahead', true);
await page.key(' ', 32);
await page.key('f', 70);
await sleep(1500);
await page.wakeMouse();
picture('10-full-screen', '-Video');
await sleep(3500);
picture('11-controls-hidden', '-Video');
await page.key(...ESC);
await sleep(800);
expect('Esc leaves full screen first', await page.run(`!!document.querySelector('.player')`));
await page.key(...ESC);
await page.home();
picture('12-after-video');

// 3. A second start hands its video to the app that is open
spawn(exe, [video], { stdio: 'inherit' });
await until('the second video', async () => (await page.seconds()) >= 1, 30);
expect('a second start plays in the open app', true);
await page.key(...ESC);
await page.home();
await page.close();
expect('the app closes', true);

// 4. Signed in to the made-up account of test-server.mjs. The app stays signed in for the memory measurement.
const saved = async (id) => (await fetch('http://127.0.0.1:11470/test/log').then((r) => r.json())).findLast((i) => i._id === id);
page = await open();
await page.home();
await page.key('3', 51, CTRL);
await page.see('Local files work offline');
await page.clickText('Sign in');
await page.see('Sign in to Stremio');
await page.fill('input[type=email]', 'test@example.com');
await page.fill('input[type=password]', 'wrong');
await page.run(`document.querySelector('form').requestSubmit()`);
await until('the wrong password message', () => page.run(`!!document.querySelector('.error')`));
picture('14-wrong-password');
await page.run(`document.querySelector('input[type=password]').select()`);
await page.type('velocine-test');
await page.run(`document.querySelector('form').requestSubmit()`);
await page.key('1', 49, CTRL);
await page.see('Continue Watching', 30);
await sleep(2500);
picture('15-home');
await page.run(`document.querySelector('.page, main').scrollTo(0, 520)`);
await sleep(1000);
picture('16-home-rows');
await step('middle click and row names', async () => {
  const name = await page.run(`document.querySelector('.poster-card .poster-name').innerText`);
  await page.middleClick('.poster-card .poster-hit');
  await until('the preview', () => page.run(`!!document.querySelector('.floating-preview')`));
  await sleep(1200);
  picture('16b-preview');
  expect(`the preview of ${name} opens and Home stays`, await page.run(`!!document.querySelector('.home-page')`));
  await page.key('Escape', 27);
  await until('the preview closed', () => page.run(`!document.querySelector('.floating-preview')`));

  const rename = async (text) => {
    await page.run(`[...document.querySelectorAll('button')].find((b) => b.innerText.trim() === 'Edit rows').click()`);
    await until('the row editor', () => page.run(`!!document.querySelector('input.edit-row-name')`));
    await page.run(`(() => { const i = document.querySelector('input.edit-row-name'); i.focus(); i.select(); })()`);
    if (text) await page.type(text);
    else await page.key('Delete', 46);
    picture(text ? '16c-row-name' : '16d-row-name-back');
    await page.key('Enter', 13);
    await page.key('Escape', 27);
  };
  await rename('My films');
  await page.see('My films');
  await rename('');
  await until('the old name is back', () => page.run(`!document.body.innerText.includes('My films')`));
});

await page.key('2', 50, CTRL);
await until('the Discover posters', () => page.run(`document.querySelectorAll('.poster-card img').length >= 20`));
await page.run(`document.querySelectorAll('.poster-card button')[0].click()`);
await sleep(1500);
picture('17-discover');

await page.key('3', 51, CTRL);
await until('the library', () => page.run(`document.querySelectorAll('.poster-card').length >= 10`));
await sleep(1500);
picture('18-library');

await page.key('k', 75, CTRL);
await page.type('test series 1');
await page.see('Test Series 1');
await sleep(1000);
await page.key('Enter', 13);
await until('the episodes', () => page.run(`document.querySelectorAll('.episode-hit').length >= 8`));
await until('the sources', () => page.run(`document.querySelectorAll('.source-card:not(.skeleton)').length >= 10`));
await sleep(1500);
picture('19-series');
await page.run(`document.querySelectorAll('.episode-row')[4].querySelector('.small-icon').click()`);
await until('the watched mark in the account', () => saved('tt9900001'));
expect('marking an episode reaches the account', true);
await page.run(`document.querySelectorAll('.episode-hit')[5].click()`);
await sleep(2000);
await page.run(`document.querySelector('.source-card:not(.skeleton)').click()`);
await until('the source to play', async () => (await page.seconds()) >= 14, 60);
await page.wakeMouse();
picture('20-source', '-Video');
await page.key(...ESC);
await until('the progress in the account', async () => (await saved('tt9900001'))?.state.video_id === 'tt9900001:1:6');
expect('a source plays and its progress reaches the account', (await saved('tt9900001')).state.timeOffset >= 10_000);

// One failed step doesn't hide the others: each Windows run takes long.
async function step(name, run) {
  try {
    await run();
  } catch (e) {
    failed.push(name);
    console.log(`Failed step "${name}": ${e.message}`);
    console.log(await page.run(`window.__TAURI_INTERNALS__.invoke('downloads').then((d) => 'downloads: ' + JSON.stringify(d.items.map((i) => [i.episodeName, i.state, i.error])))`).catch(String));
    console.log(await page.run(`window.__TAURI_INTERNALS__.invoke('player_stats').then((s) => 'player: ' + JSON.stringify(s))`).catch(String));
    picture(`failed-${name.replaceAll(' ', '-')}`);
    // An open player would fail the next step too.
    for (let i = 0; i < 4 && (await has('.player').catch(() => false)); i++) {
      await page.key(...ESC);
      await sleep(700);
    }
  }
}

// 5. The player's panels, drawers, seek pictures, small window and next episode, on a clip with two sounds, subtitles and chapters
const has = (selector) => page.run(`!!document.querySelector(${JSON.stringify(selector)})`);
const active = (text) => page.run(`[...document.querySelectorAll('.player-panel [aria-pressed="true"]')].some((b) => b.innerText.includes(${JSON.stringify(text)}))`);
const choose = (text) => page.run(`[...document.querySelectorAll('.player-panel button')].find((b) => b.innerText.includes(${JSON.stringify(text)})).click()`);
const playing = (text, seconds = 40) => until(text, () => page.run(`document.querySelector('.player .name')?.innerText.includes(${JSON.stringify(text)}) && Math.round(document.querySelector('.player .seek-input')?.max) === 330`), seconds);
await until('the episodes', () => page.run(`document.querySelectorAll('.episode-hit').length >= 8`));
await page.run(`document.querySelectorAll('.episode-hit')[7].click()`);
await sleep(2000);
await page.run(`document.querySelector('.source-card:not(.skeleton)').click()`);
await playing('E8');
const streams = () => page.run(`window.__TAURI_INTERNALS__.invoke('player_stats').then((s) => !!s?.torrent)`);
await step('pause info', async () => {
  await page.key(' ', 32);
  await until('the title while paused', () => page.run(`!!document.querySelector('.pause-info.shown')?.innerText.includes('S1 E8')`));
  await sleep(500);
  picture('20a-paused'); // the shade dims the colours that -Video looks for
  await page.key(' ', 32);
  await until('the title to go', async () => !(await has('.pause-info.shown')));
  expect('a pause shows what is playing', true);
});
await step('subtitles', async () => {
  await page.key('c', 67);
  await until('the subtitles of the addon', () => page.run(`!!document.querySelector('.player-panel .sub-group')`));
  await choose('Spanish');
  await until('the Spanish subtitles', () => active('Spanish'));
  await sleep(1500);
  picture('21-subtitles', '-Video');
  await page.run(`document.querySelector('.player-panel .sub-group .panel-option').click()`);
  await until('the subtitles of the addon to be in use', () => page.run(`!!document.querySelector('.player-panel .sub-group [aria-pressed="true"]')`));
  await sleep(1500);
  picture('22-addon-subtitles', '-Video');
  expect('subtitles change', true);
});
await step('sound', async () => {
  await page.key('a', 65);
  await until('the sound tracks', () => page.run(`document.querySelector('.player-panel')?.innerText.includes('German')`));
  await choose('German');
  await until('the German sound', () => active('German'));
  await choose('Night mode');
  await sleep(1000);
  picture('23-sound', '-Video');
  expect('the sound track changes', true);
});
await step('speed', async () => {
  const setSpeed = (v) => page.run(`(() => {
    const i = document.querySelector('.player-panel input[type=range]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, ${JSON.stringify(String(v))});
    i.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const shown = (text) => until(`${text} speed`, () => page.run(`document.querySelector('.speed-value')?.innerText.trim() === ${JSON.stringify(text)}`));
  await page.key('s', 83);
  await until('the speed slider', () => has('.player-panel input[type=range]'));
  await setSpeed(1.5);
  await shown('1.5x');
  const from = await page.seconds();
  await sleep(4000);
  expect('1.5x speed is faster', (await page.seconds()) - from >= 5);
  await setSpeed(4);
  await shown('4x');
  picture('24-playback', '-Video');
  await setSpeed(1);
  await shown('1x');
  await page.key(...ESC);
  await until('the speed panel to close', async () => !(await has('.player-panel')));
});
await step('picture size', async () => {
  await page.wakeMouse();
  await page.click('[data-panel-trigger="more"]');
  await page.run(`[...document.querySelectorAll('.menu-popover button')].find((b) => b.innerText.includes('Picture size')).click()`);
  await page.run(`[...document.querySelectorAll('.menu-popover button')].find((b) => b.innerText.trim() === 'Fill').click()`);
  await until('picture size feedback', () => has('.feedback-pill.shown'));
  expect('picture size selection closes the menu', !(await has('.menu-popover')));
  picture('24b-picture', '-Video');
});
await step('cast', async () => {
  const tv = () => fetch('http://127.0.0.1:11470/test/tv').then((r) => r.json());
  await page.click('[data-panel-trigger="more"]');
  await page.run(`[...document.querySelectorAll('.menu-popover button')].find((b) => b.innerText.includes('Cast to a TV')).click()`);
  await until('Test TV in the cast panel', () => page.run(`document.querySelector('.player-panel')?.innerText.includes('Test TV')`));
  expect('Test TV is listed and VLC is not', await page.run(`!document.querySelector('.player-panel').innerText.includes('VLC')`));
  picture('24c-cast-list', '-Video');
  const at = await page.seconds();
  await choose('Test TV');
  await page.see('Playing on this TV');
  picture('24d-casting');
  const load = await until('the TV load', async () => (await tv()).log.findLast((c) => typeof c.source === 'string'));
  expect('the TV got the video and position', load.source.startsWith('http://127.0.0.1:11470/') && Math.abs(load.time / 1000 - at) < 15);
  let seen = (await tv()).log.length;
  await page.key(' ', 32);
  await until('the TV pause', async () => (await tv()).log.slice(seen).some((c) => c.paused === true));
  expect('Space pauses the TV', true);
  seen = (await tv()).log.length;
  await page.key(' ', 32);
  await until('the TV resume', async () => (await tv()).log.slice(seen).some((c) => c.paused === false));
  expect('Space resumes the TV', true);
  seen = (await tv()).log.length;
  await page.key('ArrowRight', 39);
  await until('the TV seek', async () => (await tv()).log.slice(seen).some((c) => typeof c.time === 'number' && c.time > load.time));
  expect('Right seeks on the TV', true);
  const tvAt = (await tv()).status.time / 1000;
  seen = (await tv()).log.length;
  await page.run(`[...document.querySelectorAll('.casting button')].find((b) => b.innerText.trim() === 'Play on this computer').click()`);
  await until('the TV stop', async () => (await tv()).log.slice(seen).some((c) => c.stop === true));
  await until('casting to end', async () => !(await has('.casting')));
  await until('the local video near the TV position', async () => Math.abs((await page.seconds()) - tvAt) < 15);
  const resumed = await page.seconds();
  await sleep(2000);
  expect('stopping cast continues locally from the TV position', (await page.seconds()) > resumed);
});
await step('seek picture', async () => {
  if (await has('.player-panel')) await page.key(...ESC);
  await page.wakeMouse();
  await page.hoverSeek(0.5);
  await until('the seek picture', () => has('.seek-bubble-img'), 30);
  picture('25-seek-picture', '-Video');
  expect('the seek bar shows a picture', true);
});
await step('library and player downloads', async () => {
  await page.key('d', 68);
  await page.see('Added to Downloads');
  await sleep(1500); // the first message goes away by itself
  await page.key('d', 68);
  await page.see('Already in Downloads');
  expect('D downloads what plays', true);
});
await step('stats', async () => {
  await page.key('d', 68, CTRL + SHIFT);
  await until('the stats', () => page.run(`document.querySelector('.stats-card')?.innerText.includes('640')`));
  picture('26-stats', '-Video');
  await page.key('d', 68, CTRL + SHIFT);
});
await step('episode list', async () => {
  await page.key('e', 69);
  await until('the episode list', () => page.run(`document.querySelectorAll('.drawer-ep-row').length >= 8`));
  await sleep(800);
  picture('27-episodes', '-Video');
});
await step('source switch', async () => {
  await page.key('o', 79);
  await until('the source list', () => page.run(`document.querySelectorAll('.player-drawer .source-card:not(.skeleton)').length >= 10`));
  picture('28-sources', '-Video');
  const spot = await page.seconds();
  await page.run(`[...document.querySelectorAll('.drawer-source-item:not(.playing) .source-card')].find((c) => c.textContent.includes('Direct')).click()`);
  await sleep(1000);
  await playing('E8');
  await until('the same spot', async () => (await page.seconds()) >= spot);
  expect('another source goes on from the same spot', (await page.seconds()) < spot + 30);
});
await step('small window', async () => {
  await page.key('p', 80);
  await until('the small window', async () => (await has('.player.mini')) && (await page.run('innerWidth < 700')));
  await sleep(1000);
  picture('29-small-window'); // in the corner, where -Video doesn't look
  await page.key('p', 80);
  await until('the big window', async () => !(await has('.player.mini')) && (await page.run('innerWidth > 800')));
  expect('the small window opens and closes', true);
});
await step('next episode', async () => {
  await page.key('9', 57);
  await page.key('ArrowRight', 39);
  await until('the next episode card', () => has('.upnext-card'));
  picture('30-up-next', '-Video');
  await playing('S2 E1', 60); // season 1 ends with episode 8
  expect('the next episode starts by itself', true);
  await page.key('5', 53); // half way, so there is something to resume
  await until('the middle', async () => (await page.seconds()) > 160);
  await sleep(1000);
});
await until('the end of the player', async () => !(await has('.player')) || void (await page.key(...ESC)));
await page.key('1', 49, CTRL);
await page.home();

// 6. Downloads: one episode, a season, the close question and the tray. Slow mode keeps a download running long enough to see.
const slow = (on) => fetch(`http://127.0.0.1:11470/test/slow?on=${on ? 1 : 0}`, { method: 'POST' });
const button = (scope, text) => `[...document.querySelectorAll(${JSON.stringify(`${scope} button`)})].find((b) => b.innerText.trim() === ${JSON.stringify(text)} && !b.disabled)`;
const press = async (scope, text, seconds) => {
  await until(`the button ${text}`, () => page.run(`!!${button(scope, text)}`), seconds);
  await page.run(`${button(scope, text)}.click()`);
};
const openSeries = async () => {
  await sleep(300); // no one presses a key in the same instant the player closes
  await page.key('k', 75, CTRL);
  await page.type('test series 1');
  await until('the series in the search', () => page.run(`document.querySelector('[role="option"][aria-selected="true"]')?.innerText.includes('Test Series 1')`));
  await page.key('Enter', 13);
  await until('the episodes', () => page.run(`document.querySelectorAll('.episode-hit').length >= 6`));
};
// By title: Windows also counts a helper window of Tauri that nobody sees as the app's main window.
const visible = () => execFileSync('pwsh', ['-NoProfile', '-Command', `$w = Add-Type -PassThru -Name W -Namespace V -MemberDefinition '[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindow(string c, string t); [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr w);'; $w::IsWindowVisible($w::FindWindow([NullString]::Value, 'Velocine'))`]).toString().trim() === 'True';
const filesIn = (dir) => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile());
await step('start over', async () => {
  await page.key(',', 188, CTRL);
  await until('the settings', () => has('.settings [aria-label="Subtitles"]'));
  await page.click('.settings [aria-label="Subtitles"]');
  await press('.settings', '30 s');
  await sleep(500);
  picture('30b-settings');
  await openSeries();
  await press('.title-actions', 'Start over', 40);
  await playing('S2 E1');
  expect('Start over plays from the beginning', (await page.seconds()) < 30);
  await page.key('c', 67);
  await until('subtitles to be off', () => active('Off'));
  expect('subtitles start off when chosen in Settings', true);
  await page.key('c', 67);
  const at = await page.seconds();
  await page.key('ArrowRight', 39);
  await until('the 30 second jump', async () => (await page.seconds()) >= at + 28);
  expect('Right skips the chosen 30 seconds', true);
  await page.key(...ESC);
  await until('the title page', async () => !(await has('.player')));
});
await step('download an episode', async () => {
  await page.key('4', 52, CTRL);
  await press('.downloads-page', 'Clear finished'); // the one from the player
  await until('the empty downloads page', () => has('.downloads-page .empty'));
  await slow(true);
  await openSeries();
  await page.run(`document.querySelectorAll('.episode-hit')[1].click()`);
  await until('the sources', () => page.run(`document.querySelector('.sources-panel .source-card')?.textContent.includes('tt9900001.2.2.') && document.querySelectorAll('.dl-source-btn').length >= 10`));
  await page.click('.dl-source-btn');
  await until('the progress on the source', () => has('.dl-source-active'));
  await sleep(3000);
  picture('31-download-source');
  await page.key('4', 52, CTRL);
  await until('the downloads', () => has('.dl-row'));
  await press('.dl-row', 'Pause');
  await until('the pause', () => has('.dl-row.dl-state-paused'));
  picture('32-download-paused');
  await press('.dl-row', 'Resume');
  await until('the download to go on', () => has('.dl-row.dl-state-running'));
  await slow(false);
  await until('the download to finish', () => has('.dl-row.dl-state-done'), 60);
  const folder = await page.run(`document.querySelector('.dl-folder').title`);
  const size = statSync(join(import.meta.dirname, 'media/test-tracks.mkv')).size;
  const files = filesIn(folder);
  console.log(`files: ${files.map((f) => f.name).join(', ')}`);
  const file = files.find((f) => f.name.includes('E02'));
  expect('the downloaded file is complete', file && statSync(join(file.parentPath, file.name)).size === size);
  picture('33-download-done');
});
await step('play the downloaded file', async () => {
  await press('.dl-row', 'Play');
  await playing('E2');
  await until('the picture', async () => (await page.seconds()) >= 2);
  await page.wakeMouse();
  picture('34-downloaded-video', '-Video');
  await page.key(...ESC);
  await until('the end of the player', async () => !(await has('.player')));
  expect('a downloaded file plays', true);
});
await step('downloaded file from everywhere', async () => {
  const leave = async () => {
    await page.key(...ESC);
    await until('the end of the player', async () => !(await has('.player')));
  };
  // A torrent of the episode, never the one that was downloaded.
  const peer = (episode) => `[...document.querySelectorAll('.sources-panel .dl-source-row .source-card')].find((c) => c.textContent.includes('tt9900001.2.${episode}.') && /Source5(?!\\d)/.test(c.textContent))`;
  const playPeer = async (episode) => {
    await page.run(`document.querySelectorAll('.season-tabs button')[1].click()`);
    await sleep(300);
    await page.run(`document.querySelectorAll('.episode-hit')[${episode - 1}].click()`);
    await until('the sources', () => page.run(`!!${peer(episode)}`));
    await page.run(`${peer(episode)}.click()`);
  };
  await openSeries();
  await playPeer(2);
  await playing('E2');
  expect('a source of a downloaded episode plays the file', !(await streams()));
  await leave();
  await playPeer(1);
  await until('E1', async () => (await page.run(`document.querySelector('.player .name')?.innerText.includes('E1')`)) && (await page.seconds()) >= 1, 40);
  expect('the episode before it comes from the server', await streams());
  // It may go on from where an earlier step left it.
  await page.run(`window.__TAURI_INTERNALS__.invoke('seek_to', { seconds: 1 })`);
  await until('the Skip button', () => page.run(`document.querySelector('.skip-segment')?.innerText.includes('Skip intro')`));
  picture('34a-skip-intro', '-Video');
  await page.key('Enter', 13);
  await until('the end of the intro', async () => (await page.seconds()) >= 10, 5);
  expect('Enter skips an intro that is known online', true);
  await page.key('e', 69);
  await until('the episode list', () => page.run(`document.querySelectorAll('.drawer-ep-row:not(.skeleton)').length >= 2`));
  await page.run(`document.querySelectorAll('.drawer-ep-row:not(.skeleton)')[1].click()`);
  await playing('E2');
  expect('the episode list plays the file', !(await streams()));
  // Dropping a file takes the same way as opening it from Explorer.
  const subtitles = join(folder, 'Dropped.srt');
  writeFileSync(subtitles, '1\n00:00:00,000 --> 00:05:00,000\nFrom a dropped file\n');
  spawn(exe, [subtitles], { stdio: 'inherit' });
  await until('the dropped subtitles', () => page.run(`document.querySelector('.toast')?.innerText.includes('Dropped.srt')`));
  await page.key('c', 67);
  await until('them in the panel', () => active('Dropped.srt'));
  expect('a subtitle file from the computer is shown', true);
  picture('34a-dropped-subtitles', '-Video');
  await page.key('c', 67);
  await page.wakeMouse();
  // The note is gone before a picture can be taken, so timers wait longer until then.
  await page.run(`window.realTimeout = window.setTimeout; window.setTimeout = (f, ms, ...rest) => window.realTimeout(f, ms * 10, ...rest); 0`);
  await page.run(`document.querySelector('.player [aria-label^="Forward"]').click()`);
  await page.run(`document.querySelector('.player [aria-label^="Forward"]').click()`);
  await until('the skipped seconds', () => page.run(`document.querySelector('.skip-note.forward')?.innerText.includes('+60 seconds')`));
  picture('34b-skip', '-Video');
  await page.run(`window.setTimeout = window.realTimeout; 0`);
  expect('a skip says how far it went', true);
  await leave();
  await page.key('1', 49, CTRL);
  await page.home();
  await until('the names under Continue Watching', () => page.run(`(() => { const n = document.querySelector('.cw-card .poster-name'), r = n?.getBoundingClientRect(); return !!r && r.height > 0 && n.contains(document.elementFromPoint(r.x + 5, r.y + 5)); })()`));
  picture('34c-continue-watching');
  expect('Continue Watching shows names', true);
});
await step('own mpv.conf and HDR', async () => {
  const conf = join(process.env.LOCALAPPDATA, 'io.github.iamalisufyan.velocine.windows', 'mpv.conf');
  // Marks the test video as HDR; the test machine's screen is a normal one.
  writeFileSync(conf, 'vf=format=gamma=pq:primaries=bt.2020\n');
  try {
    spawn(exe, [video], { stdio: 'inherit' });
    await until('the video', async () => (await page.seconds()) >= 2);
    await page.key('d', 68, CTRL + SHIFT);
    await until('the HDR line', () => page.run(`document.querySelector('.stats-card')?.innerText.includes('HDR10, converted for this screen')`));
    picture('34d-hdr', '-Video');
    expect('mpv.conf is used and HDR is converted for a normal screen', true);
    await page.key('d', 68, CTRL + SHIFT);
  } finally {
    rmSync(conf);
  }
  await page.key(...ESC);
  await until('the end of the player', async () => !(await has('.player')));
});
await step('calendar', async () => {
  await page.key('5', 53, CTRL);
  await until('the calendar', () => page.run(`document.querySelectorAll('.cal-card:not(.skeleton)').length >= 3`));
  await sleep(1500);
  picture('40-calendar');
  expect('a season that comes out at once is one entry', await page.run(`[...document.querySelectorAll('.cal-card')].some((c) => c.innerText.includes('S1 E1–4'))`));
  await page.run(`document.querySelector('.cal-day.today .cal-entry').click()`);
  await page.see('Weekly Test Show');
  expect('the calendar opens its titles', true);
});
await step('download a season', async () => {
  await slow(true);
  await openSeries();
  await page.run(`document.querySelectorAll('.season-tabs button')[1].click()`);
  await press('.dl-season-actions', 'Download season 2');
  await until('the season question', () => has('.dl-season-dialog'), 40);
  picture('35-season');
  await page.click('.dl-season-dialog .button.primary');
  await page.key('4', 52, CTRL);
  await until('the running downloads', () => has('.dl-group-row .dl-bar'));
  await sleep(2000);
  picture('36-season-downloads');
  expect('a season is added to the downloads', true);
});
await step('close question and tray', async () => {
  await page.click('.caption .close');
  await until('the close question', () => has('.dl-close-dialog'));
  expect('the window is found before it goes to the tray', visible());
  picture('37-close-question');
  await press('.dl-close-dialog', 'Keep downloading in the tray');
  await until('the window to go away', () => !visible());
  picture('38-tray');
  await sleep(3000);
  expect('it goes on in the tray', await page.run('true'));
  spawn(exe, [], { stdio: 'inherit' });
  await until('the window to come back', visible);
  await slow(false);
  await page.key('4', 52, CTRL);
  await until('every download to finish', () => page.run(`!!document.querySelector('.dl-group-row') && !document.querySelector('.dl-group-row .dl-bar.running, .dl-group-row .dl-bar.queued, .dl-group-row .dl-bar.paused')`), 120);
  picture('39-all-finished');
  expect('the downloads finish after the tray', true);
});
// Nothing may be left for the memory measurement.
await slow(false);
await page.key('4', 52, CTRL);
await press('.downloads-page', 'Clear finished', 60);
await until('the empty downloads page', () => has('.downloads-page .empty'));
await step('addons', async () => {
  const serverAddons = () => fetch('http://127.0.0.1:11470/test/addons').then((r) => r.json());
  const extraUrl = 'https://v3-cinemeta.strem.io/extra/manifest.json';
  const personalUrl = 'https://v3-cinemeta.strem.io/key=test-secret-token-1234/manifest.json';

  await page.key('6', 54, CTRL);
  await until('the addons list', () => page.run(`document.querySelectorAll('.addon-row:not(.addon-skel)').length >= 2`));
  await sleep(600);
  picture('40-addons');
  expect('protected addon has no remove button', !(await has('[aria-label="Remove Test Catalog"]')));
  expect('server starts with 2 addons', (await serverAddons()).length === 2);

  await press('.addons-head-actions', 'Add addon');
  await until('the add addon dialog', () => has('.addon-dialog .addon-input'));
  await page.fill('.addon-dialog .addon-input', extraUrl);
  await until('the found addon', () => page.run(`document.querySelector('.addon-found')?.innerText.includes('Test Extra')`));
  picture('41-addon-found');
  await press('.addon-dialog', 'Install');
  await until('Test Extra in the list', () => page.run(`document.querySelector('.addons-list')?.innerText.includes('Test Extra')`));
  expect('server has Test Extra after add', (await serverAddons()).some((a) => a.transportUrl === extraUrl));

  await press('.addons-head-actions', 'Add addon');
  await until('the add addon dialog', () => has('.addon-dialog .addon-input'));
  await page.fill('.addon-dialog .addon-input', personalUrl);
  await until('Test Personal found', () => page.run(`document.querySelector('.addon-found')?.innerText.includes('Test Personal')`));
  await press('.addon-dialog', 'Install');
  await until('Test Personal in the list', () => page.run(`document.querySelector('.addons-list')?.innerText.includes('Test Personal')`));
  expect('server has 4 addons after adding Test Personal', (await serverAddons()).length === 4);

  await press('.addons-head-actions', 'Share');
  await until('the share dialog', () => has('.addon-dialog .addon-dialog-list'));
  const shareCheck = await page.run(`(() => {
    const rows = [...document.querySelectorAll('.addon-dialog .addon-check-row')];
    const personal = rows.find((r) => r.innerText.includes('Test Personal'));
    const extra = rows.find((r) => r.innerText.includes('Test Extra'));
    const prot = rows.find((r) => r.innerText.includes('Test Catalog'));
    return {
      personalUnchecked: !!personal && !personal.querySelector('input').checked,
      personalWarn: !!personal && personal.innerText.includes('private key'),
      extraChecked: !!extra && extra.querySelector('input').checked,
      noProtected: !prot,
    };
  })()`);
  expect('share leaves out protected and leaves personal unchecked', shareCheck.personalUnchecked && shareCheck.personalWarn && shareCheck.extraChecked && shareCheck.noProtected);
  picture('42-share');
  const togglePersonal = () => page.run(`[...document.querySelectorAll('.addon-dialog .addon-check-row')].find((r) => r.innerText.includes('Test Personal')).querySelector('input').click()`);
  await togglePersonal();
  await until('code with personal ready', () => page.run(`!!${button('.addon-dialog', 'Copy code')}`));
  await togglePersonal();
  await press('.addon-dialog', 'Copy code');
  await until('Copied button', () => page.run(`[...document.querySelectorAll('.addon-dialog button')].some((b) => b.innerText.trim() === 'Copied')`));
  const code = execFileSync('pwsh', ['-NoProfile', '-Command', 'Get-Clipboard -Raw']).toString().trim();
  expect('copied a share code', code.startsWith('velocine-addons:'));
  const shared = JSON.parse(Buffer.from(code.slice('velocine-addons:'.length), 'base64url').toString('utf8'));
  expect('unticked personal addon is not in the copied share code', !shared.addons.some((a) => a.url === personalUrl));
  await page.key(...ESC);
  await until('the share dialog to close', async () => !(await has('.addon-dialog')));

  await page.click('[aria-label="Remove Test Extra"]');
  await until('Test Extra removed', () => page.run(`!document.querySelector('.addons-list')?.innerText.includes('Test Extra')`));
  expect('server dropped Test Extra', !(await serverAddons()).some((a) => a.transportUrl === extraUrl));

  await press('.addons-head-actions', 'Add addon');
  await until('the add addon dialog', () => has('.addon-dialog .addon-input'));
  await page.fill('.addon-dialog .addon-input', code);
  await until('the share code list', () => page.run(`document.querySelector('.addon-dialog-list')?.innerText.includes('Test Extra')`));
  await press('.addon-dialog', 'Install 1 addon');
  await until('Test Extra restored', () => page.run(`document.querySelector('.addons-list')?.innerText.includes('Test Extra')`));
  expect('server has Test Extra again after paste', (await serverAddons()).some((a) => a.transportUrl === extraUrl));

  await page.click('[aria-label="Remove Test Extra"]');
  await until('Test Extra removed again', () => page.run(`!document.querySelector('.addons-list')?.innerText.includes('Test Extra')`));
  await page.click('[aria-label="Remove Test Personal"]');
  await until('Test Personal removed', () => page.run(`!document.querySelector('.addons-list')?.innerText.includes('Test Personal')`));
  const finalList = await serverAddons();
  expect('server addons back to original 2', finalList.length === 2 && !finalList.some((a) => a.transportUrl === extraUrl || a.transportUrl === personalUrl));
});
await step('big screen and gamepad', async () => {
  await page.key('1', 49, CTRL);
  await page.home();
  const width = await page.run('innerWidth');
  await page.key('F11', 122);
  await until('everything larger', () => page.run(`document.documentElement.dataset.big === 'yes' && devicePixelRatio >= 1.25`));
  await sleep(1500);
  // A gamepad made of plain data: the test machine has none.
  await page.run(`(() => {
    const pad = { connected: true, index: 0, axes: [0, 0], buttons: Array.from({ length: 16 }, () => ({ pressed: false })) };
    navigator.getGamepads = () => [pad];
    document.hasFocus = () => true;
    window.pressPad = async (i) => {
      const wait = () => new Promise((r) => setTimeout(r, 120));
      pad.buttons[i].pressed = true; await wait();
      pad.buttons[i].pressed = false; await wait();
    };
    window.dispatchEvent(new Event('gamepadconnected'));
  })()`);
  const pad = (button) => page.run(`window.pressPad(${button})`);
  const focused = () => page.run(`(() => { const e = document.activeElement; return e.getAttribute('aria-label') || e.innerText || e.tagName; })()`);
  await page.run('document.activeElement.blur()');
  await pad(13);
  const first = await focused();
  await pad(15);
  const second = await focused();
  expect(`the pad moves the focus (${first} to ${second})`, first !== 'BODY' && first !== second);
  picture('45-big-screen');
  await pad(5);
  await until('the next page', () => page.run(`document.querySelector('[aria-current="page"]')?.innerText.includes('Discover')`));
  await pad(3);
  await until('the search', () => has('.palette'));
  await pad(1);
  await until('the search to close', async () => !(await has('.palette')));
  picture('46-big-screen-discover');
  await page.key('F11', 122);
  await until('the normal window', () => page.run(`!document.documentElement.dataset.big && innerWidth === ${width}`));
  expect('big screen leaves the window as it was', true);
});
await step('profiles', async () => {
  const pin = async (code) => {
    await until('the PIN', () => has('.profile-gate .pin'));
    await page.run(`document.querySelector('.profile-gate .pin').focus()`);
    await page.type(code);
  };
  await page.key(',', 188, CTRL);
  await press('.page', 'Set a PIN');
  await until('the new PIN', () => has('.pin.small'));
  await page.run(`document.querySelector('.pin.small').focus()`);
  await page.type('2468');
  await page.see('Has a PIN');
  await page.fill('input[aria-label="Name of the new profile"]', 'Sam');
  await press('.page', 'Add');
  await page.see('Sign in to Stremio');
  expect('a new profile starts signed out', await page.run(`document.querySelector('.topbar [aria-label="Profile: Sam"]') !== null && window.__TAURI_INTERNALS__.invoke('library_items').then((l) => l.length === 0)`));
  picture('41-new-profile');
  await page.click('.topbar [aria-label^="Profile"]');
  await press('.menu-popover', 'Profile 1');
  await pin('1111');
  await page.see("That PIN isn't right.");
  picture('42-pin');
  await pin('2468');
  await page.home();
  expect('the first profile kept its account', await page.run(`window.__TAURI_INTERNALS__.invoke('library_items').then((l) => l.length > 0)`));
  await page.close();
  page = await open();
  await page.see("Who's watching?");
  picture('43-locked');
  expect('nothing of the account is there before the PIN', await page.run(`window.__TAURI_INTERNALS__.invoke('library_items').then((l) => l.length === 0)`));
  await pin('2468');
  await page.home();
  await until('the library after the PIN', () => page.run(`window.__TAURI_INTERNALS__.invoke('library_items').then((l) => l.length > 0)`));
  await page.key(',', 188, CTRL);
  await press('.page', 'Remove PIN');
  await until('the PIN to go', async () => !(await page.run(`document.body.innerText.includes('Has a PIN')`)));
  picture('44-profiles');
  await page.run(`[...document.querySelectorAll('.page .row')].find((r) => r.querySelector('[aria-label="Name of Sam"]')).querySelector('.danger-btn').click()`);
  await press('.confirm-dialog', 'Remove profile');
  await until('one profile', async () => !(await has('[aria-label="Name of Sam"]')));
  expect('a profile is removed', true);
});
await page.key('1', 49, CTRL);
await page.home();
await step('server starts by itself', async () => {
  const dir = join(process.env.LOCALAPPDATA, 'Programs', 'Stremio');
  if (existsSync(dir)) throw new Error(`${dir} already exists`);
  const streamServer = async (on) => {
    const res = await fetch(`https://api.strem.io/test/stream-server?on=${on ? 1 : 0}`, { method: 'POST' });
    if (!res.ok) throw new Error(`stream-server?on=${on ? 1 : 0} returned ${res.status}`);
  };
  const fakePid = async () => {
    const data = await fetch('http://127.0.0.1:11470/settings').then((r) => r.json());
    return data?.fake ? data.pid : false;
  };
  const killFake = () => {
    try {
      execFileSync('taskkill', ['/F', '/IM', 'stremio-runtime.exe'], { stdio: 'ignore' });
    } catch {}
  };
  let created = false;
  try {
    mkdirSync(dir, { recursive: true });
    created = true;
    copyFileSync(process.execPath, join(dir, 'stremio-runtime.exe'));
    writeFileSync(
      join(dir, 'server.js'),
      "require('node:http').createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ values: {}, fake: true, pid: process.pid })); }).listen(11470, '127.0.0.1');\n",
    );
    await streamServer(false);
    const first = await until('the app to start the server', fakePid, 40);
    killFake();
    const second = await until('the app to restart the server', async () => {
      const p = await fakePid();
      return p && p !== first ? p : false;
    }, 40);
    expect('the app starts and restarts the streaming server by itself', !!first && !!second && first !== second);
  } finally {
    if (created) {
      rmSync(join(dir, 'server.js'), { force: true });
      for (let i = 0; i < 20; i++) {
        killFake();
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch {}
        if (!existsSync(dir)) break;
        await sleep(250);
      }
    }
    await until('test listener reopened', () => streamServer(true).then(() => true), 10).catch((e) => console.log(`cleanup: ${e.message}`));
  }
});
await page.close();
if (failed.length) throw new Error(`Failed steps: ${failed.join(', ')}`);
