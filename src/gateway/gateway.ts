import { once } from 'node:events';
import type { IncomingMessage } from 'node:http';
import { connect, createServer as createTcpServer, type Server, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { text } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';
import WebSocket, { WebSocketServer, type RawData } from 'ws';
import { createTab } from '../cdp/browser.js';
import { CHECK_HEADER, MAX_PAYLOAD } from '../cdp/client.js';
import { ask, socketAt, type CdpTargetInfo, type HttpAnswer } from '../cdp/http.js';
import { DRAWS, VISIBILITY } from '../cdp/visibility.js';
import { Budget } from '../core/budget.js';
import { explain, settlesWithin, ToolError, toToolError, withTimeout } from '../core/errors.js';
import { createServer } from '../core/http.js';
import { forLog } from '../core/log.js';
import { listenOnLocalhost } from '../core/ports.js';
import { Queue } from '../core/queue.js';
import { excerptOf } from '../core/text.js';
import { parseJson } from '../core/values.js';
import { isOnScreen, showApp } from '../drivers/app.js';
import type { TargetHandle } from '../drivers/types.js';
import { Attachments, Makers, watchWindows } from './attachments.js';
import {
  interceptClientMessage, pageToShow, SHOWS_TAB, withoutDownloadDir, type MetricsPolicy, type PageMessage,
} from './client-messages.js';
import { holdBack } from './hold-back.js';
import { openOnDevice } from './opening.js';
import {
  checkOrigin, isOutOfTime, notFound, outOfReach, Refusal, refusalLog, refusalOf, reply, TEXT, toAnswer,
} from './refusals.js';
import { Announcements, SilentPages } from './silent-pages.js';
import { headOf, TargetMessages, type Ask } from './target-messages.js';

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
  /** Called when a program connects, and gives what to call once it has left. A check of cdphone itself is left out. */
  noteClient?: () => () => void;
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
// The limit of Chrome itself. The address of a new page can be a whole page, as a data: address.
const MAX_HEADERS = 1024 * 1024;
const ANSWER_LIMIT_MS = 10_000;
const CLOSE_LIMIT_MS = 1000;
const PRESENCE_CHECK_MS = 2000;
/** How long the browser can take to let go what waited for a client that has left, after all that it had to say. */
const LEAVE_LIMIT_MS = 5000;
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

/**
 * Gives a browser a port of this computer that stays the same, where it answers like a Chrome started on this computer.
 */
export async function startGateway(opts: GatewayOptions): Promise<Gateway> {
  const webSockets = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD });
  const upstreams = new Set<WebSocket>();
  /** The scripts that are connected to a port that passes every byte as it is. */
  const pipes = new Set<Socket>();
  const server = opts.raw ? createPipe(opts, pipes) : createProxy(opts, webSockets, upstreams);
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
      await settlesWithin(closed, CLOSE_LIMIT_MS);
    }
    for (const socket of sockets) socket.destroy();
    // What waits for these clients is let go first.
    const ends = [...upstreams].map((upstream) => once(upstream, 'close').catch(() => {}));
    await settlesWithin(Promise.all(ends), CLOSE_LIMIT_MS);
    for (const upstream of upstreams) upstream.terminate();
    await closed;
  };
  let closing: Promise<void> | undefined;
  return {
    port,
    get isInUse() { return (opts.raw ? pipes : webSockets.clients).size > 0; },
    close: () => closing ??= close(),
  };
}

function createPipe({ handle, log, noteClient = () => () => {} }: GatewayOptions, pipes: Set<Socket>): Server {
  // Without noDelay, a small message can wait until the one before it is acknowledged.
  const options = { allowHalfOpen: true, noDelay: true };
  return createTcpServer(options, async (client) => {
    client.on('error', () => {});
    client.on('close', () => pipes.delete(client));
    try {
      const { hostname: host, port } = new URL(await handle.cdpBase());
      const upstream = connect({ ...options, host, port: Number(port) });
      await once(upstream, 'connect').catch((e: unknown) => { throw outOfReach(e); });
      readHead(client, (head) => {
        if (!/^upgrade: *websocket/im.test(head)) return;
        pipes.add(client);
        if (!head.toLowerCase().includes(`\n${CHECK_HEADER}:`)) client.on('close', noteClient());
      });
      // Fails when one side breaks the connection. The other one is then disconnected too.
      await pipeline(client, upstream, client).catch(() => {});
    } catch (e) {
      client.destroy();
      log(`${handle.descriptor.id}: a connection could not reach the browser: ${explain(toToolError(e))}`);
    }
  });
}

/** Gives the first request of a client, whose bytes still go to whoever else listens to them. */
function readHead(client: Socket, onHead: (head: string) => void): void {
  let head = '';
  const look = (data: Buffer) => {
    head += data.toString('latin1');
    const isWhole = head.includes('\r\n\r\n');
    if (isWhole || head.length > MAX_HEADERS) client.off('data', look);
    if (isWhole) onHead(head);
  };
  client.on('data', look);
}

function createProxy(
  {
    handle, metricsOverride, log: write, answerTimeoutMs = ANSWER_LIMIT_MS, searchTimeoutMs, requestTimeoutMs,
    noteClient = () => () => {},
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
  const phoneTurns = new Queue();
  const isOnPhone = handle.descriptor.driver !== 'local';
  const silentPages = new SilentPages(() => handle.cdpBase());
  const makers = new Makers();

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
      logRefusal(`a connection to ${excerptOf(req.url ?? '')}`, refusal);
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
  server.on('close', () => silentPages.close());
  return server;

  async function answer(req: IncomingMessage): Promise<HttpAnswer> {
    const { url: path = '', method = 'GET', socket: { localPort = 0 } } = req;
    checkOrigin(req, localPort);
    const [, command, query = ''] = /^\/json(?:\/([^/?]*)[^?]*)?(?:\?(.*))?$/s.exec(path) ?? notFound(path);
    const relayed = command === 'new' ? await openPage(req.socket, path, query) : await relay(method, path);
    if (command === 'new' || command === 'activate') inFrontUntil = -Infinity;
    if (relayed.status !== 200) return relayed;
    let given = parseJson(relayed.body);
    // Chrome confirms some commands with a sentence, which it also declares as JSON.
    if (given === undefined) return relayed;
    if (Array.isArray(given)) given = await silentPages.without(given as CdpTargetInfo[], (page) => page);
    else if (command === 'new') makers.noteRequested((given as CdpTargetInfo).id);
    return { ...relayed, body: JSON.stringify(rewriteDebuggerUrls(given, localPort), null, 2) };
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
    let reason = `${direct.status}, ${excerptOf(direct.body.trim())}`;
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
      log(forLog(`${problem}, and the device could not open it either: ${explain(toToolError(e))}`));
    }
    return direct;
  }

  async function link(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const { url: path = '', socket: { localPort = 0 } } = req;
    checkOrigin(req, localPort);
    // Chrome for Android gives its own address without an identifier, as /devtools/browser.
    if (!/^\/devtools\/(?:page|browser)(?:\/|$)/.test(path)) notFound(path);
    // Connected first, so that the client gets the refusal of the browser when there is one.
    const upstream = await connectTo(socketAt(await handle.cdpBase(), path));
    let isLinked = false;
    webSockets.handleUpgrade(req, socket, head, (client) => {
      isLinked = true;
      if (req.headers[CHECK_HEADER] === undefined) client.on('close', noteClient());
      join(client, upstream, path);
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

  function join(client: WebSocket, upstream: WebSocket, path: string): void {
    // The messages keep their order while the phone is being woken, and are sent even if the client leaves meanwhile.
    let turn: Promise<unknown> = Promise.resolve();
    /** What the gateway itself has asked the browser, by number. The client must not see the answers. */
    const questions = new Map<number, (answer: string) => void>();
    let lastQuestion = FIRST_QUESTION;
    const ask: Ask = (method, params = {}, sessionId) => new Promise<string>((resolve) => {
      const id = --lastQuestion;
      questions.set(id, resolve);
      upstream.send(JSON.stringify({ id, sessionId, method, params }));
    });
    const messages = new TargetMessages();
    const attachments = new Attachments(makers, ask, path);
    const announcements = new Announcements(silentPages, messages, ask);
    const fromClient = holdBack(client);
    let watching: Promise<WebSocket> | undefined;
    const fromBrowser = holdBack(upstream, {
      onStall: () => {
        if (!attachments.isOnBrowser) return;
        watching = connectTo(upstream.url);
        watching.then((browser) => watchWindows(browser, makers, path), (e: unknown) => {
          log(`a page that opens a window may wait for a script that reads nothing: ${toToolError(e).message}`);
        });
      },
      onEnd: () => void watching?.then((browser) => browser.close(), () => {}),
    });
    /** Whether the log has said it. Playwright asks it again for each context. */
    let hasMovedDownloads = false;
    /**
     * Until when a page is taken to be hidden by another tab, by session: it was hidden although the browser was in
     * front.
     */
    const behindTabUntil = new Map<string | undefined, number>();
    /** Whether a message was given up because one side had left. The next ones have the same fate. */
    let isGivenUp = false;

    /** The value of an expression in a page, or nothing when it does not come in time. */
    const valueOf = async (expression: string, sessionId: string | undefined): Promise<unknown> => {
      const answered = ask('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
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
      const known = await phoneTurns.add(lastRefusal);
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
      return phoneTurns.add(async () => {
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
        const reason = explain(toToolError(e)).replace('run the command again', 'try again');
        const now = performance.now();
        refusal = { reason, until: now + REFUSED_MS, seenAt: now };
        log(`${method} was refused: ${reason}`);
        return reason;
      }
    };
    /** Whether this message answers the gateway. */
    const isForGateway = (data: RawData): boolean => {
      const [, id] = (questions.size > 0 && /"id":(-\d+)/.exec(headOf(data))) || [];
      const resolve = questions.get(Number(id));
      questions.delete(Number(id));
      resolve?.(String(data));
      return resolve !== undefined;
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
      const downloads = isOnPhone ? withoutDownloadDir(text) : undefined;
      if (downloads && !hasMovedDownloads) {
        hasMovedDownloads = true;
        log('the directory chosen by a script for the downloads was ignored: it would also be that of the downloads of '
          + 'the user. They all stay on the phone.');
      }
      const onTargets = messages.fromClient(text);
      const instead = downloads ?? (onTargets && attachments.noteRequest(onTargets));
      const toSend = instead ? JSON.stringify(instead) : data;
      const noteSent = fromClient(data);
      turn = turn.then(wake).then(async () => {
        const problem = needsShown && await show(needsShown);
        if (problem === undefined) {
          upstream.send(toSend, { binary: isBinary }, noteSent);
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
      turn = turn.then(async () => {
        const leaving = attachments.leave();
        if (upstream.readyState === WebSocket.OPEN) await settlesWithin(leaving, LEAVE_LIMIT_MS);
        upstream.close();
      });
    });

    upstream.on('message', (data, isBinary) => {
      if (isForGateway(data)) return;
      const pass = (text?: string) => client.send(text ?? data, { binary: isBinary }, fromBrowser(data));
      const news = messages.fromBrowser(data);
      if (!news) {
        pass();
        return;
      }
      attachments.noteNews(news);
      announcements.tell(news, pass);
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
      log(`the device could not be woken: ${explain(toToolError(e))}`);
    }
  }
}

/** Accepts an address that is not encoded, as long as Node can read it, and leaves what cannot be decoded as it is. */
function decode(query: string): string {
  try {
    return decodeURIComponent(query);
  } catch {
    return query;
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
