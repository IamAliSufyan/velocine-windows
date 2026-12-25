// One small step in the running app for prove-update.ps1, through the WebView2 debug port.
const step = process.argv[2];
const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));

async function until(what, check) {
  for (let i = 0; i < 60; i++) {
    const value = await check().catch(() => null);
    if (value) return value;
    await wait(500);
  }
  throw new Error(`Not in time: ${what}`);
}

const target = await until('the page', async () => {
  const pages = await (await fetch('http://127.0.0.1:9222/json')).json();
  return pages.find((p) => p.type === 'page' && p.url.includes('tauri.localhost'));
});
const socket = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((ok, no) => { socket.onopen = ok; socket.onerror = no; });
let id = 0;
const run = (expression) => new Promise((ok, no) => {
  const mine = ++id;
  const hear = ({ data }) => {
    const answer = JSON.parse(data);
    if (answer.id !== mine) return;
    socket.removeEventListener('message', hear);
    if (answer.error || answer.result.exceptionDetails) no(new Error(JSON.stringify(answer.error ?? answer.result.exceptionDetails)));
    else ok(answer.result.result.value);
  };
  socket.addEventListener('message', hear);
  socket.send(JSON.stringify({ id: mine, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
});
const button = `[...document.querySelectorAll('.confirm-dialog button')].find((b) => b.innerText === 'Update')`;

await until('the app', () => run(`!!window.__TAURI_INTERNALS__ && !!document.querySelector('#app, #root, main')`));
if (step === 'switch-off' || step === 'switch-on') {
  const value = step === 'switch-on' ? 'yes' : 'no';
  await run(`window.__TAURI_INTERNALS__.invoke('set_pref', { key: 'autoUpdate', value: '${value}' }).then(() => true)`);
} else if (step === 'wait-for-dialog') {
  await until('the pop-up', () => run(`!!${button}`));
} else if (step === 'press-update') {
  await run(`${button}.click()`);
  await until('the side bar offers the restart', () => run(`document.querySelector('.rail-update')?.getAttribute('aria-label') === 'Restart to update'`));
} else if (step === 'press-restart') {
  await run(`document.querySelector('.rail-update').click()`);
} else {
  throw new Error(`Unknown step ${step}`);
}
console.log(`ok: ${step}`);
process.exit(0);
