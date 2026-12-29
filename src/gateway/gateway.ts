import { once } from 'node:events';
import { createServer, STATUS_CODES, type IncomingMessage } from 'node:http';
import { connect, createServer as createTcpServer, type Server, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { text } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import WebSocket, { WebSocketServer, type RawData } from 'ws';
import { createTab } from '../cdp/browser.js';
import { MAX_PAYLOAD } from '../cdp/client.js';
import { ask, listTargets, type CdpTargetInfo, type HttpAnswer } from '../cdp/http.js';
import { DRAWS, VISIBILITY } from '../cdp/visibility.js';
import { Budget } from '../core/budget.js';
import { ToolError, toToolError, withTimeout } from '../core/errors.js';
import { forLog } from '../core/log.js';
import { listenOnLocalhost } from '../core/ports.js';
import { isOnScreen, showApp } from '../drivers/app.js';
import type { TargetHandle } from '../drivers/types.js';

/** What to do with a message that sets the size of the page, when the page is on a real screen. */
export type MetricsPolicy = 'ignore' | 'pass' | 'refuse';

export interface Gateway {
  port: number;
  /** Whether a program is connected at this moment. */
  readonly isInUse: boolean;
  close(): Promise<void>;
}

interface GatewayOptions {
  /** 0 lets the system choose a free port. */
  port: number;
  handle: TargetHandle;
  metricsOverride: MetricsPolicy;
  log: (line: string) => void;
  /** Passes every byte as it is, without any of the corrections made for phones. */
  raw?: boolean;
  /** The time allowed for the browser to accept a connection, or to answer a request. */
  answerTimeoutMs?: number;
  /** The time allowed for a page to appear once the device was told to open it. */
  searchTimeoutMs?: number;
  /** The time allowed for a client to send its request, once connected. By default, that of Node. */
  requestTimeoutMs?: number;
}

/** Where Chrome keeps the pages of its own DevTools. */
const DEVTOOLS = 'devtools://devtools/bundled';
const METRICS_METHOD = 'Emulation.setDeviceMetricsOverride';
const TEXT = 'text/plain; charset=utf-8';
// The limit of Chrome itself. The address of a new page can be a whole page, as a data: address.
const MAX_HEADERS = 1024 * 1024;
const ANSWER_LIMIT_MS = 10_000;
const SEARCH_LIMIT_MS = 5000;
const SEARCH_INTERVAL_MS = 200;
const CLOSE_LIMIT_MS = 1000;
/** How much of what one side says can wait for the other side to take it. A single message can be larger. */
const WAITING_LIMIT = 4 * 1024 * 1024;
/** What a message that waits takes in memory, besides its content. */
const MESSAGE_COST = 512;
const PRESENCE_CHECK_MS = 2000;
/** What only works on a page that is shown. */
const NEEDS_SHOWN = new RegExp('"(?:Page\\.(?:bringToFront|captureScreenshot|startScreencast)'
  + '|Input\\.(?:dispatch(?:Touch|Mouse)Event|emulateTouchFromMouseEvent|synthesize\\w+Gesture))"');
/** What shows a tab without a word to its page, which then says that it is visible wherever the browser is. */
const SHOWS_TAB = /"Target\.(?:activateTarget|createTarget)"/;
/** The types of the events that begin a gesture. The page is then shown for the next ones. */
const BEGINNINGS = [undefined, 'touchStart', 'mousePressed'];
/** Those that also do, unless a button is pressed: a click of Puppeteer or Playwright starts with a move. */
const HOVERS = ['mouseMoved', 'mouseWheel'];
/** Longer than any of these messages, which would take a while to look for in a long one. */
const SHORT_LENGTH = 10_000;
/** How long a page can take to say whether it is shown. */
const VISIBILITY_LIMIT_MS = 1000;
const SHOW_LIMIT_MS = 15_000;
/**
 * How long an answer of the phone is trusted. It takes about 200 ms, which a script that touches the page hundreds of
 * times must not lose each time. A phone that does not answer would make it lose seconds: it is left alone for longer.
 */
const IN_FRONT_MS = 2000;
const UNKNOWN_MS = 20_000;
/** How long a refusal is repeated without another try, and how often the phone is asked if the user has ended it. */
const REFUSED_MS = 5000;
const REFUSED_LOOK_MS = 500;
const GIVEN_UP = 'the connection ended while the browser was behind another application';
/** The questions of the gateway go from this number down, where no client goes. */
const FIRST_QUESTION = -1_000_000_000;
const REFUSAL_LOG_INTERVAL_MS = 60_000;
/** How much of what a client has sent, or of an answer, goes in the log. */
const LOG_LENGTH = 200;

/** An answer that is not the one hoped for. */
class Refusal extends Error {
  constructor(readonly answer: HttpAnswer) {
    super(answer.body);
  }
}

/**
 * Gives a browser a port of this computer that stays the same, where it answers like a Chrome started on this computer.
 */
export async function startGateway(opts: GatewayOptions): Promise<Gateway> {
  const webSockets = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD });
  const upstreams = new Set<WebSocket>();
  const server = opts.raw ? createPipe(opts) : createProxy(opts, webSockets, upstreams);
  const sockets = new Set<Socket>();
  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  const port = await listenOnLocalhost(server, opts.port);

  const close = async (): Promise<void> => {
    const closed = new Promise<void>((done) => { server.close(() => done()); });
    if (webSockets.clients.size > 0) {
      for (const client of webSockets.clients) client.close(1001, 'the gateway is closing');
      await withTimeout(closed, CLOSE_LIMIT_MS, 'Closing the connections').catch(() => {});
    }
    for (const socket of sockets) socket.destroy();
    for (const upstream of upstreams) upstream.terminate();
    await closed;
  };
  let closing: Promise<void> | undefined;
  return {
    port,
    // Without looking inside, a connection for one request cannot be told from the others.
    get isInUse() { return (opts.raw ? sockets : webSockets.clients).size > 0; },
    close: () => closing ??= close(),
  };
}

function createPipe({ handle, log }: GatewayOptions): Server {
  // Without noDelay, a small message can wait until the one before it is acknowledged.
  const options = { allowHalfOpen: true, noDelay: true };
  return createTcpServer(options, async (client) => {
    client.on('error', () => {});
    try {
      const { hostname: host, port } = new URL(await handle.cdpBase());
      const upstream = connect({ ...options, host, port: Number(port) });
      await once(upstream, 'connect').catch((e: unknown) => { throw outOfReach(e); });
      // Fails when one side breaks the connection. The other one is then disconnected too.
      await pipeline(client, upstream, client).catch(() => {});
    } catch (e) {
      client.destroy();
      log(`${handle.descriptor.id}: a connection could not reach the browser: ${explain(e)}`);
    }
  });
}

function createProxy(
  {
    handle, metricsOverride, log: write, answerTimeoutMs = ANSWER_LIMIT_MS, searchTimeoutMs, requestTimeoutMs,
  }: GatewayOptions,
  webSockets: WebSocketServer,
  upstreams: Set<WebSocket>,
): Server {
  const log = (line: string) => write(`${handle.descriptor.id}: ${line}`);
  const logRefusal = refusalLog(log);
  /** Until when the browser is taken to be in front of the other applications of the phone. */
  let inFrontUntil = -Infinity;
  /** Why it did not come there, until when this is the answer, and when the phone has last confirmed it. */
  let refusal: { reason: string; until: number; seenAt: number } | undefined;
  /** The phone is asked once for all the messages that wait for it, whatever their connection. */
  let phoneTurn: Promise<unknown> = Promise.resolve();

  const server = createServer({
    maxHeaderSize: MAX_HEADERS,
    headersTimeout: requestTimeoutMs,
    connectionsCheckingInterval: requestTimeoutMs,
  }, async (req, res) => {
    const { status, type, body } = await answer(req).catch(toAnswer);
    res.writeHead(status, { 'content-type': type, 'content-length': Buffer.byteLength(body) }).end(body);
  });
  server.on('upgrade', (req, socket, head) => {
    // The client can leave at any time.
    socket.on('error', () => {});
    if (req.headers.upgrade?.toLowerCase() !== 'websocket') {
      // The client offers to continue with HTTP/2, and accepts an ordinary answer as well.
      void answer(req).catch(toAnswer).then((given) => reply(socket, given));
      return;
    }
    link(req, socket, head).catch((e: unknown) => {
      if (socket.destroyed) return;
      const refusal = toAnswer(e);
      logRefusal(`a connection to ${req.url?.slice(0, LOG_LENGTH)}`, refusal);
      reply(socket, refusal);
    });
  });
  server.on('clientError', (e: NodeJS.ErrnoException, socket) => {
    // The client has gone, or this is the rest of a request that was refused.
    if (!socket.writable) return;
    // A browser opens some connections in advance, and may never use them.
    if (e.code === 'ERR_HTTP_REQUEST_TIMEOUT' && (socket as Socket).bytesRead === 0) {
      socket.destroy();
      return;
    }
    const refusal = refusalOf(e);
    logRefusal('a request', refusal);
    reply(socket, refusal);
  });
  return server;

  async function answer(req: IncomingMessage): Promise<HttpAnswer> {
    const { url: path = '', method = 'GET', socket: { localPort = 0 } } = req;
    checkOrigin(req, localPort);
    const [, command, query = ''] = /^\/json(?:\/([^/?]*)[^?]*)?(?:\?(.*))?$/s.exec(path) ?? notFound(path);
    const relayed = command === 'new' ? await openPage(req.socket, path, query) : await relay(method, path);
    if (command === 'new' || command === 'activate') inFrontUntil = -Infinity;
    return relayed.status === 200 ? { ...relayed, body: rewriteBody(relayed.body, localPort) } : relayed;
  }

  async function relay(method: string, path: string): Promise<HttpAnswer> {
    return ask(await handle.cdpBase(), method, path, answerTimeoutMs);
  }

  async function openPage(client: Socket, path: string, query: string): Promise<HttpAnswer> {
    // Chrome only accepts PUT here, but scripts written for its older versions use GET.
    const direct = await relay('PUT', path).catch(toAnswer);
    const address = decode(query) || 'about:blank';
    if (direct.status === 200 || !URL.canParse(address)) return direct;

    const given = (page: CdpTargetInfo): HttpAnswer => (
      { status: 200, type: 'application/json; charset=utf-8', body: JSON.stringify(page) }
    );
    let reason = `${direct.status}, ${direct.body.trim().slice(0, LOG_LENGTH)}`;
    if (!isOutOfTime(direct) && !client.destroyed) {
      try {
        return given(await createTab(await handle.cdpBase(), address, answerTimeoutMs));
      } catch (e) {
        reason += `; ${toToolError(e).message}`;
      }
    }
    const problem = `the browser did not open a new page (${reason})`;
    try {
      const isWanted = () => !client.destroyed;
      const { page, outcome } = await openOnDevice(handle, address, { isWanted, searchTimeoutMs });
      log(`${problem}: ${outcome}`);
      if (page) return given(page);
    } catch (e) {
      log(forLog(`${problem}, and the device could not open it either: ${explain(e)}`));
    }
    return direct;
  }

  async function link(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const { url: path = '', socket: { localPort = 0 } } = req;
    checkOrigin(req, localPort);
    // Chrome for Android gives its own address without an identifier, as /devtools/browser.
    if (!/^\/devtools\/(?:page|browser)(?:\/|$)/.test(path)) notFound(path);
    // Connected first, so that the client gets the refusal of the browser when there is one.
    const upstream = await connectTo(`${(await handle.cdpBase()).replace(/^http/, 'ws')}${path}`);
    let isLinked = false;
    webSockets.handleUpgrade(req, socket, head, (client) => {
      isLinked = true;
      join(client, upstream);
    });
    if (!isLinked) upstream.terminate();
  }

  /** Gives a connection that is paused, so that nothing is lost before its messages are listened to. */
  async function connectTo(url: string): Promise<WebSocket> {
    const upstream = new WebSocket(url, { maxPayload: MAX_PAYLOAD, perMessageDeflate: false });
    upstreams.add(upstream);
    upstream.on('close', () => upstreams.delete(upstream));
    const opened = new Promise<void>((resolve, reject) => {
      upstream.on('error', reject);
      upstream.on('open', () => {
        upstream.pause();
        resolve();
      });
      upstream.on('unexpected-response', (_req, res) => {
        const { statusCode: status = 502, headers: { 'content-type': type = TEXT } } = res;
        text(res).then((body) => reject(new Refusal({ status, type, body })), reject);
      });
    });
    try {
      await withTimeout(opened, answerTimeoutMs, 'Connecting to the browser');
    } catch (e) {
      upstream.terminate();
      throw e instanceof Refusal || e instanceof ToolError ? e : outOfReach(e);
    }
    return upstream;
  }

  function inPhoneTurn<T>(work: () => Promise<T>): Promise<T> {
    const result = phoneTurn.then(work);
    phoneTurn = result.catch(() => {});
    return result;
  }

  /** The reason of the last refusal, as long as it holds. */
  async function lastRefusal(): Promise<string | undefined> {
    const now = performance.now();
    if (!refusal || now >= refusal.until) return undefined;
    if (now - refusal.seenAt >= REFUSED_LOOK_MS) {
      if (await isOnScreen(handle, new Budget('Looking at the screen', SHOW_LIMIT_MS), log)) {
        refusal = undefined;
        return undefined;
      }
      refusal.seenAt = performance.now();
    }
    return refusal.reason;
  }

  function join(client: WebSocket, upstream: WebSocket): void {
    // The messages keep their order while the phone is being woken, and are sent even if the client leaves meanwhile.
    let turn: Promise<unknown> = Promise.resolve();
    const fromClient = holdBack(client);
    const fromBrowser = holdBack(upstream);
    /** What the gateway itself has asked the browser, by number. The client must not see the answers. */
    const questions = new Map<number, (answer: string) => void>();
    let lastQuestion = FIRST_QUESTION;
    /**
     * Until when a page is taken to be hidden by another tab, by session: it was hidden although the browser was in
     * front.
     */
    const behindTabUntil = new Map<string | undefined, number>();
    /** Whether a message was given up because one side had left. The next ones have the same fate. */
    let isGivenUp = false;

    /** The value of an expression in a page, or nothing when it does not come in time. */
    const valueOf = async (expression: string, sessionId: string | undefined): Promise<unknown> => {
      const id = --lastQuestion;
      const answered = new Promise<string>((resolve) => { questions.set(id, resolve); });
      const params = { expression, returnByValue: true, awaitPromise: true };
      upstream.send(JSON.stringify({ id, sessionId, method: 'Runtime.evaluate', params }));
      try {
        const answer = await withTimeout(answered, VISIBILITY_LIMIT_MS, 'Looking at the page');
        return (JSON.parse(answer) as { result?: { result?: { value?: unknown } } }).result?.result?.value;
      } catch {
        return undefined;
      }
    };

    /**
     * Puts the browser in front, as its pages draw nothing behind another application. There, a page says that it is
     * hidden, but no longer does once anything has asked its tab to come to the front. So the phone is asked too, but
     * not each time. Gives the reason when the browser cannot be shown.
     */
    const show = async ({ method, sessionId, isHover }: PageMessage): Promise<string | undefined> => {
      if (isGivenUp) return GIVEN_UP;
      const known = await inPhoneTurn(lastRefusal);
      if (known !== undefined) return known;
      // A script can move the mouse by hundreds of steps: even the page is not asked for each of them.
      if (isHover && performance.now() < inFrontUntil) return undefined;
      const isHidden = await valueOf(VISIBILITY, sessionId) === 'hidden';
      if (!isHidden) behindTabUntil.delete(sessionId);
      // The browser can have left the screen since, without any change for a page that was hidden already.
      const mustAsk = isHidden && method === 'Page.bringToFront';
      const isKnown = () => (
        !mustAsk && performance.now() < (isHidden ? behindTabUntil.get(sessionId) ?? -Infinity : inFrontUntil)
      );
      if (isKnown()) return undefined;
      return inPhoneTurn(async () => {
        // Another connection may have had the answer meanwhile.
        const reason = await lastRefusal();
        if (reason !== undefined || isKnown()) return reason;
        return bringBrowser(method, sessionId, isHidden);
      });
    };
    const bringBrowser = async (
      method: string,
      sessionId: string | undefined,
      isHidden: boolean,
    ): Promise<string | undefined> => {
      const isWanted = () => client.readyState === WebSocket.OPEN && upstream.readyState === WebSocket.OPEN;
      try {
        const budget = new Budget('Showing the browser', SHOW_LIMIT_MS);
        const state = await showApp(handle, budget, log, { isHidden, isWanted });
        if (state === 'behind') {
          isGivenUp = true;
          log(`${method} was given up: ${GIVEN_UP}`);
          return GIVEN_UP;
        }
        inFrontUntil = performance.now() + (state === 'unknown' ? UNKNOWN_MS : IN_FRONT_MS);
        if (isHidden && state === 'in front') behindTabUntil.set(sessionId, inFrontUntil);
        return undefined;
      } catch (e) {
        const { code, message } = toToolError(e);
        // Android only tells of the activities, and a WebView can be in a keyboard or over the other applications.
        if (code === 'browser_not_running' && !isHidden && await valueOf(DRAWS, sessionId) === true) {
          log(`${message}, but its page draws`);
          inFrontUntil = performance.now() + UNKNOWN_MS;
          return undefined;
        }
        // This advice is for someone who types commands.
        const reason = explain(e).replace('run the command again', 'try again');
        const now = performance.now();
        refusal = { reason, until: now + REFUSED_MS, seenAt: now };
        log(`${method} was refused: ${reason}`);
        return reason;
      }
    };
    /** Whether this message answers the gateway. */
    const isForGateway = (data: RawData): boolean => {
      if (questions.size === 0 || (data as Buffer).length > SHORT_LENGTH) return false;
      const answer = String(data);
      const [id, resolve] = [...questions].find(([question]) => answer.includes(`"id":${question}`)) ?? [];
      if (id === undefined) return false;
      questions.delete(id);
      resolve?.(answer);
      return true;
    };

    client.on('message', (data, isBinary) => {
      const text = String(data);
      const verdict = interceptClientMessage(text, metricsOverride);
      if (!verdict.forward) {
        log(verdict.warn);
        client.send(verdict.reply);
        return;
      }
      const needsShown = handle.bringToFront && pageToShow(text);
      const showsTab = handle.bringToFront && SHOWS_TAB.test(text);
      const noteSent = fromClient(data);
      turn = turn.then(wake).then(async () => {
        const problem = needsShown && await show(needsShown);
        if (problem === undefined) {
          upstream.send(data, { binary: isBinary }, noteSent);
          if (showsTab) inFrontUntil = -Infinity;
          return;
        }
        const { id, sessionId } = needsShown!;
        client.send(JSON.stringify({ id, error: { code: -32_000, message: problem }, sessionId }), noteSent);
      });
    });
    // While nothing is read from a client, only a message that cannot reach it tells that it has left.
    const check = setInterval(() => {
      if (client.isPaused && client.bufferedAmount === 0) client.ping();
    }, PRESENCE_CHECK_MS);
    client.on('error', () => {});
    client.on('close', () => {
      clearInterval(check);
      turn = turn.then(() => upstream.close());
    });

    upstream.on('message', (data, isBinary) => {
      if (!isForGateway(data)) client.send(data, { binary: isBinary }, fromBrowser(data));
    });
    upstream.on('error', (e) => log(`the connection to the browser failed: ${e.message}`));
    upstream.on('close', () => client.close(1011, 'the browser closed the connection'));
    upstream.resume();
  }

  /** Costs nothing as long as something uses the phone: its driver knows when it may have gone to sleep. */
  async function wake(): Promise<void> {
    try {
      await handle.wake();
    } catch (e) {
      log(`the device could not be woken: ${explain(e)}`);
    }
  }
}

/**
 * Writes each reason to refuse a request once per minute, then how many times it came back. Any site open on this
 * computer can send such requests without end, and the log only starts again with the service.
 */
function refusalLog(log: (line: string) => void): (what: string, refusal: HttpAnswer) => void {
  const counts = new Map<string, number>();
  let endsAt = -Infinity;
  return (what, { status, body }) => {
    const now = performance.now();
    if (now >= endsAt) {
      for (const [reason, count] of counts) if (count > 1) log(`refused ${count - 1} more times with ${reason}`);
      counts.clear();
      endsAt = now + REFUSAL_LOG_INTERVAL_MS;
    }
    const reason = `status ${status}: ${body.trim().slice(0, LOG_LENGTH)}`;
    const count = counts.get(reason) ?? 0;
    counts.set(reason, count + 1);
    if (count === 0) log(`${what} was refused with ${reason}`);
  };
}

/**
 * Stops reading one side while too much of what it has said waits for the other one, which may have stopped reading.
 * All of it would otherwise pile up in the memory that every target shares. To be called with each message, it gives
 * what to call once the message has left.
 */
function holdBack(sender: WebSocket): (message: RawData) => () => void {
  let waiting = 0;
  return (message) => {
    const cost = (message as Buffer).length + MESSAGE_COST;
    waiting += cost;
    if (waiting > WAITING_LIMIT) sender.pause();
    return () => {
      waiting -= cost;
      if (waiting <= WAITING_LIMIT) sender.resume();
    };
  };
}

interface OpeningOptions {
  /** Whether someone still waits for the page when its turn comes. */
  isWanted?: () => boolean;
  searchTimeoutMs?: number;
}

interface Opening {
  page?: CdpTargetInfo;
  /** Whether the page is in a tab that was not there before. */
  isNew?: boolean;
  /** What to write about it in the log. */
  outcome: string;
}

/** The last opening on each target, by id. */
const openings = new Map<string, Promise<unknown>>();

/** Opens an address without the DevTools Protocol, for a browser that does not open a page itself. */
export function openOnDevice(
  handle: TargetHandle,
  address: string,
  { isWanted = () => true, searchTimeoutMs = SEARCH_LIMIT_MS }: OpeningOptions = {},
): Promise<Opening> {
  const { id } = handle.descriptor;
  // One at a time: the new page is the one that was not there before, so two openings would both find the same one.
  const opening = (openings.get(id) ?? Promise.resolve()).then(() => (
    isWanted()
      ? openAndFind(handle, address, searchTimeoutMs)
      : { outcome: 'the client has left before the device was told to open it' }
  ));
  openings.set(id, opening.catch(() => {}));
  return opening;
}

async function openAndFind(handle: TargetHandle, address: string, searchTimeoutMs: number): Promise<Opening> {
  const { href } = new URL(address);
  const list = async () => {
    const targets = await listTargets(await handle.cdpBase(), searchTimeoutMs);
    return targets.filter(({ type }) => type === 'page');
  };
  const urlsOf = (tabs: CdpTargetInfo[]) => new Map(tabs.map(({ id, url }) => [id, url]));
  // A tab left open at the same address would otherwise be taken for the new one.
  let known = await list().then(urlsOf, () => undefined);
  // As the browser writes it: a failure goes in the log, where the secrets of an unusual form would be missed.
  await handle.openUrl(href);

  let pages: CdpTargetInfo[] | undefined;
  let failure: unknown;
  const deadline = Date.now() + searchTimeoutMs;
  do {
    await sleep(SEARCH_INTERVAL_MS);
    let tabs: CdpTargetInfo[];
    try {
      tabs = await list();
    } catch (e) {
      failure = e;
      continue;
    }
    pages = pagesAt(tabs, href);
    // A browser that did not answer until now can show its old tabs before the new one.
    const before = known ??= urlsOf(tabs);
    // A page often changes the end of its own address. One that comes to the exact address was sent there.
    const page = pages.find(({ id, url }) => {
      const last = before.get(id);
      return !last?.startsWith(href) || (url === href && last !== href);
    });
    if (page) return { page, isNew: !before.has(page.id), outcome: 'the device opened it instead' };
  } while (Date.now() < deadline);

  if (!pages) return { outcome: `the device was told to open it, but ${explain(failure)}` };
  const [page] = pages;
  if (!page) return { outcome: 'the page did not appear once the device was told to open it' };
  // Some browsers load the address again in the tab that already has it.
  const outcome = 'the device was told to open it, but no new tab was seen. '
    + 'The tab given instead may have been open before, and show old content';
  return { page, outcome };
}

/** The pages whose address starts with this one. Those that have exactly this one come first, then the most recent. */
function pagesAt(tabs: CdpTargetInfo[], address: string): CdpTargetInfo[] {
  const isExact = ({ url }: CdpTargetInfo) => url === address;
  return tabs
    .filter(({ url }) => url.startsWith(address))
    // Chrome gives the most recent tab first, and the sort keeps this order.
    .sort((a, b) => Number(isExact(b)) - Number(isExact(a)));
}

/**
 * Chrome refuses web pages by the headers of their requests, but here it only sees those of the gateway. Without the
 * same checks, any web site open on this computer could drive the phone.
 */
function checkOrigin({ headers }: IncomingMessage, port: number): void {
  const { host = '', origin, 'sec-fetch-site': site } = headers;
  const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  // A web site can make its own name lead to this computer.
  if (!hosts.includes(host.toLowerCase())) forbid(`the Host header must be ${hosts.join(' or ')}`);
  if (origin !== undefined && !origin.startsWith('devtools://')) forbid('the Origin header shows a web page');
  if (site !== undefined && site !== 'none' && site !== 'same-origin') {
    forbid('the Sec-Fetch-Site header shows another web site');
  }
}

function forbid(reason: string): never {
  throw new Refusal({ status: 403, type: TEXT, body: `This request is refused: ${reason}.` });
}

function notFound(path: string): never {
  const body = `There is nothing at ${path.slice(0, 200)}. The gateway answers at /json and /devtools only.`;
  throw new Refusal({ status: 404, type: TEXT, body });
}

/** What to answer to a request that Node could not read. By itself, it would not say why. */
function refusalOf({ code = '', message }: NodeJS.ErrnoException): HttpAnswer {
  const status = { HPE_HEADER_OVERFLOW: 431, ERR_HTTP_REQUEST_TIMEOUT: 408 }[code] ?? 400;
  const body = `This request cannot be read: ${message}.`;
  // A space ends the address: what follows it is then not the version of HTTP.
  const isAboutAddress = code === 'HPE_INVALID_URL' || code === 'HPE_INVALID_CONSTANT';
  const advice = ' Encode the address after /json/new?, as encodeURIComponent does in JavaScript: '
    + 'an accent or a space cannot be sent as it is.';
  return { status, type: TEXT, body: isAboutAddress ? body + advice : body };
}

/** Node only gives the reason of a failed connection, such as ECONNREFUSED. */
function outOfReach(e: unknown): ToolError {
  return new ToolError('browser_not_running', `Cannot connect to the browser: ${toToolError(e).message}`, {
    retryable: true,
  });
}

/** Whether the browser gave no answer at all, in which case it would not answer another question either. */
const isOutOfTime = ({ status }: HttpAnswer) => status === 504;

function toAnswer(e: unknown): HttpAnswer {
  if (e instanceof Refusal) return e.answer;
  return { status: toToolError(e).code === 'timeout' ? 504 : 502, type: TEXT, body: explain(e) };
}

function explain(e: unknown): string {
  const { message, hint } = toToolError(e);
  return `${message}. ${hint}`;
}

function reply(socket: Duplex, { status, type, body }: HttpAnswer): void {
  // Not at once: when the end of a request has not been read yet, its client would lose the answer.
  socket.once('finish', () => setTimeout(() => socket.destroy(), CLOSE_LIMIT_MS).unref());
  socket.end([
    `HTTP/1.1 ${status} ${STATUS_CODES[status] ?? ''}`,
    'Connection: close',
    `Content-Type: ${type}`,
    `Content-Length: ${Buffer.byteLength(body)}`,
    '',
    body,
  ].join('\r\n'));
}

/** Accepts an address that is not encoded, as long as Node can read it, and leaves what cannot be decoded as it is. */
function decode(query: string): string {
  try {
    return decodeURIComponent(query);
  } catch {
    return query;
  }
}

function rewriteBody(body: string, gatewayPort: number): string {
  try {
    return JSON.stringify(rewriteDebuggerUrls(JSON.parse(body), gatewayPort), null, 2);
  } catch {
    // Chrome confirms some commands with a sentence, which it also declares as JSON.
    return body;
  }
}

/** Makes the addresses given by a browser lead to the gateway. */
export function rewriteDebuggerUrls<T>(json: T, gatewayPort: number): T {
  const host = `127.0.0.1:${gatewayPort}`;
  return JSON.parse(JSON.stringify(json), (key, value: unknown) => {
    if (typeof value !== 'string') return value;
    if (key === 'webSocketDebuggerUrl') return value.replace(/^(wss?:\/\/)[^/]*/, (_, scheme) => `${scheme}${host}`);
    // Often a page of a web site, which the gateway refuses. The same one inside Chrome can connect.
    if (key === 'devtoolsFrontendUrl') {
      return value.replace(/([?&]wss?=)[^/&]*/, `$1${host}`).replace(/^[^?]*\//, `${DEVTOOLS}/`);
    }
    return value;
  }) as T;
}

interface PageMessage {
  id: number;
  method: string;
  sessionId?: string;
  /** Whether it only moves the mouse over the page, or turns its wheel. */
  isHover: boolean;
}

interface MouseParams { type?: string; button?: string; buttons?: number }

/** This message, if its page has to be shown for it to be of any use. */
function pageToShow(raw: string): PageMessage | undefined {
  if (raw.length > SHORT_LENGTH || !NEEDS_SHOWN.test(raw)) return undefined;
  try {
    const { id, method, params, sessionId } = JSON.parse(raw) as PageMessage & { params?: MouseParams };
    const { type, button = 'none', buttons = 0 } = params ?? {};
    const isHover = HOVERS.includes(type ?? '') && button === 'none' && buttons === 0;
    const isBeginning = isHover || BEGINNINGS.includes(type);
    return isBeginning && NEEDS_SHOWN.test(`"${method}"`) ? { id, method, sessionId, isHover } : undefined;
  } catch {
    return undefined;
  }
}

export function interceptClientMessage(
  raw: string,
  policy: MetricsPolicy,
): { forward: true } | { forward: false; reply: string; warn: string } {
  // Some messages are too large to be parsed for nothing.
  if (policy === 'pass' || !raw.includes(METRICS_METHOD)) return { forward: true };
  let message: { id?: unknown; method?: unknown; sessionId?: unknown } | null;
  try {
    message = JSON.parse(raw);
  } catch {
    return { forward: true };
  }
  if (message?.method !== METRICS_METHOD || typeof message.id !== 'number') return { forward: true };

  const { id, sessionId } = message;
  const advice = 'Set gateway.metricsOverride to "pass" in cdphone.config.json to change the size of the page.';
  if (policy === 'ignore') {
    return {
      forward: false,
      reply: JSON.stringify({ id, result: {}, sessionId }),
      warn: `${METRICS_METHOD} was ignored: the page keeps the size of the real screen. ${advice}`,
    };
  }
  const error = { code: -32_000, message: `cdphone keeps the size of the real screen. ${advice}` };
  return {
    forward: false,
    reply: JSON.stringify({ id, error, sessionId }),
    warn: `${METRICS_METHOD} was refused: the page keeps the size of the real screen. ${advice}`,
  };
}
