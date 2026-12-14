// Uses the installed app the way a person would, through WebView2's debug port, and takes a picture of each step.
// Usage: node drive.mjs <app.exe> <folder for the pictures>
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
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
await page.see('Sign in to see your library');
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
await page.key('1', 49, CTRL);
await page.home();
await page.close();
