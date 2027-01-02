import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createSite, type RequestListener } from 'node:http';
import { connect, createServer, type Socket } from 'node:net';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Adb, type Exec } from '../src/adb/adb.js';
import { connectToBrowser } from '../src/cdp/browser.js';
import { CdpClient } from '../src/cdp/client.js';
import { activateTarget, closeTarget, getVersion, newTarget, type CdpTargetInfo } from '../src/cdp/http.js';
import type { Fail } from '../src/core/envelope.js';
import { ToolError } from '../src/core/errors.js';
import { decodePng, pngSize } from '../src/core/png.js';
import { isTaken, listenOnLocalhost } from '../src/core/ports.js';
import { readState, writeState } from '../src/core/state.js';
import { openOwnTab } from '../src/doctor/own-tab.js';
import { createAndroidDriver } from '../src/drivers/android.js';
import type { DeviceStatus, Driver, ScanResult } from '../src/drivers/types.js';
import type { ConsoleEntry } from '../src/pages/console.js';
import type { ListedTarget } from '../src/service/answers.js';
import { startService } from '../src/service/server.js';
import {
  chromeOrSkip, firstTabs, hidesWindows, hideWindow, listTabs, openInBackground, sharedChrome, watchBrowsers,
  watchSessions,
} from './helpers/chrome.js';
import { cleanUp } from './helpers/cleanup.js';
import { PIXELS } from './helpers/covered-browser.js';
import { failsWith } from './helpers/errors.js';
import { FakeAdb, fakeAdbServer, slowAdb, type FakePhone } from './helpers/fake-adb.js';
import { fakeBrowser } from './helpers/fake-browser.js';
import { freePort, hasIpv6, send } from './helpers/network.js';
import { html, serve } from './helpers/page.js';
import { localService, PHONE, phoneService, runService, SERIAL, testConfig } from './helpers/service.js';
import { profilesAreGone, setEnv, tempDir, until } from './helpers/system.js';

// Far more than needed, except on a busy computer.
const timeoutMs = 30_000;
const FOREVER = 'new Promise(() => {})';

/** Opens a tab without the service, in front unless told otherwise, and waits until it has loaded the page. */
async function openTab(
  base: string,
  title: string,
  url = html(`<title>${title}</title>`),
  { isHidden = false } = {},
): Promise<CdpTargetInfo> {
  const id = isHidden ? await openInBackground(base, url) : (await newTarget(base, url, timeoutMs)).id;
  return tabTitled(base, title, id);
}

/** Waits until the browser has loaded a page with this title, in the given tab or in any of them. */
async function tabTitled(base: string, title: string, id?: string): Promise<CdpTargetInfo> {
  return until(async () => (
    (await listTabs(base)).find((known) => known.title === title && (!id || known.id === id))
  ), `the tab "${title}" loads`);
}

/** Closes tabs, and waits until the browser no longer lists them. */
async function closeTabs(base: string, tabs: CdpTargetInfo[]): Promise<void> {
  const ids = tabs.map(({ id }) => id);
  for (const id of ids) await closeTarget(base, id, timeoutMs);
  const deadline = Date.now() + timeoutMs;
  for (let round = 1; ; round++) {
    const open = (await listTabs(base)).filter(({ id }) => ids.includes(id));
    if (open.length === 0) return;
    assert.ok(Date.now() < deadline, 'the tabs did not close');
    // Chrome can forget it when the page of the tab is changing at the same time.
    if (round % 50 === 0) for (const { id } of open) await closeTarget(base, id, timeoutMs).catch(() => {});
    await sleep(20);
  }
}

/**
 * On a busy computer, the tab that the browser has started with can come back before the more recent ones in its list.
 */
async function replaceFirstTab(base: string, title: string): Promise<void> {
  const tabs = await firstTabs(base);
  await openTab(base, title);
  await closeTabs(base, tabs);
}

test('rejects a request without token, with an Origin header, or with a foreign Host', async (t) => {
  const { service: { controlPort, token }, failure } = await runService(t, await testConfig(undefined));
  const authorization = `Bearer ${token}`;
  const host = `localhost:${controlPort}`;
  assert.match(token, /^[0-9a-f]{64}$/);
  for (const [headers, status] of [
    [{ authorization }, 200],
    [{ authorization, host }, 200],
    [{}, 403],
    [{ authorization: token }, 403],
    [{ authorization: `Bearer ${'0'.repeat(64)}` }, 403],
    [{ authorization: `${authorization}0` }, 403],
    [{ authorization, origin: `http://127.0.0.1:${controlPort}` }, 403],
    [{ authorization, origin: 'null' }, 403],
    [{ authorization, host: 'attacker.example' }, 403],
    [{ authorization, host: `attacker.example:${controlPort}` }, 403],
    [{ authorization, host: '127.0.0.1' }, 403],
  ] as [Record<string, string>, number][]) {
    const answer = await send(controlPort, '/v1/status', 'POST', headers, '{}');
    assert.equal(answer.status, status, JSON.stringify(headers));
    const envelope = JSON.parse(answer.body);
    assert.equal(envelope.ok, status === 200);
    if (status !== 200) assert.equal(envelope.error.code, 'bad_usage');
    assert.ok(!answer.body.includes(token));
  }
  assert.ok(!JSON.stringify(await failure('nothing')).includes(token));
});

test('a request that is not a command gets an envelope that says why', async (t) => {
  const { service: { controlPort, token }, ask } = await runService(t, await testConfig(undefined));
  const post = (path: string, body: string, method = 'POST') => (
    send(controlPort, path, method, { authorization: `Bearer ${token}` }, body)
  );
  for (const [path, body, status, message, method] of [
    ['/v1/status', '', 400, /not valid JSON/],
    ['/v1/status', '[]', 400, /JSON object/],
    ['/v1/constructor', '{}', 404, /no command at \/v1\/constructor/],
    ['/v2/status', '{}', 404, /\/v2\/status/],
    ['/v1/status', '', 405, /POST/, 'GET'],
    ['/v1/status', JSON.stringify({ x: 'x'.repeat(17 * 1024 * 1024) }), 413, /16 MiB/],
  ] as [string, string, number, RegExp, string?][]) {
    const answer = await post(path, body, method);
    assert.equal(answer.status, status, path);
    const { ok, error } = JSON.parse(answer.body);
    assert.equal(ok, false);
    assert.equal(error.code, 'bad_usage');
    assert.match(error.message, message);
  }
  assert.equal((await ask('status', { x: 'x'.repeat(15 * 1024 * 1024) })).ok, true);
});

test('a command with a wrong property → bad_usage that names it', async (t) => {
  const { failure } = await runService(t, await testConfig(undefined));
  for (const [command, body, name] of [
    ['open', {}, 'url'],
    ['open', { url: 'about:blank', file: 'a.html' }, 'file'],
    ['open', { url: 3 }, 'url'],
    ['open', { url: 'about:blank', waitFor: 3 }, 'waitFor'],
    ['eval', {}, 'expression'],
    ['eval', { expression: '1', awaitPromise: 'no' }, 'awaitPromise'],
    ['eval', { expression: '1', currentTab: 'yes' }, 'currentTab'],
    ['console', { currentTab: 1 }, 'currentTab'],
    ['eval', { expression: '1', timeoutMs: 0 }, 'timeoutMs'],
    ['eval', { expression: '1', timeoutMs: '5s' }, 'timeoutMs'],
    ['eval', { expression: '1', target: 3 }, 'target'],
    ['shot', { source: 'canvas' }, 'source'],
    ['console', { since: 'now' }, 'since'],
    ['touch', {}, 'gesture'],
    ['touch', { gesture: { kind: 'tap', x: 1 } }, 'gesture'],
    ['touch', { gesture: { kind: 'swipe', from: [1, 2], to: [3], ms: 10 } }, 'gesture'],
    ['touch', { gesture: { kind: 'hold', x: 1, y: 2, ms: -1 } }, 'gesture'],
    ['touch', { gesture: { kind: 'constructor' } }, 'gesture'],
  ] as const) {
    const { code, message } = await failure(command, body);
    assert.deepEqual([code, message.includes(`"${name}"`)], ['bad_usage', true], `${command}: ${message}`);
  }
});

test('status lists local:default with a gatewayPort', async (t) => {
  const running = await localService(t, { aliases: { pc: 'local:default' } });
  if (!running) return;
  const { service, config, call } = running;
  const { version } = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8'));
  const { targets, startedAt, ...status } = await call('status');
  assert.deepEqual(status, {
    version, pid: process.pid, controlPort: service.controlPort, serve: null, drivers: ['local'],
  });
  assert.ok(Math.abs(Date.now() - Date.parse(startedAt)) < 60_000);
  assert.equal(targets.length, 1);
  const [{ id, alias, gatewayPort }] = targets;
  assert.deepEqual([id, alias], ['local:default', 'pc']);
  assert.ok(gatewayPort >= config.gateway.basePort);
  assert.deepEqual(await readState(), {
    pid: process.pid, controlPort: service.controlPort, token: service.token, startedAt, version,
  });

  const { devices, targets: again } = await call('devices');
  assert.deepEqual(devices.map(({ serial, state }: { serial: string; state: string }) => [serial, state]),
    [['local', 'ready']]);
  assert.deepEqual(again, targets);
  // Only on demand: the programs that read the status do not expect them.
  assert.deepEqual((await call('status', { devices: true })).devices, devices);
});

test('open file → eval reads the page → shot is a PNG → console has the page log', async (t) => {
  const dir = join(tempDir(t), "l'été & moi");
  mkdirSync(dir);
  writeFileSync(join(dir, 'page #1.html'), `<title>bench</title><script>
    console.log('drawn');
    window.__cdphone = { ready: new Promise((done) => setTimeout(() => { window.isReady = true; done(); }, 200)) };
  </script>`);
  const running = await localService(t, { serve: { dir } });
  if (!running) return;
  const { call, ask, failure, target, valueOf } = running;
  const { serve: { dir: served, port } } = await call('status');
  assert.equal(served, dir);

  const opened = await ask('open', { target, file: join(dir, 'page #1.html'), waitFor: true, timeoutMs });
  assert.ok(opened.ok);
  assert.equal(opened.target, 'local:default');
  assert.ok(opened.durationMs >= 200);
  assert.deepEqual(opened.data, { url: `http://localhost:${port}/page%20%231.html`, status: 200 });
  assert.deepEqual(await call('eval', { target, expression: 'document.title', timeoutMs }),
    { type: 'string', value: 'bench' });
  assert.equal(await valueOf('isReady'), true);

  const { pngBase64, width, height, name } = await call('shot', { target, source: 'page', timeoutMs });
  assert.deepEqual({ width, height }, pngSize(Buffer.from(pngBase64, 'base64')));
  assert.deepEqual([width, height], await valueOf('[innerWidth, innerHeight]'));
  assert.equal(name, 'local:default');

  const { entries, cursor } = await call('console', { target });
  assert.deepEqual(entries.map(({ seq, text }: ConsoleEntry) => [seq, text]), [[1, 'drawn']]);
  assert.equal(cursor, 1);
  assert.deepEqual(await call('console', { target, since: 1 }), { entries: [], cursor: 1 });

  assert.equal((await failure('open', { target, file: join(dir, 'other.html') })).code, 'bad_usage');
});

test('open gives the HTTP status of the page, and does not count as a user gesture', async (t) => {
  const running = await localService(t);
  if (!running) return;
  const { call, target, valueOf } = running;
  const site = await serve(t, {
    '/': '<script>setInterval(() => console.log(navigator.userActivation.hasBeenActive), 20)</script>',
    // Chrome does not load an error without any content.
    '/none': (_req, res) => { res.writeHead(404, { 'content-type': 'text/html' }).end('not here'); },
  });
  assert.deepEqual(await call('open', { target, url: `${site}/` }), { url: `${site}/`, status: 200 });
  assert.deepEqual(await call('open', { target, url: `${site}/none` }), { url: `${site}/none`, status: 404 });
  assert.deepEqual(await call('open', { target, url: 'about:blank' }), { url: 'about:blank', status: null });

  // Neither does loading it again, nor reading the console, while "eval" counts as a gesture.
  await call('open', { target, url: `${site}/` });
  await call('open', { target, url: `${site}/#top` });
  const { cursor } = await call('console', { target });
  let said: ConsoleEntry[] = [];
  while (said.length < 3) ({ entries: said } = await call('console', { target, since: cursor }));
  assert.deepEqual(new Set(said.map(({ text }) => text)), new Set(['false']));
  await valueOf('0');
  while (!said.some(({ text }) => text === 'true')) {
    ({ entries: said } = await call('console', { target, since: cursor }));
  }
});

test('open a file while nothing is served → bad_usage hinting up --serve', async (t) => {
  const { failure } = await runService(t, await testConfig(undefined));
  const { code, hint } = await failure('open', { file: join(import.meta.dirname, 'service.test.ts'), timeoutMs });
  assert.equal(code, 'bad_usage');
  assert.match(hint, /cdphone up --serve <dir>/);
});

test('a service that serves nothing serves the first directory that a command proposes, and no other', async (t) => {
  const running = await localService(t);
  if (!running) return;
  const { service, ask, call, failure, target, valueOf } = running;
  const root = tempDir(t);
  const pageIn = (name: string) => {
    const dir = join(root, name);
    mkdirSync(dir);
    writeFileSync(join(dir, 'page.html'), `<title>${name}</title>`);
    return { target, file: join(dir, 'page.html'), serve: { dir, port: 0 }, timeoutMs };
  };
  const [first, second] = [pageIn('first'), pageIn('second')];

  for (const serveIt of [{ dir: 1, port: 0 }, { dir: root }, { dir: root, port: 65_536 }, 'www']) {
    const { code, message } = await failure('open', { ...first, serve: serveIt });
    assert.deepEqual([code, message.includes('"serve"')], ['bad_usage', true], message);
  }
  // A directory that cannot be served leaves the place to the next one.
  assert.equal((await failure('open', { ...first, serve: { dir: join(root, 'missing'), port: 0 } })).code, 'bad_usage');
  assert.equal((await call('status')).serve, null);

  const answers = await Promise.all([first, second].map((body) => ask('open', body)));
  const { serve: served } = await call('status');
  const chosen = served.dir === first.serve.dir ? 0 : 1;
  const [accepted, refused] = [answers[chosen]!, answers[1 - chosen]!];
  assert.ok(accepted.ok, JSON.stringify(accepted));
  assert.equal(accepted.note, `The service now serves ${served.dir}, until "cdphone down".`);
  assert.equal(await valueOf('document.title'), ['first', 'second'][chosen]);
  assert.ok(!refused.ok);
  assert.deepEqual([refused.error.code, refused.error.details], ['bad_usage', { served: served.dir }]);
  assert.equal(refused.note, undefined);

  await service.stop();
  assert.equal(await isTaken(served.port), false);
});

test('a directory served later is told even when its page does not open, and reaches the phones', async (t) => {
  const phone = await phoneService(t);
  if (!phone) return;
  const { service, fake, ask, call, valueOf } = phone;
  const dir = tempDir(t);
  writeFileSync(join(dir, 'page.html'), '<title>on the phone</title>');
  const body = { file: join(dir, 'page.html'), serve: { dir, port: 0 }, timeoutMs };
  const missing = await ask('open', { ...body, target: 'B' });
  assert.equal(!missing.ok && missing.error.code, 'target_not_found');
  assert.match(missing.note ?? '', /^The service now serves /);

  const { serve: { port } } = await call('status');
  const reverse = `${SERIAL} tcp:${port} tcp:${port}`;
  await until(() => fake.reverses.size > 0, 'the phone opens the port');
  assert.deepEqual([...fake.reverses], [reverse]);
  await call('open', body);
  assert.equal(await valueOf('document.title'), 'on the phone');

  // Also after a connection that was lost.
  fake.dropPorts(SERIAL);
  await call('devices');
  assert.deepEqual([...fake.reverses], [reverse]);
  await service.stop();
  assert.deepEqual([...fake.reverses], []);
});

test('the first file to be opened does not wait for a phone that is not concerned', async (t) => {
  const never = () => new Promise<never>(() => {});
  const phone = await phoneService(t, { drivers: [{ ...driverThatStops(async () => {}), reverse: never }] });
  if (!phone) return;
  const dir = tempDir(t);
  writeFileSync(join(dir, 'page.html'), '<title>served</title>');
  const startedAt = performance.now();
  await phone.call('open', { file: join(dir, 'page.html'), serve: { dir, port: 0 }, timeoutMs });
  assert.ok(performance.now() - startedAt < 3000);
  assert.equal(await phone.valueOf('document.title'), 'served');
});

/** Where a port of the phone leads on this computer. */
function hostPortOf(fake: FakeAdb, port: number): number {
  const prefix = `${SERIAL} tcp:${port} tcp:`;
  const entry = [...fake.reverses].find((open) => open.startsWith(prefix));
  assert.ok(entry, `port ${port} is not open: ${[...fake.reverses]}`);
  return Number(entry.replace(prefix, ''));
}

test('open makes the port of a server of this computer reachable from the phone, whatever its name', async (t) => {
  const phone = await phoneService(t);
  if (!phone) return;
  const { service, fake, call, valueOf } = phone;
  for (const name of ['localhost', '127.0.0.1', '[::1]', 'app.localhost']) {
    const port = Number(new URL(await serve(t, { '/page?a=1': '<title>from the computer</title>' })).port);
    // A phone only opens the port on 127.0.0.1.
    const reached = name === '[::1]' ? 'localhost' : name;
    assert.deepEqual(await call('open', { url: `http://${name}:${port}/page?a=1#top`, timeoutMs }), {
      url: `http://${reached}:${port}/page?a=1#top`, status: 200,
    });
    assert.equal(await valueOf('document.title'), 'from the computer');
    const { status, body } = await send(hostPortOf(fake, port), '/page?a=1');
    assert.deepEqual([status, body], [200, '<title>from the computer</title>'], name);
  }
  const ports = [...fake.reverses];
  assert.equal(ports.length, 4);
  for (const url of ['about:blank', html('localhost:5173'), 'http://127.0.0.2:1/']) {
    await phone.ask('open', { url, timeoutMs });
  }
  assert.deepEqual([...fake.reverses], ports);

  // Also after a connection that was lost.
  fake.unplug(SERIAL);
  await call('devices');
  fake.replug(SERIAL);
  await call('devices');
  assert.deepEqual([...fake.reverses].sort(), ports.sort());
  const relay = Number(ports[0]!.split(':').at(-1));
  assert.equal(await isTaken(relay), true);
  await service.stop();
  assert.equal(fake.reverses.size, 0);
  assert.equal(await isTaken(relay), false);
});

test('a port that the phone refuses is told before its page is asked for', async (t) => {
  const phone = await phoneService(t);
  if (!phone) return;
  const { failure, fake, call } = phone;
  const { port } = new URL(await serve(t, {}));
  fake.phones[SERIAL]!.takenPorts = [Number(port)];
  for (const [url, asked] of [
    [`http://localhost:${port}/`, port], ['http://localhost/', 80], ['https://localhost/', 443],
  ]) {
    const { code, message, hint } = await failure('open', { url, timeoutMs });
    assert.equal(code, 'device_port_unavailable');
    assert.match(message, new RegExp(`port ${asked} of this computer`));
    assert.match(hint, /another port/);
  }
  assert.equal((await call('devices')).devices[0].hint, undefined);
});

test('when nothing answers on a port of this computer, open says so and advises to start the server', async (t) => {
  const port = await freePort();
  const site = await serve(t, { '/cut': (_req, res) => { res.destroy(); } });
  for (const start of [localService, phoneService]) {
    const running = await start(t);
    if (!running) return;
    const { service, failure } = running;
    const target = 'fake' in running ? PHONE : 'local:default';
    const { code, message, hint } = await failure('open', { target, url: `http://localhost:${port}/`, timeoutMs });
    assert.equal(code, 'navigation_failed');
    assert.match(message, new RegExp(`^Cannot load http://localhost:${port}/: `));
    assert.match(message, new RegExp(`nothing answers on port ${port} of this computer$`));
    assert.match(hint, /^Start the server/);

    // Another failure keeps its own advice.
    const other = await failure('open', { target, url: `${site}/cut`, timeoutMs });
    assert.doesNotMatch(other.message, /nothing answers/);
    assert.match(other.hint, /^Check the address/);
    await service.stop();
  }
});

test('a server on ::1 only, behind the adb reverse of another tool: open says how to reach it', async (t) => {
  const phone = hasIpv6 && await phoneService(t);
  if (!phone) return;
  const { fake, failure, call, valueOf } = phone;
  const port = await freePort();
  const direct = `${SERIAL} tcp:${port} tcp:${port}`;
  // The browser of this computer goes straight to the server, so this one cuts the connection where adb would.
  const site = createSite((_req, res) => {
    if (fake.reverses.has(direct)) res.destroy();
    else res.setHeader('content-type', 'text/html').end('<title>on ::1</title>');
  });
  cleanUp(t, () => {
    site.close();
    site.closeAllConnections();
  });
  await new Promise<void>((resolve) => { site.listen(port, '::1', resolve); });
  fake.reverses.add(direct);
  const url = `http://localhost:${port}/`;

  const { code, message, hint } = await failure('open', { url, timeoutMs });
  assert.equal(code, 'navigation_failed');
  assert.deepEqual([...fake.reverses], [direct]);
  const remove = ['-s', SERIAL, 'reverse', '--remove', `tcp:${port}`];
  if (process.platform === 'win32') {
    const reason = `server on port ${port} of this computer only listens on ::1`;
    assert.match(message, new RegExp(`^Cannot load ${url}: .* ${reason}`));
    assert.ok(hint.startsWith(`Run "adb ${remove.join(' ')}"`), hint);
    assert.match(hint, /start the server on 127\.0\.0\.1/);
  } else {
    // There, adb also tries ::1: the reason is another one.
    assert.match(hint, /^Check the address/);
  }

  // The advice works.
  assert.equal((await fake.exec(remove, { timeoutMs })).code, 0);
  assert.deepEqual(await call('open', { url, timeoutMs }), { url, status: 200 });
  assert.equal(await valueOf('document.title'), 'on ::1');
  assert.notEqual(hostPortOf(fake, port), port);
});

test('info returns device and page.webgl2.renderer', async (t) => {
  const running = await localService(t, { local: { backends: ['swiftshader'] } });
  if (!running) return;
  const { call, target: id } = running;
  const { target, device, page } = await call('info', { target: id, timeoutMs: 30_000 });
  assert.deepEqual([target], (await call('status')).targets);
  assert.equal(device.arch, process.arch);
  assert.equal(typeof page.webgl2.renderer, 'string');
  assert.match(page.userAgent, /Chrome/);
});

test('the other commands do not disturb a gesture in progress', async (t) => {
  const running = await localService(t);
  if (!running) return;
  const { call, target, until, valueOf } = running;
  await call('open', { target, url: html(`<body style="touch-action: none"><script>
    window.seen = [];
    for (const type of ['touchstart', 'touchend', 'touchcancel', 'visibilitychange']) {
      addEventListener(type, () => seen.push(type));
    }
  </script>`) });
  const holding = call('touch', { target, gesture: { kind: 'hold', x: 40, y: 50, ms: 1000 }, timeoutMs });
  await until('seen.length > 0');
  for (let i = 0; i < 5; i++) await valueOf('seen.length');
  await call('shot', { target, timeoutMs });
  await holding;
  assert.deepEqual(await valueOf('seen'), ['touchstart', 'touchend']);
});

test('two gestures asked for at once are done one after the other', async (t) => {
  const running = await localService(t);
  if (!running) return;
  const { call, failure, begin, target, until, valueOf } = running;
  await call('open', { target, url: html(`<body style="touch-action: none"><script>
    window.seen = [];
    for (const type of ['touchstart', 'touchend', 'touchcancel']) {
      addEventListener(type, ({ changedTouches: [p] }) => seen.push([type, p.clientX]));
    }
  </script>`) });
  const hold = (x: number, ms: number) => ({ target, gesture: { kind: 'hold', x, y: 50, ms }, timeoutMs });
  // Someone who wants two fingers may start two commands together.
  await Promise.all([call('touch', hold(20, 500)), call('touch', { ...hold(40, 500), currentTab: true })]);
  const seen = await valueOf('seen') as [string, number][];
  assert.deepEqual(seen.map(([type]) => type), ['touchstart', 'touchend', 'touchstart', 'touchend']);
  assert.deepEqual(seen.map(([, x]) => x).sort(), [20, 20, 40, 40]);

  // One that has no time to wait says what it waits for, and leaves its turn to the next one.
  const long = begin('touch', hold(20, 20_000));
  await until('seen.length > 4');
  const { code, message, hint } = await failure('touch', { ...hold(40, 0), timeoutMs: 500 });
  assert.deepEqual([code, message], ['timeout', 'Waiting for the previous gesture did not finish within 500 ms']);
  assert.match(hint, /one after the other/);
  long.leave();
  await call('touch', hold(60, 0));
  assert.deepEqual((await valueOf('seen') as [string, number][]).slice(4), [
    ['touchstart', 20], ['touchcancel', 20], ['touchstart', 60], ['touchend', 60],
  ]);
});

test('a gesture stops once its client has gone', async (t) => {
  const running = await localService(t);
  if (!running) return;
  const { call, begin, target, valueOf } = running;
  await call('open', { target, url: html(`<body style="touch-action: none"><script>
    window.seen = [];
    for (const type of ['touchstart', 'touchend', 'touchcancel']) addEventListener(type, () => seen.push(type));
  </script>`) });
  const holding = begin('touch', { target, gesture: { kind: 'hold', x: 40, y: 50, ms: 50_000 }, timeoutMs: 60_000 });
  await until(async () => await valueOf('seen.length') >= 1, 'the gesture begins');
  holding.leave();
  await until(async () => await valueOf('seen.length') >= 2, 'the gesture stops');
  assert.deepEqual(await valueOf('seen'), ['touchstart', 'touchcancel']);
});

test('shot source screen on a local target → unsupported_on_target', async (t) => {
  const local: Driver = {
    name: 'local',
    start: async () => {},
    scan: async () => ({
      devices: [],
      targets: [{
        id: 'local:default',
        driver: 'local',
        serial: 'local',
        browser: { slug: 'default', name: 'Chrome', version: '1' },
        capabilities: { cdp: true, eval: true, screenshot: ['page'], touch: 'synthetic' },
      }],
    }),
    acquire: async () => { throw new Error('this target must not be used'); },
    stop: async () => {},
  };
  const running = await phoneService(t, { drivers: [local] });
  if (!running) return;
  const { code, details, hint } = await running.failure('shot', {
    target: 'local:default', source: 'screen', timeoutMs,
  });
  assert.equal(code, 'unsupported_on_target');
  assert.deepEqual(details, { targets: [PHONE] });
  assert.match(hint, /another source: page\./);
});

test('the image of a page stops with it on a phone, and has the scroll bar on this computer', async (t) => {
  // What the browser draws below this page, here its scroll bar, stands for the bars of the browser of a phone.
  const url = html('<!doctype html><title>wide</title><div style="width: 9000px">x</div>');
  for (const start of [phoneService, localService]) {
    const running = await start(t);
    if (!running) return;
    const target = 'fake' in running ? PHONE : 'local:default';
    await running.call('open', { target, url, timeoutMs });
    const { height } = await running.call('shot', { target, timeoutMs });
    const { value: [page, all] } = await running.call('eval', {
      target, expression: '[document.documentElement.clientHeight, innerHeight].map((n) => n * devicePixelRatio)',
    });
    assert.ok(page < all, 'the browser hides its scroll bars');
    assert.equal(height, start === phoneService ? page : all);
    await running.service.stop();
  }
});

test('eval with no open tab attaches to the first page', async (t) => {
  const running = await localService(t);
  if (!running) return;
  const { targets: [{ gatewayPort }] } = await running.call('status');
  const base = `http://127.0.0.1:${gatewayPort}`;
  await replaceFirstTab(base, 'older');
  await openTab(base, 'newest');
  // Two commands at once share one session.
  const titles = await Promise.all([running.valueOf('document.title'), running.valueOf('document.title')]);
  assert.deepEqual(titles, ['newest', 'newest']);

  await running.call('open', { target: 'local:default', url: 'about:blank' });
  await closeTabs(base, await listTabs(base));
  const { code, hint } = await running.failure('eval', { target: 'local:default', expression: '1', timeoutMs });
  assert.equal(code, 'browser_not_running');
  assert.match(hint, /cdphone open/);
});

test('a tab that blocks the session is left for the next one', async (t) => {
  const running = await localService(t);
  if (!running) return;
  const { targets: [{ gatewayPort }] } = await running.call('status');
  const base = `http://127.0.0.1:${gatewayPort}`;
  await replaceFirstTab(base, 'usable');
  const site = await serve(t, { '/reset?token=secret': '<title>reset</title>' });
  const blocked = await openTab(base, 'reset', `${site}/reset?token=secret`);
  // Nobody closes this dialog box, and a session cannot start while it is open.
  const devtools = await CdpClient.connect(blocked.webSocketDebuggerUrl, { timeoutMs });
  cleanUp(t, () => devtools.close());
  await devtools.send('Page.enable');
  const shown = new Promise<void>((resolve) => { devtools.on('Page.javascriptDialogOpening', () => resolve()); });
  devtools.send('Runtime.evaluate', { expression: 'alert("wait")' }).catch(() => {});
  await shown;

  const started = Date.now();
  const { value } = await running.call('eval', {
    target: 'local:default', expression: 'document.title', timeoutMs: 12_000,
  });
  assert.equal(value, 'usable');
  assert.ok(Date.now() - started < 12_000);
  const { lines } = running;
  const problem = `local:default: cannot use the tab at ${site}/reset: `;
  assert.ok(lines.some((line) => line.startsWith(problem)), lines.at(-1));

  // On its own, it is waited for, but not once the client of the command has gone.
  await closeTabs(base, (await listTabs(base)).filter(({ id }) => id !== blocked.id));
  const waiting = running.begin('eval', { target: 'local:default', expression: '1', timeoutMs: 60_000 });
  await sleep(500);
  waiting.leave();
  const left = Date.now();
  await running.call('open', { target: 'local:default', url: 'about:blank', timeoutMs: 30_000 });
  assert.ok(Date.now() - left < 5000);
});

test('open gets out of a tab blocked by a script that never ends', async (t) => {
  const running = await localService(t);
  if (!running) return;
  const { call, failure, target, valueOf } = running;
  const site = await serve(t, { '/stuck': '<script>for (;;);</script>', '/ok': '<title>ok</title>' });
  // The time limit below is then for the page alone.
  await call('open', { target, url: 'about:blank', timeoutMs });
  const { code, message } = await failure('open', { target, url: `${site}/stuck`, timeoutMs: 3000 });
  assert.equal(code, 'timeout');
  assert.match(message, /Loading .*\/stuck did not finish within 3000 ms$/);

  assert.equal((await call('open', { target, url: `${site}/ok`, timeoutMs })).status, 200);
  assert.equal(await valueOf('document.title'), 'ok');

  const { targets: [{ gatewayPort }] } = await call('status');
  const base = `http://127.0.0.1:${gatewayPort}`;
  await until(async () => !(await listTabs(base)).some(({ url }) => url.endsWith('/stuck')), 'the blocked tab closes');
  // Closing the tab is not enough: its script could go on, and keep a processor of the phone busy.
  const browser = await connectToBrowser(base, timeoutMs);
  cleanUp(t, () => browser.close());
  const timesOfPages = async () => {
    type Info = { processInfo: { id: number; type: string; cpuTime: number }[] };
    const { processInfo } = await browser.send<Info>('SystemInfo.getProcessInfo');
    return new Map(processInfo.filter(({ type }) => type === 'renderer').map(({ id, cpuTime }) => [id, cpuTime]));
  };
  // Another page can be at work for a moment, while an endless script goes on for longer than these five seconds.
  let busy: number[] = [];
  for (let i = 0; i < 5; i++) {
    const before = await timesOfPages();
    await sleep(1000);
    busy = [...await timesOfPages()].filter(([id, time]) => time - (before.get(id) ?? time) >= 0.5).map(([id]) => id);
    if (busy.length === 0) break;
  }
  assert.deepEqual(busy, [], 'a page goes on');
});

test('after a crash no other tab is used, the console tells it, and open replaces the tab', async (t) => {
  const running = await localService(t);
  if (!running) return;
  const { call, failure, lines, target, valueOf } = running;
  const textsOf = ({ entries }: { entries: ConsoleEntry[] }) => entries.map(({ seq, text }) => [seq, text]);
  await call('open', { target, url: html('<title>first</title><script>console.log("last words")</script>') });
  const { cursor } = await call('console', { target });
  const { targets: [{ gatewayPort }] } = await call('status');
  const base = `http://127.0.0.1:${gatewayPort}`;
  const [tab] = (await listTabs(base)).filter(({ title }) => title === 'first');
  const devtools = await CdpClient.connect(tab!.webSocketDebuggerUrl, { timeoutMs });
  cleanUp(t, () => devtools.close());
  const pending = failure('eval', { target, expression: FOREVER, timeoutMs: 60_000 });
  devtools.send('Page.crash').catch(() => {});
  assert.equal((await pending).code, 'page_crashed');

  const crash = [2, 'The page has crashed'];
  assert.deepEqual(textsOf(await call('console', { target })), [[1, 'last words'], crash]);
  assert.deepEqual(lines.filter((line) => /crashed/.test(line)), [`${target}: the page has crashed`]);
  // The crashed tab is still in the list, and a new session on it would never begin.
  const isListed = async () => (await listTabs(base)).some(({ id }) => id === tab!.id);
  assert.ok(await isListed());
  await openTab(base, 'other');
  const started = Date.now();
  assert.equal((await failure('eval', { target, expression: '1', timeoutMs })).code, 'page_crashed');
  assert.ok(Date.now() - started < 4000);

  await call('open', { target, url: html('<title>second</title><script>console.log("back")</script>') });
  assert.equal(await valueOf('document.title'), 'second');
  assert.equal(await isListed(), false);
  for (const since of [undefined, cursor]) {
    assert.deepEqual(textsOf(await call('console', { target, since })), [[3, 'back']]);
  }
});

test('the console only has what comes from the page opened last, whatever becomes of the ones before', async (t) => {
  const running = await phoneService(t);
  if (!running) return;
  const { call, chrome: { base }, fake, valueOf } = running;
  const textsSince = async (since?: number) => (
    (await call('console', { since })).entries.map(({ text }: ConsoleEntry) => text)
  );
  const pageThatSays = (text: string) => html(`<title>${text}</title><script>console.log("${text}")</script>`);
  await call('open', { url: pageThatSays('first'), timeoutMs });
  let { cursor } = await call('console');
  assert.equal(cursor, 1);
  for (const [text, happen] of [
    ['second, in the same tab', async () => {}],
    ['third, after a lost connection', async () => {
      for (const change of [() => fake.unplug(SERIAL), () => fake.replug(SERIAL)]) {
        change();
        await call('devices');
      }
    }],
    ['fourth, in another tab', async () => {
      await closeTabs(base, (await listTabs(base)).filter(({ title }) => title.startsWith('third')));
    }],
  ] as const) {
    await happen();
    await call('open', { url: pageThatSays(text), timeoutMs });
    assert.deepEqual(await textsSince(), [text]);
    // As "--follow" reads it.
    assert.deepEqual(await textsSince(cursor), [text]);
    const { cursor: next } = await call('console');
    assert.ok(next > cursor);
    cursor = next;
  }
  await valueOf('console.log("later")');
  assert.deepEqual(await textsSince(cursor), ['later']);
  // What was said is known by the session that comes after a lost connection too.
  fake.unplug(SERIAL);
  await call('devices');
  fake.replug(SERIAL);
  await call('devices');
  assert.equal(await valueOf('1'), 1);
  assert.deepEqual(await textsSince(), ['fourth, in another tab', 'later']);
});

/** What each command that acts on a page sends. */
const COMMANDS: Record<string, object> = {
  eval: { expression: 'document.title = "hit"' },
  touch: { gesture: { kind: 'tap', x: 40, y: 50 } },
  shot: {},
  console: {},
  info: {},
};
/** What "info" asks the phone. */
const DESCRIPTION = {
  getprop: '[ro.product.model]: [Pixel 8]\n', 'dumpsys SurfaceFlinger': '', 'wm density': '', 'wm size': '',
};
/** A tab of the user, which would tell if a command had touched it. */
const OWNER = html('<title>owner</title><script>addEventListener("touchstart", () => { document.title = "touched"; });'
  + ' console.log("private")</script>');

test('before any open, no command uses a tab of the phone, nor even attaches to it', async (t) => {
  const running = await phoneService(t, { phone: { shell: DESCRIPTION } });
  if (!running) return;
  const { call, failure, chrome: { base }, valueOf } = running;
  const own = await openTab(base, 'owner', OWNER);
  const { visited } = await watchSessions(t, base);
  for (const [command, body] of Object.entries(COMMANDS)) {
    for (const target of [undefined, PHONE, SERIAL]) {
      const { code, message, hint } = await failure(command, { ...body, target, timeoutMs });
      assert.deepEqual([code, message], ['bad_usage', 'No page was opened in Chrome on Pixel 8 yet'], command);
      assert.match(hint, /"cdphone open <url>".*--current-tab/);
    }
  }
  assert.deepEqual([...visited], []);

  await call('open', { url: html('<title>opened</title><script>console.log("public")</script>'), timeoutMs });
  assert.equal(await valueOf('document.title'), 'opened');
  assert.deepEqual((await call('console')).entries.map(({ text }: ConsoleEntry) => text), ['public']);
  const tabs = await listTabs(base);
  assert.deepEqual([...visited], [tabs.find(({ title }) => title === 'opened')!.id]);
  assert.equal(tabs.find(({ id }) => id === own.id)?.title, 'owner');
  await closeTabs(base, [own]);
});

test('with currentTab, a command acts on the tab in front, and leaves it once it is done', async (t) => {
  const running = await phoneService(t, { phone: { shell: DESCRIPTION } });
  if (!running) return;
  const { call, chrome: { base }, failure, valueOf } = running;
  await openTab(base, 'older');
  const own = await openTab(base, 'owner', OWNER);
  const { visited, inUse } = await watchSessions(t, base);
  const shown = async (command: string, body: object = COMMANDS[command]!) => (
    call(command, { ...body, currentTab: true, timeoutMs })
  );
  const title = async () => (await shown('eval', { expression: 'document.title' })).value;

  assert.equal(await title(), 'owner');
  assert.deepEqual((await shown('console')).entries.map(({ text }: ConsoleEntry) => text), ['private']);
  assert.ok((await shown('shot')).width > 0);
  assert.match((await shown('info')).page.userAgent, /Chrome/);
  await shown('touch');
  assert.equal(await title(), 'touched');
  assert.deepEqual([...visited], [own.id]);
  // It was only for these commands.
  assert.equal((await failure('eval', { expression: '1', timeoutMs })).code, 'bad_usage');
  assert.equal((await failure('console', { timeoutMs })).code, 'bad_usage');

  // The page of "open" and the tab in front are two things, even when they are the same tab.
  await call('open', { url: html('<title>opened</title><script>console.log("public")</script>'), timeoutMs });
  assert.deepEqual([await title(), await valueOf('document.title')], ['opened', 'opened']);
  const showOwn = async () => {
    await activateTarget(base, own.id, timeoutMs);
    while ((await listTabs(base))[0]?.id !== own.id) await sleep(20);
  };
  await showOwn();
  assert.equal(await title(), 'touched');
  assert.deepEqual((await call('console')).entries.map(({ text }: ConsoleEntry) => text), ['public']);
  assert.equal(await valueOf('document.title'), 'opened');

  // Only its console is followed for a while. A command that fails leaves the tab too.
  const isInUse = async (expected: boolean) => {
    for (const end = Date.now() + timeoutMs; (await inUse()).includes(own.id) !== expected; await sleep(20)) {
      assert.ok(Date.now() < end, `the tab ${expected ? 'has no' : 'still has a'} session`);
    }
  };
  await running.service.stop();
  await isInUse(false);
  const other = await phoneService(t);
  await showOwn();
  const lost = await other!.failure('eval', { expression: FOREVER, currentTab: true, timeoutMs: 1000 });
  assert.equal(lost.code, 'timeout');
  await isInUse(false);
  await other!.call('console', { currentTab: true });
  await isInUse(true);
  await other!.service.stop();
  await isInUse(false);
  await closeTabs(base, (await listTabs(base)).filter(({ title: name }) => name === 'touched' || name === 'older'));
});

test('with currentTab, a tab opened in the background is left alone, even though it is listed first', async (t) => {
  const running = await phoneService(t, { phone: { shell: DESCRIPTION } });
  if (!running) return;
  const { call, chrome: { base } } = running;
  const page = (name: string, color: string, script = '') => html(`<title>${name}</title><body bgcolor="${color}">
    <script>
      console.log("${name} is private");
      addEventListener("touchstart", () => console.log("${name} was touched"));
      ${script}
    </script>`);
  const news = await openTab(base, 'news', page('news', '#ff0000'));
  // Some pages say that they are visible at all times, so as to go on playing.
  const lie = 'Object.defineProperty(document, "visibilityState", { get: () => "visible" })';
  const bank = await openTab(base, 'bank', page('bank', '#0000ff', lie), { isHidden: true });
  assert.deepEqual((await listTabs(base)).slice(0, 2).map(({ id }) => id), [bank.id, news.id]);

  const shown = (command: string, body: object = COMMANDS[command]!) => (
    call(command, { ...body, currentTab: true, timeoutMs })
  );
  const texts = async () => (await shown('console')).entries.map(({ text }: ConsoleEntry) => text);
  assert.deepEqual(await texts(), ['news is private']);
  await shown('touch');
  while ((await texts()).length < 2) await sleep(20);
  assert.deepEqual(await texts(), ['news is private', 'news was touched']);
  const { value } = await shown('eval', { expression: '[document.title, document.visibilityState]' });
  assert.deepEqual(value, ['news', 'visible']);
  const { rgba } = decodePng(Buffer.from((await shown('shot')).pngBase64, 'base64'));
  assert.deepEqual([...rgba.subarray(0, 4)], [255, 0, 0, 255]);
  assert.match((await shown('info')).page.userAgent, /Chrome/);

  await activateTarget(base, bank.id, timeoutMs);
  const title = async () => (await shown('eval', { expression: 'document.title' })).value;
  while (await title() !== 'bank') await sleep(20);
  assert.deepEqual(await texts(), ['bank is private']);
  await closeTabs(base, [news, bank]);
});

test('a command says that it hides the tab of a script, even when every page believes that it is shown', async (t) => {
  const setup = await localService(t);
  if (!setup) return;
  const { ask, target, targets } = setup;
  const base = `http://127.0.0.1:${(await targets())[0]!.gatewayPort}`;
  const noteOf = async (command: string, body: object) => {
    const answer = await ask(command, { target, timeoutMs, ...body });
    assert.ok(answer.ok, JSON.stringify(answer));
    return answer.note;
  };
  const clients: CdpClient[] = [];
  const connect = async (wsUrl = '') => {
    const client = await CdpClient.connect(wsUrl, { timeoutMs });
    clients.push(client);
    cleanUp(t, () => client.close());
    return client;
  };
  // As Playwright does in each tab that it finds.
  const believe = async (page: CdpClient) => {
    await page.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    const { result } = await page.send<{ result: { value: string } }>('Runtime.evaluate', {
      expression: 'document.visibilityState',
    });
    assert.equal(result.value, 'visible');
  };
  const script = await connect((await newTarget(base, html('<title>script</title>'), timeoutMs)).webSocketDebuggerUrl);
  await believe(script);
  const url = html('<title>opened</title>');
  assert.match(await noteOf('open', { url }) ?? '', new RegExp(
    '^A program .* hidden the tab that \\w+ on this computer was showing\\. .* page\\.bringToFront\\(\\) there\\.$',
  ));
  const opened = await connect((await tabTitled(base, 'opened')).webSocketDebuggerUrl);
  await believe(opened);
  const look = ['eval', { expression: '1' }] as const;
  assert.equal(await noteOf(...look), undefined);
  await script.send('Page.bringToFront');
  assert.match(await noteOf(...look) ?? '', /hidden the tab .* add --current-tab\.$/);
  await script.send('Page.bringToFront');
  assert.match(await noteOf('open', { url }) ?? '', /hidden the tab .* there\.$/);

  // The page of "open" hides none of these: one is itself, the others are gone, behind it, or in another window.
  const browser = await connect((await getVersion(base, timeoutMs)).webSocketDebuggerUrl);
  const { browserContextId } = await browser.send<{ browserContextId: string }>('Target.createBrowserContext');
  const create = (params?: object) => (
    browser.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank', ...params })
  );
  for (const [what, act] of [
    ['its own page', async () => {
      await script.send('Page.bringToFront');
      await opened.send('Page.bringToFront');
    }],
    ['a closed tab', async () => {
      const { targetId } = await create();
      await closeTabs(base, (await listTabs(base)).filter(({ id }) => id === targetId));
    }],
    ['a tab in the background', () => create({ background: true })],
    ['another context', async () => {
      const { targetId } = await create({ browserContextId });
      const apart = await connect((await listTabs(base)).find((tab) => tab.id === targetId)?.webSocketDebuggerUrl);
      await believe(apart);
      await apart.send('Page.bringToFront');
    }],
  ] as const) {
    await act();
    assert.equal(await noteOf(...look), undefined, what);
  }

  // Nobody is disturbed any more.
  await script.send('Page.bringToFront');
  await Promise.all(clients.map((client) => client.close()));
  assert.equal(await noteOf(...look), undefined);
});

test('currentTab is for the browser of this computer too, where the commands use its tabs without it', async (t) => {
  const running = await localService(t);
  if (!running) return;
  const { call, failure, target, valueOf } = running;
  const { targets: [{ gatewayPort }] } = await call('status');
  const base = `http://127.0.0.1:${gatewayPort}`;
  await replaceFirstTab(base, 'first');
  assert.equal(await valueOf('document.title'), 'first');
  await openTab(base, 'made by a script');
  const { value } = await call('eval', { target, expression: 'document.title', currentTab: true });
  assert.deepEqual([value, await valueOf('document.title')], ['made by a script', 'first']);

  const busy = 'setTimeout(() => { for (const end = Date.now() + 5000; Date.now() < end;); }); 0';
  await call('eval', { target, expression: busy, currentTab: true });
  for (const command of ['eval', 'console']) {
    const { code, hint } = await failure(command, { target, expression: '1', currentTab: true, timeoutMs: 1000 });
    assert.equal(code, 'timeout');
    assert.match(hint, /^A script or a dialog box can be blocking the page: open it again with "cdphone open <url>"\./);
  }
});

test('once the opened page is gone, no command touches a tab of the user', async (t) => {
  const running = await phoneService(t, { phone: { shell: DESCRIPTION } });
  if (!running) return;
  const { call, failure, chrome: { base }, valueOf } = running;
  const own = await openTab(base, 'owner', OWNER);
  const { visited } = await watchSessions(t, base);
  const url = html('<title>opened</title>');
  const ownTab = async () => (await listTabs(base)).find(({ id }) => id === own.id);

  // Closed, then crashed between two commands.
  for (const [end, code, message] of [
    ['close', 'browser_not_running', /^The page opened in Chrome on Pixel 8 is no longer there$/],
    ['crash', 'page_crashed', /^The page open in Chrome on Pixel 8 has crashed$/],
  ] as const) {
    await call('open', { url, timeoutMs });
    assert.equal(await valueOf('document.title'), 'opened');
    const [tab] = (await listTabs(base)).filter(({ title }) => title === 'opened');
    if (end === 'close') await closeTabs(base, [tab!]);
    else {
      const devtools = await CdpClient.connect(tab!.webSocketDebuggerUrl, { timeoutMs });
      devtools.send('Page.crash').catch(() => {});
      await until(async () => (
        (await call('console')).entries.at(-1)?.text === 'The page has crashed'
      ), 'the console tells the crash');
      await devtools.close();
    }
    for (const [command, body] of Object.entries(COMMANDS)) {
      // After a crash, the console still tells what happened.
      if (end === 'crash' && command === 'console') continue;
      const error = await failure(command, { ...body, timeoutMs });
      assert.equal(error.code, code, `${command}: ${error.message}`);
      assert.match(error.message, message);
      assert.match(error.hint, /cdphone open/);
    }
    assert.deepEqual([(await ownTab())?.title, (await ownTab())?.url], ['owner', own.url]);
  }
  await call('open', { url, timeoutMs });
  assert.equal(await valueOf('document.title'), 'opened');
  assert.ok(await ownTab());
  assert.ok(!visited.has(own.id));
  await closeTabs(base, [own]);
});

test('an application behind another one comes to the front for a command that needs it', hidesWindows, async (t) => {
  const chrome = await sharedChrome(t);
  if (!chrome) return;
  let show = async () => {};
  const screen = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAC0lEQVR4nGNgwAQAABQAAX3+Hu4AAAAASUVORK5CYII=', 'base64',
  );
  const running = await phoneService(t, {
    phone: { shell: { ...DESCRIPTION }, screen, browsers: { 'com.android.chrome': () => { void show(); } } },
  });
  const { call, fake, valueOf, lines } = running!;
  const { base } = chrome;
  const url = html('<title>opened</title><body><script>console.log("here")</script>');
  const asked = () => fake.received('resolve-activity').concat(fake.received('am start'));
  await call('open', { url, timeoutMs });
  for (const [command, body] of Object.entries(COMMANDS)) await call(command, { ...body, timeoutMs });
  assert.deepEqual(asked(), [], 'the phone is not asked while the page is shown');

  const tabs = (await listTabs(base)).map(({ id }) => id).sort();
  const visibility = 'document.visibilityState';
  const front = 'am start -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -n '
    + "'com.android.chrome/com.google.android.apps.chrome.Main' 2>&1 || true";
  const cases: [command: string, body: object][] = [
    ['open', { url }], ...Object.entries(COMMANDS).filter(([command]) => command !== 'console'),
    ['eval', { expression: visibility, currentTab: true }], ['shot', { currentTab: true }],
  ];
  for (const [command, body] of cases) {
    show = await hideWindow(t, base);
    const { length } = fake.received('am start');
    await call(command, { ...body, timeoutMs });
    assert.deepEqual(fake.received('am start').slice(length), [`${SERIAL} shell ${front}`], command);
    assert.equal(await valueOf(visibility), 'visible');
    assert.deepEqual((await listTabs(base)).map(({ id }) => id).sort(), tabs, 'no tab was opened for that');
  }

  // Those that only look leave the phone as it is.
  show = await hideWindow(t, base);
  const before = asked();
  await call('console', { timeoutMs });
  // A connection that was lost makes this one look for the page again.
  for (const change of [() => fake.unplug(SERIAL), () => fake.replug(SERIAL)]) {
    change();
    await call('devices');
  }
  assert.deepEqual((await call('console', { timeoutMs })).entries.map(({ text }: ConsoleEntry) => text), ['here']);
  assert.equal((await call('shot', { source: 'screen', timeoutMs })).width, 3);
  assert.equal((await running!.failure('console', { currentTab: true, timeoutMs })).code, 'browser_not_running');
  assert.deepEqual(asked(), before);
  assert.ok(!lines.some((line) => /to the front/.test(line)), lines.join('\n'));
  await show();
});

test('a script still runs when the phone does not bring its application to the front', hidesWindows, async (t) => {
  const running = await phoneService(t);
  if (!running) return;
  const { call, chrome: { base }, lines, valueOf } = running;
  await call('open', { url: html('<title>opened</title>'), timeoutMs });
  const show = await hideWindow(t, base);
  assert.equal(await valueOf('document.title'), 'opened');
  assert.match(lines.join('\n'), /could not be brought to the front: com\.android\.chrome has no icon/);
  await show();
});

test('a browser that Android has frozen behind the other applications is asked again once in front', async (t) => {
  const chrome = await sharedChrome(t);
  if (!chrome) return;
  const { base } = chrome;
  const own = await openTab(base, 'owner');
  let isFrozen = false;
  let waiting: (() => void)[] = [];
  const thaw = () => {
    isFrozen = false;
    // What it was asked meanwhile is done now, even though nobody waits for it any more.
    for (const goOn of waiting) goOn();
    waiting = [];
  };
  const relay: RequestListener = async ({ url, method }, res) => {
    if (isFrozen) await new Promise<void>((resolve) => { waiting.push(resolve); });
    res.end(await (await fetch(`${base}${url}`, { method })).text());
  };
  const portOf = async (app: string) => Number(new URL(await serve(t, {
    '/json/version': JSON.stringify({ Browser: 'Chrome/120.0.6099.43', 'Android-Package': app }),
    '/json/list': relay,
    '/json/new?about%3Ablank': relay,
  })).port);
  const running = await phoneService(t, {
    phone: {
      sockets: {
        chrome_devtools_remote: await portOf('com.android.chrome'),
        webview_devtools_remote_18279: await portOf('com.example.shop'),
      },
      browsers: { 'com.android.chrome': thaw, 'com.example.shop': thaw },
    },
  });
  const { call, failure, fake } = running!;
  /** Runs a command on a browser that has just been frozen, and gives its result. */
  const whenFrozen = async (command: string, body: object) => {
    isFrozen = true;
    const { length } = fake.received('am start');
    const startedAt = Date.now();
    const data = await call(command, { ...body, timeoutMs });
    assert.ok(Date.now() - startedAt < 15_000, `${command}: ${Date.now() - startedAt} ms`);
    assert.equal(fake.received('am start').length, length + 1, command);
    return data;
  };
  const expression = 'document.title';
  assert.equal((await whenFrozen('eval', { expression, currentTab: true })).value, 'owner');
  const target = `${SERIAL}:webview:com.example.shop`;
  assert.equal((await whenFrozen('eval', { expression: '1 + 1', target })).value, 2);

  const known = (await listTabs(base)).length;
  await whenFrozen('open', { url: html('<title>opened</title>') });
  assert.equal((await listTabs(base)).length, known + 1, 'a request without an answer has left one more');

  // The commands look for their page again after the phone was unplugged.
  for (const change of [() => fake.unplug(SERIAL), () => fake.replug(SERIAL)]) {
    change();
    await call('devices');
  }
  assert.equal((await whenFrozen('eval', { expression })).value, 'opened');

  // The console leaves the phone as it is.
  isFrozen = true;
  const { length } = fake.received('am start');
  assert.equal((await failure('console', { currentTab: true, timeoutMs: 1000 })).code, 'timeout');
  assert.equal(fake.received('am start').length, length);
  thaw();
  await closeTabs(base, [own]);
});

/**
 * A phone whose browsers all are, in truth, the one of the test file. They open their port after a while. "fails" can
 * leave a command of adb without an answer.
 */
async function closedPhone(
  t: TestContext,
  packages: string[],
  more: Partial<FakePhone> = {},
  fails: (command: string, fake: FakeAdb) => boolean = () => false,
) {
  const chrome = await sharedChrome(t);
  if (!chrome) return undefined;
  const relay = async (path: string) => (await fetch(`${chrome.base}${path}`)).json() as Promise<object>;
  const browsers: FakePhone['browsers'] = {};
  const fake = new FakeAdb({ [SERIAL]: { properties: { 'ro.product.model': 'Pixel 8' }, browsers, ...more } });
  for (const pkg of packages) {
    const address = await serve(t, {
      '/json/version': async (_req, res) => {
        res.end(JSON.stringify({ ...await relay('/json/version'), 'Android-Package': pkg }));
      },
      '/json/list': async (_req, res) => { res.end(JSON.stringify(await relay('/json/list'))); },
    });
    // Only the first browser to run gets the short name.
    const name = `chrome_devtools_remote${pkg === packages[0] ? '' : `_${1000 + packages.indexOf(pkg)}`}`;
    browsers[pkg] = () => {
      setTimeout(() => { fake.phones[SERIAL]!.sockets[name] = Number(new URL(address).port); }, 700);
    };
  }
  const exec: Exec = async (args, opts) => {
    const result = await fake.exec(args, opts);
    if (fails(args.join(' '), fake)) throw new ToolError('timeout', 'adb did not finish within 5000 ms');
    return result;
  };
  const drivers = [createAndroidDriver({ adb: new Adb(exec, 5000), reversePorts: [] })];
  return { chrome, fake, ...await runService(t, await testConfig(undefined), { drivers }) };
}

const CHROME_APP = 'com.android.chrome';
const BRAVE_APP = 'com.brave.browser';

test('open opens the browser of the phone when there is none, and only open does', async (t) => {
  const phone = await closedPhone(t, [CHROME_APP, BRAVE_APP], { defaultBrowser: BRAVE_APP });
  if (!phone) return;
  const { ask, failure, fake, call } = phone;
  for (const [command, body] of Object.entries(COMMANDS)) {
    const { ok, target, error } = await ask(command, { ...body, timeoutMs }) as Fail;
    // The message is for a person, and the serial number for a program.
    assert.deepEqual([ok, target, error.code, error.message], [
      false, SERIAL, 'browser_not_running', 'No browser can be used on Pixel 8',
    ], command);
    assert.match(error.hint, /"cdphone open <url>", which also opens the browser/);
  }
  assert.deepEqual(fake.received('am start'), []);

  const url = html('<title>opened</title>');
  const answer = await ask('open', { url, timeoutMs });
  assert.ok(answer.ok, JSON.stringify(answer));
  assert.deepEqual([answer.target, answer.note], [`${SERIAL}:brave`, 'cdphone has opened Brave on Pixel 8.']);
  assert.equal((await call('eval', { expression: 'document.title' })).value, 'opened');
  assert.equal(fake.received('am start').length, 1);
  const again = await ask('open', { url, timeoutMs });
  assert.deepEqual([again.ok, again.note, fake.received('am start').length], [true, undefined, 1]);

  // Another one than the one that is open can be asked for.
  for (const [command, body] of Object.entries(COMMANDS)) {
    const { code, hint } = await failure(command, { ...body, target: 'pixel:chrome', timeoutMs });
    assert.equal(code, 'browser_not_running', command);
    assert.ok(hint.includes(`"cdphone open <url> -t ${SERIAL}:chrome"`), hint);
  }
  const other = await ask('open', { target: 'pixel:chrome', url, timeoutMs });
  assert.deepEqual([other.ok, other.target, other.note], [
    true, `${SERIAL}:chrome`, 'cdphone has opened Chrome on Pixel 8.',
  ]);
  assert.equal(fake.phones[SERIAL]!.front, CHROME_APP);
});

test('a phone that cannot be looked at has its name in the message, and its serial number as the target', async (t) => {
  const properties = { 'ro.product.model': 'Pixel 8' };
  const running = await phoneService(t, { phone: { properties, shell: { 'dumpsys window': '' } } });
  if (!running) return;
  for (const selector of [undefined, 'pixel', PHONE]) {
    const { ok, target, error } = await running.ask('eval', { target: selector, expression: '1', timeoutMs }) as Fail;
    assert.deepEqual([ok, target, error.code, error.message], [
      false, SERIAL, 'timeout', 'The phone Pixel 8 did not say whether it is locked',
    ], selector);
  }
});

test('open says at once that the phone was unplugged while its browser was starting', async (t) => {
  const phone = await closedPhone(t, []);
  if (!phone) return;
  const { failure, fake } = phone;
  fake.phones[SERIAL]!.browsers = { [CHROME_APP]: () => { setTimeout(() => fake.unplug(SERIAL), 300); } };
  const startedAt = Date.now();
  const { code, message, retryable } = await failure('open', { url: 'about:blank', timeoutMs });
  assert.deepEqual([code, message, retryable], [
    'device_offline', 'The phone Pixel 8 is no longer connected', true,
  ]);
  assert.ok(Date.now() - startedAt < 5000, `${Date.now() - startedAt} ms`);
});

test('open goes on when the phone does not answer for a moment while its browser is starting', async (t) => {
  let failures = 0;
  const phone = await closedPhone(t, [CHROME_APP], {}, (command, fake) => (
    command.includes('/proc/net/unix') && fake.received('am start').length > 0 && failures++ === 0
  ));
  if (!phone) return;
  const { call } = phone;
  await call('open', { url: html('<title>opened</title>'), timeoutMs });
  assert.ok(failures > 1);
  assert.equal((await call('eval', { expression: 'document.title' })).value, 'opened');
});

test('an open that waits for the browser of the phone ends with the service', async (t) => {
  const phone = await closedPhone(t, []);
  if (!phone) return;
  const { call, failure, fake } = phone;
  fake.phones[SERIAL]!.browsers = { [CHROME_APP]: () => {} };
  const opening = failure('open', { url: 'about:blank', timeoutMs });
  while (fake.received('am start').length === 0) await sleep(20);
  await sleep(300);
  await call('shutdown');
  const { code, message } = await opening;
  assert.deepEqual([code, message], ['service_not_running', 'The service was stopped during the command']);
});

test('open tells both the directory that it serves and the browser that it opens', async (t) => {
  const phone = await closedPhone(t, [CHROME_APP]);
  if (!phone) return;
  const dir = tempDir(t);
  writeFileSync(join(dir, 'page.html'), '<title>served</title>');
  const { ok, note } = await phone.ask('open', { file: join(dir, 'page.html'), serve: { dir, port: 0 }, timeoutMs });
  assert.equal(ok, true);
  assert.deepEqual(note?.split('\n'), [
    `The service now serves ${dir}, until "cdphone down".`, 'cdphone has opened Chrome on Pixel 8.',
  ]);
});

test('open says why no browser of the phone can be used, and what to do', async (t) => {
  const without = await closedPhone(t, []);
  if (!without) return;
  const url = 'about:blank';
  const none = await without.ask('open', { url, timeoutMs }) as Fail;
  assert.deepEqual([none.ok, none.target, none.error.code], [false, SERIAL, 'browser_not_running']);
  assert.match(none.error.message, /^No browser .* is installed and enabled on Pixel 8$/);
  assert.match(none.error.hint, /^Install Chrome, Brave/);
  const named = await without.ask('open', { target: 'pixel:brave', url, timeoutMs }) as Fail;
  assert.deepEqual([named.ok, named.target], [false, `${SERIAL}:brave`]);
  assert.match(named.error.hint, /^Install Brave/);
  assert.equal((await without.failure('open', { target: `${SERIAL}:brav`, url, timeoutMs })).code, 'target_not_found');

  // This one waits for its user, before anything else.
  without.fake.phones[SERIAL]!.browsers = { [CHROME_APP]: () => {} };
  const startedAt = Date.now();
  const answer = await without.ask('open', { url, timeoutMs: 3000 });
  assert.ok(Date.now() - startedAt < 3500);
  assert.ok(!answer.ok);
  assert.deepEqual([answer.target, answer.error.code, answer.error.message, answer.error.retryable], [
    `${SERIAL}:chrome`, 'browser_not_running', 'Chrome is open on Pixel 8, but does not answer', true,
  ]);
  assert.match(answer.error.hint, /first screens/);
  assert.equal(answer.note, 'cdphone has opened Chrome on Pixel 8.');

  // A phone that is locked, or one among several, is left alone.
  without.fake.phones.OTHER = { ...without.fake.phones[SERIAL]!, sockets: {}, androidId: 'OTHER' };
  await without.call('devices');
  const { length } = without.fake.received('am start');
  assert.equal((await without.failure('open', { url, timeoutMs })).code, 'target_ambiguous');
  assert.equal(without.fake.received('am start').length, length);
});

test('open leaves the tab that another command was using, even one that a script blocks', async (t) => {
  for (const isBlocked of [false, true]) {
    const running = await localService(t);
    if (!running) return;
    const { call, target, valueOf } = running;
    const { targets: [{ gatewayPort }] } = await call('status');
    const base = `http://127.0.0.1:${gatewayPort}`;
    await replaceFirstTab(base, 'owner');
    const [owner] = await listTabs(base);
    assert.equal(await valueOf('document.title'), 'owner');
    if (isBlocked) await valueOf('setTimeout(() => { for (;;); }, 50), 0');
    await sleep(200);

    await call('open', { target, url: html('<title>opened</title>'), timeoutMs });
    assert.equal(await valueOf('document.title'), 'opened');
    // The next one uses the tab of the first one again.
    await call('open', { target, url: html('<title>again</title>'), timeoutMs });
    const tabs = (await listTabs(base)).map(({ id, title, url }) => [id, title, url]);
    assert.equal(tabs.length, 2);
    assert.deepEqual(tabs.find(([id]) => id === owner!.id), [owner!.id, owner!.title, owner!.url]);
    // The process of a page that crashed no longer runs anything, and cannot even be blocked.
    const session = await CdpClient.connect(owner!.webSocketDebuggerUrl, { timeoutMs });
    let hasCrashed = false;
    session.on('Inspector.targetCrashed', () => { hasCrashed = true; });
    session.send('Inspector.enable').catch(() => {});
    await sleep(300);
    await session.close();
    assert.equal(hasCrashed, false);
  }
});

test('a tab opened through the port does not keep the page in use from being touched', async (t) => {
  const running = await localService(t);
  if (!running) return;
  const { call, target, valueOf } = running;
  const { targets: [{ gatewayPort }] } = await call('status');
  const hide = async () => {
    await newTarget(`http://127.0.0.1:${gatewayPort}`, 'about:blank', timeoutMs);
    // Reading the console leaves the tabs as they are.
    await call('console', { target });
  };
  const url = html(`<script>
    window.touches = 0;
    addEventListener('touchstart', () => { touches++; });
    window.wasHidden = false;
    addEventListener('visibilitychange', () => { wasHidden ||= document.hidden; });
  </script>`);
  await call('open', { target, url });
  for (let i = 1; i <= 2; i++) {
    await hide();
    await call('touch', { target, gesture: { kind: 'tap', x: 40, y: 50 }, timeoutMs: 5000 });
    assert.deepEqual(await valueOf('[touches, wasHidden, document.visibilityState]'), [i, true, 'visible']);
  }
  await hide();
  const frame = 'new Promise((resolve) => requestAnimationFrame(() => resolve("drawn")))';
  assert.equal((await call('eval', { target, expression: frame, timeoutMs: 5000 })).value, 'drawn');
  await hide();
  await call('open', { target, url, waitFor: 'document.visibilityState === "visible"', timeoutMs: 5000 });
});

test('open loads its address in the page of a WebView that is named, and leaves alone one that is not', async (t) => {
  const chrome = await sharedChrome(t);
  if (!chrome) return;
  const page = await newTarget(chrome.base, html('<title>application</title>'), timeoutMs);
  const isOpen = async () => (await listTabs(chrome.base)).some(({ id }) => id === page.id);
  cleanUp(t, async () => { if (await isOpen()) await closeTabs(chrome.base, [page]); });
  // Like a WebView, it only shows the page that its application chose.
  const browser = await serve(t, {
    '/json/version': JSON.stringify({ Browser: 'Chrome/120.0.6099.43', 'Android-Package': 'com.example.shop' }),
    '/json/list': async (_req, res) => {
      res.end(JSON.stringify((await listTabs(chrome.base)).filter(({ id }) => id === page.id)));
    },
    '/json/new?about%3Ablank': (_req, res) => { res.writeHead(500).end('Could not create new page'); },
  });
  const running = await phoneService(t, {
    phone: { sockets: { webview_devtools_remote_18279: Number(new URL(browser).port) } },
  });
  const { call, failure, fake } = running!;
  const target = `${SERIAL}:webview:com.example.shop`;
  const title = async () => (await call('eval', { target, expression: 'document.title', timeoutMs })).value;
  const site = await serve(t, { '/a': '<title>a</title>', '/b': '<title>b</title>' });
  const refusal = await failure('open', { url: `${site}/a`, timeoutMs });
  assert.equal(refusal.code, 'browser_not_running');
  assert.ok(refusal.hint.includes(`"-t ${target}"`), refusal.hint);
  assert.equal(await title(), 'application');
  for (const path of ['/a', '/b']) {
    const url = `${site}${path}`;
    assert.deepEqual(await call('open', { target, url, timeoutMs }), { url, status: 200 });
    assert.equal(await title(), path.slice(1));
  }
  assert.deepEqual(fake.received('am start'), []);
  assert.ok(await isOpen());

  await closeTabs(chrome.base, [page]);
  const { code, message, hint } = await failure('eval', { target, expression: '1', timeoutMs });
  assert.equal(code, 'browser_not_running');
  assert.match(message, /is no longer there$/);
  assert.match(hint, /application/);
});

test('two pages asked for at once are opened one after the other', async (t) => {
  const running = await localService(t);
  if (!running) return;
  const { call, target, valueOf } = running;
  let noteLoading = () => {};
  const loading = new Promise<void>((resolve) => { noteLoading = resolve; });
  const site = await serve(t, {
    '/slow': '<img src="/late.png">',
    '/late.png': (_req, res) => {
      noteLoading();
      setTimeout(() => res.end(), 500);
    },
    '/fast': 'fast',
  });
  await call('open', { target, url: 'about:blank' });
  const open = async (path: string) => (await call('open', { target, url: `${site}${path}`, timeoutMs })).url;
  const slow = open('/slow');
  // Two requests sent together can arrive in any order.
  await Promise.race([loading, slow]);
  assert.deepEqual(await Promise.all([slow, open('/fast')]), [`${site}/slow`, `${site}/fast`]);
  assert.equal(await valueOf('document.body.textContent'), 'fast');
});

test('a page still being opened makes the next one wait, until the client that asked for it has gone', async (t) => {
  const running = await localService(t);
  if (!running) return;
  const { call, failure, begin, target, until, valueOf } = running;
  // Once there is a page, the other commands can look at it without waiting.
  await call('open', { target, url: 'about:blank' });
  const url = html('<title>waiting</title>');
  const waiting = begin('open', { target, url, waitFor: 'window.never', timeoutMs: 60_000 });
  await until('document.title === "waiting"');
  const { code, message, hint } = await failure('open', { target, url: 'about:blank', timeoutMs: 500 });
  assert.equal(code, 'timeout');
  assert.match(message, /^Waiting for the previous command did not finish within 500 ms$/);
  assert.match(hint, /^Another command is still opening a page on this target\./);

  waiting.leave();
  const started = Date.now();
  await call('open', { target, url: html('<title>next</title>'), timeoutMs: 30_000 });
  assert.ok(Date.now() - started < 5000);
  assert.equal(await valueOf('document.title'), 'next');
});

test('a page whose turn comes once its client has gone is not opened', async (t) => {
  const running = await localService(t);
  if (!running) return;
  const { call, begin, target, until, valueOf } = running;
  const asked: string[] = [];
  const site = await serve(t, Object.fromEntries(['/first', '/second', '/third'].map((path) => [path, (_req, res) => {
    asked.push(path);
    res.setHeader('content-type', 'text/html').end(`<title>${path}</title>`);
  }])));
  await call('open', { target, url: 'about:blank' });
  const first = call('open', { target, url: `${site}/first`, waitFor: 'window.go', timeoutMs });
  await until('document.title === "/first"');
  const second = begin('open', { target, url: `${site}/second`, timeoutMs });
  const third = call('open', { target, url: `${site}/third`, timeoutMs });
  await sleep(200);
  second.leave();
  await sleep(200);
  await valueOf('window.go = true');
  assert.equal((await first).url, `${site}/first`);
  assert.equal((await third).url, `${site}/third`);
  assert.deepEqual(asked, ['/first', '/third']);
});

test('the browser of this computer comes back after it has died, with the same port', async (t) => {
  const running = await localService(t);
  if (!running) return;
  const { call, failure, target, valueOf } = running;
  await call('open', { target, url: html('<script>console.log("before")</script>') });
  const { targets: [{ gatewayPort }] } = await call('status');
  const browser = await connectToBrowser(`http://127.0.0.1:${gatewayPort}`, timeoutMs);
  cleanUp(t, () => browser.close());
  type Info = { processInfo: { id: number; type: string }[] };
  const { processInfo } = await browser.send<Info>('SystemInfo.getProcessInfo');
  process.kill(processInfo.find(({ type }) => type === 'browser')!.id, 'SIGKILL');
  await browser.closed;

  const { code, message, hint, retryable } = await failure('eval', { target, expression: '1', timeoutMs });
  assert.equal(code, 'browser_not_running');
  // The service looks at its browser every two seconds, and may have started it again just before this command.
  if (!/is no longer there/.test(message)) {
    assert.equal(retryable, true);
    assert.match(hint, /run the command again/i);
  }
  // The new browser has an empty tab, which is not the page that was opened.
  await until(async () => (
    /is no longer there/.test((await failure('eval', { target, expression: '1', timeoutMs })).message)
  ), 'the browser is there again, without the page');
  await call('open', { target, url: html('<title>back</title><script>console.log("after")</script>') });
  assert.equal(await valueOf('document.title'), 'back');
  assert.equal((await call('status')).targets[0].gatewayPort, gatewayPort);
  const { entries } = await call('console', { target });
  assert.deepEqual(entries.map(({ seq, text }: ConsoleEntry) => [seq, text]), [[2, 'after']]);
});

test('the first command says why the browser of this computer did not start, even after all the time', async (t) => {
  watchBrowsers(t, 'setInterval(() => {}, 1000)');
  const { failure } = await runService(t, await testConfig(process.execPath));
  const { code, message, hint } = await failure('open', { target: 'local:default', url: 'about:blank', timeoutMs });
  assert.equal(code, 'timeout');
  assert.equal(message, `${process.execPath} did not open its debugging port within 15000 ms`);
  assert.match(hint, /Check that this program is a Chromium-based browser/);
});

/** Asks for another page size through the gateway of a target, and tells whether the page has changed. */
async function canResize(gatewayPort: number): Promise<boolean> {
  const { webSocketDebuggerUrl } = await newTarget(`http://127.0.0.1:${gatewayPort}`, 'about:blank', timeoutMs);
  const client = await CdpClient.connect(webSocketDebuggerUrl, { timeoutMs });
  try {
    const metrics = { width: 123, height: 456, deviceScaleFactor: 1, mobile: false };
    await client.send('Emulation.setDeviceMetricsOverride', metrics);
    const expression = 'innerWidth';
    const { result } = await client.send<{ result: { value: number } }>('Runtime.evaluate', { expression });
    return result.value === metrics.width;
  } finally {
    await client.close();
  }
}

test('metricsOverride applies to the phones only, and raw to every gateway', async (t) => {
  const local = await localService(t, { gateway: { metricsOverride: 'ignore' } });
  if (!local) return;
  assert.equal(await canResize((await local.targets())[0]!.gatewayPort!), true);
  const phone = await phoneService(t, { config: { gateway: { metricsOverride: 'ignore' } } });
  assert.equal(await canResize((await phone!.targets())[0]!.gatewayPort!), false);
  assert.ok(phone!.lines.some((line) => line.startsWith(PHONE) && /DeviceMetricsOverride was ignored/.test(line)));
  const raw = await phoneService(t, { config: { gateway: { metricsOverride: 'ignore', raw: true } } });
  assert.equal(await canResize((await raw!.targets())[0]!.gatewayPort!), true);
});

test('the first port leads to the browser of the phone, whatever else is there', async (t) => {
  const chromePath = chromeOrSkip(t);
  const chrome = await sharedChrome(t);
  if (!chromePath || !chrome) return;
  // The phone lists the page of an application first.
  const sockets = { webview_devtools_remote_18279: chrome.port, chrome_devtools_remote: chrome.port };
  const shell = { 'cat /proc/18279/cmdline': 'com.example.shop' };
  const fake = new FakeAdb({ [SERIAL]: { sockets, shell } });
  const config = await testConfig(chromePath, { android: { enabled: true } });
  const { basePort } = config.gateway;
  const { targets } = await runService(t, config, { adbExec: fake.exec });
  const ports = new Map((await targets()).map(({ id, gatewayPort }) => [id, gatewayPort]));
  assert.equal(ports.get(PHONE), basePort);
  assert.ok(ports.get('local:default')! >= basePort + 100);
  assert.ok(ports.get(`${SERIAL}:webview:com.example.shop`)! >= basePort + 200);
  const { webSocketDebuggerUrl } = await getVersion(`http://127.0.0.1:${basePort}`, timeoutMs);
  const direct = await getVersion(chrome.base, timeoutMs);
  assert.equal(new URL(webSocketDebuggerUrl!).pathname, new URL(direct.webSocketDebuggerUrl!).pathname);
});

test('a gateway whose port is taken opens once the port is free', async (t) => {
  const port = await freePort();
  const other = createServer();
  cleanUp(t, () => other.close());
  await new Promise<void>((resolve) => other.listen(port, '127.0.0.1', resolve));
  const home = tempDir(t);
  writeFileSync(join(home, 'ports.json'), JSON.stringify({ [PHONE]: port }));
  const running = await phoneService(t, { home, config: { gateway: { basePort: port } } });
  if (!running) return;
  const { call, targets, lines, valueOf } = running;
  assert.deepEqual((await targets()).map(({ id, gatewayPort }) => [id, gatewayPort]), [[PHONE, null]]);
  await targets();
  assert.equal(lines.filter((line) => /already in use/.test(line)).length, 1);
  await call('open', { url: 'about:blank', timeoutMs });
  assert.equal(await valueOf('1 + 1'), 2);

  await new Promise((resolve) => { other.close(resolve); });
  assert.equal((await targets())[0]?.gatewayPort, port);
});

test('an unplugged device loses its target, a replug restores the same gatewayPort', async (t) => {
  const running = await phoneService(t);
  if (!running) return;
  const { call, fake, targets, valueOf, lines } = running;
  const [{ gatewayPort } = assert.fail('no target')] = await targets();
  assert.ok(gatewayPort);
  const url = html('<title>kept</title><script>console.log("one", { a: 1 }, [1, 2])</script>');
  await call('open', { url, timeoutMs });
  assert.equal((await call('console')).cursor, 1);

  fake.unplug(SERIAL);
  // Without any command, the service notices it by itself.
  while (await isTaken(gatewayPort)) await sleep(50);
  assert.deepEqual((await call('status')).targets, []);
  assert.deepEqual(await call('devices'), { devices: [], targets: [] });

  fake.replug(SERIAL);
  assert.deepEqual((await targets()).map(({ id, gatewayPort: port }) => [id, port]), [[PHONE, gatewayPort]]);
  assert.match((await getVersion(`http://127.0.0.1:${gatewayPort}`, timeoutMs)).Browser, /Chrome/);

  // The page is still there, and what it had already said is not told twice.
  assert.equal(await valueOf('console.log("two"), document.title'), 'kept');
  const { entries } = await call('console');
  assert.deepEqual(entries.map(({ text }: ConsoleEntry) => text), ['one {a: 1} [1, 2]', 'two']);
  assert.ok(entries[1].seq > 1);
  const tabs = async () => (await listTabs(running.chrome.base)).map(({ id }) => id).sort();
  const before = await tabs();
  fake.unplug(SERIAL);
  await targets();
  fake.replug(SERIAL);
  await targets();
  await call('open', { url, timeoutMs });
  assert.deepEqual(await tabs(), before, 'open comes back to its tab');
  assert.ok(lines.some((line) => line.includes(PHONE) && /gone/.test(line)));
});

test('one failed command of adb cuts off neither the gateway nor the command in progress', async (t) => {
  let ahead = 0;
  const running = await phoneService(t, { now: () => performance.now() + ahead });
  if (!running) return;
  const { call, fake, lines, phone, until, valueOf } = running;
  const { devices: healthy, targets: [{ gatewayPort }] } = await call('devices');
  const client = await connectToBrowser(`http://127.0.0.1:${gatewayPort}`, timeoutMs);
  cleanUp(t, () => client.close());
  await call('open', { url: 'about:blank', timeoutMs });
  const pending = valueOf('new Promise((resolve) => { window.finish = resolve; })');
  await until('typeof finish === "function"');

  for (const [command, answer] of [
    ['dumpsys window', "*** SERVICE 'window' DUMP TIMEOUT (10000ms) EXPIRED ***\n"],
    ['dumpsys window', new Error('cmd: Failure calling service window: Broken pipe')],
    ['cat /proc/net/unix', new Error('cat: /proc/net/unix: Permission denied')],
  ] as const) {
    // The lock screen is only looked at every 10 seconds.
    ahead += 10_000;
    phone.shell[command] = answer;
    const { devices: [status], targets } = await call('devices');
    assert.deepEqual([status.state, targets.map(({ id }: { id: string }) => id)], ['ready', [PHONE]]);
    assert.match(status.hint, /last look at the phone has failed/);
    assert.equal(await valueOf('1 + 1'), 2);
    phone.shell = {};
    assert.deepEqual((await call('devices')).devices, healthy);
  }

  fake.devicesProblem = 'adb: cannot connect to daemon';
  const { devices, targets } = await call('devices');
  assert.deepEqual(targets.map(({ id }: { id: string }) => id), [PHONE]);
  assert.deepEqual(devices.slice(0, -1), healthy);
  assert.deepEqual([devices.at(-1).state, devices.at(-1).error.code], ['unavailable', 'internal']);
  assert.match(devices.at(-1).error.message, /cannot connect to daemon/);
  assert.equal(await valueOf('finish("done"), 1 + 1'), 2);
  assert.equal(await pending, 'done');
  fake.devicesProblem = undefined;

  assert.deepEqual((await call('devices')).devices, healthy);
  assert.match((await client.send<{ product: string }>('Browser.getVersion')).product, /Chrome/);
  assert.ok(!lines.some((line) => /gone/.test(line)));
});

/** What a browser is reached through. Like adb with a phone that is unplugged, it can end every connection at once. */
async function cableTo(t: TestContext, port: number): Promise<{ port: number; cut(): void }> {
  const links: Socket[] = [];
  const cable = createServer((socket) => {
    const browser = connect({ host: '127.0.0.1', port });
    links.push(socket, browser);
    pipeline(socket, browser, socket).catch(() => {});
  });
  cleanUp(t, () => cable.close());
  return {
    port: await listenOnLocalhost(cable, 0),
    cut: () => { for (const link of links.splice(0)) link.destroy(); },
  };
}

test('a command on an unplugged device fails with device_offline inside timeoutMs', async (t) => {
  const chrome = await sharedChrome(t);
  if (!chrome) return;
  const cable = await cableTo(t, chrome.port);
  const running = await phoneService(t, { phone: { sockets: { chrome_devtools_remote: cable.port } } });
  if (!running) return;
  const { call, failure, fake } = running;
  await call('open', { url: 'about:blank', timeoutMs });
  const isOffline = ({ code, message, retryable }: { code: string; message: string; retryable: boolean }) => {
    assert.equal(code, 'device_offline', message);
    assert.equal(retryable, true);
  };

  // In the middle of a command, then while the service has not noticed yet, then once it has.
  const started = Date.now();
  const pending = failure('eval', { expression: FOREVER, timeoutMs: 20_000 });
  await sleep(300);
  fake.unplug(SERIAL);
  isOffline(await pending);
  assert.ok(Date.now() - started < 15_000);
  fake.replug(SERIAL);
  await call('devices');
  assert.deepEqual(await call('eval', { expression: '1 + 1' }), { type: 'number', value: 2 });

  for (const refresh of [false, true]) {
    fake.unplug(SERIAL);
    cable.cut();
    if (refresh) await call('devices');
    for (const target of [PHONE, undefined]) {
      const begun = Date.now();
      isOffline(await failure('eval', { target, expression: '1', timeoutMs: 5000 }));
      assert.ok(Date.now() - begun < 5000);
    }
    fake.replug(SERIAL);
    await call('devices');
  }
  assert.equal((await call('status')).pid, process.pid);
});

test('a phone unplugged before the first byte of an image of its screen → device_offline', async (t) => {
  const running = await phoneService(t);
  if (!running) return;
  const { failure, fake, phone } = running;
  // adb then ends without an error, and without anything in its output.
  Object.defineProperty(phone, 'screen', { get: () => {
    fake.unplug(SERIAL);
    return Buffer.alloc(0);
  } });
  const { code, retryable } = await failure('shot', { source: 'screen', timeoutMs });
  assert.deepEqual([code, retryable], ['device_offline', true]);
});

test('a phone unplugged during a command is told at once, even while another phone does not answer', async (t) => {
  const chrome = await sharedChrome(t);
  if (!chrome) return;
  const cable = await cableTo(t, chrome.port);
  const fake = new FakeAdb({ [SERIAL]: { sockets: { chrome_devtools_remote: cable.port } }, SILENT: {} });
  const { exec, hold, release } = slowAdb(fake);
  const config = await testConfig(undefined, { android: { enabled: true, adbPath: 'no-adb-here' } });
  const { call, failure } = await runService(t, config, { adbExec: exec });
  cleanUp(t, release);
  await call('open', { target: PHONE, url: 'about:blank', timeoutMs });

  hold('-s SILENT ');
  const pending = failure('eval', { target: PHONE, expression: FOREVER, timeoutMs: 60_000 });
  // The second scan from now begins once the first one has waited for the silent phone.
  for (const { length } = fake.received('devices -l'); fake.received('devices -l').length < length + 2;) await sleep(5);
  fake.unplug(SERIAL);
  cable.cut();
  const started = Date.now();
  const { code, message, retryable } = await pending;
  assert.deepEqual([code, retryable], ['device_offline', true]);
  // Another one has the same name.
  assert.equal(message, `The phone SM-S901U (${SERIAL}) is no longer connected`);
  assert.ok(Date.now() - started < 1500, `told after ${Date.now() - started} ms`);
});

test('a phone reported as locked gets no command, even if it would still answer', async (t) => {
  const running = await phoneService(t, { phone: { locked: true } });
  if (!running) return;
  const { fake, failure } = running;
  for (const target of [PHONE, undefined]) {
    const { code, hint } = await failure('eval', { target, expression: '1', timeoutMs });
    assert.equal(code, 'device_locked');
    assert.match(hint, /Unlock the phone/);
  }
  assert.deepEqual(fake.received('KEYCODE_WAKEUP'), []);
});

test('the phone is woken when nothing has used it for a while, and to capture its screen', async (t) => {
  let now = 0;
  const running = await phoneService(t, { now: () => now, phone: { screen: Buffer.from(PIXELS, 'base64') } });
  if (!running) return;
  const { call, fake, phone, targets } = running;
  const woken = () => fake.received('KEYCODE_WAKEUP').length;
  await call('open', { url: 'about:blank', timeoutMs });
  await call('eval', { expression: '1' });
  assert.equal(woken(), 1);
  now += 20_000;
  for (let i = 0; i < 3; i++) await call('console');
  assert.equal(woken(), 1);
  await call('eval', { expression: '1' });
  assert.equal(woken(), 2);
  await call('shot', { source: 'screen' });
  assert.equal(woken(), 3);

  // A script that uses the phone through its port spares the next command from waking it, and the other way round.
  now += 20_000;
  const [{ gatewayPort }] = await targets() as [ListedTarget];
  const script = await connectToBrowser(`http://127.0.0.1:${gatewayPort}`, timeoutMs);
  cleanUp(t, () => script.close());
  await script.send('Browser.getVersion');
  assert.equal(woken(), 4);
  now += 9000;
  await call('eval', { expression: '1' });
  now += 9000;
  await script.send('Browser.getVersion');
  assert.equal(woken(), 4);

  // Some phones refuse the events that come from adb.
  now += 20_000;
  phone.shell['input keyevent KEYCODE_WAKEUP'] = new Error('Injecting input events requires the permission');
  assert.equal((await call('eval', { expression: '1 + 1' })).value, 2);
  assert.equal(woken(), 5);
});

test('each command wakes a phone where nothing brings the browser to the front', async (t) => {
  const running = await phoneService(t, { now: () => 0 });
  if (!running) return;
  const { call, chrome, fake, phone, targets } = running;
  // Neither the browser nor the phone says which application this is.
  phone.sockets = { other_devtools_remote: chrome.port };
  assert.deepEqual((await targets()).map(({ browser }) => browser.package), [undefined]);
  await call('open', { url: 'about:blank', timeoutMs });
  const before = fake.received('KEYCODE_WAKEUP').length;
  for (const command of ['eval', 'touch']) {
    await call(command, { expression: '1', gesture: { kind: 'tap', x: 1, y: 1 }, timeoutMs });
  }
  await call('eval', { expression: '1', background: true });
  assert.equal(fake.received('KEYCODE_WAKEUP').length - before, 2);
});

test('touch says what was under the first finger, and finds an element by its selector or its words', async (t) => {
  const running = await localService(t);
  if (!running) return;
  const { ask, call, failure, target, valueOf } = running;
  await call('open', { target, url: html(`<!doctype html><style>body { margin: 0; touch-action: none }
    button { display: block; width: 100px; height: 50px }</style><button id="a">One</button>
    <button id="b">Two</button><div style="height: 3000px"></div><button id="c">Buy</button><button>Buy</button>
    <script>
      window.seen = [];
      for (const type of ['touchstart', 'touchend']) addEventListener(type, ({ target }) => seen.push(target.id));
      // What a page does of a touch must not change what was touched.
      a.addEventListener('touchstart', () => { a.textContent = 'Touched'; });
    </script>`), timeoutMs });
  const touch = (gesture: object, element?: object) => call('touch', { target, gesture, element, timeoutMs });
  const hit = (tag: string, text: string, selector: string) => ({ hit: { tag, text, selector } });
  assert.deepEqual(await touch({ kind: 'tap', x: 50, y: 25 }), hit('button', 'One', '#a'));
  assert.deepEqual(await touch({ kind: 'swipe', from: [50, 75], to: [50, 25], ms: 20 }), hit('button', 'Two', '#b'));
  const pinch = { kind: 'pinch', center: [150, 75], startDistance: 200, endDistance: 100, ms: 20 };
  assert.deepEqual(await touch(pinch), hit('button', 'Two', '#b'));
  const outside = await ask('touch', { target, gesture: { kind: 'tap', x: 5, y: 9000 }, timeoutMs });
  assert.ok(outside.ok);
  assert.deepEqual(outside.data, { hit: null });
  assert.match(outside.note ?? '', /^Nothing of the page is at 5, 9000: /);

  await valueOf('scrollTo(0, 0), seen.splice(0), 0');
  assert.deepEqual(await touch({ kind: 'tap' }, { selector: '#c' }), hit('button', 'Buy', '#c'));
  assert.deepEqual(await touch({ kind: 'hold', ms: 20 }, { text: 'two' }), hit('button', 'Two', '#b'));
  assert.deepEqual(await valueOf('seen'), ['c', 'c', 'b', 'b']);
  const { code, details } = await failure('touch', { target, gesture: { kind: 'tap' }, element: { text: 'Buy' } });
  assert.deepEqual([code, (details as { found: object[] }).found.length], ['bad_usage', 2]);

  await valueOf('a.disabled = true, scrollTo(0, 0), 0');
  for (const body of [
    { gesture: { kind: 'tap', x: 50, y: 25 } }, { gesture: { kind: 'tap' }, element: { selector: '#a' } },
  ]) {
    const answer = await ask('touch', { target, ...body, timeoutMs });
    assert.ok(answer.ok);
    assert.deepEqual([answer.data, answer.note], [
      hit('button', 'Touched', '#a'), 'button "Touched" is disabled, so the page may ignore the touch.',
    ]);
  }
  await valueOf("b.addEventListener('mousedown', () => b.remove()), 0");
  const answer = await ask('touch', { target, gesture: { kind: 'tap' }, element: { selector: '#b' }, timeoutMs });
  assert.ok(answer.ok);
  assert.deepEqual(answer.data, hit('button', 'Two', '#b'));
  assert.match(answer.note ?? '', /^button "Two" got the touch, but no click\. /);

  for (const [body, message] of [
    [{ gesture: { kind: 'tap' } }, /"gesture" must be a tap, hold, swipe or pinch/],
    [{ gesture: { kind: 'pinch' }, element: { selector: 'a' } }, /"gesture" must be a tap or a hold/],
    [{ gesture: { kind: 'tap' }, element: {} }, /"element" must be a selector or a text/],
    [{ gesture: { kind: 'tap' }, element: { selector: 'a', text: 'a' } }, /"element" must be/],
  ] as const) assert.match((await failure('touch', { target, ...body })).message, message);
});

test('type and key act on the page in use, and refuse what makes no sense', async (t) => {
  const running = await phoneService(t);
  if (!running) return;
  const { ask, call, failure, lines, valueOf } = running;
  const url = html('<!doctype html><input id="a" maxlength="3"><input id="b" readonly>');
  for (const [command, body] of [['type', { text: 'x' }], ['key', { key: 'a' }], ['key', { key: 'back' }]] as const) {
    assert.equal((await failure(command, body)).message, 'No page was opened in Chrome on SM-S901U yet');
  }
  await call('open', { url, timeoutMs });
  assert.match((await failure('type', { text: 'x', timeoutMs })).hint, /--into <css>/);
  const field = { tag: 'input', text: '', selector: '#a' };
  assert.deepEqual(await call('type', { text: 'one', into: '#a', timeoutMs }), { field, length: 3 });
  const cut = await ask('type', { text: 'secret', clear: true, currentTab: true, timeoutMs });
  assert.ok(cut.ok);
  assert.deepEqual([cut.data, cut.note], [
    { field, length: 3 }, 'input (#a) only took 3 of the 6 characters, as it holds 3 at most.',
  ]);
  assert.deepEqual(await call('key', { key: 'backspace', times: 2, timeoutMs }), {});
  assert.equal(await valueOf('a.value'), 's');
  assert.equal((await failure('type', { text: 'secret', into: '#b', timeoutMs })).message, 'input (#b) is read-only');
  assert.doesNotMatch(lines.join('\n'), /secret/);
  for (const [command, body, message] of [
    ['type', {}, /"text" is missing/], ['type', { text: 5 }, /"text" must be/],
    ['type', { text: 'a', into: 1 }, /"into"/], ['key', {}, /"key" is missing/],
    ['key', { key: 'entr' }, /There is no key "entr"/], ['key', { key: 'a', times: 0 }, /"times" must be/],
    ['key', { key: 'back', times: 5e9 }, /"times" must be 100 at most for a key of Android/],
  ] as const) assert.match((await failure(command, body)).message, message);
});

test('the keys of Android need a phone, and back only acts on the page', async (t) => {
  const chrome = 'com.android.chrome';
  const pressed: string[] = [];
  const running = await phoneService(t, { phone: { seen: [chrome], browsers: { [chrome]: () => {} } } });
  if (!running) return;
  const { call, chrome: { base }, failure, phone } = running;
  phone.onKey = (key) => { if (key !== 'KEYCODE_WAKEUP') pressed.push(key); };
  await openTab(base, 'owner');
  // These two do not need any page.
  for (const key of ['home-screen', 'recents']) assert.deepEqual(await call('key', { key }), {});
  await call('open', { url: html('<title>opened</title>'), timeoutMs });
  const own = await openTab(base, 'another');
  assert.deepEqual(await call('key', { key: 'back', times: 2, timeoutMs }), {});
  assert.deepEqual(pressed, ['KEYCODE_HOME', 'KEYCODE_APP_SWITCH', 'KEYCODE_BACK', 'KEYCODE_BACK']);
  // It would otherwise go back in the tab that the user was reading.
  assert.equal(await running.valueOf('document.visibilityState'), 'visible');
  assert.equal((await listTabs(base))[0]?.title, 'opened');

  // The browser closes with the second one, which leaves the others to what was behind it.
  phone.onKey = (key) => {
    if (key === 'KEYCODE_BACK' && pressed.push(key) === 6) phone.seen = ['com.example.app'];
  };
  const { code, message } = await failure('key', { key: 'back', times: 5, timeoutMs });
  assert.equal(code, 'browser_not_running');
  assert.match(message, /^Chrome on SM-S901U (?:did not have .* after the first 2 times|went behind another)/);
  assert.equal(pressed.length, 6);

  phone.seen = [chrome];
  phone.locked = true;
  for (const key of ['back', 'home-screen']) {
    assert.equal((await failure('key', { key, timeoutMs })).code, 'device_locked', key);
  }
  assert.equal(pressed.length, 6);
  await closeTabs(base, [own]);
});

test('this computer has no key of Android', async (t) => {
  const running = await localService(t);
  if (!running) return;
  const { code, message } = await running.failure('key', { target: running.target, key: 'back' });
  assert.deepEqual([code, message], ['unsupported_on_target', 'local:default has no key "back": it is one of Android']);
});

test('on this computer, eval can leave the page behind another tab', async (t) => {
  const running = await localService(t);
  if (!running) return;
  const { call, failure, target } = running;
  await call('open', { target, url: html('<title>page</title>'), timeoutMs });
  const [{ gatewayPort }] = await running.targets() as [ListedTarget];
  await openTab(`http://127.0.0.1:${gatewayPort}`, 'other');
  const visibility = async (background?: boolean) => (
    (await call('eval', { target, expression: 'document.visibilityState', background, timeoutMs })).value
  );
  while (await visibility(true) !== 'hidden') await sleep(20);
  const drawn = 'new Promise(requestAnimationFrame)';
  const { code, hint } = await failure('eval', { target, expression: drawn, background: true, timeoutMs: 1000 });
  assert.equal(code, 'timeout');
  assert.match(hint, /^A page that is not shown draws no image.*[Ww]ithout --background/);
  assert.equal(await visibility(), 'visible');
});

test('a page that is too busy to say what is touched is touched all the same', async (t) => {
  const running = await localService(t);
  if (!running) return;
  const { ask, call, target, valueOf } = running;
  await call('open', { target, url: html(`<script>
    addEventListener('touchstart', () => { window.isTouched = true; });
  </script>`), timeoutMs });
  await valueOf('setTimeout(() => { for (const end = Date.now() + 5000; Date.now() < end;); }, 100), 0');
  await sleep(200);
  const answer = await ask('touch', { target, gesture: { kind: 'tap', x: 5, y: 5 }, timeoutMs });
  assert.ok(answer.ok);
  assert.deepEqual(answer.data, {});
  assert.match(answer.note ?? '', /^The page does not tell what is at 5, 5, /);
  assert.equal(await valueOf('isTouched'), true);
});

test('a capture that fails because the phone is locked → device_locked', async (t) => {
  const screen = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAC0lEQVR4nGNgwAQAABQAAX3+Hu4AAAAASUVORK5CYII=',
    'base64',
  );
  const properties = { 'ro.product.marketname': 'Redmi Note 13', 'ro.product.model': '23129RAA4G' };
  const running = await phoneService(t, { phone: { screen, properties } });
  if (!running) return;
  const { call, failure, phone } = running;
  const shot = { source: 'screen', target: 'redmi', timeoutMs };
  assert.deepEqual(await call('shot', shot), {
    pngBase64: screen.toString('base64'), width: 3, height: 2, name: 'Redmi Note 13:chrome',
  });

  phone.screen = Buffer.from('Failed to take screenshot. Status: -1\n');
  assert.equal((await failure('shot', shot)).code, 'internal');
  phone.locked = true;
  const { code, hint } = await failure('shot', shot);
  assert.equal(code, 'device_locked');
  assert.match(hint, /Unlock the phone/);

  // The page gives no image either, and Chrome does not say why.
  const site = await serve(t, { '/': '<title>busy</title>' });
  phone.locked = false;
  await call('open', { url: site, timeoutMs });
  await call('eval', { expression: 'setTimeout(() => { for (;;); }, 50), 0' });
  await sleep(200);
  assert.equal((await failure('shot', { timeoutMs: 1000 })).code, 'timeout');
  phone.locked = true;
  const started = Date.now();
  assert.equal((await failure('shot', { timeoutMs })).code, 'device_locked');
  assert.ok(Date.now() - started < 6000, 'the whole time is not needed');

  phone.locked = false;
  await call('open', { url: 'about:blank', timeoutMs });
});

test('when the browser refuses to open a tab, the phone is asked to', async (t) => {
  const chrome = await sharedChrome(t);
  if (!chrome) return;
  let visits = 0;
  const site = await serve(t, { '/?a=1&b=2': (_req, res) => {
    const content = `<title>from the phone</title><script>console.log("start ${++visits}")</script>`;
    // Late enough for the tab to be found while it is still loading.
    setTimeout(() => res.setHeader('content-type', 'text/html').end(content), 600);
  } });
  const url = `${site}/?a=1&b=2`;
  // Like the real browser, except that it opens no tab, and does not even take a connection to itself.
  const browser = await serve(t, {
    '/json/version': JSON.stringify({ Browser: 'Chrome/120.0.6099.43' }),
    '/json/list': async (_req, res) => { res.end(await (await fetch(`${chrome.base}/json/list`)).text()); },
  });
  const running = await phoneService(t, {
    phone: {
      sockets: { chrome_devtools_remote: Number(new URL(browser).port) },
      shell: {
        get [`am start -a android.intent.action.VIEW -d '${url}' -p com.android.chrome 2>&1 || true`]() {
          newTarget(chrome.base, url, timeoutMs).catch(() => {});
          return 'Starting: Intent { act=android.intent.action.VIEW }\n';
        },
      },
    },
  });
  const { call, valueOf, lines } = running!;
  assert.deepEqual(await call('open', { url, waitFor: 'document.title', timeoutMs }), { url, status: 200 });
  assert.equal(await valueOf('document.title'), 'from the phone');
  assert.ok(lines.some((line) => /did not open a new tab.*the device opened it instead/.test(line)));
  // The address may do something each time that it is loaded.
  assert.deepEqual((await call('console')).entries.map(({ text }: ConsoleEntry) => text), ['start 1']);
  assert.equal(visits, 1);
  await call('open', { url, timeoutMs });
  assert.equal(visits, 2);

  // The browser shows an error of its own, and only a navigation tells which one.
  const nowhere = `http://127.0.0.1:${await freePort()}/`;
  const lost = await phoneService(t, {
    phone: {
      sockets: { chrome_devtools_remote: Number(new URL(browser).port) },
      shell: {
        get [`am start -a android.intent.action.VIEW -d '${nowhere}' -p com.android.chrome 2>&1 || true`]() {
          newTarget(chrome.base, nowhere, timeoutMs).catch(() => {});
          return 'Starting: Intent { act=android.intent.action.VIEW }\n';
        },
      },
    },
  });
  const { code, message } = await lost!.failure('open', { url: nowhere, timeoutMs });
  assert.equal(code, 'navigation_failed', message);
  assert.match(message, /ERR_CONNECTION_REFUSED/);

  const other = await phoneService(t, {
    phone: {
      sockets: { chrome_devtools_remote: Number(new URL(browser).port) },
      shell: {
        [`am start -a android.intent.action.VIEW -d '${url}' -p com.android.chrome 2>&1 || true`]: 'Error: no activity',
      },
    },
  });
  const refusal = await other!.failure('open', { url, timeoutMs });
  assert.deepEqual([refusal.code, refusal.retryable], ['browser_not_running', true]);
  assert.match(refusal.message, /^Chrome on SM-S901U did not open a tab: .*\/json\/new answered 404/);
  // To run the command that has just failed is no advice.
  assert.match(refusal.hint, /^Look at the phone/);
  assert.doesNotMatch(refusal.hint, /cdphone open/);
  assert.ok(other!.lines.some((line) => line.includes(`did not open ${site}/`)), other!.lines.join('\n'));
  assert.ok(!other!.lines.some((line) => line.includes('a=1')), 'what follows the path can be secret');
});

test('open never advises to run itself when its tab or the browser of the phone is lost on the way', async (t) => {
  const chrome = await sharedChrome(t);
  if (!chrome) return;
  let onTab = () => {};
  let address = '';
  let isInApp = false;
  const giveTab = () => {
    onTab();
    return { id: '1', type: 'page', url: 'about:blank', webSocketDebuggerUrl: address };
  };
  const browser = await serve(t, {
    '/json/version': JSON.stringify({ Browser: 'Chrome/120.0.6099.43' }),
    '/json/list': (_req, res) => { res.end(JSON.stringify(isInApp ? [giveTab()] : [])); },
    '/json/new?about%3Ablank': (_req, res) => { res.end(JSON.stringify(giveTab())); },
  });
  const nowhere = `ws://127.0.0.1:${await freePort()}`;
  const noTab = `${browser.replace('http', 'ws')}/devtools/page/1`;
  const CHROME = 'chrome_devtools_remote';
  /** The sockets of the phone, the browser asked for, what stays open once it is killed, the message and the hint. */
  type Case = [what: string, string[], slug: string, stay: string[], message: RegExp, hint: RegExp, address?: string];
  const byHand = /^cdphone cannot open this one: show it on the phone yourself, then run the command again\.$/;
  const cases: Case[] = [
    ['a browser that no longer answers', [CHROME], 'chrome', [CHROME],
      /^Cannot connect to ws:/, /on the phone, then run the comm/],
    ['a tab that is gone', [CHROME], 'chrome', [CHROME],
      /^Chrome on SM-S901U did not keep its new tab: .* status 404$/, /closed.* Run the command again/, noTab],
    ['a browser that Android has killed', [CHROME], 'chrome', [],
      /^Chrome on SM-S901U closed while/, /^Run the command again: it also opens/],
    ['the same next to another one', [CHROME, 'quiet_devtools_remote'], 'chrome', ['quiet_devtools_remote'],
      /^Chrome on SM-S901U closed while/, /^Run the command again: it also opens/],
    ['a browser whose application is unknown', ['quiet_devtools_remote'], 'quiet', [],
      /^Chrome on SM-S901U closed while/, byHand],
    ['the same next to another one', ['quiet_devtools_remote', CHROME], 'quiet', [CHROME],
      /^Chrome on SM-S901U closed while/, byHand],
    ['the second process of a browser', [CHROME, `${CHROME}_4242`], 'chrome:4242', [CHROME],
      /^Chrome on SM-S901U closed while/, byHand],
    ['an application', [CHROME, 'webview_devtools_remote_18279'], 'webview:com.example.shop', [CHROME],
      /^com\.example\.shop on SM-S901U closed while/, byHand],
  ];
  for (const [what, open, slug, stay, expected, advice, webSocketDebuggerUrl = nowhere] of cases) {
    const socketsOf = (names: string[]) => (
      Object.fromEntries(names.map((name) => [name, Number(new URL(browser).port)]))
    );
    const shell = {
      'cat /proc/4242/cmdline': 'com.android.chrome', 'cat /proc/18279/cmdline': 'com.example.shop',
    };
    const running = await phoneService(t, { phone: { sockets: socketsOf(open), shell } });
    address = webSocketDebuggerUrl;
    isInApp = slug.startsWith('webview:');
    onTab = () => { running!.phone.sockets = socketsOf(stay); };
    const target = `${SERIAL}:${slug}`;
    const body = { target, url: 'about:blank', timeoutMs };
    const { code, message, hint, retryable } = await running!.failure('open', body);
    // The same command would fail again as long as cdphone cannot open this browser.
    assert.deepEqual([code, retryable], ['browser_not_running', advice !== byHand], `${what}: ${message}`);
    assert.match(message, expected, what);
    assert.match(hint, advice, what);
    assert.doesNotMatch(hint, /cdphone open/, what);
  }

  // Closed by the user, for example, while its page is still on its way.
  const site = await serve(t, { '/endless': (_req, res) => {
    res.setHeader('content-type', 'text/html').write('<title>endless</title>');
  } });
  const running = await phoneService(t);
  const opening = running!.failure('open', { url: `${site}/endless`, timeoutMs });
  // Its address comes before its title, when the page is not there yet and the tab may not close.
  await closeTabs(chrome.base, [await tabTitled(chrome.base, 'endless')]);
  const { code, message, hint, retryable } = await opening;
  assert.deepEqual([code, message, retryable], [
    'browser_not_running', 'The tab of Chrome on SM-S901U closed while the page was opening', true,
  ]);
  assert.equal(hint, 'Run the command again.');
});

test('each service goes on with the tab of the one before, unless the user has gone on with it', async (t) => {
  const chrome = await sharedChrome(t);
  if (!chrome) return;
  const { base } = chrome;
  const home = tempDir(t);
  const site = await serve(t, {
    '/?token=secret': '<title>first</title>', '/moved': '<title>moved</title><script>console.log("moved")</script>',
    '/next': '<title>next</title><script>console.log("next")</script>', '/own': '<title>own</title>',
  });
  const before = (await listTabs(base)).map(({ id }) => id);
  const newTabs = async () => (await listTabs(base)).filter(({ id }) => !before.includes(id));
  /** Opens a page in a service of its own, and does something else there before this service stops. */
  type Running = NonNullable<Awaited<ReturnType<typeof phoneService>>>;
  const inService = async (url: string, work = async (_: Running) => {}) => {
    const running = await phoneService(t, { home });
    assert.equal((await running!.call('open', { url, timeoutMs })).status, 200);
    await work(running!);
    await running!.service.stop();
  };
  const refusesBeforeOpen = async () => {
    const running = await phoneService(t, { home });
    assert.equal((await running!.failure('eval', { expression: '1', timeoutMs })).code, 'bad_usage');
    await running!.service.stop();
  };

  for (let i = 0; i < 3; i++) await inService(`${site}/?token=secret`);
  const [tab, ...others] = await newTabs();
  assert.deepEqual([tab!.title, others], ['first', []]);
  const saved = readFileSync(join(home, 'tabs.json'), 'utf8');
  assert.ok(saved.includes(PHONE) && saved.includes(tab!.id), saved);
  assert.ok(!saved.includes('secret'), saved);
  await refusesBeforeOpen();

  // A page often goes to another address by itself, or because of a command.
  await inService(`${site}/next`, async ({ valueOf, until }) => {
    await valueOf('setTimeout(() => { location.href = "/moved"; }), 0');
    await until('document.title === "moved"');
  });
  await inService(`${site}/next`, async ({ call }) => {
    const { entries } = await call('console');
    assert.deepEqual(entries.map(({ text }: ConsoleEntry) => text), ['next'], 'nothing of the page before');
  });
  assert.deepEqual((await newTabs()).map(({ id, title }) => [id, title]), [[tab!.id, 'next']]);

  // This time, somebody has used this tab without any service.
  const page = await CdpClient.connect(tab!.webSocketDebuggerUrl, { timeoutMs });
  await page.send('Page.navigate', { url: `${site}/own` });
  await page.close();
  while ((await newTabs())[0]?.title !== 'own') await sleep(20);
  await inService(`${site}/next`);
  assert.deepEqual((await newTabs()).map(({ title }) => title).sort(), ['next', 'own']);

  // It is replaced when it no longer answers.
  const [last] = (await newTabs()).filter(({ title }) => title === 'next');
  const blocked = await CdpClient.connect(last!.webSocketDebuggerUrl, { timeoutMs });
  await blocked.send('Runtime.evaluate', { expression: 'setTimeout(() => { for (;;); }, 50), 0' });
  await sleep(200);
  await blocked.close();
  await inService(`${site}/?token=secret`);
  while ((await newTabs()).some(({ id }) => id === last!.id)) await sleep(20);
  assert.deepEqual((await newTabs()).map(({ title }) => title).sort(), ['first', 'own']);
  await closeTabs(base, await newTabs());
});

test('a browser that is slow, or that Android has frozen, gives its tab back to the next service', async (t) => {
  const chrome = await sharedChrome(t);
  if (!chrome) return;
  const { base } = chrome;
  const home = tempDir(t);
  // It is brought to the front in the meantime, and would not have the time to list them all over again.
  let listTakesMs = 5500;
  let frontTakesMs = 3500;
  let isInFront = Promise.resolve();
  let thaw = () => {};
  const relay: RequestListener = async ({ url, method }, res) => {
    await isInFront;
    if (url === '/json/list') await sleep(listTakesMs);
    // Nobody waits for it any more, perhaps not even the test.
    if (res.destroyed) return;
    res.end(await (await fetch(`${base}${url}`, { method })).text());
  };
  const browser = await serve(t, {
    '/json/version': JSON.stringify({ Browser: 'Chrome/120.0.6099.43', 'Android-Package': CHROME_APP }),
    '/json/list': relay,
    '/json/new?about%3Ablank': relay,
  });
  const fake = new FakeAdb({ [SERIAL]: {
    sockets: { chrome_devtools_remote: Number(new URL(browser).port) }, browsers: { [CHROME_APP]: () => thaw() },
  } });
  const exec: Exec = async (args, opts) => {
    if (args.join(' ').includes('am start')) await sleep(frontTakesMs);
    return fake.exec(args, opts);
  };
  const before = (await listTabs(base)).map(({ id }) => id);
  const newTabs = async () => (await listTabs(base)).filter(({ id }) => !before.includes(id));
  const openInService = async (title: string, prepare = () => {}) => {
    const drivers = [createAndroidDriver({ adb: new Adb(exec, 5000), reversePorts: [] })];
    const { call, service } = await runService(t, await testConfig(undefined), { drivers, home });
    prepare();
    await call('open', { url: html(`<title>${title}</title>`), timeoutMs });
    await service.stop();
    return (await newTabs()).map((tab) => [tab.id, tab.title]);
  };

  const [[id] = []] = await openInService('first');
  assert.deepEqual(await openInService('slow'), [[id, 'slow']]);
  listTakesMs = 0;
  frontTakesMs = 2200;
  const freeze = () => { isInFront = new Promise((resolve) => { thaw = resolve; }); };
  assert.deepEqual(await openInService('frozen', freeze), [[id, 'frozen']]);
  await closeTabs(base, await newTabs());
});

test('a browser that open starts gives its tab back too, even when it has none at first', async (t) => {
  const chrome = await sharedChrome(t);
  if (!chrome) return;
  const { base } = chrome;
  let listsFrom = 0;
  const relay: RequestListener = async ({ url, method }, res) => {
    const isEmpty = url === '/json/list' && performance.now() < listsFrom;
    res.end(isEmpty ? '[]' : await (await fetch(`${base}${url}`, { method })).text());
  };
  const browser = await serve(t, {
    '/json/version': JSON.stringify({ Browser: 'Chrome/120.0.6099.43', 'Android-Package': CHROME_APP }),
    '/json/list': relay,
    '/json/new?about%3Ablank': relay,
  });
  const sockets: FakePhone['sockets'] = {};
  const begin = () => {
    sockets.chrome_devtools_remote = Number(new URL(browser).port);
    listsFrom = performance.now() + 1000;
  };
  const fake = new FakeAdb({ [SERIAL]: { sockets, browsers: { [CHROME_APP]: begin } } });
  const home = tempDir(t);
  const before = (await listTabs(base)).map(({ id }) => id);
  for (const title of ['first', 'second']) {
    delete sockets.chrome_devtools_remote;
    const drivers = [createAndroidDriver({ adb: new Adb(fake.exec, 5000), reversePorts: [] })];
    const { call, service } = await runService(t, await testConfig(undefined), { drivers, home });
    await call('open', { url: html(`<title>${title}</title>`), timeoutMs });
    await service.stop();
  }
  const opened = (await listTabs(base)).filter(({ id }) => !before.includes(id));
  assert.deepEqual(opened.map(({ title }) => title), ['second']);
  await closeTabs(base, opened);
});

test('a tab opened for a client that has gone is not left behind', async (t) => {
  let noteSession = () => {};
  const session = new Promise<void>((resolve) => { noteSession = resolve; });
  const mutePort = await fakeBrowser(t, () => noteSession());
  const tabs: Pick<CdpTargetInfo, 'id' | 'type' | 'url' | 'webSocketDebuggerUrl'>[] = [];
  let count = 0;
  const browser = await serve(t, {
    '/json/version': JSON.stringify({ Browser: 'Chrome/120.0.6099.43' }),
    '/json/list': (_req, res) => { res.end(JSON.stringify(tabs)); },
    '/json/new?about%3Ablank': (_req, res) => {
      const id = `tab-${++count}`;
      tabs.push({ id, type: 'page', url: 'about:blank', webSocketDebuggerUrl: `ws://127.0.0.1:${mutePort}` });
      res.end(JSON.stringify(tabs.at(-1)));
    },
    '/json/close/tab-1': (_req, res) => {
      tabs.splice(tabs.findIndex(({ id }) => id === 'tab-1'), 1);
      res.end('Target is closing');
    },
  });
  const sockets = { chrome_devtools_remote: Number(new URL(browser).port) };
  const running = await phoneService(t, { phone: { sockets } });
  if (!running) return;
  const waiting = running.begin('open', { url: 'about:blank', timeoutMs: 60_000 });
  await session;
  waiting.leave();
  // It comes back to this tab, which does not answer, and replaces it.
  assert.equal((await running.failure('open', { url: 'about:blank', timeoutMs: 3000 })).code, 'timeout');
  assert.deepEqual(tabs.map(({ id }) => id), ['tab-2']);
});

test('a phone that stops answering delays neither the commands nor the list of the others', async (t) => {
  let isMute = false;
  const mute: Driver = {
    name: 'android',
    start: async () => {},
    scan: () => (isMute ? new Promise<ScanResult>(() => {}) : Promise.resolve({ devices: [], targets: [] })),
    acquire: async () => { throw new Error('there is no such phone'); },
    stop: async () => {},
  };
  const running = await phoneService(t, { drivers: [mute] });
  if (!running) return;
  const { call, fake, targets, valueOf } = running;
  await call('open', { url: 'about:blank', timeoutMs });
  isMute = true;
  let started = Date.now();
  assert.deepEqual((await targets()).map(({ id }) => id), [PHONE]);
  assert.ok(Date.now() - started < 5000);
  started = Date.now();
  assert.equal(await valueOf('1 + 1'), 2);
  assert.ok(Date.now() - started < 2000);
  fake.unplug(SERIAL);
  while ((await call('status')).targets.length > 0) await sleep(50);
  assert.ok(Date.now() - started < 10_000, 'the others are still looked at');
});

test('an answer that cannot be sent becomes an error, and the service goes on', async (t) => {
  const devices = [{ serial: 1n } as unknown as DeviceStatus];
  const driver: Driver = { ...driverThatStops(async () => {}), scan: async () => ({ devices, targets: [] }) };
  const { call, failure } = await runService(t, await testConfig(undefined), { drivers: [driver] });
  const { code, message } = await failure('devices');
  assert.deepEqual([code, /^The answer cannot be sent: .*BigInt/.test(message)], ['internal', true], message);
  assert.equal((await call('status')).pid, process.pid);
});

test('shutdown clears the state file and frees every port', async (t) => {
  const running = await localService(t, { serve: { dir: import.meta.dirname } });
  if (!running) return;
  const { service, home, call, ask, target } = running;
  const { controlPort, serve: { port }, targets: [{ gatewayPort }] } = await call('status');
  await call('open', { target, url: 'about:blank' });
  const interrupted = ask('eval', { target, expression: FOREVER });
  await sleep(200);

  assert.deepEqual(await call('shutdown'), { warnings: [] });
  assert.equal(existsSync(join(home, 'state.json')), false);
  await profilesAreGone(join(home, 'profiles'));
  const answer = await interrupted;
  assert.equal(!answer.ok && answer.error.code, 'service_not_running');
  await service.stopped;
  for (const open of [controlPort, port, gatewayPort]) assert.equal(await isTaken(open), false, `port ${open}`);
  await assert.rejects(call('status'), failsWith('service_not_running'));
  await service.stop();
});

/** A driver without any device, whose stop does what the test wants. */
const driverThatStops = (stop: () => Promise<void>): Driver => ({
  name: 'android',
  start: async () => {},
  scan: async () => ({ devices: [], targets: [] }),
  acquire: async () => { throw new Error('there is no target'); },
  stop,
});

test('a driver that cannot stop cleanly is told by shutdown, and the rest still stops', async (t) => {
  let isOtherStopped = false;
  let refusal: string | undefined;
  const { service, call, failure, lines, home } = await runService(t, await testConfig(undefined), { drivers: [
    driverThatStops(async () => {
      throw new ToolError('device_offline', 'The phone A may keep its screen on', { hint: 'Plug it in.' });
    }),
    driverThatStops(async () => {
      refusal = (await failure('status')).code;
      isOtherStopped = true;
    }),
    driverThatStops(async () => { throw new ToolError('timeout', 'The phone B did not answer'); }),
  ] });
  const warnings = [
    'The phone A may keep its screen on. Plug it in.',
    // The usual advice for a timeout is about a command, and would not help here.
    'The phone B did not answer. Run "cdphone down" again, with the phone connected, to clean up what is left.',
  ];
  // The second one is asked for while the first is still at work.
  const answers = await Promise.all([call('shutdown'), call('shutdown')]);
  assert.deepEqual(answers, [{ warnings }, { warnings }]);
  assert.equal(isOtherStopped, true);
  assert.equal(refusal, 'service_not_running');
  assert.deepEqual(lines, warnings);
  assert.equal(existsSync(join(home, 'state.json')), false);
  await service.stopped;
});

test('a service that stops leaves the state of another one', async (t) => {
  const { service } = await runService(t, await testConfig(undefined));
  const other = { ...await readState() ?? assert.fail('no state'), token: 'f'.repeat(64) };
  await writeState(other);
  await service.stop();
  assert.deepEqual(await readState(), other);
});

test('a service that cannot start leaves nothing behind', async (t) => {
  const home = tempDir(t);
  // The directory of the state is a file: the state cannot be written, once everything else is ready.
  const file = join(home, 'file');
  writeFileSync(file, '');
  setEnv(t, { CDPHONE_HOME: file });
  let isStopped = false;
  const config = await testConfig(undefined, { serve: { dir: home, port: await freePort() } });
  const drivers = [driverThatStops(async () => { isStopped = true; })];
  await assert.rejects(startService({ config, cwd: home, drivers, log: () => {} }), failsWith('config_invalid'));
  assert.equal(isStopped, true);
  assert.equal(await isTaken(config.serve.port), false);
});

test('the service ends once its program was removed, but neither during an update nor while it is used', async (t) => {
  const file = join(tempDir(t), 'server.js');
  writeFileSync(file, '');
  let isStopped = false;
  const phone = await phoneService(t, {
    drivers: [driverThatStops(async () => { isStopped = true; })], program: { file, goneLimitMs: 3000 },
  });
  if (!phone) return;
  const { service, call, lines, targets } = phone;
  let hasEnded = false;
  void service.stopped.then(() => { hasEnded = true; });
  await call('open', { url: 'about:blank', timeoutMs });
  // npm removes the directory, then writes it again.
  rmSync(file);
  await sleep(1500);
  writeFileSync(file, '');
  await sleep(4000);
  assert.equal(hasEnded, false);

  const [target] = await targets();
  const script = await connectToBrowser(`http://127.0.0.1:${target!.gatewayPort}`, timeoutMs);
  rmSync(file);
  const expression = 'new Promise((resolve) => setTimeout(resolve, 7000, "done"))';
  assert.equal((await call('eval', { expression, timeoutMs })).value, 'done');
  await sleep(5000);
  assert.equal(hasEnded, false, 'a script is connected');
  await script.close();
  await until(() => hasEnded, 'the service ends');
  assert.equal(isStopped, true);
  assert.equal(await readState(), null);
  assert.ok(lines.some((line) => line.includes(file)), lines.join('\n'));
});

test('a phone reaches the served files at the same port, and gets its screen setting back at the end', async (t) => {
  const browser = await serve(t, { '/json/version': JSON.stringify({ Browser: 'Chrome/120.0.6099.43' }) });
  const sockets = { chrome_devtools_remote: Number(new URL(browser).port) };
  const fake = new FakeAdb({ [SERIAL]: { sockets, stayOn: '4' } });
  // The path keeps the service away from the adb of this computer, whatever happens.
  const android = { enabled: true, adbPath: join(import.meta.dirname, 'no-adb-here') };
  const config = await testConfig(undefined, { serve: { dir: import.meta.dirname }, android });
  const { address: adbServer } = await fakeAdbServer(t, fake);
  const { service, home, call, failure, lines } = await runService(t, config, { adbExec: fake.exec, adbServer });
  const { serve: { port }, targets } = await call('status');
  assert.deepEqual(targets.map(({ id }: { id: string }) => id), [PHONE]);
  assert.deepEqual([...fake.reverses], [`${SERIAL} tcp:${port} tcp:${port}`]);
  assert.deepEqual([...fake.onLocalhost], [...fake.reverses], 'the other devices of its networks cannot use the port');
  assert.ok(!lines.some((line) => /every network/.test(line)));
  const saved = (name: string) => JSON.parse(readFileSync(join(home, name), 'utf8'));
  assert.deepEqual([fake.phones[SERIAL]!.stayOn, existsSync(join(home, 'device-settings.json'))], ['4', false]);
  // No page was opened, but it is a command.
  assert.equal((await failure('eval', { expression: '1' })).code, 'bad_usage');
  await until(() => fake.phones[SERIAL]!.stayOn === '2', 'the screen is kept on');
  // Kept in a file, in case the phone cannot give the setting back by itself.
  assert.deepEqual(saved('device-settings.json'), { [SERIAL]: '4' });
  assert.deepEqual(saved('forwards.json'), { [`${SERIAL} chrome_devtools_remote`]: sockets.chrome_devtools_remote });
  assert.deepEqual(saved('reverses.json'), { [`${SERIAL} ${port}`]: port });

  await service.stop();
  assert.deepEqual([fake.phones[SERIAL]!.stayOn, saved('device-settings.json')], ['4', {}]);
  assert.deepEqual([saved('forwards.json'), saved('reverses.json')], [{}, {}]);
  assert.deepEqual([...fake.reverses, ...fake.forwards], []);
});

test('a phone is only changed by a command or a script, and for as long as one of them uses it', async (t) => {
  let now = 0;
  const running = await phoneService(t, { now: () => now });
  if (!running) return;
  const { ask, begin, call, phone, targets } = running;
  const isLeft = async () => {
    now += 10 * 60_000;
    // Two looks: the first one can have begun before.
    for (let i = 0; i < 2; i++) await call('devices');
    return phone.stayOn === '0';
  };
  const staysOn = () => until(() => phone.stayOn === '2', 'the screen is kept on');

  // What "doctor", "devices" and "status" do.
  const [target] = await targets();
  await call('status');
  const tab = await openOwnTab(target!, timeoutMs);
  assert.equal(await tab.evaluate('1+1', timeoutMs), 2);
  await tab.close();
  await ask('eval', { expression: '1+1', isCheck: true });
  assert.ok(await isLeft());

  await call('open', { url: html('<title>page</title>'), timeoutMs });
  await staysOn();
  assert.ok(await isLeft());
  // Even a command that leaves the page behind, or that only reads what is known already.
  for (const [command, body] of [['console', {}], ['eval', { expression: '1', background: true }]] as const) {
    await call(command, body);
    await staysOn();
    assert.ok(await isLeft(), command);
  }

  const long = begin('eval', { expression: FOREVER, timeoutMs: 60_000 });
  await staysOn();
  assert.equal(await isLeft(), false);
  long.leave();
  await until(isLeft, 'the command is over');

  const script = await connectToBrowser(`http://127.0.0.1:${target!.gatewayPort}`, timeoutMs);
  await staysOn();
  assert.equal(await isLeft(), false);
  await script.close();
  await until(isLeft, 'the script is gone');
});

test('on a raw port too, doctor leaves the phone as it is, and a script does not', async (t) => {
  const running = await phoneService(t, { config: { gateway: { raw: true } } });
  if (!running) return;
  const { call, fake, phone, targets } = running;
  const [target] = await targets();
  const tab = await openOwnTab(target!, timeoutMs);
  assert.equal(await tab.evaluate('1+1', timeoutMs), 2);
  await tab.close();
  await call('devices');
  assert.deepEqual([phone.stayOn, fake.received('settings')], ['0', []]);
  const script = await connectToBrowser(`http://127.0.0.1:${target!.gatewayPort}`, timeoutMs);
  await until(() => phone.stayOn === '2', 'the screen is kept on');
  await script.close();
});

test('the ports of android.reversePorts are open as soon as a phone is ready, even before their servers', async (t) => {
  const browser = await serve(t, { '/json/version': JSON.stringify({ Browser: 'Chrome/120.0.6099.43' }) });
  const fake = new FakeAdb({ [SERIAL]: { sockets: { chrome_devtools_remote: Number(new URL(browser).port) } } });
  const [api, other] = [await freePort(), await freePort()];
  const android = { enabled: true, adbPath: join(import.meta.dirname, 'no-adb-here'), reversePorts: [api, other] };
  const config = await testConfig(undefined, { serve: { dir: import.meta.dirname }, android });
  const { service, call, lines } = await runService(t, config, { adbExec: fake.exec });
  const { serve: { port }, targets } = await call('status');
  assert.equal(targets.length, 1);
  assert.equal(hostPortOf(fake, port), port);
  // This adb has no server.
  assert.equal(lines.filter((line) => /can be open on every network of the phone/.test(line)).length, 3);
  const answers = createServer((socket) => { socket.end('HTTP/1.1 200 OK\r\nconnection: close\r\n\r\nthe API'); });
  cleanUp(t, () => answers.close());
  await new Promise<void>((resolve) => { answers.listen(api, '127.0.0.1', resolve); });
  assert.equal((await send(hostPortOf(fake, api), '/')).body, 'the API');
  assert.notEqual(hostPortOf(fake, other), hostPortOf(fake, api));

  await service.stop();
  assert.equal(fake.reverses.size, 0);
});

test('android enabled but adb missing → service starts and devices reports adb_not_found', async (t) => {
  const adbPath = join(tempDir(t), 'adb.exe');
  const { call, failure } = await runService(t, await testConfig(undefined, { android: { enabled: true, adbPath } }));
  const { devices: [device, ...others], targets } = await call('devices');
  assert.deepEqual([others, targets], [[], []]);
  assert.deepEqual([device.driver, device.state, device.error.code], ['android', 'unavailable', 'adb_not_found']);
  assert.match(device.hint, /cdphone up/);
  assert.equal((await failure('eval', { expression: '1', timeoutMs })).code, 'adb_not_found');
});
