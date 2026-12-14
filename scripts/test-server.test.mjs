// Exercises scripts/test-server.mjs on free local ports with a temporary openssl certificate.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { inflateSync } from 'node:zlib';

function freePort() {
  return new Promise((ok, no) => {
    const s = net.createServer();
    s.once('error', no);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => ok(port));
    });
  });
}

function request(mod, options, body) {
  return new Promise((ok, no) => {
    const req = mod.request(options, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', no);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

describe('test-server', () => {
  let tempDir;
  let proc;
  let httpsPort;
  let httpPort;
  let agent;
  let authKey;
  let logs = '';

  const httpsReq = (method, path, body, host = 'api.strem.io') => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const headers = { Host: host };
    if (payload) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = payload.length;
    }
    return request(https, { hostname: '127.0.0.1', port: httpsPort, path, method, headers, agent }, payload);
  };

  const httpReq = (method, path, headers = {}, body) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    if (payload) {
      headers = { 'Content-Type': 'application/json', 'Content-Length': payload.length, ...headers };
    }
    return request(http, { hostname: '127.0.0.1', port: httpPort, path, method, headers }, payload);
  };

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'velocine-test-'));
    const keyPem = join(tempDir, 'key.pem');
    const certPem = join(tempDir, 'cert.pem');
    const pfxFile = join(tempDir, 'server.pfx');
    const pass = 'test-pfx-pass';

    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', keyPem, '-out', certPem, '-days', '1',
      '-subj', '/CN=api.strem.io',
      '-addext', 'subjectAltName=DNS:api.strem.io,DNS:v3-cinemeta.strem.io,DNS:link.stremio.com,DNS:images.metahub.space,DNS:api.introdb.app,IP:127.0.0.1',
    ], { stdio: 'pipe' });
    execFileSync('openssl', [
      'pkcs12', '-export', '-out', pfxFile,
      '-inkey', keyPem, '-in', certPem, '-passout', `pass:${pass}`,
    ], { stdio: 'pipe' });

    agent = new https.Agent({ ca: readFileSync(certPem) });
    [httpsPort, httpPort] = await Promise.all([freePort(), freePort()]);

    const script = resolve(import.meta.dirname, 'test-server.mjs');
    proc = spawn(process.execPath, [script, pfxFile, pass, String(httpsPort), String(httpPort)], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    await new Promise((ok, no) => {
      const timer = setTimeout(() => no(new Error(`Server did not start. Output:\n${logs}`)), 10_000);
      const onData = (chunk) => {
        logs += chunk.toString();
        if (logs.includes('ready ')) {
          clearTimeout(timer);
          ok();
        }
      };
      proc.stdout.on('data', onData);
      proc.stderr.on('data', onData);
      proc.once('exit', (code) => {
        clearTimeout(timer);
        no(new Error(`Server exited early (${code}). Output:\n${logs}`));
      });
    });
  });

  after(() => {
    agent?.destroy();
    proc?.kill();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it('accepts valid login, rejects wrong password, and handles getUser and logout', async () => {
    const bad = await httpsReq('POST', '/api/login', { type: 'Login', email: 'test@example.com', password: 'wrong', facebook: false });
    assert.equal(bad.status, 200);
    const badJson = JSON.parse(bad.body);
    assert.equal(badJson.result, undefined);
    assert.equal(typeof badJson.error?.message, 'string');

    const ok = await httpsReq('POST', '/api/login', { type: 'Login', email: 'test@example.com', password: 'velocine-test', facebook: false });
    assert.equal(ok.status, 200);
    const okJson = JSON.parse(ok.body);
    assert.equal(typeof okJson.result?.authKey, 'string');
    authKey = okJson.result.authKey;

    const user = await httpsReq('POST', '/api/getUser', { type: 'GetUser', authKey });
    assert.equal(JSON.parse(user.body).result.email, 'test@example.com');

    // Verify logout revokes a separate session token without breaking the rest of the suite.
    const second = JSON.parse((await httpsReq('POST', '/api/login', { type: 'Login', email: 'test@example.com', password: 'velocine-test' })).body);
    const out = await httpsReq('POST', '/api/logout', { type: 'Logout', authKey: second.result.authKey });
    assert.equal(JSON.parse(out.body).result.success, true);
    const revoked = await httpsReq('POST', '/api/getUser', { type: 'GetUser', authKey: second.result.authKey });
    assert.ok(JSON.parse(revoked.body).error?.message);
  });

  it('serves initial library with in-progress items and watched bitfield, and records datastorePut', async () => {
    const allRes = await httpsReq('POST', '/api/datastoreGet', { authKey, collection: 'libraryItem', ids: [], all: true });
    const items = JSON.parse(allRes.body).result;
    assert.equal(items.length, 15);

    const inProgress = items.filter((i) => i.state?.timeOffset > 0);
    assert.equal(inProgress.length, 3);

    const show = items.find((i) => i._id === 'tt9900001');
    assert.ok(show?.state?.watched, 'series has watched bitfield');
    const parts = show.state.watched.split(':');
    const bits = inflateSync(Buffer.from(parts.at(-1), 'base64'));
    assert.equal(bits[0] & 0b111, 0b111);

    const single = JSON.parse((await httpsReq('POST', '/api/datastoreGet', { authKey, collection: 'libraryItem', ids: ['tt0013442'], all: false })).body).result;
    assert.equal(single.length, 1);
    assert.equal(single[0].name, 'Nosferatu');

    const updated = { ...single[0], state: { ...single[0].state, timeOffset: 2_400_000 } };
    const put = JSON.parse((await httpsReq('POST', '/api/datastorePut', { authKey, collection: 'libraryItem', changes: [updated] })).body);
    assert.equal(typeof put.result, 'object');

    const afterPut = JSON.parse((await httpsReq('POST', '/api/datastoreGet', { authKey, collection: 'libraryItem', ids: ['tt0013442'], all: false })).body).result;
    assert.equal(afterPut[0].state.timeOffset, 2_400_000);

    const log = JSON.parse((await httpsReq('GET', '/test/log')).body);
    assert.equal(log.length, 1);
    assert.equal(log[0]._id, 'tt0013442');
    assert.equal(log[0].state.timeOffset, 2_400_000);
  });

  it('returns catalog and source addons and supports paging, genres and search', async () => {
    const col = JSON.parse((await httpsReq('POST', '/api/addonCollectionGet', { type: 'AddonCollectionGet', authKey, update: true })).body);
    assert.equal(col.result.addons.length, 2);
    assert.equal(col.result.addons[0].manifest.catalogs.length, 2);
    assert.deepEqual(col.result.addons[1].manifest.resources, ['stream', 'subtitles']);

    const manifest = JSON.parse((await httpsReq('GET', '/manifest.json', undefined, 'v3-cinemeta.strem.io')).body);
    assert.equal(manifest.name, 'Test Catalog');

    const p1 = JSON.parse((await httpsReq('GET', '/catalog/movie/top.json', undefined, 'v3-cinemeta.strem.io')).body).metas;
    const p2 = JSON.parse((await httpsReq('GET', '/catalog/movie/top/skip=50.json', undefined, 'v3-cinemeta.strem.io')).body).metas;
    const p3 = JSON.parse((await httpsReq('GET', '/catalog/movie/top/skip=100.json', undefined, 'v3-cinemeta.strem.io')).body).metas;
    const p4 = JSON.parse((await httpsReq('GET', '/catalog/movie/top/skip=120.json', undefined, 'v3-cinemeta.strem.io')).body).metas;
    assert.equal(p1.length, 50);
    assert.equal(p2.length, 50);
    assert.equal(p3.length, 20);
    assert.equal(p4.length, 0);
    assert.equal(new Set([...p1, ...p2, ...p3].map((m) => m.id)).size, 120);

    const horror = JSON.parse((await httpsReq('GET', '/catalog/movie/top/genre=Horror.json', undefined, 'v3-cinemeta.strem.io')).body).metas;
    assert.ok(horror.length > 0 && horror.every((m) => m.genres.includes('Horror')));

    const search = JSON.parse((await httpsReq('GET', '/catalog/movie/top/search=nosferatu.json', undefined, 'v3-cinemeta.strem.io')).body).metas;
    assert.equal(search[0].id, 'tt0013442');

    const similar = JSON.parse((await httpsReq('GET', '/catalog/movie/imdbRating/genre=Horror.json', undefined, 'v3-cinemeta.strem.io')).body).metas;
    assert.ok(similar.length > 0 && similar.every((m) => m.genres.includes('Horror')));

    const link = JSON.parse((await httpsReq('GET', '/api/v2/create?type=Create', undefined, 'link.stremio.com')).body);
    assert.match(link.result.code, /^[A-Z0-9]{4,}$/);
    const poll = JSON.parse((await httpsReq('GET', `/api/v2/read?type=Read&code=${link.result.code}`, undefined, 'link.stremio.com')).body);
    assert.ok(poll.error);

    const metahub = await httpsReq('GET', '/background/medium/tt0013442/img', undefined, 'images.metahub.space');
    assert.equal(metahub.status, 200);
    assert.match(metahub.headers['content-type'], /image\/svg\+xml/);
  });

  it('serves full movie and 3-season series meta with SVG artwork and 30 sources', async () => {
    const movie = JSON.parse((await httpsReq('GET', '/meta/movie/tt0013442.json', undefined, 'v3-cinemeta.strem.io')).body).meta;
    assert.equal(movie.name, 'Nosferatu');
    assert.ok(movie.poster.endsWith('/img/poster/tt0013442.svg'));

    const poster = await httpsReq('GET', new URL(movie.poster).pathname, undefined, 'v3-cinemeta.strem.io');
    assert.equal(poster.status, 200);
    assert.match(poster.headers['content-type'], /image\/svg\+xml/);
    assert.match(poster.body.toString(), /^<svg /);

    const show = JSON.parse((await httpsReq('GET', '/meta/series/tt9900001.json', undefined, 'v3-cinemeta.strem.io')).body).meta;
    assert.equal(show.videos.length, 24);
    assert.deepEqual([...new Set(show.videos.map((v) => v.season))], [1, 2, 3]);

    const thumb = await httpsReq('GET', new URL(show.videos[0].thumbnail).pathname, undefined, 'v3-cinemeta.strem.io');
    assert.equal(thumb.status, 200);
    assert.match(thumb.headers['content-type'], /image\/svg\+xml/);

    const movieStreams = JSON.parse((await httpsReq('GET', '/sources/stream/movie/tt0013442.json', undefined, 'v3-cinemeta.strem.io')).body).streams;
    assert.equal(movieStreams.length, 30);
    assert.ok(movieStreams.some((s) => s.url?.startsWith('http://127.0.0.1:')));
    assert.ok(movieStreams.some((s) => s.infoHash && s.fileIdx === undefined));

    const epStreams = JSON.parse((await httpsReq('GET', '/sources/stream/series/tt9900001%3A1%3A1.json', undefined, 'v3-cinemeta.strem.io')).body).streams;
    assert.equal(epStreams.length, 30);
    assert.ok(epStreams.some((s) => s.url?.startsWith('http://127.0.0.1:')));
    assert.ok(epStreams.some((s) => s.infoHash));
  });

  it('answers local streaming server settings, create, Range playback and 404s', async () => {
    const settings = await httpReq('GET', '/settings');
    assert.equal(settings.status, 200);

    const hash = '0123456789abcdef0123456789abcdef01234567';
    const created = await httpReq('POST', `/${hash}/create`, {}, { torrent: { infoHash: hash }, guessFileIdx: {} });
    assert.equal(created.status, 200);
    const createdJson = JSON.parse(created.body);
    assert.equal(createdJson.guessedFileIdx, 0);

    const disk = readFileSync(resolve(import.meta.dirname, 'media/test-pattern.mp4'));
    const stats = JSON.parse((await httpReq('GET', `/${hash}/0/stats.json`)).body);
    assert.ok(stats.peers > 0);
    const rangeRes = await httpReq('GET', `/${hash}/0`, { Range: 'bytes=0-1023' });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers['content-range'], `bytes 0-1023/${disk.length}`);
    assert.equal(rangeRes.body.length, 1024);
    assert.deepEqual(rangeRes.body, disk.subarray(0, 1024));

    const directRes = await httpReq('GET', '/direct/test-pattern.mp4', { Range: 'bytes=1024-2047' });
    assert.equal(directRes.status, 206);
    assert.deepEqual(directRes.body, disk.subarray(1024, 2048));

    const badRange = await httpReq('GET', `/${hash}/0`, { Range: `bytes=${disk.length + 10}-` });
    assert.equal(badRange.status, 416);

    const missing = await httpsReq('GET', '/no-such-route');
    assert.equal(missing.status, 404);
    assert.match(logs, /404 GET .*\/no-such-route/);
  });

  it('simulates casting on test-tv, logs commands on /test/tv, and rejects unknown devices', async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    for (const p of ['/casting', '/casting/']) {
      const res = await httpReq('GET', p);
      assert.equal(res.status, 200);
      assert.deepEqual(JSON.parse(res.body), [
        { id: 'test-tv', name: 'Test TV', type: 'chromecast' },
        { id: 'vlc', name: 'VLC', type: 'external' },
      ]);
    }

    assert.equal((await httpReq('GET', '/casting/other/player')).status, 404);
    assert.equal((await httpReq('POST', '/casting/other/player', {}, { stop: true })).status, 404);

    const init = JSON.parse((await httpReq('GET', '/casting/test-tv/player')).body);
    assert.equal(init.state, 0);
    assert.equal(init.volume, 1);

    const loaded = JSON.parse((await httpReq('POST', '/casting/test-tv/player', {}, { source: 'http://127.0.0.1:11470/direct/test-tracks.mkv', time: 10_000 })).body);
    assert.equal(loaded.state, 3);
    assert.equal(loaded.length, 330_000);
    assert.equal(loaded.source, 'http://127.0.0.1:11470/direct/test-tracks.mkv');

    await sleep(120);
    const ticked = JSON.parse((await httpReq('GET', '/casting/test-tv/player')).body);
    assert.ok(ticked.time > 10_050, `clock should advance, got ${ticked.time}`);

    const sought = JSON.parse((await httpReq('POST', '/casting/test-tv/player', {}, { time: 50_000 })).body);
    assert.ok(sought.time >= 50_000 && sought.time < 51_000);

    const paused = JSON.parse((await httpReq('POST', '/casting/test-tv/player', {}, { paused: true })).body);
    assert.equal(paused.paused, true);
    assert.equal(paused.state, 4);
    await sleep(100);
    const stillPaused = JSON.parse((await httpReq('GET', '/casting/test-tv/player')).body);
    assert.equal(stillPaused.time, paused.time);

    const resumed = JSON.parse((await httpReq('POST', '/casting/test-tv/player', {}, { paused: false })).body);
    assert.equal(resumed.paused, false);
    assert.equal(resumed.state, 3);

    const vol = JSON.parse((await httpReq('POST', '/casting/test-tv/player', {}, { volume: 0.4 })).body);
    assert.equal(vol.volume, 0.4);

    await httpReq('POST', '/casting/test-tv/player', {}, { time: 329_950 });
    await sleep(100);
    const ended = JSON.parse((await httpReq('GET', '/casting/test-tv/player')).body);
    assert.equal(ended.state, 6);
    assert.equal(ended.time, 330_000);

    const stopped = JSON.parse((await httpReq('POST', '/casting/test-tv/player', {}, { stop: true })).body);
    assert.equal(stopped.state, 5);
    assert.equal(stopped.source, null);

    const httpLog = JSON.parse((await httpReq('GET', '/test/tv')).body);
    const httpsLog = JSON.parse((await httpsReq('GET', '/test/tv')).body);
    assert.equal(httpLog.log.length, 7);
    assert.deepEqual(httpsLog.log, httpLog.log);
    assert.equal(httpLog.status.state, 5);
  });

  it('closes and reopens only the HTTP stream server via /test/stream-server', async () => {
    const off = await httpsReq('POST', '/test/stream-server?on=0');
    assert.equal(off.status, 200);
    assert.equal(JSON.parse(off.body).on, false);
    await assert.rejects(() => httpReq('GET', '/settings'));

    const stillHttps = await httpsReq('GET', '/test/log');
    assert.equal(stillHttps.status, 200);

    const on = await httpsReq('POST', '/test/stream-server?on=1');
    assert.equal(on.status, 200);
    assert.equal(JSON.parse(on.body).on, true);
    const back = await httpReq('GET', '/settings');
    assert.equal(back.status, 200);
  });

  it('serves extra addons and updates addonCollectionSet while refusing an empty list', async () => {
    const extra = JSON.parse((await httpsReq('GET', '/extra/manifest.json', undefined, 'v3-cinemeta.strem.io')).body);
    assert.equal(extra.id, 'org.velocine.test.extra');
    assert.equal(extra.name, 'Test Extra');

    const personal = JSON.parse(
      (await httpsReq('GET', '/key=test-secret-token-1234/manifest.json', undefined, 'v3-cinemeta.strem.io')).body,
    );
    assert.equal(personal.id, 'org.velocine.test.personal');
    assert.equal(personal.name, 'Test Personal');

    const initial = JSON.parse(
      (await httpsReq('POST', '/api/addonCollectionGet', { type: 'AddonCollectionGet', authKey, update: true })).body,
    ).result.addons;
    assert.equal(initial.length, 2);

    const refused = JSON.parse(
      (await httpsReq('POST', '/api/addonCollectionSet', { type: 'AddonCollectionSet', authKey, addons: [] })).body,
    );
    assert.ok(refused.error?.message);

    const updated = [...initial, { transportUrl: `https://v3-cinemeta.strem.io:${httpsPort}/extra/manifest.json`, manifest: extra }];
    const saved = JSON.parse(
      (await httpsReq('POST', '/api/addonCollectionSet', { type: 'AddonCollectionSet', authKey, addons: updated })).body,
    );
    assert.equal(saved.result?.success, true);

    const after = JSON.parse((await httpReq('GET', '/test/addons')).body);
    assert.equal(after.length, 3);
    assert.equal(after[2].manifest.id, 'org.velocine.test.extra');

    const restored = JSON.parse(
      (await httpsReq('POST', '/api/addonCollectionSet', { type: 'AddonCollectionSet', authKey, addons: initial })).body,
    );
    assert.equal(restored.result?.success, true);
    assert.equal(JSON.parse((await httpsReq('GET', '/test/addons')).body).length, 2);
  });
});
