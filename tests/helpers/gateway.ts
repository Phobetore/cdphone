import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { getVersion } from '../../src/cdp/http.js';
import { ToolError, withTimeout } from '../../src/core/errors.js';
import type { TargetHandle } from '../../src/drivers/types.js';
import type { MetricsPolicy } from '../../src/gateway/client-messages.js';
import { startGateway } from '../../src/gateway/gateway.js';
import type { TargetInfo } from '../../src/gateway/target-messages.js';
import { cleanUp } from './cleanup.js';

const timeoutMs = 10_000;

export interface Options extends Partial<Omit<TargetHandle, 'descriptor' | 'cdpBase'>> {
  /** To be given when a test has several targets at the same time: a target opens one page at a time. */
  id?: string;
  driver?: 'android' | 'local';
  metricsOverride?: MetricsPolicy;
  raw?: boolean;
  port?: number;
  answerTimeoutMs?: number;
  searchTimeoutMs?: number;
  requestTimeoutMs?: number;
}

/** A gateway in front of a browser, which is given by its address or by a function that finds it. */
export async function start(t: TestContext, browser: string | TargetHandle['cdpBase'], options: Options = {}) {
  const {
    id = 'phone:chrome', driver = 'android', metricsOverride = 'ignore', raw, port = 0, answerTimeoutMs,
    searchTimeoutMs, requestTimeoutMs, ...actions
  } = options;
  const unsupported = async () => { throw new ToolError('unsupported_on_target', 'Not on this target'); };
  const handle: TargetHandle = {
    descriptor: {
      id,
      driver,
      serial: 'phone',
      browser: { slug: 'chrome', name: 'Chrome', version: '1' },
      capabilities: { cdp: true, eval: true, screenshot: ['page'], touch: 'real' },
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

export const addressOf = (port: number) => `http://127.0.0.1:${port}`;

/** Waits until this is true. */
export async function until(condition: () => boolean, what: string): Promise<void> {
  for (const deadline = Date.now() + timeoutMs; !condition(); await sleep(10)) {
    assert.ok(Date.now() < deadline, `this never happened: ${what}`);
  }
}

interface Message { id?: number; method?: string; params?: any; result?: any; sessionId?: string }

/** A client that is connected to the browser itself, as Puppeteer and Playwright are, or to the path given. */
export async function connectScript(t: TestContext, base: string, path?: string) {
  const { webSocketDebuggerUrl = '' } = path === undefined ? await getVersion(base, timeoutMs) : {};
  const socket = new WebSocket(path === undefined ? webSocketDebuggerUrl : `${base.replace('http', 'ws')}${path}`);
  cleanUp(t, () => socket.terminate());
  await withTimeout(once(socket, 'open'), timeoutMs, 'the connection');
  /** All that the client has received, in order. */
  const received: Message[] = [];
  socket.on('message', (data) => received.push(JSON.parse(String(data)) as Message));
  let lastId = 0;
  /** Sends a request, and gives the whole answer. */
  const ask = async (method: string, params: object = {}, sessionId?: string): Promise<Message> => {
    const id = ++lastId;
    socket.send(JSON.stringify({ id, method, params, sessionId }));
    await until(() => received.some((message) => message.id === id), `the answer to ${method}`);
    return received.find((message) => message.id === id)!;
  };
  /** The targets that it was attached to, each with its session. */
  const attached = () => received.filter(({ method }) => method === 'Target.attachedToTarget')
    .map(({ params }) => params as { sessionId: string; targetInfo: TargetInfo; waitingForDebugger: boolean });
  /** Attaches to every target, and to those that come, which wait to be told to go on. */
  const attachToAll = () => (
    ask('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true })
  );
  return { socket, received, ask, attached, attachToAll };
}
