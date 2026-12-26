import assert from 'node:assert/strict';
import type { RequestListener } from 'node:http';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Budget } from '../src/core/budget.js';
import { ToolError } from '../src/core/errors.js';
import type { TargetHandle } from '../src/drivers/types.js';
import { openOnDevice } from '../src/gateway/gateway.js';
import { CurrentPage } from '../src/service/current-page.js';
import { cleanUp } from './helpers/cleanup.js';
import { failsWith } from './helpers/errors.js';
import { fakeBrowser } from './helpers/fake-browser.js';
import { serve } from './helpers/page.js';

const never = () => new Promise<never>(() => {});
const url = 'about:blank';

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
    const handle = { descriptor: { id: 'A:chrome' }, cdpBase, openUrl: never } as unknown as TargetHandle;
    const run = (budget: Budget) => (
      name === 'open' ? page.open(handle, url, undefined, budget) : page.use(handle, budget)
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
  return { descriptor: { id: 'C:chrome' }, cdpBase: async () => browser } as unknown as TargetHandle;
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
  await assert.rejects(page.use(handle, new Budget('It', 5000)), failsWith('page_crashed'));
  isGone = true;
  await assert.rejects(page.use(handle, new Budget('It', 5000)), failsWith('browser_not_running', /502/));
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
  await page.use(handle, new Budget('It', 5000));
  assert.deepEqual(texts(), ['{a: 1}', '[1, 2]']);
  for (let i = 0; i < 2; i++) {
    await page.release();
    await page.use(handle, new Budget('It', 5000));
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
    await page.use(handle, new Budget('It', 10_000));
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
  await page.use(await talkingBrowser(t, { hasTab: () => Date.now() - startedAt > 500 }), new Budget('It', 10_000));

  const empty = await talkingBrowser(t, { hasTab: () => false });
  for (const [timeoutMs, limitMs] of [[60_000, 5000], [600, 600]] as const) {
    const begun = performance.now();
    const attempt = new CurrentPage(() => {}).use(empty, new Budget('It', timeoutMs));
    await assert.rejects(attempt, failsWith('browser_not_running', /No page is open/));
    assert.ok(performance.now() - begun < limitMs, `within ${limitMs} ms`);
  }

  const controller = new AbortController();
  const reason = new ToolError('timeout', 'nobody waits any more');
  setTimeout(() => controller.abort(reason), 200);
  const { signal } = controller;
  await assert.rejects(new CurrentPage(() => {}).use(empty, new Budget('It', 60_000, { signal })), (e) => e === reason);
});
