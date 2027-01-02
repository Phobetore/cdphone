import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { CdpClient } from '../src/cdp/client.js';
import { ask as request, getVersion } from '../src/cdp/http.js';
import { DEFAULTS, type Config } from '../src/core/config.js';
import { listenOnLocalhost } from '../src/core/ports.js';
import { isAlive } from '../src/core/state.js';
import { launchChrome } from '../src/drivers/local-chrome.js';
import { createLocalDriver } from '../src/drivers/local.js';
import type { Driver } from '../src/drivers/types.js';
import { chromeOrSkip, replacePorts, useLauncher, watchBrowsers } from './helpers/chrome.js';
import { cleanUp } from './helpers/cleanup.js';
import { failsWith } from './helpers/errors.js';
import { fakeOrphan } from './helpers/fake-browser.js';
import { hasEnded, profilesAreGone, stopsWithin, tempDir, until } from './helpers/system.js';

const timeoutMs = 10_000;

/** A driver that is stopped at the end of the test, or undefined when the test is skipped for want of a browser. */
function localDriver(
  t: TestContext,
  opts: { backends?: string[]; profileRoot?: string; launchTimeoutMs?: number; sweepTimeoutMs?: number } = {},
) {
  const chromePath = chromeOrSkip(t);
  if (!chromePath) return undefined;
  const profileRoot = opts.profileRoot ?? join(tempDir(t), 'profiles');
  const cfg: Config['local'] = { ...DEFAULTS.local, chromePath, backends: opts.backends ?? ['default'] };
  const { launchTimeoutMs = 30_000, sweepTimeoutMs } = opts;
  const driver = createLocalDriver(cfg, { profileRoot, launchTimeoutMs, sweepTimeoutMs });
  cleanUp(t, () => driver.stop());
  return { driver, cfg, profileRoot };
}

const baseOf = async (driver: Driver, id = 'local:default') => (await driver.acquire(id)).cdpBase();

async function ask<T>(base: string, method: string): Promise<T> {
  const { webSocketDebuggerUrl = '' } = await getVersion(base, timeoutMs);
  const client = await CdpClient.connect(webSocketDebuggerUrl, { timeoutMs });
  try {
    return await client.send<T>(method);
  } finally {
    await client.close();
  }
}

async function pidOf(base: string): Promise<number> {
  const { processInfo } = await ask<{ processInfo: { type: string; id: number }[] }>(base, 'SystemInfo.getProcessInfo');
  return processInfo.find(({ type }) => type === 'browser')?.id ?? assert.fail('no browser process');
}

test('scan lists local:default with a Chrome version, ready', async (t) => {
  const setup = localDriver(t);
  if (!setup) return;
  const { driver } = setup;
  await driver.start();
  const { devices, targets } = await driver.scan();
  assert.deepEqual(devices, [{ serial: 'local', label: 'This computer', driver: 'local', state: 'ready' }]);
  assert.equal(targets.length, 1);
  const [target] = targets;
  assert.match(target?.browser.name ?? '', /^(Chrome|Chromium|Edge|Brave)$/);
  assert.match(target?.browser.version ?? '', /^\d+\.\d+\.\d+\.\d+$/);
  assert.deepEqual(target, {
    id: 'local:default',
    driver: 'local',
    serial: 'local',
    browser: { slug: 'default', name: target?.browser.name, version: target?.browser.version },
    headless: true,
    capabilities: { cdp: true, eval: true, screenshot: ['page'], touch: 'synthetic' },
  });
});

test('a browser has the name of its program, whatever it says of itself, and that of its computer', async (t) => {
  const chromePath = chromeOrSkip(t);
  if (!chromePath) return;
  const dir = tempDir(t);
  const brave = join(dir, 'brave-browser');
  writeFileSync(brave, '');
  // Only the browser of the tests is ever started.
  watchBrowsers(t, undefined, chromePath);
  for (const [backends, deviceName] of [
    [['default'], 'this computer'], [['default', 'swiftshader'], undefined],
  ] as const) {
    const cfg = { ...DEFAULTS.local, chromePath: brave, backends: [...backends] };
    const driver = createLocalDriver(cfg, { profileRoot: join(dir, 'profiles'), launchTimeoutMs: 30_000 });
    cleanUp(t, () => driver.stop());
    await driver.start();
    const { targets } = await driver.scan();
    assert.deepEqual(targets.map(({ browser }) => browser.name), backends.map(() => 'Brave'));
    // With several of them, this would not tell one from the other.
    assert.equal((await driver.acquire('local:default')).deviceName, deviceName);
    await driver.stop();
  }
});

test('two backends give two targets with distinct cdpBase', async (t) => {
  const setup = localDriver(t, { backends: ['default', 'swiftshader'] });
  if (!setup) return;
  const { driver } = setup;
  await driver.start();
  const { devices, targets } = await driver.scan();
  assert.equal(devices.length, 1);
  assert.deepEqual(targets.map(({ id }) => id), ['local:default', 'local:swiftshader']);
  const bases = await Promise.all(targets.map(({ id }) => baseOf(driver, id)));
  assert.notEqual(bases[0], bases[1]);
  const usesSwiftShader = bases.map(async (base) => (
    (await ask<{ commandLine: string }>(base, 'SystemInfo.getInfo')).commandLine.includes('--use-angle=swiftshader')
  ));
  assert.deepEqual(await Promise.all(usesSwiftShader), [false, true]);
});

test('screenCapture and openUrl → unsupported_on_target', async (t) => {
  const setup = localDriver(t);
  if (!setup) return;
  const { driver } = setup;
  await driver.start();
  const handle = await driver.acquire('local:default');
  await assert.rejects(handle.screenCapture(), failsWith('unsupported_on_target', /local:default/));
  await assert.rejects(handle.openUrl('http://localhost/'), failsWith('unsupported_on_target', /local:default/));
  await handle.wake();
  assert.equal(await handle.isLocked(), false);
  assert.equal((await handle.deviceInfo()).arch, process.arch);
  await assert.rejects(driver.acquire('local:vulkan'), failsWith('target_not_found', /local:vulkan/));
});

test('stop kills every launched Chrome', async (t) => {
  const setup = localDriver(t, { backends: ['default', 'swiftshader'] });
  if (!setup) return;
  const { driver, profileRoot } = setup;
  await driver.start();
  const pids = [await pidOf(await baseOf(driver)), await pidOf(await baseOf(driver, 'local:swiftshader'))];
  assert.equal(readdirSync(profileRoot).length, 2);

  await driver.stop();
  assert.deepEqual(pids.map(isAlive), [false, false]);
  await profilesAreGone(profileRoot);
  assert.deepEqual(await driver.scan(), { devices: [], targets: [] });
  await profilesAreGone(profileRoot);
});

test('stop during the start leaves no browser', async (t) => {
  const setup = localDriver(t);
  if (!setup) return;
  const { driver, profileRoot } = setup;
  const start = driver.start();
  await driver.stop();
  await start;
  if (existsSync(profileRoot)) await profilesAreGone(profileRoot);
});

test('scan starts again a browser that has died, once', async (t) => {
  const setup = localDriver(t);
  if (!setup) return;
  const { driver, profileRoot } = setup;
  await driver.start();
  const handle = await driver.acquire('local:default');
  const before = await handle.cdpBase();
  const pid = await pidOf(before);
  await driver.scan();
  assert.equal(await pidOf(await handle.cdpBase()), pid, 'a browser that answers is kept');

  process.kill(pid, 'SIGKILL');
  assert.ok(await stopsWithin(pid, 5000));
  const [{ devices, targets }] = await Promise.all([driver.scan(), driver.scan()]);
  assert.equal(devices[0]?.state, 'ready');
  assert.equal(targets[0]?.id, 'local:default');
  assert.notEqual(await pidOf(await handle.cdpBase()), pid);

  await driver.stop();
  await profilesAreGone(profileRoot);
});

/**
 * A driver whose browser can be made silent. On a busy computer, Windows can leave the port of a process that has ended
 * open for a while, without any answer.
 */
async function silenceable(t: TestContext) {
  const setup = localDriver(t);
  if (!setup) return undefined;
  const { driver } = setup;
  let realPort = 0;
  let isSilent = false;
  const front = createServer((req, res) => {
    if (isSilent) return;
    request(`http://127.0.0.1:${realPort}`, 'GET', req.url ?? '', timeoutMs)
      .then(({ status, body }) => res.writeHead(status).end(body), () => res.destroy());
  });
  cleanUp(t, () => {
    front.close();
    front.closeAllConnections();
  });
  const port = await listenOnLocalhost(front, 0);
  const restore = replacePorts(t, (opened) => {
    if (Number.isNaN(opened)) throw new Error('not yet');
    realPort = opened;
    return port;
  });
  await driver.start();
  restore();
  const base = await baseOf(driver);
  assert.equal(base, `http://127.0.0.1:${port}`);
  return { driver, base, pid: await pidOf(`http://127.0.0.1:${realPort}`), silence: () => { isSilent = true; } };
}

test('a browser that has ended is started again, even if its port still takes connections', async (t) => {
  const setup = await silenceable(t);
  if (!setup) return;
  const { driver, base, pid, silence } = setup;
  process.kill(pid, 'SIGKILL');
  assert.ok(await stopsWithin(pid, 5000));
  silence();

  assert.equal((await driver.scan()).targets.length, 1);
  assert.notEqual(await baseOf(driver), base);
  assert.notEqual(await pidOf(await baseOf(driver)), pid);
});

test('a browser that ends while it is asked whether it runs is started again at once', async (t) => {
  const setup = await silenceable(t);
  if (!setup) return;
  const { driver, base, pid, silence } = setup;
  silence();
  const scan = driver.scan();
  await sleep(200);
  process.kill(pid, 'SIGKILL');

  assert.equal((await scan).targets.length, 1);
  assert.notEqual(await baseOf(driver), base);
});

test('a browser started by a program that has ended is kept, and stopped with the others', async (t) => {
  const setup = localDriver(t);
  if (!setup) return;
  const { started } = useLauncher(t);
  const { driver, profileRoot } = setup;
  await driver.start();
  const base = await baseOf(driver);
  for (let i = 0; i < 3; i++) await driver.scan();
  assert.equal(await baseOf(driver), base);
  assert.deepEqual(started(), [await pidOf(base)]);

  process.kill(started()[0]!, 'SIGKILL');
  assert.ok(await stopsWithin(started()[0]!, 5000));
  assert.equal((await driver.scan()).targets.length, 1);
  assert.deepEqual(started().slice(1), [await pidOf(await baseOf(driver))]);

  await driver.stop();
  assert.equal(started().length, 2);
  // The system can take a moment to forget a process that has ended, when its parent has ended too.
  for (const pid of started()) assert.ok(await stopsWithin(pid, 5000));
  await profilesAreGone(profileRoot);
});

test('stop also closes a browser that has opened its port long after its launch was given up', async (t) => {
  const setup = localDriver(t);
  if (!setup) return;
  const { driver, cfg, profileRoot } = setup;
  cfg.chromePath = join(tempDir(t), 'missing.exe');
  await driver.start();
  const late = await fakeOrphan(t, (_method, pid) => ({ result: { processInfo: [{ type: 'browser', id: pid }] } }));
  mkdirSync(profileRoot, { recursive: true });
  renameSync(join(late.profileRoot, 'cdphone-chrome-fake'), join(profileRoot, 'cdphone-chrome-late'));
  await driver.stop();
  assert.ok(await stopsWithin(late.pid, 5000), 'the browser still runs');
  assert.deepEqual(readdirSync(profileRoot), []);
});

test('stop waits until nothing is left of a launch that has failed', async (t) => {
  const setup = localDriver(t, { launchTimeoutMs: 1000 });
  if (!setup) return;
  const { driver, profileRoot } = setup;
  const programs = watchBrowsers(t, 'setInterval(() => {}, 1000)');
  await driver.start();
  assert.equal((await driver.scan()).devices[0]?.error?.code, 'timeout');
  assert.equal(readdirSync(profileRoot).length, 1);
  await driver.stop();
  assert.deepEqual(programs().map(hasEnded), [true]);
  assert.deepEqual(readdirSync(profileRoot), []);
});

test('stop waits for the end of a browser whose program has failed', async (t) => {
  const setup = localDriver(t);
  if (!setup) return;
  const { driver, profileRoot } = setup;
  const { started } = useLauncher(t, { givesOutput: false, exitCode: 3 });
  await driver.start();
  await driver.stop();
  assert.equal(started().length, 1);
  // Almost at once: left alone, this browser would end a little later in any case, as long as this process runs.
  assert.ok(await stopsWithin(started()[0]!, 200));
  assert.deepEqual(readdirSync(profileRoot), []);
});

test('a browser that cannot start is reported, then tried again after 30 seconds', async (t) => {
  const setup = localDriver(t);
  if (!setup) return;
  const { driver, cfg } = setup;
  const { chromePath } = cfg;
  cfg.chromePath = join(tempDir(t), 'missing.exe');
  await driver.start();
  const { devices: [status], targets } = await driver.scan();
  assert.deepEqual(targets, []);
  assert.equal(status?.state, 'unavailable');
  assert.equal(status?.error?.code, 'chrome_not_found');
  assert.equal(status?.hint, status?.error?.hint);
  await assert.rejects(driver.acquire('local:default'), failsWith('chrome_not_found', /missing\.exe/));

  cfg.chromePath = chromePath;
  assert.equal((await driver.scan()).devices[0]?.state, 'unavailable');
  // The clock goes on: a launch would otherwise never reach its time limit.
  const { now } = performance;
  const clock = t.mock.method(performance, 'now', () => now.call(performance) + 30_000);
  const later = await driver.scan();
  clock.mock.restore();
  assert.equal(later.devices[0]?.state, 'ready');
  assert.equal(later.devices[0]?.error, undefined);
});

test('a browser that has used the time of its launch to open its port still has some to answer', async (t) => {
  const setup = localDriver(t, { launchTimeoutMs: 1000 });
  if (!setup) return;
  const { driver } = setup;
  watchBrowsers(t, 'setInterval(() => {}, 1000)');
  const slow = createServer((_req, res) => {
    setTimeout(() => res.end(JSON.stringify({ Browser: 'Chrome/120.0.6099.43' })), 1500);
  });
  cleanUp(t, () => {
    slow.close();
    slow.closeAllConnections();
  });
  const port = await listenOnLocalhost(slow, 0);
  replacePorts(t, () => port);
  await driver.start();
  assert.equal((await driver.scan()).targets[0]?.browser.version, '120.0.6099.43');
});

test('a browser that opens its port and never answers is given up soon after the time of its launch', async (t) => {
  const setup = localDriver(t, { launchTimeoutMs: 5000 });
  if (!setup) return;
  const { driver, profileRoot } = setup;
  const silent = createServer(() => {});
  const close = () => {
    silent.close();
    silent.closeAllConnections();
  };
  cleanUp(t, close);
  const port = await listenOnLocalhost(silent, 0);

  // The browser seems to take 2 seconds to open its port, where it then never answers.
  const opensAt = performance.now() + 2000;
  const restore = replacePorts(t, () => {
    if (performance.now() < opensAt) throw new Error('not yet');
    return port;
  });

  const startedAt = performance.now();
  await driver.start();
  const elapsedMs = performance.now() - startedAt;
  const { devices: [status] } = await driver.scan();
  assert.equal(status?.error?.code, 'timeout');
  assert.match(status?.error?.message ?? '', /opened its debugging port, but did not answer in time$/);
  assert.match(status?.hint ?? '', /This computer may be too busy/);
  // The browser is ended afterwards: with a port that does not answer, this takes 10 more seconds.
  assert.ok(elapsedMs < 10_000, `${elapsedMs} ms`);
  close();
  // The real port tells whether the browser still runs.
  restore();
  await profilesAreGone(profileRoot);
});

test('start keeps the browsers that a scan has launched before it', async (t) => {
  const setup = localDriver(t);
  if (!setup) return;
  const { driver } = setup;
  await driver.scan();
  const base = await baseOf(driver);
  const pid = await pidOf(base);
  await driver.start();
  await sleep(500);
  assert.ok(isAlive(pid), 'the driver closed its own browser');
  assert.equal(await baseOf(driver), base);
});

test('start closes the browser of a driver that was killed, and keeps its own', async (t) => {
  const chromePath = chromeOrSkip(t);
  if (!chromePath) return;
  const profileRoot = tempDir(t);
  const forgotten = await launchChrome({
    chromePath, headless: true, backend: 'default', timeoutMs: 30_000, profileRoot,
  });
  cleanUp(t, () => forgotten.kill());
  const setup = localDriver(t, { profileRoot });
  if (!setup) return;
  const { driver } = setup;
  await driver.start();
  const pid = await pidOf(await baseOf(driver));
  assert.ok(await stopsWithin(forgotten.pid, timeoutMs));
  await driver.start();
  await driver.scan();
  assert.equal(await pidOf(await baseOf(driver)), pid);
});

test('start does not wait for an orphan browser that is frozen, stop does', async (t) => {
  const asked: string[] = [];
  let answer = () => {};
  const answered = new Promise<void>((resolve) => { answer = resolve; });
  const { pid, profileRoot } = await fakeOrphan(t, async (method, browserPid) => {
    asked.push(method);
    await answered;
    return { result: { processInfo: [{ type: 'browser', id: browserPid }] } };
  });
  // Longer than a launch can take.
  const setup = localDriver(t, { profileRoot, sweepTimeoutMs: 60_000 });
  if (!setup) return;
  cleanUp(t, () => answer());
  const { driver } = setup;
  await driver.start();
  // The sweep asks another question once it gives up on this one.
  assert.ok(!asked.includes('Browser.close'), 'the start waited for the sweep');
  assert.equal((await driver.scan()).targets.length, 1);
  assert.ok(isAlive(pid));

  let stopped = false;
  const stop = driver.stop().then(() => { stopped = true; });
  // A busy Windows PC is slow to release the files of a browser.
  await until(() => readdirSync(profileRoot).length <= 1, 'the profile of the driver is removed');
  await sleep(100);
  assert.ok(!stopped, 'stop did not wait for the sweep');

  answer();
  await stop;
  assert.ok(await stopsWithin(pid, 1000));
  await profilesAreGone(profileRoot);
});
