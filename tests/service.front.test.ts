import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { Adb } from '../src/adb/adb.js';
import { CdpClient } from '../src/cdp/client.js';
import { activateTarget, closeTarget, newTarget } from '../src/cdp/http.js';
import { Budget } from '../src/core/budget.js';
import { createAndroidDriver } from '../src/drivers/android.js';
import type { TargetHandle } from '../src/drivers/types.js';
import type { PageSession } from '../src/pages/page-session.js';
import { tryToShowApp, whileShown } from '../src/service/front.js';
import { coveredBrowser, PIXELS } from './helpers/covered-browser.js';
import { cleanUp } from './helpers/cleanup.js';
import { failsWith } from './helpers/errors.js';
import { adbFixture, FakeAdb, slowAdb } from './helpers/fake-adb.js';
import { html } from './helpers/page.js';
import { phoneService, runService, SERIAL, testConfig } from './helpers/service.js';

const timeoutMs = 15_000;
const BRAVE = 'com.brave.browser';
const HOME = 'com.android.launcher3';
const url = 'https://page.example/';
const DRAWN = 'new Promise((resolve) => requestAnimationFrame(() => resolve("drawn")))';
const LOOK = 'dumpsys activity activities';
const TAP = { gesture: { kind: 'tap', x: 1, y: 1 } };
/** Unlike that of a tap, its answer has no note when the page does not say what it has got. */
const SWIPE = { gesture: { kind: 'swipe', from: [1, 1], to: [1, 2], ms: 1 } };
const TOUCH = 'Input.dispatchTouchEvent';
const MOUSE = 'Input.dispatchMouseEvent';
const CAPTURE = 'Page.captureScreenshot';

/** How long something takes, in milliseconds, with what it gives. */
async function timed<T>(work: Promise<T>): Promise<{ ms: number; result: T }> {
  const startedAt = performance.now();
  const result = await work;
  return { ms: Math.round(performance.now() - startedAt), result };
}

/**
 * A phone whose browser can go behind another application, and a service that uses it. Without "tells", this version of
 * Android does not say what is on the screen. "pageMs" is how long after its application a page comes back.
 */
async function phoneToLeave(
  t: TestContext,
  { tells = true, app = BRAVE, socket = 'chrome_devtools_remote', pageMs = 0, now }: {
    tells?: boolean; app?: string; socket?: string; pageMs?: number; now?: () => number;
  } = {},
) {
  const browser = await coveredBrowser(t, app);
  const android = { obeys: true };
  let arrival: NodeJS.Timeout | undefined;
  const show = (seen: string[]) => {
    if (tells) phone.seen = seen;
    clearTimeout(arrival);
    if (!seen.includes(app)) browser.leave();
    else if (pageMs > 0) arrival = setTimeout(browser.comeBack, pageMs);
    else browser.comeBack();
  };
  /** Another tool asks a tab to come to the front, without the service knowing it: by default, that of "open". */
  const activate = (tab = `${browser.urls.length}`) => (
    activateTarget(`http://127.0.0.1:${browser.port}`, tab, timeoutMs)
  );
  const fake = new FakeAdb({ [SERIAL]: {
    sockets: { [socket]: browser.port },
    // An application takes a while to be displayed.
    browsers: { [app]: () => { if (android.obeys) setTimeout(show, 300, [app]); } },
  } });
  const phone = fake.phones[SERIAL]!;
  show([app]);
  const adb = slowAdb(fake);
  const drivers = [createAndroidDriver({ adb: new Adb(adb.exec, 5000), reversePorts: [], now })];
  const service = await runService(t, await testConfig(undefined), { drivers });
  /** Runs a command, and gives its result with what it has asked of the phone. */
  const watch = async (command: string, body: object = {}) => {
    const [looks, starts] = [fake.received(LOOK).length, fake.received('am start').length];
    const data = await service.call(command, { timeoutMs, ...body });
    return { data, looks: fake.received(LOOK).length - looks, starts: fake.received('am start').length - starts };
  };
  /** A connection to the page of "open" through the port of the target, as that of a script. */
  const script = async () => {
    const [target] = await service.targets();
    const base = `http://127.0.0.1:${target!.gatewayPort}`;
    const connect = async (path: string) => {
      const client = await CdpClient.connect(`${base.replace('http', 'ws')}/devtools/${path}`, { timeoutMs });
      cleanUp(t, () => client.close());
      return client;
    };
    return { base, connect, page: await connect(`page/${browser.urls.length}`) };
  };
  const starts = () => fake.received('am start').length;
  return { ...service, activate, adb, android, browser, fake, phone, script, show, starts, watch };
}

/** Runs a command that has to succeed, and gives what the user is told besides its result. */
const noteFrom = (ask: Awaited<ReturnType<typeof runService>>['ask']) => async (command: string, body: object = {}) => {
  const answer = await ask(command, { timeoutMs, ...body });
  assert.ok(answer.ok, JSON.stringify(answer));
  return answer.note;
};

test('the simulated browser believes that it is visible once asked to, and draws only when it is', async (t) => {
  const browser = await coveredBrowser(t, BRAVE);
  const page = await CdpClient.connect(`ws://127.0.0.1:${browser.port}/devtools/page/1`, { timeoutMs });
  cleanUp(t, () => page.close());
  const valueOf = async (expression: string) => (
    (await page.send<{ result: { value: unknown } }>('Runtime.evaluate', { expression })).result.value
  );
  assert.deepEqual([await valueOf('document.visibilityState'), await valueOf(DRAWN)], ['visible', 'drawn']);
  browser.leave();
  assert.equal(await valueOf('document.visibilityState'), 'hidden');
  await page.send('Page.bringToFront');
  assert.equal(await valueOf('document.visibilityState'), 'visible');
  let isDrawn = false;
  const image = page.send('Page.captureScreenshot').then(() => { isDrawn = true; });
  await sleep(200);
  assert.equal(isDrawn, false);
  browser.comeBack();
  await image;
});

for (const tells of [true, false]) {
  const which = tells ? 'Android tells what is in front' : 'only the page tells that it is hidden';
  test(`a browser left for another application comes back before its page is used, when ${which}`, async (t) => {
    const { browser, call, show, watch } = await phoneToLeave(t, { tells });
    await call('open', { url, timeoutMs });
    assert.equal(browser.onScreen, url);
    for (const [command, body, check] of [
      ['shot', {}, (data) => assert.equal(data.pngBase64, PIXELS)],
      ['touch', TAP, () => assert.deepEqual(browser.touches.splice(0), ['touchStart', 'touchEnd'])],
      ['eval', { expression: DRAWN }, (data) => assert.equal(data.value, 'drawn')],
      ['open', { url }, (data) => assert.equal(data.url, url)],
    ] as [string, object, (data: any) => void][]) {
      show([HOME]);
      const startedAt = Date.now();
      const { data, starts } = await watch(command, body);
      check(data);
      assert.equal(browser.onScreen, url, command);
      assert.equal(starts, 1, command);
      assert.ok(Date.now() - startedAt < 5000, `${command}: ${Date.now() - startedAt} ms`);
    }
    if (tells) assert.deepEqual(browser.tooEarly, []);
  });
}

test('nothing is believed of a page that another tool has asked to come to the front', async (t) => {
  const { activate, browser, call, show } = await phoneToLeave(t);
  await call('open', { url, timeoutMs });
  const uses = [['shot', {}], ['touch', TAP], ['eval', { expression: DRAWN }]] as [string, object][];
  const withCurrentTab = uses.map(([command, body]) => [command, { ...body, currentTab: true }] as const);
  for (const [command, body] of [...uses, ['open', { url }] as const, ...withCurrentTab]) {
    show([HOME]);
    await activate();
    assert.deepEqual([browser.believesVisible(url), browser.onScreen], [true, undefined]);
    const { ms } = await timed(call(command, { ...body, timeoutMs }));
    assert.equal(browser.onScreen, url, command);
    assert.ok(ms < 5000, `${command}: ${ms} ms`);
  }

  // An image seen before the browser was left proves nothing, even when the changes since are not counted.
  for (const limit of [0, 50]) {
    browser.countUpTo(limit);
    for (let i = 0; i < 30; i++) for (const seen of [HOME, BRAVE]) show([seen]);
    await call('eval', { expression: '1', timeoutMs });
    show([HOME]);
    await activate();
    await call('eval', { expression: DRAWN, timeoutMs });
    assert.equal(browser.onScreen, url, `${limit} changes`);
  }
});

test('a page that draws nothing is not on the screen, even when Android sees its browser', async (t) => {
  const { activate, browser, call, failure, show, starts, watch } = await phoneToLeave(t);
  await call('open', { url, timeoutMs });
  // As when the settings of the browser cover the page: they belong to the same application.
  browser.leave();
  await activate();
  const commands = [['shot', {}], ['touch', { ...TAP, currentTab: true }], ['open', { url }]] as const;
  await Promise.all(commands.map(async ([command, body]) => {
    const { ms, result } = await timed(failure(command, { ...body, timeoutMs: 30_000 }));
    assert.deepEqual([result.code, result.retryable], ['browser_not_running', true], result.message);
    assert.match(result.message, /^Brave on SM-S901U does not show its page$/);
    assert.match(result.hint, /another screen of the browser/);
    assert.ok(ms < 10_000, `${command}: ${ms} ms`);
  }));
  // A script may do without it. Otherwise, the user learns why it did not end.
  const { ms, result } = await timed(watch('eval', { expression: '1 + 1' }));
  assert.deepEqual(result, { data: { type: 'number', value: 2 }, looks: 1, starts: 0 });
  assert.ok(ms < 2000, `${ms} ms`);
  const late = await failure('eval', { expression: DRAWN, timeoutMs: 4000 });
  assert.equal(late.code, 'timeout');
  assert.match(late.hint, /does not show its page\..*another screen of the browser.*allow more time with --timeout/);
  assert.equal(starts(), 0);

  show([BRAVE]);
  await call('shot', { timeoutMs });
});

test('a page that is slow to draw is not taken for one behind another application', async (t) => {
  const { browser, watch } = await phoneToLeave(t);
  await watch('open', { url });
  browser.drawEvery(900);
  for (const [command, body, limit] of [
    ['eval', { expression: '1' }, 1], ['shot', {}, 1], ['touch', TAP, 1], ['open', { url: `${url}slow` }, 4],
  ] as const) {
    // It has to prove again that it draws.
    browser.leave();
    browser.comeBack();
    const { ms, result: { looks, starts } } = await timed(watch(command, body));
    assert.ok(looks > 0 && looks <= limit, `${command}: ${looks} looks`);
    assert.equal(starts, 0, command);
    assert.ok(ms < (command === 'eval' ? 800 : 5000), `${command}: ${ms} ms`);
  }

  // Once "open" has seen the tab draw, a page that takes longer than that to begin is no reason to fail.
  browser.whileLoading(async () => { browser.drawEvery(60_000); });
  const { ms, result } = await timed(watch('open', { url: `${url}slower` }));
  assert.deepEqual([result.data.url, result.starts], [`${url}slower`, 0]);
  assert.ok(ms < 5000, `${ms} ms`);

  // Nor is one that never draws a reason to stay there.
  browser.whileLoading(async () => { browser.drawEvery(5); });
  await watch('open', { url });
  assert.equal(browser.onScreen, url);
});

test('a browser left during a capture or a touch is told at once, and comes back with the next command', async (t) => {
  const { browser, call, failure, phone, show } = await phoneToLeave(t);
  await call('open', { url, timeoutMs });
  const { connections } = browser;
  const hold = { gesture: { kind: 'hold', x: 1, y: 1, ms: 1000 } };
  for (const [command, body, method] of [
    ['shot', {}, CAPTURE], ['touch', TAP, TOUCH], ['touch', { ...TAP, currentTab: true }, TOUCH],
    ['touch', { ...hold, currentTab: true }, TOUCH],
  ] as const) {
    browser.interrupt(method, () => show([HOME]));
    const { ms, result } = await timed(failure(command, { ...body, timeoutMs: 30_000 }));
    assert.deepEqual([result.code, result.retryable], ['browser_not_running', true], result.message);
    assert.match(result.message, /^Brave on SM-S901U went behind another application of the phone$/);
    assert.match(result.hint, /^Run the command again/);
    assert.ok(ms < 5000, `${command}: ${ms} ms`);
    await call(command, { ...body, timeoutMs });
    assert.equal(browser.onScreen, url);
    // The finger that was down does not stay there.
    const expected = command === 'touch' ? ['touchStart', 'touchCancel', 'touchStart', 'touchEnd'] : [];
    assert.deepEqual(browser.touches.splice(0), expected, JSON.stringify(body));
  }
  await sleep(200);
  assert.equal(browser.connections, connections);

  // A phone that is only slow is waited for.
  browser.interrupt(CAPTURE, () => browser.drawEvery(5000));
  assert.equal((await call('shot', { timeoutMs })).pngBase64, PIXELS);
  browser.drawEvery(5);

  browser.interrupt(TOUCH, () => {
    phone.locked = true;
    browser.leave();
  });
  const { ms, result: { code } } = await timed(failure('touch', { ...TAP, timeoutMs: 30_000 }));
  assert.equal(code, 'device_locked');
  assert.ok(ms < 5000, `${ms} ms`);
});

test('a real page gets the end of a touch that was given up, even when it has to be shown again first', async (t) => {
  const running = await phoneService(t, { phone: { seen: ['com.android.chrome'] } });
  if (!running) return;
  const { begin, call, chrome, failure, phone, until, valueOf } = running;
  await call('open', { url: html(`<body style="touch-action: none"><script>
    window.seen = [];
    for (const type of ['touchstart', 'touchend', 'touchcancel']) addEventListener(type, () => seen.push(type));
  </script>`), timeoutMs });
  // The command then has a connection of its own to the page.
  const hold = { gesture: { kind: 'hold', x: 40, y: 50, ms: 3000 }, currentTab: true, timeoutMs };
  const client = begin('touch', hold);
  await until('seen.length > 0');
  client.leave();
  await until('seen.length > 1');
  assert.deepEqual(await valueOf('seen.splice(0)'), ['touchstart', 'touchcancel']);

  const stopped = failure('touch', hold);
  await until('seen.length > 0');
  phone.seen = [HOME];
  const other = await newTarget(chrome.base, 'about:blank', timeoutMs);
  assert.match((await stopped).message, /went behind another application of the phone$/);
  phone.seen = ['com.android.chrome'];
  await closeTarget(chrome.base, other.id, timeoutMs);
  // The hold has ended by itself meanwhile.
  await until('seen.length > 1');
  assert.deepEqual(await valueOf('seen'), ['touchstart', 'touchend']);
});

for (const tells of [true, false]) {
  const which = tells ? 'Android sees its browser' : 'Android says nothing';
  test(`a page that hides during a capture or a touch has left the screen, even when ${which}`, async (t) => {
    const { activate, browser, call, failure, show } = await phoneToLeave(t, { tells });
    await call('open', { url, timeoutMs });
    for (const [command, body, method] of [['shot', {}, CAPTURE], ['touch', TAP, TOUCH]] as const) {
      browser.interrupt(method, () => {
        // Another tab comes over the page.
        if (tells) void activate('1');
        else show([HOME]);
      });
      const { ms, result } = await timed(failure(command, { ...body, timeoutMs: 30_000 }));
      assert.equal(result.code, 'browser_not_running', result.message);
      assert.match(result.message, tells ? /does not show its page$/ : /went behind another application of the phone$/);
      assert.ok(ms < 5000, `${command}: ${ms} ms`);
      await call(command, { ...body, timeoutMs });
    }
  });
}

test('what takes long is only given up once the page or Android says that it has left the screen', async () => {
  let isInFront: boolean | undefined;
  let display = 'still';
  const handle = {
    descriptor: { id: 'A:chrome' }, isInFront: async () => isInFront, isLocked: async () => false,
  } as unknown as TargetHandle;
  const page = { display: async () => display } as unknown as PageSession;
  const run = <T>(work: (signal: AbortSignal) => Promise<T>, on = handle) => (
    whileShown(page, on, new Budget('It', 1000), () => {}, work)
  );
  // A page that is busy with a touch does not say that it is shown.
  for (isInFront of [true, undefined]) assert.equal(await run(() => sleep(700, 'done')), 'done');
  // On this computer, there is no other application to come back from.
  display = 'hidden';
  assert.equal(await run(() => sleep(700, 'done'), { descriptor: { id: 'local:default' } } as TargetHandle), 'done');

  for (const [seen, state, message] of [
    [false, 'still', /went behind another application/], [undefined, 'hidden', /went behind another application/],
    [true, 'hidden', /does not show its page/],
  ] as const) {
    [isInFront, display] = [seen, state];
    // What the work still has to do before it ends comes first, as its connection may be closed just after.
    let isOver = false;
    const stopped = run(async (signal) => {
      await sleep(60_000, undefined, { signal }).catch(() => {});
      await sleep(100);
      isOver = true;
    });
    await assert.rejects(stopped, failsWith('browser_not_running', message));
    assert.equal(isOver, true);
  }
});

test('a client that leaves while an image is being cut does not block the service', async () => {
  const [frontUrl, budgetUrl] = ['service/front.js', 'core/budget.js'].map((file) => (
    JSON.stringify(new URL(`../src/${file}`, import.meta.url))
  ));
  // A blocked event loop would also hold back the time limit of the test: only another process can end it.
  const script = `
    const { whileShown } = await import(${frontUrl});
    const { Budget } = await import(${budgetUrl});
    const client = new AbortController();
    const budget = new Budget('It', 60000, { signal: client.signal });
    const shot = whileShown({}, { descriptor: { id: 'A:chrome' } }, budget, () => {}, () => (
      new Promise((resolve) => setTimeout(resolve, 300, 'cut'))
    ));
    setTimeout(() => client.abort(), 50);
    console.log(await shot);
  `;
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '--eval', script],
    { timeout: 30_000, killSignal: 'SIGKILL' },
  );
  assert.equal(stdout.trim(), 'cut');
});

test('a page that draws is used even when Android sees no activity of its application', async (t) => {
  // As that of a keyboard, or of a window over the others.
  const app = 'com.example.keyboard';
  const { browser, call, fake, lines, phone, starts } = await phoneToLeave(t, {
    app, socket: 'webview_devtools_remote_20628',
  });
  phone.seen = [HOME];
  const target = `${SERIAL}:webview:${app}`;
  const { ms } = await timed(call('open', { target, url, timeoutMs }));
  assert.deepEqual([browser.onScreen, starts()], [url, 0]);
  assert.ok(ms < 3000, `${ms} ms`);
  phone.browsers[app] = () => {};
  await Promise.all([false, true].flatMap((currentTab) => [
    call('shot', { target, currentTab, timeoutMs }), call('touch', { target, ...TAP, currentTab, timeoutMs }),
  ]));
  assert.match(lines.join('\n'), /stays behind another application of the phone, but its page draws/);

  browser.leave();
  const asked = fake.received(LOOK).length;
  await Promise.all([false, true].map((currentTab) => assert.rejects(
    call('shot', { target, currentTab, timeoutMs }), /stays behind another application of the phone$/,
  )));
  assert.ok(fake.received(LOOK).length > asked);
});

test('open puts its page on the screen, even when the browser was behind or when the user leaves it', async (t) => {
  // Its new tab says that it is visible, so that nothing but its images can tell when Android does not.
  const mute = await phoneToLeave(t, { tells: false });
  mute.show(['com.android.settings']);
  assert.equal((await mute.watch('open', { url })).starts, 1);
  assert.equal(mute.browser.onScreen, url);

  const { browser, call, show, watch } = await phoneToLeave(t);
  // Already open, but behind the settings: its tab would otherwise open there.
  show(['com.android.settings']);
  await call('open', { url, timeoutMs });
  assert.deepEqual([browser.onScreen, browser.focused, browser.tooEarly], [url, url, []]);

  browser.whileLoading(async () => { show([HOME]); });
  const { starts } = await watch('open', { url: `${url}next` });
  assert.deepEqual([browser.onScreen, browser.tooEarly, starts], [`${url}next`, [], 1]);
});

test('a phone is asked what is in front once by shot, touch and open, and not at all by the others', async (t) => {
  const { fake, show, watch } = await phoneToLeave(t);
  for (const seen of [[BRAVE], ['com.example.notes', BRAVE]]) {
    show(seen);
    for (const [command, body, expected] of [
      ['open', { url }, 1], ['shot', {}, 1], ['touch', TAP, 1], ['eval', { expression: '1' }, 0], ['console', {}, 0],
    ] as [string, object, number][]) {
      const { looks, starts } = await watch(command, body);
      assert.deepEqual([looks, starts], [expected, 0], `${command}, next to ${seen}`);
    }
  }

  // This one needs a real page.
  const real = await phoneService(t, { phone: {
    seen: ['com.android.chrome'],
    shell: { 'dumpsys SurfaceFlinger': '', 'wm density': 'Physical density: 420\n', 'wm size': '' },
  } });
  if (!real) return;
  await real.call('open', { url: 'about:blank', timeoutMs });
  assert.equal(await real.valueOf(DRAWN), 'drawn');
  const { length } = real.fake.received(LOOK);
  await real.call('info', { timeoutMs });
  assert.equal(real.fake.received(LOOK).length, length);
  assert.deepEqual([fake, real.fake].flatMap((adb) => adb.received('am start')), []);
});

test('when the browser stays behind, shot, touch and open say so soon, and a script still runs', async (t) => {
  const { activate, android, browser, call, failure, phone, show } = await phoneToLeave(t);
  await call('open', { url, timeoutMs });
  show([HOME]);
  android.obeys = false;
  const { length } = browser.urls;
  const commands = [['shot', {}], ['touch', TAP], ['open', { url }]] as const;
  const all = [...commands, ['shot', { currentTab: true }], ['touch', { ...TAP, currentTab: true }]] as const;
  await Promise.all(all.map(async ([command, body]) => {
    const { ms, result } = await timed(failure(command, { ...body, timeoutMs: 30_000 }));
    assert.ok(ms < 10_000, `${command}: ${ms} ms`);
    assert.deepEqual([result.code, result.retryable], ['browser_not_running', true], result.message);
    assert.match(result.message, /^Brave on SM-S901U stays behind another application of the phone$/);
    assert.match(result.hint, /^Look at the phone: /);
    assert.doesNotMatch(result.hint, /--timeout/);
  }));
  // It can do without the page being shown, so it waits for less.
  const { ms, result } = await timed(call('eval', { expression: '1 + 1', timeoutMs }));
  assert.equal(result.value, 2);
  assert.ok(ms < 4000, `${ms} ms`);

  // The screen of the phone is what to look at first.
  phone.locked = true;
  for (const [command, body] of commands) {
    for (const currentTab of [false, command !== 'open']) {
      const { code, message, hint } = await failure(command, { ...body, currentTab, timeoutMs: 30_000 });
      assert.equal(code, 'device_locked', message);
      assert.match(hint, /^Unlock the phone/);
    }
  }
  assert.deepEqual([browser.tooEarly, browser.urls.length], [[], length]);
  phone.locked = false;

  await activate();
  await Promise.all([false, true].map(async (currentTab) => {
    const late = await failure('eval', { expression: DRAWN, currentTab, timeoutMs: 4000 });
    assert.equal(late.code, 'timeout');
    assert.match(late.hint, /stays behind another application/);
    assert.doesNotMatch(late.hint, /--timeout/);
  }));
});

test('a screen that the user has just turned off comes on for the next command, or is said to be locked', async (t) => {
  const { android, browser, call, failure, fake, phone, show } = await phoneToLeave(t);
  await call('open', { url, timeoutMs });
  // The key alone shows the browser. If the start of its application did too, it could be during the next command.
  android.obeys = false;
  const turnOff = () => {
    show([]);
    phone.shell['dumpsys window'] = adbFixture('dumpsys-window-unlocked.txt').replace('mAwake=true', 'mAwake=false');
  };
  let hasCode = false;
  phone.onKey = (key) => {
    if (key !== 'KEYCODE_WAKEUP') return;
    delete phone.shell['dumpsys window'];
    if (hasCode) phone.locked = true;
    else show([BRAVE]);
  };
  const { length } = fake.received('KEYCODE_WAKEUP');
  const commands = [['touch', TAP], ['shot', {}], ['eval', { expression: DRAWN }], ['open', { url }]] as const;
  for (const [command, body] of commands) {
    turnOff();
    await call(command, { ...body, timeoutMs });
    assert.equal(browser.onScreen, url, command);
  }
  assert.equal(fake.received('KEYCODE_WAKEUP').length, length + commands.length);
  hasCode = true;
  for (const [command, body] of commands.filter(([name]) => name !== 'eval')) {
    turnOff();
    phone.locked = false;
    assert.equal((await failure(command, { ...body, timeoutMs })).code, 'device_locked', command);
  }
});

test('a browser that does not answer can still do so when nothing brings it to the front', async () => {
  const lines: string[] = [];
  const handle = {
    descriptor: { id: 'A:chrome' },
    isInFront: async () => false,
    isLocked: async () => true,
    bringToFront: async () => {},
  } as unknown as TargetHandle;
  await tryToShowApp(handle, new Budget('It', timeoutMs), (line) => { lines.push(line); });
  assert.match(lines.join('\n'), /is locked or off/);
});

test('without any help from Android, a page still comes before the other tabs', async (t) => {
  const { browser, call, failure, phone, script, show } = await phoneToLeave(t, { tells: false });
  await call('open', { url, timeoutMs });
  phone.browsers = {};
  const other = await (await script()).connect('page/1');
  for (const [command, body] of [['shot', {}], ['eval', { expression: DRAWN }]] as const) {
    await other.send('Page.bringToFront');
    assert.equal(browser.onScreen, 'https://user.example/');
    await call(command, { ...body, timeoutMs });
    assert.equal(browser.onScreen, url, command);
  }
  show([HOME]);
  const startedAt = Date.now();
  const { code, message } = await failure('shot', { timeoutMs: 30_000 });
  assert.equal(code, 'browser_not_running', message);
  assert.match(message, /stays behind another application/);
  assert.ok(Date.now() - startedAt < 10_000, `${Date.now() - startedAt} ms`);
});

test('eval can leave a page where it is, and says why it may not answer there', async (t) => {
  let now = 0;
  const { browser, call, failure, fake, show } = await phoneToLeave(t, { now: () => now });
  await call('open', { url, timeoutMs });
  show([HOME]);
  now += 60_000;
  const asked = fake.commands.length;
  const expression = 'document.visibilityState';
  assert.equal((await call('eval', { expression, background: true, timeoutMs })).value, 'hidden');
  assert.deepEqual([browser.onScreen, browser.tooEarly], [undefined, []]);
  const commands = fake.commands.slice(asked);
  assert.ok(!commands.some((command) => /am start|KEYCODE_WAKEUP|dumpsys activity/.test(command)), commands.join('\n'));
  const late = await failure('eval', { expression: DRAWN, background: true, timeoutMs: 1000 });
  assert.equal(late.code, 'timeout');
  assert.match(late.hint, /^Android can freeze a browser .*draws no image.*[Ww]ithout --background/);
  const { code } = await failure('eval', { expression, background: true, currentTab: true });
  assert.equal(code, 'bad_usage');
  assert.equal((await call('eval', { expression, timeoutMs })).value, 'visible');
});

test('the key back never goes to another application', async (t) => {
  const { android, browser, call, failure, phone, show } = await phoneToLeave(t);
  await call('open', { url, timeoutMs });
  const seenBy: (string | undefined)[] = [];
  phone.onKey = (key) => { if (key === 'KEYCODE_BACK') seenBy.push(browser.onScreen); };
  for (const currentTab of [false, true]) {
    show([HOME]);
    await call('key', { key: 'back', currentTab, timeoutMs });
  }
  android.obeys = false;
  show([HOME]);
  assert.match((await failure('key', { key: 'back', timeoutMs })).message, /stays behind another application/);
  assert.deepEqual(seenBy, [url, url]);
});

test('with currentTab, the browser is brought back too, and its tabs are left as they are', async (t) => {
  const { browser, call, show } = await phoneToLeave(t);
  for (const [command, body] of [['shot', {}], ['touch', TAP], ['eval', { expression: DRAWN }]] as const) {
    show([HOME]);
    await call(command, { ...body, currentTab: true, timeoutMs });
    assert.equal(browser.onScreen, 'https://user.example/', command);
  }
  // Even the address bar can keep the focus, if the user was writing there.
  assert.deepEqual([browser.tooEarly, browser.focused], [[], undefined]);
});

test('a script that shows, captures or touches a page through the port brings the browser back first', async (t) => {
  const { browser, call, fake, script, show } = await phoneToLeave(t);
  await call('open', { url, timeoutMs });
  const { base, connect, page } = await script();
  const looks = () => fake.received(LOOK).length;
  const touch = (type: string) => page.send('Input.dispatchTouchEvent', { type, touchPoints: [] });
  for (const act of [
    () => page.send('Page.bringToFront'), () => page.send('Page.captureScreenshot'), () => touch('touchStart'),
  ]) {
    show([HOME]);
    await act();
    assert.equal(browser.onScreen, url);
  }
  assert.deepEqual(browser.tooEarly, []);

  // A script can do it hundreds of times.
  const [before, startedAt] = [looks(), Date.now()];
  for (let i = 0; i < 100; i++) {
    await touch('touchStart');
    await touch('touchEnd');
    await page.send('Page.captureScreenshot');
  }
  const [asked, elapsed] = [looks() - before, Date.now() - startedAt];
  assert.ok(asked <= 1 + elapsed / 2000, `the phone was asked ${asked} times in ${elapsed} ms`);
  show([HOME]);
  await page.send('Page.captureScreenshot');
  assert.equal(browser.onScreen, url);

  // What shows another tab makes its page believe that it is visible.
  const devtools = await connect('browser');
  const [tab] = browser.urls.map((_, i) => `${browser.urls.length - i}`);
  for (const activate of [
    () => devtools.send('Target.activateTarget', { targetId: tab }), () => activateTarget(base, tab!, timeoutMs),
  ]) {
    show([HOME]);
    await activate();
    assert.deepEqual([browser.believesVisible(url), browser.onScreen], [true, undefined]);
    await page.send('Page.captureScreenshot');
    assert.equal(browser.onScreen, url);
  }
});

test('a mouse that moves over the page, or turns its wheel, brings the browser back too, at little cost', async (t) => {
  const { browser, call, fake, script, show } = await phoneToLeave(t);
  await call('open', { url, timeoutMs });
  const { page } = await script();
  const looks = () => fake.received(LOOK).length;
  const mouse = (type: string, params: object = {}) => page.send(MOUSE, { type, x: 1, y: 1, ...params });
  // As Puppeteer and Playwright write it, then with nothing but what the protocol requires.
  for (const act of [
    () => mouse('mouseMoved', { button: 'none', buttons: 0 }), () => mouse('mouseMoved'),
    () => mouse('mouseWheel', { deltaX: 0, deltaY: 100 }),
    () => page.send('Input.emulateTouchFromMouseEvent', { type: 'mouseMoved', x: 1, y: 1, button: 'none' }),
  ]) {
    show([HOME]);
    // What was seen of the phone is believed for two seconds.
    await sleep(2100);
    await act();
    assert.equal(browser.onScreen, url);
  }

  // A script can move the mouse by hundreds of steps, and the page has other things to do than to answer each time.
  const [before, questions, startedAt] = [looks(), browser.questions, Date.now()];
  for (let i = 0; i < 300; i++) await mouse('mouseMoved', { button: 'none', buttons: 0 });
  const allowed = 1 + (Date.now() - startedAt) / 2000;
  assert.ok(looks() - before <= allowed, `the phone was asked ${looks() - before} times`);
  assert.ok(browser.questions - questions <= allowed, `the page was asked ${browser.questions - questions} times`);

  // In the middle of a drag, the gesture goes on as it can.
  show([HOME]);
  await sleep(2100);
  const last = looks();
  for (const pressed of [{ button: 'left', buttons: 1 }, { button: 'left' }, { buttons: 1 }]) {
    await mouse('mouseMoved', pressed);
  }
  await mouse('mouseReleased', { button: 'left', buttons: 0 });
  assert.deepEqual([looks(), browser.onScreen], [last, undefined]);
});

test('a tab behind another one is not a browser behind another application', async (t) => {
  const { browser, call, fake, script } = await phoneToLeave(t);
  await call('open', { url, timeoutMs });
  const { connect, page } = await script();
  const other = await connect('page/1');
  await other.send('Page.bringToFront');
  assert.equal(browser.onScreen, 'https://user.example/');
  const looks = fake.received(LOOK).length;
  // They wait for their page to be shown, as they would in a browser of this computer.
  const touches = Array.from({ length: 50 }, () => page.send('Input.dispatchTouchEvent', { type: 'touchStart' }));
  await sleep(1000);
  assert.deepEqual([browser.touches, fake.received('am start')], [[], []]);
  const asked = fake.received(LOOK).length - looks;
  assert.ok(asked < 5, `the phone was asked ${asked} times`);
  await page.send('Page.bringToFront');
  await Promise.all(touches);
  assert.equal(browser.onScreen, url);
});

test('a command that hides the tab of a script says so once, and only then', async (t) => {
  const { ask, browser, call, script, targets } = await phoneToLeave(t);
  await call('open', { url, timeoutMs });
  const { connect, page } = await script();
  const client = await connect('browser');
  const noteOf = noteFrom(ask);
  const [{ gatewayPort } = { gatewayPort: 0 }] = await targets();
  const showOwn = () => client.send('Target.createTarget', { url: 'https://script.example/' });
  for (const [command, body, choice] of [
    ['touch', SWIPE, ' To work .* --current-tab\\.'], ['shot', {}, ' To work .*'],
    ['eval', { expression: '1' }, ' To work .*'], ['open', { url }, ''],
  ] as const) {
    await showOwn();
    const hides = `connected to port ${gatewayPort}, .* hidden the tab that Brave on SM-S901U was showing\\.`;
    const text = new RegExp(`^A program is ${hides} .* page\\.bringToFront\\(\\) there\\.${choice}$`);
    assert.match(await noteOf(command, body) ?? '', text, command);
    assert.equal(browser.onScreen, url);
    assert.equal(await noteOf(command, body), undefined, command);
  }
  // The page of "open" can be the one that the script shows.
  await page.send('Page.bringToFront');
  assert.equal(await noteOf('shot'), undefined);
  // The script goes back to its tab while the command works.
  await showOwn();
  browser.whileLoading(async () => { await showOwn(); });
  assert.match(await noteOf('open', { url: `${url}next` }) ?? '', /^A program is .* there\.$/);
  assert.equal(browser.onScreen, `${url}next`);
  browser.whileLoading(async () => {});

  // These leave the tabs as they are.
  await showOwn();
  for (const [command, body] of [
    ['console', {}], ['eval', { expression: '1', background: true }], ['eval', { expression: '1', currentTab: true }],
  ] as const) assert.equal(await noteOf(command, body), undefined, command);
  // Nobody is disturbed any more.
  await Promise.all([client.close(), page.close()]);
  assert.equal(await noteOf('eval', { expression: '1' }), undefined);
});

for (const [which, phone] of [
  ['Android does not say what is in front', { tells: false }],
  ['the page comes back after its application', { pageMs: 300 }],
] as const) {
  test(`no command says that it has hidden a tab when none was shown, even if ${which}`, async (t) => {
    const { ask, call, script, show } = await phoneToLeave(t, phone);
    await call('open', { url, timeoutMs });
    await (await script()).connect('browser');
    for (const [command, body] of [
      ['eval', { expression: '1' }], ['touch', SWIPE], ['shot', {}], ['open', { url }],
    ] as const) {
      show([HOME]);
      assert.equal(await noteFrom(ask)(command, body), undefined, command);
    }
  });
}

test('a WebView has no tab to hide', async (t) => {
  const app = 'com.example.shop';
  const { ask, call, script } = await phoneToLeave(t, { app, socket: 'webview_devtools_remote_20628' });
  const target = `${SERIAL}:webview:${app}`;
  await call('open', { target, url, timeoutMs });
  // Another page of the same application.
  const client = await (await script()).connect('browser');
  await client.send('Target.createTarget', { url: 'https://script.example/' });
  for (const [command, body] of [['shot', {}], ['open', { url }]] as const) {
    assert.equal(await noteFrom(ask)(command, { target, ...body }), undefined, command);
  }
});

test('a script is told that the browser stays behind, once for all that waits, and then goes on', async (t) => {
  const { android, browser, call, fake, lines, script, show, starts } = await phoneToLeave(t);
  await call('open', { url, timeoutMs });
  const { connect, page } = await script();
  const other = await connect('page/1');
  const refused = (method: string, client = page) => assert.rejects(
    client.send(method, { type: 'touchStart' }),
    /stays behind another application of the phone\. Look at the phone.* then try again\.$/,
  );
  show([HOME]);
  android.obeys = false;
  const all = await timed(Promise.all([
    refused(TOUCH), refused(TOUCH), refused(CAPTURE), refused('Page.bringToFront'), refused(TOUCH, other),
    page.send('Runtime.evaluate', { expression: '2' }),
  ]));
  assert.ok(all.ms < 8000, `${all.ms} ms`);
  assert.deepEqual(all.result.at(-1), { result: { type: 'number', value: 2 } });

  const looks = fake.received(LOOK).length;
  const next = await timed((async () => { for (let i = 0; i < 50; i++) await refused(TOUCH); })());
  assert.ok(next.ms < 2000, `${next.ms} ms`);
  assert.ok(fake.received(LOOK).length - looks <= 1 + next.ms / 500);
  assert.equal(starts(), 1);
  assert.equal(lines.filter((line) => line.includes('stays behind')).length, 1);
  assert.deepEqual([browser.tooEarly, browser.believesVisible(url)], [[], false]);

  // What kept it behind can be over a few seconds later.
  android.obeys = true;
  await sleep(5000);
  await page.send(CAPTURE);
  assert.deepEqual([browser.onScreen, starts()], [url, 2]);

  // The user can also bring it back.
  show([HOME]);
  android.obeys = false;
  await refused(TOUCH);
  show([BRAVE]);
  await sleep(600);
  assert.deepEqual(await page.send(CAPTURE), { data: PIXELS });
  assert.equal(starts(), 3);
});

test('nothing is brought to the front for a script that has left, nor for a browser that was closed', async (t) => {
  const { adb, android, browser, call, fake, script, show, starts } = await phoneToLeave(t);
  await call('open', { url, timeoutMs });
  const { connect } = await script();
  const looks = () => fake.received(LOOK).length;
  const arrive = async (count: number) => {
    const client = await connect(`page/${browser.urls.length}`);
    for (let i = 0; i < count; i++) client.send(TOUCH, { type: 'touchStart' }).catch(() => {});
    return client;
  };
  // What it has said last still reaches a page that is on the screen.
  let isReceived = false;
  browser.interrupt(TOUCH, () => { isReceived = true; });
  await (await arrive(1)).close();
  await sleep(300);
  assert.equal(isReceived, true);

  show([HOME]);
  android.obeys = false;
  for (const leave of [(client: CdpClient) => client.close(), async () => browser.hangUp()]) {
    const before = looks();
    adb.hold(LOOK);
    const client = await arrive(4);
    while (looks() === before) await sleep(20);
    await leave(client);
    await sleep(100);
    adb.release();
    await sleep(300);
    assert.deepEqual([starts(), looks()], [0, before + 1]);
  }

  // It can also leave while the browser is on its way.
  const client = await arrive(4);
  while (starts() === 0) await sleep(20);
  await client.close();
  await sleep(300);
  const last = looks();
  await sleep(500);
  assert.deepEqual([starts(), looks(), browser.touches, browser.tooEarly], [1, last, [], []]);
});

test('what was seen of the phone is only believed for a moment, and while the page stays as it was', async (t) => {
  const { activate, browser, call, script, show } = await phoneToLeave(t);
  await call('open', { url, timeoutMs });
  const { page } = await script();
  const touch = () => page.send(TOUCH, { type: 'touchStart' });
  await page.send(CAPTURE);
  show([HOME]);
  await activate();
  await sleep(2100);
  await page.send(CAPTURE);
  assert.equal(browser.onScreen, url);

  // Another tab hides the page, then the user leaves: the first one would only be a reason to go on.
  await activate('1');
  let waiting = touch();
  await sleep(200);
  show([HOME]);
  await page.send('Page.bringToFront');
  assert.equal(browser.onScreen, url);
  assert.ok(!browser.tooEarly.includes('Page.bringToFront'));
  await waiting;

  await activate('1');
  waiting = touch();
  await sleep(200);
  await activate();
  await waiting;
  await touch();
  show([HOME]);
  await touch();
  assert.equal(browser.onScreen, url);
});

test('a phone that does not say what it shows only holds a script back once in a while', async (t) => {
  const { adb, call, script } = await phoneToLeave(t);
  await call('open', { url, timeoutMs });
  const { page } = await script();
  const touch = () => timed(page.send(TOUCH, { type: 'touchStart' }));
  adb.hold(LOOK);
  await touch();
  await sleep(2100);
  const { ms } = await touch();
  adb.release();
  assert.ok(ms < 1000, `${ms} ms`);
});

test('a script can use a page that draws even when Android sees no activity of its application', async (t) => {
  const { android, browser, call, lines, script, show, starts } = await phoneToLeave(t);
  await call('open', { url, timeoutMs });
  const { page } = await script();
  show([HOME]);
  browser.comeBack();
  android.obeys = false;
  for (const limitMs of [8000, 1000]) {
    const { ms } = await timed(page.send(TOUCH, { type: 'touchStart' }));
    assert.ok(ms < limitMs, `${ms} ms`);
  }
  assert.equal(starts(), 1);
  assert.match(lines.join('\n'), /stays behind another application of the phone, but its page draws/);
});
