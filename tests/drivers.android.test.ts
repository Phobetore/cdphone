import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Adb, type Exec } from '../src/adb/adb.js';
import { listTargets } from '../src/cdp/http.js';
import { ToolError, type ErrorCode } from '../src/core/errors.js';
import { quoteForPosix } from '../src/core/shell.js';
import { createAndroidDriver, giveBackPhones, onlyInFront } from '../src/drivers/android.js';
import { giveBackCommand, keepOnCommand } from '../src/drivers/screens.js';
import { nameBehind } from '../src/drivers/sockets.js';
import type { Driver } from '../src/drivers/types.js';
import { sharedChrome } from './helpers/chrome.js';
import { failsWith } from './helpers/errors.js';
import { adbFixture, FakeAdb, fakeAdbServer, slowAdb, type FakePhone } from './helpers/fake-adb.js';
import { serve } from './helpers/page.js';

const SERIAL = 'R5CT1234';
/** Windows often has none. */
const hasShell = spawnSync('sh', ['-c', 'echo ok | grep ok']).status === 0;
const WIFI = '192.168.1.20:5555';
const CHROME = 'chrome_devtools_remote';
const DUMPSYS = 'dumpsys window';
const LOCK_CHECK = `${DUMPSYS} && echo cdphone-end`;
const STAY_ON = 'global stay_on_while_plugged_in';
const MINUTE_MS = 60_000;

type Saved = Record<string, string>;

/** A driver on a fake adb, with a clock that the test moves and settings that outlive the driver. */
function setUp(
  phones: Record<string, Partial<FakePhone>>,
  opts: {
    reversePorts?: number[]; saved?: Saved; forwards?: Record<string, number>; reverses?: Record<string, number>;
  } = {},
) {
  const fake = new FakeAdb(phones);
  const clock = { ms: 0 };
  const store = {
    saved: opts.saved ?? {}, names: {} as Saved, forwards: opts.forwards ?? {}, reverses: opts.reverses ?? {},
  };
  const records = {
    savedSettings: {
      read: async () => ({ ...store.saved }),
      write: async (values: Saved) => { store.saved = values; },
    },
    savedNames: {
      read: async () => ({ ...store.names }),
      write: async (names: Saved) => { store.names = names; },
    },
    savedForwards: {
      read: async () => ({ ...store.forwards }),
      write: async (ports: Record<string, number>) => { store.forwards = ports; },
    },
    savedReverses: {
      read: async () => ({ ...store.reverses }),
      write: async (ports: Record<string, number>) => { store.reverses = ports; },
    },
  };
  const lines: string[] = [];
  const log = (line: string) => { lines.push(line); };
  const newDriver = (exec = fake.exec, adb = new Adb(exec, 5000)) => createAndroidDriver({
    adb, reversePorts: opts.reversePorts ?? [4780], ...records, now: () => clock.ms, log,
  });
  /** What "cdphone down" does without a service. */
  const giveBack = (exec = fake.exec) => giveBackPhones({ adb: new Adb(exec, 5000), ...records });
  return { fake, clock, store, lines, newDriver, giveBack, driver: newDriver() };
}

/** Scans until every phone has been looked at to the end. */
async function scanToTheEnd(driver: Driver) {
  for (;;) {
    const result = await driver.scan();
    if (!result.devices.some(({ error }) => error?.code === 'timeout')) return result;
  }
}

/** Uses these phones as a command does, until the function that it gives is called. */
async function use(driver: Driver, ...serials: string[]): Promise<() => void> {
  const ends = serials.map((serial) => driver.use!(serial));
  // Also waits for what the use has changed.
  await driver.scan();
  return () => { for (const end of ends) end(); };
}

/** A phone with too much to do does not say what its settings are. */
function phoneIsBusy({ phones }: FakeAdb, isBusy: boolean): void {
  phones[SERIAL]!.shell = isBusy ? { 'settings get secure android_id': '' } : {};
}

/** The port of something that answers /json/version like a browser of a phone. */
async function versionPort(t: TestContext, version: Record<string, string>): Promise<number> {
  const answer = JSON.stringify({ Browser: 'Chrome/120.0.6099.43', ...version });
  return Number(new URL(await serve(t, { '/json/version': answer })).port);
}

const offline = (e: ToolError) => failsWith('device_offline')(e) && e.retryable;

/** The error for a phone that the last scan did not find. Those of these tests have the same name. */
const unplugged = (serial: string, name = serial === SERIAL ? 'SM-S901U' : `SM-S901U \\(${serial}\\)`) => (
  e: ToolError,
) => {
  failsWith('device_offline', new RegExp(`^The phone ${name} is no longer connected$`))(e);
  assert.equal(e.target, serial);
  assert.match(e.hint, /^Unplug the phone and plug it back in/);
  return e.retryable;
};

/** The error for a phone that is plugged in, as long as nothing is known of it but its name. */
const notAnswering = (name: string) => (e: ToolError) => {
  failsWith('timeout')(e);
  assert.equal(e.message, `The phone ${name} has not answered yet`);
  assert.match(e.hint, /^Wait a few seconds, then run the command again\./);
  return e.retryable;
};

test('a ready device with a chrome socket yields target SERIAL:chrome with its version', async (t) => {
  const chrome = await sharedChrome(t);
  if (!chrome) return;
  const { driver } = setUp({ [SERIAL]: { sockets: { [CHROME]: chrome.port } } });
  await driver.start();
  const { devices, targets } = await driver.scan();

  assert.deepEqual(devices, [{ serial: SERIAL, label: 'SM-S901U', driver: 'android', state: 'ready' }]);
  assert.equal(targets.length, 1);
  const [target] = targets;
  assert.match(target?.browser.version ?? '', /^\d+\.\d+\.\d+\.\d+$/);
  assert.deepEqual(target, {
    id: `${SERIAL}:chrome`,
    driver: 'android',
    serial: SERIAL,
    browser: { slug: 'chrome', name: 'Chrome', version: target?.browser.version, package: 'com.android.chrome' },
    capabilities: { cdp: true, eval: true, screenshot: ['page', 'screen'], touch: 'real' },
  });

  const handle = await driver.acquire(`${SERIAL}:chrome`);
  assert.deepEqual(handle.descriptor, target);
  assert.ok((await listTargets(await handle.cdpBase(), 10_000)).length > 0);
});

test('Firefox is told next to the browsers that can be driven, and looked for once for each connection', async (t) => {
  const nothing = () => {};
  const { driver, fake } = setUp({
    [SERIAL]: { sockets: { [CHROME]: await versionPort(t, {}) }, browsers: { 'org.mozilla.firefox': nothing } },
    // Another application of the same maker, then an Android that does not know the command.
    [WIFI]: { browsers: { 'org.mozilla.thunderbird': nothing } },
    R6: { shell: { 'cmd package list packages -e org.mozilla': new Error('cmd: inaccessible or not found') } },
  });
  await driver.start();
  const { devices, targets } = await scanToTheEnd(driver);
  assert.deepEqual(devices.map(({ otherBrowsers }) => otherBrowsers), [['Firefox'], undefined, undefined]);
  assert.deepEqual(devices.map(({ state }) => state), ['ready', 'no_browser', 'no_browser']);
  assert.deepEqual(targets.map(({ id }) => id), [`${SERIAL}:chrome`]);
  await scanToTheEnd(driver);
  assert.equal(fake.received(`${SERIAL} shell cmd package list`).length, 1);
  // Another emulator can come back with the same serial number.
  const phone = fake.phones[SERIAL]!;
  fake.unplug(SERIAL);
  await scanToTheEnd(driver);
  phone.browsers = {};
  fake.replug(SERIAL);
  const { devices: next } = await scanToTheEnd(driver);
  assert.equal(next.find(({ serial }) => serial === SERIAL)?.otherBrowsers, undefined);
  await driver.stop();
});

test('what is behind a socket has a name without any driver, through a port that is closed at once', async (t) => {
  const brave = await versionPort(t, { 'Android-Package': 'com.brave.browser' });
  const fake = new FakeAdb({ [SERIAL]: {
    sockets: { [CHROME]: brave, webview_devtools_remote_18279: await versionPort(t, {}), webview_devtools_remote_1: 1 },
    shell: { 'cat /proc/18279/cmdline': 'com.example.shop\0' },
  } });
  const adb = new Adb(fake.exec, 5000);
  assert.equal(await nameBehind(adb, SERIAL, CHROME), 'Brave');
  assert.equal(await nameBehind(adb, SERIAL, 'webview_devtools_remote_18279'), 'WebView of com.example.shop');
  assert.equal(await nameBehind(adb, SERIAL, 'webview_devtools_remote_1'), 'a WebView that does not answer');
  assert.deepEqual([...fake.forwards], []);
  fake.unplug(SERIAL);
  assert.equal(await nameBehind(adb, SERIAL, CHROME), 'a browser that does not answer');
});

test('a webview socket yields SERIAL:webview:<package> read from /proc/<pid>/cmdline', async (t) => {
  const chrome = await sharedChrome(t);
  if (!chrome) return;
  const { driver } = setUp({
    [SERIAL]: {
      sockets: { webview_devtools_remote_18279: chrome.port },
      shell: { 'cat /proc/18279/cmdline': 'com.example.shop:web\0\0\0\0' },
    },
  });
  const { targets: [target] } = await driver.scan();
  assert.equal(target?.id, `${SERIAL}:webview:com.example.shop`);
  assert.deepEqual([target?.browser.slug, target?.browser.package, target?.browser.name],
    ['webview:com.example.shop', 'com.example.shop', 'WebView']);
});

test('the package that the browser gives comes first, and names the target', async (t) => {
  const brave = await versionPort(t, { 'Android-Package': 'com.brave.browser' });
  const other = await versionPort(t, { 'Android-Package': 'org.example.browser', Browser: 'Example/7.1' });
  const samsung = await versionPort(t, { 'Android-Package': 'com.sec.android.app.sbrowser' });
  const { driver } = setUp({
    [SERIAL]: { sockets: { [CHROME]: brave, [`${CHROME}_4100`]: other, Terrace_devtools_remote: samsung } },
  });
  const { targets } = await driver.scan();
  assert.deepEqual(targets.map(({ id, browser }) => [id, browser.name, browser.version]), [
    [`${SERIAL}:brave`, 'Brave', '120.0.6099.43'],
    [`${SERIAL}:org.example.browser`, 'Example', '7.1'],
    [`${SERIAL}:samsung`, 'Samsung Internet', '120.0.6099.43'],
  ]);
});

test('two sockets of the same application have different ids', async (t) => {
  const shop = { 'Android-Package': 'com.example.shop' };
  const { driver } = setUp({
    [SERIAL]: {
      sockets: {
        webview_devtools_remote_100: await versionPort(t, shop),
        webview_devtools_remote_200: await versionPort(t, shop),
      },
    },
  });
  const { targets } = await driver.scan();
  assert.equal(new Set(targets.map(({ id }) => id)).size, 2);
  const bases = await Promise.all(targets.map(async ({ id }) => (await driver.acquire(id)).cdpBase()));
  assert.equal(new Set(bases).size, 2);
});

test('a package name from the phone cannot add a command to a shell line', async (t) => {
  const port = await versionPort(t, { 'Android-Package': 'com.example; reboot' });
  const { fake, driver } = setUp({ [SERIAL]: { sockets: { [CHROME]: port } } });
  const { targets: [target] } = await driver.scan();
  await (await driver.acquire(target?.id ?? '')).openUrl('http://localhost/');
  assert.deepEqual(fake.received('reboot'), []);
});

test('unauthorized device → status unauthorized with a hint, no target', async () => {
  const { fake, driver } = setUp({ [SERIAL]: { state: 'unauthorized', sockets: { [CHROME]: 1 } } });
  const { devices, targets } = await driver.scan();
  assert.deepEqual(targets, []);
  assert.deepEqual(devices.map(({ serial, label, state }) => [serial, label, state]),
    [[SERIAL, SERIAL, 'unauthorized']]);
  assert.match(devices[0]?.hint ?? '', /accept the USB debugging request/);
  assert.deepEqual(fake.received(SERIAL), [], 'nothing is sent to a phone that refuses everything');
});

test('every other state of adb gives a status and advice', async () => {
  const { driver } = setUp({
    A: { state: 'offline' },
    B: { state: 'authorizing' },
    C: { state: 'no permissions (user in plugdev group; are your udev rules wrong?); see [http://x]' },
    D: { state: 'recovery' },
  });
  const { devices, targets } = await driver.scan();
  assert.deepEqual(targets, []);
  assert.deepEqual(devices.map(({ state }) => state), ['offline', 'offline', 'unauthorized', 'offline']);
  for (const [index, advice] of [/plug it back in/, /still connecting/, /udev/, /"recovery"/].entries()) {
    assert.match(devices[index]?.hint ?? '', advice);
  }
});

test('locked device → status locked, no target', async () => {
  const { fake, clock, driver } = setUp({ [SERIAL]: { locked: true, sockets: { [CHROME]: 1 } } });
  const { devices, targets } = await driver.scan();
  assert.deepEqual(targets, []);
  assert.equal(devices[0]?.state, 'locked');
  assert.match(devices[0]?.hint ?? '', /Unlock the phone once/);

  fake.phones[SERIAL]!.locked = false;
  fake.phones[SERIAL]!.sockets = {};
  clock.ms += 10_000;
  assert.equal((await driver.scan()).devices[0]?.state, 'no_browser');
});

test('a target of a locked phone cannot be acquired → device_locked', async (t) => {
  const port = await versionPort(t, {});
  const { fake, clock, driver } = setUp({ [SERIAL]: { locked: true, sockets: { [CHROME]: port } } });
  const isLocked = (e: unknown) => failsWith('device_locked', /^The phone SM-S901U is locked$/)(e)
    && /Unlock the phone once, then wait 10 seconds/.test((e as ToolError).hint) && (e as ToolError).target === SERIAL;
  const scanAfterChange = (locked: boolean) => {
    fake.phones[SERIAL]!.locked = locked;
    clock.ms += 10_000;
    return driver.scan();
  };
  await driver.scan();
  await assert.rejects(driver.acquire(`${SERIAL}:chrome`), isLocked);

  await scanAfterChange(false);
  const handle = await driver.acquire(`${SERIAL}:chrome`);
  assert.equal(await handle.cdpBase(), `http://127.0.0.1:${port}`);
  await scanAfterChange(true);
  await assert.rejects(driver.acquire(`${SERIAL}:chrome`), isLocked);
  await assert.rejects(handle.cdpBase(), isLocked);
  await scanAfterChange(false);
  assert.equal(await handle.cdpBase(), `http://127.0.0.1:${port}`);

  fake.unplug(SERIAL);
  await driver.scan();
  await assert.rejects(driver.acquire(`${SERIAL}:chrome`), offline);
});

test('a phone that has not said whether it is locked has no target until it does', async (t) => {
  const port = await versionPort(t, {});
  const locked = adbFixture('dumpsys-window-locked.txt');
  const answers: Record<string, string | Error>[] = [
    { [DUMPSYS]: new Error('cmd: Failure calling service window: Broken pipe') },
    // While the phone is starting, dumpsys only says on the error output that the service does not exist.
    { [DUMPSYS]: '' },
    { [DUMPSYS]: "*** SERVICE 'window' DUMP TIMEOUT (10000ms) EXPIRED ***\n" },
    // adb ends without an error when the phone is lost in the middle of a command.
    { [LOCK_CHECK]: '' },
    { [LOCK_CHECK]: locked.slice(0, locked.indexOf('mDreamingLockscreen')) },
  ];
  for (const shell of answers) {
    const { fake, clock, driver } = setUp({ [SERIAL]: { locked: true, sockets: { [CHROME]: port }, shell } });
    for (let pass = 1; pass <= 4; pass++) {
      const { devices: [status], targets } = await driver.scan();
      assert.deepEqual(targets, [], `${Object.keys(shell)}, pass ${pass}`);
      assert.equal(status?.state, 'unavailable');
      assert.match(status?.hint ?? '', /^Wait a few seconds/);
      assert.equal(fake.received(DUMPSYS).length, pass, 'the next scan asks again');
      clock.ms += 2000;
    }
    fake.phones[SERIAL]!.shell = {};
    assert.equal((await driver.scan()).devices[0]?.state, 'locked');
  }
});

const TIMED_OUT = new ToolError('timeout', 'adb did not finish within 5000 ms');

test('a phone that was ready keeps its targets until three looks in a row have failed', async (t) => {
  const port = await versionPort(t, {});
  for (const [command, answer, problem] of [
    [DUMPSYS, new Error('cmd: Failure calling service window: Broken pipe'), /Broken pipe/],
    [DUMPSYS, "*** SERVICE 'window' DUMP TIMEOUT (10000ms) EXPIRED ***\n", /did not say whether it is locked/],
    [DUMPSYS, TIMED_OUT, /did not finish/],
    ['cat /proc/net/unix', new Error('cat: /proc/net/unix: Permission denied'), /Permission denied/],
    ['reverse --list', TIMED_OUT, /did not finish/],
  ] as const) {
    let isFailing = false;
    const { fake, clock, newDriver } = setUp({ [SERIAL]: { sockets: { [CHROME]: port } } });
    const driver = newDriver(async (args, opts) => {
      const result = await fake.exec(args, opts);
      if (!isFailing || !args.join(' ').includes(command)) return result;
      if (answer === TIMED_OUT) throw answer;
      return answer instanceof Error
        ? { code: 1, stdout: Buffer.alloc(0), stderr: answer.message }
        : { code: 0, stdout: Buffer.from(`${answer}cdphone-end`), stderr: '' };
    });
    const healthy = await driver.scan();
    assert.equal(healthy.targets.length, 1);
    const handle = await driver.acquire(`${SERIAL}:chrome`);
    clock.ms += 10_000;
    // The second time, the failures of the first one no longer count.
    for (let round = 1; round <= 2; round++) {
      isFailing = true;
      for (let pass = 1; pass <= 2; pass++) {
        const { devices: [status], targets } = await driver.scan();
        assert.deepEqual([status?.state, targets], ['ready', healthy.targets], `${command}, pass ${pass}`);
        assert.match(status?.hint ?? '', problem);
        assert.equal(status?.error, undefined);
        await handle.cdpBase();
        clock.ms += 2000;
      }
      if (round === 1) {
        isFailing = false;
        assert.deepEqual(await driver.scan(), healthy);
        clock.ms += 10_000;
      }
    }
    const { devices: [status], targets } = await driver.scan();
    assert.deepEqual([status?.state, targets], ['unavailable', []], command);
    assert.match(status?.error?.message ?? '', problem);

    isFailing = false;
    clock.ms += 10_000;
    assert.deepEqual(await driver.scan(), healthy);
  }
});

test('what adb says of a phone that was ready counts at once, and so does its lock screen', async (t) => {
  const port = await versionPort(t, {});
  for (const [message, state] of [
    ['adb: device unauthorized.', 'unauthorized'],
    ['adb: device offline', 'offline'],
    [`adb: device '${SERIAL}' not found`, 'offline'],
  ] as const) {
    const { fake, driver } = setUp({ [SERIAL]: { sockets: { [CHROME]: port } } });
    await driver.scan();
    fake.phones[SERIAL]!.shell['cat /proc/net/unix'] = new Error(message);
    const { devices: [status], targets } = await driver.scan();
    assert.deepEqual([status?.state, targets], [state, []], message);
  }

  const { fake, clock, driver } = setUp({ [SERIAL]: { sockets: { [CHROME]: port } } });
  await driver.scan();
  clock.ms += 10_000;
  fake.phones[SERIAL]!.shell[DUMPSYS] = '';
  assert.equal((await driver.scan()).devices[0]?.state, 'ready');
  fake.phones[SERIAL]!.shell = {};
  fake.phones[SERIAL]!.locked = true;
  assert.equal((await driver.scan()).devices[0]?.state, 'locked');
});

const BRAVE = 'com.brave.browser';
const CHROME_APP = 'com.android.chrome';
const starts = (fake: FakeAdb) => fake.received('am start').map((command) => command.replace(/^\S+ shell /, ''));

test('openBrowser opens the usual browser of the phone if it can be driven, or else the first that can', async () => {
  const nothing = () => {};
  const both = { [CHROME_APP]: nothing, [BRAVE]: nothing };
  for (const [what, phone, slug, expected] of [
    ['the usual one', { browsers: both, defaultBrowser: BRAVE }, undefined, [BRAVE, 'brave', 'Brave']],
    ['none is the usual one', { browsers: both }, undefined, [CHROME_APP, 'chrome', 'Chrome']],
    ['the usual one is of another family', { browsers: both, defaultBrowser: 'org.mozilla.firefox' }, undefined,
      [CHROME_APP, 'chrome', 'Chrome']],
    ['Chrome is disabled', { browsers: { [BRAVE]: nothing } }, undefined, [BRAVE, 'brave', 'Brave']],
    ['one is asked for', { browsers: both, defaultBrowser: BRAVE }, 'chrome', [CHROME_APP, 'chrome', 'Chrome']],
    ['an unknown one is asked for', { browsers: { 'org.example.web': nothing } }, 'org.example.web',
      ['org.example.web', 'org.example.web', 'org.example.web']],
    // It resolves the links of the user, but its icon is hidden.
    ['the usual one cannot be opened', { browsers: { [CHROME_APP]: nothing }, defaultBrowser: BRAVE }, undefined,
      [CHROME_APP, 'chrome', 'Chrome']],
  ] as const) {
    const { fake, driver } = setUp({ [SERIAL]: phone });
    await driver.scan();
    const [app, id, name] = expected;
    assert.deepEqual(await driver.openBrowser!(SERIAL, slug), { id: `${SERIAL}:${id}`, name }, what);
    assert.deepEqual([fake.phones[SERIAL]!.front, starts(fake)], [
      app, [`am start -W -n '${app}/com.google.android.apps.chrome.Main' 2>&1 || true`],
    ], what);
    assert.ok(fake.commands.indexOf(`${SERIAL} shell input keyevent KEYCODE_WAKEUP`) < fake.commands.length - 1);
  }
});

test('openBrowser says what to install or to enable when there is nothing to open', async () => {
  const properties = { 'ro.product.model': 'Pixel 8' };
  const gone = new Error('cmd: Can\'t find service: package');
  const usual = 'cmd package resolve-activity --brief -a android.intent.action.VIEW -d https://example.com';
  for (const [phone, slug, message, hint] of [
    [{ properties }, undefined, /^No browser that cdphone can use is installed and enabled on Pixel 8$/,
      /^Install Chrome, Brave, /],
    [{ properties }, 'brave', /^Brave is not installed on Pixel 8, or it is disabled$/, /^Install Brave /],
    [{ properties, shell: { [usual]: gone } }, undefined, /^No browser/, /open it by hand/],
  ] as const) {
    const { fake, driver } = setUp({ [SERIAL]: phone });
    await driver.scan();
    await assert.rejects(driver.openBrowser!(SERIAL, slug), (e: ToolError) => {
      assert.match(e.hint, hint);
      return failsWith('browser_not_running', message)(e);
    });
    assert.deepEqual(starts(fake), []);
  }

  const { fake, driver } = setUp({ [SERIAL]: { browsers: { [BRAVE]: () => {} } } });
  // Nothing is known of it yet, not even its name.
  await assert.rejects(driver.openBrowser!(SERIAL), unplugged(SERIAL, SERIAL));
  await driver.scan();
  const command = `am start -W -n '${BRAVE}/com.google.android.apps.chrome.Main' 2>&1 || true`;
  fake.phones[SERIAL]!.shell[command] = 'Starting: Intent\nError: Activity not started, unknown error code 102\n';
  const refusal = failsWith('browser_not_running', /^Brave did not open on .*code 102/);
  await assert.rejects(driver.openBrowser!(SERIAL), refusal);
  fake.unplug(SERIAL);
  await driver.scan();
  await assert.rejects(driver.openBrowser!(SERIAL), unplugged(SERIAL));
});

test('a browser that takes longer to be displayed than a command of adb goes on opening', async () => {
  const { fake, newDriver } = setUp({ [SERIAL]: { browsers: { [BRAVE]: () => {} } } });
  const driver = newDriver(async (args, opts) => {
    const result = await fake.exec(args, opts);
    if (args.join(' ').includes('am start -W')) throw TIMED_OUT;
    return result;
  });
  await driver.scan();
  assert.equal((await driver.openBrowser!(SERIAL)).name, 'Brave');
});

test('a browser that was frozen is asked again as soon as it was opened', async (t) => {
  let isFrozen = true;
  const base = await serve(t, { '/json/version': (_req, res) => {
    if (isFrozen) res.destroy();
    else res.end(JSON.stringify({ Browser: 'Chrome/120.0.6099.43', 'Android-Package': BRAVE }));
  } });
  const { driver } = setUp({ [SERIAL]: {
    sockets: { [CHROME]: Number(new URL(base).port) }, browsers: { [BRAVE]: () => { isFrozen = false; } },
  } });
  assert.equal((await driver.scan()).devices[0]?.state, 'no_browser');
  const { id } = await driver.openBrowser!(SERIAL);
  assert.deepEqual((await driver.scan()).targets.map((target) => target.id), [id]);
});

test('an application is brought to the front as its icon does, without opening anything in it', async (t) => {
  const app = 'com.example.shop';
  const [brave, webView] = [await versionPort(t, { 'Android-Package': BRAVE }), await versionPort(t, {})];
  const { fake, driver } = setUp({ [SERIAL]: {
    sockets: { [CHROME]: brave, webview_devtools_remote_7: webView },
    shell: { 'cat /proc/7/cmdline': `${app}\0` },
    browsers: { [BRAVE]: () => {}, [app]: () => {} },
  } });
  const { targets } = await driver.scan();
  assert.equal(targets.length, 2);
  for (const { id, browser } of targets) {
    const handle = await driver.acquire(id);
    for (let i = 0; i < 2; i++) await handle.bringToFront!();
    assert.equal(fake.phones[SERIAL]!.front, browser.package);
  }
  const command = 'am start -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -n';
  assert.deepEqual([...new Set(starts(fake))].sort(), [BRAVE, app].map((pkg) => (
    `${command} '${pkg}/com.google.android.apps.chrome.Main' 2>&1 || true`
  )));
  assert.equal(fake.received('resolve-activity').length, 2, 'asked for once for each application');

  // An application can have no icon.
  const other = setUp({ [SERIAL]: { sockets: { [CHROME]: await versionPort(t, {}) } } });
  await other.driver.scan();
  await assert.rejects((await other.driver.acquire(`${SERIAL}:chrome`)).bringToFront!(), /has no icon to open it with/);
});

test('an application is in front when Android shows it, alone or not, and nothing is made up otherwise', async (t) => {
  const app = 'com.example.shop';
  const [brave, webView] = [await versionPort(t, { 'Android-Package': BRAVE }), await versionPort(t, {})];
  const { fake, driver } = setUp({ [SERIAL]: {
    sockets: { [CHROME]: brave, webview_devtools_remote_7: webView },
    shell: { 'cat /proc/7/cmdline': `${app}\0` },
  } });
  await driver.scan();
  const phone = fake.phones[SERIAL]!;
  const handles = await Promise.all([`${SERIAL}:brave`, `${SERIAL}:webview:${app}`].map((id) => driver.acquire(id)));
  const ask = () => Promise.all(handles.map((handle) => handle.isInFront!()));
  for (const [seen, locked, expected] of [
    [undefined, false, [undefined, undefined]],
    [[BRAVE], false, [true, false]],
    [['com.android.launcher3'], false, [false, false]],
    [[app, BRAVE], false, [true, true]],
    [[app, BRAVE], true, [false, false]],
  ] as const) {
    Object.assign(phone, { seen, locked });
    assert.deepEqual(await ask(), expected, `${seen}, ${locked}`);
  }
  phone.state = 'offline';
  await assert.rejects(ask(), failsWith('device_offline'));
});

test('no devtools socket → status no_browser, which says whether there is a browser to open', async () => {
  const nothing = () => {};
  const { driver, fake } = setUp({
    [SERIAL]: { browsers: { 'com.brave.browser': nothing } },
    [WIFI]: { browsers: { 'org.mozilla.firefox': nothing } },
    R6: { shell: { 'cmd package list packages -e': new Error('cmd: inaccessible or not found') } },
  });
  const look = async () => {
    const { devices, targets } = await scanToTheEnd(driver);
    assert.deepEqual([targets, devices.map(({ state }) => state)], [[], Array(3).fill('no_browser')]);
    return devices.map(({ hint = '', error }) => [/"cdphone open <url>", which also opens/.test(hint), error?.message]);
  };
  const none = [false, `No browser that cdphone can use is installed and enabled on SM-S901U (${WIFI})`];
  assert.deepEqual(await look(), [[true, undefined], none, [true, undefined]]);
  // The user has followed the advice.
  fake.phones[WIFI]!.browsers['com.android.chrome'] = nothing;
  assert.deepEqual(await look(), Array(3).fill([true, undefined]));
});

test('a phone is left as it is until it is used, then stays on, and has its setting back after stop', async (t) => {
  const port = await versionPort(t, {});
  const { fake, store, driver } = setUp(
    { [SERIAL]: { stayOn: '5', sockets: { [CHROME]: port } } },
    { reversePorts: [4780, 5173] },
  );
  await driver.start();
  assert.deepEqual(fake.commands, []);
  await driver.scan();
  await driver.scan();
  assert.deepEqual([...fake.reverses].sort(), [`${SERIAL} tcp:4780 tcp:4780`, `${SERIAL} tcp:5173 tcp:5173`]);
  assert.deepEqual([...fake.forwards], [`${SERIAL} tcp:${port} localabstract:${CHROME}`]);
  assert.deepEqual([fake.received('settings'), store.saved], [[], {}], 'a phone that is only there is left as it is');

  await use(driver, SERIAL);
  assert.equal(fake.phones[SERIAL]?.stayOn, '2');
  assert.deepEqual([store.saved, store.names], [{ [SERIAL]: '5' }, { [SERIAL]: 'SM-S901U' }]);
  const { length } = fake.received('settings');
  await use(driver, SERIAL);
  assert.equal(fake.received('settings').length, length);

  await driver.stop();
  assert.equal(fake.phones[SERIAL]?.stayOn, '5');
  // The shell that had changed it was enough.
  assert.equal(fake.received('settings').length, length);
  assert.deepEqual([store.saved, store.names, fake.held], [{}, {}, 0]);
  assert.deepEqual([...fake.reverses, ...fake.forwards], []);
  driver.use!(SERIAL)();
  assert.equal(fake.received('settings').length, length);
});

test('a phone gets its setting back 10 minutes after its last use, and the next one changes it again', async () => {
  const { fake, clock, store, driver } = setUp({ A: { stayOn: '0' }, B: { stayOn: '0' } });
  const valueAfter = async (ms: number) => {
    clock.ms += ms;
    await driver.scan();
    return fake.phones.A!.stayOn;
  };
  await driver.scan();
  const endFirst = await use(driver, 'A');
  const endSecond = await use(driver, 'A');
  // A script that is connected, even if it does nothing.
  assert.equal(await valueAfter(60 * MINUTE_MS), '2');
  endFirst();
  assert.equal(await valueAfter(60 * MINUTE_MS), '2');
  endSecond();
  endSecond();
  assert.equal(await valueAfter(9 * MINUTE_MS), '2');
  (await use(driver, 'A'))();
  assert.equal(await valueAfter(10 * MINUTE_MS - 1), '2');
  assert.equal(await valueAfter(1), '0');
  assert.deepEqual(store.saved, {});

  const { length } = fake.received('settings');
  assert.equal(await valueAfter(60 * MINUTE_MS), '0');
  assert.equal(fake.received('settings').length, length, 'an idle phone is not asked anything');
  fake.phones.A!.stayOn = '1';
  (await use(driver, 'A'))();
  assert.deepEqual([fake.phones.A!.stayOn, store.saved], ['2', { A: '1' }]);
  assert.equal(fake.phones.B!.stayOn, '0');
  await driver.stop();
  assert.equal(fake.phones.A!.stayOn, '1');
});

test('a phone gives its setting back by itself when the cable is pulled out or adb is killed', async () => {
  const { fake, clock, store, driver } = setUp({ [SERIAL]: { stayOn: '0' } });
  const phone = fake.phones[SERIAL]!;
  await driver.scan();
  await use(driver, SERIAL);
  fake.unplug(SERIAL);
  assert.equal(phone.stayOn, '0');
  await driver.scan();
  fake.replug(SERIAL);
  await driver.scan();
  assert.deepEqual([phone.stayOn, store.saved], ['0', {}], 'the phone is not used any more');

  await use(driver, SERIAL);
  assert.equal(phone.stayOn, '2');
  // Another tool runs "adb kill-server". The phone can take a moment to notice it.
  fake.cutShells(SERIAL);
  await driver.scan();
  clock.ms += 9999;
  await driver.scan();
  assert.equal(phone.stayOn, '0');
  clock.ms += 1;
  await driver.scan();
  assert.deepEqual([phone.stayOn, store.saved, fake.held], ['2', { [SERIAL]: '0' }, 1]);
  await driver.stop();
  assert.equal(phone.stayOn, '0');
});

test('a phone that restarts gets its setting back as soon as it is seen again', async (t) => {
  const sockets = { [CHROME]: await versionPort(t, {}) };
  for (const isSameService of [true, false]) {
    const { fake, clock, store, newDriver, driver } = setUp({
      [SERIAL]: { stayOn: '1', sockets, keepsShells: false },
    });
    const phone = fake.phones[SERIAL]!;
    await driver.scan();
    await use(driver, SERIAL);
    fake.unplug(SERIAL);
    await driver.scan();
    fake.replug(SERIAL);
    assert.deepEqual([phone.stayOn, store.saved], ['2', { [SERIAL]: '1' }]);
    const next = isSameService ? driver : newDriver();
    await next.start();
    // For a moment, it has no settings yet.
    phone.shell = { 'settings get secure android_id': '' };
    assert.match((await next.scan()).devices[0]?.hint ?? '', /may stay on: "settings get secure android_id" answered/);
    phone.shell = {};
    clock.ms += 10_000;
    assert.equal((await next.scan()).devices[0]?.hint, undefined);
    assert.deepEqual([phone.stayOn, store.saved], ['1', {}]);
  }
});

test('a value that the user has chosen meanwhile stays, whatever gives the setting back', async () => {
  for (const chosen of ['0', '7', 'null']) {
    const { fake, store, driver, giveBack } = setUp({ [SERIAL]: { stayOn: '1' } });
    const phone = fake.phones[SERIAL]!;
    await driver.scan();
    await use(driver, SERIAL);
    phone.stayOn = chosen;
    await driver.scan();
    assert.equal(phone.stayOn, chosen, 'cdphone does not insist');
    await driver.stop();
    assert.deepEqual([phone.stayOn, store.saved], [chosen, {}]);

    store.saved = { [SERIAL]: '1' };
    assert.deepEqual(await giveBack(), { restored: [], problems: [] });
    assert.deepEqual([phone.stayOn, store.saved], [chosen, {}]);
  }
});

test('a phone that keeps its screen on by its own setting is left as it is', async () => {
  for (const stayOn of ['2', '3', '7', '15']) {
    const { fake, clock, store, driver } = setUp({ [SERIAL]: { stayOn } });
    await driver.scan();
    const end = await use(driver, SERIAL);
    await driver.scan();
    assert.deepEqual([fake.phones[SERIAL]!.stayOn, store.saved, fake.held], [stayOn, {}, 0]);
    assert.equal(fake.received(`settings get ${STAY_ON}`).length, 1);
    end();
    clock.ms += 10 * MINUTE_MS;
    await driver.scan();
    // The user has turned it off since.
    fake.phones[SERIAL]!.stayOn = '0';
    await use(driver, SERIAL);
    assert.deepEqual([fake.phones[SERIAL]!.stayOn, store.saved], ['2', { [SERIAL]: '0' }]);
    await driver.stop();
    assert.equal(fake.phones[SERIAL]!.stayOn, '0');
  }
});

test('the shell of a phone can read what changes its setting and gives it back', { skip: !hasShell }, () => {
  // The commands of Android, on a file.
  const settings = (value: string, refusal = '') => `
    value=${value}
    settings() {
      case "$1" in
        get) echo "$value";;
        delete) value=null;;
        put) ${refusal || 'value=$4'};;
      esac
    }`;
  const run = (script: string, input = '') => {
    const { status, stdout } = spawnSync('sh', ['-c', `${script}; echo "value=$value"`], { input });
    return [status, ...String(stdout).trim().split(/\s+/)];
  };
  const [on, back, done] = ['cdphone-kept-on', 'cdphone-given-back', 'cdphone-done'];
  for (const original of ['0', '5', 'null']) {
    const keepOn = keepOnCommand(original);
    assert.deepEqual(run(`${settings(original)}\n${keepOn}`), [0, on, back, done, `value=${original}`]);
    // The user has changed it while the shell was waiting.
    const changed = keepOn.replace('cat >/dev/null', 'value=7');
    assert.deepEqual(run(`${settings(original)}\n${changed}`), [0, on, done, 'value=7']);
    assert.deepEqual(run(`${settings('2')}\n${giveBackCommand(original)}`), [0, back, done, `value=${original}`]);
    // It does not say which value it has.
    assert.deepEqual(run(`${settings('')}\n${giveBackCommand(original)}`), [0, back, done, `value=${original}`]);
  }
  // A phone that refuses the change has nothing to wait for.
  assert.deepEqual(run(`${settings('0', 'return 255')}\n${keepOnCommand('0')}`), [255, '']);
  // The signal that Android sends when the connection is lost.
  const signalled = keepOnCommand('0').replace('cat >/dev/null', 'kill -HUP $$');
  assert.deepEqual(run(`${settings('0')}\n${signalled}`), [0, on, back, done, 'value=0']);
});

test('a port added later is opened at once on the phones that are there, then on those that come', async () => {
  const { fake, driver } = setUp({ [SERIAL]: {}, B: {}, C: { state: 'unauthorized' } }, { reversePorts: [] });
  const slow = slowAdb(fake);
  await driver.scan();
  fake.unplug('B');
  await driver.scan();
  await driver.reverse?.(4780);
  assert.deepEqual([...fake.reverses], [`${SERIAL} tcp:4780 tcp:4780`]);
  fake.replug('B');
  await driver.scan();
  assert.deepEqual([...fake.reverses].sort(), ['B', SERIAL].map((serial) => `${serial} tcp:4780 tcp:4780`));

  // A stop during the opening does not leave the port behind.
  const late = createAndroidDriver({ adb: new Adb(slow.exec, 5000), reversePorts: [] });
  await driver.stop();
  await late.scan();
  slow.hold('reverse --no-rebind tcp:4781');
  const opened = late.reverse?.(4781);
  const stopped = late.stop();
  slow.release();
  await Promise.all([opened, stopped]);
  assert.deepEqual([...fake.reverses], []);
});

test('a phone that refuses a port added later says so at the next look', async (t) => {
  const port = await versionPort(t, {});
  const { fake, driver } = setUp(
    { [SERIAL]: { sockets: { [CHROME]: port }, takenPorts: [4780] } }, { reversePorts: [] },
  );
  await driver.scan();
  await driver.reverse?.(4780);
  const { devices: [device] } = await driver.scan();
  assert.equal(device?.state, 'ready');
  assert.match(device?.hint ?? '', /cannot reach port 4780/);
  assert.equal(fake.reverses.size, 0);
});

test('a port that comes from the configuration is refused with the key to change there', async (t) => {
  const sockets = { [CHROME]: await versionPort(t, {}) };
  const { fake, driver } = setUp({ [SERIAL]: { sockets, takenPorts: [3000, 4780] } }, { reversePorts: [4780] });
  for (const port of [80, 3000, 3001]) await driver.reverse?.(port, port + 40_000);
  fake.reverses.add(`${SERIAL} tcp:3001 tcp:9000`);
  const { devices: [device] } = await driver.scan();
  const [served, ...configured] = device!.hint!.split(/(?<=\.) (?=The phone cannot reach)/);
  assert.match(served!, /port 4780 .* set serve\.port to another port in cdphone\.config\.json/);
  assert.deepEqual(configured.map((hint) => /port (\d+) of/.exec(hint)?.[1]), ['80', '3000', '3001']);
  for (const hint of configured) {
    assert.match(hint, /another port, change it in android\.reversePorts .* "cdphone down" and "cdphone up"\.$/);
  }

  // The page of another port has nothing to do with the configuration.
  const handle = await driver.acquire(`${SERIAL}:chrome`);
  await assert.rejects(handle.reverse!(443, 51_000), { hint: /start the server on another port\.$/ });
  await assert.rejects(handle.reverse!(80, 51_000), { hint: /android\.reversePorts/ });
});

test('the setting is saved before it is changed', async () => {
  const fake = new FakeAdb({ [SERIAL]: { stayOn: '1' } });
  const valuesWhenSaved: (string | undefined)[] = [];
  const driver = createAndroidDriver({
    adb: new Adb(fake.exec, 5000),
    reversePorts: [],
    savedSettings: {
      read: async () => ({}),
      write: async () => { valuesWhenSaved.push(fake.phones[SERIAL]?.stayOn); },
    },
  });
  await driver.scan();
  await use(driver, SERIAL);
  assert.deepEqual(valuesWhenSaved, ['1']);
  assert.equal(fake.phones[SERIAL]?.stayOn, '2');
});

test('a phone whose setting cannot be saved keeps it', async () => {
  const fake = new FakeAdb({ [SERIAL]: { stayOn: '0' } });
  let now = 0;
  const driver = createAndroidDriver({
    adb: new Adb(fake.exec, 5000),
    reversePorts: [],
    savedSettings: {
      read: async () => ({}),
      write: async () => { throw new ToolError('config_invalid', 'Cannot write there'); },
    },
    now: () => now,
  });
  await driver.scan();
  await use(driver, SERIAL);
  // Another try.
  now += 10_000;
  assert.match((await driver.scan()).devices[0]?.hint ?? '', /./);
  assert.equal(fake.phones[SERIAL]?.stayOn, '0');
  assert.deepEqual(fake.received('trap'), []);
});

test('phones seen at the same time are all saved, even when the first write ends last', async () => {
  const fake = new FakeAdb({ A: { stayOn: '0' }, B: { stayOn: '1' } });
  // B answers later than A, so its write starts while that of A is in progress.
  const exec: Exec = async (args, opts) => {
    if (args[1] === 'B') await sleep(5);
    return fake.exec(args, opts);
  };
  let saved: Saved = {};
  let delay = 200;
  const driver = createAndroidDriver({
    adb: new Adb(exec, 5000),
    reversePorts: [],
    savedSettings: {
      read: async () => ({}),
      write: async (values) => {
        const wait = delay;
        delay = 0;
        await sleep(wait);
        saved = values;
      },
    },
  });
  await driver.scan();
  await use(driver, 'A', 'B');
  assert.deepEqual(saved, { A: '0', B: '1' });
});

test('after a driver that was killed, the next one restores the value from before both', async () => {
  for (const original of ['0', 'null']) {
    const { fake, clock, store, newDriver, driver } = setUp({ [SERIAL]: { stayOn: original, keepsShells: false } });
    await driver.start();
    await driver.scan();
    await use(driver, SERIAL);
    fake.cutShells(SERIAL);

    const next = newDriver();
    await next.start();
    // Nothing tells yet whether the phone has it back.
    phoneIsBusy(fake, true);
    await next.scan();
    await use(next, SERIAL);
    phoneIsBusy(fake, false);
    clock.ms += 10_000;
    await next.scan();
    assert.deepEqual([fake.phones[SERIAL]?.stayOn, store.saved], ['2', { [SERIAL]: original }]);
    await next.stop();
    assert.equal(fake.phones[SERIAL]?.stayOn, original);
    assert.deepEqual(store.saved, {});
  }
});

test('the screen stays on when the phone gives the setting of a killed driver back after the next use', async () => {
  for (const [meanwhile, expected] of [['0', '2'], ['7', '7'], ['2', '2']] as const) {
    const { fake, clock, store, newDriver, driver } = setUp({ [SERIAL]: { stayOn: '0', keepsShells: false } });
    const phone = fake.phones[SERIAL]!;
    await driver.scan();
    await use(driver, SERIAL);
    fake.cutShells(SERIAL);

    const next = newDriver();
    await next.start();
    await next.scan();
    await use(next, SERIAL);
    assert.equal(phone.stayOn, '2');
    // What the shell of the first one does, or the user.
    phone.stayOn = meanwhile;
    clock.ms += 10_000;
    await next.scan();
    assert.equal(phone.stayOn, expected);
    const { length } = fake.received('settings');
    clock.ms += MINUTE_MS;
    await next.scan();
    assert.deepEqual([fake.received('settings').length, fake.held], [length, 1]);
    await next.stop();
    assert.deepEqual([phone.stayOn, store.saved], [meanwhile === '7' ? '7' : '0', {}]);
  }
});

test('a phone whose setting is still being changed when the driver stops gets it back too', async () => {
  const { fake, store, newDriver } = setUp({ [SERIAL]: { stayOn: '0' } });
  const slow = slowAdb(fake);
  const driver = newDriver(slow.exec);
  await driver.scan();
  slow.hold(`settings get ${STAY_ON}`);
  driver.use!(SERIAL);
  const stopped = driver.stop();
  await sleep(50);
  slow.release();
  await stopped;
  // Nothing goes on once it has stopped.
  await sleep(50);
  assert.deepEqual([fake.phones[SERIAL]!.stayOn, store.saved, fake.held], ['0', {}, 0]);
});

test('what a killed service has changed is given back without using the phones, and those left are named', async () => {
  const keepsShells = false;
  const { fake, store, giveBack, driver } = setUp({
    A: { stayOn: '0', properties: { 'ro.product.marketname': 'Redmi A5' }, keepsShells },
    B: { stayOn: '5', keepsShells }, C: { stayOn: '1', keepsShells },
    // This one has done it by itself.
    D: { stayOn: '4' },
  });
  // It is never stopped.
  await driver.scan();
  await use(driver, 'A', 'B', 'C', 'D');
  const name = 'SM-S901U';
  assert.deepEqual([store.saved, store.names], [
    { A: '0', B: '5', C: '1', D: '4' }, { A: 'Redmi A5', B: name, C: name, D: name },
  ]);
  for (const serial of ['A', 'B', 'C', 'D']) fake.cutShells(serial);
  fake.unplug('A');
  fake.phones.C!.state = 'unauthorized';
  const { length } = fake.commands;
  const first = await giveBack();
  assert.deepEqual(first.restored, [`${name} (B)`]);
  assert.deepEqual(first.problems.map(({ message }) => message), ['Redmi A5', name].map((phone) => (
    `The phone ${phone} may keep its screen on while it is plugged in. Its setting could not be checked: it is not `
      + 'connected, or has not accepted this computer'
  )));
  assert.match(first.problems[0]!.hint, /^A phone gives it back by itself once it is unplugged\. To make sure, plug /);
  assert.deepEqual([fake.phones.B!.stayOn, fake.phones.D!.stayOn], ['5', '4']);
  assert.deepEqual([store.saved, store.names], [{ A: '0', C: '1' }, { A: 'Redmi A5', C: name }]);
  assert.deepEqual([...fake.reverses].filter((port) => port.startsWith('B ')), []);
  const asked = fake.commands.slice(length);
  assert.ok(!asked.some((command) => /trap|keyevent|am start|proc/.test(command)), asked.join('\n'));

  const hint = 'Correct CDPHONE_ADB.';
  const without = await giveBack(async () => { throw new ToolError('adb_not_found', 'adb was not found', { hint }); });
  assert.deepEqual([without.restored.length, without.problems.length], [0, 2]);
  assert.match(without.problems[0]!.message, /^The phone Redmi A5 .*: adb was not found$/);
  // Nothing that is done to the phone would help before that.
  assert.match(without.problems[0]!.hint, /^Correct CDPHONE_ADB\. Then plug the phone in, and run "cdphone down" /);

  fake.replug('A');
  fake.phones.C!.state = 'device';
  assert.deepEqual(await giveBack(), { restored: ['Redmi A5', name], problems: [] });
  assert.deepEqual([fake.phones.A!.stayOn, fake.phones.C!.stayOn, store.saved, store.names], ['0', '1', {}, {}]);
});

test('a phone unplugged before stop keeps its saved value for the next time', async () => {
  const { fake, store, newDriver, driver } = setUp({ A: { stayOn: '0' }, B: { stayOn: '5', keepsShells: false } });
  await driver.start();
  await driver.scan();
  await use(driver, 'A', 'B');
  assert.deepEqual(store.saved, { A: '0', B: '5' });
  fake.unplug('B');
  const message = 'The phone SM-S901U (B) may keep its screen on while it is plugged in. Its setting could not be '
    + 'checked: it is not connected, or has not accepted this computer';
  await assert.rejects(driver.stop(), { code: 'device_offline', message });
  assert.deepEqual(store.saved, { B: '5' });
  assert.equal(fake.phones.A?.stayOn, '0');

  fake.replug('B');
  const next = newDriver();
  await next.start();
  await next.scan();
  await next.stop();
  assert.equal(fake.phones.B?.stayOn, '5');
  assert.deepEqual(store.saved, {});
});

test('stop also names the phones that an earlier service has changed, and that this one has never seen', async () => {
  const { fake, store, newDriver, driver } = setUp({
    A: { stayOn: '0', properties: { 'ro.product.marketname': 'Redmi A5' } }, B: { stayOn: '5', keepsShells: false },
  });
  // It is never stopped.
  await driver.scan();
  await use(driver, 'A', 'B');
  fake.unplug('A');
  fake.cutShells('B');
  const next = newDriver();
  await next.start();
  await next.scan();
  await assert.rejects(next.stop(), ({ message, hint }: ToolError) => {
    assert.match(message, /^The phone Redmi A5 may keep its screen on .*: it is not connected, or has not accepted/);
    assert.match(hint, / plug it in, then run "cdphone down" again\.$/);
    return true;
  });
  assert.deepEqual([fake.phones.B!.stayOn, store.saved, store.names], ['5', { A: '0' }, { A: 'Redmi A5' }]);
});

test('stop releases every phone, then names those that refused to have their setting restored', async (t) => {
  const refusal = new Error('java.lang.SecurityException: Permission denial: writing to settings');
  const port = await versionPort(t, {});
  const phone = (stayOn: string) => ({ stayOn, sockets: { [CHROME]: port } });
  const { fake, store, newDriver, driver } = setUp({ A: phone('0'), B: { stayOn: '5' }, C: phone('null') });
  await driver.scan();
  await use(driver, 'A', 'B', 'C');
  fake.phones.A!.shell[`settings put ${STAY_ON} '0'`] = refusal;
  fake.phones.C!.shell[`settings delete ${STAY_ON}`] = refusal;
  await assert.rejects(driver.stop(), (e: ToolError) => {
    assert.match(e.message, /The phone SM-S901U \(A\) .*was not restored: .*SecurityException/);
    assert.match(e.message, /The phone SM-S901U \(C\) .*SecurityException/);
    assert.doesNotMatch(e.message, /\(B\)/);
    assert.match(e.hint, /run "cdphone down" again/);
    return true;
  });
  assert.deepEqual(Object.values(fake.phones).map(({ stayOn }) => stayOn), ['2', '5', '2']);
  assert.deepEqual(store.saved, { A: '0', C: 'null' });
  assert.deepEqual([...fake.reverses, ...fake.forwards], []);

  for (const phone of Object.values(fake.phones)) phone.shell = {};
  const next = newDriver();
  await next.start();
  await next.scan();
  await next.stop();
  assert.deepEqual(Object.values(fake.phones).map(({ stayOn }) => stayOn), ['0', '5', 'null']);
  assert.deepEqual(store.saved, {});
});

test('stop has nothing to say about a phone that kept its own setting', async () => {
  const refusal = new Error('java.lang.SecurityException: Permission denial: writing to settings');
  const shell = { [`settings put ${STAY_ON} 2`]: refusal, [`settings put ${STAY_ON} '5'`]: refusal };
  // The second time, the saved value comes from a driver that was killed.
  const histories: Saved[] = [{}, { A: '5', B: '5' }];
  for (const saved of histories) {
    const { fake, store, driver } = setUp({ A: { stayOn: '5', shell }, B: { stayOn: '5', shell } }, { saved });
    await driver.start();
    await driver.scan();
    await use(driver, 'A', 'B');
    assert.deepEqual(store.saved, {});
    fake.unplug('B');
    await driver.stop();
    assert.equal(fake.phones.A!.stayOn, '5');
  }
});

test('stop fails when it cannot clear the value saved for a phone', async () => {
  const fake = new FakeAdb({ [SERIAL]: { stayOn: '0' } });
  let isFull = false;
  const driver = createAndroidDriver({
    adb: new Adb(fake.exec, 5000),
    reversePorts: [],
    savedSettings: {
      read: async () => ({}),
      write: async () => { if (isFull) throw new Error('ENOSPC: no space left on device'); },
    },
  });
  await driver.scan();
  await use(driver, SERIAL);
  isFull = true;
  await assert.rejects(driver.stop(), failsWith('internal', /^ENOSPC/));
  assert.equal(fake.phones[SERIAL]?.stayOn, '0');
});

test('a phone connected by USB and over Wi-Fi gets back the value from before both', async () => {
  for (const isWifiFirst of [false, true]) {
    for (const arrival of ['together', 'later']) {
      // Without any port to open, which would delay the second connection.
      const { fake, clock, store, newDriver } = setUp(
        { [SERIAL]: { stayOn: '5', androidId: '9f3c2b7a51d0e846' } }, { reversePorts: [] },
      );
      const phone = fake.phones[SERIAL]!;
      const [first, second] = isWifiFirst ? [WIFI, SERIAL] : [SERIAL, WIFI];
      const connect = (serials: string[]) => {
        for (const serial of [SERIAL, WIFI]) delete fake.phones[serial];
        for (const serial of serials) fake.phones[serial] = phone;
      };
      // The second connection is slower to read the setting: the first one has changed it by then.
      const exec: Exec = async (args, opts) => {
        if (args[1] === second && args[3] === `settings get ${STAY_ON}`) await sleep(20);
        return fake.exec(args, opts);
      };
      const driver = newDriver(exec);
      connect(arrival === 'together' ? [first, second] : [first]);
      await driver.scan();
      let stopUsing = await use(driver, ...arrival === 'together' ? [first, second] : [first]);
      connect([first, second]);
      clock.ms += 2000;
      assert.equal((await driver.scan()).devices.length, 2);
      assert.deepEqual([phone.stayOn, store.saved], ['2', { '9f3c2b7a51d0e846': '5' }]);

      // One of them is enough to keep the screen on.
      stopUsing();
      stopUsing = await use(driver, second);
      clock.ms += 10 * MINUTE_MS;
      await driver.scan();
      assert.deepEqual([phone.stayOn, fake.held], ['2', 1]);

      await driver.stop();
      assert.equal(phone.stayOn, '5', `${first} first, the other ${arrival}`);
      assert.equal(fake.received('trap').length, 1);
      assert.deepEqual(store.saved, {});
    }
  }
});

test('a phone unplugged before stop gets its setting back over Wi-Fi', async () => {
  const { fake, store, driver } = setUp({ [SERIAL]: { stayOn: '0' } });
  const phone = fake.phones[WIFI] = fake.phones[SERIAL]!;
  phone.keepsShells = false;
  await driver.scan();
  await use(driver, SERIAL);
  await driver.scan();
  fake.unplug(SERIAL);
  assert.equal(phone.stayOn, '2');
  await driver.stop();
  assert.equal(phone.stayOn, '0');
  assert.deepEqual(store.saved, {});
});

test('phones without an identifier are told apart by their serial number', async () => {
  const { fake, store, driver } = setUp({
    A: { stayOn: '0', androidId: 'null' },
    B: { stayOn: '5', androidId: 'null' },
  });
  await driver.scan();
  await use(driver, 'A', 'B');
  assert.deepEqual(store.saved, { A: '0', B: '5' });
  await driver.stop();
  assert.deepEqual(Object.values(fake.phones).map(({ stayOn }) => stayOn), ['0', '5']);
});

test('the setting of a phone is left alone until the phone can be identified', async () => {
  const { fake, clock, store, driver } = setUp({
    [SERIAL]: { stayOn: '0', androidId: '9f3c2b7a51d0e846', shell: { 'settings get secure android_id': '' } },
  });
  await driver.scan();
  await use(driver, SERIAL);
  assert.equal(fake.phones[SERIAL]?.stayOn, '0');
  assert.deepEqual(store.saved, {});

  fake.phones[SERIAL]!.shell = {};
  clock.ms += 10_000;
  await driver.scan();
  assert.equal(fake.phones[SERIAL]?.stayOn, '2');
  assert.deepEqual(store.saved, { '9f3c2b7a51d0e846': '0' });
});

test('stop restores a setting that changed although the phone did not say so in time', async () => {
  const { fake, store, newDriver } = setUp({ [SERIAL]: { stayOn: '0', keepsShells: false } });
  const driver = newDriver(async (args, { input, ...opts }) => {
    if (!input) return fake.exec(args, opts);
    fake.phones[SERIAL]!.stayOn = '2';
    throw new ToolError('timeout', 'adb did not finish within 5000 ms');
  });
  await driver.scan();
  await use(driver, SERIAL);
  assert.equal(fake.phones[SERIAL]?.stayOn, '2');
  await driver.stop();
  assert.equal(fake.phones[SERIAL]?.stayOn, '0');
  assert.deepEqual(store.saved, {});
});

test('a saved value that is not a setting is never sent to the phone', async () => {
  const { fake, driver } = setUp({ [SERIAL]: { stayOn: '1' } }, { saved: { [SERIAL]: '0; reboot' } });
  await driver.start();
  await driver.scan();
  await use(driver, SERIAL);
  await driver.stop();
  assert.deepEqual(fake.received('reboot'), []);
  assert.equal(fake.phones[SERIAL]?.stayOn, '1');
});

test('a phone that refuses the screen setting can still be used, and its status says so', async (t) => {
  const port = await versionPort(t, {});
  const refusal = new Error('java.lang.SecurityException: Permission denial: writing to settings');
  const { fake, clock, driver } = setUp({
    [SERIAL]: { sockets: { [CHROME]: port }, shell: { [`settings put ${STAY_ON} 2`]: refusal } },
  });
  await driver.scan();
  await use(driver, SERIAL);
  const { devices: [status], targets } = await driver.scan();
  assert.equal(status?.state, 'ready');
  assert.equal(targets.length, 1);
  assert.match(status?.hint ?? '', /screen.*SecurityException/i);

  assert.equal(fake.received('trap').length, 1);
  // The settings service is not up yet for a moment after a phone restarts.
  fake.phones[SERIAL]!.shell = {};
  clock.ms += 10_000;
  assert.equal((await driver.scan()).devices[0]?.hint, undefined);
  assert.equal(fake.phones[SERIAL]?.stayOn, '2');
});

test('a change of the screen setting that fails is told without its command, which goes to the log', async (t) => {
  const port = await versionPort(t, {});
  const { fake, clock, lines, driver } = setUp({ [SERIAL]: { stayOn: '0', sockets: { [CHROME]: port } } });
  const phone = fake.phones[SERIAL]!;
  const reason = 'java.lang.SecurityException: Permission denial: writing to settings';
  await driver.scan();
  const hintAfter = async (ms: number) => {
    clock.ms += ms;
    return (await driver.scan()).devices[0]?.hint;
  };
  // As Android writes it, with the place in its own code.
  const trace = `\nException occurred while executing 'put':\n${reason}\n\tat a.b`;
  phone.shell[`settings put ${STAY_ON} 2`] = new Error(trace);
  const end = await use(driver, SERIAL);
  const refusal = `the phone refused to let adb change stay_on_while_plugged_in: ${reason}.`;
  const advice = '"Stay awake" in the developer options of the phone.';
  const mayTurnOff = `The screen of the phone may turn off: ${refusal} To keep it on, turn on ${advice}`;
  for (let i = 0; i < 3; i++) assert.equal(await hintAfter(10_000), mayTurnOff);
  assert.equal(lines.filter((line) => line.startsWith(`adb -s ${SERIAL} shell trap`)).length, 1);

  phone.shell = {};
  assert.equal(await hintAfter(10_000), undefined);
  phone.shell[`settings put ${STAY_ON} '0'`] = new Error(reason);
  end();
  const mayStayOn = `The screen of the phone may stay on: ${refusal} To let it turn off, turn off ${advice}`;
  assert.equal(await hintAfter(10 * MINUTE_MS), mayStayOn);
  await assert.rejects(driver.stop(), {
    message: 'The phone SM-S901U may keep its screen on while it is plugged in. Its setting was not restored: '
      + refusal.slice(0, -1),
  });
});

test('a screen setting that cannot be read is told without the command too', async (t) => {
  const port = await versionPort(t, {});
  const reason = 'java.lang.SecurityException: Permission denial';
  const trace = `\nException occurred while executing 'get':\n${reason}\n\tat a.b`;
  for (const command of [`settings get ${STAY_ON}`, 'settings get secure android_id']) {
    for (const [failure, expected] of [
      [new Error(trace), `the phone refused to let adb read the settings: ${reason}. To keep it on, turn on "Stay `
        + 'awake" in the developer options of the phone.'],
      [undefined, 'the phone did not answer in time.'],
    ] as const) {
      const { fake, clock, lines, newDriver } = setUp({ [SERIAL]: { stayOn: '0', sockets: { [CHROME]: port } } });
      const line = `adb -s ${SERIAL} shell ${command}`;
      let isSlow = failure === undefined;
      if (failure) fake.phones[SERIAL]!.shell[command] = failure;
      const driver = newDriver(async (args, limits) => {
        if (isSlow && args.at(-1) === command) throw new ToolError('timeout', `${line} did not finish within 5000 ms`);
        return fake.exec(args, limits);
      });
      await driver.scan();
      await use(driver, SERIAL);
      const hintAfter = async (ms: number) => {
        clock.ms += ms;
        return (await driver.scan()).devices[0]?.hint;
      };
      for (let i = 0; i < 2; i++) {
        assert.equal(await hintAfter(10_000), `The screen of the phone may turn off: ${expected}`);
      }
      assert.equal(lines.filter((said) => said.startsWith(line)).length, 1);
      isSlow = false;
      fake.phones[SERIAL]!.shell = {};
      assert.equal(await hintAfter(10_000), undefined);
      assert.equal(fake.phones[SERIAL]?.stayOn, '2');
      await driver.stop();
    }
  }
});

test('a phone that no longer accepts this computer when its setting is changed is told as such', async () => {
  const { fake, driver } = setUp({ [SERIAL]: { stayOn: '0' } });
  await driver.scan();
  fake.phones[SERIAL]!.shell[`settings put ${STAY_ON} 2`] = new Error('adb: device unauthorized.');
  await use(driver, SERIAL);
  const { devices: [status] } = await driver.scan();
  assert.equal(status?.state, 'unauthorized');
  fake.phones[SERIAL]!.state = 'unauthorized';
  const message = 'The phone SM-S901U may keep its screen on while it is plugged in. Its setting could not be checked: '
    + 'it is not connected, or has not accepted this computer';
  await assert.rejects(driver.stop(), { code: 'device_unauthorized', message });
});

test('a phone that refuses both the screen setting and a port says it in two sentences', async (t) => {
  const { driver } = setUp({ [SERIAL]: {
    sockets: { [CHROME]: await versionPort(t, {}) }, takenPorts: [4780],
    shell: { [`settings put ${STAY_ON} 2`]: new Error('Permission denial') },
  } });
  await driver.scan();
  await use(driver, SERIAL);
  const { devices: [status] } = await driver.scan();
  assert.match(status?.hint ?? '', new RegExp('^The screen .* may turn off: .*denial\\. To keep it on, turn on .*\\. '
    + 'The phone cannot reach port 4780 '));
});

test('a phone that refuses a port can still be used, and its status names the port until it is open', async (t) => {
  const { fake, clock, driver } = setUp(
    { [SERIAL]: { sockets: { [CHROME]: await versionPort(t, {}) }, takenPorts: [5173] } },
    { reversePorts: [4780, 5173] },
  );
  const { devices: [status], targets } = await driver.scan();
  assert.equal(status?.state, 'ready');
  assert.deepEqual(targets.map(({ id }) => id), [`${SERIAL}:chrome`]);
  assert.match(status?.hint ?? '', /port 5173 of this computer: .*already in use on the phone/);
  assert.doesNotMatch(status?.hint ?? '', /port 4780/);
  assert.deepEqual([...fake.reverses], [`${SERIAL} tcp:4780 tcp:4780`]);

  fake.phones[SERIAL]!.takenPorts = [];
  clock.ms = 9999;
  assert.deepEqual((await driver.scan()).devices, [status]);
  assert.equal(fake.received('--no-rebind tcp:5173').length, 1);
  assert.equal(fake.received('reverse --list').length, 2, 'adb may have dropped the port that was open');
  clock.ms = 10_000;
  assert.equal((await driver.scan()).devices[0]?.hint, undefined);
  assert.equal(fake.reverses.size, 2);
});

test('a phone whose adb cannot list its ports can still be used, and its status says so', async (t) => {
  const { fake, newDriver } = setUp({ [SERIAL]: { sockets: { [CHROME]: await versionPort(t, {}) } } });
  const driver = newDriver(async (args, opts) => (args.includes('--list')
    ? { code: 1, stdout: Buffer.alloc(0), stderr: 'adb: error: unknown service\n' }
    : fake.exec(args, opts)));
  const { devices: [status], targets } = await driver.scan();
  assert.deepEqual([status?.state, targets.length], ['ready', 1]);
  assert.match(status?.hint ?? '', /cannot reach port 4780 of this computer: .*unknown service/);
});

test('a port opened for one target stays open on its phone only, until stop', async (t) => {
  const port = await versionPort(t, {});
  const { fake, store, driver } = setUp({ [SERIAL]: { sockets: { [CHROME]: port } }, B: {} }, { reversePorts: [] });
  await driver.scan();
  const handle = await driver.acquire(`${SERIAL}:chrome`);
  await handle.reverse?.(5173, 51_000);
  assert.deepEqual([...fake.reverses], [`${SERIAL} tcp:5173 tcp:51000`]);
  assert.deepEqual(store.reverses, { [`${SERIAL} 5173`]: 51_000 });

  // The next look finds a connection that was lost for a moment, then one that was lost for longer.
  fake.dropPorts(SERIAL);
  await driver.scan();
  assert.deepEqual([...fake.reverses], [`${SERIAL} tcp:5173 tcp:51000`]);
  fake.unplug(SERIAL);
  await driver.scan();
  assert.deepEqual(store.reverses, {});
  fake.replug(SERIAL);
  await driver.scan();
  assert.deepEqual([...fake.reverses], [`${SERIAL} tcp:5173 tcp:51000`]);

  await driver.stop();
  assert.deepEqual([[...fake.reverses], store.reverses], [[], {}]);
});

test('a port that the phone refuses is named with what to do, and only prevents its own page', async (t) => {
  const sockets = { [CHROME]: await versionPort(t, {}) };
  const { fake, driver } = setUp({ [SERIAL]: { sockets, takenPorts: [5173] } }, { reversePorts: [] });
  await driver.scan();
  const reverse = async (port: number, hostPort: number) => (
    (await driver.acquire(`${SERIAL}:chrome`)).reverse!(port, hostPort)
  );
  const refusal = (port: number, message: RegExp, hint: RegExp) => (e: ToolError) => {
    const pattern = new RegExp(`^The phone cannot reach port ${port} of this computer: ${message.source}`);
    failsWith('device_port_unavailable', pattern)(e);
    assert.match(e.hint, hint);
    return true;
  };
  await assert.rejects(reverse(80, 51_000), (
    refusal(80, /Android does not let adb open port 80$/, /from 1024 up.* start the server on another port/)
  ));
  await assert.rejects(reverse(5173, 51_000), (
    refusal(5173, /this port is already in use on the phone$/, /^Close the application .* start the server on another/)
  ));
  await assert.rejects(reverse(5173, 5173), refusal(5173, /this port/, /serve\.port/));
  assert.equal((await driver.scan()).devices[0]?.hint, undefined);

  // The next command does not wait before it asks again.
  fake.phones[SERIAL]!.takenPorts = [];
  await reverse(5173, 51_000);
  assert.deepEqual([...fake.reverses], [`${SERIAL} tcp:5173 tcp:51000`]);
});

test('a port that another tool has opened is used when it leads to the same port, and never closed', async (t) => {
  const sockets = { [CHROME]: await versionPort(t, {}) };
  const { fake, driver } = setUp({ [SERIAL]: { sockets } }, { reversePorts: [4780] });
  const others = [4780, 5173].map((port) => `${SERIAL} tcp:${port} tcp:${port}`);
  for (const entry of others) fake.reverses.add(entry);
  assert.equal((await driver.scan()).devices[0]?.hint, undefined);
  const handle = await driver.acquire(`${SERIAL}:chrome`);
  assert.equal(await handle.reverse?.(5173, 51_000), 5173);
  assert.equal(await handle.reverse?.(5174, 51_001), 51_001);
  assert.equal(await handle.reverse?.(5174, 51_001), 51_001, 'opened by cdphone');
  await driver.scan();
  assert.deepEqual([...fake.reverses], [...others, `${SERIAL} tcp:5174 tcp:51001`]);
  await driver.stop();
  assert.deepEqual([...fake.reverses], others);
});

test('a port that another tool makes lead elsewhere is an error, and stays as it is', async (t) => {
  const sockets = { [CHROME]: await versionPort(t, {}) };
  const { fake, clock, driver } = setUp({ [SERIAL]: { sockets } }, { reversePorts: [4780] });
  const others = [`${SERIAL} tcp:4780 tcp:9000`, `${SERIAL} tcp:5173 tcp:8080`];
  for (const entry of others) fake.reverses.add(entry);
  const { devices: [status], targets } = await driver.scan();
  assert.equal(targets.length, 1);
  assert.match(status?.hint ?? '', /port 4780 of this computer: another tool .* lead to tcp:9000/);
  const handle = await driver.acquire(`${SERIAL}:chrome`);
  await assert.rejects(handle.reverse!(5173, 51_000), (e: ToolError) => {
    failsWith('device_port_unavailable', /port 5173 of this computer: another tool .* lead to tcp:8080/)(e);
    assert.ok(e.hint.includes(`"adb -s ${SERIAL} reverse --remove tcp:5173"`), e.hint);
    return true;
  });
  assert.deepEqual([...fake.reverses], others);

  // The advice works.
  const { code } = await fake.exec(['-s', SERIAL, 'reverse', '--remove', 'tcp:5173'], { timeoutMs: 5000 });
  assert.equal(code, 0);
  await handle.reverse!(5173, 51_000);
  clock.ms += 10_000;
  await driver.stop();
  assert.deepEqual([...fake.reverses], [others[0]]);
});

test('a port that another tool has taken over is left to it, even just before stop', async (t) => {
  const sockets = { [CHROME]: await versionPort(t, {}) };
  const { fake, store, driver } = setUp({ [SERIAL]: { sockets } }, { reversePorts: [] });
  await driver.scan();
  const handle = await driver.acquire(`${SERIAL}:chrome`);
  for (const port of [5173, 5174]) await handle.reverse?.(port, port + 40_000);
  const takeOver = (port: number) => (
    fake.exec(['-s', SERIAL, 'reverse', `tcp:${port}`, `tcp:${port}`], { timeoutMs: 5000 })
  );
  await takeOver(5173);
  assert.equal((await driver.scan()).devices[0]?.hint, undefined);
  assert.deepEqual(store.reverses, { [`${SERIAL} 5174`]: 45_174 });
  await takeOver(5174);
  await driver.stop();
  assert.deepEqual([...fake.reverses].sort(), [5173, 5174].map((port) => `${SERIAL} tcp:${port} tcp:${port}`));
  assert.deepEqual(store.reverses, {});
});

test('a port that was opened although the command did not end in time is closed by stop', async (t) => {
  const { fake, newDriver } = setUp({ [SERIAL]: { sockets: { [CHROME]: await versionPort(t, {}) } } }, {
    reversePorts: [],
  });
  const driver = newDriver(async (args, opts) => {
    const result = await fake.exec(args, opts);
    if (args.includes('--no-rebind')) throw TIMED_OUT;
    return result;
  });
  await driver.scan();
  await assert.rejects((await driver.acquire(`${SERIAL}:chrome`)).reverse!(5173, 51_000), failsWith('timeout'));
  assert.equal(fake.reverses.size, 1);
  await driver.stop();
  assert.equal(fake.reverses.size, 0);
});

test('a port that was opened although the server of adb did not say so in time is closed by stop', async (t) => {
  const sockets = { [CHROME]: await versionPort(t, {}) };
  const { fake, store, newDriver } = setUp({ [SERIAL]: { sockets } }, { reversePorts: [] });
  const { address: server } = await fakeAdbServer(t, fake, { answer: () => {
    fake.openReverse(SERIAL, 'tcp:5173', 'tcp:51000');
  } });
  const driver = newDriver(undefined, new Adb(fake.exec, 1000, { server }));
  await driver.scan();
  assert.equal(await (await driver.acquire(`${SERIAL}:chrome`)).reverse!(5173, 51_000), 51_000);
  assert.deepEqual([...fake.reverses], [`${SERIAL} tcp:5173 tcp:51000`]);
  assert.deepEqual(store.reverses, { [`${SERIAL} 5173`]: 51_000 });
  await driver.stop();
  assert.deepEqual([[...fake.reverses], store.reverses], [[], {}]);
});

test('a port opened by another tool at the same moment is used too', async (t) => {
  const sockets = { [CHROME]: await versionPort(t, {}) };
  const { fake, newDriver } = setUp({ [SERIAL]: { sockets } }, { reversePorts: [4780, 5173] });
  const others = [`${SERIAL} tcp:4780 tcp:4780`, `${SERIAL} tcp:5173 tcp:8080`];
  const driver = newDriver(async (args, opts) => {
    const result = await fake.exec(args, opts);
    if (args.includes('--list')) for (const entry of others) fake.reverses.add(entry);
    return result;
  });
  const { devices: [status] } = await driver.scan();
  assert.doesNotMatch(status?.hint ?? '', /4780/);
  assert.match(status?.hint ?? '', /port 5173 of this computer: another tool .* lead to tcp:8080/);
  await driver.stop();
  assert.deepEqual([...fake.reverses], others);
});

test('a phone connected by USB and over Wi-Fi has each port once, and none after stop', async (t) => {
  const { fake, driver } = setUp({ [SERIAL]: { sockets: { [CHROME]: await versionPort(t, {}) } } }, {
    reversePorts: [4780, 5173],
  });
  fake.phones[WIFI] = fake.phones[SERIAL]!;
  const { devices } = await driver.scan();
  assert.deepEqual(devices.map(({ state, hint }) => [state, hint]), [['ready', undefined], ['ready', undefined]]);
  assert.equal(fake.reverses.size, 2);
  // The ports of the connection that is lost are taken over by the other one.
  const lost = [...fake.reverses][0]!.startsWith(SERIAL) ? SERIAL : WIFI;
  fake.unplug(lost);
  await driver.scan();
  assert.equal(fake.reverses.size, 2);
  await driver.stop();
  assert.equal(fake.reverses.size, 0);
});

test('the ports that a killed driver has opened on a phone are closed, and only those', async (t) => {
  const sockets = { [CHROME]: await versionPort(t, {}) };
  const { fake, store, newDriver } = setUp({ [SERIAL]: { sockets } }, {
    reversePorts: [4780],
    // The port 3000 now leads elsewhere, and the phone B is no longer there.
    reverses: { [`${SERIAL} 4780`]: 4780, [`${SERIAL} 5173`]: 51_000, [`${SERIAL} 3000`]: 52_000, 'B 5173': 51_000 },
  });
  const other = `${SERIAL} tcp:3000 tcp:3000`;
  for (const entry of [`${SERIAL} tcp:4780 tcp:4780`, `${SERIAL} tcp:5173 tcp:51000`, other]) fake.reverses.add(entry);
  const driver = newDriver();
  await driver.start();
  await driver.scan();
  assert.deepEqual([...fake.reverses].sort(), [other, `${SERIAL} tcp:4780 tcp:4780`]);
  assert.deepEqual(store.reverses, { [`${SERIAL} 4780`]: 4780 });
  await driver.stop();
  assert.deepEqual([[...fake.reverses], store.reverses], [[other], {}]);
});

test('a phone plugged in again is asked at once for a port that it had refused', async () => {
  const { fake, driver } = setUp({ [SERIAL]: { takenPorts: [4780] } });
  await driver.scan();
  fake.unplug(SERIAL);
  await driver.scan();
  fake.replug(SERIAL);
  fake.phones[SERIAL]!.takenPorts = [];
  await driver.scan();
  assert.equal(fake.reverses.size, 1);
});

test('a phone that does not respond at all is left alone for 10 seconds', async () => {
  const { fake, clock, newDriver } = setUp({ [SERIAL]: {} });
  let isSilent = true;
  const driver = newDriver(async (args, opts) => {
    const result = await fake.exec(args, opts);
    if (isSilent && args[0] === '-s') throw new ToolError('timeout', 'adb did not finish within 5000 ms');
    return result;
  });
  for (const ms of [0, 2000, 9999]) {
    clock.ms = ms;
    const { devices: [status] } = await driver.scan();
    assert.deepEqual([status?.state, status?.error?.code], ['unavailable', 'timeout']);
  }
  assert.equal(fake.received(SERIAL).length, 1);

  isSilent = false;
  clock.ms = 10_000;
  assert.equal((await driver.scan()).devices[0]?.state, 'no_browser');
});

test('a phone that did not respond is asked at once when it is plugged in again', async () => {
  const { fake, newDriver } = setUp({ [SERIAL]: {} });
  let isSilent = true;
  const driver = newDriver(async (args, opts) => {
    if (isSilent && args[0] === '-s') throw new ToolError('timeout', 'adb did not finish within 5000 ms');
    return fake.exec(args, opts);
  });
  assert.equal((await driver.scan()).devices[0]?.error?.code, 'timeout');
  isSilent = false;
  fake.unplug(SERIAL);
  await driver.scan();
  fake.replug(SERIAL);
  assert.equal((await driver.scan()).devices[0]?.state, 'no_browser');
});

test('dumpsys window runs at most once every 10 seconds for each phone', async () => {
  const { fake, clock, driver } = setUp({ A: {}, B: {} });
  await driver.scan();
  clock.ms += 9999;
  await driver.scan();
  assert.deepEqual(fake.received(DUMPSYS), [`A shell ${LOCK_CHECK}`, `B shell ${LOCK_CHECK}`]);
  fake.unplug('A');
  await driver.scan();
  fake.replug('A');
  await driver.scan();
  assert.equal(fake.received(DUMPSYS).length, 2);
  clock.ms += 1;
  await driver.scan();
  assert.equal(fake.received(DUMPSYS).length, 4);
});

test('a socket already known is not asked for its version again', async (t) => {
  let asked = 0;
  const base = await serve(t, {
    '/json/version': (_req, res) => {
      asked++;
      res.end('{"Browser":"Chrome/120.0.6099.43"}');
    },
  });
  const { clock, driver } = setUp({ [SERIAL]: { sockets: { [CHROME]: Number(new URL(base).port) } } });
  for (let pass = 0; pass < 3; pass++) {
    assert.equal((await driver.scan()).targets.length, 1);
    clock.ms += 60_000;
  }
  assert.equal(asked, 1);
});

test('another browser that takes over the name of a socket is another target', async (t) => {
  const { fake, driver } = setUp({ [SERIAL]: { sockets: { [CHROME]: await versionPort(t, {}) } } });
  await driver.scan();
  fake.phones[SERIAL]!.sockets[CHROME] = await versionPort(t, { 'Android-Package': 'com.brave.browser' });
  assert.deepEqual((await driver.scan()).targets.map(({ id }) => id), [`${SERIAL}:brave`]);
  assert.equal(fake.forwards.size, 1);
});

test('a browser that does not answer hides neither the others nor the phone, and is tried again later', async (t) => {
  // Android freezes a browser in the background: it accepts connections and never answers.
  let isFrozen = true;
  const base = await serve(t, {
    '/json/version': (_req, res) => { if (!isFrozen) res.end('{"Browser":"Chrome/120.0.6099.43"}'); },
  });
  const frozen = Number(new URL(base).port);
  const { clock, driver } = setUp({
    A: {
      sockets: { webview_devtools_remote_5: frozen, [CHROME]: await versionPort(t, {}) },
      shell: { 'cat /proc/5/cmdline': 'com.example.shop\0' },
    },
    B: { sockets: { [CHROME]: frozen } },
  });
  const { devices, targets } = await scanToTheEnd(driver);
  assert.deepEqual(targets.map(({ id }) => id), ['A:chrome']);
  assert.deepEqual(devices.map(({ state }) => state), ['ready', 'no_browser']);
  assert.match(devices[1]?.hint ?? '', /Bring it to the front/);

  isFrozen = false;
  assert.equal((await driver.scan()).targets.length, 1, 'the frozen browsers were asked again at once');
  clock.ms += 10_000;
  assert.deepEqual((await driver.scan()).targets.map(({ id }) => id).sort(),
    ['A:chrome', 'A:webview:com.example.shop', 'B:chrome']);
});

test('forward ports are reused across scans', async (t) => {
  const port = await versionPort(t, {});
  const { fake, driver } = setUp({ [SERIAL]: { sockets: { [CHROME]: port } } });
  await driver.scan();
  const base = await (await driver.acquire(`${SERIAL}:chrome`)).cdpBase();
  await driver.scan();
  await driver.scan();
  assert.equal(fake.received('forward tcp:0').length, 1);
  assert.equal(await (await driver.acquire(`${SERIAL}:chrome`)).cdpBase(), base);
  assert.equal(base, `http://127.0.0.1:${port}`);
});

test('the ports left by a driver that was killed are closed, unless they lead elsewhere by now', async (t) => {
  const port = await versionPort(t, {});
  const wifi = 'adb-R5CT1234 (2)._adb-tls-connect._tcp';
  const { fake, store, newDriver } = setUp({ [SERIAL]: { sockets: { [CHROME]: port } } }, { forwards: {
    [`${SERIAL} ${CHROME}`]: 61_203,
    [`${wifi} ${CHROME}`]: 61_204,
    [`${SERIAL} webview_devtools_remote_7`]: 61_205,
    [`${SERIAL} webview_devtools_remote_8`]: 61_206,
  } });
  fake.phones[wifi] = fake.phones[SERIAL]!;
  // Another tool has taken the third number since, and adb has dropped the fourth.
  const others = [`${SERIAL} tcp:61205 localabstract:${CHROME}`, `${SERIAL} tcp:9222 localabstract:${CHROME}`];
  const leftovers = [`${SERIAL} tcp:61203 localabstract:${CHROME}`, `${wifi} tcp:61204 localabstract:${CHROME}`];
  for (const entry of [...leftovers, ...others]) fake.forwards.add(entry);
  const driver = newDriver();
  await driver.start();
  assert.deepEqual([...fake.forwards], others);

  delete fake.phones[wifi];
  await driver.scan();
  assert.deepEqual(store.forwards, { [`${SERIAL} ${CHROME}`]: port });
  // Not written again as long as nothing changes.
  const saved = store.forwards;
  await driver.scan();
  await (await driver.acquire(`${SERIAL}:chrome`)).cdpBase();
  assert.equal(store.forwards, saved);
  await driver.stop();
  assert.deepEqual(store.forwards, {});
  assert.deepEqual([...fake.forwards], others);
});

test('a driver whose adb cannot list the ports starts all the same', async (t) => {
  const { fake, newDriver } = setUp({ [SERIAL]: { sockets: { [CHROME]: await versionPort(t, {}) } } }, {
    forwards: { [`${SERIAL} ${CHROME}`]: 61_203 },
  });
  const driver = newDriver(async (args, opts) => {
    if (args.join(' ') === 'forward --list') throw new ToolError('timeout', 'adb did not finish within 5000 ms');
    return fake.exec(args, opts);
  });
  await driver.start();
  assert.equal((await driver.scan()).targets.length, 1);
});

test('a forward is removed when its socket closes', async (t) => {
  const { fake, store, driver } = setUp({
    [SERIAL]: { sockets: { [CHROME]: await versionPort(t, {}), webview_devtools_remote_7: await versionPort(t, {}) } },
  });
  await driver.scan();
  assert.equal(fake.forwards.size, 2);
  delete fake.phones[SERIAL]!.sockets.webview_devtools_remote_7;
  assert.deepEqual((await driver.scan()).targets.map(({ id }) => id), [`${SERIAL}:chrome`]);
  assert.equal(fake.forwards.size, 1);
  assert.deepEqual(Object.keys(store.forwards), [`${SERIAL} ${CHROME}`]);
});

test('ports lost with a connection too short to be seen are opened again', async (t) => {
  const first = await versionPort(t, {});
  const { fake, driver } = setUp({ [SERIAL]: { sockets: { [CHROME]: first } } });
  await driver.scan();
  const handle = await driver.acquire(`${SERIAL}:chrome`);

  fake.dropPorts(SERIAL);
  await driver.scan();
  assert.equal(fake.reverses.size, 1);
  assert.equal(await handle.cdpBase(), `http://127.0.0.1:${first}`);
  assert.equal(fake.forwards.size, 1);

  // Another program has taken the port in the meantime.
  const second = await versionPort(t, {});
  fake.dropPorts(SERIAL);
  fake.phones[SERIAL]!.sockets[CHROME] = second;
  assert.equal(await handle.cdpBase(), `http://127.0.0.1:${second}`);
});

test('wake turns the screen on once nothing has used the phone for 10 s, whoever asks', async (t) => {
  const sockets = { [CHROME]: await versionPort(t, {}) };
  const { fake, clock, driver, newDriver } = setUp({
    [SERIAL]: { sockets: { ...sockets, Terrace_devtools_remote: await versionPort(t, {}) } }, [WIFI]: { sockets },
  });
  const { targets } = await scanToTheEnd(driver);
  const [first, second, other] = await Promise.all(targets.map(({ id }) => driver.acquire(id)));
  assert.deepEqual([first, second, other].map((handle) => handle?.descriptor.serial), [SERIAL, SERIAL, WIFI]);
  const woken = async (...uses: Promise<void>[]) => {
    await Promise.all(uses);
    return fake.commands.splice(0).filter((command) => command.endsWith('shell input keyevent KEYCODE_WAKEUP')).length;
  };
  // The two browsers of a phone share its screen.
  assert.equal(await woken(first!.wake(), second!.wake()), 1);
  assert.equal(await woken(other!.wake()), 1);
  // Each use puts off the next time, and not only those that wake the phone.
  for (const [ms, expected] of [[9000, 0], [9000, 0], [10_000, 0], [10_001, 1], [1, 0]] as const) {
    clock.ms += ms;
    assert.equal(await woken(second!.wake()), expected, `after ${ms} ms`);
  }
  assert.equal(await woken(first!.wake(true)), 1);

  // A phone that comes back may have been off, and one that refuses is not asked again and again.
  fake.unplug(SERIAL);
  await driver.scan();
  fake.replug(SERIAL);
  await scanToTheEnd(driver);
  assert.equal(await woken(first!.wake()), 1);
  fake.phones[WIFI]!.shell['input keyevent KEYCODE_WAKEUP'] = new Error('Injecting input events is not allowed');
  clock.ms += 20_000;
  await assert.rejects(other!.wake(), failsWith('internal', /not allowed/));
  assert.equal(await woken(other!.wake()), 1);

  // A second use does not begin while the screen is still coming on.
  const slow = slowAdb(fake);
  const patient = newDriver(slow.exec);
  await scanToTheEnd(patient);
  const handle = await patient.acquire(`${SERIAL}:chrome`);
  slow.hold('KEYCODE_WAKEUP');
  let done = 0;
  const uses = [handle.wake(), handle.wake()].map((use) => use.then(() => { done++; }));
  await sleep(50);
  assert.equal(done, 0);
  slow.release();
  await Promise.all(uses);
});

test('an application brought to the front is shown even if the user has just turned the screen off', async (t) => {
  const { fake, driver } = setUp({ [SERIAL]: {
    sockets: { [CHROME]: await versionPort(t, { 'Android-Package': 'com.android.chrome' }) },
    browsers: { 'com.android.chrome': () => {} },
  } });
  await driver.scan();
  const handle = await driver.acquire(`${SERIAL}:chrome`);
  await handle.wake();
  assert.equal(fake.received('KEYCODE_WAKEUP').length, 1);
  await handle.bringToFront!();
  assert.equal(fake.received('KEYCODE_WAKEUP').length, 2);
  fake.phones[SERIAL]!.shell['input keyevent KEYCODE_WAKEUP'] = new Error('Injecting input events is not allowed');
  await handle.bringToFront!();
  assert.equal(fake.received('am start').length, 2);
});

test('pressKey sends a key of Android in one command, and back only to a browser that has the focus', async (t) => {
  const { fake, driver } = setUp({ [SERIAL]: { sockets: { [CHROME]: await versionPort(t, {}) } } });
  await driver.scan();
  const phone = fake.phones[SERIAL]!;
  const pressed: string[] = [];
  phone.onKey = (key) => pressed.push(key);
  const { pressKey } = await driver.acquire(`${SERIAL}:chrome`);
  for (const [key, seen, expected] of [
    ['back', ['com.android.chrome'], 'KEYCODE_BACK'],
    // This version of Android does not say what is on the screen.
    ['back', undefined, 'KEYCODE_BACK'],
    ['home-screen', ['com.example.app'], 'KEYCODE_HOME'], ['recents', [], 'KEYCODE_APP_SWITCH'],
  ] as const) {
    phone.seen = seen && [...seen];
    const { length } = fake.commands;
    await pressKey!(key);
    assert.deepEqual([pressed.splice(0), fake.commands.length], [[expected], length + 1]);
  }
  // In front, beside it on a shared screen, or none at all.
  for (const seen of [['com.example.app'], ['com.example.app', 'com.android.chrome'], []]) {
    phone.seen = seen;
    const refusal = failsWith('browser_not_running', /^Chrome on SM-S901U did not have the focus/);
    await assert.rejects(pressKey!('back'), refusal);
  }
  assert.deepEqual(pressed, []);
});

test('the shell of a phone can read the command that checks what is in front', { skip: !hasShell }, () => {
  const lookAt = (name: string) => (
    `dumpsys() { cat <<'END'\n${adbFixture(`recorded-activities-${name}.txt`).trimEnd()}\nEND\n}; `
  );
  const run = (script: string) => String(execFileSync('sh', ['-c', script])).trim();
  const command = onlyInFront('com.brave.browser', 'echo pressed');
  assert.equal(run(lookAt('browser-in-front') + command), 'pressed');
  for (const name of ['home-screen', 'other-app']) assert.equal(run(lookAt(name) + command), 'cdphone-not-in-front');
  assert.equal(run(`dumpsys() { :; }; ${command}`), 'pressed');
});

test('openUrl quotes the URL for the device shell', async (t) => {
  const { fake, driver } = setUp({ [SERIAL]: { sockets: { [CHROME]: await versionPort(t, {}) } } });
  await driver.scan();
  const url = "http://localhost:4780/l'été.html?a=1&b=$(reboot)#top";
  await (await driver.acquire(`${SERIAL}:chrome`)).openUrl(url);
  const command = fake.commands.at(-1) ?? '';
  const expected = `am start -a android.intent.action.VIEW -d ${quoteForPosix(url)} -p com.android.chrome`;
  assert.ok(command.startsWith(`${SERIAL} shell ${expected}`), command);
});

test('openUrl fails when the phone does not open the address', async (t) => {
  const { fake, driver } = setUp({ [SERIAL]: { sockets: { [CHROME]: await versionPort(t, {}) } } });
  await driver.scan();
  const handle = await driver.acquire(`${SERIAL}:chrome`);
  await handle.openUrl('odd:address');
  const command = "am start -a android.intent.action.VIEW -d 'odd:address' -p com.android.chrome";
  const message = 'Error: Activity not started, unable to resolve Intent { dat=odd:address }';
  // Printed by some versions of Android, written on the error output with an exit code by others.
  for (const answer of [`Starting: Intent { dat=odd:address }\n${message}\n`, new Error(message)]) {
    fake.phones[SERIAL]!.shell[command] = answer;
    await assert.rejects(handle.openUrl('odd:address'), failsWith('navigation_failed', /unable to resolve/));
  }
});

test('deviceInfo merges getprop values and the GLES line', async (t) => {
  const properties = {
    'ro.product.manufacturer': 'samsung',
    'ro.product.model': 'SM-S901U',
    'ro.build.version.release': '14',
    'ro.build.version.sdk': '34',
    'ro.soc.model': 'SM8450',
    'ro.board.platform': 'taro',
    'ro.hardware': 'qcom',
    'ro.empty': '',
  };
  const getprop = Object.entries(properties).map(([name, value]) => `[${name}]: [${value}]\n`).join('');
  const { fake, driver } = setUp({
    [SERIAL]: {
      sockets: { [CHROME]: await versionPort(t, {}) },
      shell: {
        getprop,
        'dumpsys SurfaceFlinger': adbFixture('surfaceflinger.txt'),
        'wm density': 'Physical density: 450\nOverride density: 420\n',
        'wm size': 'Physical size: 1080x2340\n',
      },
    },
  });
  await driver.scan();
  const handle = await driver.acquire(`${SERIAL}:chrome`);
  const expected = {
    name: 'SM-S901U',
    manufacturer: 'samsung',
    model: 'SM-S901U',
    androidVersion: '14',
    sdk: 34,
    soc: 'SM8450',
    hardware: 'qcom',
    gles: {
      vendor: 'Qualcomm',
      renderer: 'Adreno (TM) 730',
      version: 'OpenGL ES 3.2 V@0615.65 (GIT@3ca3a34f72, I8c5f95be32, 1662550425) (Date:09/07/22)',
    },
    density: 420,
    size: '1080x2340',
  };
  assert.deepEqual(await handle.deviceInfo(), expected);

  // Android gives the model of the processor since version 12.
  fake.phones[SERIAL]!.shell.getprop = getprop.replace('[ro.soc.model]: [SM8450]\n', '');
  assert.deepEqual(await handle.deviceInfo(), { ...expected, soc: 'taro' });
});

test('a phone has the name that it is sold under, or else its model, asked for once per connection', async (t) => {
  const model = { 'ro.product.model': '23129RAA4G' };
  const sockets = { [CHROME]: await versionPort(t, {}) };
  const shell = { 'dumpsys SurfaceFlinger': '', 'wm density': '', 'wm size': '' };
  const { fake, driver } = setUp({
    A: { sockets, shell, properties: { ...model, 'ro.product.marketname': 'Redmi Note 13' } },
    B: { locked: true, properties: { ...model, 'ro.product.marketname': '', 'ro.config.marketing_name': 'P30 Pro ' } },
    C: { properties: model },
    // This one does not tell, and adb has the model with underscores.
    D: { model: 'Pixel_8', shell: { getprop: new Error('getprop: not found') } },
    E: { state: 'unauthorized' },
  });
  const labels = async () => (await driver.scan()).devices.map(({ label }) => label);
  assert.deepEqual(await labels(), ['Redmi Note 13', 'P30 Pro', '23129RAA4G', 'Pixel 8', 'E']);
  await driver.scan();
  assert.equal(fake.received('getprop').length, 4);
  const { name, model: known } = await (await driver.acquire('A:chrome')).deviceInfo();
  assert.deepEqual([name, known], ['Redmi Note 13', '23129RAA4G']);

  // Another emulator can come with the serial number of the one before.
  fake.unplug('C');
  await driver.scan();
  fake.replug('C');
  fake.phones.C!.properties = { 'ro.product.model': 'Pixel 9' };
  assert.equal((await labels()).at(-1), 'Pixel 9');
});

test('a phone unplugged while its name is asked for is offline', async () => {
  const { driver } = setUp({ [SERIAL]: { shell: { getprop: new Error(`adb: device '${SERIAL}' not found`) } } });
  assert.equal((await driver.scan()).devices[0]?.state, 'offline');
});

test('screenCapture returns the image of the screen', async (t) => {
  const screen = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAC0lEQVR4nGNgwAQAABQAAX3+Hu4AAAAASUVORK5CYII=',
    'base64',
  );
  const { driver } = setUp({ [SERIAL]: { screen, sockets: { [CHROME]: await versionPort(t, {}) } } });
  await driver.scan();
  assert.ok((await (await driver.acquire(`${SERIAL}:chrome`)).screenCapture()).equals(screen));
});

test('isLocked asks the phone each time, and also tells a screen that is off', async (t) => {
  const { fake, driver } = setUp({ [SERIAL]: { sockets: { [CHROME]: await versionPort(t, {}) } } });
  await driver.scan();
  const handle = await driver.acquire(`${SERIAL}:chrome`);
  const phone = fake.phones[SERIAL]!;
  assert.equal(await handle.isLocked(), false);
  phone.locked = true;
  assert.equal(await handle.isLocked(), true);
  phone.locked = false;
  phone.shell[DUMPSYS] = adbFixture('dumpsys-window-unlocked.txt').replace('mAwake=true', 'mAwake=false');
  assert.equal(await handle.isLocked(), true);

  fake.unplug(SERIAL);
  await assert.rejects(handle.isLocked(), failsWith('device_offline'));
});

test('a screen that is off without being locked does not take the target away', async (t) => {
  const off = adbFixture('dumpsys-window-unlocked.txt').replace('mAwake=true', 'mAwake=false');
  const sockets = { [CHROME]: await versionPort(t, {}) };
  const { driver } = setUp({ [SERIAL]: { sockets, shell: { [DUMPSYS]: off } } });
  assert.equal((await driver.scan()).targets.length, 1);
});

test('device unplugged between scan and acquire → device_offline, retryable', async (t) => {
  const { fake, driver } = setUp({ [SERIAL]: { sockets: { [CHROME]: await versionPort(t, {}) } } });
  await driver.scan();
  const before = await driver.acquire(`${SERIAL}:chrome`);
  fake.unplug(SERIAL);
  await assert.rejects(driver.acquire(`${SERIAL}:chrome`).then((handle) => handle.wake()), offline);
  await assert.rejects(before.cdpBase(), offline);

  await driver.scan();
  await assert.rejects(driver.acquire(`${SERIAL}:chrome`), unplugged(SERIAL));
  await assert.rejects(before.cdpBase(), unplugged(SERIAL));
  await assert.rejects(driver.acquire('unknown:chrome'), failsWith('target_not_found', /unknown:chrome/));
});

test('device replugged → next scan lists the target again', async (t) => {
  const { fake, driver } = setUp({ [SERIAL]: { sockets: { [CHROME]: await versionPort(t, {}) } } });
  const before = await driver.scan();
  const handle = await driver.acquire(`${SERIAL}:chrome`);
  fake.unplug(SERIAL);
  assert.deepEqual(await driver.scan(), { devices: [], targets: [] });

  fake.replug(SERIAL);
  assert.deepEqual(await driver.scan(), before);
  assert.equal(fake.reverses.size, 1);
  await handle.wake();
  await handle.cdpBase();
  assert.equal(fake.forwards.size, 1);
});

test('a target cannot be used until its phone, plugged in again, has been looked at', async (t) => {
  let hold = (answer: () => void) => answer();
  const base = await serve(t, {
    '/json/version': (_req, res) => hold(() => res.end('{"Browser":"Chrome/120.0.6099.43"}')),
  });
  const { fake, driver } = setUp({ [SERIAL]: { sockets: { [CHROME]: Number(new URL(base).port) } } });
  await driver.scan();
  const handle = await driver.acquire(`${SERIAL}:chrome`);
  fake.unplug(SERIAL);
  await driver.scan();
  await assert.rejects(handle.cdpBase(), unplugged(SERIAL));

  fake.replug(SERIAL);
  const asked = new Promise<() => void>((resolve) => { hold = resolve; });
  const scan = driver.scan();
  const answer = await Promise.race([asked, scan.then(() => undefined)]);
  await assert.rejects(handle.cdpBase(), notAnswering('SM-S901U'));
  answer?.();
  await scan;
  assert.equal(await handle.cdpBase(), base);
});

test('a browser closed on the phone → browser_not_running', async (t) => {
  const { fake, driver } = setUp({
    [SERIAL]: { sockets: { [CHROME]: await versionPort(t, {}) }, browsers: { 'com.android.chrome': () => {} } },
  });
  await driver.scan();
  const handle = await driver.acquire(`${SERIAL}:chrome`);
  fake.phones[SERIAL]!.sockets = {};
  await driver.scan();
  await assert.rejects(handle.cdpBase(), (e: ToolError) => {
    assert.match(e.hint, /"cdphone open <url> -t R5CT1234:chrome", which also opens this browser/);
    return failsWith('browser_not_running', /^Chrome is not open on SM-S901U$/)(e);
  });
  const isClosed = failsWith('browser_not_running', /^Brave is not open on SM-S901U$/);
  await assert.rejects(driver.acquire(`${SERIAL}:brave`), isClosed);
});

test('a phone unplugged in the middle of a scan is offline, not without a browser', async () => {
  const { driver } = setUp({ [SERIAL]: { shell: { 'cat /proc/net/unix': '' } }, B: {} });
  const { devices } = await driver.scan();
  assert.deepEqual(devices.map(({ serial, state }) => [serial, state]), [[SERIAL, 'offline'], ['B', 'no_browser']]);
});

test('a phone that fails in another way is unavailable, with the error, and does not hide the others', async () => {
  const shell = { 'cat /proc/net/unix': new Error('cat: /proc/net/unix: Permission denied') };
  const { driver } = setUp({ [SERIAL]: { shell }, B: {} });
  const { devices } = await driver.scan();
  assert.deepEqual(devices.map(({ state }) => state), ['unavailable', 'no_browser']);
  assert.equal(devices[0]?.error?.code, 'internal');
  assert.match(devices[0]?.error?.message ?? '', /Permission denied/);
  assert.equal(devices[0]?.hint, devices[0]?.error?.hint);
});

test('a target of a phone that could not be looked at gives the problem of the phone', async (t) => {
  const port = await versionPort(t, {});
  const cases: [shell: Record<string, string | Error>, code: ErrorCode, message: RegExp, hint: RegExp][] = [
    [{ 'cat /proc/net/unix': new Error('cat: /proc/net/unix: Permission denied') },
      'internal', /Permission denied/, /^Run this command in a terminal/],
    [{ [DUMPSYS]: new Error('cmd: Failure calling service window: Broken pipe') },
      'internal', /Broken pipe/, /^Wait a few seconds/],
    [{ 'cat /proc/net/unix': new Error('adb: device unauthorized.') },
      'device_unauthorized', /^The phone SM-S901U /, /accept the USB debugging request/],
    // While the phone is starting, dumpsys only says on the error output that the service does not exist.
    [{ [DUMPSYS]: '' },
      'timeout', /^The phone SM-S901U did not say whether it is locked$/, /^Wait a few seconds.*plug it back in/],
  ];
  for (const [shell, code, message, hint] of cases) {
    const { fake, clock, driver } = setUp({ [SERIAL]: { sockets: { [CHROME]: port }, shell } });
    const { devices: [status] } = await driver.scan();
    await assert.rejects(driver.acquire(`${SERIAL}:chrome`), (e: ToolError) => {
      assert.match(e.hint, hint);
      assert.equal(e.hint, status?.hint);
      if (status?.error) assert.deepEqual(e.toBody(), status.error);
      return failsWith(code, message)(e);
    });

    fake.phones[SERIAL]!.shell = {};
    clock.ms += 10_000;
    await driver.scan();
    assert.equal(await (await driver.acquire(`${SERIAL}:chrome`)).cdpBase(), `http://127.0.0.1:${port}`);
  }
});

test('a phone that stops answering does not delay the others, and keeps its last known state', async (t) => {
  const port = await versionPort(t, {});
  const { fake, newDriver } = setUp({ A: { sockets: { [CHROME]: port } }, B: { sockets: { [CHROME]: port } } });
  const { exec, hold, release } = slowAdb(fake);
  const driver = newDriver(exec);
  const { devices: [ready] } = await driver.scan();
  assert.equal(ready?.state, 'ready');

  hold('-s A ');
  fake.phones.A!.sockets = {};
  fake.phones.B!.sockets = {};
  const startedAt = performance.now();
  const { devices, targets } = await driver.scan();
  const elapsed = performance.now() - startedAt;
  assert.ok(elapsed > 1900 && elapsed < 8000, `${elapsed} ms`);
  assert.deepEqual(devices[0], ready);
  assert.equal(devices[1]?.state, 'no_browser');
  assert.deepEqual(targets.map(({ id }) => id), ['A:chrome']);

  const asked = fake.received('A ').length;
  await driver.scan();
  assert.equal(fake.received('A ').length, asked, 'the phone was asked again before it answered');

  // What is read in the end counts, even if no scan was waiting for it any more.
  release();
  while (fake.received('A shell cat /proc/net/unix').length < 2) await sleep(5);
  await sleep(50);
  hold('-s A ');
  assert.deepEqual((await driver.scan()).devices.map(({ state }) => state), ['no_browser', 'no_browser']);
  release();
});

test('a phone that has never answered does not hide the others, and is ready once it does', async (t) => {
  const port = await versionPort(t, {});
  const { fake, newDriver } = setUp({ A: { sockets: { [CHROME]: port } }, B: { sockets: { [CHROME]: port } } });
  const { exec, hold, release } = slowAdb(fake);
  const driver = newDriver(exec);
  hold('-s A ');
  const { devices: [status, other], targets } = await driver.scan();
  assert.deepEqual([status?.state, status?.error?.code, status?.error?.retryable], ['unavailable', 'timeout', true]);
  assert.match(status?.hint ?? '', /Wait a few seconds/);
  // All that is known of it is the model that adb gives.
  assert.deepEqual([status?.label, status?.error?.message], ['SM S901U', 'The phone SM S901U has not answered yet']);
  assert.equal(other?.state, 'ready');
  assert.deepEqual(targets.map(({ id }) => id), ['B:chrome']);
  await assert.rejects(driver.acquire('A:chrome'), notAnswering('SM S901U'));

  release();
  assert.deepEqual((await scanToTheEnd(driver)).devices.map(({ state }) => state), ['ready', 'ready']);
  assert.equal(await (await driver.acquire('A:chrome')).cdpBase(), `http://127.0.0.1:${port}`);
});

test('the first scan waits longer for a phone that is alone', async (t) => {
  const { fake, newDriver } = setUp({ [SERIAL]: { sockets: { [CHROME]: await versionPort(t, {}) } } });
  const { exec, hold, release } = slowAdb(fake);
  hold(DUMPSYS);
  const scan = newDriver(exec).scan();
  await sleep(2500);
  release();
  assert.equal((await scan).devices[0]?.state, 'ready');
});

test('what a phone answered before it was unplugged does not count once it is plugged in again', async (t) => {
  let version = '120.0.6099.43';
  const base = await serve(t, { '/json/version': (_req, res) => res.end(`{"Browser":"Chrome/${version}"}`) });
  const { fake, newDriver } = setUp({ A: { sockets: { [CHROME]: Number(new URL(base).port) } }, B: {} });
  const { exec, hold, release } = slowAdb(fake);
  const driver = newDriver(exec);
  const before = await driver.scan();
  const handle = await driver.acquire('A:chrome');

  hold('-s A shell cat /proc/net/unix');
  assert.deepEqual(await driver.scan(), before);
  fake.unplug('A');
  assert.deepEqual((await driver.scan()).devices.map(({ serial }) => serial), ['B']);
  await assert.rejects(handle.cdpBase(), unplugged('A'));
  // Plugged in again, it is not asked anything before the first look ends. Its former state says nothing any more.
  fake.replug('A');
  const again = (await driver.scan()).devices.find(({ serial }) => serial === 'A');
  // The other one has the same name.
  const isUnknown = notAnswering('SM-S901U (A)');
  assert.equal(again?.state, 'unavailable');
  assert.equal(again.error?.message, 'The phone SM-S901U (A) has not answered yet');
  await assert.rejects(handle.cdpBase(), isUnknown);
  release();
  await sleep(50);
  await assert.rejects(handle.cdpBase(), isUnknown);
  await assert.rejects(driver.acquire('A:chrome'), isUnknown);

  version = '121.0.6167.85';
  const { targets } = await scanToTheEnd(driver);
  assert.deepEqual(targets.map(({ id, browser }) => [id, browser.version]), [['A:chrome', version]]);
  assert.equal(await handle.cdpBase(), base);
});

test('a phone found offline stays so while the next scan looks at it again', async () => {
  const { fake, newDriver } = setUp({ A: { shell: { 'cat /proc/net/unix': '' } }, B: {} });
  const { exec, hold, release } = slowAdb(fake);
  const driver = newDriver(exec);
  await driver.scan();
  await assert.rejects(driver.acquire('A:chrome'), unplugged('A'));
  hold('-s A ');
  assert.equal((await driver.scan()).devices[0]?.state, 'offline');
  await assert.rejects(driver.acquire('A:chrome'), unplugged('A'));
  release();
});

test('a browser that answers after its phone was unplugged does not bring the phone back', async (t) => {
  let answer = () => {};
  const base = await serve(t, {
    '/json/version': (_req, res) => { answer = () => res.end('{"Browser":"Chrome/120.0.6099.43"}'); },
  });
  const { fake, driver } = setUp({ A: { sockets: { [CHROME]: Number(new URL(base).port) } }, B: {} });
  await driver.scan();
  fake.unplug('A');
  await driver.scan();
  await assert.rejects(driver.acquire('A:chrome'), unplugged('A'));
  answer();
  await sleep(200);
  await assert.rejects(driver.acquire('A:chrome'), unplugged('A'));
});

test('stop waits for a phone that is still being changed, and gives it its setting back', async () => {
  const { fake, store, newDriver } = setUp({ A: { stayOn: '0' }, B: { stayOn: '5' } });
  const { exec, hold, release } = slowAdb(fake);
  const driver = newDriver(exec);
  await driver.scan();
  hold(`-s A shell settings get ${STAY_ON}`);
  await use(driver, 'A', 'B');
  assert.deepEqual(Object.values(fake.phones).map(({ stayOn }) => stayOn), ['0', '2']);
  const stop = driver.stop();
  release();
  await stop;
  await sleep(50);
  assert.deepEqual(Object.values(fake.phones).map(({ stayOn }) => stayOn), ['0', '5']);
  assert.deepEqual([store.saved, fake.held], [{}, 0]);
  assert.equal(fake.reverses.size, 0);
});

test('scans asked for at the same time run once', async () => {
  const { fake, driver } = setUp({ [SERIAL]: { stayOn: '0' } });
  const [first, second] = await Promise.all([driver.scan(), driver.scan()]);
  assert.deepEqual(first, second);
  assert.equal(fake.received('devices').length, 1);
  assert.equal(fake.received(DUMPSYS).length, 1);
});

test('stop waits for a scan in progress, and later scans leave the phone alone', async () => {
  const { fake, store, driver } = setUp({ [SERIAL]: { stayOn: '0' } });
  const scan = driver.scan();
  await driver.stop();
  await scan;
  assert.equal(fake.phones[SERIAL]?.stayOn, '0');
  assert.deepEqual(store.saved, {});
  assert.equal(fake.reverses.size, 0);
  assert.deepEqual(await driver.scan(), { devices: [], targets: [] });
  assert.equal(fake.phones[SERIAL]?.stayOn, '0');
});
