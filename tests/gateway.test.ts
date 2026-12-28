import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { buffer, text } from 'node:stream/consumers';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { CdpClient, MAX_PAYLOAD } from '../src/cdp/client.js';
import { activateTarget, ask, closeTarget, getVersion, newTarget, type CdpTargetInfo } from '../src/cdp/http.js';
import { ToolError, withTimeout } from '../src/core/errors.js';
import { isTaken } from '../src/core/ports.js';
import type { TargetHandle } from '../src/drivers/types.js';
import {
  interceptClientMessage, openOnDevice, rewriteDebuggerUrls, startGateway, type MetricsPolicy,
} from '../src/gateway/gateway.js';
import { hidesWindows, hideWindow, sharedChrome } from './helpers/chrome.js';
import { cleanUp } from './helpers/cleanup.js';
import { failsWith } from './helpers/errors.js';
import { browserOfPhone, fakeBrowser } from './helpers/fake-browser.js';
import { connects, send } from './helpers/network.js';
import { html, openPage, serve } from './helpers/page.js';

const timeoutMs = 10_000;

interface Options extends Partial<Omit<TargetHandle, 'descriptor' | 'cdpBase'>> {
  /** To be given when a test has several targets at the same time: a target opens one page at a time. */
  id?: string;
  metricsOverride?: MetricsPolicy;
  raw?: boolean;
  port?: number;
  answerTimeoutMs?: number;
  searchTimeoutMs?: number;
  requestTimeoutMs?: number;
}

/** A gateway in front of a browser, which is given by its address or by a function that finds it. */
async function start(t: TestContext, browser: string | TargetHandle['cdpBase'], options: Options = {}) {
  const {
    id = 'phone:chrome', metricsOverride = 'ignore', raw, port = 0, answerTimeoutMs, searchTimeoutMs, requestTimeoutMs,
    ...actions
  } = options;
  const unsupported = async () => { throw new ToolError('unsupported_on_target', 'Not on this target'); };
  const handle: TargetHandle = {
    descriptor: {
      id,
      driver: 'android',
      serial: 'phone',
      browser: { slug: 'chrome', name: 'Chrome', version: '1' },
      capabilities: { cdp: true, eval: true, screenshot: ['page'], touch: 'real', thermal: false },
    },
    cdpBase: typeof browser === 'string' ? async () => browser : browser,
    wake: async () => {},
    isLocked: async () => false,
    openUrl: unsupported,
    deviceInfo: async () => ({}),
    screenCapture: unsupported,
    ...actions,
  };
  const lines: string[] = [];
  const log = (line: string) => lines.push(line);
  const limits = { answerTimeoutMs, searchTimeoutMs, requestTimeoutMs };
  const started = startGateway({ port, handle, metricsOverride, raw, log, ...limits });
  cleanUp(t, () => started.then((gateway) => gateway.close(), () => {}));
  const gateway = await started;
  return { gateway, handle, port: gateway.port, base: addressOf(gateway.port), lines };
}

const addressOf = (port: number) => `http://127.0.0.1:${port}`;

/** Opens a server for the time of a test, and returns its address. */
async function listen(t: TestContext, server: Server, host = '127.0.0.1'): Promise<string> {
  cleanUp(t, () => server.close());
  server.on('connection', (socket) => cleanUp(t, () => socket.destroy()));
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  return addressOf((server.address() as AddressInfo).port);
}

async function attach(t: TestContext, url: string): Promise<CdpClient> {
  const client = await CdpClient.connect(url, { timeoutMs });
  cleanUp(t, () => client.close());
  return client;
}

/** A page of a real browser, with the means to reach it through a gateway and directly. */
async function realPage(t: TestContext) {
  const chrome = await sharedChrome(t);
  const direct = await openPage(t, chrome);
  if (!chrome || !direct) return undefined;
  const path = new URL(direct.wsUrl).pathname;
  const through = (port: number) => attach(t, `ws://127.0.0.1:${port}${path}`);
  return { ...direct, chrome, path, through };
}

/** Connects to a path of the gateway, and gives the status of the answer: 101 when the connection is accepted. */
async function handshake(t: TestContext, port: number, path: string, headers: Record<string, string> = {}) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers, maxPayload: MAX_PAYLOAD });
  cleanUp(t, () => socket.terminate());
  const answer = new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
    socket.on('error', reject);
    socket.on('open', () => resolve({ status: 101, body: '' }));
    socket.on('unexpected-response', (_req, res) => {
      text(res).then((body) => resolve({ status: res.statusCode, body }), reject);
    });
  });
  return { socket, ...await withTimeout(answer, timeoutMs, path) };
}

async function until(condition: () => boolean, what: string): Promise<void> {
  for (const deadline = Date.now() + timeoutMs; !condition(); await sleep(10)) {
    assert.ok(Date.now() < deadline, `this never happened: ${what}`);
  }
}

const metrics = { width: 123, height: 456, deviceScaleFactor: 1, mobile: false };
const metricsMessage = (more: object = {}) => (
  JSON.stringify({ id: 7, method: 'Emulation.setDeviceMetricsOverride', params: metrics, ...more })
);

test('rewriteDebuggerUrls replaces host and port, keeps the path', () => {
  assert.equal(
    rewriteDebuggerUrls({ webSocketDebuggerUrl: 'ws://127.0.0.1:51234/devtools/page/AB' }, 9222).webSocketDebuggerUrl,
    'ws://127.0.0.1:9222/devtools/page/AB',
  );
});

test('rewriteDebuggerUrls handles a list, keeps the rest, and leaves its argument as it was', () => {
  const list = [{
    id: 'AB',
    title: 'ws://127.0.0.1:51234/',
    url: 'http://127.0.0.1:51234/?ws=127.0.0.1:51234/x',
    webSocketDebuggerUrl: 'ws://localhost/devtools/page/AB',
    devtoolsFrontendUrl: 'https://frontend.example/serve_rev/@1/inspector.html?ws=127.0.0.1:51234/devtools/page/AB',
  }, {
    id: 'CD',
    devtoolsFrontendUrl: '/devtools/inspector.html?panel=console&ws=localhost:51234/devtools/page/CD',
  }];
  const before = structuredClone(list);
  assert.deepEqual(rewriteDebuggerUrls(list, 9222), [{
    ...before[0],
    webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/AB',
    devtoolsFrontendUrl: 'https://frontend.example/serve_rev/@1/inspector.html?ws=127.0.0.1:9222/devtools/page/AB',
  }, {
    id: 'CD',
    devtoolsFrontendUrl: '/devtools/inspector.html?panel=console&ws=127.0.0.1:9222/devtools/page/CD',
  }]);
  assert.deepEqual(list, before);
});

test('interceptClientMessage: ignore answers an empty result and echoes sessionId', () => {
  const plain = interceptClientMessage(metricsMessage(), 'ignore');
  assert.ok(!plain.forward);
  assert.equal(plain.reply, '{"id":7,"result":{}}');
  assert.match(plain.warn, /Emulation\.setDeviceMetricsOverride/);

  const inSession = interceptClientMessage(metricsMessage({ sessionId: 'S1' }), 'ignore');
  assert.ok(!inSession.forward);
  assert.deepEqual(JSON.parse(inSession.reply), { id: 7, result: {}, sessionId: 'S1' });
});

test('interceptClientMessage: refuse answers a CDP error; pass forwards; other methods forward', () => {
  const refused = interceptClientMessage(metricsMessage({ sessionId: 'S1' }), 'refuse');
  assert.ok(!refused.forward);
  const { error, ...rest } = JSON.parse(refused.reply) as { error: { code: number; message: string } };
  assert.equal(error.code, -32_000);
  assert.match(error.message, /metricsOverride/);
  assert.deepEqual(rest, { id: 7, sessionId: 'S1' });
  assert.match(refused.warn, /Emulation\.setDeviceMetricsOverride/);

  assert.deepEqual(interceptClientMessage(metricsMessage(), 'pass'), { forward: true });
  for (const other of [
    '{"id":1,"method":"Runtime.enable"}',
    '{"id":1,"method":"Emulation.clearDeviceMetricsOverride"}',
    JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: metricsMessage() } }),
    // The browser answers these with an error of its own.
    metricsMessage({ id: undefined }), 'Emulation.setDeviceMetricsOverride', 'null', '',
  ]) {
    for (const policy of ['ignore', 'refuse', 'pass'] as const) {
      assert.deepEqual(interceptClientMessage(other, policy), { forward: true }, `${other} with ${policy}`);
    }
  }
});

test('/json/version through the gateway points webSocketDebuggerUrl at the gateway port', async (t) => {
  const chrome = await sharedChrome(t);
  if (!chrome) return;
  const { base, port } = await start(t, chrome.base);
  const direct = await getVersion(chrome.base, timeoutMs);
  const { pathname } = new URL(direct.webSocketDebuggerUrl ?? '');
  const expected = { ...direct, webSocketDebuggerUrl: `ws://127.0.0.1:${port}${pathname}` };
  assert.deepEqual(await getVersion(base, timeoutMs), expected);
  // Playwright asks for this path.
  assert.deepEqual(JSON.parse((await send(port, '/json/version/')).body), expected);
  // Java offers HTTP/2 with every request.
  const offer = { connection: 'Upgrade, HTTP2-Settings', upgrade: 'h2c', 'http2-settings': 'AAMAAABkAAQAAP__' };
  assert.deepEqual(JSON.parse((await send(port, '/json/version', 'GET', offer)).body), expected);

  for (const path of ['/json', '/json/list']) {
    const { status, headers, body } = await send(port, path);
    assert.equal(status, 200, path);
    assert.match(headers['content-type'] ?? '', /^application\/json/);
    const [page] = JSON.parse(body) as (CdpTargetInfo & { devtoolsFrontendUrl: string })[];
    assert.ok(page);
    assert.equal(page.webSocketDebuggerUrl, `ws://127.0.0.1:${port}/devtools/page/${page.id}`);
    assert.ok(page.devtoolsFrontendUrl.endsWith(`?ws=127.0.0.1:${port}/devtools/page/${page.id}`));
  }
});

test('PUT /json/new opens a page reachable through the gateway WebSocket', async (t) => {
  const chrome = await sharedChrome(t);
  if (!chrome) return;
  const { base, port } = await start(t, chrome.base);
  for (const [method, address] of [
    ['PUT', 'about:blank?été=1&b=2#top'],
    ['GET', 'about:blank#get'],
    // Larger than what Node accepts by default.
    ['PUT', html(`<title>large</title>${'x'.repeat(100_000)}`)],
  ] as const) {
    const { status, body } = await ask(base, method, `/json/new?${encodeURIComponent(address)}`, timeoutMs);
    assert.equal(status, 200, body.slice(0, 200));
    const page = JSON.parse(body) as CdpTargetInfo;
    cleanUp(t, () => closeTarget(chrome.base, page.id, timeoutMs).catch(() => {}));
    assert.equal(page.url, new URL(address).href);
    assert.equal(new URL(page.webSocketDebuggerUrl).port, String(port));

    const client = await attach(t, page.webSocketDebuggerUrl);
    const { targetInfo } = await client.send<{ targetInfo: { targetId: string } }>('Target.getTargetInfo');
    assert.equal(targetInfo.targetId, page.id);
    await activateTarget(base, page.id, timeoutMs);
    await closeTarget(base, page.id, timeoutMs);
    await withTimeout(client.closed, timeoutMs, 'closing the page');
  }
  await assert.rejects(closeTarget(base, 'unknown', timeoutMs), failsWith('target_not_found', /No such target id/));
});

test('Runtime.evaluate through the gateway returns 2 for 1+1', async (t) => {
  const page = await realPage(t);
  if (!page) return;
  const client = await page.through((await start(t, page.chrome.base)).port);
  const { result } = await client.send<{ result: { value: number } }>('Runtime.evaluate', { expression: '1+1' });
  assert.equal(result.value, 2);
});

test('with policy ignore, setDeviceMetricsOverride succeeds and innerWidth is unchanged', async (t) => {
  const page = await realPage(t);
  if (!page) return;
  const override = async (metricsOverride: MetricsPolicy) => {
    const { port, lines } = await start(t, page.chrome.base, { metricsOverride });
    const client = await page.through(port);
    const answer = await client.send('Emulation.setDeviceMetricsOverride', metrics).catch((e: unknown) => e);
    return { answer, lines, width: await page.valueOf('innerWidth') };
  };
  const width = await page.valueOf('innerWidth');
  assert.notEqual(width, metrics.width);

  const ignored = await override('ignore');
  assert.deepEqual(ignored.answer, {});
  assert.equal(ignored.width, width);
  assert.equal(ignored.lines.length, 1);
  assert.match(ignored.lines[0]!, /phone:chrome.*Emulation\.setDeviceMetricsOverride/);

  const refused = await override('refuse');
  assert.ok(refused.answer instanceof ToolError);
  assert.equal((refused.answer.details as { code: number }).code, -32_000);
  assert.equal(refused.width, width);
  assert.equal(refused.lines.length, 1);

  const passed = await override('pass');
  assert.equal(passed.width, metrics.width);
  assert.deepEqual(passed.lines, []);
});

/** A browser that refuses to open an address, and lists the pages that were opened another way, once it is running. */
function stubbornBrowser(
  t: TestContext,
  address: string,
  pages: Partial<CdpTargetInfo>[],
  isRunning = () => true,
): Promise<string> {
  return serve(t, {
    [`/json/new?${encodeURIComponent(address)}`]: (req, res) => {
      res.writeHead(500, { 'content-type': 'text/html' }).end(`Could not create a page with ${req.method}`);
    },
    '/json/list': (_req, res) => {
      if (isRunning()) res.end(JSON.stringify(pages));
      else res.destroy();
    },
  });
}

const pageAt = (id: string, url: string, type = 'page'): CdpTargetInfo => (
  { id, type, title: '', url, webSocketDebuggerUrl: `ws://127.0.0.1:51234/devtools/page/${id}` }
);

test('when upstream /json/new fails, the gateway calls handle.openUrl and returns the found page', async (t) => {
  const address = 'http://localhost:4780/scène 1.html?a=1&b=2';
  const url = new URL(address).href;
  // The first one is a tab left by an earlier run, which still shows the page as it was then.
  const pages = [pageAt('old', url), pageAt('other', 'about:blank')];
  const opened: string[] = [];
  const { base, port, lines } = await start(t, await stubbornBrowser(t, address, pages), {
    openUrl: async (asked) => {
      opened.push(asked);
      pages.push(pageAt('worker', url, 'service_worker'));
      setTimeout(() => pages.push(pageAt('new', `${url}#loaded`)), 300);
    },
  });
  const page = await newTarget(base, address, timeoutMs);
  assert.deepEqual(opened, [url]);
  assert.deepEqual(page, {
    ...pageAt('new', `${url}#loaded`), webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/new`,
  });
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /phone:chrome.*500, Could not create a page/);
});

test('when upstream /json/new fails, the page is first asked for through the connection to the browser', async (t) => {
  const chrome = await sharedChrome(t);
  if (!chrome) return;
  const { port: phone, opened } = await browserOfPhone(t, chrome.base, []);
  const { base, port, lines } = await start(t, addressOf(phone), { openUrl: async () => assert.fail('a detour') });
  const address = html('<title>through the browser</title>');
  const page = await newTarget(base, address, timeoutMs);
  cleanUp(t, () => closeTarget(chrome.base, page.id, timeoutMs));
  assert.deepEqual(opened, [page.id]);
  assert.equal(page.webSocketDebuggerUrl, `ws://127.0.0.1:${port}/devtools/page/${page.id}`);
  const client = await attach(t, page.webSocketDebuggerUrl);
  const expression = 'location.href';
  const { result } = await client.send<{ result: { value: string } }>('Runtime.evaluate', { expression });
  assert.equal(result.value, address);
  assert.deepEqual(lines, []);
});

test('a browser that opens a page neither way leaves it to the device, with both reasons in the log', async (t) => {
  const chrome = await sharedChrome(t);
  if (!chrome) return;
  const { port: phone } = await browserOfPhone(t, chrome.base, [], { refuses: true });
  let asked = 0;
  const { port, lines } = await start(t, addressOf(phone), { openUrl: async () => { asked++; }, searchTimeoutMs: 300 });
  assert.equal((await send(port, '/json/new?about:blank')).status, 500);
  assert.equal(asked, 1);
  assert.match(lines.join(), /500, Could not create new page\.; Target\.createTarget: Could not create a Tab/);
});

test('without a new page, a tab that already had this address is returned, or else the upstream error', async (t) => {
  const address = 'http://localhost:4780/';
  const openWith = async (pages: CdpTargetInfo[], options: Options) => {
    const { port, lines } = await start(t, await stubbornBrowser(t, address, pages), options);
    return { ...await send(port, `/json/new?${encodeURIComponent(address)}`), lines };
  };
  const openUrl = async () => {};
  const other = pageAt('other', 'about:blank');
  const [reused, ...failed] = await Promise.all([
    openWith([other, pageAt('old', address)], { id: 'A:chrome', openUrl }),
    openWith([other], { id: 'B:chrome', openUrl }),
    openWith([other], { id: 'C:chrome' }),
  ]);
  assert.equal(reused.status, 200);
  assert.equal((JSON.parse(reused.body) as CdpTargetInfo).id, 'old');
  assert.equal(reused.lines.length, 1);
  assert.match(reused.lines[0]!, /may have been open before/);
  for (const { status, headers, body } of failed) {
    assert.equal(status, 500);
    assert.equal(headers['content-type'], 'text/html');
    assert.equal(body, 'Could not create a page with PUT');
  }
});

test('the log has no secret of an address that nothing could open, however it is written', async (t) => {
  for (const address of [
    'https://user:SECRET@bank.example/a?token=SECRET#SECRET', 'https://bank.example/?q=two words&token=SECRET',
    'https:user:SECRET@bank.example/a?token=SECRET', 'HTTPS:\\\\user:SECRET@bank.example\\a?token=SECRET',
  ]) {
    const { port, lines } = await start(t, await stubbornBrowser(t, address, []), {
      openUrl: async (asked) => { throw new Error(`the phone did not open ${asked}: no activity`); },
    });
    assert.equal((await send(port, `/json/new?${encodeURIComponent(address)}`)).status, 500);
    assert.match(lines.join('\n'), /the phone did not open https:\/\/bank\.example\/a?/);
    assert.doesNotMatch(lines.join('\n'), /SECRET/);
  }
});

test('a tab that was there when the browser started is not taken for the new one', async (t) => {
  const address = 'http://localhost:4780/';
  // Until the device opens the address, nobody can tell which tabs the browser already has.
  const openWith = async (id: string, found: CdpTargetInfo[], later: CdpTargetInfo[], starts = true) => {
    const pages = [...found];
    let isRunning = false;
    const browser = await stubbornBrowser(t, address, pages, () => isRunning);
    const { port, lines } = await start(t, browser, {
      id,
      openUrl: async () => {
        setTimeout(() => { isRunning = starts; }, 300);
        setTimeout(() => pages.push(...later), 800);
      },
    });
    const { status, body } = await send(port, `/json/new?${encodeURIComponent(address)}`);
    assert.equal(lines.length, 1);
    return { status, id: status === 200 ? (JSON.parse(body) as CdpTargetInfo).id : undefined, line: lines[0]! };
  };
  const [old, other, opened] = [pageAt('old', address), pageAt('other', 'about:blank'), pageAt('new', address)];
  const [restored, first, alone, unreadable] = await Promise.all([
    openWith('A:chrome', [old], [opened]), openWith('B:chrome', [other], [opened]), openWith('C:chrome', [old], []),
    openWith('D:chrome', [old], [opened], false),
  ]);
  for (const { status, id, line } of [restored, first]) {
    assert.deepEqual([status, id], [200, 'new']);
    assert.doesNotMatch(line, /before/);
  }
  assert.deepEqual([alone.status, alone.id], [200, 'old']);
  assert.match(alone.line, /may have been open before/);
  assert.equal(unreadable.status, 500);
  assert.match(unreadable.line, /\/json\/list failed.*which also opens the browser of the phone/);
});

test('pages asked for at once on the same target are opened one after the other', async (t) => {
  const address = 'http://localhost:4780/';
  const pages: CdpTargetInfo[] = [];
  let count = 0;
  const { handle, base } = await start(t, await stubbornBrowser(t, address, pages), {
    openUrl: async () => {
      const page = pageAt(`tab-${++count}`, address);
      setTimeout(() => pages.unshift(page), 300);
    },
  });
  const open = async () => (await newTarget(base, address, timeoutMs)).id;
  // A command of the service has a handle of its own.
  const opening = openOnDevice({ ...handle }, address).then(({ page }) => page?.id);
  assert.deepEqual((await Promise.all([open(), open(), opening])).sort(), ['tab-1', 'tab-2', 'tab-3']);
});

test('a page is not opened for a client that left before its turn', async (t) => {
  const address = 'http://localhost:4780/';
  const opened: string[] = [];
  let finish = () => {};
  const { port, lines } = await start(t, await stubbornBrowser(t, address, []), {
    openUrl: async () => {
      opened.push('one');
      await new Promise<void>((resolve) => { finish = resolve; });
      throw new Error('the phone is busy');
    },
  });
  const request = () => {
    const client = plug(t, port);
    client.write(`PUT /json/new?${encodeURIComponent(address)} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`);
    return client;
  };
  request();
  await until(() => opened.length === 1, 'the first page is being opened');
  const second = request();
  await sleep(200);
  second.destroy();
  await sleep(100);
  finish();
  await until(() => lines.length === 2, 'both requests have ended');
  assert.deepEqual(opened, ['one']);
  assert.match(lines[1]!, /client has left/);
});

test('a page that changes its own address is not taken for the one opened after it', async (t) => {
  const address = 'http://localhost:4780/';
  const first = pageAt('first', address);
  const pages = [first];
  const { base } = await start(t, await stubbornBrowser(t, address, pages), {
    openUrl: async () => {
      first.url = `${address}#home`;
      setTimeout(() => pages.push(pageAt('second', address)), 600);
    },
  });
  assert.equal((await newTarget(base, address, timeoutMs)).id, 'second');
});

test('a page at the exact address comes before those whose address only starts like it', async (t) => {
  const address = 'http://localhost:4780/';
  const [longer, exact] = [pageAt('longer', `${address}other.html`), pageAt('exact', address)];
  const openWith = async (pages: CdpTargetInfo[], openUrl: () => void) => {
    const options: Options = { openUrl: async () => openUrl(), searchTimeoutMs: 1000 };
    const { base, lines } = await start(t, await stubbornBrowser(t, address, pages), options);
    return { id: (await newTarget(base, address, timeoutMs)).id, line: lines[0]! };
  };
  const opened: CdpTargetInfo[] = [];
  const both = await openWith(opened, () => opened.push(longer, exact));
  assert.deepEqual([both.id, /before/.test(both.line)], ['exact', false]);
  const known = await openWith([longer, exact], () => {});
  assert.deepEqual([known.id, /before/.test(known.line)], ['exact', true]);

  const reused = pageAt('reused', `${address}other.html`);
  const again = await openWith([reused], () => { reused.url = address; });
  assert.deepEqual([again.id, /before/.test(again.line)], ['reused', false]);
});

test('a page that never appears is not waited for after the time allowed', async (t) => {
  const address = 'http://localhost:4780/';
  const browser = await stubbornBrowser(t, address, []);
  const { port, lines } = await start(t, browser, { openUrl: async () => {}, searchTimeoutMs: 600 });
  const startedAt = performance.now();
  assert.equal((await send(port, `/json/new?${encodeURIComponent(address)}`)).status, 500);
  const elapsed = performance.now() - startedAt;
  assert.ok(elapsed > 550 && elapsed < 4500, `${elapsed} ms`);
  assert.match(lines[0]!, /did not appear/);
});

test('a phone out of reach gives an answer that says what to do', async (t) => {
  const { port, lines } = await start(t, async () => {
    throw new ToolError('device_offline', 'The phone is no longer connected', { hint: 'Plug it in.' });
  });
  for (const path of ['/json/version', '/json/new?about:blank']) {
    const { status, body } = await send(port, path);
    assert.equal(status, 502, path);
    assert.match(body, /no longer connected.*Plug it in\./, path);
  }
  const { status, body } = await handshake(t, port, '/devtools/page/AB');
  assert.equal(status, 502);
  assert.match(body, /no longer connected.*Plug it in\./);
  // Most WebSocket clients do not show the body of a refusal.
  assert.match(lines.at(-1) ?? '', /phone:chrome.*\/devtools\/page\/AB.*no longer connected/);
});

test('a browser out of reach gives an answer that says to open it', async (t) => {
  // adb accepts the connections to a browser that is closed, then ends them.
  const closed = await listen(t, createServer((socket) => socket.on('error', () => {}).destroy()));
  for (const browser of ['http://127.0.0.1:1', closed]) {
    const { port, lines } = await start(t, browser);
    for (const { status, body } of [await send(port, '/json'), await handshake(t, port, '/devtools/page/AB')]) {
      assert.equal(status, 502);
      assert.match(body, /which also opens the browser of the phone/);
    }
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /\/devtools\/page\/AB.*which also opens the browser of the phone/);
  }
});

test('a browser that accepts a connection and stays silent gives a 504 once its time is up', async (t) => {
  let left = 0;
  const silent = await listen(t, createServer((socket) => {
    socket.on('error', () => {}).on('close', () => left++).resume();
  }));
  const { port, lines } = await start(t, silent, { answerTimeoutMs: 300 });
  for (const { status, body } of [await send(port, '/json'), await handshake(t, port, '/devtools/page/AB')]) {
    assert.equal(status, 504);
    assert.match(body, /did not finish within 300 ms/);
  }
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /\/devtools\/page\/AB.*504/);
  await until(() => left === 2, 'both connections to the browser are closed');
});

test('each request and each connection looks for the browser again', async (t) => {
  const names = ['one', 'two'];
  const overHttp = await Promise.all(names.map((name) => serve(t, { '/json/version': `{"Browser":"${name}"}` })));
  const overWebSocket = await Promise.all(names.map((name) => fakeBrowser(t, (socket) => socket.send(name))));
  let browser = '';
  const { base, port } = await start(t, async () => browser);
  for (const [i, name] of names.entries()) {
    browser = overHttp[i]!;
    assert.equal((await getVersion(base, timeoutMs)).Browser, name);

    browser = addressOf(overWebSocket[i]!);
    const socket = new WebSocket(`ws://127.0.0.1:${port}/devtools/browser`);
    cleanUp(t, () => socket.terminate());
    // This browser speaks as soon as it accepts the connection.
    const [greeting] = await withTimeout(once(socket, 'message'), timeoutMs, 'the greeting');
    assert.equal(String(greeting), name);
  }
});

test('the browser checks the path of a connection, and its refusal is given as it is', async (t) => {
  const chrome = await sharedChrome(t);
  if (!chrome) return;
  const { base, port } = await start(t, chrome.base);
  const { webSocketDebuggerUrl = '' } = await getVersion(base, timeoutMs);
  const browser = await attach(t, webSocketDebuggerUrl);
  assert.match((await browser.send<{ product: string }>('Browser.getVersion')).product, /Chrome|Edg/);

  for (const path of ['/devtools/browser/00000000-0000-0000-0000-000000000000', '/devtools/page/unknown']) {
    const expected = await handshake(t, chrome.port, path);
    assert.notEqual(expected.status, 101);
    const { status, body } = await handshake(t, port, path);
    assert.deepEqual([status, body], [expected.status, expected.body], path);
  }
  assert.equal((await handshake(t, port, '/json/version')).status, 404);
  for (const path of ['/', '/devtools/page/unknown', '/jsonp', '//127.0.0.1/json', `http://127.0.0.1:${port}/json`]) {
    assert.equal((await send(port, path)).status, 404, path);
  }
});

test('a request that may come from a web page is refused before it reaches the browser', async (t) => {
  let reached = 0;
  const { port } = await start(t, async () => {
    reached++;
    throw new Error('no browser');
  });
  const hosts = [
    'attacker.example', `attacker.example:${port}`, `localhost.attacker.example:${port}`, '127.0.0.1', 'localhost',
    `127.0.0.1:${port + 1}`, `127.0.0.2:${port}`, `[::1]:${port}`,
  ];
  const origins = [
    'http://attacker.example', `http://127.0.0.1:${port}`, `http://localhost:${port}`, 'null', 'https://devtools://x',
    'chrome-extension://abc',
  ];
  for (const headers of [
    ...hosts.map((host) => ({ host })),
    ...origins.map((origin) => ({ origin })),
    ...['cross-site', 'same-site', 'same-origin, cross-site'].map((site) => ({ 'sec-fetch-site': site })),
    { origin: 'devtools://devtools', 'sec-fetch-site': 'cross-site' },
    { origin: 'devtools://devtools', host: 'attacker.example' },
  ] as Record<string, string>[]) {
    const sent = JSON.stringify(headers);
    for (const [method, path] of [['GET', '/json/version'], ['PUT', '/json/new?about:blank'], ['OPTIONS', '/json']]) {
      const { status, body } = await send(port, path!, method, headers);
      assert.equal(status, 403, `${method} ${path} with ${sent}`);
      assert.match(body, /Host|Origin|Sec-Fetch-Site/);
    }
    assert.equal((await handshake(t, port, '/devtools/browser/AB', headers)).status, 403, `WebSocket with ${sent}`);
  }
  assert.equal(reached, 0);

  const accepted: Record<string, string>[] = [
    {}, { host: `localhost:${port}` }, { host: `LOCALHOST:${port}` }, { origin: 'devtools://devtools' },
    { 'sec-fetch-site': 'none' }, { 'sec-fetch-site': 'same-origin' },
  ];
  for (const headers of accepted) {
    const sent = JSON.stringify(headers);
    assert.equal((await send(port, '/json/version', 'GET', headers)).status, 502, sent);
    assert.equal((await handshake(t, port, '/devtools/browser/AB', headers)).status, 502, sent);
  }
  assert.equal(reached, 2 * accepted.length);
});

test('refused requests cannot fill the log', async (t) => {
  let ahead = 0;
  const { now } = performance;
  t.mock.method(performance, 'now', () => now.call(performance) + ahead);
  const { port, lines } = await start(t, 'http://127.0.0.1:1');
  const attack = async (count: number, headers: Record<string, string> = { origin: 'http://attacker.example' }) => {
    for (let i = 0; i < count; i++) {
      assert.equal((await handshake(t, port, `/${i}${'A'.repeat(100_000)}`, headers)).status, 403);
    }
  };
  await attack(5);
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /^phone:chrome: a connection to \/0A{100,} was refused with status 403: .*Origin/);
  await attack(2, { host: 'attacker.example' });
  assert.equal(lines.length, 2);
  assert.match(lines[1]!, /Host/);

  ahead = 60_000;
  await attack(1);
  assert.deepEqual(lines.slice(2, 4).map((line) => /refused (\d) more times with status 403: .*(Origin|Host)/.exec(line)
    ?.slice(1)), [['4', 'Origin'], ['1', 'Host']]);
  assert.equal(lines.length, 5);
  assert.ok(lines.every((line) => line.length < 600));
});

test('a request that cannot be read is refused with the reason', async (t) => {
  let reached = 0;
  const { port, lines } = await start(t, async () => {
    reached++;
    throw new Error('no browser');
  });
  const host = `Host: 127.0.0.1:${port}\r\n`;
  const answerTo = async (request: string) => {
    const socket = plug(t, port);
    socket.write(request);
    return withTimeout(text(socket), timeoutMs, request.slice(0, 50));
  };
  const advice = /encodeURIComponent/;
  for (const address of [
    'http://localhost:4780/été.html', 'http://localhost:4780/my page.html',
    // Refused before the end of it has arrived.
    `data:text/html,é${'x'.repeat(5_000_000)}`,
  ]) {
    const answer = await answerTo(`PUT /json/new?${address} HTTP/1.1\r\n${host}\r\n`);
    assert.match(answer, /^HTTP\/1\.1 400 Bad Request\r\n/, address.slice(0, 50));
    assert.match(answer, advice);
  }
  // The log has each reason once.
  assert.ok(lines.length > 0 && lines.length < 3, lines.join('\n'));
  for (const line of lines.splice(0)) assert.match(line, /phone:chrome.*status 400.*encodeURIComponent/);
  for (const [request, status] of [
    [`GET /json HTTP/1.1\r\nHost : 127.0.0.1:${port}\r\n\r\n`, 400],
    [`GET /json HTTP/1.1\r\n${host}Content-Length: 1\r\nTransfer-Encoding: chunked\r\n\r\n`, 400],
    // What a client says first when it is told to use https.
    ['\x16\x03\x01\x02\0', 400],
    [`GET /json HTTP/1.1\r\n${host}X-Large: ${'x'.repeat(1_100_000)}\r\n\r\n`, 431],
  ] as const) {
    const answer = await answerTo(request);
    assert.match(answer, new RegExp(`^HTTP/1\\.1 ${status} .*\r\n\r\n.*cannot be read: .`, 's'), request.slice(0, 80));
    assert.doesNotMatch(answer, advice);
    assert.match(lines.pop() ?? '', new RegExp(`status ${status}`));
  }

  const leaving = plug(t, port);
  leaving.write('GET /json');
  await sleep(50);
  leaving.resetAndDestroy();
  await sleep(50);
  assert.deepEqual([reached, lines], [0, []]);
  assert.equal((await send(port, '/json')).status, 502);
});

test('a connection on which nothing is asked is closed without a word in the log', async (t) => {
  const { port, lines } = await start(t, 'http://127.0.0.1:1', { requestTimeoutMs: 200 });
  const [silent, slow] = [plug(t, port), plug(t, port)];
  slow.write('GET /json HTTP/1.1\r\n');
  assert.equal(await withTimeout(text(silent), timeoutMs, 'the end of the connection'), '');
  assert.match(await withTimeout(text(slow), timeoutMs, 'the answer'), /^HTTP\/1\.1 408 /);
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /status 408/);
});

test('a web page open on this PC cannot use the gateway', async (t) => {
  const page = await realPage(t);
  if (!page) return;
  let reached = 0;
  const { port } = await start(t, async () => {
    reached++;
    return page.chrome.base;
  });
  await page.page.navigate(`${await serve(t, { '/': '<title>attacker</title><body>' })}/`, { timeoutMs });
  const attempts = await page.valueOf(`(() => {
    const open = (name) => 'http://127.0.0.1:${port}/json/new?about:blank%23' + name;
    const load = (tag) => new Promise((done) => {
      const element = document.createElement(tag);
      element.onload = element.onerror = () => done(tag);
      element.src = open(tag);
      document.body.append(element);
    });
    return Promise.all([
      fetch(open('get'), { mode: 'no-cors' }).then(({ type }) => type, () => 'failed'),
      fetch(open('put'), { method: 'PUT' }).then(() => 'answered', () => 'failed'),
      load('img'), load('iframe'), load('script'),
      new Promise((done) => {
        const socket = new WebSocket('ws://127.0.0.1:${port}${page.path}');
        socket.onopen = () => done('connected');
        socket.onerror = () => done('refused');
      }),
    ]);
  })()`);
  assert.deepEqual(attempts, ['opaque', 'failed', 'img', 'iframe', 'script', 'refused']);
  assert.equal(reached, 0);
});

test('the phone is woken before a message that follows more than 10 s of silence', async (t) => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const events: string[] = [];
  const browser = await fakeBrowser(t, (socket) => socket.on('message', (data) => events.push(String(data))));
  const { port } = await start(t, addressOf(browser), {
    wake: async () => {
      await sleep(50);
      events.push('wake');
    },
  });
  const { socket } = await handshake(t, port, '/devtools/browser');
  const say = async (messages: string[], expected: string[]) => {
    events.length = 0;
    for (const message of messages) socket.send(message);
    await until(() => events.length >= expected.length, `${expected}, only ${events}`);
    assert.deepEqual(events, expected);
  };

  // Nobody knows what the phone did before this connection.
  await say(['a', 'b'], ['wake', 'a', 'b']);
  now += 10_000;
  await say(['c'], ['c']);
  now += 10_001;
  // The first message does not reach the phone: the next one must still wake it.
  await say([metricsMessage(), 'd', 'e'], ['wake', 'd', 'e']);
  now += 1;
  await say(['f'], ['f']);
});

test('a phone that cannot be woken still receives the message', async (t) => {
  const browser = await fakeBrowser(t, (socket) => socket.on('message', (data) => socket.send(String(data))));
  const { port, lines } = await start(t, addressOf(browser), { wake: async () => { throw new Error('adb is busy'); } });
  const { socket } = await handshake(t, port, '/devtools/browser');
  socket.send('hello');
  const [answer] = await withTimeout(once(socket, 'message'), timeoutMs, 'the answer');
  assert.equal(String(answer), 'hello');
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /phone:chrome.*adb is busy/);
});

test('upstream closing closes the client with code 1011', async (t) => {
  for (const leave of [(socket: WebSocket) => socket.close(1000), (socket: WebSocket) => socket.terminate()]) {
    const browser = await fakeBrowser(t, (socket) => socket.on('message', () => {
      socket.send('last words', () => leave(socket));
    }));
    const { port } = await start(t, addressOf(browser));
    const { socket } = await handshake(t, port, '/devtools/browser');
    const received: string[] = [];
    socket.on('message', (data) => received.push(String(data)));
    socket.send('leave');
    const [code] = await withTimeout(once(socket, 'close'), timeoutMs, 'closing');
    assert.equal(code, 1011);
    assert.deepEqual(received, ['last words']);
  }
});

test('a page that is closed closes its clients with code 1011', async (t) => {
  const page = await realPage(t);
  if (!page) return;
  const client = await page.through((await start(t, page.chrome.base)).port);
  await page.closeTab();
  assert.equal((await withTimeout(client.closed, timeoutMs, 'closing')).code, 1011);
});

test('what a client says just before it leaves still reaches the browser', async (t) => {
  const events: string[] = [];
  const browser = await fakeBrowser(t, (socket) => {
    socket.on('message', (data) => events.push(String(data)));
    socket.on('close', () => events.push('closed'));
  });
  const { port } = await start(t, addressOf(browser), { wake: () => sleep(200) });
  const { socket } = await handshake(t, port, '/devtools/browser');
  for (const message of ['a', 'b']) socket.send(message);
  socket.close();
  await until(() => events.includes('closed'), 'the browser sees the client leave');
  assert.deepEqual(events, ['a', 'b', 'closed']);
});

test('a client that leaves before the browser is found leaves no connection behind', async (t) => {
  for (const raw of [false, true]) {
    const events: string[] = [];
    const follow = (connection: Socket | WebSocket) => {
      events.push('connected');
      connection.on('error', () => {}).on('close', () => events.push('closed'));
    };
    const browser = raw
      ? await listen(t, createServer((socket) => follow(socket.resume())))
      : addressOf(await fakeBrowser(t, follow));
    let give: ((base: string) => void) | undefined;
    const { port } = await start(t, () => new Promise((resolve) => { give = resolve; }), { raw });
    const client = new WebSocket(`ws://127.0.0.1:${port}/devtools/browser`);
    client.on('error', () => {});
    await until(() => give !== undefined, 'the gateway looks for the browser');
    client.terminate();
    await sleep(50);
    give?.(browser);
    await until(() => events.includes('closed'), 'the connection to the browser is closed');
    assert.deepEqual(events, ['connected', 'closed']);
  }
});

test('a client that breaks its connection before the browser is found does no harm', async (t) => {
  for (const raw of [false, true]) {
    let giveUp: (() => void) | undefined;
    const { port, lines } = await start(t, () => new Promise((_, reject) => {
      giveUp = () => reject(new Error('no browser'));
    }), { raw });
    const client = plug(t, port);
    client.write(`GET /devtools/browser HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n`
      + 'Connection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
    await until(() => giveUp !== undefined, 'the gateway looks for the browser');
    client.resetAndDestroy();
    await sleep(100);
    giveUp?.();
    assert.equal(await connects('127.0.0.1', port), true);
    if (!raw) assert.deepEqual(lines, [], 'nobody is there to be refused');
  }
});

test('a 16 MB evaluate result passes through', async (t) => {
  const page = await realPage(t);
  if (!page) return;
  const client = await page.through((await start(t, page.chrome.base)).port);
  const { result } = await client.send<{ result: { value: string } }>('Runtime.evaluate', {
    expression: '"0123456789abcdef".repeat(1_000_000)', returnByValue: true,
  });
  assert.ok(result.value === '0123456789abcdef'.repeat(1_000_000), `${result.value.length} characters`);
});

const MEBIBYTE = 1024 * 1024;

/** Sends messages of 1 MiB, each one once the one before it has left, and tells how many have left so far. */
function pour(socket: WebSocket, count: number) {
  const poured = { count: 0 };
  void (async () => {
    for (; poured.count < count; poured.count++) {
      const message = Buffer.alloc(MEBIBYTE, poured.count);
      await new Promise<void>((resolve, reject) => {
        socket.send(message, (e) => (e ? reject(e) : resolve()));
      });
    }
  })().catch(() => {});
  return poured;
}

/** Waits until no more messages leave. */
async function stall(poured: { count: number }): Promise<number> {
  for (;;) {
    const { count } = poured;
    await sleep(500);
    if (count > 0 && poured.count === count) return count;
  }
}

/** Gives the first byte of each message, which is its number. */
function collect(socket: WebSocket): number[] {
  const received: number[] = [];
  socket.on('message', (data: Buffer) => received.push(data[0]!));
  return received;
}

const COUNT = 100;
const IN_ORDER = Array.from({ length: COUNT }, (_, i) => i);

test('a client that stops reading holds the browser back instead of filling the memory', async (t) => {
  let poured: { count: number } | undefined;
  const browser = await fakeBrowser(t, (socket) => { poured = pour(socket, COUNT); });
  const { port } = await start(t, addressOf(browser));
  const { socket } = await handshake(t, port, '/devtools/browser');
  socket.pause();
  const received = collect(socket);
  const count = await stall(poured!);
  assert.ok(count < COUNT / 2, `${count} MiB have left the browser`);

  socket.resume();
  await until(() => received.length === COUNT, 'every message arrives');
  assert.deepEqual(received, IN_ORDER);
});

test('a phone that takes no messages, or is being woken, holds the client back', async (t) => {
  for (const reads of [false, true]) {
    let browser: WebSocket | undefined;
    let received: number[] = [];
    const browserPort = await fakeBrowser(t, (socket) => {
      browser = socket;
      received = collect(socket);
      if (!reads) socket.pause();
    });
    let finishWaking = () => {};
    const wake = () => (reads ? new Promise<void>((resolve) => { finishWaking = resolve; }) : Promise.resolve());
    const { port } = await start(t, addressOf(browserPort), { wake });
    const { socket } = await handshake(t, port, '/devtools/browser');
    const count = await stall(pour(socket, COUNT));
    assert.ok(count < COUNT / 2, `${count} MiB have left the client`);

    finishWaking();
    browser!.resume();
    await until(() => received.length === COUNT, 'every message arrives');
    assert.deepEqual(received, IN_ORDER);
  }
});

test('when one side leaves while the other is held back, both connections end', async (t) => {
  const browsers: { socket: WebSocket; poured: { count: number }; hasLeft: boolean }[] = [];
  const browser = await fakeBrowser(t, (socket) => {
    const known = { socket, poured: pour(socket, COUNT), hasLeft: false };
    browsers.push(known);
    socket.pause();
    socket.on('close', () => { known.hasLeft = true; });
  });
  const { port } = await start(t, addressOf(browser));
  const stuck = async () => {
    const { socket } = await handshake(t, port, '/devtools/browser');
    socket.pause();
    const known = browsers.at(-1)!;
    await Promise.all([stall(known.poured), stall(pour(socket, COUNT))]);
    return { client: socket, browser: known };
  };

  const first = await stuck();
  first.browser.socket.resume();
  first.client.terminate();
  await until(() => first.browser.hasLeft, 'the browser sees the client leave');

  const second = await stuck();
  const closed = once(second.client, 'close');
  second.client.resume();
  second.browser.socket.terminate();
  assert.equal((await withTimeout(closed, timeoutMs, 'closing'))[0], 1011);
});

/** The connections that a gateway accepts from now on, seen from its side. */
function acceptedOn(t: TestContext, port: number): Socket[] {
  const accepted: Socket[] = [];
  const note = (message: unknown) => {
    const { socket } = message as { socket: Socket };
    if (socket.localPort === port) accepted.push(socket);
  };
  subscribe('net.server.socket', note);
  cleanUp(t, () => unsubscribe('net.server.socket', note));
  return accepted;
}

test('a client that leaves while it is held back is noticed, and one that waits is not disturbed', async (t) => {
  const browsers: WebSocket[] = [];
  const browser = await fakeBrowser(t, (socket) => {
    socket.pause();
    browsers.push(socket);
  });
  const { port } = await start(t, addressOf(browser));
  const accepted = acceptedOn(t, port);
  const { socket: patient } = await handshake(t, port, '/devtools/browser');
  const { socket: leaving } = await handshake(t, port, '/devtools/browser');
  const received = collect(browsers[0]!);
  await Promise.all([patient, leaving].map((socket) => stall(pour(socket, COUNT))));
  leaving.terminate();
  await until(() => accepted[1]!.destroyed, 'the gateway sees the client leave');
  assert.equal(accepted[0]!.destroyed, false);
  browsers[0]!.resume();
  await until(() => received.length === COUNT, 'every message arrives');
  assert.deepEqual(received, IN_ORDER);
});

test('messages without any content also hold their client back', async (t) => {
  let count = 0;
  const browser = await fakeBrowser(t, (socket) => socket.on('message', () => count++));
  let finishWaking = () => {};
  const wake = () => new Promise<void>((resolve) => { finishWaking = resolve; });
  const { port } = await start(t, addressOf(browser), { wake });
  const accepted = acceptedOn(t, port);
  const { socket } = await handshake(t, port, '/devtools/browser');
  const total = 20_000;
  for (let i = 0; i < total; i++) socket.send('');
  await until(() => accepted[0]!.isPaused(), 'the gateway stops reading');
  finishWaking();
  await until(() => count === total, 'every message arrives');
});

test('a message of 256 MiB passes both ways, and binary ones stay binary', async (t) => {
  const browser = await fakeBrowser(t, (socket) => {
    socket.on('message', (data, binary) => socket.send(data, { binary }));
  });
  const { port } = await start(t, addressOf(browser));
  const { socket } = await handshake(t, port, '/devtools/browser');
  for (const [size, binary] of [[MAX_PAYLOAD, false], [1000, true]] as const) {
    const sent = Buffer.alloc(size, 'cdphone ');
    socket.send(sent, { binary });
    const [data, isBinary] = await withTimeout(once(socket, 'message'), 60_000, 'the echo') as [Buffer, boolean];
    assert.equal(isBinary, binary);
    assert.ok(sent.equals(data));
  }
});

test('listens on 127.0.0.1 only', async (t) => {
  for (const raw of [false, true]) {
    const { port } = await start(t, 'http://127.0.0.1:1', { raw });
    assert.equal(await connects('127.0.0.1', port), true);
    for (const host of ['127.0.0.2', '::1']) assert.equal(await connects(host, port), false, host);
  }
});

test('busy port → port_in_use', async (t) => {
  // Windows would let the gateway have this port too.
  const port = Number(new URL(await listen(t, createServer(), '0.0.0.0')).port);
  for (const raw of [false, true]) {
    const started = start(t, 'http://127.0.0.1:1', { raw, port });
    await assert.rejects(started, failsWith('port_in_use', new RegExp(`${port}`)));
  }
});

test('close ends every connection, frees the port, and can be called twice', async (t) => {
  let left = 0;
  const browser = addressOf(await fakeBrowser(t, (socket) => socket.on('close', () => left++)));
  const silent = await listen(t, createServer((socket) => socket.on('error', () => {}).resume()));
  let base = browser;
  const { gateway, port } = await start(t, async () => base);

  const { socket } = await handshake(t, port, '/devtools/browser');
  const closed = once(socket, 'close');
  const { socket: frozen } = await handshake(t, port, '/devtools/browser');
  frozen.pause();
  base = silent;
  const pending = [send(port, '/json/version'), handshake(t, port, '/devtools/browser')].map((request) => (
    assert.rejects(request)
  ));
  await sleep(100);

  await withTimeout(Promise.all([gateway.close(), gateway.close()]), 3000, 'close');
  assert.equal((await closed)[0], 1001);
  await Promise.all(pending);
  await until(() => left === 2, 'both connections to the browser are closed');
  assert.equal(await isTaken(port), false);
  assert.equal((await start(t, browser, { port })).port, port);
});

function plug(t: TestContext, port: number): Socket {
  const socket = connect({ host: '127.0.0.1', port });
  cleanUp(t, () => socket.destroy());
  return socket.on('error', () => {});
}

test('a page behind another application is brought to the front, unseen by the client', hidesWindows, async (t) => {
  const real = await realPage(t);
  if (!real) return;
  const { chrome: { base }, path, valueOf } = real;
  let show = async () => {};
  let brought = 0;
  const { port, lines } = await start(t, base, { bringToFront: async () => {
    brought++;
    await show();
  } });
  const { webSocketDebuggerUrl = '' } = await getVersion(base, timeoutMs);
  const direct = await handshake(t, port, path);
  const throughBrowser = await handshake(t, port, new URL(webSocketDebuggerUrl).pathname);
  /** Sends a command as a script does, and gives all that comes until its answer. */
  const ask = async ({ socket }: typeof direct, message: object) => {
    const got: { id?: number; method?: string; result?: { sessionId?: string }; error?: object }[] = [];
    const answered = new Promise<void>((resolve) => socket.on('message', (data) => {
      got.push(JSON.parse(String(data)));
      if (got.at(-1)!.id === 7) resolve();
    }));
    socket.send(JSON.stringify({ id: 7, ...message }));
    await withTimeout(answered, timeoutMs, JSON.stringify(message));
    socket.removeAllListeners('message');
    return got;
  };
  const targetId = path.split('/').at(-1);
  const attachTo = { method: 'Target.attachToTarget', params: { targetId, flatten: true } };
  const { sessionId } = (await ask(throughBrowser, attachTo)).at(-1)!.result!;
  assert.ok(sessionId);

  const touch = (type: string) => ({
    method: 'Input.dispatchTouchEvent', params: { type, touchPoints: type === 'touchEnd' ? [] : [{ x: 5, y: 5 }] },
  });
  const shot = { method: 'Page.captureScreenshot', params: { format: 'png' } };
  const front = { method: 'Page.bringToFront' };
  for (const message of [shot, front, touch('touchStart'), touch('touchEnd')]) await ask(direct, message);
  assert.equal(brought, 0, 'the page is shown');

  for (const [client, more] of [[direct, {}], [throughBrowser, { sessionId }]] as const) {
    for (const message of [shot, front, touch('touchStart')]) {
      show = await hideWindow(t, base);
      brought = 0;
      const got = await ask(client, { ...message, ...more });
      assert.deepEqual([brought, await valueOf('document.visibilityState')], [1, 'visible'], message.method);
      // The question of the gateway is not that of the client.
      assert.deepEqual(got.map(({ id, error }) => [id, error]), [[7, undefined]]);
      await ask(client, { ...touch('touchEnd'), ...more });
    }
  }
  show = await hideWindow(t, base);
  brought = 0;
  const evaluation = { method: 'Runtime.evaluate', params: { expression: '"Page.captureScreenshot"' } };
  for (const message of [evaluation, touch('touchMove')]) direct.socket.send(JSON.stringify({ id: 8, ...message }));
  await ask(direct, evaluation);
  assert.equal(brought, 0, 'this does without');
  assert.deepEqual(lines, []);
  await show();
});

test('a page that does not say whether it is shown is only waited for a moment', async (t) => {
  const received: { id: number; method: string }[] = [];
  let answerLate = () => {};
  const browser = await fakeBrowser(t, (socket) => socket.on('message', (data) => {
    const message = JSON.parse(String(data)) as { id: number; method: string };
    received.push(message);
    if (message.id > 0) socket.send(JSON.stringify({ id: message.id, result: {} }));
    else answerLate = () => socket.send(JSON.stringify({ id: message.id, result: { result: { value: 'hidden' } } }));
  }));
  const bringToFront = async () => assert.fail('nothing says it is hidden');
  const { port } = await start(t, addressOf(browser), { bringToFront });
  const { socket } = await handshake(t, port, '/devtools/page/A');
  const got: string[] = [];
  socket.on('message', (data) => got.push(String(data)));
  const startedAt = Date.now();
  for (const [i, method] of ['Page.captureScreenshot', 'Page.enable'].entries()) {
    socket.send(JSON.stringify({ id: i + 1, method }));
  }
  await until(() => got.length === 2, 'the answers of the page');
  assert.ok(Date.now() - startedAt < 3000);
  // In the order of the client, which never sees the late answer.
  assert.deepEqual(received.map(({ method }) => method), ['Runtime.evaluate', 'Page.captureScreenshot', 'Page.enable']);
  answerLate();
  socket.send(JSON.stringify({ id: 3, method: 'Page.enable' }));
  await until(() => got.length === 3, 'the last answer');
  assert.deepEqual(got.map((text) => (JSON.parse(text) as { id: number }).id), [1, 2, 3]);
});

test('raw: every byte passes unchanged, in both directions', async (t) => {
  // Sends everything back, but only once the client has finished.
  const echo = createServer({ allowHalfOpen: true }, (socket) => {
    const received: Buffer[] = [];
    socket.on('data', (data) => received.push(data)).on('end', () => socket.end(Buffer.concat(received)));
  });
  const { port } = await start(t, await listen(t, echo), { raw: true });
  const bytes = randomBytes(5_000_000);
  const answer = buffer(plug(t, port).end(bytes));
  assert.ok(bytes.equals(await withTimeout(answer, timeoutMs, 'the echo')));
});

test('raw: the browser receives the messages that the gateway would otherwise keep', async (t) => {
  const page = await realPage(t);
  if (!page) return;
  const { base, port, lines } = await start(t, page.chrome.base, { raw: true, metricsOverride: 'ignore' });
  assert.equal(new URL((await getVersion(base, timeoutMs)).webSocketDebuggerUrl ?? '').port, String(port));
  const client = await page.through(port);
  await client.send('Emulation.setDeviceMetricsOverride', metrics);
  assert.equal(await page.valueOf('innerWidth'), metrics.width);
  // Chrome sees the headers of the client, and refuses the web pages by itself.
  assert.equal((await handshake(t, port, page.path, { origin: 'http://attacker.example' })).status, 403);
  assert.deepEqual(lines, []);
});

test('raw: when one side leaves, so does the other, and close ends both', async (t) => {
  const accepted: Socket[] = [];
  const browser = await listen(t, createServer((socket) => accepted.push(socket.on('error', () => {}).resume())));
  const { gateway, port } = await start(t, browser, { raw: true });
  const pair = async () => {
    const known = accepted.length;
    const client = plug(t, port).resume();
    await until(() => accepted.length > known, 'the connection');
    return [client, accepted.at(-1)!] as const;
  };
  const ends = (socket: Socket) => until(() => socket.closed, 'the end of the connection');

  const [left, followed] = await pair();
  left.destroy();
  await ends(followed);
  const [following, lost] = await pair();
  lost.resetAndDestroy();
  await ends(following);
  const last = await pair();
  await withTimeout(gateway.close(), 1000, 'close');
  await Promise.all(last.map(ends));
});

test('raw: without a browser to reach, the connection ends and the reason is logged', async (t) => {
  for (const [browser, reason] of [
    [async () => { throw new ToolError('device_offline', 'The phone is gone'); }, /phone:chrome.*The phone is gone/],
    ['http://127.0.0.1:1', /phone:chrome.*ECONNREFUSED.*which also opens the browser of the phone/],
  ] as const) {
    const { port, lines } = await start(t, browser, { raw: true });
    await withTimeout(once(plug(t, port).resume(), 'close'), timeoutMs, 'the end of the connection');
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, reason);
  }
});
