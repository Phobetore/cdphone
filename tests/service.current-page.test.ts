import assert from 'node:assert/strict';
import type { RequestListener } from 'node:http';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { closeTarget, newTarget } from '../src/cdp/http.js';
import { Budget } from '../src/core/budget.js';
import { ToolError } from '../src/core/errors.js';
import type { TargetHandle } from '../src/drivers/types.js';
import { openOnDevice } from '../src/gateway/gateway.js';
import { PageSession } from '../src/pages/page-session.js';
import { CurrentPage } from '../src/service/current-page.js';
import { listTabs, sharedChrome } from './helpers/chrome.js';
import { cleanUp } from './helpers/cleanup.js';
import { failsWith } from './helpers/errors.js';
import { fakeBrowser } from './helpers/fake-browser.js';
import { serve } from './helpers/page.js';

const timeoutMs = 30_000;
const never = () => new Promise<never>(() => {});
const url = 'about:blank';
/** Its tabs can be used before any "open". */
const PC = { id: 'local:default', driver: 'local' };
/** For the commands that only have to find a page. */
const nothing = async () => {};

test('whatever does not answer, a command given up leaves its turn to the next one', async (t) => {
  const mutePort = await fakeBrowser(t, () => {});
  const muteList = await serve(t, { '/json/list': () => {} });
  const browserWith = (webSocketDebuggerUrl: string) => (
    serve(t, { '/json/list': JSON.stringify([{ id: 'tab', type: 'page', url, webSocketDebuggerUrl }]) })
  );
  const unreachableTab = await browserWith(`${muteList.replace('http', 'ws')}/json/list`);
  const muteTab = await browserWith(`ws://127.0.0.1:${mutePort}`);
  // It opens no tab, so that the device is asked to.
  const withoutTab = await serve(t, { '/json/list': '[]' });

  for (const [what, cdpBase, name] of [
    ['the way to the browser', never, 'use'],
    ['the list of the tabs', async () => muteList, 'use'],
    ['the connection to the only tab', async () => unreachableTab, 'use'],
    ['the only tab', async () => muteTab, 'use'],
    ['the device', async () => withoutTab, 'open'],
  ] as const) {
    const lines: string[] = [];
    const page = new CurrentPage((line) => { lines.push(line); });
    const handle = { descriptor: PC, cdpBase, openUrl: never } as unknown as TargetHandle;
    const run = (budget: Budget) => (
      name === 'open' ? page.open(handle, url, undefined, budget) : page.use(handle, budget, nothing)
    );
    const controller = new AbortController();
    const reason = new ToolError('timeout', 'nobody waits any more');
    const { signal } = controller;
    const given = assert.rejects(run(new Budget('It', 60_000, { signal })), (e) => e === reason, what);
    await sleep(200);
    controller.abort(reason);
    const started = Date.now();
    await given;
    assert.deepEqual(lines, [], what);
    await assert.rejects(run(new Budget('It', 300)), (e: ToolError) => !/previous command/.test(e.message), what);
    assert.ok(Date.now() - started < 3000, what);
  }
});

test('a command given up while another page is being opened leaves no page of its own', async (t) => {
  const browser = await serve(t, { '/json/list': '[]' });
  const opened: string[] = [];
  let finish = () => {};
  const openUrl = (address: string) => {
    opened.push(address);
    return new Promise<void>((_, reject) => { finish = () => reject(new Error('the phone is busy')); });
  };
  const handle = { descriptor: { id: 'B:chrome' }, cdpBase: async () => browser, openUrl } as unknown as TargetHandle;
  // The gateway can be opening a page on the same target.
  const first = assert.rejects(openOnDevice(handle, `${url}#first`), /busy/);

  const controller = new AbortController();
  setTimeout(() => controller.abort(new Error('the client has gone')), 300);
  await Promise.all([new Budget('It', 300), new Budget('It', 60_000, { signal: controller.signal })].map((budget) => (
    assert.rejects(new CurrentPage(() => {}).open(handle, `${url}#late`, undefined, budget))
  )));
  finish();
  await first;
  await sleep(300);
  assert.deepEqual(opened, [`${url}#first`]);
});

/** A browser with one tab, which gives what "replay" returns to each new session, as Chrome does with old messages. */
async function talkingBrowser(
  t: TestContext,
  { replay = () => [], hasTab = () => true }: { replay?: () => object[]; hasTab?: () => boolean },
): Promise<TargetHandle> {
  const port = await fakeBrowser(t, (socket) => socket.on('message', (data) => {
    const { id, method } = JSON.parse(String(data)) as { id: number; method: string };
    if (method === 'Runtime.enable') {
      for (const params of replay()) socket.send(JSON.stringify({ method: 'Runtime.consoleAPICalled', params }));
    }
    socket.send(JSON.stringify({ id, result: {} }));
  }));
  const tab = { id: 'tab', type: 'page', url, webSocketDebuggerUrl: `ws://127.0.0.1:${port}` };
  const list: RequestListener = (_req, res) => { res.end(JSON.stringify(hasTab() ? [tab] : [])); };
  const browser = await serve(t, { '/json/list': list });
  return { descriptor: PC, cdpBase: async () => browser } as unknown as TargetHandle;
}

test('once the page has crashed, a browser that no longer answers is told in its place', async (t) => {
  let crash = () => {};
  const port = await fakeBrowser(t, (socket) => {
    crash = () => socket.send(JSON.stringify({ method: 'Inspector.targetCrashed', params: {} }));
    socket.on('message', (data) => {
      const { id, method } = JSON.parse(String(data)) as { id: number; method: string };
      socket.send(JSON.stringify({ id, result: method === 'Page.navigate' ? { errorText: 'net::ERR_FAILED' } : {} }));
    });
  });
  const tab = JSON.stringify({ id: 'tab', type: 'page', url, webSocketDebuggerUrl: `ws://127.0.0.1:${port}` });
  let isGone = false;
  const browser = await serve(t, {
    '/json/new?about%3Ablank': tab,
    '/json/list': (_req, res) => { res.writeHead(isGone ? 502 : 200).end(`[${tab}]`); },
  });
  const handle = { descriptor: { id: 'D:chrome' }, cdpBase: async () => browser } as unknown as TargetHandle;
  const lines: string[] = [];
  const page = new CurrentPage((line) => { lines.push(line); });
  await assert.rejects(page.open(handle, url, undefined, new Budget('It', 5000)), failsWith('navigation_failed'));
  crash();
  while (lines.length === 0) await sleep(10);
  await assert.rejects(page.use(handle, new Budget('It', 5000), nothing), failsWith('page_crashed'));
  isGone = true;
  await assert.rejects(page.use(handle, new Budget('It', 5000), nothing), failsWith('browser_not_running', /502/));
});

test('a page that is closed during a command is told as such, and not as a lost connection', async (t) => {
  const evaluate = (session: PageSession) => session.evaluate('1', { timeoutMs: 5000 });
  const gone = /^The page opened on E:\S+ is no longer there$/;
  const lost = /: the connection to the page is closed/;
  for (const [id, end, method, message, hint] of [
    ['E:chrome', 'closed', 'Page.bringToFront', gone, /^(?!.*application).*"cdphone open/],
    ['E:chrome', 'closed', 'Runtime.evaluate', gone, /^(?!.*application).*"cdphone open/],
    ['E:chrome', 'closed', 'Page.navigate', gone, /^(?!.*application).*"cdphone open/],
    ['E:webview:com.example', 'closed', 'Runtime.evaluate', gone, /application/],
    // The tab is still there: the same command can succeed the next time.
    ['E:chrome', 'cut off', 'Runtime.evaluate', lost, /run the command again/],
    // Nothing tells what has become of the tab.
    ['E:chrome', 'closed with its browser', 'Runtime.evaluate', /502/, /^Open Chrome/],
    ['E:chrome', 'mute', 'Runtime.evaluate', lost, /run the command again/],
  ] as const) {
    let isEnding = false;
    let hasEnded = false;
    const port = await fakeBrowser(t, (socket) => socket.on('message', (data) => {
      const { id, method: asked } = JSON.parse(String(data)) as { id: number; method: string };
      if (isEnding && asked === method) {
        hasEnded = true;
        socket.terminate();
        return;
      }
      // The first page fails to load, which is enough for its tab to be the one in use.
      const result = { errorText: 'net::ERR_FAILED', result: { type: 'number', value: 1 } };
      socket.send(JSON.stringify({ id, result }));
    }));
    const tab = JSON.stringify({ id: 'tab', type: 'page', url, webSocketDebuggerUrl: `ws://127.0.0.1:${port}` });
    const browser = await serve(t, {
      '/json/new?about%3Ablank': tab,
      '/json/list': (_req, res) => {
        if (!hasEnded || end === 'cut off') res.end(`[${tab}]`);
        else if (end === 'closed') res.end('[]');
        else if (end === 'closed with its browser') res.writeHead(502).end();
      },
    });
    const handle = { descriptor: { id }, cdpBase: async () => browser } as unknown as TargetHandle;
    const page = new CurrentPage(() => {});
    cleanUp(t, () => page.release());
    const open = () => page.open(handle, url, undefined, new Budget('It', 60_000));
    const use = () => page.use(handle, new Budget('It', 60_000), evaluate);
    await assert.rejects(open(), failsWith('navigation_failed'));
    assert.equal((await use()).value, 1);
    isEnding = true;
    const started = Date.now();
    await assert.rejects(method === 'Page.navigate' ? open() : use(), (e: ToolError) => {
      assert.match(e.hint, hint, `${end} at ${method}`);
      return failsWith('browser_not_running', message)(e);
    });
    assert.ok(Date.now() - started < 10_000, `${end} at ${method}`);
  }
});

test('what the page said before a lost connection is told once, and nothing from that instant is lost', async (t) => {
  // All at the same time and on the same line, like the messages of a loop.
  const stackTrace = { callFrames: [{ url: 'http://localhost/a.js', lineNumber: 6 }] };
  const said = (args: object[]) => ({ type: 'log', args, timestamp: 1000.5, stackTrace });
  const object = { type: 'object', className: 'Object', description: 'Object' };
  const array = { type: 'object', subtype: 'array', className: 'Array', description: 'Array(2)' };
  const number = (name: string, value: number) => ({ name, type: 'number', value: String(value) });
  const live = [
    said([{ ...object, preview: { overflow: false, properties: [number('a', 1)] } }]),
    said([{ ...array, preview: { overflow: false, properties: [number('0', 1), number('1', 2)] } }]),
  ];
  // Chrome no longer gives the content of the objects then.
  const later = [said([object]), said([array]), said([{ type: 'string', value: 'meanwhile' }])];
  const replays = [live, later, later];
  const handle = await talkingBrowser(t, { replay: () => replays.shift() ?? [] });
  const page = new CurrentPage(() => {});
  cleanUp(t, () => page.release());
  const texts = () => page.console().entries.map(({ text }) => text);
  await page.use(handle, new Budget('It', 5000), nothing);
  assert.deepEqual(texts(), ['{a: 1}', '[1, 2]']);
  for (let i = 0; i < 2; i++) {
    await page.release();
    await page.use(handle, new Budget('It', 5000), nothing);
    assert.deepEqual(texts(), ['{a: 1}', '[1, 2]', 'meanwhile']);
  }
});

test('what the previous pages said counts in what the console keeps', async (t) => {
  const text = 'x'.repeat(90_000);
  let ts = 0;
  const handle = await talkingBrowser(t, { replay: () => Array.from({ length: 200 }, () => (
    { type: 'log', args: [{ type: 'string', value: `${++ts} ${text}` }], timestamp: ts }
  )) });
  const page = new CurrentPage(() => {});
  cleanUp(t, () => page.release());
  for (let session = 1; session <= 3; session++) {
    await page.use(handle, new Budget('It', 10_000), nothing);
    await page.release();
  }
  const { entries, cursor } = page.console();
  assert.equal(cursor, 600);
  assert.ok(entries.length > 200 && entries.length < 300, `${entries.length} entries`);
  assert.deepEqual(entries.map(({ seq }) => seq), entries.map((_, i) => 601 - entries.length + i));
});

test('the first tab of a browser that has just started is waited for, but not for long', async (t) => {
  const startedAt = Date.now();
  const page = new CurrentPage(() => {});
  cleanUp(t, () => page.release());
  const browser = await talkingBrowser(t, { hasTab: () => Date.now() - startedAt > 500 });
  await page.use(browser, new Budget('It', 10_000), nothing);

  const empty = await talkingBrowser(t, { hasTab: () => false });
  for (const [timeoutMs, limitMs] of [[60_000, 5000], [600, 600]] as const) {
    const begun = performance.now();
    const attempt = new CurrentPage(() => {}).use(empty, new Budget('It', timeoutMs), nothing);
    await assert.rejects(attempt, failsWith('browser_not_running', /No page is open/));
    assert.ok(performance.now() - begun < limitMs, `within ${limitMs} ms`);
  }

  const controller = new AbortController();
  const reason = new ToolError('timeout', 'nobody waits any more');
  setTimeout(() => controller.abort(reason), 200);
  const { signal } = controller;
  const givenUp = new CurrentPage(() => {}).use(empty, new Budget('It', 60_000, { signal }), nothing);
  await assert.rejects(givenUp, (e) => e === reason);
});

/** A page that no command has used yet, in a real browser, and the means to use it as the commands do. */
async function unusedPage(t: TestContext) {
  const chrome = await sharedChrome(t);
  if (!chrome) return undefined;
  const handle = { descriptor: PC, cdpBase: async () => chrome.base } as unknown as TargetHandle;
  const page = new CurrentPage(() => {});
  cleanUp(t, () => page.release());
  const limits = (timeoutMs = 30_000) => new Budget('It', timeoutMs);
  return {
    open: (address: string) => page.open(handle, address, undefined, limits()),
    evaluate: async (expression: string) => (
      (await page.use(handle, limits(), (session) => session.evaluate(expression, { timeoutMs: 30_000 }))).value
    ),
  };
}

test('the commands given at the same time as the first open all succeed', async (t) => {
  const site = await serve(t, { '/': '<title>opened</title>' });
  for (let i = 0; i < 15; i++) {
    const page = await unusedPage(t);
    if (!page) return;
    // Long enough to be cut off by whatever takes its page away.
    const work = 'new Promise((done) => setTimeout(done, 40, 1))';
    const later = (ms: number) => sleep(ms).then(() => page.evaluate(work));
    const [first, opened, ...others] = await Promise.all([
      page.evaluate(work), page.open(`${site}/`), ...[0, 10, 20, 40, 80, 120].map(later),
    ]);
    assert.deepEqual([first, opened.status, ...others], [1, 200, 1, 1, 1, 1, 1, 1]);
    assert.equal(await page.evaluate('document.title'), 'opened');
  }
});

test('the first open waits for the end of a command in progress, but not for long', async (t) => {
  const site = await serve(t, { '/': '<title>opened</title>' });
  const started = async (page: NonNullable<Awaited<ReturnType<typeof unusedPage>>>, expression: string) => {
    await page.evaluate('delete window.isStarted');
    const work = page.evaluate(`window.isStarted = true; ${expression}`);
    while (!await page.evaluate('window.isStarted')) await sleep(10);
    return work;
  };
  const short = await unusedPage(t);
  const long = await unusedPage(t);
  if (!short || !long) return;
  const answer = started(short, 'new Promise((done) => setTimeout(done, 800, "done"))');
  await sleep(300);
  assert.deepEqual((await Promise.all([answer, short.open(`${site}/`)]))[0], 'done');

  const endless = assert.rejects(started(long, 'new Promise(() => {})'), failsWith('browser_not_running'));
  await sleep(300);
  const startedAt = Date.now();
  await long.open(`${site}/`);
  assert.ok(Date.now() - startedAt < 10_000, `${Date.now() - startedAt} ms`);
  await endless;
});

test('a command given while the first page is on its way gets this page, and not an empty tab', async (t) => {
  let isAsked = false;
  const site = await serve(t, { '/': (_req, res) => {
    isAsked = true;
    setTimeout(() => res.writeHead(200, { 'content-type': 'text/html' }).end('<title>opened</title>'), 500);
  } });
  const page = await unusedPage(t);
  if (!page) return;
  await page.evaluate('1');
  const opening = page.open(`${site}/`);
  while (!isAsked) await sleep(10);
  // Chrome holds the command until the page arrives, and may then run it before it reads anything of the page.
  assert.equal(await page.evaluate('location.href'), `${site}/`);
  await opening;
});

test('after an open that the device had to do, the console has nothing of what its tab said before', async (t) => {
  const chrome = await sharedChrome(t);
  if (!chrome) return;
  let visits = 0;
  const site = await serve(t, { '/?next': '', '/': (_req, res) => {
    visits++;
    // The tab can be found while it is still loading.
    setTimeout(() => res.setHeader('content-type', 'text/html').end('<script>console.log("at load")</script>'), 300);
  } });
  const other = await serve(t, {
    '/': '<script>console.log("private")</script>', '/?before': '<script>console.log("before")</script>',
  });
  // Like the real browser, except that it opens no tab.
  const browser = await serve(t, { '/json/list': async (_req, res) => {
    res.end(JSON.stringify(await listTabs(chrome.base)));
  } });

  /** A tab of the user, where the page has said something, and what to do there. */
  const tabOfUser = async (address: string) => {
    const { id, webSocketDebuggerUrl } = await newTarget(chrome.base, 'about:blank', timeoutMs);
    cleanUp(t, () => closeTarget(chrome.base, id, timeoutMs).catch(() => {}));
    const session = await PageSession.attach(webSocketDebuggerUrl, { timeoutMs });
    cleanUp(t, () => session.close());
    await session.navigate(address, { timeoutMs });
    await session.evaluate('console.log("private")', { timeoutMs });
    return { id, go: (to: string) => session.evaluate(`location.href = ${JSON.stringify(to)}`, { timeoutMs }) };
  };
  const cases: [what: string, from: string | undefined, to: string, expected: string[], loads: number][] = [
    ['a new tab', undefined, `${site}/`, ['at load'], 1],
    ['the tab that has this address already', `${site}/#inbox`, `${site}/#inbox`, [], 0],
    ['a tab that only goes to another part of its page', `${site}/#inbox`, `${site}/#sent`, [], 0],
    // It may still show the page that it is leaving when it is found, so the address is loaded once more.
    ['a tab that goes to another page', `${other}/`, `${site}/`, ['at load'], 2],
  ];
  for (const [what, from, to, expected, loads] of cases) {
    const tab = from === undefined ? undefined : await tabOfUser(from);
    visits = 0;
    const openUrl = async (address: string) => {
      if (tab && from !== to) await tab.go(address);
      if (!tab) await newTarget(chrome.base, address, timeoutMs);
    };
    const handle = {
      descriptor: { id: `${what}:chrome`, driver: 'android' }, cdpBase: async () => chrome.base, openUrl,
    } as unknown as TargetHandle;
    const page = new CurrentPage(() => {});
    cleanUp(t, () => page.release());
    const idsAt = async (address: string) => (
      (await listTabs(chrome.base)).filter(({ url: known }) => known === address).map(({ id }) => id)
    );
    // The page opened before is no longer there, but what it said is still known.
    await page.open(handle, `${other}/?before`, undefined, new Budget('It', timeoutMs));
    for (const id of await idsAt(`${other}/?before`)) await closeTarget(chrome.base, id, timeoutMs);
    assert.deepEqual(page.console().entries.map(({ text }) => text), ['before']);
    handle.cdpBase = async () => browser;
    await page.open(handle, to, undefined, new Budget('It', timeoutMs));
    assert.deepEqual(page.console().entries.map(({ text }) => text), expected, what);
    assert.equal(visits, loads, what);
    const evaluate = async (expression: string) => {
      const work = (session: PageSession) => session.evaluate(expression, { timeoutMs });
      return (await page.use(handle, new Budget('It', timeoutMs), work)).value;
    };
    assert.equal(await evaluate('console.log("later"), location.href'), to, what);
    assert.deepEqual(page.console().entries.map(({ text }) => text), [...expected, 'later'], what);
    // Chrome tells all of it again to the session that comes after a lost connection.
    await page.release();
    await evaluate('1');
    assert.deepEqual(page.console().entries.map(({ text }) => text), [...expected, 'later'], what);

    // Once it no longer answers, cdphone leaves this tab for another one, and only closes it if it has opened it.
    const isListed = async (): Promise<boolean> => (await idsAt(to)).length > 0;
    await evaluate('setTimeout(() => { for (;;); }, 50), 0');
    await sleep(200);
    handle.cdpBase = async () => chrome.base;
    await page.open(handle, `${site}/?next`, undefined, new Budget('It', timeoutMs));
    for (const end = Date.now() + 5000; !tab && await isListed();) assert.ok(Date.now() < end, what);
    assert.equal(await isListed(), tab !== undefined, what);
    if (tab) await closeTarget(chrome.base, tab.id, timeoutMs);
    await page.release();
  }
});
