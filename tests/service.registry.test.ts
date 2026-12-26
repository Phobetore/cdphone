import assert from 'node:assert/strict';
import { createServer, type AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { ToolError } from '../src/core/errors.js';
import type { DeviceStatus, Driver, ScanResult, TargetDescriptor } from '../src/drivers/types.js';
import { Registry } from '../src/service/registry.js';
import { cleanUp } from './helpers/cleanup.js';
import { failsWith } from './helpers/errors.js';
import { freePort } from './helpers/network.js';

type Name = Driver['name'];

const target = (id: string, driver: Name = 'android'): TargetDescriptor => ({
  id,
  driver,
  serial: id.slice(0, id.lastIndexOf(':')),
  browser: { slug: 'chrome', name: 'Chrome', version: '120.0.6099.43' },
  capabilities: { cdp: true, eval: true, screenshot: ['page'], touch: 'real', thermal: false },
});

const device = (serial: string, state: DeviceStatus['state'], more: Partial<DeviceStatus> = {}): DeviceStatus => (
  { serial, label: serial, driver: 'android', state, ...more }
);

/** A driver that finds what the test gives, until the test gives something else. */
function fakeDriver(name: Name, targets: TargetDescriptor[] = [], devices: DeviceStatus[] = []) {
  const ready = (found: TargetDescriptor[]) => (
    [...new Set(found.map(({ serial }) => serial))].map((serial) => device(serial, 'ready', { driver: name }))
  );
  const driver = {
    name,
    calls: [] as string[],
    scan: async (): Promise<ScanResult> => {
      driver.calls.push('scan');
      return { devices, targets };
    },
    find: (found: TargetDescriptor[], others: DeviceStatus[] = []) => {
      targets = found;
      devices = [...ready(found), ...others];
    },
    start: async () => { driver.calls.push('start'); },
    stop: async () => {},
    acquire: async (id: string) => ({ descriptor: target(id, name) }) as never,
  };
  driver.find(targets, devices);
  return driver satisfies Driver;
}

const phones = (...ids: string[]) => fakeDriver('android', ids.map((id) => target(id)));
const pc = () => fakeDriver('local', [target('local:default', 'local')]);

async function setUp(drivers: Driver[], opts: {
  aliases?: Record<string, string>; ports?: Record<string, number>; basePort?: number;
} = {}) {
  const { aliases = {}, ports = {}, basePort = 30_000 } = opts;
  const saved: Record<string, number>[] = [];
  const reg = new Registry(drivers, {
    aliases, basePort, ports, savePorts: async (book) => { saved.push(book); },
  });
  await reg.refresh();
  return { reg, saved };
}

const detailsOf = (call: () => unknown) => {
  try {
    call();
  } catch (e) {
    return (e as ToolError).details;
  }
  return assert.fail('it did not fail');
};

test('no selector, one device target, one local target → the device target', async () => {
  const { reg } = await setUp([pc(), phones('A:chrome')]);
  assert.equal(reg.resolve().id, 'A:chrome');
});

test('no selector and no phone → no_device, naming a target of this PC only when there is one', async () => {
  const { reg } = await setUp([pc(), phones()]);
  const hintOf = (registry: Registry) => {
    let hint = '';
    assert.throws(() => registry.resolve(), (e: ToolError) => {
      ({ hint } = e);
      return failsWith('no_device', /^No phone is connected$/)(e);
    });
    assert.match(hint, /data cable.*USB debugging/);
    return hint;
  };
  assert.match(hintOf(reg), /"--target local:default"/);
  assert.equal(reg.resolve('local:default').driver, 'local');

  const { reg: software } = await setUp([fakeDriver('local', [target('local:swiftshader', 'local')]), phones()]);
  assert.match(hintOf(software), /"--target local:swiftshader"/);
  const { reg: alone } = await setUp([phones()]);
  assert.doesNotMatch(hintOf(alone), /--target/);
});

test('a service started without some of the devices says so, and not that something is missing', async () => {
  const { reg: withoutPhones } = await setUp([pc()]);
  assert.throws(() => withoutPhones.resolve(), (e: ToolError) => {
    assert.match(e.hint, /cdphone down.*cdphone up.*--no-android.*android\.enabled.*"--target local:default"/);
    assert.doesNotMatch(e.hint, /cable/);
    return failsWith('no_device', /^The service was started without the phones$/)(e);
  });

  const failing = { ...phones(), scan: async () => { throw new ToolError('adb_not_found', 'adb was not found'); } };
  for (const driver of [failing, phones('A:chrome')]) {
    const { reg } = await setUp([driver]);
    assert.throws(() => reg.resolve('local:default'), (e: ToolError) => {
      assert.match(e.hint, /cdphone down.*cdphone up.*--no-local.*local\.enabled/);
      return failsWith('target_not_found', /^The service was started without the browser of this PC$/)(e);
    });
  }
});

test('no selector, two device targets → target_ambiguous listing both ids', async () => {
  const { reg } = await setUp([pc(), phones('B:chrome', 'A:chrome')]);
  assert.throws(() => reg.resolve(), failsWith('target_ambiguous', /B:chrome, A:chrome/));
  assert.deepEqual(detailsOf(() => reg.resolve()), { candidates: ['B:chrome', 'A:chrome'] });
  assert.equal(reg.resolve('A:chrome').id, 'A:chrome');
});

test('alias resolves; unknown selector → target_not_found with known ids', async () => {
  const { reg } = await setUp([pc(), phones('A:chrome')], { aliases: { s22: 'A:chrome', old: 'Z:chrome' } });
  assert.equal(reg.resolve('s22').id, 'A:chrome');
  assert.deepEqual(reg.list().targets.map(({ id, alias }) => [id, alias]), [
    ['local:default', undefined], ['A:chrome', 's22'],
  ]);
  for (const [selector, id] of [['B:chrome', 'B:chrome'], ['old', 'Z:chrome'], ['A', 'A'], ['constructor', 'constr']]) {
    assert.throws(() => reg.resolve(selector), failsWith('target_not_found', new RegExp(id!)));
    assert.deepEqual(detailsOf(() => reg.resolve(selector)), { known: ['local:default', 'A:chrome'] });
  }
});

const waiting = new ToolError('timeout', 'The phone A has not answered yet', { hint: 'Wait.', retryable: true });

for (const [status, code, hint] of [
  [device('A', 'unauthorized', { hint: 'Accept it.' }), 'device_unauthorized', 'Accept it.'],
  [device('A', 'locked', { hint: 'Unlock it.' }), 'device_locked', 'Unlock it.'],
  [device('A', 'no_browser', { hint: 'Open it.' }), 'browser_not_running', 'Open it.'],
  [device('A', 'offline', { hint: 'Plug it.' }), 'device_offline', 'Plug it.'],
  [device('A', 'unavailable', { hint: 'Wait.', error: waiting.toBody() }), 'timeout', 'Wait.'],
] as const) {
  test(`a phone that is "${status.state}" gives its own error, with or without a selector`, async () => {
    const { reg } = await setUp([pc(), fakeDriver('android', [], [status])]);
    for (const selector of [undefined, 'A:chrome']) {
      assert.throws(() => reg.resolve(selector), (e: ToolError) => {
        failsWith(code, /\bA\b/)(e);
        assert.equal(e.hint, hint);
        return true;
      });
    }
    assert.throws(() => reg.resolve('B:chrome'), failsWith('target_not_found'));
  });
}

test('among phones that cannot be used, the error is that of the one closest to ready', async () => {
  const { reg } = await setUp([fakeDriver('android', [], [
    device('emulator-5554', 'offline'), device('A', 'locked'), device('B', 'unauthorized'),
  ])]);
  assert.throws(() => reg.resolve(), failsWith('device_locked', /\bA\b/));
});

test('a phone that cannot be used does not matter when another one is ready', async () => {
  const android = fakeDriver('android');
  android.find([target('A:chrome')], [device('B', 'locked')]);
  const { reg } = await setUp([android]);
  assert.equal(reg.resolve().id, 'A:chrome');
});

test('a target seen before, then gone → device_offline, retryable', async () => {
  const android = phones('A:chrome', 'A:brave');
  const { reg } = await setUp([pc(), android]);
  android.find([]);
  await reg.refresh();
  for (const selector of ['A:chrome', undefined]) {
    assert.throws(() => reg.resolve(selector), (e: ToolError) => (
      failsWith('device_offline', /^The phone A is no longer connected$/)(e) && e.retryable
    ));
  }
  assert.throws(() => reg.resolve('B:chrome'), failsWith('target_not_found'));
  await assert.rejects(reg.handle('A:chrome'), failsWith('device_offline'));

  android.find([target('A:chrome')]);
  await reg.refresh();
  assert.equal(reg.resolve().id, 'A:chrome');
});

test('a browser closed on a phone still connected → browser_not_running', async () => {
  const android = phones('A:chrome', 'A:brave');
  const { reg } = await setUp([android]);
  android.find([target('A:chrome')]);
  await reg.refresh();
  assert.throws(() => reg.resolve('A:brave'), failsWith('browser_not_running', /A:brave/));
  assert.throws(() => reg.resolve('A:edge'), failsWith('target_not_found'));
});

test('a browser of this PC that could not start gives the reason', async () => {
  const { message, ...error } = new ToolError('chrome_not_found', 'it did not start').toBody();
  const local = fakeDriver('local', [target('local:default', 'local')]);
  const { reg } = await setUp([{
    ...local,
    scan: async () => ({
      devices: [device('local', 'ready', { driver: 'local', error: { message, ...error } })],
      targets: [target('local:default', 'local')],
    }),
  }]);
  assert.equal(reg.resolve('local:default').id, 'local:default');
  assert.throws(() => reg.resolve('local:gl'), failsWith('chrome_not_found', /it did not start/));
});

test('a driver that fails as a whole is listed with its error, and does not hide the others', async () => {
  const failing = { ...phones(), scan: async () => { throw new ToolError('adb_not_found', 'adb was not found'); } };
  const { reg } = await setUp([failing, pc()]);
  const { devices, targets } = reg.list();
  assert.deepEqual(targets.map(({ id }) => id), ['local:default']);
  assert.deepEqual(devices.map(({ driver, state, error }) => [driver, state, error?.code]), [
    ['android', 'unavailable', 'adb_not_found'], ['local', 'ready', undefined],
  ]);
  assert.ok(devices[0]?.hint);
  for (const selector of [undefined, 'A:chrome']) {
    assert.throws(() => reg.resolve(selector), failsWith('adb_not_found'));
  }
});

/** A driver whose scans fail with the error that the test gives, as long as there is one. */
function failingAtTimes(driver: ReturnType<typeof fakeDriver>) {
  const { scan } = driver;
  const failing = { ...driver, failure: undefined as ToolError | undefined };
  failing.scan = async () => {
    if (failing.failure) throw failing.failure;
    return scan();
  };
  return failing;
}

test('a scan that fails between two good ones keeps the targets, and says so', async () => {
  const android = failingAtTimes(phones('A:chrome'));
  const { reg } = await setUp([android]);
  // Two failures, a good scan, then two others: they are not three in a row.
  for (let i = 0; i < 2; i++) {
    android.failure = new ToolError('timeout', 'adb devices did not finish', { hint: 'Check adb.' });
    for (let j = 0; j < 2; j++) {
      await reg.refresh();
      assert.equal(reg.resolve().id, 'A:chrome');
      assert.equal((await reg.handle('A:chrome')).descriptor.id, 'A:chrome');
      const { devices, targets } = reg.list();
      assert.deepEqual(targets.map(({ id }) => id), ['A:chrome']);
      assert.deepEqual(devices.map(({ serial, state, hint, error }) => [serial, state, hint, error?.code]), [
        ['A', 'ready', undefined, undefined], ['android', 'unavailable', 'Check adb.', 'timeout'],
      ]);
      assert.throws(() => reg.resolve('B:chrome'), failsWith('timeout'), 'B may have been plugged in since');
    }
    android.failure = undefined;
    await reg.refresh();
    assert.deepEqual(reg.list().devices.map(({ serial }) => serial), ['A']);
  }
});

for (const [code, count] of [['timeout', 3], ['adb_not_found', 1]] as const) {
  test(`the targets are lost after ${count} failed scan(s) in a row with ${code}, and come back`, async () => {
    const android = failingAtTimes(phones('A:chrome'));
    const { reg } = await setUp([android]);
    android.failure = new ToolError(code, 'adb does not work');
    for (let i = 0; i < count; i++) {
      assert.equal(reg.resolve().id, 'A:chrome');
      await reg.refresh();
    }
    for (const selector of [undefined, 'A:chrome']) assert.throws(() => reg.resolve(selector), failsWith(code));
    assert.deepEqual(reg.list().targets, []);
    assert.deepEqual(reg.list().devices.map(({ serial }) => serial), ['android']);

    android.failure = undefined;
    await reg.refresh();
    assert.equal(reg.resolve().id, 'A:chrome');
  });
}

test('a driver that does not answer delays neither the others nor what is known', async () => {
  let answer = (_: ScanResult) => {};
  const mute = { ...phones(), scan: () => new Promise<ScanResult>((resolve) => { answer = resolve; }) };
  const reg = new Registry([mute, pc()], { aliases: {}, basePort: 30_000, ports: {}, savePorts: async () => {} });
  const refreshed = reg.refresh();
  while (reg.list().targets.length === 0) await new Promise(setImmediate);
  assert.equal(reg.resolve('local:default').id, 'local:default');
  assert.throws(() => reg.resolve(), (e: ToolError) => failsWith('timeout')(e) && e.retryable);

  answer({ devices: [device('A', 'ready')], targets: [target('A:chrome')] });
  await refreshed;
  assert.equal(reg.resolve().id, 'A:chrome');
});

test('each driver is started once, before its first scan, even if its start fails', async () => {
  const android = phones('A:chrome');
  const failing = { ...pc(), start: async () => { throw new Error('no'); } };
  const { reg } = await setUp([android, failing]);
  await reg.refresh();
  assert.deepEqual(android.calls, ['start', 'scan', 'scan']);
  assert.equal(reg.resolve('local:default').id, 'local:default');
});

test('a refresh asked for during a scan sees what has changed since the scan began', async () => {
  const android = phones();
  let release = () => {};
  const scan = android.scan;
  const { reg } = await setUp([android]);
  android.scan = async () => {
    const result = await scan();
    await new Promise<void>((resolve) => { release = resolve; });
    return result;
  };
  const first = reg.refresh();
  while (android.calls.length < 3) await new Promise(setImmediate);
  android.find([target('A:chrome')]);
  const later = [reg.refresh(), reg.refresh()];
  release();
  await first;
  assert.deepEqual(reg.list().targets, []);
  while (android.calls.length < 4) await new Promise(setImmediate);
  release();
  await Promise.all(later);
  assert.equal(reg.resolve().id, 'A:chrome');
  assert.equal(android.calls.length, 4, 'one more scan serves both');
});

/** Takes a port of this PC for the time of a test. */
async function occupy(t: TestContext, port: number) {
  const server = createServer();
  cleanUp(t, () => server.close());
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

test('ports start at basePort, are stable across refresh and persisted', async () => {
  const basePort = await freePort();
  const android = phones('A:chrome', 'B:chrome');
  const { reg, saved } = await setUp([android], { basePort });
  assert.deepEqual(reg.list().targets.map(({ gatewayPort }) => gatewayPort), [null, null]);

  // Asked for at the same time, two targets do not get the same port, and nothing is lost of what is saved.
  const [a, b] = await Promise.all([reg.portFor('A:chrome'), reg.portFor('B:chrome')]);
  assert.equal(a, basePort);
  assert.ok(b > a);
  assert.deepEqual(saved.at(-1), { 'A:chrome': a, 'B:chrome': b });
  assert.deepEqual(reg.list().targets.map(({ gatewayPort }) => gatewayPort), [a, b]);

  android.find([target('B:chrome')]);
  await reg.refresh();
  assert.equal(await reg.portFor('B:chrome'), b);
  assert.notEqual(await reg.portFor('C:chrome'), a, 'the port of a phone that is away is kept for it');
  android.find([target('A:chrome')]);
  await reg.refresh();
  assert.equal(await reg.portFor('A:chrome'), a);

  const { reg: next, saved: savedNext } = await setUp([phones('B:chrome')], { basePort, ports: saved.at(-1) });
  assert.equal(await next.portFor('B:chrome'), b);
  assert.deepEqual(savedNext, []);
});

test('a busy port is skipped', async (t) => {
  const busy = await occupy(t, await freePort());
  const { reg } = await setUp([phones('A:chrome')], { basePort: busy });
  assert.ok(await reg.portFor('A:chrome') > busy);
});

test('a port already given stays the same when another program takes it', async (t) => {
  const busy = await occupy(t, await freePort());
  const { reg } = await setUp([phones('A:chrome')], { basePort: busy, ports: { 'A:chrome': busy } });
  assert.equal(await reg.portFor('A:chrome'), busy);
});

test('a port below basePort is replaced', async () => {
  const basePort = await freePort();
  const { reg, saved } = await setUp([phones('A:chrome')], { basePort, ports: { 'A:chrome': basePort - 1 } });
  assert.equal(await reg.portFor('A:chrome'), basePort);
  assert.deepEqual(saved, [{ 'A:chrome': basePort }]);
});

test('a port that could not be saved is not given, and the next request tries again', async () => {
  const basePort = await freePort();
  let isFull = true;
  const reg = new Registry([phones('A:chrome')], {
    aliases: {},
    basePort,
    ports: {},
    savePorts: async () => { if (isFull) throw new ToolError('config_invalid', 'disk full'); },
  });
  await reg.refresh();
  await assert.rejects(reg.portFor('A:chrome'), failsWith('config_invalid', /disk full/));
  assert.equal(reg.list().targets[0]?.gatewayPort, null);
  isFull = false;
  assert.equal(await reg.portFor('A:chrome'), basePort);
});
