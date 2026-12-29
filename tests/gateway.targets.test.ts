import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { WebSocket } from 'ws';
import { closeTarget, listTargets, newTarget } from '../src/cdp/http.js';
import { sharedChrome } from './helpers/chrome.js';
import { cleanUp } from './helpers/cleanup.js';
import { browserOfPhone, fakeBrowser } from './helpers/fake-browser.js';
import { addressOf, connectScript, start } from './helpers/gateway.js';
import { openPage, serve } from './helpers/page.js';
import { until } from './helpers/system.js';

const timeoutMs = 30_000;
/** The id and the session of the page that the simulated browser keeps for itself. */
const SPARE = '517';

/** A gateway in front of a browser that keeps a silent page, next to an ordinary tab. */
async function besideSilentPage(t: TestContext) {
  const page = await openPage(t);
  const chrome = await sharedChrome(t);
  if (!page || !chrome) return undefined;
  const browser = await browserOfPhone(t, chrome.base, [page.page.tabId], { hasSpare: true });
  const { base } = await start(t, addressOf(browser.port));
  return { ...browser, base, script: await connectScript(t, base) };
}

test('a page without an address that never answers is not shown to a client, nor closed', async (t) => {
  const beside = await besideSilentPage(t);
  if (!beside) return;
  const { base, script, asked } = beside;
  const ids = async () => (await listTargets(base, timeoutMs)).map(({ id }) => id);
  assert.deepEqual(await ids(), ['1']);
  // It is only waited for once.
  const startedAt = performance.now();
  for (let i = 0; i < 5; i++) await ids();
  assert.ok(performance.now() - startedAt < 4000);

  const { result: { targetInfos } } = await script.ask('Target.getTargets');
  assert.ok(targetInfos.length > 0);
  assert.ok(targetInfos.every(({ targetId }: { targetId: string }) => targetId !== SPARE));

  // As Playwright does, which gives up when one page does not answer.
  await script.ask('Target.setDiscoverTargets', { discover: true });
  await script.attachToAll();
  const pages = script.attached().filter(({ targetInfo }) => targetInfo.type === 'page');
  assert.ok(pages.length > 0);
  for (const { sessionId } of pages) await script.ask('Page.enable', {}, sessionId);
  assert.doesNotMatch(JSON.stringify(script.received), /"517"/);
  assert.deepEqual(asked.filter((request) => !request.startsWith('attach')), []);
});

test('a silent page is shown as soon as it answers, or has an address', async (t) => {
  for (const change of ['wakeSpare', 'sendSpareTo'] as const) {
    const beside = await besideSilentPage(t);
    if (!beside) return;
    const { base, script } = beside;
    await script.ask('Target.setDiscoverTargets', { discover: true });
    await script.attachToAll();
    assert.equal((await listTargets(base, timeoutMs)).length, 1);
    const count = script.received.length;
    beside[change]('https://example.com/');
    await until(() => script.attached().some(({ sessionId }) => sessionId === SPARE), 'the page is shown');
    const told = script.received.slice(count).map(({ method }) => method);
    assert.deepEqual(told.slice(0, 2), ['Target.targetCreated', 'Target.attachedToTarget'], change);
    assert.equal((await listTargets(base, timeoutMs)).length, 2);
  }
});

test('a new tab of the client is told to it before its id, even without an address or an answer', async (t) => {
  const port = await fakeBrowser(t, (socket) => socket.on('message', (data) => {
    const { id, method } = JSON.parse(String(data)) as { id: number; method: string };
    if (method !== 'Target.createTarget') return;
    const targetInfo = { targetId: 'NEW', type: 'page', url: '' };
    const params = { sessionId: 'S', targetInfo, waitingForDebugger: true };
    socket.send(JSON.stringify({ method: 'Target.attachedToTarget', params }));
    socket.send(JSON.stringify({ id, result: { targetId: 'NEW' } }));
  }));
  const { base } = await start(t, addressOf(port));
  const script = await connectScript(t, base, '/devtools/browser');
  await script.ask('Target.createTarget', { url: 'about:blank' });
  assert.deepEqual(script.received.map(({ method, id }) => method ?? id), ['Target.attachedToTarget', 1]);
});

test('the tab of a silent page is kept from a client too, and that of a new page is not', async (t) => {
  let answerLate = () => {};
  const port = await fakeBrowser(t, (socket, path) => socket.on('message', (data) => {
    const { id, method } = JSON.parse(String(data)) as { id: number; method: string };
    const tell = (event: string, targetInfo: object, more = {}) => (
      socket.send(JSON.stringify({ method: event, params: { targetInfo: { url: '', ...targetInfo }, ...more } }))
    );
    const answer = (result = {}) => socket.send(JSON.stringify({ id, result }));
    if (path.endsWith('/PAGE')) {
      answerLate = answer;
      return;
    }
    if (path.endsWith('/TAB')) tell('Target.attachedToTarget', { targetId: 'PAGE', type: 'page' });
    else if (method === 'Target.setDiscoverTargets') tell('Target.targetCreated', { targetId: 'TAB', type: 'tab' });
    else if (method === 'Target.createTarget') {
      tell('Target.attachedToTarget', { targetId: 'OWN', type: 'tab' }, { sessionId: 'S', waitingForDebugger: true });
      answer({ targetId: 'NEW' });
      return;
    }
    answer();
  }));
  const { base } = await start(t, addressOf(port));
  // As Puppeteer does.
  const script = await connectScript(t, base, '/devtools/browser');
  await script.ask('Target.setDiscoverTargets', { discover: true, filter: [{}] });
  await script.ask('Target.createTarget', { url: 'about:blank' });
  const told = () => script.received.flatMap(({ params }) => params?.targetInfo?.targetId ?? []);
  assert.deepEqual(told(), ['OWN']);
  await sleep(200);
  assert.deepEqual(told(), ['OWN']);
  answerLate();
  await until(() => told().includes('TAB'), 'the tab is shown once its page answers');
});

test('the tab of a silent page is still kept from a client that has got its new page', async (t) => {
  const port = await fakeBrowser(t, (socket, path) => socket.on('message', (data) => {
    // The silent page itself.
    if (path !== '/devtools/browser') return;
    const { id, method } = JSON.parse(String(data)) as { id: number; method: string };
    socket.send(JSON.stringify({ id, result: { targetId: 'NEW' } }));
    if (method !== 'Target.createTarget') return;
    const targetInfo = { targetId: 'TAB', type: 'tab', url: '' };
    socket.send(JSON.stringify({ method: 'Target.targetCreated', params: { targetInfo } }));
  }));
  const { base } = await start(t, addressOf(port));
  const script = await connectScript(t, base, '/devtools/browser');
  await script.ask('Target.createTarget', { url: 'about:blank' });
  // By the next answer, the client would have been told of the tab.
  await script.ask('Browser.getVersion');
  assert.deepEqual(script.received.map(({ id }) => id), [1, 2]);
});

/** A site whose page counts without end, and opens a window when it is told to. */
const COUNTING = {
  '/': '<script>var beats = 0; setInterval(() => beats++, 20)</script><button id=o onclick="window.open(\'/window\')">',
  '/window': '<title>window</title>',
};

/** A tab of the user on this site, with a gateway to its browser. */
async function countingPage(t: TestContext) {
  const page = await openPage(t);
  const chrome = await sharedChrome(t);
  if (!page || !chrome) return undefined;
  const site = await serve(t, COUNTING);
  await page.page.navigate(`${site}/`, { timeoutMs });
  const { base, gateway } = await start(t, chrome.base);
  const beats = () => page.valueOf('beats') as Promise<number>;
  const counts = async (what: string) => {
    const before = await beats();
    await until(async () => await beats() !== before, `the page goes on: ${what}`);
  };
  /** Opens a window from the page, and waits until this client is told of it. */
  const openWindow = async (script: Awaited<ReturnType<typeof connectScript>>) => {
    const isWindow = ({ targetInfo }: { targetInfo: { openerId?: string } }) => (
      targetInfo.openerId === page.page.tabId
    );
    const count = script.attached().filter(isWindow).length;
    await page.page.evaluate('o.click()', { timeoutMs });
    await until(() => script.attached().filter(isWindow).length > count, 'the client is told of the window');
  };
  return { ...page, chrome, site, base, gateway, beats, counts, openWindow };
}

test('a tab of the user that opens a window never waits for a client that does not answer', async (t) => {
  const page = await countingPage(t);
  if (!page) return;
  const script = await connectScript(t, page.base);
  await script.attachToAll();
  await page.openWindow(script);
  await page.counts('while the client says nothing');
  // Neither does what this page starts, even if the client asks for it.
  const { sessionId } = script.attached().find(({ targetInfo }) => targetInfo.targetId === page.page.tabId)!;
  await script.ask('Target.setAutoAttach', {
    autoAttach: true, waitForDebuggerOnStart: true, flatten: true,
  }, sessionId);
  assert.equal(await page.valueOf(`new Promise((resolve) => {
    new Worker(URL.createObjectURL(new Blob(['postMessage("started")']))).onmessage = ({ data }) => resolve(data);
  })`), 'started');
  script.socket.terminate();
  await page.counts('once the client has gone');
});

test('nor for one that no longer takes anything, however much it is told', async (t) => {
  const page = await countingPage(t);
  if (!page) return;
  const script = await connectScript(t, page.base);
  await script.attachToAll();
  const { sessionId } = script.attached().find(({ targetInfo }) => targetInfo.targetId === page.page.tabId)!;
  await script.ask('Runtime.enable', {}, sessionId);
  script.socket.pause();
  await page.valueOf('for (let i = 0; i < 300; i++) console.log("x".repeat(100_000)); 0');
  await sleep(500);
  await page.page.evaluate('o.click()', { timeoutMs });
  await page.counts('while nothing is read');
  await sleep(1500);
  await page.page.evaluate('o.click()', { timeoutMs });
  await page.counts('while nothing has been read for a while');

  // Once it is there again, it finds all that it has missed, and its own pages wait for it as before.
  script.socket.resume();
  await until(() => script.attached().some(({ targetInfo }) => targetInfo.openerId === page.page.tabId), 'the window');
  await script.ask('Target.createTarget', { url: `${page.site}/` });
  const own = script.attached().at(-1)!;
  await script.ask('Runtime.runIfWaitingForDebugger', {}, own.sessionId);
  const count = script.attached().length;
  await script.ask('Runtime.evaluate', { expression: 'setTimeout(() => o.click())', userGesture: true }, own.sessionId);
  await until(() => script.attached().length > count, 'the client is told of its window');
  assert.equal(script.attached().at(-1)!.waitingForDebugger, true);
});

test('nor for one that has asked for no waiting, which Chrome does not tell that a page is held back', async (t) => {
  const page = await countingPage(t);
  if (!page) return;
  const script = await connectScript(t, page.base);
  await script.ask('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
  await page.openWindow(script);
  assert.equal(script.attached().at(-1)!.waitingForDebugger, false);
  // The pages of the client itself are not held back either.
  await script.ask('Target.createTarget', { url: `${page.site}/` });
  const { sessionId } = script.attached().at(-1)!;
  const evaluate = async (expression: string) => (
    (await script.ask('Runtime.evaluate', { expression, userGesture: true }, sessionId)).result.result.value
  );
  await until(() => evaluate('self.beats > 0'), 'the page of the client starts');
  const count = script.attached().length;
  await evaluate('o.click()');
  await until(() => script.attached().length > count, 'the client is told of its window');
});

test('the browser is watched in place of a client that reads nothing, and no longer once it has gone', async (t) => {
  const open = new Set<WebSocket>();
  const asked: string[] = [];
  const port = await fakeBrowser(t, (socket) => {
    open.add(socket);
    socket.on('close', () => open.delete(socket));
    socket.on('message', (data) => {
      const { id, method } = JSON.parse(String(data)) as { id: number; method: string };
      asked.push(`${open.size} ${method}`);
      socket.send(JSON.stringify({ id, result: {} }));
    });
  });
  const { base } = await start(t, addressOf(port));
  const script = await connectScript(t, base, '/devtools/browser');
  await script.attachToAll();
  script.socket.pause();
  const [first] = open;
  const entry = JSON.stringify({ method: 'Runtime.consoleAPICalled', params: { text: 'x'.repeat(100_000) } });
  for (let i = 0; i < 300; i++) first!.send(entry);
  await until(() => open.size === 2, 'the browser is watched');
  await until(() => asked.includes('2 Target.setAutoAttach'), 'it tells of the new targets');
  script.socket.terminate();
  await until(() => open.size === 0, 'nothing is left of the client');
});

test('a client that leaves lets go what waits for it, however it leaves', async (t) => {
  for (const leave of ['terminate', 'close', 'the port'] as const) {
    const page = await countingPage(t);
    if (!page) return;
    const script = await connectScript(t, page.base);
    await script.attachToAll();
    const { result: { targetId } } = await script.ask('Target.createTarget', { url: `${page.site}/` });
    const { sessionId } = script.attached().find(({ targetInfo }) => targetInfo.targetId === targetId)!;
    await script.ask('Runtime.runIfWaitingForDebugger', {}, sessionId);
    const own = await connectScript(t, page.chrome.base, `/devtools/page/${targetId}`);
    const beats = async () => (await own.ask('Runtime.evaluate', { expression: 'self.beats' })).result.result.value;
    await until(async () => await beats() > 0, 'the page of the client starts');
    const count = script.attached().length;
    await own.ask('Runtime.evaluate', { expression: 'setTimeout(() => o.click())', userGesture: true });
    await until(() => script.attached().length > count, 'the client is told of its window');
    await sleep(100);
    const stopped = await beats();
    await sleep(300);
    // It can still prepare the window that its own page has opened.
    assert.equal(await beats(), stopped);

    if (leave === 'the port') await page.gateway.close();
    else script.socket[leave]();
    await until(async () => await beats() !== stopped, `the page goes on after ${leave}`);
  }
});

test('a client killed while it creates a page holds back nothing that this page opens', async (t) => {
  const page = await countingPage(t);
  if (!page) return;
  const url = `${page.site}/#left`;
  const create = JSON.stringify({ id: 100, method: 'Target.createTarget', params: { url } });
  const findPage = async () => (await listTargets(page.chrome.base, timeoutMs)).find((target) => target.url === url);
  let left = await findPage();
  // What a killed program has just sent can be lost with it.
  for (let attempt = 0; !left; attempt++) {
    assert.ok(attempt < 10, 'the page is never created');
    const killed = await connectScript(t, page.base);
    await killed.attachToAll();
    await new Promise((resolve) => { killed.socket.send(create, resolve); });
    killed.socket.terminate();
    for (const end = Date.now() + 3000; !left && Date.now() < end; left = await findPage()) await sleep(20);
  }
  const own = await connectScript(t, page.chrome.base, `/devtools/page/${left.id}`);
  const beats = async () => (await own.ask('Runtime.evaluate', { expression: 'self.beats' })).result.result.value;
  const goesOn = async (what: string) => {
    const before = await beats() ?? 0;
    await until(async () => await beats() > before, `the page goes on ${what}`);
  };
  await goesOn('from its beginning');
  const other = await connectScript(t, page.base);
  await other.attachToAll();
  const count = other.attached().length;
  await own.ask('Runtime.evaluate', { expression: 'setTimeout(() => o.click())', userGesture: true });
  await until(() => other.attached().length > count, 'the other client is told of the window');
  await goesOn('with its window');
  await fetch(`${page.chrome.base}/json/close/${left.id}`);
});

/**
 * A browser that notes what it is asked, as "<session> <method>", and tells each client of a new target when it is told
 * to. "onCreate" is called instead of any answer when a client asks for a page.
 */
async function toldBrowser(t: TestContext, onCreate: (client: WebSocket, answer: () => void) => void) {
  const clients: WebSocket[] = [];
  const asked: string[] = [];
  let onRelease = () => {};
  const port = await fakeBrowser(t, (socket) => {
    clients.push(socket);
    socket.on('message', (data) => {
      const { id, method, params, sessionId = '' } = JSON.parse(String(data)) as {
        id: number; method: string; params: { waitForDebuggerOnStart?: boolean }; sessionId?: string;
      };
      asked.push(`${sessionId} ${method}`);
      const answer = (result = {}) => socket.send(JSON.stringify({ id, result }));
      if (method === 'Target.createTarget') onCreate(socket, () => answer({ targetId: 'NEW' }));
      else {
        if (params.waitForDebuggerOnStart === false) onRelease();
        answer();
      }
    });
  });
  const { base } = await start(t, addressOf(port), { driver: 'local' });
  const attach = (client: WebSocket, targetId: string, openerId?: string) => {
    const targetInfo = { targetId, type: 'page', url: 'about:blank', openerId };
    const params = { sessionId: `of ${targetId}`, targetInfo, waitingForDebugger: true };
    client.send(JSON.stringify({ method: 'Target.attachedToTarget', params }));
  };
  return {
    clients, attach,
    connect: async () => {
      const script = await connectScript(t, base, '/devtools/browser');
      await script.attachToAll();
      return script;
    },
    isResumed: (targetId: string) => asked.includes(`of ${targetId} Runtime.runIfWaitingForDebugger`),
    /** Called before the browser answers that the next targets no longer wait for a client. */
    whenReleased: (work: () => void) => { onRelease = work; },
  };
}

test('a new page waits for its client even before this one has its id, whoever else is told of it', async (t) => {
  let answerNow = () => {};
  const browser = await toldBrowser(t, (_, answer) => {
    for (const client of browser.clients) browser.attach(client, 'NEW');
    answerNow = answer;
  });
  const [maker, other] = [await browser.connect(), await browser.connect()];
  const created = maker.ask('Target.createTarget', { url: 'about:blank' });
  await until(() => maker.attached().length + other.attached().length === 2, 'both are told of the page');
  // What the gateway would have said by now has reached the browser.
  for (const script of [maker, other]) await script.ask('Browser.getVersion');
  assert.equal(browser.isResumed('NEW'), false);
  answerNow();
  await created;
  for (const script of [maker, other]) await script.ask('Browser.getVersion');
  assert.equal(browser.isResumed('NEW'), false);
});

test('a window of the user that comes while a client creates a page goes on once the page has its id', async (t) => {
  let answerNow = () => {};
  const browser = await toldBrowser(t, (client, answer) => {
    browser.attach(client, 'WINDOW');
    answerNow = answer;
  });
  const maker = await browser.connect();
  const created = maker.ask('Target.createTarget', { url: 'about:blank' });
  await until(() => maker.attached().length > 0, 'the client is told of the window');
  let isReleased = false;
  browser.whenReleased(() => { isReleased = true; });
  // Until then, it can be the one that the client has asked for, whose children have to wait too.
  await maker.ask('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true }, 'of WINDOW');
  assert.deepEqual([isReleased, browser.isResumed('WINDOW')], [false, false]);
  answerNow();
  await created;
  await until(() => browser.isResumed('WINDOW'), 'the window goes on');
  assert.ok(isReleased, 'its children do not wait either');
});

test('a page whose id comes once its client has left has no client', async (t) => {
  const browser = await toldBrowser(t, (client, answer) => {
    browser.attach(client, 'NEW');
    browser.whenReleased(answer);
  });
  const maker = await browser.connect();
  maker.socket.send(JSON.stringify({ id: 100, method: 'Target.createTarget', params: { url: 'about:blank' } }));
  await until(() => maker.attached().length > 0, 'the client is told of its page');
  maker.socket.terminate();
  await until(() => browser.isResumed('NEW'), 'the page goes on');
  await browser.connect();
  browser.attach(browser.clients[1]!, 'WINDOW', 'NEW');
  await until(() => browser.isResumed('WINDOW'), 'its window goes on');
});

test('a connection that the browser ends while it creates a page holds back nothing of the next clients', async (t) => {
  const browser = await toldBrowser(t, (client) => client.close());
  const cut = await browser.connect();
  cut.socket.send(JSON.stringify({ id: 100, method: 'Target.createTarget', params: { url: 'about:blank' } }));
  await until(() => cut.socket.readyState === cut.socket.CLOSED, 'the connection ends');
  await browser.connect();
  browser.attach(browser.clients[1]!, 'TAB');
  await until(() => browser.isResumed('TAB'), 'the tab of the user goes on');
});

test('a window opened by the page of one client is left to it by the others', async (t) => {
  const page = await countingPage(t);
  if (!page) return;
  const [maker, other] = [await connectScript(t, page.base), await connectScript(t, page.base)];
  await maker.attachToAll();
  await other.attachToAll();
  const { result: { targetId } } = await maker.ask('Target.createTarget', { url: `${page.site}/` });
  const { sessionId } = maker.attached().find(({ targetInfo }) => targetInfo.targetId === targetId)!;
  await maker.ask('Runtime.runIfWaitingForDebugger', {}, sessionId);
  const evaluate = async (expression: string) => (
    (await maker.ask('Runtime.evaluate', { expression, userGesture: true }, sessionId)).result.result.value
  );
  await until(async () => await evaluate('self.beats') > 0, 'the page starts');
  const count = other.attached().length;
  await evaluate('setTimeout(() => o.click()); 0');
  await until(() => other.attached().length > count, 'the other client is told of it too');
  await sleep(100);
  const stopped = await evaluate('beats');
  await sleep(300);
  assert.equal(await evaluate('beats'), stopped);
  // It waits for the one that has made it, and no longer once this one has left.
  maker.socket.terminate();
  const { sessionId: seen } = other.attached().find(({ targetInfo }) => targetInfo.targetId === targetId)!;
  const beats = async () => (await other.ask('Runtime.evaluate', { expression: 'beats' }, seen)).result.result.value;
  await until(async () => await beats() !== stopped, 'the page goes on');
});

test('the children of a page only wait for a client that has opened it', async (t) => {
  const chrome = await sharedChrome(t);
  const page = await openPage(t);
  if (!chrome || !page) return;
  const { base } = await start(t, chrome.base);
  for (const waits of [false, true]) {
    // Opened in its turn: it hides the first one, which then takes seconds to answer on a busy computer.
    const id = waits ? (await newTarget(base, 'about:blank', timeoutMs)).id : page.page.tabId;
    if (waits) cleanUp(t, () => closeTarget(chrome.base, id, timeoutMs));
    const script = await connectScript(t, base, `/devtools/page/${id}`);
    await script.attachToAll();
    await script.ask('Runtime.evaluate', { expression: 'new Worker(URL.createObjectURL(new Blob(["1"]))); 0' });
    await until(() => script.attached().length > 0, 'the worker');
    assert.equal(script.attached()[0]!.waitingForDebugger, waits);
  }
});

test('on a phone, a script cannot move the downloads of the user', async (t) => {
  const received: object[] = [];
  const port = await fakeBrowser(t, (socket: WebSocket) => socket.on('message', (data) => {
    const { id, method, params } = JSON.parse(String(data)) as { id: number; method: string; params: object };
    received.push({ method, params });
    socket.send(JSON.stringify({ id, result: {} }));
  }));
  const chosen = { behavior: 'allowAndName', downloadPath: 'D:/artifacts', eventsEnabled: true };
  for (const driver of ['android', 'local'] as const) {
    const { base, lines } = await start(t, addressOf(port), { driver });
    const script = await connectScript(t, base, '/devtools/browser');
    await script.ask('Browser.setDownloadBehavior', chosen);
    await script.ask('Page.setDownloadBehavior', { behavior: 'deny' }, 'S');
    await script.ask('Browser.setDownloadBehavior', { behavior: 'default' });
    const isOnPhone = driver === 'android';
    const kept = { behavior: 'default', eventsEnabled: true };
    assert.deepEqual(received.splice(0), [
      { method: 'Browser.setDownloadBehavior', params: isOnPhone ? kept : chosen },
      { method: 'Page.setDownloadBehavior', params: { behavior: isOnPhone ? 'default' : 'deny' } },
      { method: 'Browser.setDownloadBehavior', params: { behavior: 'default' } },
    ]);
    // Once for each client.
    assert.equal(lines.length, isOnPhone ? 1 : 0);
    if (isOnPhone) assert.match(lines[0]!, /phone:chrome: .*downloads was ignored.*stay on the phone/);
  }
});
