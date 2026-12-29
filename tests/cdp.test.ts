import assert from 'node:assert/strict';
import { pbkdf2 } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type WebSocket from 'ws';
import { promisify } from 'node:util';
import { connectToBrowser } from '../src/cdp/browser.js';
import { CdpClient, whenCrashed } from '../src/cdp/client.js';
import { activateTarget, closeTarget, getVersion, listTargets, newTarget } from '../src/cdp/http.js';
import { ToolError } from '../src/core/errors.js';
import { listenOnLocalhost } from '../src/core/ports.js';
import { isAlive } from '../src/core/state.js';
import {
  findChrome, launchChrome, nameOfBrowser, sweepOrphanBrowsers, type LaunchOptions,
} from '../src/drivers/local-chrome.js';
import { chromeOrSkip, replacePorts, sharedChrome, useLauncher, watchBrowsers } from './helpers/chrome.js';
import { cleanUp } from './helpers/cleanup.js';
import { failsWith } from './helpers/errors.js';
import { fakeBrowser, fakeOrphan } from './helpers/fake-browser.js';
import { serve } from './helpers/page.js';
import { hasEnded, profilesAreGone, setEnv, stopsWithin, tempDir, until } from './helpers/system.js';

const timeoutMs = 10_000;

async function openPage(t: TestContext) {
  const chrome = await sharedChrome(t);
  if (!chrome) return undefined;
  const target = await newTarget(chrome.base, 'about:blank', timeoutMs);
  const client = await CdpClient.connect(target.webSocketDebuggerUrl, { timeoutMs });
  cleanUp(t, () => client.close());
  return { base: chrome.base, target, client };
}

/** Accepts connections and never answers, like a forwarded port whose phone is gone. */
async function silentPort(t: TestContext): Promise<number> {
  const server = createServer((socket) => socket.on('error', () => {}).resume());
  cleanUp(t, () => server.close());
  return listenOnLocalhost(server, 0);
}

/**
 * A port that refuses connections. It is that of a connected client: the system could give a free port to another
 * program, or to the very connection that tries to reach it, which would then reach itself.
 */
async function closedPort(t: TestContext): Promise<number> {
  const client = connect(await silentPort(t), '127.0.0.1');
  cleanUp(t, () => client.destroy());
  await once(client, 'connect');
  return client.localPort ?? assert.fail('the client has no port');
}

test('getVersion reports a Browser string', async (t) => {
  const chrome = await sharedChrome(t);
  if (!chrome) return;
  assert.equal(chrome.base, `http://127.0.0.1:${chrome.port}`);
  const version = await getVersion(chrome.base, timeoutMs);
  assert.match(version.Browser, /Chrome|Edg/);
  assert.match(version.webSocketDebuggerUrl ?? '', /^ws:/);
});

test('newTarget then listTargets then closeTarget', async (t) => {
  const chrome = await sharedChrome(t);
  if (!chrome) return;
  const { base } = chrome;
  const ids = async () => (await listTargets(base, timeoutMs)).map((target) => target.id);

  const created = await newTarget(base, 'about:blank', timeoutMs);
  assert.equal(created.type, 'page');
  assert.match(created.webSocketDebuggerUrl, /^ws:/);
  assert.ok((await ids()).includes(created.id));

  await activateTarget(base, created.id, timeoutMs);
  await closeTarget(base, created.id, timeoutMs);
  await until(async () => !(await ids()).includes(created.id), 'the closed target leaves the list');
  await assert.rejects(closeTarget(base, created.id, timeoutMs), failsWith('target_not_found'));
});

test('newTarget keeps the query, the fragment and the special characters of an address', async (t) => {
  const chrome = await sharedChrome(t);
  if (!chrome) return;
  const url = "http://127.0.0.1:1/caf%C3%A9%20d'or?a=1&b=2%26#top";
  const created = await newTarget(chrome.base, url, timeoutMs);
  cleanUp(t, () => closeTarget(chrome.base, created.id, timeoutMs));
  assert.equal(created.url, url);
});

test('HTTP calls fail clearly when the port is closed, silent, or that of another program', async (t) => {
  // "localhost" has an IPv4 and an IPv6 address on most computers.
  for (const host of ['127.0.0.1', 'localhost']) {
    await assert.rejects(
      getVersion(`http://${host}:${await closedPort(t)}`, timeoutMs),
      failsWith('browser_not_running', /ECONNREFUSED/),
    );
  }
  await assert.rejects(getVersion(`http://127.0.0.1:${await silentPort(t)}`, 200), failsWith('timeout'));
  const site = await serve(t, { '/json/version': 'Hello' });
  await assert.rejects(
    getVersion(site, timeoutMs), failsWith('browser_not_running', / did not answer like a browser: Hello$/),
  );
  // Nothing would tell that this is a password, once it is cut.
  const start = 'x'.repeat(170);
  const page = await serve(t, { '/json/list': `${start} http://ann:${'S3cret'.repeat(10)}@example.com/` });
  await assert.rejects(listTargets(page, timeoutMs), failsWith('browser_not_running', / x+ http:\/\/example\.com\/$/));
});

test('an invalid address is refused as bad_usage', async () => {
  for (const address of ['', 'not an address', '127.0.0.1:9222', 'ftp://127.0.0.1/', 'http://127.0.0.1:99999']) {
    await assert.rejects(getVersion(address, timeoutMs), failsWith('bad_usage', /address/), address);
    await assert.rejects(CdpClient.connect(address, { timeoutMs }), failsWith('bad_usage', /address/), address);
  }
  const halfAnEmoji = 'http://127.0.0.1/\ud83d';
  await assert.rejects(newTarget('http://127.0.0.1:1', halfAnEmoji, timeoutMs), failsWith('bad_usage', /address/));
  await assert.rejects(closeTarget('http://127.0.0.1:1', '\ud83d', timeoutMs), failsWith('bad_usage'));
});

test('send Runtime.evaluate returns 2 for 1+1', async (t) => {
  const page = await openPage(t);
  if (!page) return;
  const { result } = await page.client.send<{ result: { value: number } }>('Runtime.evaluate', { expression: '1+1' });
  assert.equal(result.value, 2);
});

test('an error reply rejects with the message of the browser', async (t) => {
  const page = await openPage(t);
  if (!page) return;
  await assert.rejects(page.client.send('Nope.nope'), failsWith('internal', /Nope\.nope.*wasn't found/));
});

test('events are delivered and unsubscribing stops them', async (t) => {
  const page = await openPage(t);
  if (!page) return;
  const { client } = page;
  const kept: string[] = [];
  const dropped: string[] = [];
  const collect = (into: string[]) => (params: { args: { value: string }[] }) => {
    into.push(params.args[0]?.value ?? '');
  };
  client.on('Runtime.consoleAPICalled', collect(kept));
  const unsubscribe = client.on('Runtime.consoleAPICalled', collect(dropped));

  // Chrome sends the console event before the reply, so nothing has to be waited for.
  await client.send('Runtime.enable');
  await client.send('Runtime.evaluate', { expression: 'console.log("first")' });
  unsubscribe();
  await client.send('Runtime.evaluate', { expression: 'console.log("second")' });

  assert.deepEqual(kept, ['first', 'second']);
  assert.deepEqual(dropped, ['first']);
});

test('send rejects with timeout when the page never answers', async (t) => {
  const page = await openPage(t);
  if (!page) return;
  const started = Date.now();
  await assert.rejects(
    page.client.send(
      'Runtime.evaluate',
      { expression: 'new Promise(() => {})', awaitPromise: true },
      { timeoutMs: 200 },
    ),
    failsWith('timeout', /Runtime\.evaluate/),
  );
  assert.ok(Date.now() - started < 2000);
  await page.client.send('Runtime.evaluate', { expression: '1' });
});

test('pending calls reject when the socket closes', async (t) => {
  const page = await openPage(t);
  if (!page) return;
  const { base, client, target } = page;
  const forever = { expression: 'new Promise(() => {})', awaitPromise: true };

  const pending = assert.rejects(client.send('Runtime.evaluate', forever), failsWith('browser_not_running'));
  await closeTarget(base, target.id, timeoutMs);
  await pending;
  assert.equal(typeof (await client.closed).code, 'number');
  await assert.rejects(client.send('Runtime.evaluate', forever), failsWith('browser_not_running'));
  await client.close();
});

test('close rejects pending calls, even when the other side no longer answers', async (t) => {
  const port = await fakeBrowser(t, (socket) => socket.pause());
  const client = await CdpClient.connect(`ws://127.0.0.1:${port}`, { timeoutMs });
  const pending = assert.rejects(client.send('Page.enable'), failsWith('browser_not_running'));
  const started = Date.now();
  await client.close();
  assert.ok(Date.now() - started < 5000);
  await pending;
});

test('a reply larger than 100 MiB arrives whole', async (t) => {
  const size = 110 * 1024 * 1024;
  const port = await fakeBrowser(t, (socket) => socket.on('message', (data) => {
    const { id } = JSON.parse(String(data)) as { id: number };
    socket.send(JSON.stringify({ id, result: 'x'.repeat(size) }));
  }));
  const client = await CdpClient.connect(`ws://127.0.0.1:${port}`, { timeoutMs });
  cleanUp(t, () => client.close());
  assert.equal((await client.send<string>('Any.method')).length, size);
});

test('a reply larger than 256 MiB fails for good, with advice', async (t) => {
  const port = await fakeBrowser(t, (socket) => {
    // The client hangs up before the end of the message.
    socket.on('error', () => {});
    socket.on('message', () => {
      const part = Buffer.alloc(64 * 1024 * 1024, 'x');
      for (let sent = 0; sent <= 4; sent++) socket.send(part, { binary: false, fin: sent === 4 });
    });
  });
  const client = await CdpClient.connect(`ws://127.0.0.1:${port}`, { timeoutMs });
  cleanUp(t, () => client.close());
  await assert.rejects(client.send('Any.method'), (e) => failsWith('page_exception', /Any\.method.*256 MiB/)(e)
    && !(e as ToolError).retryable && /less data/.test((e as ToolError).hint));
  await assert.rejects(client.send('Any.method'), failsWith('browser_not_running', /closed/));
});

test('nothing a browser sends stops the process or the connection', async (t) => {
  const port = await fakeBrowser(t, (socket) => socket.on('message', (data) => {
    const { id } = JSON.parse(String(data)) as { id: number };
    const odd = [null, 7, 'text', [], {}, { id: 999, result: 1 }, { method: 'error' }];
    const messages = [...odd, { method: 'Some.event', params: id }, { id, result: 'done' }];
    for (const message of messages) socket.send(JSON.stringify(message));
  }));
  const client = await CdpClient.connect(`ws://127.0.0.1:${port}`, { timeoutMs });
  cleanUp(t, () => client.close());

  const received: unknown[] = [];
  client.on('Some.event', () => { throw new Error('a handler that throws'); });
  client.on('Some.event', async () => { throw new Error('a handler whose promise fails'); });
  client.on('Some.event', (params) => { received.push(params); });
  assert.equal(await client.send('Any.method'), 'done');
  assert.equal(received.join(), '1');

  client.on('error', () => { received.push('error'); });
  assert.equal(await client.send('Any.method'), 'done');
  assert.equal(received.join(), '1,error,2');
});

test('connect fails clearly for a closed port, a silent port and an unknown page', async (t) => {
  await assert.rejects(
    CdpClient.connect(`ws://127.0.0.1:${await closedPort(t)}/devtools/page/1`, { timeoutMs }),
    failsWith('browser_not_running', /ECONNREFUSED/),
  );
  await assert.rejects(
    CdpClient.connect(`ws://127.0.0.1:${await silentPort(t)}/devtools/page/1`, { timeoutMs: 200 }),
    failsWith('timeout'),
  );
  const chrome = await sharedChrome(t);
  if (!chrome) return;
  await assert.rejects(
    CdpClient.connect(`ws://127.0.0.1:${chrome.port}/devtools/page/unknown`, { timeoutMs }),
    failsWith('target_not_found'),
  );
});

/** The service that runs keeps the path and the environment that it was started with. */
const restarts = /run "cdphone down" and "cdphone up"\.$/;

test('findChrome throws chrome_not_found for a missing explicit path', (t) => {
  const missing = join(tempDir(t), 'chrome.exe');
  setEnv(t, { CDPHONE_CHROME: process.execPath });
  assert.throws(() => findChrome(missing), (e) => failsWith('chrome_not_found')(e)
    && (e as ToolError).message.includes(missing) && restarts.test((e as ToolError).hint));
});

test('findChrome takes the explicit path, then CDPHONE_CHROME, and never falls back from a wrong one', (t) => {
  const dir = tempDir(t);
  const explicit = join(dir, 'explicit');
  writeFileSync(explicit, '');

  setEnv(t, { CDPHONE_CHROME: process.execPath });
  assert.equal(findChrome(explicit), explicit);
  assert.equal(findChrome(), process.execPath);
  assert.equal(findChrome(null), process.execPath);

  process.env.CDPHONE_CHROME = dir;
  assert.throws(() => findChrome(), (e) => failsWith('chrome_not_found', /CDPHONE_CHROME/)(e)
    && restarts.test((e as ToolError).hint));
  assert.match(new ToolError('chrome_not_found', 'No browser').hint, restarts);
});

test('a browser is called by its own name, although most of them say that they are Chrome', () => {
  for (const [path, name, product = 'Chrome'] of [
    ['C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe', 'Brave'],
    ['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'Edge', 'Edg'],
    ['C:\\Users\\ann\\AppData\\Local\\Chromium\\Application\\chrome.exe', 'Chromium'],
    ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'Chrome'],
    // Only the program counts, and not where it is.
    ['D:\\chromium-1234\\chrome-win64\\chrome.exe', 'Chrome', 'HeadlessChrome'],
    ['/home/brave/bin/google-chrome', 'Chrome'],
    ['/Applications/Brave Browser.app/Contents/MacOS/Brave Browser', 'Brave'],
    ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', 'Edge', 'Edg'],
    ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', 'Chrome'],
    ['/usr/bin/microsoft-edge-stable', 'Edge', 'Edg'], ['/usr/bin/brave-browser', 'Brave'],
    ['/usr/bin/chromium-browser', 'Chromium'], ['/usr/bin/vivaldi-stable', 'Vivaldi'],
    ['/opt/start-browser', 'Edge', 'Edg'], ['/opt/start-browser', 'Example', 'Example'],
  ]) assert.equal(nameOfBrowser(path!, product), name, path);
});

test('findChrome looks for Chrome, then Edge, Brave and Chromium', {
  skip: process.platform !== 'win32' && 'the usual locations can only be moved on Windows',
}, (t) => {
  const dir = tempDir(t);
  const roots = { PROGRAMFILES: join(dir, 'a'), 'PROGRAMFILES(X86)': join(dir, 'b'), LOCALAPPDATA: join(dir, 'c') };
  setEnv(t, { CDPHONE_CHROME: undefined, ...roots });
  assert.throws(() => findChrome(), failsWith('chrome_not_found'));

  const leastPreferredFirst = [
    join(roots.LOCALAPPDATA, 'Chromium', 'Application', 'chrome.exe'),
    join(roots.PROGRAMFILES, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
    join(roots['PROGRAMFILES(X86)'], 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    join(roots.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    join(roots.PROGRAMFILES, 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ];
  for (const path of leastPreferredFirst) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '');
    assert.equal(findChrome(), path);
  }
});

/**
 * Checks that a launch fails like this, then waits for the end of the work that it leaves. Gives the time that the
 * error has taken.
 */
async function launchFails(
  opts: Pick<LaunchOptions, 'chromePath' | 'profileRoot'> & Partial<LaunchOptions>,
  expected: (e: unknown) => boolean,
): Promise<number> {
  let left: Promise<void> | undefined;
  const started = performance.now();
  await assert.rejects(launchChrome({
    headless: true, backend: 'default', timeoutMs, onCleanUp: (work) => { left = work; }, ...opts,
  }), expected);
  const elapsedMs = performance.now() - started;
  assert.ok(left, 'nothing tells when the launch has cleaned up');
  await left;
  return elapsedMs;
}

test('launching a binary that is not a browser fails within timeoutMs', async (t) => {
  const profileRoot = tempDir(t);
  const elapsedMs = await launchFails(
    { chromePath: process.execPath, profileRoot },
    (e) => failsWith('chrome_not_found', /exit code 9/)(e)
      && /bad option/.test(JSON.stringify((e as ToolError).details)),
  );
  assert.ok(elapsedMs < timeoutMs);
  assert.deepEqual(readdirSync(profileRoot), []);
});

test('a program that never opens its port is given up in time, and stopped afterwards', async (t) => {
  const programs = watchBrowsers(t, 'setInterval(() => {}, 1000)');
  const profileRoot = tempDir(t);
  const elapsedMs = await launchFails(
    { chromePath: 'program', timeoutMs: 1000, profileRoot },
    failsWith('timeout', /^program did not open its debugging port within 1000 ms$/),
  );
  // Then, a browser that this program may have started has 5 seconds to open its own port.
  assert.ok(elapsedMs < 5000, `${elapsedMs} ms`);
  assert.deepEqual(programs().map(hasEnded), [true]);
  assert.deepEqual(readdirSync(profileRoot), []);
});

test('a program that ends well without any browser is only given up at the end of the time', async (t) => {
  watchBrowsers(t, '');
  const profileRoot = tempDir(t);
  const elapsedMs = await launchFails(
    { chromePath: 'program', timeoutMs: 3000, profileRoot },
    (e) => failsWith('chrome_not_found', /exit code 0, and no browser answered .* 3000 ms$/)(e)
      && /the browser itself.*this computer was only busy/.test((e as ToolError).hint),
  );
  assert.ok(elapsedMs >= 3000 && elapsedMs < 7000, `${elapsedMs} ms`);
  assert.deepEqual(readdirSync(profileRoot), []);
});

test('launching a file that cannot be executed rejects and leaves no profile', async (t) => {
  const profileRoot = tempDir(t);
  for (const name of ['chrome.exe', 'chrome.cmd']) {
    const chromePath = join(tempDir(t), name);
    writeFileSync(chromePath, 'not a program');
    await launchFails(
      { chromePath, profileRoot },
      (e) => failsWith('chrome_not_found', /spawn/)(e) && (e as ToolError).message.includes(chromePath),
    );
    assert.deepEqual(readdirSync(profileRoot), []);
  }
});

test('launching a missing file rejects and leaves no profile', async (t) => {
  const profileRoot = tempDir(t);
  const chromePath = join(tempDir(t), 'missing.exe');
  await launchFails({ chromePath, profileRoot }, failsWith('chrome_not_found', /ENOENT/));
  assert.deepEqual(readdirSync(profileRoot), []);
});

test('a browser that has no usable sandbox says how to get one, and not how to do without', async (t) => {
  // What Chromium writes before it aborts. The trace that can follow is longer than what is kept of the log.
  const script = (traceLines: number) => `
    console.error('[1:1:1227/101112.131415:FATAL:content/browser/zygote_host/zygote_host_impl_linux.cc:128] '
      + 'No usable sandbox! If you are running on Ubuntu 23.10+ or another Linux distro that has disabled unprivileged '
      + 'user namespaces with AppArmor, see <address>. If you want to live dangerously, try using --no-sandbox.');
    for (let i = 0; i < ${traceLines}; i++) console.error('#' + i + ' 0x55d0c0ffee00 /opt/chromium/chrome+0x00123456');
    process.exitCode = 1;`;
  for (const traceLines of [0, 100]) {
    await t.test(`with ${traceLines} lines of trace`, async (t) => {
      watchBrowsers(t, script(traceLines));
      const launch = launchChrome({
        chromePath: '/opt/chromium/chrome', headless: true, backend: 'default', timeoutMs, profileRoot: tempDir(t),
      });
      await assert.rejects(launch, (e: ToolError) => {
        assert.match(e.hint, /Install Chrome .*https:\/\/www\.google\.com\/chrome\/.* https:\/\/chromium\.google/);
        assert.match(e.hint, /cdphone down.*cdphone up/);
        assert.doesNotMatch(JSON.stringify(e.toBody()), /no-sandbox/);
        return failsWith('chrome_not_found', /^\/opt\/chromium\/chrome did not start as a browser: .*sandbox$/)(e);
      });
    });
  }
});

test('a launch that runs out of time leaves no process and no profile', async (t) => {
  const chromePath = chromeOrSkip(t);
  if (!chromePath) return;
  const profileRoot = tempDir(t);
  for (const limit of [1, 30, 60]) {
    await launchFails({ chromePath, timeoutMs: limit, profileRoot }, failsWith('timeout'));
    await profilesAreGone(profileRoot);
  }
});

test('launchChrome applies the backend, and kill stops the process and removes the profile', async (t) => {
  const chromePath = chromeOrSkip(t);
  if (!chromePath) return;
  const profileRoot = join(tempDir(t), 'profils été');
  const chrome = await launchChrome({
    chromePath, headless: true, backend: 'swiftshader', timeoutMs: 30_000, profileRoot,
  });
  cleanUp(t, () => chrome.kill());
  assert.equal(readdirSync(profileRoot).length, 1);

  const page = await newTarget(chrome.base, 'about:blank', timeoutMs);
  const client = await CdpClient.connect(page.webSocketDebuggerUrl, { timeoutMs });
  const { result } = await client.send<{ result: { value: string } }>('Runtime.evaluate', {
    expression: `(() => {
      const gl = document.createElement('canvas').getContext('webgl');
      return gl.getParameter(gl.getExtension('WEBGL_debug_renderer_info').UNMASKED_RENDERER_WEBGL);
    })()`,
  });
  assert.match(result.value, /SwiftShader/);

  assert.ok(isAlive(chrome.pid));
  await Promise.all([chrome.kill(), chrome.kill()]);
  assert.ok(!isAlive(chrome.pid));
  await profilesAreGone(profileRoot);
  await client.closed;
});

test('a program that only starts the browser gives this browser, and kill ends both', async (t) => {
  const chromePath = chromeOrSkip(t);
  if (!chromePath) return;
  for (const [name, launcher] of Object.entries({
    'it ends at once': {},
    'it ends at once, and nothing holds its output any more': { givesOutput: false },
    'it ends later': { staysMs: 3000 },
    'it never ends': { staysMs: 1_000_000 },
  })) {
    await t.test(name, async (t) => {
      const profileRoot = join(tempDir(t), 'profiles');
      const { started } = useLauncher(t, launcher);
      const chrome = await launchChrome({
        chromePath, headless: true, backend: 'default', timeoutMs: 30_000, profileRoot,
      });
      cleanUp(t, () => chrome.kill());
      assert.deepEqual(started(), [chrome.pid]);
      assert.ok(chrome.isRunning());
      await getVersion(chrome.base, timeoutMs);
      if (name === 'it ends later') await sleep(4000);
      assert.ok(chrome.isRunning());

      await chrome.kill();
      assert.ok(await stopsWithin(chrome.pid, 5000));
      assert.ok(!chrome.isRunning());
      await profilesAreGone(profileRoot);
    });
  }
});

test('a launch that runs out of time also closes the browser that the program has started', async (t) => {
  const chromePath = chromeOrSkip(t);
  if (!chromePath) return;
  for (const [name, launcher, code] of [
    ['the program has ended', {}, 'chrome_not_found'],
    ['the program goes on', { staysMs: 1_000_000 }, 'timeout'],
  ] as const) {
    await t.test(name, async (t) => {
      const profileRoot = join(tempDir(t), 'profiles');
      const { started, launchers } = useLauncher(t, launcher);
      // The time is up when the browser has just been started, before its port is open.
      const { now } = performance;
      let isLate = false;
      replacePorts(t, (port) => {
        if (!isLate) throw new Error('not yet');
        return port;
      });
      const clock = t.mock.method(performance, 'now', () => {
        isLate ||= started().length > 0 && (code === 'timeout' || launchers()[0]?.exitCode === 0);
        return now.call(performance) + (isLate ? 60_000 : 0);
      });
      await launchFails({ chromePath, timeoutMs: 30_000, profileRoot }, failsWith(code));
      clock.mock.restore();
      assert.equal(started().length, 1);
      assert.ok(await stopsWithin(started()[0]!, 5000));
      await profilesAreGone(profileRoot);
    });
  }
});

test('a program that fails once it has started a browser does not leave this browser behind', async (t) => {
  const chromePath = chromeOrSkip(t);
  if (!chromePath) return;
  const profileRoot = join(tempDir(t), 'profiles');
  const { started } = useLauncher(t, { givesOutput: false, exitCode: 3 });
  await launchFails({ chromePath, timeoutMs: 30_000, profileRoot }, failsWith('chrome_not_found', /exit code 3$/));
  assert.equal(started().length, 1);
  assert.ok(await stopsWithin(started()[0]!, 5000), 'the browser still runs');
  await profilesAreGone(profileRoot);
});

test('a browser left by the program that has started it is asked again which process it is', async (t) => {
  const chromePath = chromeOrSkip(t);
  if (!chromePath) return;
  const { started } = useLauncher(t);
  let connections = 0;
  const port = await fakeBrowser(t, (socket) => {
    if (++connections === 1) socket.terminate();
    socket.on('message', (data) => {
      const { id } = JSON.parse(String(data)) as { id: number };
      socket.send(JSON.stringify({ id, result: { processInfo: [{ type: 'browser', id: started()[0] }] } }));
    });
  });
  const restore = replacePorts(t, () => port);
  const chrome = await launchChrome({
    chromePath, headless: true, backend: 'default', timeoutMs: 30_000, profileRoot: tempDir(t),
  });
  cleanUp(t, () => chrome.kill());
  restore();
  assert.equal(connections, 2);
  assert.deepEqual(started(), [chrome.pid]);
});

test('a browser that ends just after its port is open is said to have stopped', async (t) => {
  const chromePath = chromeOrSkip(t);
  if (!chromePath) return;
  const profileRoot = tempDir(t);
  const browsers = watchBrowsers(t);
  replacePorts(t, (port) => {
    if (Number.isNaN(port)) throw new Error('not yet');
    browsers()[0]?.kill('SIGKILL');
    return port;
  });
  await assert.rejects(
    launchChrome({ chromePath, headless: true, backend: 'default', timeoutMs: 30_000, profileRoot }),
    failsWith('chrome_not_found', /did not start as a browser: it stopped/),
  );
});

test('a browser that has just started is given once its network service answers', async (t) => {
  const chromePath = chromeOrSkip(t);
  if (!chromePath) return;
  const browsers = watchBrowsers(t);
  // Like Chrome, it never answers what it has asked of a network service that ends.
  let asked = 0;
  let isAnswered = false;
  const port = await fakeBrowser(t, (socket) => socket.on('message', (data) => {
    const { id, method } = JSON.parse(String(data)) as { id: number; method: string };
    if (method === 'SystemInfo.getProcessInfo') {
      socket.send(JSON.stringify({ id, result: { processInfo: [{ type: 'browser', id: browsers()[0]?.pid }] } }));
      return;
    }
    assert.equal(method, 'Storage.getCookies');
    if (++asked < 3) return;
    isAnswered = true;
    socket.send(JSON.stringify({ id, result: { cookies: [] } }));
  }));
  replacePorts(t, () => port);
  const chrome = await launchChrome({
    chromePath, headless: true, backend: 'default', timeoutMs: 30_000, profileRoot: tempDir(t),
  });
  cleanUp(t, () => chrome.kill());
  assert.equal(chrome.port, port);
  assert.ok(isAnswered, `asked ${asked} times`);
});

test('a browser that says nothing of its network service is given all the same', async (t) => {
  const chromePath = chromeOrSkip(t);
  if (!chromePath) return;
  const refusing = await fakeBrowser(t, (socket) => socket.on('message', (data) => {
    const { id } = JSON.parse(String(data)) as { id: number };
    socket.send(JSON.stringify({ id, error: { code: -32601, message: "'Storage.getCookies' wasn't found" } }));
  }));
  for (const [port, timeoutMs, limitMs] of [
    // At once, or before the end of the launch, for its first answer to have some time left.
    [refusing, 60_000, 8000], [await fakeBrowser(t, () => {}), 3000, 3000],
  ] as const) {
    await t.test(`within ${limitMs} ms`, async (t) => {
      const restore = replacePorts(t, () => port);
      const started = Date.now();
      const chrome = await launchChrome({
        chromePath, headless: true, backend: 'default', timeoutMs, profileRoot: tempDir(t),
      });
      cleanUp(t, () => chrome.kill());
      assert.ok(Date.now() - started < limitMs, `${Date.now() - started} ms`);
      restore();
    });
  }
});

const withShell = { skip: process.platform === 'win32' && 'needs a browser made of a shell script' };

/**
 * Launches a script that stands in for a browser. It first runs these lines, which can use its own directory, then
 * gives this port as its own.
 */
async function launchScript(t: TestContext, lines: string[], port = 1) {
  const profileRoot = tempDir(t);
  const chromePath = join(profileRoot, 'browser');
  writeFileSync(chromePath, [
    '#!/bin/sh',
    `cd '${profileRoot}'`,
    ...lines,
    'for option; do case $option in --user-data-dir=*) profile=${option#*=};; esac; done',
    `printf "${port}\\n/devtools/browser/0" > "$profile/DevToolsActivePort"`,
    'exec sleep 1000',
  ].join('\n'), { mode: 0o755 });
  const chrome = await launchChrome({ chromePath, headless: true, backend: 'default', timeoutMs, profileRoot });
  cleanUp(t, () => chrome.kill());
  const helper = Number(readFileSync(join(profileRoot, 'helper'), 'utf8'));
  cleanUp(t, () => { if (isAlive(helper)) process.kill(helper, 'SIGKILL'); });
  assert.ok(isAlive(helper));
  return { chrome, helper, profileRoot };
}

test('kill also ends the processes that the browser has started', withShell, async (t) => {
  const { chrome, helper } = await launchScript(t, ['sleep 1000 &', 'echo $! > helper']);
  await chrome.kill();
  assert.ok(await stopsWithin(helper, 5000));
});

test('after kill, a program that the browser leaves behind holds nothing of this process', withShell, async (t) => {
  const pipes = () => process.getActiveResourcesInfo().filter((name) => name === 'PipeWrap').length;
  const before = pipes();
  // Like the updater of Chrome on macOS, it has a process group of its own, and the output of the browser.
  const start = 'const { spawn } = require("node:child_process"); '
    + 'const child = spawn("sleep", ["1000"], { detached: true, stdio: ["ignore", "ignore", "inherit"] }); '
    + 'child.unref(); console.log(child.pid);';
  const { chrome, helper } = await launchScript(t, [`'${process.execPath}' -e '${start}' > helper`]);
  assert.equal(pipes(), before + 1);
  await chrome.kill();
  assert.ok(isAlive(helper));
  for (const end = Date.now() + 5000; pipes() > before; await sleep(20)) assert.ok(Date.now() < end, 'a pipe is left');
});

test('a page whose process is gone has crashed, unless its tab is being closed', async (t) => {
  const gone = JSON.stringify({ method: 'Inspector.detached', params: { reason: 'Render process gone.' } });
  const crashed = JSON.stringify({ method: 'Inspector.targetCrashed', params: {} });
  const crashOf = async (end: (socket: WebSocket) => void) => {
    const port = await fakeBrowser(t, (socket) => socket.once('message', () => end(socket)));
    const client = await CdpClient.connect(`ws://127.0.0.1:${port}`, { timeoutMs });
    cleanUp(t, () => client.close());
    let count = 0;
    whenCrashed(client, () => { count++; });
    client.send('Inspector.enable').catch(() => {});
    return { client, count: () => count };
  };
  const [closing, full, broken] = await Promise.all([
    crashOf((socket) => {
      socket.send(gone);
      setTimeout(() => socket.close(), 200);
    }),
    crashOf((socket) => socket.send(gone)),
    crashOf((socket) => socket.send(crashed)),
  ]);
  await closing.client.closed;
  assert.deepEqual([closing.count(), full.count(), broken.count()], [0, 0, 1]);
  while (full.count() === 0) await sleep(20);
  assert.equal(closing.count(), 0);
});

test('a page that crashes does not hand its memory to another program, which would delay the news', {
  skip: process.platform !== 'linux' && 'only Linux does that',
}, async (t) => {
  const chromePath = chromeOrSkip(t);
  if (!chromePath) return;
  // The parts of the memory that the kernel would hand over, as a set of bits.
  const filterOf = (pid: number | 'self') => parseInt(readFileSync(`/proc/${pid}/coredump_filter`, 'utf8'), 16);
  const before = filterOf('self');
  assert.notEqual(before, 0);
  const chrome = await launchChrome({
    chromePath, headless: true, backend: 'default', timeoutMs: 30_000, profileRoot: tempDir(t),
  });
  cleanUp(t, () => chrome.kill());
  assert.equal(filterOf('self'), before);
  await newTarget(chrome.base, 'about:blank', timeoutMs);
  const browser = await connectToBrowser(chrome.base, timeoutMs);
  cleanUp(t, () => browser.close());
  type Info = { processInfo: { id: number; type: string }[] };
  const { processInfo } = await browser.send<Info>('SystemInfo.getProcessInfo');
  assert.ok(processInfo.some(({ type }) => type === 'renderer'));
  for (const { id, type } of processInfo) assert.equal(filterOf(id), 0, type);
});

test('sweepOrphanBrowsers closes a forgotten browser and removes its profile', async (t) => {
  const chromePath = chromeOrSkip(t);
  if (!chromePath) return;
  const profileRoot = tempDir(t);
  const { pid, kill } = await launchChrome({
    chromePath, headless: true, backend: 'default', timeoutMs: 30_000, profileRoot,
  });
  cleanUp(t, kill);

  assert.equal(await sweepOrphanBrowsers(profileRoot, 100_000), 1);
  assert.ok(await stopsWithin(pid, 5000));
  await profilesAreGone(profileRoot);
});

test('sweepOrphanBrowsers also ends the processes that the browser has started', withShell, async (t) => {
  let pid: number | undefined;
  const port = await fakeBrowser(t, (socket) => {
    socket.on('message', async (data) => {
      const { id } = JSON.parse(String(data)) as { id: number };
      const processInfo = pid === undefined ? [] : [{ type: 'browser', id: pid }];
      socket.send(JSON.stringify({ id, result: { processInfo } }));
      if (pid !== undefined && await stopsWithin(pid, 5000)) socket.terminate();
    });
  });
  const { chrome, helper, profileRoot } = await launchScript(t, ['sleep 1000 &', 'echo $! > helper'], port);
  pid = chrome.pid;
  assert.equal(await sweepOrphanBrowsers(profileRoot), 1);
  assert.ok(await stopsWithin(helper, 5000));
});

test('sweepOrphanBrowsers stops a browser that disconnects when told to close, but never exits', async (t) => {
  const { pid, profileRoot } = await fakeOrphan(t, (method, browserPid, disconnect) => {
    if (method === 'SystemInfo.getProcessInfo') {
      return { result: { processInfo: [{ type: 'renderer', id: process.pid }, { type: 'browser', id: browserPid }] } };
    }
    disconnect();
    return { result: {} };
  });
  assert.equal(await sweepOrphanBrowsers(profileRoot), 1);
  assert.ok(await stopsWithin(pid, 5000));
  assert.deepEqual(readdirSync(profileRoot), []);
});

test('sweepOrphanBrowsers tells a browser to close when it does not give its process id', async (t) => {
  const { pid, profileRoot } = await fakeOrphan(t, (method, browserPid) => {
    if (method !== 'Browser.close') return { error: { code: -32601, message: `'${method}' wasn't found` } };
    process.kill(browserPid);
    return { result: {} };
  });
  assert.equal(await sweepOrphanBrowsers(profileRoot), 1);
  assert.ok(await stopsWithin(pid, 5000));
  assert.deepEqual(readdirSync(profileRoot), []);
});

test('sweepOrphanBrowsers keeps the profile of a browser that does not close, for the next sweep', async (t) => {
  let obeys = false;
  const { pid, profileRoot } = await fakeOrphan(t, (method, browserPid) => {
    if (method !== 'Browser.close') return { error: { code: -32601, message: `'${method}' wasn't found` } };
    if (obeys) process.kill(browserPid);
    return { result: {} };
  });
  const frozen = join(profileRoot, 'cdphone-chrome-frozen');
  mkdirSync(frozen);
  writeFileSync(
    join(frozen, 'DevToolsActivePort'),
    `${await silentPort(t)}\n/devtools/browser/00000000-0000-0000-0000-000000000000`,
  );
  const profiles = readdirSync(profileRoot);

  assert.equal(await sweepOrphanBrowsers(profileRoot, 1000), 0);
  assert.ok(isAlive(pid));
  assert.deepEqual(readdirSync(profileRoot), profiles);
  assert.deepEqual(readdirSync(frozen), ['DevToolsActivePort']);

  obeys = true;
  assert.equal(await sweepOrphanBrowsers(profileRoot, 1000), 1);
  assert.ok(await stopsWithin(pid, 5000));
  assert.deepEqual(readdirSync(profileRoot), ['cdphone-chrome-frozen']);
});

test('sweepOrphanBrowsers spares a browser that took over the port of a dead one', async (t) => {
  const chrome = await sharedChrome(t);
  if (!chrome) return;
  const profileRoot = tempDir(t);
  const leftover = (name: string, activePort?: string) => {
    const dir = join(profileRoot, name);
    mkdirSync(dir);
    if (activePort !== undefined) writeFileSync(join(dir, 'DevToolsActivePort'), activePort);
  };
  leftover('cdphone-chrome-reused', `${chrome.port}\n/devtools/browser/00000000-0000-0000-0000-000000000000`);
  leftover('cdphone-chrome-dead', `${await closedPort(t)}\n/devtools/browser/00000000-0000-0000-0000-000000000000`);
  leftover('cdphone-chrome-corrupt', 'not a port\n@evil.example/');
  leftover('cdphone-chrome-interrupted');
  leftover('something else');

  assert.equal(await sweepOrphanBrowsers(profileRoot), 0);
  assert.deepEqual(readdirSync(profileRoot), ['something else']);
  await getVersion(chrome.base, timeoutMs);
});

test('sweepOrphanBrowsers leaves alone a profile created after it was called', async (t) => {
  const profileRoot = tempDir(t);
  mkdirSync(join(profileRoot, 'cdphone-chrome-before'));
  // Node reads files in 4 threads by default. With all of them busy, a read would start too late.
  const busy = Array.from({ length: 8 }, () => promisify(pbkdf2)('', '', 500_000, 64, 'sha512'));
  const sweep = sweepOrphanBrowsers(profileRoot);
  mkdirSync(join(profileRoot, 'cdphone-chrome-after'));
  assert.equal(await sweep, 0);
  assert.deepEqual(readdirSync(profileRoot), ['cdphone-chrome-after']);
  await Promise.all(busy);
});

test('sweepOrphanBrowsers accepts a directory that does not exist yet', async (t) => {
  const profileRoot = join(tempDir(t), 'profiles');
  assert.equal(await sweepOrphanBrowsers(profileRoot), 0);
  assert.ok(!existsSync(profileRoot));
});
