// Captures full-resolution PNG screenshots, 60 fps MP4 clips with eased pointer motion,
// and a showcase.json timeline of clicks and panel rectangles for README / product video use.
// Usage: node scripts/showcase.mjs <app.exe> <clip.mp4> <output folder> [subtitles.srt] [--part=all|player|downloads]
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { basename, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createInterface } from 'node:readline';

const rawArgs = process.argv.slice(2);
let partArg = process.env.SHOWCASE_PART || 'all';
const positional = [];
for (let i = 0; i < rawArgs.length; i++) {
  const a = rawArgs[i];
  if (a === '--part' && i + 1 < rawArgs.length) {
    partArg = rawArgs[++i];
  } else if (a.startsWith('--part=')) {
    partArg = a.slice('--part='.length);
  } else {
    positional.push(a);
  }
}
const part = partArg.trim().toLowerCase();
if (!['all', 'player', 'downloads'].includes(part)) {
  console.error(`Invalid --part value: ${partArg} (expected all, player, or downloads)`);
  process.exit(2);
}

const [exe, clipArg, outArg, srtArg] = positional;
if (!exe || !clipArg || !outArg) {
  console.error('Usage: node scripts/showcase.mjs <app.exe> <clip.mp4> <output folder> [subtitles.srt] [--part=all|player|downloads]');
  process.exit(2);
}

const clipPath = resolve(clipArg);
const outDir = resolve(outArg);
const clipsDir = join(outDir, 'clips');
const srtPath = srtArg ? resolve(srtArg) : null;
const PORT = 9222;
const TV_PORT = 11470;
const CTRL = 2;
const ESC = ['Escape', 27];

if (!existsSync(clipPath)) throw new Error(`Clip not found: ${clipPath}`);
mkdirSync(clipsDir, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const round3 = (n) => Math.round(n * 1000) / 1000;

async function until(what, check, seconds = 20) {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    const value = await Promise.resolve().then(check).catch(() => false);
    if (value) return value;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await sleep(150);
  }
}

function expect(what, ok) {
  if (!ok) throw new Error(`Failed: ${what}`);
  console.log(`ok: ${what}`);
}

// Reuses the exact screenshot.ps1 (CopyFromScreen) method from drive.mjs so the native libmpv
// video child window under the transparent WebView2 is captured cleanly.
function picture(name) {
  const file = join(outDir, `${name}.png`);
  execFileSync('pwsh', ['-NoProfile', '-File', join(import.meta.dirname, 'screenshot.ps1'), file], { stdio: 'inherit' });
  console.log(`picture: ${name}`);
  return `${name}.png`;
}

// Same fake TV HTTP protocol as scripts/test-server.mjs, named "Living Room TV".
async function startFakeTvServer(durationSeconds) {
  const tvLength = Math.max(10_000, Math.round((durationSeconds || 480) * 1000));
  const tv = { state: 0, source: null, paused: false, volume: 1, base: 0, since: 0, length: 0 };

  function tvStatus() {
    let time = tv.base;
    if (tv.state === 3) {
      time += Date.now() - tv.since;
      if (tv.length > 0 && time >= tv.length) {
        time = tv.length;
        tv.base = tv.length;
        tv.state = 6;
        tv.paused = false;
      }
    }
    return { time: Math.round(time), length: tv.length, paused: tv.paused, state: tv.state, volume: tv.volume, source: tv.source };
  }

  function tvCommand(body) {
    const now = tvStatus();
    tv.base = now.time;
    tv.since = Date.now();
    if (body?.stop === true) {
      tv.state = 5;
      tv.source = null;
      tv.paused = false;
      tv.base = 0;
      return tvStatus();
    }
    if (body && typeof body.source === 'string') {
      tv.source = body.source;
      tv.length = tvLength;
      tv.base = Math.max(0, Math.min(tvLength, Number(body.time) || 0));
      tv.since = Date.now();
      tv.paused = false;
      tv.state = tv.base >= tvLength ? 6 : 3;
      return tvStatus();
    }
    if (typeof body?.time === 'number') {
      const max = tv.length || tvLength;
      tv.base = Math.max(0, Math.min(max, body.time));
      tv.since = Date.now();
      if (tv.length > 0 && tv.base >= tv.length) tv.state = 6;
      else if (tv.state === 6) tv.state = tv.paused ? 4 : 3;
    }
    if (typeof body?.paused === 'boolean') {
      tv.paused = body.paused;
      if (tv.state === 3 || tv.state === 4) {
        tv.state = body.paused ? 4 : 3;
        tv.since = Date.now();
      }
    }
    if (typeof body?.volume === 'number') {
      tv.volume = Math.max(0, Math.min(1, body.volume));
    }
    return tvStatus();
  }

  const sendJson = (res, status, data) => {
    const body = JSON.stringify(data);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  };

  const readJson = (req) => new Promise((ok, no) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > 1024 * 1024) { req.destroy(); no(new Error('Body too large')); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        ok(text ? JSON.parse(text) : {});
      } catch (e) {
        no(e);
      }
    });
    req.on('error', no);
  });

  const server = http.createServer(async (req, res) => {
    try {
      const path = new URL(req.url, 'http://127.0.0.1').pathname;
      if (req.method === 'GET' && path === '/settings') {
        return sendJson(res, 200, { values: { cacheSize: 0 }, options: [] });
      }
      if (req.method === 'GET' && (path === '/casting' || path === '/casting/')) {
        return sendJson(res, 200, [
          { id: 'living-room-tv', name: 'Living Room TV', type: 'chromecast' },
          { id: 'vlc', name: 'VLC', type: 'external' },
        ]);
      }
      if (path === '/casting/living-room-tv/player') {
        if (req.method === 'GET') return sendJson(res, 200, tvStatus());
        if (req.method === 'POST') return sendJson(res, 200, tvCommand(await readJson(req)));
      }
      sendJson(res, 404, { error: 'Not found' });
    } catch {
      if (!res.headersSent) sendJson(res, 400, { error: 'Bad request' });
    }
  });

  await new Promise((ok, no) => {
    server.once('error', no).once('listening', ok).listen(TV_PORT, '127.0.0.1');
  });
  console.log(`fake tv server ready on 127.0.0.1:${TV_PORT} (Living Room TV)`);
  return {
    close: () => new Promise((ok) => {
      server.close(() => ok());
      server.closeAllConnections();
    }),
  };
}

// Persistent PowerShell + Win32 helper for DPI-aware screen setup, window bounds, and smooth eased OS pointer motion.
function startDesktopHelper() {
  const psScript = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;

namespace VelocineShowcase {
  [StructLayout(LayoutKind.Sequential)]
  public struct POINT { public int X; public int Y; }

  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct DEVMODE {
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmDeviceName;
    public ushort dmSpecVersion;
    public ushort dmDriverVersion;
    public ushort dmSize;
    public ushort dmDriverExtra;
    public uint dmFields;
    public int dmPositionX;
    public int dmPositionY;
    public uint dmDisplayOrientation;
    public uint dmDisplayFixedOutput;
    public short dmColor;
    public short dmDuplex;
    public short dmYResolution;
    public short dmTTOption;
    public short dmCollate;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmFormName;
    public ushort dmLogPixels;
    public uint dmBitsPerPel;
    public uint dmPelsWidth;
    public uint dmPelsHeight;
    public uint dmDisplayFlags;
    public uint dmDisplayFrequency;
    public uint dmICMMethod;
    public uint dmICMIntent;
    public uint dmMediaType;
    public uint dmDitherType;
    public uint dmReserved1;
    public uint dmReserved2;
    public uint dmPanningWidth;
    public uint dmPanningHeight;
  }

  public static class Native {
    private const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    private const uint MOUSEEVENTF_LEFTUP = 0x0004;
    private const uint DM_PELSWIDTH = 0x00080000;
    private const uint DM_PELSHEIGHT = 0x00100000;
    private const int ENUM_CURRENT_SETTINGS = -1;

    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);
    [DllImport("user32.dll")] public static extern int GetSystemMetrics(int nIndex);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindow(string cls, string title);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT pt);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool EnumDisplaySettings(string dev, int modeNum, ref DEVMODE dm);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int ChangeDisplaySettings(ref DEVMODE dm, int flags);

    public static void InitDpi() {
      try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch {}
    }

    public static bool TrySetResolution(int w, int h) {
      DEVMODE dm = new DEVMODE();
      dm.dmSize = (ushort)Marshal.SizeOf(typeof(DEVMODE));
      if (!EnumDisplaySettings(null, ENUM_CURRENT_SETTINGS, ref dm)) return false;
      if (dm.dmPelsWidth == w && dm.dmPelsHeight == h) return true;
      dm.dmPelsWidth = (uint)w;
      dm.dmPelsHeight = (uint)h;
      dm.dmFields = DM_PELSWIDTH | DM_PELSHEIGHT;
      return ChangeDisplaySettings(ref dm, 0) == 0;
    }

    public static void MoveSmooth(int toX, int toY, int durationMs) {
      POINT start;
      GetCursorPos(out start);
      if (durationMs <= 0) {
        SetCursorPos(toX, toY);
        return;
      }
      var sw = Stopwatch.StartNew();
      int lastX = start.X;
      int lastY = start.Y;
      while (true) {
        double t = Math.Min(1.0, sw.Elapsed.TotalMilliseconds / durationMs);
        double e = t < 0.5 ? 4.0 * t * t * t : 1.0 - Math.Pow(-2.0 * t + 2.0, 3.0) / 2.0;
        int x = (int)Math.Round(start.X + (toX - start.X) * e);
        int y = (int)Math.Round(start.Y + (toY - start.Y) * e);
        if (x != lastX || y != lastY) {
          SetCursorPos(x, y);
          lastX = x;
          lastY = y;
        }
        if (t >= 1.0) break;
        Thread.Sleep(8);
      }
      SetCursorPos(toX, toY);
    }

    public static void LeftDown() { mouse_event(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, UIntPtr.Zero); }
    public static void LeftUp() { mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, UIntPtr.Zero); }
    public static void Click() {
      mouse_event(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, UIntPtr.Zero);
      Thread.Sleep(45);
      mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, UIntPtr.Zero);
    }
  }
}
"@
[VelocineShowcase.Native]::InitDpi()
[Console]::Out.WriteLine('{"ready":true}')
[Console]::Out.Flush()

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if (-not $line.Trim()) { continue }
  try {
    $cmd = $line | ConvertFrom-Json
    switch ($cmd.op) {
      'setResolution' {
        $w = [int]$cmd.width; $h = [int]$cmd.height
        if (Get-Command Set-DisplayResolution -ErrorAction SilentlyContinue) {
          try { Set-DisplayResolution $w $h -Force | Out-Null } catch {}
        }
        Start-Sleep -Milliseconds 300
        $curW = [VelocineShowcase.Native]::GetSystemMetrics(0)
        $curH = [VelocineShowcase.Native]::GetSystemMetrics(1)
        if ($curW -ne $w -or $curH -ne $h) {
          [void][VelocineShowcase.Native]::TrySetResolution($w, $h)
          Start-Sleep -Milliseconds 300
          $curW = [VelocineShowcase.Native]::GetSystemMetrics(0)
          $curH = [VelocineShowcase.Native]::GetSystemMetrics(1)
        }
        $res = @{ ok = $true; width = $curW; height = $curH }
      }
      'minimizeAll' {
        try { (New-Object -ComObject Shell.Application).MinimizeAll() } catch {}
        Start-Sleep -Milliseconds 250
        $res = @{ ok = $true }
      }
      'windowRect' {
        $hwnd = [VelocineShowcase.Native]::FindWindow([NullString]::Value, 'Velocine')
        if ($hwnd -eq [IntPtr]::Zero) { throw 'Velocine window not found' }
        $r = New-Object VelocineShowcase.RECT
        if (-not [VelocineShowcase.Native]::GetWindowRect($hwnd, [ref]$r)) { throw 'GetWindowRect failed' }
        $res = @{ ok = $true; left = $r.Left; top = $r.Top; width = ($r.Right - $r.Left); height = ($r.Bottom - $r.Top) }
      }
      'focusWindow' {
        $hwnd = [VelocineShowcase.Native]::FindWindow([NullString]::Value, 'Velocine')
        if ($hwnd -ne [IntPtr]::Zero) { [void][VelocineShowcase.Native]::SetForegroundWindow($hwnd) }
        $res = @{ ok = $true }
      }
      'move' {
        [VelocineShowcase.Native]::MoveSmooth([int]$cmd.x, [int]$cmd.y, [int]$cmd.ms)
        $res = @{ ok = $true }
      }
      'down' {
        [VelocineShowcase.Native]::LeftDown()
        $res = @{ ok = $true }
      }
      'up' {
        [VelocineShowcase.Native]::LeftUp()
        $res = @{ ok = $true }
      }
      'click' {
        [VelocineShowcase.Native]::Click()
        $res = @{ ok = $true }
      }
      'quit' {
        [Console]::Out.WriteLine('{"ok":true}')
        [Console]::Out.Flush()
        exit 0
      }
      default { throw "Unknown op: $($cmd.op)" }
    }
    [Console]::Out.WriteLine(($res | ConvertTo-Json -Compress))
    [Console]::Out.Flush()
  } catch {
    $err = @{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress
    [Console]::Out.WriteLine($err)
    [Console]::Out.Flush()
  }
}
`;

  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
  const proc = spawn('pwsh', ['-NoProfile', '-EncodedCommand', encoded], { stdio: ['pipe', 'pipe', 'inherit'] });
  const rl = createInterface({ input: proc.stdout });
  const queue = [];
  let readyResolve;
  const ready = new Promise((ok, no) => {
    readyResolve = ok;
    proc.once('exit', (code) => no(new Error(`Desktop helper exited early with ${code}`)));
  });

  rl.on('line', (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.ready) {
      readyResolve();
      return;
    }
    const next = queue.shift();
    if (!next) return;
    if (msg.ok) next.ok(msg);
    else next.no(new Error(msg.error ?? 'Desktop helper error'));
  });

  const call = (payload) => new Promise((ok, no) => {
    queue.push({ ok, no });
    proc.stdin.write(`${JSON.stringify(payload)}\n`);
  });

  return {
    ready,
    setResolution: (width, height) => call({ op: 'setResolution', width, height }),
    minimizeAll: () => call({ op: 'minimizeAll' }),
    windowRect: () => call({ op: 'windowRect' }),
    focusWindow: () => call({ op: 'focusWindow' }),
    moveTo: (x, y, ms = 750) => call({ op: 'move', x: Math.round(x), y: Math.round(y), ms: Math.round(ms) }),
    mouseDown: () => call({ op: 'down' }),
    mouseUp: () => call({ op: 'up' }),
    click: () => call({ op: 'click' }),
    async close() {
      try {
        await Promise.race([call({ op: 'quit' }), sleep(2000)]);
      } catch {}
      try { proc.stdin.end(); } catch {}
      try { proc.kill(); } catch {}
    },
  };
}

function ffprobeJson(file) {
  const raw = execFileSync(
    'ffprobe',
    ['-v', 'error', '-show_format', '-show_streams', '-show_chapters', '-of', 'json', file],
    { encoding: 'utf8' },
  );
  return JSON.parse(raw);
}

function parseFrameRate(rate) {
  if (!rate) return 60;
  const [n, d] = String(rate).split('/').map(Number);
  return d ? Math.round((n / d) * 100) / 100 : Number(n) || 60;
}

function probeCaptureBackend(screen) {
  const probeFile = join(clipsDir, '_probe_ddagrab.mp4');
  try {
    execFileSync(
      'ffmpeg',
      [
        '-y', '-loglevel', 'error',
        '-f', 'lavfi',
        '-i', `ddagrab=framerate=60:draw_mouse=1:video_size=${screen.width}x${screen.height},hwdownload,format=bgra`,
        '-t', '0.25',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
        probeFile,
      ],
      { stdio: 'pipe', timeout: 15_000 },
    );
    if (existsSync(probeFile) && statSync(probeFile).size > 0) {
      rmSync(probeFile, { force: true });
      console.log('capture backend: ddagrab');
      return 'ddagrab';
    }
  } catch (e) {
    console.log(`note: ddagrab unavailable (${e.stderr?.toString().trim() || e.message}), falling back to gdigrab`);
  } finally {
    rmSync(probeFile, { force: true });
  }
  console.log('capture backend: gdigrab');
  return 'gdigrab';
}

async function startRecording(name, backend, screen) {
  const rawFile = join(clipsDir, `${name}.raw.mp4`);
  const finalFile = join(clipsDir, `${name}.mp4`);
  rmSync(rawFile, { force: true });
  rmSync(finalFile, { force: true });

  const inputArgs = backend === 'ddagrab'
    ? ['-f', 'lavfi', '-i', `ddagrab=framerate=60:draw_mouse=1:video_size=${screen.width}x${screen.height},hwdownload,format=bgra`]
    : ['-f', 'gdigrab', '-framerate', '60', '-draw_mouse', '1', '-offset_x', '0', '-offset_y', '0', '-video_size', `${screen.width}x${screen.height}`, '-i', 'desktop'];

  // Capture live with ultrafast + near-lossless CRF so 60 fps recording doesn't starve libmpv on CI.
  const proc = spawn(
    'ffmpeg',
    [
      '-y', '-loglevel', 'info',
      ...inputArgs,
      '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '12',
      '-pix_fmt', 'yuv420p', '-r', '60',
      rawFile,
    ],
    { stdio: ['pipe', 'ignore', 'pipe'] },
  );

  let stderr = '';
  let startedAt = 0;
  let markStarted;
  let failStarted;
  const started = new Promise((ok, no) => {
    markStarted = ok;
    failStarted = no;
  });

  proc.stderr.on('data', (chunk) => {
    const text = chunk.toString('utf8');
    stderr += text;
    if (!startedAt && (text.includes('Press [q] to stop') || text.includes('frame='))) {
      startedAt = performance.now();
      markStarted();
    }
  });

  proc.once('error', (e) => {
    if (!startedAt) failStarted(e);
  });
  proc.once('close', (code) => {
    if (!startedAt) failStarted(new Error(`ffmpeg exited before recording (${code}): ${stderr.slice(-600)}`));
  });

  await Promise.race([
    started,
    sleep(15_000).then(() => { throw new Error(`Timed out waiting for ffmpeg ${name}: ${stderr.slice(-600)}`); }),
  ]);

  const clicks = [];
  const panels = [];
  let stopped = false;

  return {
    now: () => round3((performance.now() - startedAt) / 1000),
    addClick(label, pt) {
      clicks.push({ label, time: round3((performance.now() - startedAt) / 1000), x: Math.round(pt.x), y: Math.round(pt.y) });
    },
    addPanel(panelName, rect, openedAt = null) {
      panels.push({
        name: panelName,
        openedAt: openedAt ?? round3((performance.now() - startedAt) / 1000),
        rect,
      });
    },
    async stop() {
      if (stopped) return null;
      stopped = true;
      const closed = once(proc, 'close');
      // Writing 'q' to stdin lets ffmpeg flush frames and finalize the MP4 moov atom on Windows.
      try {
        proc.stdin.write('q\n');
        proc.stdin.end();
      } catch {}
      const [code] = await Promise.race([
        closed,
        sleep(15_000).then(() => {
          try { proc.kill('SIGKILL'); } catch {}
          throw new Error(`ffmpeg did not finalize ${name}: ${stderr.slice(-600)}`);
        }),
      ]);
      if (code !== 0 || !existsSync(rawFile) || statSync(rawFile).size === 0) {
        throw new Error(`ffmpeg recording failed for ${name} (code ${code}): ${stderr.slice(-600)}`);
      }
      const wallDuration = round3((performance.now() - startedAt) / 1000);

      // Finalize into a high-quality, faststart 60 fps MP4.
      execFileSync(
        'ffmpeg',
        [
          '-y', '-loglevel', 'error',
          '-i', rawFile,
          '-c:v', 'libx264', '-preset', 'medium', '-crf', '16',
          '-pix_fmt', 'yuv420p', '-r', '60',
          '-movflags', '+faststart',
          finalFile,
        ],
        { stdio: 'inherit' },
      );
      rmSync(rawFile, { force: true });

      const probe = ffprobeJson(finalFile);
      const vStream = probe.streams?.find((s) => s.codec_type === 'video');
      const duration = round3(Number(probe.format?.duration) || wallDuration);
      const entry = {
        name,
        file: `clips/${name}.mp4`,
        fps: parseFrameRate(vStream?.r_frame_rate ?? vStream?.avg_frame_rate),
        width: Number(vStream?.width) || screen.width,
        height: Number(vStream?.height) || screen.height,
        duration,
        clicks,
        panels,
      };
      console.log(`clip: ${name} (${entry.duration}s, ${entry.width}x${entry.height} @ ${entry.fps} fps, ${clicks.length} clicks)`);
      return entry;
    },
    abort() {
      if (stopped) return;
      stopped = true;
      try { proc.stdin.write('q\n'); proc.stdin.end(); } catch {}
      try { proc.kill(); } catch {}
      rmSync(rawFile, { force: true });
    },
  };
}

// Reuses drive.mjs's WebView2 CDP connection helper.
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
    try {
      console.log(execFileSync('pwsh', ['-NoProfile', '-Command', "(Get-CimInstance Win32_Process -Filter \"Name='msedgewebview2.exe'\").CommandLine"]).toString());
    } catch {}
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
    async key(key, code, modifiers = 0) {
      const k = { key, windowsVirtualKeyCode: code, modifiers };
      await send('Input.dispatchKeyEvent', { type: key === ' ' ? 'keyDown' : 'rawKeyDown', ...k });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', ...k });
    },
    type: (text) => send('Input.insertText', { text }),
    async fill(selector, text) {
      await page.run(`document.querySelector(${JSON.stringify(selector)}).focus()`);
      await page.type(text);
    },
    click: (selector) => page.run(`document.querySelector(${JSON.stringify(selector)}).click()`),
    clickText: (text) => page.run(`[...document.querySelectorAll('button')].find((b) => b.innerText.trim() === ${JSON.stringify(text)}).click()`),
    has: (selector) => page.run(`!!document.querySelector(${JSON.stringify(selector)})`),
    seconds: () => page.run(`(() => {
      const raw = document.querySelector('.player time')?.innerText?.split(' / ')[0]?.trim();
      if (!raw || raw.startsWith('-')) return 0;
      const parts = raw.split(':').map(Number);
      if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
      if (parts.length === 2) return parts[0] * 60 + parts[1];
      return 0;
    })()`),
    seekTo: (seconds) => page.run(`window.__TAURI_INTERNALS__.invoke('seek_to', { seconds: ${Number(seconds)} })`),
    setRange: (selector, value) => page.run(`(() => {
      const i = document.querySelector(${JSON.stringify(selector)});
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, ${JSON.stringify(String(value))});
      i.dispatchEvent(new Event('input', { bubbles: true }));
    })()`),
    async close() {
      const ended = once(app, 'exit');
      page.run(`document.querySelector('.caption .close')?.click()`).catch(() => {});
      await Promise.race([
        ended,
        sleep(10_000).then(() => {
          try { app.kill(); } catch {}
          throw new Error('The app did not close');
        }),
      ]);
      await sleep(1000);
    },
    async quit() {
      const ended = once(app, 'exit');
      page.run(`window.__TAURI_INTERNALS__.invoke('quit_app')`).catch(() => {});
      await Promise.race([
        ended,
        sleep(10_000).then(() => {
          try { app.kill(); } catch {}
          throw new Error('The app did not quit');
        }),
      ]);
      await sleep(1000);
    },
    kill() {
      try { app.kill(); } catch {}
    },
  };
  return page;
}

const clipProbe = ffprobeJson(clipPath);
const clipDuration = round3(Number(clipProbe.format?.duration) || 480);
const clipChapters = (clipProbe.chapters ?? []).map((c) => ({
  title: c.tags?.title ?? '',
  start: round3(Number(c.start_time) || 0),
  end: round3(Number(c.end_time) || 0),
}));

const manifestPath = join(outDir, 'showcase.json');
const freshManifest = () => ({
  screen: { width: 1920, height: 1080 },
  film: {
    title: basename(clipPath).replace(/\.[^.]+$/, ''),
    file: basename(clipPath),
    durationSeconds: clipDuration,
    chapters: clipChapters,
  },
  captureBackend: null,
  screenshots: [],
  recordings: [],
});

let manifest = freshManifest();
if (part === 'downloads' && existsSync(manifestPath)) {
  try {
    const existing = JSON.parse(readFileSync(manifestPath, 'utf8'));
    if (existing && Array.isArray(existing.screenshots) && Array.isArray(existing.recordings)) {
      manifest = { ...freshManifest(), ...existing };
    }
  } catch {}
}

const recordScreenshot = (entry) => {
  manifest.screenshots = manifest.screenshots.filter((s) => s.name !== entry.name);
  manifest.screenshots.push(entry);
};

const recordClip = (entry) => {
  manifest.recordings = manifest.recordings.filter((r) => r.name !== entry.name);
  manifest.recordings.push(entry);
};

let desktop = null;
let tvServer = null;
let page = null;
let activeRecorder = null;

try {
  desktop = startDesktopHelper();
  await desktop.ready;
  const screen = await desktop.setResolution(1920, 1080);
  manifest.screen = { width: screen.width, height: screen.height };
  console.log(`screen: ${screen.width}x${screen.height}`);
  await desktop.minimizeAll();

  const backend = probeCaptureBackend(screen);
  manifest.captureBackend = backend;

  // Convert CSS viewport rect into exact physical screen pixels (DPI-safe).
  const rectOf = async (jsExpr) => {
    const raw = await page.run(`(() => {
      const el = ${jsExpr};
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left, y: r.top, width: r.width, height: r.height, vw: innerWidth, vh: innerHeight };
    })()`);
    if (!raw || raw.vw <= 0 || raw.vh <= 0) return null;
    const win = await desktop.windowRect();
    const sx = win.width / raw.vw;
    const sy = win.height / raw.vh;
    return {
      x: Math.round(win.left + raw.x * sx),
      y: Math.round(win.top + raw.y * sy),
      width: Math.round(raw.width * sx),
      height: Math.round(raw.height * sy),
    };
  };

  const centerOf = (rect) => ({
    x: Math.round(rect.x + rect.width / 2),
    y: Math.round(rect.y + rect.height / 2),
  });

  const requireRect = async (what, jsExpr) => {
    const r = await until(what, () => rectOf(jsExpr), 10);
    return r;
  };

  const takePicture = (name, panel = null) => {
    const file = picture(name);
    recordScreenshot({ name, file, panel });
  };

  const smoothClick = async (rec, label, jsExpr, moveMs = 750) => {
    const rect = await requireRect(label, jsExpr);
    const pt = centerOf(rect);
    await desktop.moveTo(pt.x, pt.y, moveMs);
    await sleep(110);
    if (rec) rec.addClick(label, pt);
    await desktop.click();
    return { rect, pt };
  };

  const wakeControls = async () => {
    await desktop.moveTo(Math.round(screen.width * 0.5), Math.round(screen.height * 0.5), 180);
    await desktop.moveTo(Math.round(screen.width * 0.5) + 14, Math.round(screen.height * 0.5) + 6, 120);
    await until('player controls visible', async () => !(await page.has('.player.resting')), 5);
  };

  if (part === 'all' || part === 'player') {
  tvServer = await startFakeTvServer(clipDuration);

  page = await open(clipPath);

  // Wait for video playback and chapters to load.
  await until('the clip to play', async () => (await page.seconds()) >= 2, 60);
  await until('chapters on the seek bar', () => page.run(`document.querySelectorAll('.seek-tick').length >= 2`), 15);
  console.log('ok: clip loaded with chapters');

  // Go true full screen so no desktop, terminal, or taskbar is visible.
  await desktop.focusWindow();
  await page.key('f', 70);
  await until('full screen player', async () => {
    const fsBtn = await page.has('[aria-label="Exit full screen"]');
    const win = await desktop.windowRect();
    return fsBtn && win.width >= screen.width - 2 && win.height >= screen.height - 2;
  }, 15);
  await desktop.focusWindow();
  await sleep(900);
  console.log('ok: full screen active');

  // Ensure our .srt subtitle track is available; start with subtitles Off for clean early shots.
  await page.key('c', 67);
  await until('subtitles panel', () => page.has('.player-panel'), 10);
  await sleep(400);
  const subOptionCount = () => page.run(`document.querySelectorAll('.player-panel .panel-section:first-child .panel-option').length`);
  if ((await subOptionCount()) < 2 && srtPath && existsSync(srtPath)) {
    await page.key(...ESC);
    await until('subtitles panel closed', async () => !(await page.has('.player-panel')));
    spawn(exe, [srtPath], { stdio: 'inherit' });
    await until('subtitle file loaded toast', () => page.run(`!!document.querySelector('.toast')`), 15);
    await until('toast dismissed', () => page.run(`!document.querySelector('.toast')`), 15);
    await page.key('c', 67);
    await until('subtitles panel with loaded track', async () => (await subOptionCount()) >= 2, 10);
  }
  expect('at least one subtitle track is loaded', (await subOptionCount()) >= 2);
  // Turn subtitles Off until the subtitles showcase step.
  await page.run(`[...document.querySelectorAll('.player-panel .panel-option')].find((b) => b.innerText.trim() === 'Off')?.click()`);
  await page.key(...ESC);
  await until('subtitles panel closed', async () => !(await page.has('.player-panel')));

  // 1. Player with controls
  await page.seekTo(12);
  await until('opening scene position', async () => (await page.seconds()) >= 11 && (await page.seconds()) < 25, 10);
  await desktop.moveTo(Math.round(screen.width * 0.5), screen.height - 36, 250);
  await until('controls shown', async () => !(await page.has('.player.resting')), 5);
  await sleep(350);
  takePicture('01-player-controls');

  await page.click('[data-panel-trigger="more"]');
  await until('More menu', () => page.has('.player-more-menu'));
  takePicture('more-menu');
  await page.key(...ESC);
  await until('More menu closed', async () => !(await page.has('.player-more-menu')));
  await page.key(' ', 32);
  await until('paused player info', () => page.has('.pause-info.shown'));
  takePicture('paused-info');
  await page.key(' ', 32);
  await sleep(250);

  // 2. Speed panel (moving 1x to 1.5x): 60 fps MP4 + PNG
  await page.seekTo(14);
  await sleep(350);
  await wakeControls();
  activeRecorder = await startRecording('speed', backend, screen);
  await sleep(450);
  await smoothClick(activeRecorder, 'Open speed panel', `document.querySelector('[data-panel-trigger="speed"]')`, 750);
  await until('speed slider', () => page.has('.player-panel input[type=range]'));
  await sleep(240);
  const speedPanelRect = await requireRect('speed panel rect', `document.querySelector('.player-panel')`);
  activeRecorder.addPanel('speed', speedPanelRect);

  const speedRailRect = await requireRect('speed slider rail', `document.querySelector('.player-panel .panel-range-rail')`);
  const speedThumbRect = await requireRect('speed slider thumb', `document.querySelector('.player-panel .panel-range-thumb')`);
  const thumbStart = centerOf(speedThumbRect);
  // SPEEDS runs 0.5..4.0; 1.5x is (1.5 - 0.5) / (4.0 - 0.5) along the rail.
  const speedTarget = {
    x: Math.round(speedRailRect.x + speedRailRect.width * ((1.5 - 0.5) / (4.0 - 0.5))),
    y: Math.round(speedRailRect.y + speedRailRect.height / 2),
  };
  await desktop.moveTo(thumbStart.x, thumbStart.y, 600);
  await sleep(80);
  await desktop.mouseDown();
  await sleep(50);
  await desktop.moveTo(speedTarget.x, speedTarget.y, 850);
  await sleep(60);
  activeRecorder.addClick('Set speed to 1.5x', speedTarget);
  await desktop.mouseUp();
  const shownSpeed = await page.run(`document.querySelector('.speed-value')?.innerText.trim()`);
  if (shownSpeed !== '1.5x') {
    await page.setRange('.player-panel input[type=range]', 1.5);
  }
  await until('1.5x speed shown', () => page.run(`document.querySelector('.speed-value')?.innerText.trim() === '1.5x'`));
  await sleep(2000);
  manifest.recordings.push(await activeRecorder.stop());
  activeRecorder = null;

  takePicture('02-speed-panel', { name: 'speed', rect: speedPanelRect });
  await page.setRange('.player-panel input[type=range]', 1);
  await until('1x speed restored', () => page.run(`document.querySelector('.speed-value')?.innerText.trim() === '1x'`));
  await page.key(...ESC);
  await until('speed panel closed', async () => !(await page.has('.player-panel')));

  // 3. Picture size change: PNG (stretch transient feedback-pill timer like drive.mjs)
  await wakeControls();
  await page.run(`window.realTimeout = window.setTimeout; window.setTimeout = (f, ms, ...rest) => window.realTimeout(f, ms * 10, ...rest); 0`);
  await page.click('[data-panel-trigger="more"]');
  await page.run(`[...document.querySelectorAll('.player-more-menu button')].find((b) => b.innerText.includes('Picture size')).click()`);
  await page.run(`[...document.querySelectorAll('.player-more-menu button')].find((b) => b.innerText.trim() === 'Fill').click()`);
  await until('picture size changed to Fill', () => page.has('.feedback-pill.shown'));
  await sleep(400);
  takePicture('03-picture-size');
  await page.run(`window.setTimeout = window.realTimeout; 0`);
  // Cycle back to the original picture size (Fit).
  await page.click('[data-panel-trigger="more"]');
  await page.run(`[...document.querySelectorAll('.player-more-menu button')].find((b) => b.innerText.includes('Picture size')).click()`);
  await page.run(`[...document.querySelectorAll('.player-more-menu button')].find((b) => b.innerText.trim() === 'Fit').click()`);
  await until('feedback pill gone', async () => !(await page.has('.feedback-pill.shown')), 5);

  // 4. Seek bar preview picture: 60 fps MP4 + PNG
  await page.seekTo(105);
  await until('in The house chapter', async () => (await page.seconds()) >= 102, 10);
  await wakeControls();
  const seekRect = await requireRect('seek bar', `document.querySelector('.seek-wrap')`);
  const seekWarm = { x: Math.round(seekRect.x + seekRect.width * 0.2), y: Math.round(seekRect.y + seekRect.height / 2) };
  const seekStart = { x: Math.round(seekRect.x + seekRect.width * 0.32), y: Math.round(seekRect.y + seekRect.height / 2) };
  const seekMid = { x: Math.round(seekRect.x + seekRect.width * 0.52), y: Math.round(seekRect.y + seekRect.height / 2) };

  // Warm up libmpv's headless thumbnailer once so the recorded clip stays crisp and within 4-8 seconds.
  await desktop.moveTo(seekWarm.x, seekWarm.y, 150);
  await until('hover thumbnailer warmed up', () => page.has('.seek-bubble-img'), 25);
  await desktop.moveTo(Math.round(screen.width * 0.34), Math.round(screen.height * 0.52), 180);
  await until('warm-up bubble cleared', async () => !(await page.has('.seek-bubble')), 5);
  await wakeControls();

  activeRecorder = await startRecording('seek-preview', backend, screen);
  await sleep(450);
  await desktop.moveTo(seekStart.x, seekStart.y, 750);
  await until('first seek preview picture', () => page.has('.seek-bubble-img'), 10);
  await sleep(550);
  await desktop.moveTo(seekMid.x, seekMid.y, 950);
  await until('updated seek preview picture', () => page.has('.seek-bubble-img'), 10);
  const bubbleRect = await requireRect('seek bubble rect', `document.querySelector('.seek-bubble')`);
  activeRecorder.addPanel('seek-preview', bubbleRect);
  await sleep(1100);
  activeRecorder.addClick('Seek to previewed position', seekMid);
  await desktop.click();
  await sleep(1300);
  manifest.recordings.push(await activeRecorder.stop());
  activeRecorder = null;

  // Capture crisp PNG of the seek bar preview bubble.
  await desktop.moveTo(seekMid.x - 16, seekMid.y, 200);
  await desktop.moveTo(seekMid.x, seekMid.y, 160);
  await until('seek preview picture for PNG', () => page.has('.seek-bubble-img'), 15);
  const bubblePngRect = await requireRect('seek bubble PNG rect', `document.querySelector('.seek-bubble')`);
  await sleep(250);
  takePicture('04-seek-preview', { name: 'seek-preview', rect: bubblePngRect });
  await desktop.moveTo(Math.round(screen.width * 0.5), Math.round(screen.height * 0.5), 200);
  await until('seek bubble closed', async () => !(await page.has('.seek-bubble')), 5);

  // 5. Skip intro button before and after pressing: PNGs + 60 fps MP4
  const introChapter = clipChapters.find((c) => /^intro$/i.test(c.title)) ?? { start: 30, end: 95 };
  const introSeek = Math.min(introChapter.start + 8, introChapter.end - 12);
  await page.seekTo(introSeek);
  await until('Skip intro button', () => page.run(`document.querySelector('.skip-segment')?.innerText.includes('Skip intro')`), 15);
  await wakeControls();
  await sleep(350);
  const skipBeforeRect = await requireRect('skip intro button', `document.querySelector('.skip-segment')`);
  takePicture('05-skip-intro-before', { name: 'skip-intro', rect: skipBeforeRect });

  // Reset near start of Intro for the 60 fps recording.
  await page.seekTo(introSeek);
  await until('Skip intro ready for clip', () => page.run(`document.querySelector('.skip-segment')?.innerText.includes('Skip intro')`), 10);
  await desktop.moveTo(Math.round(screen.width * 0.58), Math.round(screen.height * 0.56), 220);
  await wakeControls();

  activeRecorder = await startRecording('skip-intro', backend, screen);
  await sleep(900);
  const skipRect = await requireRect('skip intro rect', `document.querySelector('.skip-segment')`);
  activeRecorder.addPanel('skip-intro', skipRect);
  await smoothClick(activeRecorder, 'Click Skip intro', `document.querySelector('.skip-segment')`, 850);
  await until('jumped past intro', async () => (await page.seconds()) >= introChapter.end - 2 && !(await page.has('.skip-segment')), 10);
  await sleep(2500);
  manifest.recordings.push(await activeRecorder.stop());
  activeRecorder = null;

  await wakeControls();
  await sleep(300);
  takePicture('06-skip-intro-after');

  // 6. Subtitles and the subtitle look panel: PNGs + 60 fps MP4
  await page.key('c', 67);
  await until('subtitles panel open', () => page.has('.player-panel'));
  await page.run(`[...document.querySelectorAll('.player-panel .panel-section:first-child .panel-option')].find((b) => b.innerText.trim() !== 'Off').click()`);
  await until('subtitle track selected', () => page.run(`[...document.querySelectorAll('.player-panel .panel-section:first-child .panel-option')].some((b) => b.getAttribute('aria-pressed') === 'true' && b.innerText.trim() !== 'Off')`));
  await page.key(...ESC);
  await until('subtitles panel closed', async () => !(await page.has('.player-panel')));

  await page.seekTo(121);
  await until('subtitle scene', async () => (await page.seconds()) >= 120, 10);
  await sleep(600);
  await wakeControls();
  await sleep(250);
  takePicture('07-subtitles');

  await page.seekTo(126);
  await until('subtitle clip scene', async () => (await page.seconds()) >= 125, 10);
  await wakeControls();

  activeRecorder = await startRecording('subtitles', backend, screen);
  await sleep(450);
  await smoothClick(activeRecorder, 'Open subtitles panel', `document.querySelector('[data-panel-trigger="subtitles"]')`, 750);
  await until('subtitles look controls', () => page.run(`document.querySelector('.player-panel')?.innerText.includes('Background box')`));
  await sleep(260);
  const subPanelRect = await requireRect('subtitles panel rect', `document.querySelector('.player-panel')`);
  activeRecorder.addPanel('subtitles', subPanelRect);

  await smoothClick(
    activeRecorder,
    'Toggle subtitle background box',
    `[...document.querySelectorAll('.player-panel button[role="switch"]')].find((b) => b.innerText.includes('Background box'))`,
    650,
  );
  await sleep(300);

  // Smoothly drag subtitle Size slider from 100% to 130%.
  const sizeControlExpr = `[...document.querySelectorAll('.player-panel .panel-control')].find((c) => c.querySelector('.panel-control-label')?.innerText.trim() === 'Size')`;
  const sizeRailRect = await requireRect('subtitle size rail', `(${sizeControlExpr}).querySelector('.panel-range-rail')`);
  const sizeThumbRect = await requireRect('subtitle size thumb', `(${sizeControlExpr}).querySelector('.panel-range-thumb')`);
  const sizeStart = centerOf(sizeThumbRect);
  // Size slider runs 50..200; 130% is (130 - 50) / (200 - 50).
  const sizeTarget = {
    x: Math.round(sizeRailRect.x + sizeRailRect.width * ((130 - 50) / (200 - 50))),
    y: Math.round(sizeRailRect.y + sizeRailRect.height / 2),
  };
  await desktop.moveTo(sizeStart.x, sizeStart.y, 550);
  await sleep(80);
  await desktop.mouseDown();
  await sleep(50);
  await desktop.moveTo(sizeTarget.x, sizeTarget.y, 700);
  await sleep(60);
  activeRecorder.addClick('Set subtitle size to 130%', sizeTarget);
  await desktop.mouseUp();
  await page.run(`(() => {
    const i = (${sizeControlExpr})?.querySelector('input[type=range]');
    if (i && i.value !== '130') {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, '130');
      i.dispatchEvent(new Event('input', { bubbles: true }));
    }
  })()`);
  await sleep(1600);
  manifest.recordings.push(await activeRecorder.stop());
  activeRecorder = null;

  takePicture('08-subtitles-panel', { name: 'subtitles', rect: subPanelRect });

  // Reset subtitle look and turn subtitles off for subsequent clean shots.
  await page.run(`[...document.querySelectorAll('.player-panel button[role="switch"]')].find((b) => b.innerText.includes('Background box'))?.click()`);
  await page.run(`(() => {
    const i = (${sizeControlExpr})?.querySelector('input[type=range]');
    if (i) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, '100');
      i.dispatchEvent(new Event('input', { bubbles: true }));
    }
  })()`);
  await page.run(`[...document.querySelectorAll('.player-panel .panel-option')].find((b) => b.innerText.trim() === 'Off')?.click()`);
  await page.key(...ESC);
  await until('subtitles panel closed', async () => !(await page.has('.player-panel')));

  // 7. Sound panel: PNG
  await page.seekTo(180);
  await sleep(450);
  await wakeControls();
  await page.click('[data-panel-trigger="subtitles"]');
  await page.click('.player-panel [role="tab"][aria-selected="false"]');
  await until('audio panel loaded', () => page.run(`!!document.querySelector('.player-panel') && !document.querySelector('.player-panel').innerText.includes('Loading devices')`), 10);
  await page.run(`[...document.querySelectorAll('.player-panel button[role="switch"]')].find((b) => b.innerText.includes('Night mode'))?.click()`);
  await sleep(350);
  const audioPanelRect = await requireRect('audio panel rect', `document.querySelector('.player-panel')`);
  takePicture('09-sound-panel', { name: 'audio', rect: audioPanelRect });
  await page.run(`[...document.querySelectorAll('.player-panel button[role="switch"]')].find((b) => b.innerText.includes('Night mode'))?.click()`);
  await page.key(...ESC);
  await until('audio panel closed', async () => !(await page.has('.player-panel')));

  // 8. Cast list ("Living Room TV"): 60 fps MP4 + PNG
  await page.seekTo(205);
  await sleep(450);
  await wakeControls();

  activeRecorder = await startRecording('cast-list', backend, screen);
  await sleep(550);
  await page.click('[data-panel-trigger="more"]');
  await smoothClick(activeRecorder, 'Open cast list', `[...document.querySelectorAll('.player-more-menu button')].find((b) => b.innerText.includes('Cast to a TV'))`, 800);
  await until('Living Room TV in cast panel', () => page.run(`document.querySelector('.player-panel')?.innerText.includes('Living Room TV')`), 10);
  expect('Living Room TV listed and VLC hidden', await page.run(`!document.querySelector('.player-panel').innerText.includes('VLC')`));
  await sleep(220);
  const castPanelRect = await requireRect('cast panel rect', `document.querySelector('.player-panel')`);
  activeRecorder.addPanel('cast', castPanelRect);
  const tvRect = await requireRect('Living Room TV row', `[...document.querySelectorAll('.player-panel .panel-option')].find((b) => b.innerText.includes('Living Room TV'))`);
  await desktop.moveTo(centerOf(tvRect).x, centerOf(tvRect).y, 650);
  await sleep(2300);
  manifest.recordings.push(await activeRecorder.stop());
  activeRecorder = null;

  takePicture('10-cast-list', { name: 'cast', rect: castPanelRect });
  await page.key(...ESC);
  await until('cast panel closed', async () => !(await page.has('.player-panel')));

  // 9. Mini window: PNG
  await page.key('p', 80);
  await until('mini window active', async () => (await page.has('.player.mini')) && (await page.run('innerWidth < 700')), 15);
  await sleep(1000);
  takePicture('11-mini-window');
  await page.key('p', 80);
  await until('mini window expanded', async () => !(await page.has('.player.mini')) && (await page.run('innerWidth > 800')), 15);

  // 10. Settings > themes (three themes, signed out, no account data, full screen)
  for (let i = 0; i < 4 && (await page.has('.player')); i++) {
    await page.key(...ESC);
    await sleep(600);
  }
  await until('player closed', async () => !(await page.has('.player')), 10);

  await page.key(',', 188, CTRL);
  await until('Settings themes shown', () => page.run(`!!document.querySelector('.settings .swatches')`), 15);
  expect(
    'Settings is signed out without account data',
    await page.run(`document.body.innerText.includes('Not signed in') && !document.body.innerText.includes('@')`),
  );

  // Full screen Settings so no desktop, terminal, or taskbar is visible.
  await page.run(`window.__TAURI_INTERNALS__.invoke('plugin:window|set_fullscreen', { label: 'main', value: true })`);
  await until('Settings full screen', async () => {
    const win = await desktop.windowRect();
    return win.width >= screen.width - 2 && win.height >= screen.height - 2;
  }, 15);
  await desktop.focusWindow();
  await page.run(`document.querySelector('.page, main')?.scrollTo(0, 0)`);
  await desktop.moveTo(screen.width - 80, 120, 150);
  await sleep(500);

  const themes = [
    ['Stremio', '12-settings-theme-stremio'],
    ['Ocean', '13-settings-theme-ocean'],
    ['Sunset', '14-settings-theme-sunset'],
  ];
  for (const [label, shotName] of themes) {
    await page.run(`[...document.querySelectorAll('.settings .swatches button')].find((b) => b.innerText.trim() === ${JSON.stringify(label)}).click()`);
    await until(`theme ${label} selected`, () => page.run(`[...document.querySelectorAll('.settings .swatches button')].find((b) => b.innerText.trim() === ${JSON.stringify(label)})?.getAttribute('aria-checked') === 'true'`));
    await sleep(450);
    takePicture(shotName);
  }
  await page.run(`[...document.querySelectorAll('.settings .swatches button')].find((b) => b.innerText.trim() === 'Stremio')?.click()`);

  await page.close();
  page = null;
  await tvServer.close();
  tvServer = null;
  }

  if (part === 'all' || part === 'downloads') {
    const serverCheck = await fetch(`http://127.0.0.1:${TV_PORT}/settings`).catch(() => null);
    if (!serverCheck || serverCheck.status !== 200) {
      throw new Error(`Local test server is not reachable on http://127.0.0.1:${TV_PORT}/settings`);
    }

    const setSlow = async (on, bps = 0) => {
      const qs = on && bps > 0 ? `on=1&bps=${Math.round(bps)}` : `on=${on ? 1 : 0}`;
      const res = await fetch(`http://127.0.0.1:${TV_PORT}/test/slow?${qs}`, { method: 'POST' });
      if (res.status !== 200) throw new Error(`Failed to set test server slow mode (${res.status})`);
    };

    const clipSize = statSync(clipPath).size;
    // ~2% per second (50 s total) so progress visibly advances during the 6-9 s clip without finishing early.
    const slowBps = Math.max(32_768, Math.round(clipSize / 50));
    await setSlow(false);

    page = await open();

    // Sign in to the local test server's made-up account.
    await until('sign in page', () => page.run(`document.body.innerText.includes('Sign in to Stremio')`), 30);
    await page.fill('input[type=email]', 'test@example.com');
    await page.fill('input[type=password]', 'velocine-test');
    await page.run(`document.querySelector('form').requestSubmit()`);
    await until('signed in home page', () => page.run(`!!document.querySelector('.home-page') && !document.querySelector('.signin')`), 30);
    await until('streaming server online', () => page.run(`document.querySelector('.status')?.innerText.includes('Server online')`), 15);
    console.log('ok: signed in to local test server');

    // Full screen at 1920x1080 so no desktop, terminal, or taskbar is visible.
    await page.run(`window.__TAURI_INTERNALS__.invoke('plugin:window|set_fullscreen', { label: 'main', value: true })`);
    await until('downloads part full screen', async () => {
      const win = await desktop.windowRect();
      return win.width >= screen.width - 2 && win.height >= screen.height - 2;
    }, 15);
    await desktop.focusWindow();
    await sleep(500);

    const getDownloads = () => page.run(`window.__TAURI_INTERNALS__.invoke('downloads').then((d) => d.items)`);

    const openMovieBySearch = async (query, expectedName) => {
      await page.key('k', 75, CTRL);
      await until('command palette', () => page.has('.palette input'), 10);
      await page.type(query);
      await until(
        `search result ${expectedName}`,
        () => page.run(`[...document.querySelectorAll('[role="option"]')].some((o) => !o.innerText.includes('See all results') && o.innerText.includes(${JSON.stringify(expectedName)}))`),
        15,
      );
      await page.run(`[...document.querySelectorAll('[role="option"]')].find((o) => !o.innerText.includes('See all results') && o.innerText.includes(${JSON.stringify(expectedName)})).click()`);
      await until(
        `title page ${expectedName}`,
        () => page.run(`document.querySelector('.title-page-v2 .title-heading')?.innerText.trim() === ${JSON.stringify(expectedName)}`),
        15,
      );
      await until(`sources for ${expectedName}`, () => page.run(`document.querySelectorAll('.sources-panel .dl-source-btn').length >= 1`), 15);
    };

    const TORRENT_WORD_RE = /\b(torrent|seeders?|leechers?|peers?|magnet|infohash|debrid)\b/i;
    const FORBIDDEN_TEXT_RE = /\btest\b|TestDirect|TestPeer|@|\.(mkv|mp4|avi|webm)\b/i;

    // 1. Open Night of the Living Dead title page: optionally capture 17-title-download (if no torrent words), then download to completion.
    await openMovieBySearch('Night of the Living Dead', 'Night of the Living Dead');
    await until(
      'Night of the Living Dead posters loaded',
      () => page.run(`!document.querySelector('.similar-section .skeleton') && document.querySelectorAll('.similar-section .poster-card img').length >= 1 && [...document.querySelectorAll('img')].every((i) => i.complete && i.naturalWidth > 0)`),
      20,
    );
    // Switch sort control away from "Seeders" so no torrent word appears in the sources panel.
    await page.click('[aria-label^="Sort sources:"]');
    await until('sort menu open', () => page.has('.menu-popover .menu-item'), 5);
    await page.run(`[...document.querySelectorAll('.menu-popover .menu-item')].find((b) => b.innerText.includes('Best quality')).click()`);
    await until('sort set to Quality', () => page.has('[aria-label="Sort sources: Quality"]'), 5);
    await page.run(`document.activeElement?.blur?.()`);
    await desktop.moveTo(screen.width - 80, 120, 150);
    await sleep(400);

    const titlePageText = await page.run(`document.body.innerText`);
    const sourcesPanelText = await page.run(`document.querySelector('.sources-panel')?.innerText ?? ''`);
    expect('Night of the Living Dead title page has no forbidden text', !FORBIDDEN_TEXT_RE.test(titlePageText));

    let titleDownloadShot = null;
    if (!TORRENT_WORD_RE.test(sourcesPanelText) && !TORRENT_WORD_RE.test(titlePageText)) {
      const dlBtnRect = await requireRect('Night of the Living Dead download button', `document.querySelector('.sources-panel .dl-source-btn')`);
      const file = picture('17-title-download');
      titleDownloadShot = { name: '17-title-download', file, panel: { name: 'title-download', rect: dlBtnRect } };
    } else {
      console.log('note: skipping 17-title-download because source list contains torrent words');
    }

    // Download Night of the Living Dead at full local speed so it finishes cleanly.
    await page.click('.sources-panel .dl-source-btn');
    await until(
      'Night of the Living Dead finished downloading',
      async () => (await getDownloads()).some((i) => i.title.id === 'tt0063350' && i.state === 'done'),
      30,
    );
    console.log('ok: Night of the Living Dead download finished');

    // 2. Enable slow mode and start The General (tt0017925) and Nosferatu (tt0013442) so both are visibly in progress.
    await setSlow(true, slowBps);
    await openMovieBySearch('The General', 'The General');
    await page.click('.sources-panel .dl-source-btn');
    await until(
      'The General download reached ~20%',
      async () => {
        const item = (await getDownloads()).find((i) => i.title.id === 'tt0017925');
        return !!item && item.state === 'running' && item.size > 0 && item.done / item.size >= 0.2;
      },
      35,
    );
    console.log('ok: The General in progress');

    await openMovieBySearch('Nosferatu', 'Nosferatu');
    await page.click('.sources-panel .dl-source-btn');
    await page.key('4', 52, CTRL);
    await until(
      'Downloads page with 1 done and 2 running with real posters',
      async () => {
        const uiReady = await page.run(`(() => {
          const rows = [...document.querySelectorAll('.dl-row')];
          if (rows.length !== 3) return false;
          const doneCount = rows.filter((r) => r.classList.contains('dl-state-done')).length;
          const runningCount = rows.filter((r) => r.classList.contains('dl-state-running')).length;
          if (doneCount !== 1 || runningCount !== 2) return false;
          if (document.querySelector('.dl-poster-missing')) return false;
          const imgs = [...document.querySelectorAll('.dl-row img.dl-poster')];
          if (imgs.length !== 3 || !imgs.every((i) => i.complete && i.naturalWidth > 0)) return false;
          if (document.querySelector('.toast')) return false;
          return true;
        })()`);
        if (!uiReady) return false;
        const items = await getDownloads();
        const gen = items.find((i) => i.title.id === 'tt0017925');
        const nos = items.find((i) => i.title.id === 'tt0013442');
        return (
          !!gen && !!nos &&
          gen.state === 'running' && nos.state === 'running' &&
          gen.size > 0 && nos.size > 0 &&
          gen.speed > 0 && nos.speed > 0 &&
          nos.done / nos.size >= 0.06 &&
          gen.done / gen.size < 0.75
        );
      },
      30,
    );

    const downloadsPageText = await page.run(`document.body.innerText`);
    expect(
      'Downloads page shows only the three public-domain films with no forbidden text',
      downloadsPageText.includes('Night of the Living Dead') &&
        downloadsPageText.includes('The General') &&
        downloadsPageText.includes('Nosferatu') &&
        !TORRENT_WORD_RE.test(downloadsPageText) &&
        !FORBIDDEN_TEXT_RE.test(downloadsPageText),
    );

    // Park focus and cursor cleanly, then capture 15-downloads.
    const restPt = { x: Math.round(screen.width * 0.36), y: Math.round(screen.height * 0.62) };
    await page.run(`document.activeElement?.blur?.()`);
    await desktop.moveTo(restPt.x, restPt.y, 180);
    await sleep(300);
    const dlListRect = await requireRect('downloads list', `document.querySelector('.dl-list')`);
    takePicture('15-downloads', { name: 'downloads-list', rect: dlListRect });

    // 3. Record 60 fps MP4 clip "downloads" (6-9 s): 1 done + 2 running -> Pause -> stays paused -> Resume from same %.
    const generalRowExpr = `[...document.querySelectorAll('.dl-row')].find((r) => r.querySelector('.dl-title')?.innerText.trim() === 'The General')`;
    const generalBtnExpr = (label) => `[...(${generalRowExpr})?.querySelectorAll('.dl-actions button') ?? []].find((b) => b.innerText.trim() === ${JSON.stringify(label)})`;
    const generalRowRect = await requireRect('The General row', generalRowExpr);

    activeRecorder = await startRecording('downloads', backend, screen);
    activeRecorder.addPanel('downloads-list', dlListRect);
    activeRecorder.addPanel('target-download-row', generalRowRect);

    await sleep(1250);
    const pauseHit = await smoothClick(activeRecorder, 'Pause The General', generalBtnExpr('Pause'), 800);
    await until('The General paused', () => page.run(`(${generalRowExpr})?.classList.contains('dl-state-paused')`), 5);
    const pausedItem = (await getDownloads()).find((i) => i.title.id === 'tt0017925');
    const pausedDone = pausedItem?.done ?? 0;
    const pausedPct = pausedItem?.size ? Math.round((pausedItem.done / pausedItem.size) * 100) : 0;
    expect(`The General paused at ${pausedPct}% (${pausedDone} bytes)`, pausedDone > 0 && pausedItem?.state === 'paused');

    // Move cursor slightly off the button during the pause hold so Resume is clearly visible, then move back to Resume.
    await desktop.moveTo(pauseHit.pt.x - 140, pauseHit.pt.y + 18, 350);
    await sleep(1550);
    await smoothClick(activeRecorder, 'Resume The General', generalBtnExpr('Resume'), 550);
    await until('The General resumed', () => page.run(`(${generalRowExpr})?.classList.contains('dl-state-running')`), 5);
    const resumedNow = (await getDownloads()).find((i) => i.title.id === 'tt0017925');
    expect('The General resumed from the same percentage without resetting', (resumedNow?.done ?? 0) >= pausedDone);

    await sleep(2400);
    const resumedAfter = (await getDownloads()).find((i) => i.title.id === 'tt0017925');
    expect('The General carried on downloading after Resume', (resumedAfter?.done ?? 0) > pausedDone);

    const dlClip = await activeRecorder.stop();
    recordClip(dlClip);
    activeRecorder = null;

    // 4. Pause The General cleanly for the 16-download-paused PNG.
    await page.run(`${generalBtnExpr('Pause')}?.click()`);
    await until('The General paused for screenshot', () => page.run(`(${generalRowExpr})?.classList.contains('dl-state-paused')`), 5);
    await page.run(`document.activeElement?.blur?.()`);
    await desktop.moveTo(restPt.x, restPt.y, 180);
    await sleep(300);
    const pausedRowRect = await requireRect('The General paused row', generalRowExpr);
    takePicture('16-download-paused', { name: 'download-paused', rect: pausedRowRect });

    if (titleDownloadShot) {
      recordScreenshot(titleDownloadShot);
    }

    // Stop transfers cleanly before quitting so the close-while-downloading prompt does not appear.
    await setSlow(false);
    const activeIds = (await getDownloads())
      .filter((i) => i.state === 'running' || i.state === 'queued')
      .map((i) => i.id);
    if (activeIds.length > 0) {
      await page.run(`window.__TAURI_INTERNALS__.invoke('download_pause', { ids: ${JSON.stringify(activeIds)} })`);
    }
    await page.quit();
    page = null;
  }

  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  console.log(`wrote: ${manifestPath}`);
} catch (err) {
  console.error(err);
  if (activeRecorder) activeRecorder.abort();
  try { picture('failure'); } catch {}
  try {
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  } catch {}
  process.exitCode = 1;
} finally {
  if (activeRecorder) activeRecorder.abort();
  if (page) {
    try { await page.quit(); } catch { page.kill(); }
  }
  if (tvServer) await tvServer.close();
  if (desktop) await desktop.close();
}
