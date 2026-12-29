import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Adb, type Exec } from '../src/adb/adb.js';
import { activateTarget, closeTarget, newTarget, type CdpTargetInfo } from '../src/cdp/http.js';
import { DEFAULTS, type Config, type DeepPartial } from '../src/core/config.js';
import { fail, ok } from '../src/core/envelope.js';
import { ToolError, type ErrorBody } from '../src/core/errors.js';
import { writePorts } from '../src/core/state.js';
import { doctorExitCode, runDoctor, type CheckResult, type DoctorContext } from '../src/doctor/checks.js';
import { openOwnTab, type OwnTab } from '../src/doctor/own-tab.js';
import { nameBehind } from '../src/drivers/sockets.js';
import type { DeviceStatus } from '../src/drivers/types.js';
import { PageSession } from '../src/pages/page-session.js';
import { callService, STOPPING } from '../src/service/client.js';
import type { ListedTarget } from '../src/service/registry.js';
import { chromeOrSkip, listTabs, sharedChrome, watchSessions } from './helpers/chrome.js';
import { cleanUp } from './helpers/cleanup.js';
import { newProject } from './helpers/cli.js';
import { FakeAdb, type FakePhone } from './helpers/fake-adb.js';
import { browserOfPhone } from './helpers/fake-browser.js';
import { freePort, hasIpv6 } from './helpers/network.js';
import { html, serve } from './helpers/page.js';
import { PHONE, phoneService, SERIAL } from './helpers/service.js';
import { setEnv, tempDir } from './helpers/system.js';

const timeoutMs = 30_000;
const IDS = [
  'node', 'adb', 'devices', 'authorization', 'screen', 'browsers', 'service', 'ports', 'serve_reachable', 'page_eval',
];
const PHONE_IDS = IDS.slice(1, 6);
const PAGE_IDS = IDS.slice(8);
const OTHER = '9A251FFAZ000XY';
const SHOP = 'com.example.shop';
const WEBVIEW = `${SERIAL}:webview:${SHOP}`;
/** What the phones of these tests are called, unless they say otherwise, and the browser of the first one. */
const NAME = 'SM-S901U';
const PLACE = `Chrome on ${NAME}`;

/** A phone where everything is as it should be. */
const FINE: Partial<FakePhone> = { sockets: { chrome_devtools_remote: 9 } };
const WITH_WEBVIEW: Partial<FakePhone> = { sockets: { ...FINE.sockets, webview_devtools_remote_18279: 10 } };

const resultOf = (results: CheckResult[], id: string): CheckResult => {
  const result = results.find((check) => check.id === id);
  assert.ok(result, id);
  return result;
};
const idsOf = (results: CheckResult[]) => ({
  ok: results.filter((check) => check.ok).map(({ id }) => id),
  red: results.filter((check) => !check.ok && !check.skipped).map(({ id }) => id),
  skipped: results.filter((check) => check.skipped).map(({ id }) => id),
});

interface Setting extends Partial<Omit<DoctorContext, 'config'>> { config?: DeepPartial<Config> }

/** The ports of the targets of a test are often invented, and could be those of another browser of this computer. */
const noTab = async (): Promise<never> => { throw new Error('this test has no browser'); };
const nameOf = async (_adb: Adb, _serial: string, socket: string) => (
  socket === 'chrome_devtools_remote' ? 'Chrome' : `WebView of ${SHOP}`
);

/** Runs the checks. Node stands for the browser of this computer, which only has to be a file here. */
async function examine(phones: Record<string, Partial<FakePhone>>, { config = {}, ...setting }: Setting = {}) {
  const { exec } = new FakeAdb(phones);
  const settings = {
    ...structuredClone(DEFAULTS),
    ...config,
    local: { ...DEFAULTS.local, chromePath: process.execPath, ...config.local },
    android: { ...DEFAULTS.android, ...config.android },
  } as Config;
  const results = await runDoctor({
    config: settings, adb: new Adb(exec, 5000), call: callService, openTab: noTab, nameOf, portsInUse: async () => [],
    ...setting,
  });
  assert.deepEqual(results.map(({ id }) => id), IDS);
  for (const { id, skipped, ok: isOk, detail } of results) assert.ok(detail && !(skipped && isOk), id);
  const of = (id: string) => resultOf(results, id);
  return { results, ...idsOf(results), exitCode: doctorExitCode(results), of };
}

const withoutService = (t: TestContext) => setEnv(t, { CDPHONE_HOME: tempDir(t) });
// The checks make sure that this directory can be written, which must not be tried on that of the user.
process.env.CDPHONE_HOME = tempDir({ after });

const ready = (serial = SERIAL): DeviceStatus => ({ serial, label: serial, driver: 'android', state: 'ready' });
const PC: DeviceStatus = { serial: 'local', label: 'This computer', driver: 'local', state: 'ready' };
const targetOf = (id: string, gatewayPort: number | null = 9222) => ({
  id, serial: id.slice(0, id.indexOf(':')), driver: id.startsWith('local:') ? 'local' : 'android', gatewayPort,
  browser: { slug: 'chrome', name: 'Chrome', version: '140.0' },
});

/** Stands in for the service and the browsers. What it lists can change from one call to the next. */
function fakeService({
  devices = [[PC, ready()]], targets = [targetOf(PHONE)], firstTargets = targets, serve: served = null, evaluate,
  load = () => {}, status = () => ({}),
}: {
  devices?: DeviceStatus[][];
  targets?: ReturnType<typeof targetOf>[];
  /** The targets of its first list only. */
  firstTargets?: ReturnType<typeof targetOf>[];
  serve?: { dir: string; port: number } | null;
  /** The value of "1+1". */
  evaluate?: (target: string) => unknown;
  /** Throws when the target cannot load the address. */
  load?: (target: string, url: string) => void;
  /** What the service also says of itself. */
  status?: (body: { usual?: string }) => object;
} = {}) {
  const evaluated: string[] = [];
  const compute = (target: string) => {
    evaluated.push(target);
    return evaluate ? evaluate(target) : 2;
  };
  let listings = 0;
  const answers: Record<string, (body: { target: string; usual?: string }) => unknown> = {
    status: (body) => ({ version: '0.1.0', pid: 42, serve: served, targets, ...status(body) }),
    devices: () => {
      const i = listings++;
      return { devices: devices[Math.min(i, devices.length - 1)], targets: i === 0 ? firstTargets : targets };
    },
    eval: ({ target }) => ({ type: 'number', value: compute(target) }),
  };
  const call = (async (command: string, body: { target: string }) => {
    const startedAt = Date.now();
    const answer = answers[command];
    assert.ok(answer, command);
    try {
      return ok(answer(body), { startedAt });
    } catch (e) {
      return fail(e, { startedAt });
    }
  }) as unknown as typeof callService;
  /** The targets whose tab is open. */
  const tabs = new Set<string>();
  const openTab = async ({ id }: ListedTarget): Promise<OwnTab> => {
    assert.ok(!tabs.has(id), `a second tab in ${id}`);
    tabs.add(id);
    return {
      evaluate: async (expression) => (expression === '1+1' ? compute(id) : '{"ok":true}'),
      navigate: async (url) => load(id, url),
      close: async () => { tabs.delete(id); },
    };
  };
  return { call, openTab, tabs, evaluated, get listings() { return listings; } };
}

/**
 * Opens a few tabs, with one in front that is neither the first nor the last. Gives the means to check that it is still
 * in front, and that no other tab was left open. The browser answers before it has shown a tab or closed one.
 */
async function openTabs(t: TestContext, base: string) {
  const until = async (what: string, isDone: (tabs: CdpTargetInfo[]) => boolean) => {
    for (const deadline = Date.now() + 10_000; !isDone(await listTabs(base)); await sleep(20)) {
      assert.ok(Date.now() < deadline, what);
    }
  };
  const opened: CdpTargetInfo[] = [];
  for (let i = 0; i < 3; i++) opened.push(await newTarget(base, 'about:blank', timeoutMs));
  const ids = opened.map(({ id }) => id);
  cleanUp(t, async () => {
    for (const id of ids) await closeTarget(base, id, timeoutMs);
    await until('the tabs of this test are still open', (tabs) => !tabs.some(({ id }) => ids.includes(id)));
  });
  const front = ids[1]!;
  await activateTarget(base, front, timeoutMs);
  await until('the tab is not in front', ([first]) => first?.id === front);
  const { length } = await listTabs(base);
  return {
    checkSame: () => until('the tabs have changed', (tabs) => tabs[0]?.id === front && tabs.length === length),
  };
}

test('each check is told when it starts, then with the result that is given at the end', async (t) => {
  withoutService(t);
  const started: string[] = [];
  const told: CheckResult[] = [];
  const { results } = await examine({ [SERIAL]: FINE }, {
    onStart: (id) => {
      assert.equal(told.length, started.length, 'one at a time');
      started.push(id);
    },
    // A copy: nothing may be added to it afterwards.
    onResult: (result) => { told.push(structuredClone(result)); },
  });
  assert.deepEqual(told.map(({ id }) => id), started);
  assert.deepEqual([...started].sort(), [...IDS].sort());
  for (const result of told) assert.deepEqual(result, resultOf(results, result.id));
});

test('everything fine → all ok, exit 0', async (t) => {
  const dir = tempDir(t);
  const running = await phoneService(t, { config: { serve: { dir } } });
  if (!running) return;
  const { fake, chrome, config, call } = running;
  const { checkSame } = await openTabs(t, chrome.base);
  const sent: string[] = [];
  const exec: Exec = (args, opts) => {
    sent.push(args.join(' '));
    return fake.exec(args, opts);
  };
  const { visited } = await watchSessions(t, chrome.base);
  const { ok: passed, exitCode, of } = await examine({}, {
    adb: new Adb(exec, 5000),
    nameOf: nameBehind,
    config: { ...config, android: { enabled: true, adbPath: null }, local: { enabled: true } },
    openTab: openOwnTab,
  });
  assert.deepEqual([passed, exitCode], [IDS, 0]);
  assert.equal(visited.size, 1, 'one tab is enough');
  const { targets: [{ gatewayPort }] } = await call('devices');
  for (const [id, detail] of [
    ['node', process.versions.node],
    ['adb', '35.0.2'],
    ['devices', `${NAME} (${SERIAL})`],
    ['browsers', `${NAME}: Chrome`],
    // Several browsers can be installed on a computer, and which one is used is not obvious.
    ['browsers', process.execPath],
    ['service', String(process.pid)],
    ['ports', `${PLACE} has port ${gatewayPort}`],
    ['serve_reachable', dir],
    ['page_eval', PLACE],
  ] as const) {
    assert.ok(of(id).detail.includes(detail), `${id}: ${of(id).detail}`);
  }

  await checkSame();
  // Only what reads: the settings and the ports of the phone are those of the service. A port of this computer leads to
  // the browser while it is asked for its name.
  const reads = /^(version|devices -l|-s \S+ shell (getprop|dumpsys window( && echo \S+)?|cat \/proc\/net\/unix|cmd .*))$/;
  assert.deepEqual(sent.filter((command) => !reads.test(command)), [
    `-s ${SERIAL} forward tcp:0 localabstract:chrome_devtools_remote`,
    `-s ${SERIAL} forward --remove tcp:${chrome.port}`,
  ]);
});

test('the checks attach to no tab of the user, and what these tabs said is not known afterwards', async (t) => {
  const running = await phoneService(t);
  if (!running) return;
  const { fake, chrome: { base }, config, call, failure } = running;
  const own = await newTarget(base, html('<title>owner</title><script>console.log("private")</script>'), timeoutMs);
  cleanUp(t, () => closeTarget(base, own.id, timeoutMs));
  while ((await listTabs(base)).find(({ id }) => id === own.id)?.title !== 'owner') await sleep(20);
  const { visited } = await watchSessions(t, base);
  const { red, of } = await examine({}, {
    adb: new Adb(fake.exec, 5000),
    config: { ...config, android: { enabled: true, adbPath: null }, local: { enabled: true } },
    openTab: openOwnTab,
  });
  assert.deepEqual([red, of('page_eval').detail], [[], `"1+1" gave 2 in ${PLACE}`]);
  assert.deepEqual([visited.size, visited.has(own.id)], [1, false]);
  while ((await listTabs(base))[0]?.id !== own.id) await sleep(20);
  assert.ok(!(await listTabs(base)).some(({ id }) => visited.has(id)));
  assert.equal((await failure('console', { timeoutMs })).code, 'bad_usage');

  await call('open', { url: html('<title>opened</title><script>console.log("public")</script>'), timeoutMs });
  assert.deepEqual((await call('console')).entries.map(({ text }: { text: string }) => text), ['public']);
  assert.equal((await listTabs(base)).find(({ id }) => id === own.id)?.title, 'owner');
  assert.ok(!visited.has(own.id));
});

test('adb missing → adb red with the install command, later device checks skipped, exit 3', async (t) => {
  setEnv(t, { CDPHONE_ADB: undefined });
  const { call } = fakeService();
  const { red, skipped, exitCode, of } = await examine({}, { adb: null, call });
  assert.deepEqual([red, exitCode], [['adb'], 3]);
  assert.deepEqual(skipped, [...PHONE_IDS.slice(1), ...PAGE_IDS]);
  assert.match(of('adb').hint ?? '', /(winget install|brew install|apt install).*"cdphone doctor -t local"\./);
  assert.match(of('devices').detail, /adb/);

  const adbPath = join('tools', 'adb.exe');
  const misplaced = await examine({}, { adb: null, call, config: { android: { enabled: true, adbPath } } });
  assert.ok(misplaced.of('adb').detail.includes(adbPath), misplaced.of('adb').detail);
});

test('no phone → devices red', async () => {
  const { red, skipped, exitCode, of } = await examine({}, fakeService({ devices: [[PC]], targets: [] }));
  assert.deepEqual([red, exitCode], [['devices'], 4]);
  assert.deepEqual(skipped, [...PHONE_IDS.slice(2), 'ports', ...PAGE_IDS]);
  assert.match(of('devices').hint ?? '', /data cable.*USB debugging/);
  assert.equal(/USB driver/.test(of('devices').hint ?? ''), process.platform === 'win32');
  assert.match(of('devices').hint ?? '', /-t local"\./);
  for (const [local, target] of [
    [{ backends: ['swiftshader'] }, /-t local"\./], [{ backends: [] }, /^(?!.*-t local)/],
    [{ enabled: false }, /^(?!.*-t local)/],
  ] as const) {
    const other = await examine({}, { ...fakeService({ devices: [[PC]] }), config: { local: { ...local } as {} } });
    assert.match(other.of('devices').hint ?? '', target);
  }
});

test('a phone that adb cannot use yet counts only when there is no other', async () => {
  const service = fakeService();
  const alone = await examine({ [SERIAL]: { state: 'recovery' } }, service);
  assert.deepEqual([alone.red, alone.exitCode], [['devices'], 4]);
  assert.match(alone.of('devices').detail, new RegExp(`${SERIAL}.*recovery`));
  assert.match(alone.of('devices').hint ?? '', /Restart the phone/);

  const second = await examine({ [SERIAL]: FINE, 'emulator-5554': { state: 'offline' } }, service);
  assert.deepEqual([second.red, second.exitCode], [[], 0]);
  assert.match(second.of('devices').detail, /emulator-5554.*offline/);
});

test('unauthorized phone → authorization red, exit 4', async () => {
  const phones = { [SERIAL]: FINE, [OTHER]: { state: 'unauthorized' } };
  const { red, skipped, exitCode, of } = await examine(phones, fakeService());
  assert.deepEqual([red, exitCode], [['authorization'], 4]);
  assert.deepEqual(skipped, ['screen', 'browsers', ...PAGE_IDS]);
  assert.match(of('authorization').detail, new RegExp(OTHER));
  assert.ok(!of('authorization').detail.includes(SERIAL));
  assert.match(of('authorization').hint ?? '', /accept the USB debugging request/);
});

test('a phone that Linux does not let this user open gets its own advice', async () => {
  const { red, exitCode, of } = await examine({ '????????????': { state: 'no permissions' } }, fakeService());
  assert.deepEqual([red, exitCode], [['authorization'], 4]);
  assert.match(of('authorization').detail, /no permissions/);
  assert.match(of('authorization').hint ?? '', /udev.*android-sdk-platform-tools-common/);
  assert.doesNotMatch(of('authorization').hint ?? '', /accept/);
});

test('locked phone → screen red', async () => {
  const { red, skipped, exitCode, of } = await examine({ [SERIAL]: { ...FINE, locked: true } }, fakeService());
  assert.deepEqual([red, exitCode], [['screen'], 4]);
  assert.deepEqual(skipped, PAGE_IDS);
  assert.equal(of('screen').detail, `${NAME}: the phone is locked`);
  assert.match(of('screen').hint ?? '', /Unlock the phone once/);
});

test('a browser that "open" can open is no problem, and nothing is opened to check it', async (t) => {
  withoutService(t);
  const nothing = () => {};
  const closed: Partial<FakePhone> = {
    properties: { 'ro.product.model': 'Pixel 8' }, defaultBrowser: 'com.brave.browser',
    browsers: { 'com.brave.browser': nothing, 'com.android.chrome': nothing },
  };
  const running = fakeService({ devices: [[{ ...ready(), state: 'no_browser' }]], targets: [] });
  for (const service of [{}, running]) {
    for (const [target, name] of [
      [undefined, 'Brave'], [SERIAL, 'Brave'], ['pixel', 'Brave'], [PHONE, 'Chrome'], ['pixel:brave', 'Brave'],
    ] as const) {
      const fake = new FakeAdb({ [SERIAL]: closed });
      const setting = { ...service, target, adb: new Adb(fake.exec, 5000) };
      const { red, skipped, exitCode, of } = await examine({}, setting);
      assert.deepEqual([red, exitCode], [[], 0], target);
      const without = service === running ? [] : ['service'];
      assert.deepEqual(skipped, ['browsers', ...without, 'ports', ...PAGE_IDS]);
      assert.ok(of('browsers').detail.startsWith(`No browser is open yet. "cdphone open" opens ${name} on Pixel 8`));
      assert.deepEqual(fake.received('am start'), []);
    }
  }
  // Another one is open, but it is not the one that is asked for.
  const chromeOnly = { ...closed, sockets: { chrome_devtools_remote: 9 } };
  const next = await examine({ [SERIAL]: chromeOnly }, { ...fakeService(), target: 'pixel:brave' });
  assert.deepEqual([next.red, next.skipped, next.exitCode], [[], ['ports', ...PAGE_IDS], 0]);
  assert.match(next.of('page_eval').detail, /^Brave is not open yet\. "cdphone open" opens it/);
  const missing = await examine({ [SERIAL]: chromeOnly }, {
    ...fakeService({ evaluate: () => { throw new ToolError('browser_not_running', 'It is not open'); } }),
    target: 'pixel:edge',
  });
  assert.deepEqual(missing.red, ['page_eval']);
  // On this phone, only the page of an application is open, and it does not count.
  const inApp = { ...closed, sockets: { webview_devtools_remote_18279: 9 } };
  assert.deepEqual((await examine({ [SERIAL]: inApp }, {})).red, []);
  assert.deepEqual((await examine({ [SERIAL]: closed }, { target: `${SERIAL}:edge` })).red, ['browsers']);
  // The page of an application can only be opened by its user.
  const webView = await examine({ [SERIAL]: closed }, { target: WEBVIEW });
  assert.deepEqual([webView.red, webView.exitCode], [['browsers'], 4]);
  assert.match(webView.of('browsers').hint ?? '', /^Show a web page in the application/);
  // The others are of no use when one phone has a browser to open.
  const other = await examine({ [SERIAL]: closed, [OTHER]: {} }, {});
  assert.deepEqual(other.red, []);
  assert.match(other.of('browsers').detail, /opens Brave on Pixel 8(?!, )/);
});

test('a browser that never says its name leaves time for the other checks, and no port open', async (t) => {
  withoutService(t);
  const silent = Number(new URL(await serve(t, { '/json/version': () => {} })).port);
  const limits: (number | undefined)[] = [];
  const run = async (commandMs: number, forwardMs: number) => {
    const fake = new FakeAdb({ [SERIAL]: { sockets: { chrome_devtools_remote: silent } } });
    const exec: Exec = async (args, opts) => {
      if (args.includes('tcp:0')) await sleep(forwardMs);
      return fake.exec(args, opts);
    };
    const result = await examine({}, {
      adb: new Adb(exec, 5000),
      nameOf: (...args) => { limits.push(args[3]); return nameBehind(...args); },
      config: { timeouts: { ...DEFAULTS.timeouts, commandMs } },
    });
    assert.ok(limits.at(-1)! <= commandMs / 3, `${limits.at(-1)} ms of ${commandMs}`);
    assert.deepEqual([...fake.forwards], []);
    assert.equal(fake.received('forward --remove').length, 1);
    return result;
  };
  const { red, of } = await run(3000, 0);
  assert.deepEqual(red, []);
  assert.ok(of('browsers').detail.startsWith(`${NAME}: a browser that does not answer. `), of('browsers').detail);
  // adb can be the one that is slow. The port only comes once the check has been given up.
  const late = await run(1000, 1500);
  assert.deepEqual([late.red[0], late.of('browsers').code], ['browsers', 'timeout']);
});

test('Firefox is named, whether cdphone can use another browser of the phone or not', async () => {
  const browsers = { 'org.mozilla.firefox': () => {} };
  const note = `Firefox is on ${NAME}, but cdphone does not drive it yet. On this computer, cdphone uses `;
  const fine = await examine({ [SERIAL]: { ...FINE, browsers } }, fakeService());
  assert.deepEqual(fine.red, []);
  assert.ok(fine.of('browsers').detail.startsWith(`${NAME}: Chrome. ${note}`), fine.of('browsers').detail);
  const alone = await examine({ [SERIAL]: { browsers } }, fakeService({ targets: [] }));
  assert.deepEqual(alone.red, ['browsers']);
  assert.match(alone.of('browsers').detail, /^No browser that cdphone can use is installed .* Firefox is on SM-S901U, /);
});

test('without a target, several phones or browsers give what a command needs after -t', async (t) => {
  withoutService(t);
  const nameOf = async (_adb: Adb, _serial: string, socket: string) => (
    { chrome_devtools_remote: 'Brave', chrome_devtools_remote_7: 'Chrome' }[socket] ?? `WebView of ${SHOP}`
  );
  const both = { sockets: { ...FINE.sockets, chrome_devtools_remote_7: 10 } };
  const closed = { browsers: { 'com.android.chrome': () => {} } };
  const several = /\. Several phones are connected: choose one with -t in each command, or for all of them with CDP/;
  for (const [phones, target, expected] of [
    [{ [SERIAL]: FINE }, undefined, []],
    [{ [SERIAL]: WITH_WEBVIEW }, undefined, []],
    [{ [SERIAL]: both }, undefined, [`${SERIAL}:brave`]],
    // The first one has no browser open.
    [{ [OTHER]: closed, [SERIAL]: FINE }, undefined, [SERIAL]],
    [{ [OTHER]: closed, [SERIAL]: closed }, undefined, [OTHER]],
    // Nor any to open.
    [{ [OTHER]: {}, [SERIAL]: closed }, undefined, [SERIAL]],
    [{ [OTHER]: FINE, [SERIAL]: both }, SERIAL, []],
  ] as const) {
    const choices: string[] = [];
    const { of, red } = await examine(phones, { nameOf, target, onChoice: (selector) => { choices.push(selector); } });
    assert.deepEqual([choices, red], [expected, []]);
    const mustChoose = Object.keys(phones).length > 1 && target === undefined;
    assert.equal(several.test(of('devices').detail), mustChoose, of('devices').detail);
    const { skipped, detail } = of('browsers');
    if (skipped) assert.match(detail, /^No browser is open yet\. "cdphone open <url> -t <phone>" opens Chrome on SM-/);
  }
});

test('a service of another version is only said to be replaced when no program uses it', async () => {
  const service = fakeService();
  const free = await examine({ [SERIAL]: FINE }, service);
  assert.match(free.of('service').detail, /^cdphone 0\.1\.0, process 42\. The next command starts the service of /);
  const asked: number[][] = [];
  const portsInUse = async (ports: number[]) => {
    asked.push(ports);
    return [9222];
  };
  const used = await examine({ [SERIAL]: FINE }, { ...service, portsInUse });
  assert.match(used.of('service').detail, (
    /^cdphone 0\.1\.0, process 42\. A program is connected to port 9222\. Once it has ended, "cdphone down" makes /
  ));
  assert.deepEqual(asked, [[9222]]);
});

test('an alias that the service has not read yet → service red, as the commands refuse it', async () => {
  const usualProblem = 'There is no target "mine"';
  const service = fakeService({ status: ({ usual }) => (usual === 'mine' ? { usualProblem } : {}) });
  const config = { aliases: { mine: PHONE } };
  const { red, exitCode, of } = await examine({ [SERIAL]: FINE }, { ...service, config, target: 'mine' });
  assert.deepEqual([red, exitCode, of('service').detail], [['service'], 3, usualProblem]);
  assert.match(of('service').hint ?? '', /^The service only learns this alias when it starts: run "cdphone down"/);
  assert.deepEqual((await examine({ [SERIAL]: FINE }, { ...service, config, target: PHONE })).red, []);
});

test('no browser to open → browsers red', async () => {
  const service = fakeService({ devices: [[{ ...ready(), state: 'no_browser' }]], targets: [] });
  const { red, exitCode, of } = await examine({ [SERIAL]: {} }, service);
  assert.deepEqual([red, exitCode, of('browsers').code], [['browsers'], 4, 'browser_not_running']);
  assert.match(of('browsers').detail, /^No browser that cdphone can use is installed and enabled on SM-S901U/);
  assert.match(of('browsers').hint ?? '', /^Install Chrome, Brave/);

  // The commands use the phone that has one.
  const second = await examine({ [SERIAL]: FINE, [OTHER]: {} }, fakeService());
  assert.deepEqual([second.red, second.exitCode], [[], 0]);
  assert.match(second.of('browsers').detail, new RegExp(OTHER));
});

test('a phone that is unplugged during the checks → red, whatever adb says', async () => {
  for (const [id, shell, problem] of [
    ['screen', { 'dumpsys window': '' }, `The phone ${NAME} did not say whether it is locked`],
    ['browsers', { 'cat /proc/net/unix': '' }, `The phone ${NAME} is no longer connected`],
    ['browsers', { 'cat /proc/net/unix': new Error(`adb: device '${SERIAL}' not found`) }, 'not found'],
  ] as const) {
    const { red, of } = await examine({ [SERIAL]: { ...FINE, shell } }, fakeService());
    assert.deepEqual(red, [id]);
    assert.ok(of(id).detail.includes(problem), of(id).detail);
    assert.match(of(id).hint ?? '', /plug it back in/);
  }
});

test('a service that is not started yet is no problem, and what needs it is not checked → exit 0', async (t) => {
  withoutService(t);
  const isStopping = (async () => fail(new ToolError('service_not_running', STOPPING), { startedAt: 0 }));
  for (const setting of [{}, { call: isStopping as unknown as typeof callService }]) {
    const { red, skipped, exitCode, ok: passed, of } = await examine({ [SERIAL]: FINE }, setting);
    assert.deepEqual([red, exitCode], [[], 0]);
    assert.deepEqual(skipped, ['service', 'ports', ...PAGE_IDS]);
    assert.deepEqual(passed, ['node', ...PHONE_IDS]);
    assert.match(of('service').detail, /not running\. It starts with the first command$/);
    for (const id of ['ports', ...PAGE_IDS]) assert.match(of(id).detail, /^Not checked, .*service is not running/);
  }
  // Another problem stays one.
  const locked = await examine({ [SERIAL]: { ...FINE, locked: true } });
  assert.deepEqual([locked.red, locked.exitCode], [['screen'], 4]);
  assert.match(locked.of('page_eval').detail, /"screen"/);
});

test('without a service, a browser of this computer that is missing is red when it is needed', async (t) => {
  withoutService(t);
  const config = { local: { enabled: true, chromePath: join(import.meta.dirname, 'no-browser-here') } };
  const pc = await examine({}, { config, target: 'local' });
  assert.deepEqual([pc.red, pc.exitCode, pc.of('page_eval').code], [['page_eval'], 3, 'chrome_not_found']);
  assert.match(pc.of('page_eval').hint ?? '', /Correct this path/);
  assert.deepEqual((await examine({ [SERIAL]: FINE }, { config })).red, []);
  assert.deepEqual((await examine({}, { target: 'local' })).red, []);
});

test('a service that could not write its state → service red, with the directory to correct', async (t) => {
  const file = join(tempDir(t), 'file');
  writeFileSync(file, '');
  // The second one does not exist, and cannot be created.
  for (const home of [file, join(file, 'home')]) {
    setEnv(t, { CDPHONE_HOME: home });
    const { red, exitCode, of } = await examine({ [SERIAL]: FINE });
    assert.deepEqual([red, exitCode, of('service').code], [['service'], 3, 'config_invalid']);
    assert.ok(of('service').detail.startsWith(`Cannot write to ${home}: `), of('service').detail);
    assert.match(of('service').hint ?? '', /set CDPHONE_HOME to another directory/);
  }
});

test('a service that does not answer → service red', async () => {
  const call = (async () => { throw new ToolError('timeout', 'no answer'); }) as typeof callService;
  const { red, of } = await examine({ [SERIAL]: FINE }, { call });
  assert.deepEqual(red, ['service']);
  assert.match(of('service').hint ?? '', /cdphone down.*cdphone up/);

  // It is there, but something is wrong with it.
  const broken = (async () => {
    throw new ToolError('service_not_running', 'The service does not answer: socket hang up');
  }) as typeof callService;
  const { red: alone, exitCode } = await examine({ [SERIAL]: FINE }, { call: broken });
  assert.deepEqual([alone, exitCode], [['service'], 3]);
});

test('a target without a gateway port → ports red with the port to free, exit 3', async (t) => {
  withoutService(t);
  await writePorts({ [PHONE]: 9333 });
  const targets = [targetOf('local:default'), targetOf(PHONE, null)];
  const { red, skipped, exitCode, of } = await examine({ [SERIAL]: FINE }, fakeService({ targets }));
  assert.deepEqual([red, exitCode], [['ports'], 3]);
  assert.deepEqual(skipped, PAGE_IDS);
  assert.match(of('ports').detail, new RegExp(`^${PLACE} has no port.*9333`));
  assert.ok(!of('ports').detail.includes('local:default'));
  assert.match(of('ports').hint ?? '', /gateway\.basePort/);
});

test('a page that does not compute → page_eval red with the error received and its own hint', async () => {
  const error = { code: 'timeout', message: 'The page does not answer', hint: 'Look at it.' } as ErrorBody;
  const hang = () => { throw new ToolError(error.code, error.message, error); };
  const { red, exitCode, of } = await examine({ [SERIAL]: FINE }, fakeService({ evaluate: hang }));
  assert.deepEqual([red, exitCode], [['page_eval'], 4]);
  assert.deepEqual([of('page_eval').detail, of('page_eval').hint], [`${PLACE}: ${error.message}`, error.hint]);
  assert.deepEqual((await examine({ [SERIAL]: FINE }, fakeService({ evaluate: () => '11' }))).red, ['page_eval']);
});

test('what has become of the page of the last "open" does not matter to the checks', async (t) => {
  const running = await phoneService(t);
  if (!running) return;
  const { fake, chrome: { base }, config, call } = running;
  for (const end of ['blocked', 'crashed']) {
    await call('open', { url: html(`<title>${end}</title>`), timeoutMs });
    const tab = (await listTabs(base)).find(({ title }) => title === end)!;
    cleanUp(t, () => closeTarget(base, tab.id, timeoutMs).catch(() => {}));
    const page = await PageSession.attach(tab.webSocketDebuggerUrl, { timeoutMs });
    if (end === 'crashed') await page.crash({ timeoutMs });
    else await page.evaluate('setTimeout(() => { for (;;); }, 0), 0', { timeoutMs });
    const { red, of } = await examine({}, {
      adb: new Adb(fake.exec, 5000),
      config: { ...config, android: { enabled: true, adbPath: null }, local: { enabled: true } },
      openTab: openOwnTab,
    });
    assert.deepEqual([red, of('page_eval').detail], [[], `"1+1" gave 2 in ${PLACE}`]);
    await page.crash({ timeoutMs });
  }
});

test('the tabs of the checks are closed whatever happens, even one that opens too late', async () => {
  const brave = `${SERIAL}:brave`;
  const targets = [targetOf(PHONE), targetOf(brave)];
  const serve = { dir: 'www', port: 4780 };
  const refuse = (id: string) => { if (id === brave) throw new ToolError('timeout', 'It did not answer'); };
  for (const [what, service, red] of [
    ['all is well', fakeService({ targets, serve }), []],
    ['one cannot compute', fakeService({ targets, serve, evaluate: (id) => refuse(id) ?? 2 }), ['page_eval']],
    ['none can load', fakeService({ targets, serve, load: () => refuse(brave) }), ['serve_reachable']],
  ] as const) {
    const examined = await examine({ [SERIAL]: FINE }, service);
    assert.deepEqual([examined.red, [...service.tabs]], [red, []], what);
    assert.deepEqual([...service.evaluated].sort(), [brave, PHONE].sort(), what);
  }

  const service = fakeService();
  const openTab: typeof service.openTab = async (target) => {
    await sleep(1500);
    return service.openTab(target);
  };
  const config = { timeouts: { ...DEFAULTS.timeouts, commandMs: 1000 } };
  const late = await examine({ [SERIAL]: FINE }, { ...service, openTab, config });
  assert.deepEqual([late.red, [...service.tabs]], [['page_eval'], []]);
});

test('a page that has crashed in a WebView is a problem, as it opens no other', async () => {
  const sockets = { webview_devtools_remote_18279: 9 };
  const crash = () => { throw new ToolError('page_crashed', 'The page has crashed'); };
  const service = fakeService({ targets: [targetOf(WEBVIEW)], evaluate: crash });
  const { red, exitCode } = await examine({ [SERIAL]: { sockets } }, { ...service, openTab: noTab, target: WEBVIEW });
  assert.deepEqual([red, exitCode], [['page_eval'], 4]);
});

test('a browser that comes during the checks is told as such', async () => {
  const refuse = () => { throw new ToolError('bad_usage', 'No page was opened there yet'); };
  const config = { timeouts: { ...DEFAULTS.timeouts, commandMs: 6000 } };
  const { red, of } = await examine({ [SERIAL]: FINE }, { ...fakeService({ targets: [], evaluate: refuse }), config });
  assert.equal(red.join(), 'page_eval');
  assert.match(of('page_eval').hint ?? '', /^Run this command again\./);
});

test('every target of the phones is tried, and the problem names the one that fails', async () => {
  const [brave, second] = [`${SERIAL}:brave`, OTHER];
  const service = fakeService({
    devices: [[ready(), { ...ready(OTHER), state: 'no_browser' }]],
    targets: [targetOf('local:default'), targetOf(PHONE), targetOf(brave)],
    evaluate: (target) => {
      if (target !== second) return 2;
      throw new ToolError('browser_not_running', 'No browser can be used', { hint: 'Bring it to the front.' });
    },
  });
  // This browser is open, but the service has no target for it, even after a while.
  const config = { timeouts: { ...DEFAULTS.timeouts, commandMs: 6000 } };
  const { red, of } = await examine({ [SERIAL]: FINE, [OTHER]: FINE }, { ...service, config });
  assert.deepEqual(service.evaluated.sort(), [PHONE, brave, second].sort());
  assert.deepEqual(red, ['page_eval']);
  // Both phones have the same name.
  assert.equal(of('page_eval').detail, `${NAME} (${OTHER}): No browser can be used`);
  assert.equal(of('page_eval').hint, 'Bring it to the front.');
});

test('a browser that opens no tab for the checks is a problem, and its own tabs are left alone', async (t) => {
  const chrome = await sharedChrome(t);
  if (!chrome) return;
  const own = await newTarget(chrome.base, 'about:blank', timeoutMs);
  cleanUp(t, () => closeTarget(chrome.base, own.id, timeoutMs));
  const { visited } = await watchSessions(t, chrome.base);
  const refusing = await browserOfPhone(t, chrome.base, [own.id], { refuses: true });
  for (const [port, message] of [
    [refusing.port, /No tab could be opened: .*Could not create a Tab$/],
    [await freePort(), /No tab could be opened: .*ECONNREFUSED/],
  ] as const) {
    const service = fakeService({ targets: [targetOf(PHONE, port)], serve: { dir: 'www', port: 4780 } });
    const { red, skipped, exitCode, of } = await examine({ [SERIAL]: FINE }, { ...service, openTab: openOwnTab });
    assert.deepEqual([red, skipped, exitCode], [['page_eval'], ['serve_reachable'], 4]);
    assert.match(of('page_eval').detail, message);
    assert.match(of('page_eval').hint ?? '', /to the front on the phone/);
  }
  assert.deepEqual([[...visited], refusing.asked], [[], []]);
});

test('a tab that the browser opens once the time is up does not stay there after the checks', async (t) => {
  const chrome = await sharedChrome(t);
  if (!chrome) return;
  const { checkSame } = await openTabs(t, chrome.base);
  const ids = (await listTabs(chrome.base)).map(({ id }) => id);
  const { port, opened, asked } = await browserOfPhone(t, chrome.base, ids.reverse(), { opensAfterMs: 3000 });
  const config = { timeouts: { ...DEFAULTS.timeouts, commandMs: 2000 } };
  const service = fakeService({ targets: [targetOf(PHONE, port)] });
  const { red, of } = await examine({ [SERIAL]: FINE }, { ...service, openTab: openOwnTab, config });
  assert.deepEqual(red, ['page_eval']);
  assert.match(of('page_eval').detail, /No tab could be opened: .* did not finish/);
  assert.deepEqual([opened.length, asked.at(-1)], [1, 'close new']);
  await checkSame();
});

/** A browser that answers, and opens no tab. Its pages are those of another one, or none. Returns its port. */
async function tablessBrowser(t: TestContext, base?: string): Promise<number> {
  const browser = await serve(t, {
    '/json/version': JSON.stringify({ Browser: 'Chrome/120.0.6099.43', 'Android-Package': SHOP }),
    '/json/list': async (_req, res) => { res.end(JSON.stringify(base ? await listTabs(base) : [])); },
  });
  return Number(new URL(browser).port);
}

test('a WebView open next to the browser of a phone is only checked when it is named', async (t) => {
  const chrome = await sharedChrome(t);
  if (!chrome) return;
  for (const [hasPage, red] of [[true, []], [false, ['page_eval']]] as const) {
    await t.test(hasPage ? 'with a page' : 'without any page', async (t) => {
      const webView = await tablessBrowser(t, hasPage ? chrome.base : undefined);
      const running = await phoneService(t, {
        config: { serve: { dir: tempDir(t) } },
        phone: { sockets: { webview_devtools_remote_18279: webView, chrome_devtools_remote: chrome.port } },
      });
      const { fake, config, targets } = running!;
      assert.deepEqual((await targets()).map(({ id }) => id).sort(), [PHONE, WEBVIEW]);
      const setting = {
        adb: new Adb(fake.exec, 5000),
        config: { ...config, android: { enabled: true, adbPath: null }, local: { enabled: true } },
        openTab: openOwnTab,
      };
      const { ok: passed, exitCode, of } = await examine({}, setting);
      assert.deepEqual([passed, exitCode], [IDS, 0]);
      assert.match(of('page_eval').detail, new RegExp(`gave 2 in ${PLACE}\\. .*Use -t.*${WEBVIEW}`));
      assert.ok(!of('serve_reachable').detail.includes(WEBVIEW), of('serve_reachable').detail);

      const named = await examine({}, { ...setting, target: WEBVIEW });
      assert.deepEqual([named.red, named.skipped, named.exitCode], [red, ['serve_reachable'], hasPage ? 0 : 4]);
      const { detail } = named.of('serve_reachable');
      if (hasPage) assert.ok(detail.startsWith(`webview:${SHOP} on ${NAME} opens no tab`), detail);
      else assert.match(named.of('page_eval').hint ?? '', /^(?!.*cdphone open).*application/);
      // The application could open the address in one of its own screens.
      assert.deepEqual(fake.received('am start'), []);
    });
  }
});

test('a WebView is not enough when no browser is open, as the commands then refuse to use it', async () => {
  const sockets = { webview_devtools_remote_18279: 9 };
  const { red, exitCode, of } = await examine({ [SERIAL]: { sockets } }, fakeService({ targets: [targetOf(WEBVIEW)] }));
  assert.deepEqual([red, exitCode, of('browsers').code], [['browsers'], 4, 'browser_not_running']);
  assert.match(of('browsers').detail, /^No browser /);

  const service = fakeService({ targets: [targetOf(WEBVIEW)], serve: { dir: 'www', port: 4780 } });
  const named = await examine({ [SERIAL]: { sockets } }, { ...service, target: WEBVIEW });
  assert.deepEqual([named.red, named.skipped, named.exitCode], [[], ['serve_reachable'], 0]);
  assert.deepEqual([service.evaluated, service.listings], [[WEBVIEW], 1]);

  const other = `${OTHER}:chrome`;
  for (const [state, targets] of [
    ['ready', [targetOf(WEBVIEW), targetOf(other)]],
    // Its application does not answer.
    ['no_browser', [targetOf(other)]],
  ] as const) {
    const service = fakeService({ devices: [[{ ...ready(), state }, ready(OTHER)]], targets: [...targets] });
    const { red } = await examine({ [SERIAL]: { sockets }, [OTHER]: FINE }, service);
    assert.deepEqual([red, service.evaluated, service.listings], [[], [other], 1]);
  }
});

test('a target that the service has not reached yet is waited for, even on a phone that is ready', async () => {
  const [chrome, webView, brave] = [targetOf(PHONE), targetOf(WEBVIEW), `${SERIAL}:brave`];
  for (const [firstTargets, target, evaluated, listings] of [
    [[webView], undefined, PHONE, 2],
    [[webView], PHONE, PHONE, 2],
    [[chrome], WEBVIEW, WEBVIEW, 2],
    // Waiting would change nothing: every socket has its target, or the one that has none is not what is to be checked.
    [[webView, chrome], brave, brave, 1],
    [[webView], WEBVIEW, WEBVIEW, 1],
    [[chrome], undefined, PHONE, 1],
  ] as const) {
    const service = fakeService({ firstTargets: [...firstTargets], targets: [webView, chrome] });
    const { red } = await examine({ [SERIAL]: WITH_WEBVIEW }, { ...service, target });
    assert.deepEqual([red, service.evaluated, service.listings], [[], [evaluated], listings]);
  }
});

test('a browser that never answers is told, even when a WebView of its phone can be used', async () => {
  const config = { timeouts: { ...DEFAULTS.timeouts, commandMs: 6000 } };
  const advice = /A browser is open on SM-S901U( \(R5CT1234\))?, but does not answer\. Bring it to the front/;
  const problem = new ToolError('browser_not_running', 'No page is open', { hint: 'Show one in the application.' });
  const other = `${OTHER}:chrome`;
  const check = async (targets: string[], { target, broken }: { target?: string; broken?: string } = {}) => {
    const service = fakeService({
      devices: [[ready(), ready(OTHER)]],
      targets: targets.map((id) => targetOf(id)),
      evaluate: (id) => {
        if (id === broken) throw problem;
        return 2;
      },
    });
    const phones = { [SERIAL]: WITH_WEBVIEW, ...(targets.includes(other) && { [OTHER]: FINE }) };
    const { red, of } = await examine(phones, { ...service, config, target });
    return { red, evaluated: service.evaluated, ...of('page_eval') };
  };
  const [alone, both, named, byDevice, webView, silentWebView] = await Promise.all([
    check([WEBVIEW], { broken: SERIAL }),
    check([WEBVIEW, other], { broken: SERIAL }),
    check([WEBVIEW], { target: PHONE, broken: PHONE }),
    check([WEBVIEW], { target: SERIAL, broken: SERIAL }),
    check([WEBVIEW], { target: WEBVIEW }),
    check([PHONE], { target: WEBVIEW, broken: WEBVIEW }),
  ]);
  for (const { red, detail, hint = '' } of [alone, both, named, byDevice]) {
    // Nobody knows which browser this is, unless the user names it.
    const place = red === named.red ? `chrome on ${NAME}` : NAME;
    assert.deepEqual([red, detail.replace(` (${SERIAL})`, '')], [['page_eval'], `${place}: No page is open`]);
    assert.ok(hint.startsWith(problem.hint), hint);
    assert.match(hint, advice);
  }
  assert.deepEqual(both.evaluated.sort(), [other, SERIAL].sort());
  assert.equal(webView.detail, `"1+1" gave 2 in webview:${SHOP} on ${NAME}`);
  assert.equal(silentWebView.hint, problem.hint);
});

test('one browser that reaches the served directory is enough for its phone', async () => {
  const [brave, other] = [`${SERIAL}:brave`, `${OTHER}:chrome`];
  const refusal = 'The phone cannot reach port 4780 of this computer: it is taken.';
  const examineWithout = async (...lost: string[]) => {
    const loaded: string[] = [];
    const service = fakeService({
      devices: [[{ ...ready(), hint: refusal }, ready(OTHER)]],
      targets: [targetOf(brave), targetOf(PHONE), targetOf(other)],
      serve: { dir: 'www', port: 4780 },
      load: (id, url) => {
        loaded.push(`${id} ${url}`);
        if (lost.includes(id)) throw new ToolError('navigation_failed', 'Cannot load it');
      },
    });
    const { red, exitCode, of } = await examine({ [SERIAL]: FINE, [OTHER]: FINE }, service);
    return { red, exitCode, loaded, ...of('serve_reachable') };
  };
  const ping = 'http://localhost:4780/__cdphone/ping';
  const fine = await examineWithout();
  assert.deepEqual([fine.red, fine.loaded], [[], [`${brave} ${ping}`, `${other} ${ping}`]]);
  const second = await examineWithout(brave);
  assert.deepEqual([second.red, second.detail], [
    [], `chrome on ${NAME} (${SERIAL}), Chrome on ${NAME} (${OTHER}) can load www from http://localhost:4780/`,
  ]);

  const none = await examineWithout(brave, PHONE);
  assert.deepEqual([none.red, none.exitCode], [['serve_reachable'], 4]);
  const failures = ['brave', 'chrome'].map((slug) => `${slug} on ${NAME} (${SERIAL}): Cannot load it`);
  assert.equal(none.detail, failures.join('; '));
  assert.ok(none.hint?.startsWith(`${refusal} Unplug the phone`), none.hint);
});

test('without the phones, or for a target of this computer, the page checks use its browser', async () => {
  const android = { enabled: false, adbPath: null };
  for (const [setting, evaluated] of [
    [{ config: { android, local: { enabled: true, backends: ['default', 'vulkan'] } } },
      ['local:default', 'local:vulkan']],
    [{ target: 'local', config: { local: { enabled: true, backends: ['default', 'vulkan'] } } },
      ['local:default', 'local:vulkan']],
    [{ target: 'local:vulkan' }, ['local:vulkan']],
    [{ target: 'gpu', config: { aliases: { gpu: 'local:vulkan' } } }, ['local:vulkan']],
  ] as const) {
    const targets = [targetOf('local:default'), targetOf('local:vulkan'), targetOf(PHONE)];
    const service = fakeService({ targets });
    // What is wrong with the phones does not matter.
    const phones = { [SERIAL]: { state: 'unauthorized' } };
    const { red, skipped, exitCode, of } = await examine(phones, { ...service, ...setting as Setting, adb: null });
    assert.deepEqual([red, exitCode], [[], 0]);
    assert.deepEqual(skipped, [...PHONE_IDS, 'serve_reachable']);
    assert.deepEqual(service.evaluated, evaluated);
    assert.ok(of('browsers').detail.includes(process.execPath), of('browsers').detail);
  }
});

test('every browser of this computer in the configuration is checked, even one that could not start', async () => {
  const problem = new ToolError('timeout', 'vulkan did not open its port', { hint: 'Leave it out.' });
  const devices = [[{ ...PC, hint: problem.hint, error: problem.toBody() }]];
  const service = fakeService({
    devices,
    targets: [targetOf('local:default')],
    evaluate: (target) => {
      if (target !== 'local:default') throw problem;
      return 2;
    },
  });
  const config = {
    android: { enabled: false, adbPath: null }, local: { enabled: true, backends: ['default', 'vulkan', 'default'] },
  };
  const { red, exitCode, of } = await examine({}, { ...service, config, adb: null });
  assert.deepEqual([red, exitCode], [['page_eval'], 4]);
  assert.deepEqual(service.evaluated.sort(), ['local:default', 'local:vulkan']);
  assert.deepEqual([of('page_eval').detail, of('page_eval').hint],
    ['local:vulkan: vulkan did not open its port', 'Leave it out.']);

  // Only told when the other one is not what is to be checked.
  const named = await examine({}, { ...fakeService({ devices }), config, adb: null, target: 'local:default' });
  assert.deepEqual([named.red, named.of('page_eval').detail],
    [[], '"1+1" gave 2 in local:default. local: vulkan did not open its port. Leave it out.']);
});

test('the browser of this computer has a name, unless there are several', async () => {
  const [first, second] = [targetOf('local:default', 9322), targetOf('local:vulkan', 9323)];
  for (const [targets, places] of [
    [[first], ['Chrome on this computer']], [[first, second], ['local:default', 'local:vulkan']],
  ] as const) {
    const config = { local: { enabled: true, backends: targets.map(({ id }) => id.slice(6)) } };
    const service = fakeService({ devices: [[PC]], targets: [...targets] });
    const { red, of } = await examine({}, { ...service, config, adb: null, target: 'local' });
    assert.deepEqual([red, of('page_eval').detail], [[], `"1+1" gave 2 in ${places.join(', ')}`]);
    assert.equal(of('ports').detail, places.map((place, i) => `${place} has port ${9322 + i}`).join(', '));
  }
});

test('what the service says of a phone that is ready is told', async () => {
  const hint = 'The screen of the phone may turn off: Permission denial.';
  const devices = [[{ ...ready(), hint }, { ...ready(OTHER), hint: 'Not to be checked.' }]];
  const { red, of } = await examine({ [SERIAL]: FINE }, fakeService({ devices }));
  assert.deepEqual([red, of('page_eval').detail], [[], `"1+1" gave 2 in ${PLACE}. ${NAME}: ${hint}`]);
});

test('a port of android.reversePorts without any server is told, and nothing is red', async (t) => {
  const service = fakeService();
  const taken = Number(new URL(await serve(t, {})).port);
  const silent = [await freePort(), await freePort()];
  const portsWith = async (reversePorts: number[], setting: Setting = {}) => {
    const { of, red, exitCode } = await examine({ [SERIAL]: FINE }, {
      ...service, config: { android: { reversePorts } }, ...setting,
    });
    assert.deepEqual([red, exitCode], [[], 0]);
    return of('ports');
  };
  const { ok: isOk, detail } = await portsWith([taken, silent[0]!]);
  assert.equal(isOk, true);
  assert.ok(detail.startsWith(`${PLACE} has port 9222. Nothing answers on port ${silent[0]} of this computer`), detail);
  assert.match(detail, /android\.reversePorts/);
  assert.match((await portsWith(silent)).detail, new RegExp(`Nothing answers on ports ${silent.join(', ')} of this`));

  assert.doesNotMatch((await portsWith([taken])).detail, /Nothing answers/);
  // The browser of this computer does not need them.
  const pc = fakeService({ devices: [[PC]], targets: [targetOf('local:default')] });
  assert.doesNotMatch((await portsWith(silent, { ...pc, target: 'local' })).detail, /Nothing answers/);
});

test('a server on ::1 only, behind an adb reverse set by hand: doctor says how to reach it, and nothing is red', {
  skip: !hasIpv6 && 'this computer has no ::1',
}, async (t) => {
  const port = await freePort();
  const site = createServer((_req, res) => { res.end(); });
  cleanUp(t, () => {
    site.close();
    site.closeAllConnections();
  });
  await new Promise<void>((resolve) => { site.listen(port, '::1', resolve); });
  const fake = new FakeAdb({ [SERIAL]: FINE, [OTHER]: FINE });
  const examinePorts = async () => {
    const { of, red, exitCode } = await examine({}, {
      ...fakeService({ devices: [[ready(), ready(OTHER)]], targets: [targetOf(PHONE), targetOf(`${OTHER}:chrome`)] }),
      adb: new Adb(fake.exec, 5000), config: { android: { reversePorts: [port] } },
    });
    assert.deepEqual([red, exitCode], [[], 0]);
    return of('ports');
  };

  // The port of the other phone leads to cdphone, which reaches ::1.
  fake.reverses.add(`${OTHER} tcp:${port} tcp:${port + 1}`);
  assert.doesNotMatch((await examinePorts()).detail, /::1|Nothing answers/);
  fake.reverses.add(`${SERIAL} tcp:${port} tcp:${port}`);
  const { ok: isOk, detail, hint } = await examinePorts();
  assert.deepEqual([isOk, hint], [true, undefined]);
  // Elsewhere, adb also tries ::1.
  if (process.platform !== 'win32') return assert.doesNotMatch(detail, /::1/);
  const problem = `. On ${NAME} (${SERIAL}), the server on port ${port} of this computer only listens on ::1, `;
  assert.ok(detail.includes(problem), detail);
  assert.ok(detail.includes(`Run "adb -s ${SERIAL} reverse --remove tcp:${port}"`), detail);
  assert.match(detail, /start the server on 127\.0\.0\.1/);
  assert.ok(!detail.includes(`-s ${OTHER}`), detail);
});

test('a browser of this computer that is missing is told, and is only red when it is needed', async () => {
  const chromePath = join(import.meta.dirname, 'no-browser-here');
  const problem = new ToolError('chrome_not_found', `There is no browser at ${chromePath}`);
  const devices = [[{ ...PC, state: 'unavailable', error: problem.toBody() }, ready()] as DeviceStatus[]];
  const config = { local: { enabled: true, chromePath } };
  const phone = await examine({ [SERIAL]: FINE }, { ...fakeService({ devices }), config });
  assert.deepEqual([phone.red, phone.exitCode], [[], 0]);
  assert.ok(phone.of('browsers').detail.includes(chromePath), phone.of('browsers').detail);

  const service = fakeService({ devices, targets: [], evaluate: () => { throw problem; } });
  const pc = await examine({}, { ...service, config, target: 'local:default' });
  // Its problem is on the computer, as for any other command.
  assert.deepEqual([pc.red, pc.exitCode, pc.of('page_eval').code], [['page_eval'], 3, 'chrome_not_found']);
  assert.match(pc.of('page_eval').hint ?? '', /CDPHONE_CHROME/);

  const config2 = { local: { enabled: false, chromePath } };
  const without = await examine({ [SERIAL]: FINE }, { ...fakeService(), config: config2 });
  assert.ok(!without.of('browsers').detail.includes(chromePath), without.of('browsers').detail);
});

test('--target of a phone leaves the others out', async () => {
  const phones = { [SERIAL]: FINE, [OTHER]: { state: 'unauthorized' }, X1: { ...FINE, locked: true } };
  const targets = [targetOf(PHONE), targetOf(`${SERIAL}:brave`, null)];
  for (const setting of [{ target: PHONE }, { target: 'mine', config: { aliases: { mine: PHONE } } }]) {
    const service = fakeService({ targets });
    const { red, exitCode, of } = await examine(phones, { ...service, ...setting });
    assert.deepEqual([red, exitCode, service.evaluated], [[], 0, [PHONE]]);
    assert.ok(!of('devices').detail.includes(OTHER), of('devices').detail);
  }
  const { red, of } = await examine(phones, { ...fakeService(), target: 'R5CT9999:chrome' });
  assert.deepEqual(red, ['devices']);
  assert.match(of('devices').detail, new RegExp(`R5CT9999:chrome.*${SERIAL}`));
});

test('a phone is called by its name, and its long serial number is only told once', async () => {
  const phones = {
    [SERIAL]: { ...FINE, properties: { 'ro.product.marketname': 'Redmi Note 13', 'ro.product.model': '23129RAA4G' } },
    [OTHER]: { ...FINE, properties: { 'ro.product.model': 'Pixel 8' } },
  };
  const brave = targetOf(`${SERIAL}:brave`);
  brave.browser = { ...brave.browser, name: 'Brave' };
  for (const [target, evaluated] of [
    ['redmi', brave.id], ['REDMI:brave', brave.id], [SERIAL.slice(0, 5).toLowerCase(), brave.id],
    ['pixel', `${OTHER}:chrome`],
  ] as const) {
    const service = fakeService({
      devices: [[ready(), ready(OTHER)]], targets: [brave, targetOf(`${OTHER}:chrome`)],
      serve: { dir: 'www', port: 4780 },
    });
    const { red, results, of } = await examine(phones, { ...service, target });
    assert.deepEqual([red, service.evaluated], [[], [evaluated]], target);
    if (evaluated !== brave.id) continue;
    assert.equal(of('devices').detail, `Redmi Note 13 (${SERIAL})`);
    assert.equal(of('page_eval').detail, '"1+1" gave 2 in Brave on Redmi Note 13');
    assert.equal(results.map(({ detail }) => detail).join().split(SERIAL).length, 2, 'one serial number in all');
  }

  const both = await examine(phones, { ...fakeService(), target: 'e' });
  assert.deepEqual([both.red, both.of('devices').code], [['devices'], 'target_ambiguous']);
  assert.match(both.of('devices').detail, new RegExp(`Redmi Note 13 \\(${SERIAL}\\), Pixel 8 \\(${OTHER}\\)`));
});

test('--target of a serial number checks the browsers of this phone, and never its WebViews', async () => {
  const phones = { [SERIAL]: WITH_WEBVIEW, [OTHER]: { state: 'unauthorized' }, X1: { ...FINE, locked: true } };
  const brave = `${SERIAL}:brave`;
  const targets = ['local:default', PHONE, brave, WEBVIEW, 'X1:chrome'].map((id) => targetOf(id));
  const service = fakeService({ targets });
  const { red, exitCode, of } = await examine(phones, { ...service, target: SERIAL });
  assert.deepEqual([red, exitCode, service.evaluated], [[], 0, [PHONE, brave]]);
  assert.ok(!of('devices').detail.includes(OTHER), of('devices').detail);
  assert.ok(!of('ports').detail.includes('X1'), of('ports').detail);

  const app = await examine({ [SERIAL]: { sockets: { webview_devtools_remote_18279: 10 } } }, {
    ...fakeService({ targets: [targetOf(WEBVIEW)] }), target: 'mine', config: { aliases: { mine: SERIAL } },
  });
  assert.deepEqual([app.red, app.exitCode, app.of('browsers').code], [['browsers'], 4, 'browser_not_running']);
  assert.match(app.of('browsers').detail, /^No browser /);

  const missing = await examine(phones, { ...fakeService(), target: 'R5CT9999' });
  assert.deepEqual(missing.red, ['devices']);
  assert.match(missing.of('devices').detail, new RegExp(`R5CT9999.*${SERIAL}`));
});

test('a phone that the service has not examined yet is waited for', { concurrency: true }, async (t) => {
  const notYet = new ToolError('timeout', 'The phone has not answered yet', { retryable: true }).toBody();
  const cases: [name: string, before: DeviceStatus[]][] = [
    ['just plugged in', []],
    ['being examined', [{ ...ready(), state: 'unavailable', error: notYet }]],
    ['the list of adb is not there yet', [{ ...ready('android'), state: 'unavailable', error: notYet }]],
    // What adb says is more recent: the service only looks at some things every 10 seconds.
    ['just unlocked', [{ ...ready(), state: 'locked' }]],
    ['browser just opened', [{ ...ready(), state: 'no_browser' }]],
    ['just plugged in again', [{ ...ready(), state: 'offline' }]],
  ];
  await Promise.all(cases.map(([name, before]) => t.test(name, async () => {
    const service = fakeService({ devices: [before, before, [ready()]] });
    const { red } = await examine({ [SERIAL]: FINE }, service);
    assert.deepEqual([red, service.listings], [[], 3]);
  })));
});

test('a phone that takes a second to be examined is waited for, even with a short time limit', async () => {
  const notYet = new ToolError('timeout', 'The phone has not answered yet', { retryable: true });
  for (const commandMs of [4000, 5000]) {
    const { call, openTab } = fakeService();
    const readyAt = Date.now() + 1000;
    const lateCall = (async (command: string, body: object, opts: { timeoutMs: number }) => {
      if (command === 'status' || Date.now() >= readyAt) return call(command, body, opts);
      if (command === 'eval') return fail(notYet, { startedAt: 0 });
      const devices = [{ ...ready(), state: 'unavailable', error: notYet.toBody() }];
      return ok({ devices, targets: [] }, { startedAt: 0 });
    }) as typeof callService;
    const config = { timeouts: { ...DEFAULTS.timeouts, commandMs } };
    const { red } = await examine({ [SERIAL]: FINE }, { call: lateCall, openTab, config });
    assert.deepEqual(red, [], `${commandMs} ms`);
  }
});

test('a problem that will not go away by itself is told at once', async () => {
  const error = new ToolError('adb_not_found', 'adb was not found on this computer');
  const service = fakeService({
    devices: [[{ ...ready('android'), state: 'unavailable', error: error.toBody() }]],
    targets: [],
    evaluate: () => { throw error; },
  });
  const { red } = await examine({ [SERIAL]: FINE }, service);
  assert.deepEqual([red, service.listings], [['page_eval'], 1]);
});

test('the wait for a phone and the checks themselves end within the time limit', async () => {
  const timeouts = { ...DEFAULTS.timeouts, commandMs: 6000 };
  const notYet = new ToolError('timeout', 'The phone has not answered yet', { retryable: true });
  const service = fakeService({
    devices: [[{ ...ready(), state: 'unavailable', error: notYet.toBody() }]],
    targets: [],
    evaluate: () => { throw notYet; },
  });
  let startedAt = performance.now();
  const waited = await examine({ [SERIAL]: FINE }, { ...service, config: { timeouts } });
  assert.deepEqual([waited.red, waited.exitCode], [['page_eval'], 4]);
  assert.match(waited.of('page_eval').detail, /not answered yet/);
  assert.ok(service.listings > 1, `${service.listings} listings`);
  assert.ok(performance.now() - startedAt < timeouts.commandMs);

  startedAt = performance.now();
  const answersOnce: Exec = async ([command]) => {
    if (command !== 'version') return new Promise(() => {});
    await sleep(100);
    return { code: 0, stdout: Buffer.from('Version 35.0.2'), stderr: '' };
  };
  const silent = await examine({}, {
    ...fakeService(),
    adb: new Adb(answersOnce, timeoutMs),
    config: { timeouts: { ...timeouts, commandMs: 1000 } },
  });
  assert.equal(silent.red[0], 'devices');
  // The limit that the user knows, and not what the first check has left of it.
  assert.equal(silent.of('devices').detail, 'The checks did not finish within 1000 ms');
  assert.match(silent.of('devices').hint ?? '', /--timeout/);
  assert.ok(performance.now() - startedAt < 3000);
});

test('a service started without what is to be checked → service red', async () => {
  // A phone plugged in a moment ago can be missing from the list for a while.
  const config = { timeouts: { ...DEFAULTS.timeouts, commandMs: 6000 } };
  for (const [option, setting, devices] of [
    ['--no-local', { target: 'local:default' }, [ready()]],
    ['--no-local', { target: 'local' }, [ready()]],
    ['--no-android', {}, [PC]],
  ] as const) {
    const service = fakeService({ devices: [[...devices]] });
    const { red, exitCode, of } = await examine({ [SERIAL]: FINE }, { ...service, ...setting, config });
    assert.deepEqual([red, exitCode], [['service'], 3]);
    assert.match(of('service').hint ?? '', new RegExp(`cdphone down.*cdphone up.*${option}`));
  }
});

test('the served directory cannot be reached → serve_reachable red', async (t) => {
  const chrome = await sharedChrome(t);
  if (!chrome) return;
  const { checkSame } = await openTabs(t, chrome.base);
  const stranger = await serve(t, { '/__cdphone/ping': 'something else' });
  const refusal = `The phone cannot reach port 4780 of this computer: it is taken.`;
  for (const [port, message, hint] of [
    [await freePort(), /ERR_CONNECTION_REFUSED/, /plug it back in/],
    [Number(new URL(stranger).port), /[Aa]nother program/, /serve\.port/],
  ] as const) {
    const service = fakeService({
      devices: [[{ ...ready(), hint: refusal }]],
      targets: [targetOf(PHONE, chrome.port)],
      serve: { dir: 'www', port },
    });
    const { red, exitCode, of } = await examine({ [SERIAL]: FINE }, { ...service, openTab: openOwnTab });
    assert.deepEqual([red, exitCode], [['serve_reachable'], 4]);
    assert.match(of('serve_reachable').detail, message);
    assert.match(of('serve_reachable').hint ?? '', hint);
    // What the service knows of the phone is often the reason.
    assert.ok(of('serve_reachable').hint?.includes(refusal), of('serve_reachable').hint);
    await checkSame();
  }
});

test('every red check has a non-empty hint', async (t) => {
  withoutService(t);
  const chrome = await sharedChrome(t);
  if (!chrome) return;
  const node = Object.getOwnPropertyDescriptor(process, 'versions')!;
  Object.defineProperty(process, 'versions', { ...node, value: { ...process.versions, node: '20.19.0' } });
  t.after(() => Object.defineProperty(process, 'versions', node));

  const mute = (async () => { throw new ToolError('timeout', 'no answer'); }) as typeof callService;
  const reds: CheckResult[] = [];
  for (const [phones, setting] of [
    [{ [SERIAL]: FINE }, { call: mute }],
    [{ [SERIAL]: FINE }, { adb: null }],
    [{}, {}],
    [{ [SERIAL]: { state: 'unauthorized' } }, {}],
    [{ [SERIAL]: { ...FINE, locked: true } }, {}],
    [{ [SERIAL]: {} }, {}],
    [{ [SERIAL]: FINE }, fakeService({ targets: [targetOf(PHONE, null)] })],
    [{ [SERIAL]: FINE }, fakeService({ evaluate: () => 3 })],
    [{ [SERIAL]: FINE }, {
      ...fakeService({ targets: [targetOf(PHONE, chrome.port)], serve: { dir: 'www', port: await freePort() } }),
      openTab: openOwnTab,
    }],
  ] as [Record<string, Partial<FakePhone>>, Setting][]) {
    const { results, exitCode } = await examine(phones, setting);
    assert.match(resultOf(results, 'node').detail, /20\.19\.0/);
    assert.equal(exitCode, 3);
    reds.push(...results.filter((check) => !check.ok && !check.skipped));
  }
  for (const { id, hint } of reds) assert.ok(hint?.trim(), id);
  assert.deepEqual(new Set(reds.map(({ id }) => id)), new Set(IDS));
});

test('doctorExitCode is that of the first red check', () => {
  const result = (id: string, state: 'ok' | 'red' | 'skipped'): CheckResult => (
    { id, ok: state === 'ok', skipped: state === 'skipped', detail: 'x' }
  );
  for (const id of IDS) {
    const environment = ['node', 'adb', 'service', 'ports'].includes(id);
    assert.equal(doctorExitCode([result(id, 'red')]), environment ? 3 : 4, id);
    assert.equal(doctorExitCode([result(id, 'ok'), result(id, 'skipped')]), 0, id);
  }
  assert.equal(doctorExitCode([result('screen', 'red'), result('service', 'red')]), 4);
  assert.equal(doctorExitCode([{ ...result('page_eval', 'red'), code: 'chrome_not_found' }]), 3);
  assert.equal(doctorExitCode([{ ...result('page_eval', 'red'), code: 'timeout' }]), 4);
  assert.equal(doctorExitCode([{ ...result('service', 'red'), code: 'timeout' }]), 3);
  assert.equal(doctorExitCode([result('screen', 'skipped'), result('service', 'red'), result('page_eval', 'red')]), 3);
});

test('cli: doctor --json prints data.checks and exits with doctorExitCode', async (t) => {
  const { home, dir, answer, call } = await newProject(t);
  const check = async (...args: string[]) => {
    const { code, envelope, stderr } = await answer('doctor', '--json', ...args);
    assert.ok(envelope.ok, JSON.stringify(envelope));
    assert.deepEqual(Object.keys(envelope.data), ['checks']);
    const checks = envelope.data.checks as CheckResult[];
    assert.deepEqual([checks.map(({ id }) => id), stderr], [IDS, '']);
    assert.equal(code, doctorExitCode(checks));
    return { ...idsOf(checks), code, of: (id: string) => resultOf(checks, id) };
  };
  // This project names an adb that does not exist.
  const missing = await check();
  assert.deepEqual([missing.red, missing.code], [['adb'], 3]);
  assert.ok(missing.of('adb').detail.includes(join(dir, 'no-adb-here')), missing.of('adb').detail);
  if (!chromeOrSkip(t)) return;
  const early = await check('-t', 'local');
  assert.deepEqual([early.red, early.code], [[], 0]);
  assert.deepEqual(readdirSync(home), [], 'doctor does not start the service');

  mkdirSync(join(dir, 'site'));
  await call('up', '--serve', 'site');
  const pc = await check('-t', 'local');
  assert.deepEqual([pc.red, pc.skipped, pc.code], [[], PHONE_IDS, 0]);
  assert.ok(pc.of('serve_reachable').detail.includes(join(dir, 'site')), pc.of('serve_reachable').detail);

  writeFileSync(join(dir, 'cdphone.config.json'), JSON.stringify({ android: { enabled: false } }));
  assert.equal((await check()).code, 0);
  const late = await check('--timeout', '1');
  assert.equal(late.code, 3);
  assert.match(late.of('service').detail, /1 ms/);
});
