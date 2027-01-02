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
  serial: id.replace(/(?::webview)?:[^:]*$/, ''),
  browser: { slug: 'chrome', name: 'Chrome', version: '120.0.6099.43' },
  capabilities: { cdp: true, eval: true, screenshot: ['page'], touch: 'real' },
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

test('the driver is told which device is used, by the id of a target or the serial number of a phone', async () => {
  const used: string[] = [];
  const android = { ...phones('192.168.1.5:5555:chrome', 'A:chrome'), use: (serial: string) => {
    used.push(`+${serial}`);
    return () => { used.push(`-${serial}`); };
  } };
  const { reg } = await setUp([pc(), android]);
  reg.use('192.168.1.5:5555:chrome')();
  const end = reg.use('A');
  // Neither needs it: a browser of this computer, and a phone that is not there.
  for (const id of ['local:default', 'B:chrome']) reg.use(id)();
  end();
  assert.deepEqual(used, ['+192.168.1.5:5555', '-192.168.1.5:5555', '+A', '-A']);
});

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

test('no selector and no phone → no_device, naming the browser of this computer only when there is one', async () => {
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
  assert.match(hintOf(reg), /"-t local"/);
  assert.equal(reg.resolve('local').driver, 'local');

  // The serial number alone does not choose between two browsers.
  const both = [target('local:default', 'local'), target('local:swiftshader', 'local')];
  const { reg: several } = await setUp([fakeDriver('local', both), phones()]);
  assert.match(hintOf(several), /"-t local:default"/);
  // The command then says what this browser lacks.
  const missing = new ToolError('chrome_not_found', 'There is no browser').toBody();
  const without = fakeDriver('local', [], [device('local', 'unavailable', { driver: 'local', error: missing })]);
  const { reg: unavailable } = await setUp([without, phones()]);
  assert.match(hintOf(unavailable), /"-t local"/);
  assert.throws(() => unavailable.resolve('local'), failsWith('chrome_not_found'));
  const { reg: alone } = await setUp([phones()]);
  assert.doesNotMatch(hintOf(alone), /-t /);
});

test('no selector and no adb → adb_not_found, naming the browser of this computer only when there is one', async () => {
  const hint = 'Install adb.';
  const failing = { ...phones(), scan: async () => { throw new ToolError('adb_not_found', 'No adb', { hint }); } };
  for (const [drivers, expected] of [
    [[failing, pc()], `${hint} Or pass "-t local" to use the browser of this computer.`],
    [[failing], hint],
  ] as const) {
    const { reg } = await setUp([...drivers]);
    assert.throws(() => reg.resolve(), (e: ToolError) => failsWith('adb_not_found')(e) && e.hint === expected);
    // Whoever names a phone does not want another browser.
    assert.throws(() => reg.resolve('A:chrome'), (e: ToolError) => failsWith('adb_not_found')(e) && e.hint === hint);
  }
});

test('a service started without some of the devices says so, and not that something is missing', async () => {
  const { reg: withoutPhones } = await setUp([pc()]);
  assert.throws(() => withoutPhones.resolve(), (e: ToolError) => {
    assert.match(e.hint, /cdphone down.*cdphone up.*--no-android.*android\.enabled.*"-t local"/);
    assert.doesNotMatch(e.hint, /cable/);
    return failsWith('no_device', /^The service was started without the phones$/)(e);
  });

  const failing = { ...phones(), scan: async () => { throw new ToolError('adb_not_found', 'adb was not found'); } };
  for (const driver of [failing, phones('A:chrome')]) {
    const { reg } = await setUp([driver]);
    for (const selector of ['local:default', 'local']) {
      assert.throws(() => reg.resolve(selector), (e: ToolError) => {
        assert.match(e.hint, /cdphone down.*cdphone up.*--no-local.*local\.enabled/);
        return failsWith('target_not_found', /^The service was started without the browser of this computer$/)(e);
      });
    }
  }
});

test('no selector, two browsers on the only phone → target_ambiguous listing both ids', async () => {
  const { reg } = await setUp([pc(), phones('A:chrome', 'A:brave')]);
  assert.throws(() => reg.resolve(), failsWith('target_ambiguous', /A:chrome, A:brave/));
  assert.deepEqual(detailsOf(() => reg.resolve()), { candidates: ['A:chrome', 'A:brave'] });
  assert.equal(reg.resolve('A:chrome').id, 'A:chrome');
});

test('no selector, several phones → target_ambiguous naming them all, even when a single one is ready', async () => {
  const android = fakeDriver('android');
  const { reg } = await setUp([pc(), android]);
  const pixel = device('B', 'unauthorized', { label: 'Pixel 8' });
  for (const [targets, others, message, candidates] of [
    [['B:chrome', 'A:chrome'], [], 'B, A', ['B:chrome', 'A:chrome']],
    [['A:chrome', 'A:webview:x'], [pixel], 'A, Pixel 8 (B, unauthorized)', ['A:chrome', 'A:webview:x', 'B']],
    [[], [device('A', 'no_browser'), device('emulator-5554', 'offline')], 'A (no browser), emulator-5554 (offline)',
      ['A', 'emulator-5554']],
  ] as const) {
    android.find(targets.map((id) => target(id)), [...others]);
    await reg.refresh();
    assert.throws(() => reg.resolve(), (e: ToolError) => {
      assert.equal(e.message, `Several phones are connected: ${message}`);
      assert.match(e.hint, /"-t [AB]"\..*CDPHONE_TARGET.*"target" in cdphone\.config\.json/);
      assert.deepEqual(e.details, { candidates });
      return failsWith('target_ambiguous')(e);
    });
  }
  // What stands for the phones when adb cannot list them is not one of them.
  android.find([target('A:chrome')]);
  await reg.refresh();
  android.scan = async () => { throw new ToolError('timeout', 'adb is busy'); };
  await reg.refresh();
  assert.equal(reg.resolve().id, 'A:chrome');
});

test('alias resolves; unknown selector → target_not_found with known ids', async () => {
  const { reg } = await setUp([pc(), phones('A:chrome')], { aliases: { s22: 'A:chrome', old: 'Z:chrome' } });
  assert.equal(reg.resolve('s22').id, 'A:chrome');
  assert.deepEqual(reg.list().targets.map(({ id, alias }) => [id, alias]), [
    ['local:default', undefined], ['A:chrome', 's22'],
  ]);
  for (const [selector, id] of [['B:chrome', 'B:chrome'], ['old', 'Z:chrome'], ['B', 'B'], ['constructor', 'constr']]) {
    assert.throws(() => reg.resolve(selector), failsWith('target_not_found', new RegExp(id!)));
    assert.deepEqual(detailsOf(() => reg.resolve(selector)), { known: ['local:default', 'A:chrome'] });
  }
});

test('the serial number of a device stands for its only browser', async () => {
  // adb gives an address and a port to a phone connected over Wi-Fi.
  const wifi = '192.168.1.5:5555';
  const { reg } = await setUp([pc(), phones('A:brave', `${wifi}:chrome`)]);
  for (const [selector, id] of [['local', 'local:default'], ['A', 'A:brave'], [wifi, `${wifi}:chrome`]]) {
    assert.equal(reg.resolve(selector).id, id);
  }
  const { reg: software } = await setUp([fakeDriver('local', [target('local:swiftshader', 'local')])]);
  assert.equal(software.resolve('local').id, 'local:swiftshader');
});

test('a part of the name of a phone, or the beginning of its serial number, stands for this phone', async () => {
  const android = fakeDriver('android');
  const names = { 'f1e2d3c4b': 'Redmi Note 13', R5CT1: 'Pixel 8', '192.168.1.5:5555': 'Pixel 8 Pro' };
  const devices = Object.entries(names).map(([serial, label]) => device(serial, 'ready', { label }));
  const targets = ['f1e2d3c4b:brave', 'f1e2d3c4b:webview:com.example', 'R5CT1:chrome', '192.168.1.5:5555:chrome']
    .map((id) => target(id));
  android.scan = async () => ({ devices, targets });
  const { reg } = await setUp([pc(), android], { aliases: { mine: 'redmi:brave' } });
  for (const [selector, id] of [
    ['redmi', targets[0]!.id], ['REDMI NOTE 13', targets[0]!.id], ['f1e2', targets[0]!.id],
    ['F1E2:brave', targets[0]!.id], ['mine', targets[0]!.id], ['note:webview:com.example', targets[1]!.id],
    ['r5', targets[2]!.id],
    // This one is the whole name of a phone, and only a part of that of the other one.
    ['pixel 8', targets[2]!.id], ['pixel 8:chrome', targets[2]!.id],
    ['pro', targets[3]!.id], ['192.168', targets[3]!.id], ['192.168:chrome', targets[3]!.id],
  ] as const) assert.equal(reg.resolve(selector).id, id, selector);

  for (const selector of ['pixel', 'Pixel:chrome']) {
    assert.throws(() => reg.resolve(selector), (e: ToolError) => {
      assert.deepEqual(e.details, { candidates: ['R5CT1', '192.168.1.5:5555'] });
      return failsWith('target_ambiguous', /^"pixel" .*: Pixel 8 \(R5CT1\), Pixel 8 Pro \(192\.168\.1\.5:5555\)$/i)(e);
    });
  }
  // Neither the browser of this computer nor what stands for all the phones has such a name.
  for (const selector of ['this', 'loc', 'galaxy', ' ', 'android']) {
    assert.throws(() => reg.resolve(selector), failsWith('target_not_found'), selector);
  }
  assert.equal(reg.resolve('local').driver, 'local');
});

test('the name of a phone that is gone still says so, unless it is that of another one by now', async () => {
  const android = fakeDriver('android');
  const redmi = device('A', 'ready', { label: 'Redmi Note 13' });
  android.scan = async () => ({ devices: [redmi], targets: [target('A:chrome')] });
  const { reg } = await setUp([android]);
  android.scan = async () => ({ devices: [], targets: [] });
  await reg.refresh();
  for (const selector of ['redmi', 'redmi:chrome']) {
    assert.throws(() => reg.resolve(selector), (e: ToolError) => failsWith('device_offline')(e) && e.retryable);
  }
  // The serial number of the first one is also how that of this one starts.
  const next = device('AB', 'ready', { label: 'Redmi 9' });
  android.scan = async () => ({ devices: [next], targets: [target('AB:chrome')] });
  await reg.refresh();
  assert.equal(reg.resolve('redmi').id, 'AB:chrome');
  assert.throws(() => reg.resolve('A'), failsWith('device_offline'));
});

test('the serial number of a device with several browsers → target_ambiguous listing what is on it', async () => {
  const both = fakeDriver('local', [target('local:default', 'local'), target('local:swiftshader', 'local')]);
  const { reg } = await setUp([both, phones('A:chrome', 'A:webview:com.example', 'A:brave', 'B:chrome')]);
  for (const [selector, candidates] of [
    ['local', ['local:default', 'local:swiftshader']], ['A', ['A:chrome', 'A:webview:com.example', 'A:brave']],
  ] as const) {
    assert.throws(() => reg.resolve(selector), failsWith('target_ambiguous', new RegExp(candidates.join(', '))));
    assert.deepEqual(detailsOf(() => reg.resolve(selector)), { candidates });
  }
});

test('the serial number of a phone never stands for a WebView, even once its browser is closed', async () => {
  const [shop, news] = ['A:webview:com.example.shop', 'A:webview:com.example.news'];
  const android = phones(shop, 'A:chrome', news);
  const { reg } = await setUp([android], { aliases: { mine: 'A' } });
  assert.equal(reg.resolve('A').id, 'A:chrome');
  const refuses = (registry: Registry, selector: string, ids: string[]) => {
    assert.throws(() => registry.resolve(selector), (e: ToolError) => {
      for (const id of ids) assert.ok(e.hint.includes(`"-t ${id}"`), e.hint);
      assert.deepEqual(e.details, { candidates: ids });
      return failsWith('browser_not_running', /^No browser can be used on A$/)(e);
    });
  };
  for (const ids of [[shop], [shop, news]]) {
    android.find(ids.map((id) => target(id)));
    await reg.refresh();
    for (const selector of ['A', 'mine']) refuses(reg, selector, ids);
    assert.equal(reg.resolve(shop).id, shop);
  }
  // The answer does not depend on what this service has seen before.
  const { reg: fresh } = await setUp([phones(shop)]);
  refuses(fresh, 'A', [shop]);
});

test('no selector → never a WebView, which would load the address inside an application', async () => {
  const [shop, news] = ['A:webview:com.shop', 'A:webview:com.news'];
  for (const ids of [[shop], [shop, news]] as const) {
    const { reg } = await setUp([pc(), phones(...ids)]);
    assert.throws(() => reg.resolve(), (e: ToolError) => {
      assert.match(e.hint, /^Run "cdphone open <url>", which also opens the browser of the phone\./);
      for (const id of ids) assert.ok(e.hint.includes(`"-t ${id}"`), e.hint);
      assert.deepEqual(e.details, { candidates: ids });
      return failsWith('browser_not_running', /^No browser can be used on A$/)(e);
    });
    for (const id of ids) assert.equal(reg.resolve(id).id, id);
  }
});

test('no selector → the only browser, whatever the WebViews open beside it', async () => {
  const { reg } = await setUp([phones('B:chrome', 'B:webview:com.example.shop')]);
  assert.equal(reg.resolve().id, 'B:chrome');
  const candidates = ['A:chrome', 'A:webview:com.example.shop', 'A:brave'];
  const { reg: several } = await setUp([phones(...candidates)]);
  assert.throws(() => several.resolve(), failsWith('target_ambiguous', new RegExp(candidates.join(', '))));
  assert.deepEqual(detailsOf(() => several.resolve()), { candidates });
});

test('an alias comes before an id, and an id before a serial number', async () => {
  // Serial numbers that look like something else, to have a choice to make.
  const { reg } = await setUp([pc(), phones('A:chrome', 'A:chrome:brave', 'B:chrome')], {
    aliases: { local: 'B:chrome', mine: 'B' },
  });
  assert.equal(reg.resolve('local').id, 'B:chrome');
  assert.equal(reg.resolve('A:chrome').id, 'A:chrome');
  assert.equal(reg.resolve('A').id, 'A:chrome');
  assert.equal(reg.resolve('mine').id, 'B:chrome');
});

test('the serial number of the computer is not enough when some of its browsers could not start', async () => {
  const details = { stderr: 'no such device' };
  const problem = new ToolError('timeout', 'vulkan did not open its port', { hint: 'Leave it out.', details });
  const state = device('local', 'ready', { driver: 'local', hint: problem.hint, error: problem.toBody() });
  const targets = [target('local:default', 'local')];
  const { reg } = await setUp([{ ...pc(), scan: async () => ({ devices: [state], targets }) }]);
  // Otherwise, the same command would stop working once the other browser has started.
  assert.throws(() => reg.resolve('local'), (e: ToolError) => {
    assert.match(e.hint, /^Leave it out\. .*"-t local:default"/);
    assert.deepEqual(e.details, details);
    return failsWith('timeout', /^vulkan did not open its port$/)(e);
  });
  assert.equal(reg.resolve('local:default').id, 'local:default');
});

test('the advice to open a browser names the phone when there are several, as "open" then needs it', async () => {
  const hint = 'Run "cdphone open <url>", which also opens the browser of the phone.';
  const closed = (serial: string) => device(serial, 'no_browser', { hint });
  const android = fakeDriver('android', [], [closed('A')]);
  const { reg } = await setUp([pc(), android]);
  const hintOf = () => reg.list().devices.find(({ serial }) => serial === 'A')?.hint;
  assert.equal(hintOf(), hint);
  android.find([target('B:chrome')], [closed('A')]);
  await reg.refresh();
  const precise = hint.replace('<url>', '<url> -t A');
  assert.equal(hintOf(), precise);
  assert.throws(() => reg.resolve('A'), (e: ToolError) => {
    assert.equal(e.hint, precise);
    return failsWith('browser_not_running')(e);
  });
});

test('a browser that is asked for by name on a phone with none open is said to be closed', async () => {
  const hint = 'Run "cdphone open <url>", which also opens the browser of the phone.';
  const error = new ToolError('browser_not_running', 'None is installed on N', { hint: 'Install one.' }).toBody();
  const { reg } = await setUp([pc(), fakeDriver('android', [], [
    device('A', 'no_browser', { hint }), device('N', 'no_browser', { hint: error.hint, error }),
    device('S', 'no_browser', { hint: 'It does not answer.' }),
  ])]);
  for (const [selector, message, advice] of [
    ['A:brave', /^Brave is not open on A$/, 'Run "cdphone open <url> -t A:brave", which also opens this browser.'],
    ['N:org.example.browser', /^org\.example\.browser is not open on N$/,
      'Run "cdphone open <url> -t N:org.example.browser", which also opens this browser.'],
    ['N', /^None is installed on N$/, 'Install one.'],
    ['N:webview:com.example.shop', /^None is installed on N$/, 'Install one.'],
    // It can be the one that is open, but silent.
    ['S:brave', /^No browser can be used on S$/, 'It does not answer.'],
  ] as const) {
    assert.throws(() => reg.resolve(selector), (e: ToolError) => {
      assert.equal(e.hint, advice);
      return failsWith('browser_not_running', message)(e);
    });
  }
});

test('problemWith says why a selector is of no use, unless "open" would open a browser there', async () => {
  const phonesHere = [device('A', 'no_browser'), device('B', 'locked')];
  const android = fakeDriver('android', [target('C:chrome')], phonesHere);
  const { reg } = await setUp([pc(), android], { aliases: { tel: 'Z' } });
  for (const [selector, problem] of [
    ['C', undefined], ['local', undefined], ['A', undefined], ['A:brave', undefined],
    ['B', 'The phone B is locked'], ['none', 'There is no target "none"'], ['tel', 'There is no target "Z"'],
  ] as const) assert.equal(reg.problemWith(selector), problem, selector);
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
    for (const selector of [undefined, 'A:chrome', 'A']) {
      assert.throws(() => reg.resolve(selector), (e: ToolError) => {
        failsWith(code, /\bA\b/)(e);
        assert.deepEqual([e.hint, e.target], [hint, 'A']);
        return true;
      });
    }
    assert.throws(() => reg.resolve('B:chrome'), failsWith('target_not_found'));
  });
}

test('a target seen before, then gone → device_offline, retryable', async () => {
  const android = phones('A:chrome', 'A:brave');
  const { reg } = await setUp([pc(), android]);
  android.find([]);
  await reg.refresh();
  for (const selector of ['A:chrome', 'A', undefined]) {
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

test('a phone gone before any browser was open on it → device_offline too', async () => {
  const android = fakeDriver('android', [], [device('A', 'no_browser')]);
  const { reg } = await setUp([android]);
  android.find([]);
  await reg.refresh();
  for (const selector of ['A:chrome', 'A']) {
    assert.throws(() => reg.resolve(selector), failsWith('device_offline', /^The phone A is no longer connected$/));
  }
});

test('a browser closed on a phone still connected → browser_not_running, even if it was never open', async () => {
  const [shop, wifi] = ['A:webview:com.example.shop', '192.168.1.5:5555'];
  const android = phones('A:chrome', 'A:brave', shop, `${wifi}:chrome`);
  const { reg } = await setUp([pc(), android], { aliases: { mine: 'A:edge' } });
  android.find([target('A:chrome'), target(`${wifi}:chrome`)]);
  await reg.refresh();
  for (const [selector, id, message] of [
    ['A:brave', 'A:brave', /^Brave is not open on A$/], ['mine', 'A:edge', /^Edge is not open on A$/],
    [`${wifi}:brave`, `${wifi}:brave`, /^Brave is not open on 192\.168\.1\.5:5555$/],
    ['A:org.example.browser', 'A:org.example.browser', /^org\.example\.browser is not open on A$/],
    ['A:com.brave.browser', 'A:brave', /^Brave is not open on A$/],
  ] as const) {
    assert.throws(() => reg.resolve(selector), (e: ToolError) => {
      assert.ok(e.hint.includes(`"cdphone open <url> -t ${id}"`), e.hint);
      assert.equal(e.target, id);
      return failsWith('browser_not_running', message)(e);
    });
  }
  assert.equal(reg.resolve('A:com.android.chrome').id, 'A:chrome');
  // Only its application can open this one.
  assert.throws(() => reg.resolve(shop), (e: ToolError) => {
    assert.doesNotMatch(e.hint, /cdphone open/);
    return failsWith('browser_not_running', /com\.example\.shop is not open/)(e);
  });
  for (const selector of ['A:edg', 'A:webview:com.example.news', 'local:chrome']) {
    assert.throws(() => reg.resolve(selector), failsWith('target_not_found'), selector);
  }
});

test('a browser of this computer that could not start gives the reason', async () => {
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

test('closedBrowser tells where "open" can open a browser, as long as the selector leaves no doubt', async () => {
  const webView = target('W:webview:com.example');
  const android = fakeDriver('android');
  const find = async (targets: TargetDescriptor[], ...others: DeviceStatus[]) => {
    android.find(targets, others);
    await reg.refresh();
  };
  const { reg } = await setUp([pc(), android], { aliases: { mine: 'N:brave' } });
  const closed = device('N', 'no_browser', { label: 'Pixel 8' });
  const phone = { serial: 'N', label: 'Pixel 8' };

  await find([], closed);
  assert.deepEqual(reg.closedBrowser(), phone);
  await find([], closed, device('L', 'locked'));
  for (const selector of ['N', 'pixel']) assert.deepEqual(reg.closedBrowser(selector), phone);
  for (const selector of ['N:brave', 'pixel:brave', 'mine']) {
    assert.deepEqual(reg.closedBrowser(selector), { ...phone, slug: 'brave' });
  }
  assert.equal(reg.closedBrowser('N:org.example.web')?.slug, 'org.example.web');
  assert.throws(() => reg.closedBrowser('N:brav'), failsWith('target_not_found', /no browser called "brav"/));
  // The page of an application, another phone, or this computer.
  for (const selector of ['N:webview:com.example', 'L', 'L:chrome', 'Z9', 'local', 'local:gl']) {
    assert.equal(reg.closedBrowser(selector), undefined, selector);
  }

  // The page of an application is no browser.
  await find([webView]);
  assert.deepEqual(reg.closedBrowser(), { serial: 'W', label: 'W' });
  assert.deepEqual(reg.closedBrowser('W'), { serial: 'W', label: 'W' });
  // One browser is open: it does for the phone, but not for another one that is asked for by its name.
  await find([target('A:chrome')], closed);
  assert.deepEqual([reg.closedBrowser(), reg.closedBrowser('A')], [undefined, undefined]);
  assert.equal(reg.closedBrowser('A:brave')?.slug, 'brave');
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
  // No phone is known: what stands for them in the list is not one that a program could use.
  for (const selector of [undefined, 'A:chrome', 'android']) {
    assert.throws(() => reg.resolve(selector), (e: ToolError) => {
      assert.equal(e.target, undefined);
      return failsWith('adb_not_found')(e);
    });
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

/** Takes a port of this computer for the time of a test. */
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
  assert.deepEqual(saved, []);

  // Asked for at the same time, two targets do not get the same port, and nothing is lost of what is saved.
  const [a, b] = await Promise.all([reg.portFor('A:chrome'), reg.portFor('B:chrome')]);
  assert.equal(a, basePort);
  assert.ok(b > a);
  assert.deepEqual(saved.at(-1), { 'A:chrome': a, 'B:chrome': b });
  assert.deepEqual([await reg.portFor('A:chrome'), await reg.portFor('B:chrome')], [a, b]);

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

test('the first ports are kept for the phones, whatever comes first', async () => {
  const basePort = await freePort();
  const { reg, saved } = await setUp([pc(), phones('A:chrome')], { basePort });
  // A script that is written for a phone must not reach the browser of the computer when it is the only one there.
  const ofPc = await reg.portFor('local:default');
  assert.ok(ofPc >= basePort + 100, `${ofPc} for ${basePort}`);
  assert.equal(await reg.portFor('A:chrome'), basePort);

  const { reg: next } = await setUp([pc()], { basePort, ports: saved.at(-1) });
  assert.equal(await next.portFor('local:default'), ofPc);
  // Given when the browser of the computer still took its turn among the phones.
  const { reg: old } = await setUp([pc()], { basePort, ports: { 'local:default': basePort } });
  assert.ok(await old.portFor('local:default') >= basePort + 100);
});

test('the page of an application takes the port of no browser, even when it comes first', async () => {
  const basePort = await freePort();
  const webView = 'A:webview:com.example.shop';
  const { reg, saved } = await setUp([phones(webView)], { basePort });
  // Its port is kept for good: a script that is written for the browser would always reach this page instead.
  const ofPage = await reg.portFor(webView);
  assert.ok(ofPage >= basePort + 200, `${ofPage} for ${basePort}`);
  assert.equal(await reg.portFor('A:chrome'), basePort);
  const ofPc = await reg.portFor('local:default');
  assert.ok(ofPc >= basePort + 100 && ofPc < basePort + 200, `${ofPc} for ${basePort}`);

  const { reg: next } = await setUp([phones(webView)], { basePort, ports: saved.at(-1) });
  assert.equal(await next.portFor(webView), ofPage);
  // Given when the pages of applications still took their turn among the browsers.
  const { reg: old } = await setUp([phones(webView)], { basePort, ports: { [webView]: basePort } });
  assert.ok(await old.portFor(webView) >= basePort + 200);
});

test('every target still gets a port when there are none that far', async () => {
  const { reg } = await setUp([pc()], { basePort: 65_500 });
  for (const id of ['local:default', 'A:webview:com.example.shop']) assert.ok(await reg.portFor(id) >= 65_500, id);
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
  for (let i = 0; i < 2; i++) {
    await assert.rejects(reg.portFor('A:chrome'), failsWith('config_invalid', /disk full/));
  }
  isFull = false;
  assert.equal(await reg.portFor('A:chrome'), basePort);
});
