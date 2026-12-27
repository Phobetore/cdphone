import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Adb, type Exec } from '../src/adb/adb.js';
import { quoteForDeviceShell } from '../src/adb/parse.js';
import { listTargets } from '../src/cdp/http.js';
import { ToolError, type ErrorCode } from '../src/core/errors.js';
import { createAndroidDriver } from '../src/drivers/android.js';
import type { Driver } from '../src/drivers/types.js';
import { sharedChrome } from './helpers/chrome.js';
import { failsWith } from './helpers/errors.js';
import { adbFixture, FakeAdb, slowAdb, type FakePhone } from './helpers/fake-adb.js';
import { serve } from './helpers/page.js';

const SERIAL = 'R5CT1234';
const WIFI = '192.168.1.20:5555';
const CHROME = 'chrome_devtools_remote';
const DUMPSYS = 'dumpsys window';
const LOCK_CHECK = `${DUMPSYS} && echo cdphone-end`;
const STAY_ON = 'global stay_on_while_plugged_in';

type Saved = Record<string, string>;

/** A driver on a fake adb, with a clock that the test moves and settings that outlive the driver. */
function setUp(
  phones: Record<string, Partial<FakePhone>>,
  opts: { reversePorts?: number[]; saved?: Saved; forwards?: Record<string, number> } = {},
) {
  const fake = new FakeAdb(phones);
  const clock = { ms: 0 };
  const store = { saved: opts.saved ?? {}, forwards: opts.forwards ?? {} };
  const newDriver = (exec = fake.exec) => createAndroidDriver({
    adb: new Adb(exec, 5000),
    reversePorts: opts.reversePorts ?? [4780],
    savedSettings: {
      read: async () => ({ ...store.saved }),
      write: async (values) => { store.saved = values; },
    },
    savedForwards: {
      read: async () => ({ ...store.forwards }),
      write: async (ports) => { store.forwards = ports; },
    },
    now: () => clock.ms,
  });
  return { fake, clock, store, newDriver, driver: newDriver() };
}

/** Scans until every phone has been looked at to the end. */
async function scanToTheEnd(driver: Driver) {
  for (;;) {
    const result = await driver.scan();
    if (!result.devices.some(({ error }) => error?.code === 'timeout')) return result;
  }
}

/** The port of something that answers /json/version like a browser of a phone. */
async function versionPort(t: TestContext, version: Record<string, string>): Promise<number> {
  const answer = JSON.stringify({ Browser: 'Chrome/120.0.6099.43', ...version });
  return Number(new URL(await serve(t, { '/json/version': answer })).port);
}

const offline = (e: ToolError) => failsWith('device_offline')(e) && e.retryable;

/** The error for a phone that the last scan did not find. */
const unplugged = (serial: string) => (e: ToolError) => {
  failsWith('device_offline', new RegExp(`^The phone ${serial} is no longer connected$`))(e);
  assert.match(e.hint, /^Unplug the phone and plug it back in/);
  return e.retryable;
};

/** The error for a phone that is plugged in, as long as nothing is known of it. */
const notAnswering = (serial: string) => (e: ToolError) => {
  failsWith('timeout', new RegExp(`^The phone ${serial} has not answered yet$`))(e);
  assert.match(e.hint, /^Wait a few seconds, then run the command again\./);
  return e.retryable;
};

test('a ready device with a chrome socket yields target SERIAL:chrome with its version', async (t) => {
  const chrome = await sharedChrome(t);
  if (!chrome) return;
  const { driver } = setUp({ [SERIAL]: { sockets: { [CHROME]: chrome.port } } });
  await driver.start();
  const { devices, targets } = await driver.scan();

  assert.deepEqual(devices, [{ serial: SERIAL, label: 'SM S901U', driver: 'android', state: 'ready' }]);
  assert.equal(targets.length, 1);
  const [target] = targets;
  assert.match(target?.browser.version ?? '', /^\d+\.\d+\.\d+\.\d+$/);
  assert.deepEqual(target, {
    id: `${SERIAL}:chrome`,
    driver: 'android',
    serial: SERIAL,
    browser: { slug: 'chrome', name: 'Chrome', version: target?.browser.version, package: 'com.android.chrome' },
    capabilities: { cdp: true, eval: true, screenshot: ['page', 'screen'], touch: 'real', thermal: true },
  });

  const handle = await driver.acquire(`${SERIAL}:chrome`);
  assert.deepEqual(handle.descriptor, target);
  assert.ok((await listTargets(await handle.cdpBase(), 10_000)).length > 0);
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
  const isLocked = (e: unknown) => failsWith('device_locked', /R5CT1234 is locked/)(e)
    && /Unlock the phone once, then wait 10 seconds/.test((e as ToolError).hint);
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
    ['reverse tcp:4780', TIMED_OUT, /did not finish/],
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

test('no devtools socket → status no_browser', async () => {
  const { driver } = setUp({ [SERIAL]: {} });
  const { devices, targets } = await driver.scan();
  assert.deepEqual(targets, []);
  assert.equal(devices[0]?.state, 'no_browser');
  assert.match(devices[0]?.hint ?? '', /Open Chrome on the phone/);
});

test('first sight saves stay_on_while_plugged_in, sets stayon usb, adds reverse; stop restores all', async (t) => {
  const port = await versionPort(t, {});
  const { fake, store, driver } = setUp(
    { [SERIAL]: { stayOn: '5', sockets: { [CHROME]: port } } },
    { reversePorts: [4780, 5173] },
  );
  await driver.start();
  assert.deepEqual(fake.commands, []);
  await driver.scan();
  assert.equal(fake.phones[SERIAL]?.stayOn, '2');
  assert.deepEqual(store.saved, { [SERIAL]: '5' });
  assert.deepEqual([...fake.reverses].sort(), [`${SERIAL} tcp:4780 tcp:4780`, `${SERIAL} tcp:5173 tcp:5173`]);
  assert.deepEqual([...fake.forwards], [`${SERIAL} tcp:${port} localabstract:${CHROME}`]);

  await driver.scan();
  assert.equal(fake.received(STAY_ON).length, 1);
  assert.equal(fake.received('svc power').length, 1);

  await driver.stop();
  assert.equal(fake.phones[SERIAL]?.stayOn, '5');
  assert.deepEqual(store.saved, {});
  assert.deepEqual([...fake.reverses, ...fake.forwards], []);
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
  slow.hold('reverse tcp:4781');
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
  assert.deepEqual(valuesWhenSaved, ['1']);
  assert.equal(fake.phones[SERIAL]?.stayOn, '2');
});

test('phones seen at the same time are all saved, even when the first write ends last', async () => {
  const fake = new FakeAdb({ A: { stayOn: '0' }, B: { stayOn: '3' } });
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
  assert.deepEqual(saved, { A: '0', B: '3' });
});

test('after a driver that was killed, the next one restores the value from before both', async () => {
  for (const original of ['0', 'null']) {
    const { fake, store, newDriver, driver } = setUp({ [SERIAL]: { stayOn: original } });
    await driver.start();
    await driver.scan();
    assert.equal(fake.phones[SERIAL]?.stayOn, '2');

    const next = newDriver();
    await next.start();
    await next.scan();
    assert.equal(fake.phones[SERIAL]?.stayOn, '2');
    await next.stop();
    assert.equal(fake.phones[SERIAL]?.stayOn, original);
    assert.deepEqual(store.saved, {});
    const restore = original === 'null' ? `settings delete ${STAY_ON}` : `settings put ${STAY_ON} 0`;
    assert.deepEqual(fake.received(STAY_ON).slice(1), [`${SERIAL} shell ${restore}`]);
  }
});

test('a phone unplugged before stop keeps its saved value for the next time', async () => {
  const { fake, store, newDriver, driver } = setUp({ A: { stayOn: '0' }, B: { stayOn: '3' } });
  await driver.start();
  await driver.scan();
  assert.deepEqual(store.saved, { A: '0', B: '3' });
  fake.unplug('B');
  await assert.rejects(driver.stop(), failsWith('device_offline', /The phone B /));
  assert.deepEqual(store.saved, { B: '3' });
  assert.equal(fake.phones.A?.stayOn, '0');

  fake.replug('B');
  const next = newDriver();
  await next.start();
  await next.scan();
  await next.stop();
  assert.equal(fake.phones.B?.stayOn, '3');
  assert.deepEqual(store.saved, {});
});

test('stop releases every phone, then names those that refused to have their setting restored', async (t) => {
  const refusal = new Error('java.lang.SecurityException: Permission denial: writing to settings');
  const port = await versionPort(t, {});
  const refuses = (original: string) => ({
    stayOn: original,
    sockets: { [CHROME]: port },
    shell: { [original === 'null' ? `settings delete ${STAY_ON}` : `settings put ${STAY_ON} ${original}`]: refusal },
  });
  const { fake, store, newDriver, driver } = setUp({ A: refuses('0'), B: { stayOn: '3' }, C: refuses('null') });
  await driver.scan();
  await assert.rejects(driver.stop(), (e: ToolError) => {
    assert.match(e.message, /The phone A .*SecurityException/);
    assert.match(e.message, /The phone C .*SecurityException/);
    assert.doesNotMatch(e.message, /The phone B /);
    assert.match(e.hint, /"cdphone up", then "cdphone down"/);
    return true;
  });
  assert.deepEqual(Object.values(fake.phones).map(({ stayOn }) => stayOn), ['2', '3', '2']);
  assert.deepEqual(store.saved, { A: '0', C: 'null' });
  assert.deepEqual([...fake.reverses, ...fake.forwards], []);

  for (const phone of Object.values(fake.phones)) phone.shell = {};
  const next = newDriver();
  await next.start();
  await next.scan();
  await next.stop();
  assert.deepEqual(Object.values(fake.phones).map(({ stayOn }) => stayOn), ['0', '3', 'null']);
  assert.deepEqual(store.saved, {});
});

test('stop has nothing to say about a phone that kept its own setting', async () => {
  const refusal = new Error('java.lang.SecurityException: Permission denial: writing to settings');
  const shell = { 'svc power stayon usb': refusal, [`settings put ${STAY_ON} 5`]: refusal };
  // The second time, the saved value comes from a driver that was killed.
  const histories: Saved[] = [{}, { A: '5', B: '5' }];
  for (const saved of histories) {
    const { fake, store, driver } = setUp({ A: { stayOn: '5', shell }, B: { stayOn: '5', shell } }, { saved });
    await driver.start();
    await driver.scan();
    assert.deepEqual(store.saved, { A: '5', B: '5' });
    fake.unplug('B');
    await driver.stop();
    assert.deepEqual(store.saved, {});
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
  isFull = true;
  await assert.rejects(driver.stop(), failsWith('internal', /^ENOSPC/));
  assert.equal(fake.phones[SERIAL]?.stayOn, '0');
});

test('a phone connected by USB and over Wi-Fi gets back the value from before both', async () => {
  for (const isWifiFirst of [false, true]) {
    for (const arrival of ['together', 'later']) {
      const { fake, clock, store, newDriver } = setUp({ [SERIAL]: { stayOn: '5', androidId: '9f3c2b7a51d0e846' } });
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
      connect([first, second]);
      clock.ms += 2000;
      assert.equal((await driver.scan()).devices.length, 2);
      assert.deepEqual(store.saved, { '9f3c2b7a51d0e846': '5' });

      await driver.stop();
      assert.equal(phone.stayOn, '5', `${first} first, the other ${arrival}`);
      assert.equal(fake.received(`settings put ${STAY_ON}`).length, 1);
      assert.deepEqual(store.saved, {});
    }
  }
});

test('a phone unplugged before stop gets its setting back over Wi-Fi', async () => {
  const { fake, store, driver } = setUp({ [SERIAL]: { stayOn: '0' } });
  const phone = fake.phones[WIFI] = fake.phones[SERIAL]!;
  await driver.scan();
  fake.unplug(SERIAL);
  await driver.stop();
  assert.equal(phone.stayOn, '0');
  assert.deepEqual(store.saved, {});
});

test('phones without an identifier are told apart by their serial number', async () => {
  const { fake, store, driver } = setUp({
    A: { stayOn: '0', androidId: 'null' },
    B: { stayOn: '3', androidId: 'null' },
  });
  await driver.scan();
  assert.deepEqual(store.saved, { A: '0', B: '3' });
  await driver.stop();
  assert.deepEqual(Object.values(fake.phones).map(({ stayOn }) => stayOn), ['0', '3']);
});

test('the setting of a phone is left alone until the phone can be identified', async () => {
  const { fake, clock, store, driver } = setUp({
    [SERIAL]: { stayOn: '0', androidId: '9f3c2b7a51d0e846', shell: { 'settings get secure android_id': '' } },
  });
  await driver.scan();
  assert.equal(fake.phones[SERIAL]?.stayOn, '0');
  assert.deepEqual(store.saved, {});

  fake.phones[SERIAL]!.shell = {};
  clock.ms += 10_000;
  await driver.scan();
  assert.equal(fake.phones[SERIAL]?.stayOn, '2');
  assert.deepEqual(store.saved, { '9f3c2b7a51d0e846': '0' });
});

test('stop restores a setting that changed although the command did not end in time', async () => {
  const { fake, store, newDriver } = setUp({ [SERIAL]: { stayOn: '0' } });
  const driver = newDriver(async (args, opts) => {
    const result = await fake.exec(args, opts);
    if (args.at(-1) === 'svc power stayon usb') throw new ToolError('timeout', 'adb did not finish within 5000 ms');
    return result;
  });
  await driver.scan();
  assert.equal(fake.phones[SERIAL]?.stayOn, '2');
  await driver.stop();
  assert.equal(fake.phones[SERIAL]?.stayOn, '0');
  assert.deepEqual(store.saved, {});
});

test('a saved value that is not a setting is never sent to the phone', async () => {
  const { fake, driver } = setUp({ [SERIAL]: { stayOn: '1' } }, { saved: { [SERIAL]: '0; reboot' } });
  await driver.start();
  await driver.scan();
  await driver.stop();
  assert.deepEqual(fake.received('reboot'), []);
  assert.equal(fake.phones[SERIAL]?.stayOn, '1');
});

test('a phone that refuses the screen setting can still be used, and its status says so', async (t) => {
  const port = await versionPort(t, {});
  const refusal = new Error('java.lang.SecurityException: Permission denial: writing to settings');
  const { fake, clock, driver } = setUp({
    [SERIAL]: { sockets: { [CHROME]: port }, shell: { 'svc power stayon usb': refusal } },
  });
  const { devices: [status], targets } = await driver.scan();
  assert.equal(status?.state, 'ready');
  assert.equal(targets.length, 1);
  assert.match(status?.hint ?? '', /screen.*SecurityException/i);

  await driver.scan();
  assert.equal(fake.received('svc power').length, 1);
  // The settings service is not up yet for a moment after a phone restarts.
  fake.phones[SERIAL]!.shell = {};
  clock.ms += 10_000;
  assert.equal((await driver.scan()).devices[0]?.hint, undefined);
  assert.equal(fake.phones[SERIAL]?.stayOn, '2');
});

test('a phone that refuses a port can still be used, and its status names the port until it is open', async (t) => {
  const { fake, clock, driver } = setUp(
    { [SERIAL]: { sockets: { [CHROME]: await versionPort(t, {}) }, takenPorts: [5173] } },
    { reversePorts: [4780, 5173] },
  );
  const { devices: [status], targets } = await driver.scan();
  assert.equal(status?.state, 'ready');
  assert.deepEqual(targets.map(({ id }) => id), [`${SERIAL}:chrome`]);
  assert.match(status?.hint ?? '', /port 5173 .*already in use/i);
  assert.doesNotMatch(status?.hint ?? '', /port 4780/);
  assert.deepEqual([...fake.reverses], [`${SERIAL} tcp:4780 tcp:4780`]);

  fake.phones[SERIAL]!.takenPorts = [];
  clock.ms = 9999;
  assert.deepEqual((await driver.scan()).devices, [status]);
  assert.equal(fake.received('reverse tcp:5173').length, 1);
  assert.equal(fake.received('reverse tcp:4780').length, 2, 'adb may have dropped the port that was open');
  clock.ms = 10_000;
  assert.equal((await driver.scan()).devices[0]?.hint, undefined);
  assert.equal(fake.reverses.size, 2);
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
    if (args.includes('--list')) throw new ToolError('timeout', 'adb did not finish within 5000 ms');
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

test('wake turns the screen on', async (t) => {
  const { fake, driver } = setUp({ [SERIAL]: { sockets: { [CHROME]: await versionPort(t, {}) } } });
  await driver.scan();
  await (await driver.acquire(`${SERIAL}:chrome`)).wake();
  assert.equal(fake.commands.at(-1), `${SERIAL} shell input keyevent KEYCODE_WAKEUP`);
});

test('openUrl quotes the URL for the device shell', async (t) => {
  const { fake, driver } = setUp({ [SERIAL]: { sockets: { [CHROME]: await versionPort(t, {}) } } });
  await driver.scan();
  const url = "http://localhost:4780/l'été.html?a=1&b=$(reboot)#top";
  await (await driver.acquire(`${SERIAL}:chrome`)).openUrl(url);
  const command = fake.commands.at(-1) ?? '';
  const expected = `am start -a android.intent.action.VIEW -d ${quoteForDeviceShell(url)} -p com.android.chrome`;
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
  await assert.rejects(handle.cdpBase(), notAnswering(SERIAL));
  answer?.();
  await scan;
  assert.equal(await handle.cdpBase(), base);
});

test('a browser closed on the phone → browser_not_running', async (t) => {
  const { fake, driver } = setUp({ [SERIAL]: { sockets: { [CHROME]: await versionPort(t, {}) } } });
  await driver.scan();
  const handle = await driver.acquire(`${SERIAL}:chrome`);
  fake.phones[SERIAL]!.sockets = {};
  await driver.scan();
  await assert.rejects(handle.cdpBase(), failsWith('browser_not_running', /R5CT1234:chrome/));
  await assert.rejects(driver.acquire(`${SERIAL}:brave`), failsWith('browser_not_running', /R5CT1234:brave/));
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
      'device_unauthorized', /The phone R5CT1234 /, /accept the USB debugging request/],
    // While the phone is starting, dumpsys only says on the error output that the service does not exist.
    [{ [DUMPSYS]: '' }, 'timeout', /The phone R5CT1234 /, /^Wait a few seconds.*plug it back in/],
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
  assert.equal(other?.state, 'ready');
  assert.deepEqual(targets.map(({ id }) => id), ['B:chrome']);
  await assert.rejects(driver.acquire('A:chrome'), notAnswering('A'));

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
  assert.equal((await driver.scan()).devices.find(({ serial }) => serial === 'A')?.state, 'unavailable');
  await assert.rejects(handle.cdpBase(), notAnswering('A'));
  release();
  await sleep(50);
  await assert.rejects(handle.cdpBase(), notAnswering('A'));
  await assert.rejects(driver.acquire('A:chrome'), notAnswering('A'));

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

test('stop waits for a phone that is still being looked at, and gives it its setting back', async () => {
  const { fake, store, newDriver } = setUp({ A: { stayOn: '0' }, B: { stayOn: '3' } });
  const { exec, hold, release } = slowAdb(fake);
  const driver = newDriver(exec);
  hold(`-s A shell settings get ${STAY_ON}`);
  await driver.scan();
  assert.equal(fake.phones.A?.stayOn, '0');
  const stop = driver.stop();
  release();
  await stop;
  await sleep(50);
  assert.deepEqual(Object.values(fake.phones).map(({ stayOn }) => stayOn), ['0', '3']);
  assert.deepEqual(store.saved, {});
  assert.equal(fake.reverses.size, 0);
});

test('scans asked for at the same time run once', async () => {
  const { fake, driver } = setUp({ [SERIAL]: { stayOn: '0' } });
  const [first, second] = await Promise.all([driver.scan(), driver.scan()]);
  assert.deepEqual(first, second);
  assert.equal(fake.received('devices').length, 1);
  assert.equal(fake.received(STAY_ON).length, 1);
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
