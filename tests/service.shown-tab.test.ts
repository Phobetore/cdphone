import assert from 'node:assert/strict';
import type { RequestListener } from 'node:http';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { CdpClient } from '../src/cdp/client.js';
import { activateTarget, closeTarget, newTarget } from '../src/cdp/http.js';
import { Budget } from '../src/core/budget.js';
import { ToolError } from '../src/core/errors.js';
import type { TargetHandle } from '../src/drivers/types.js';
import type { ConsoleEntry, PageSession } from '../src/pages/page-session.js';
import { ShownTab } from '../src/service/shown-tab.js';
import { findShownTab, listTabs as listTabsOf, waitForTabs } from '../src/service/tabs.js';
import { listTabs, sharedChrome, watchSessions } from './helpers/chrome.js';
import { cleanUp } from './helpers/cleanup.js';
import { failsWith } from './helpers/errors.js';
import { browserOfPhone, fakeBrowser } from './helpers/fake-browser.js';
import { html, serve } from './helpers/page.js';

const timeoutMs = 30_000;

const until = async (what: string, isDone: () => Promise<boolean>) => {
  for (const end = Date.now() + timeoutMs; !await isDone(); await sleep(20)) assert.ok(Date.now() < end, what);
};

/** The browser of a phone, the means to use it by hand, and the one to read the console of the tab that it shows. */
async function phoneBrowser(t: TestContext, stayMs?: number) {
  const chrome = await sharedChrome(t);
  if (!chrome) return undefined;
  const { base } = chrome;
  const handle = {
    descriptor: { id: 'A:chrome', driver: 'android' }, cdpBase: async () => base,
  } as unknown as TargetHandle;
  const shown = new ShownTab(undefined, stayMs);
  cleanUp(t, () => shown.release());
  const budget = () => new Budget('It', timeoutMs);

  /** Opens a tab in front, once its page has loaded. */
  const openTab = async (url: string) => {
    const { id, webSocketDebuggerUrl } = await newTarget(base, 'about:blank', timeoutMs);
    cleanUp(t, () => closeTarget(base, id, timeoutMs).catch(() => {}));
    const devtools = await CdpClient.connect(webSocketDebuggerUrl, { timeoutMs });
    await devtools.send('Page.enable');
    const loaded = new Promise<void>((resolve) => { devtools.on('Page.loadEventFired', () => resolve()); });
    await devtools.send('Page.navigate', { url });
    await loaded;
    const run = async (expression: string) => (
      (await devtools.send<{ result: { value: unknown } }>('Runtime.evaluate', { expression })).result.value
    );
    return { id, run, leave: () => devtools.close() };
  };
  const showTab = async (id: string) => {
    await activateTarget(base, id, timeoutMs);
    await until('the tab is not in front', async () => (await listTabs(base))[0]?.id === id);
  };
  /** The numbers and the texts of the console, as a command gets them. */
  const read = async (since?: number) => {
    const { entries, cursor } = (since !== undefined && shown.console(since))
      || await shown.readConsole(handle, budget(), since);
    return { cursor, said: entries.map(({ seq, text }: ConsoleEntry) => [seq, text.replace(/^Failed .*/, 'missing')]) };
  };
  return { base, budget, handle, openTab, read, shown, showTab };
}

test('the empty page that a browser of Android keeps ready is no tab, unlike that of a WebView', async (t) => {
  const browser = await phoneBrowser(t);
  if (!browser) return;
  const { base, openTab } = browser;
  const { id, leave } = await openTab(html('<title>user</title>'));
  await leave();
  const { port, asked } = await browserOfPhone(t, base, [id], { hasSpare: true });
  const handleOf = (target: string, address: string) => ({
    descriptor: { id: target, driver: 'android' }, cdpBase: async () => address,
  } as unknown as TargetHandle);
  const phone = handleOf('A:chrome', `http://127.0.0.1:${port}`);
  assert.deepEqual((await findShownTab(phone, new Budget('It', timeoutMs))).id, '1');
  assert.deepEqual(asked, []);

  const empty = await serve(t, { '/json/list': JSON.stringify([{ id: '4F2C6A0B', type: 'page', url: '' }]) });
  const none = waitForTabs(handleOf('A:chrome', empty), new Budget('It', timeoutMs));
  await assert.rejects(none, failsWith('browser_not_running', /No page is open/));
  assert.equal((await waitForTabs(handleOf('A:webview:x', empty), new Budget('It', timeoutMs))).length, 1);
});

test('a silent browser is brought to the front, and gives its tabs whether it was slow or frozen', async (t) => {
  const tabs = [{ id: '1', type: 'page', url: 'about:blank' }];
  // One server for each browser: a request that is still on its way to one of them is not taken for that of another.
  const browserThat = async (answer: RequestListener) => {
    const base = await serve(t, { '/json/list': answer });
    const handle = {
      descriptor: { id: 'A:chrome', driver: 'android' }, cdpBase: async () => base,
    } as unknown as TargetHandle;
    return (limitMs = 3000) => listTabsOf(handle, new Budget('It', limitMs), () => sleep(800));
  };

  // It would not have the time to do it all over again.
  const listOfSlow = await browserThat((_req, res) => { setTimeout(() => res.end(JSON.stringify(tabs)), 1800); });
  assert.deepEqual(await listOfSlow(), tabs);

  // What it was asked before can be lost.
  let requests = 0;
  let isLeft = false;
  const listOfFrozen = await browserThat((_req, res) => {
    if (++requests > 1) res.end(JSON.stringify(tabs));
    else res.on('close', () => { isLeft = true; });
  });
  // Left to itself, the first request would last as long as this.
  assert.deepEqual(await listOfFrozen(2 * timeoutMs), tabs);
  await until('the first request is still waiting', async () => isLeft);

  const listOfSilent = await browserThat(() => {});
  await assert.rejects(listOfSilent(), failsWith('timeout'));
});

test('the tab whose console was read is left a while after the last look at it', async (t) => {
  const browser = await phoneBrowser(t, 2000);
  if (!browser) return;
  const { base, openTab, read, shown } = browser;
  const site = await serve(t, { '/': '<script>console.log("private")</script>' });
  const { inUse } = await watchSessions(t, base);
  const { id, leave } = await openTab(`${site}/`);
  await leave();
  await read();
  for (const end = Date.now() + 3000; Date.now() < end; await sleep(100)) assert.ok(shown.console(1));
  assert.ok((await inUse()).includes(id));
  await until('the tab was not left', async () => !(await inUse()).includes(id));
  assert.equal(shown.console(1), undefined);
});

test('the numbers of the console go on once the tab was left, and nothing is told twice nor lost', async (t) => {
  const browser = await phoneBrowser(t);
  if (!browser) return;
  const { base, openTab, read, shown } = browser;
  const site = await serve(t, { '/': `<body><script>
    console.log("first");
    const onerror = () => console.log("second");
    document.body.append(Object.assign(new Image(), { src: "/missing.png", onerror }));
  </script>` });
  const { inUse } = await watchSessions(t, base);
  const { id, run, leave } = await openTab(`${site}/`);
  const before = [[1, 'first'], [2, 'missing'], [3, 'second']];
  assert.deepEqual(await read(), { cursor: 3, said: before });
  assert.deepEqual(shown.console(3), { entries: [], cursor: 3 });
  await run('console.log("while it is there")');
  await until('nothing was heard', async () => shown.console(3)?.cursor === 4);

  await run('console.log("just before it leaves")');
  await leave();
  await shown.release();
  await until('the tab was not left', async () => !(await inUse()).includes(id));
  assert.equal(shown.console(1), undefined);
  const again = [...before, [4, 'while it is there'], [5, 'just before it leaves']];
  assert.deepEqual(await read(4), { cursor: 5, said: again.slice(4) });
  assert.deepEqual(await read(), { cursor: 5, said: again });
});

test('to follow the console of a tab never leads to another one, nor brings it back in front', async (t) => {
  const browser = await phoneBrowser(t);
  if (!browser) return;
  const { base, openTab, read, shown, showTab } = browser;
  const site = await serve(t, {
    '/a': '<title>a</title><script>console.log("a")</script>', '/b': '<script>console.log("b")</script>',
  });
  const a = await openTab(`${site}/a`);
  assert.deepEqual(await read(), { cursor: 1, said: [[1, 'a']] });
  const b = await openTab(`${site}/b`);
  await showTab(b.id);
  await a.run('console.log("a again")');
  for (const isLeft of [false, true]) {
    if (isLeft) await shown.release();
    await until('nothing was heard', async () => (await read(1)).cursor === 2);
    assert.deepEqual(await read(1), { cursor: 2, said: [[2, 'a again']] });
  }
  assert.equal(await a.run('document.visibilityState'), 'hidden');
  assert.equal((await listTabs(base))[0]?.id, b.id);

  // Without a number, it is the tab in front.
  const { cursor, said } = await read();
  assert.deepEqual(said, [[cursor, 'b']]);
  await closeTarget(base, b.id, timeoutMs);
  await until('the tab is still there', async () => !(await listTabs(base)).some(({ id }) => id === b.id));
  let problem: unknown;
  await until('the end of the tab is not told', async () => {
    await read(cursor).catch((e: unknown) => { problem = e; });
    return problem !== undefined;
  });
  assert.ok(failsWith('browser_not_running', /is closed$/)(problem));
  assert.match((problem as ToolError).hint, /Without --since/);
  await showTab(a.id);
  assert.deepEqual(await read(), { cursor: 2, said: [[1, 'a'], [2, 'a again']] });
});

test('those who follow two tabs at once each get all that their tab says, and nothing of the other', async (t) => {
  const browser = await phoneBrowser(t);
  if (!browser) return;
  const { base, openTab, read, shown } = browser;
  const site = await serve(t, { '/a': '<title>a</title>', '/b': '<script>console.log("b private")</script>' });
  const { inUse } = await watchSessions(t, base);
  // This one has said nothing yet: its number must lead to it all the same.
  const a = await openTab(`${site}/a`);
  let { cursor: ofA, said } = await read();
  assert.deepEqual(said, []);
  const b = await openTab(`${site}/b`);
  let { cursor: ofB } = await read();

  /** What a follower gets once its tab has said this. */
  const next = async (since: number, text: string) => {
    let answer = await read(since);
    await until(`"${text}" was not heard`, async () => {
      if (answer.said.length === 0) answer = await read(since);
      return answer.said.length > 0;
    });
    assert.deepEqual(answer.said.map(([, heard]) => heard), [text]);
    return answer.cursor;
  };
  for (const isLeft of [false, true]) {
    for (let i = 0; i < 3; i++) {
      if (isLeft) await shown.release();
      await a.run(`console.log("a ${i} ${isLeft}")`);
      await b.run(`console.log("b ${i} ${isLeft}")`);
      ofA = await next(ofA, `a ${i} ${isLeft}`);
      ofB = await next(ofB, `b ${i} ${isLeft}`);
    }
  }
  assert.deepEqual([...await inUse()].sort(), [a.id, b.id].sort());

  // The numbers of a service that has stopped lead to no tab, rather than to the one in front.
  for (const since of [ofA + 1, ofB + 1, ofB * 10]) {
    await assert.rejects(read(since), (e: ToolError) => {
      assert.match(e.hint, /Without --since/);
      return failsWith('bad_usage', new RegExp(`${since}`))(e);
    });
  }
  await a.leave();
  await b.leave();
});

test('a dialog box of the tab in front is left to whoever sees it, unless told otherwise', async (t) => {
  const browser = await phoneBrowser(t);
  if (!browser) return;
  const { budget, handle, openTab, read, shown } = browser;
  const site = await serve(t, { '/': '<title>shop</title>' });
  const { id, leave } = await openTab(`${site}/`);
  await leave();
  const pc = { ...handle, descriptor: { id: 'local:default', driver: 'local', headless: true } } as TargetHandle;
  const confirm = (page: PageSession) => page.evaluate('confirm("Buy?")', { timeoutMs });
  assert.equal((await new ShownTab().use(pc, budget(), confirm)).value, false);
  const yes = { dialogs: { answer: 'accept' } } as const;
  for (const where of [pc, handle]) assert.equal((await new ShownTab().use(where, budget(), confirm, yes)).value, true);

  assert.deepEqual((await read()).said, []);
  const devtools = await CdpClient.connect(
    (await listTabs(browser.base)).find((tab) => tab.id === id)!.webSocketDebuggerUrl, { timeoutMs },
  );
  cleanUp(t, () => devtools.close());
  await devtools.send('Page.enable');
  const opened = new Promise<void>((resolve) => { devtools.on('Page.javascriptDialogOpening', () => resolve()); });
  const answer = shown.use(handle, budget(), confirm);
  await opened;
  // Long enough for an answer to come from cdphone.
  await sleep(500);
  await devtools.send('Page.handleJavaScriptDialog', { accept: false });
  assert.equal((await answer).value, false);
});

test('two looks at once leave a single session, and a tab that has crashed says so', async (t) => {
  const browser = await phoneBrowser(t);
  if (!browser) return;
  const { base, openTab, read, shown } = browser;
  const site = await serve(t, { '/': '<script>console.log("alive")</script>' });
  const { inUse } = await watchSessions(t, base);
  const { id, leave } = await openTab(`${site}/`);
  await leave();
  const alive = { cursor: 1, said: [[1, 'alive']] };
  assert.deepEqual(await Promise.all([read(), read()]), [alive, alive]);
  await shown.release();
  await until('a session is left', async () => !(await inUse()).includes(id));

  assert.deepEqual(await read(), alive);
  const { webSocketDebuggerUrl } = (await listTabs(base)).find((tab) => tab.id === id)!;
  const devtools = await CdpClient.connect(webSocketDebuggerUrl, { timeoutMs });
  devtools.send('Page.crash').catch(() => {});
  await until('the crash is not told', async () => (await read(1)).cursor === 2);
  const crash = { cursor: 2, said: [[2, 'The page has crashed']] };
  assert.deepEqual(await read(1), crash);
  // It is told once to each of those who follow the tab, which can then wait for its page to be loaded again.
  const isPassing = (e: ToolError) => failsWith('page_crashed', /whose console was read/)(e) && e.retryable;
  await assert.rejects(read(2), isPassing);
  assert.deepEqual(await read(1), crash);
  await devtools.send('Page.navigate', { url: `${site}/` });
  let answer: Awaited<ReturnType<typeof read>> | undefined;
  await until('the page is not back', async () => {
    answer = await read(2).catch((e: ToolError) => { if (!isPassing(e)) throw e; return undefined; });
    return answer?.cursor === 3;
  });
  assert.deepEqual(answer, { cursor: 3, said: [[3, 'alive']] });
  assert.deepEqual(await read(), answer);
  await devtools.close();
});

type State = 'visible' | 'hidden' | 'crashed' | 'busy' | 'not loaded';

/** The browser of a phone whose tabs are in these states, in the order of its list. Tells which ones were asked. */
async function tabsOnPhone(t: TestContext, stateOf: () => State[]) {
  const asked: number[] = [];
  const ports = await Promise.all(stateOf().map((_, i) => fakeBrowser(t, (socket) => {
    asked.push(i);
    socket.on('message', (data) => {
      const { id, method } = JSON.parse(String(data)) as { id: number; method: string };
      const state = stateOf()[i];
      const answer = (message: object) => socket.send(JSON.stringify(message));
      if (state === 'not loaded') return;
      if (method === 'Inspector.enable') {
        if (state === 'crashed') answer({ method: 'Inspector.targetCrashed', params: {} });
        answer({ id, result: {} });
      } else if (state === 'visible' || state === 'hidden') {
        const result = { type: 'string', value: method === 'Runtime.evaluate' ? state : undefined };
        answer({ id, result: { frameTree: { frame: { id: 'frame' } }, executionContextId: 2, result } });
      }
    });
  })));
  const tabs = ports.map((port, i) => (
    { id: `${i}`, type: 'page', url: 'about:blank', webSocketDebuggerUrl: `ws://127.0.0.1:${port}` }
  ));
  const browser = await serve(t, { '/json/list': JSON.stringify(tabs) });
  const handle = {
    descriptor: { id: 'A:chrome', driver: 'android' }, cdpBase: async () => browser,
  } as unknown as TargetHandle;
  const find = async (ms: number, signal?: AbortSignal) => {
    const startedAt = performance.now();
    const outcome = await findShownTab(handle, new Budget('The command', ms, { signal }))
      .then(({ id }) => Number(id), (e: ToolError) => e);
    return { outcome, elapsed: performance.now() - startedAt };
  };
  return { asked, find };
}

test('when the browser shows no tab, this is told, and no tab is used in its place', async (t) => {
  // A browser that is not in front lists the tabs that it has not loaded last, and they never answer.
  const { find } = await tabsOnPhone(t, () => ['hidden', 'hidden', ...Array<State>(30).fill('not loaded')]);
  const { outcome, elapsed } = await find(timeoutMs);
  assert.ok(failsWith('browser_not_running', /^No tab is shown in A:chrome$/)(outcome));
  assert.match((outcome as ToolError).hint, /to the front on the phone/);
  assert.ok(elapsed < 10_000, `${elapsed} ms`);

  const crashed = await tabsOnPhone(t, () => ['crashed', 'hidden']);
  assert.ok(failsWith('browser_not_running', /or its page has crashed$/)((await crashed.find(timeoutMs)).outcome));
});

test('the tab in front is found behind others that do not answer, and waited for while it is busy', async (t) => {
  const behind = await tabsOnPhone(t, () => ['crashed', 'busy', 'visible', 'hidden']);
  assert.equal((await behind.find(timeoutMs)).outcome, 2);
  assert.deepEqual(behind.asked, [0, 1, 2], 'the next ones are not disturbed');

  // Longer than any single look, as when a phone compiles the shaders of a page.
  const startedAt = Date.now();
  const busy = await tabsOnPhone(t, () => [Date.now() - startedAt < 5000 ? 'busy' : 'visible', 'hidden']);
  assert.equal((await busy.find(timeoutMs)).outcome, 0);

  // The browser itself can be that slow. It has always loaded the tab that it lists first.
  const slowFrom = Date.now();
  const slow = await tabsOnPhone(t, () => [Date.now() - slowFrom < 5000 ? 'not loaded' : 'visible', 'hidden']);
  assert.equal((await slow.find(timeoutMs)).outcome, 0);

  // Going from one tab to another, neither is shown for an instant.
  let looks = 0;
  const between = await tabsOnPhone(t, () => ['hidden', ++looks > 10 ? 'visible' : 'hidden']);
  assert.equal((await between.find(timeoutMs)).outcome, 1);

  const endless = await tabsOnPhone(t, () => ['busy', 'hidden']);
  const { outcome, elapsed } = await endless.find(1000);
  assert.ok(failsWith('timeout', /^The command did not finish within 1000 ms$/)(outcome));
  assert.ok(elapsed < 3000, `${elapsed} ms`);
  const controller = new AbortController();
  const reason = new ToolError('timeout', 'the client has gone');
  setTimeout(() => controller.abort(reason), 300);
  assert.equal((await endless.find(timeoutMs, controller.signal)).outcome, reason);
});
