import { EventEmitter } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { debuglog } from 'node:util';
import WebSocket from 'ws';
import { LESS_DATA, settlesWithin, ToolError, toToolError, withTimeout } from '../core/errors.js';
import { isObject, parseJson } from '../core/values.js';

// Screenshots and large evaluation results exceed the 100 MiB that ws accepts by default.
export const MAX_PAYLOAD = 256 * 1024 * 1024;
/** Tells the port of a target that a connection is only there to check it, and is no use of the phone. */
export const CHECK_HEADER = 'x-cdphone-check';
const CLOSE_LIMIT_MS = 1000;
/** How long a busy browser can take to end the connection to a tab that it closes, once its process is gone. */
const CLOSING_LIMIT_MS = 2000;

const debug = debuglog('cdphone');

interface Message {
  id?: number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

interface Call { method: string; resolve(result: unknown): void; reject(e: ToolError): void }

export function tooLarge(what: string): ToolError {
  return new ToolError('page_exception', `${what}: the answer is larger than ${MAX_PAYLOAD / 1024 / 1024} MiB`, {
    hint: LESS_DATA,
  });
}

/**
 * Calls this once the page has crashed. On some systems, Chrome only says that its process is gone when it has used all
 * of its memory. Its recent versions also say so of each tab that is closed, just before they end the connection.
 */
export function whenCrashed(client: CdpClient, handler: () => void): void {
  client.on('Inspector.targetCrashed', handler);
  client.on('Inspector.detached', async ({ reason }) => {
    if (reason !== 'Render process gone.') return;
    const isClosing = client.closed.then(() => true);
    if (!await Promise.race([isClosing, sleep(CLOSING_LIMIT_MS, false, { ref: false })])) handler();
  });
}

export class CdpClient {
  readonly closed: Promise<{ code: number; reason: string }>;
  readonly #socket: WebSocket;
  readonly #timeoutMs: number;
  readonly #events = new EventEmitter().setMaxListeners(0);
  readonly #pending = new Map<number, Call>();
  #lastId = 0;
  #closure: string | undefined;

  static async connect(
    wsUrl: string,
    opts: { timeoutMs: number; signal?: AbortSignal; isCheck?: boolean },
  ): Promise<CdpClient> {
    let socket: WebSocket;
    try {
      const headers = opts.isCheck ? { [CHECK_HEADER]: '1' } : undefined;
      socket = new WebSocket(wsUrl, { maxPayload: MAX_PAYLOAD, perMessageDeflate: false, headers });
    } catch (e) {
      throw new ToolError('bad_usage', `Invalid address "${wsUrl}": ${toToolError(e).message}`, {
        hint: 'Give a complete address, such as ws://127.0.0.1:9222/devtools/page/<id>.',
      });
    }
    const opened = new Promise<void>((resolve, reject) => {
      socket.on('open', resolve);
      socket.on('error', reject);
      socket.on('unexpected-response', (_req, res) => reject(new ToolError(
        'target_not_found',
        `${wsUrl} refused the connection with status ${res.statusCode}`,
        { hint: 'The page may have been closed. Open it again with "cdphone open <url>".' },
      )));
    });
    try {
      await withTimeout(opened, opts.timeoutMs, `Connecting to ${wsUrl}`, opts.signal);
    } catch (e) {
      socket.terminate();
      if (e instanceof ToolError) throw e;
      throw new ToolError('browser_not_running', `Cannot connect to ${wsUrl}: ${toToolError(e).message}`, {
        retryable: true,
      });
    }
    return new CdpClient(socket, opts.timeoutMs);
  }

  private constructor(socket: WebSocket, timeoutMs: number) {
    this.#socket = socket;
    this.#timeoutMs = timeoutMs;

    let failure: NodeJS.ErrnoException | undefined;
    socket.on('error', (e) => { failure = e; });
    socket.on('message', (data) => this.#receive(String(data)));
    this.closed = new Promise((resolve) => {
      socket.on('close', (code, text) => {
        const reason = String(text) || (failure?.message ?? '');
        this.#closure = reason ? `${code}, ${reason}` : String(code);
        const isTooLarge = failure?.code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH';
        for (const call of this.#pending.values()) {
          call.reject(isTooLarge ? tooLarge(call.method) : this.#closedError(call.method));
        }
        this.#pending.clear();
        resolve({ code, reason });
      });
    });
  }

  /** Without a timeout of its own, a call is bounded by the one given to connect. */
  async send<T = unknown>(
    method: string,
    params: object = {},
    opts: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<T> {
    if (this.#closure !== undefined) throw this.#closedError(method);
    const id = ++this.#lastId;
    const message = JSON.stringify({ id, method, params });
    const reply = new Promise<unknown>((resolve, reject) => {
      this.#pending.set(id, { method, resolve, reject });
    });
    this.#socket.send(message);
    try {
      return await withTimeout(reply, opts.timeoutMs ?? this.#timeoutMs, method, opts.signal) as T;
    } finally {
      this.#pending.delete(id);
    }
  }

  /** A handler that fails is only reported when NODE_DEBUG contains "cdphone". */
  on(event: string, handler: (params: any) => void): () => void {
    const listener = (params: unknown) => {
      // The promise catches an exception as well as the failure of an async handler.
      new Promise((resolve) => { resolve(handler(params)); })
        .catch((e: unknown) => { debug('the handler of %s failed: %o', event, e); });
    };
    this.#events.on(event, listener);
    return () => { this.#events.off(event, listener); };
  }

  async close(): Promise<void> {
    this.#socket.close();
    if (await settlesWithin(this.closed, CLOSE_LIMIT_MS)) return;
    this.#socket.terminate();
    await this.closed;
  }

  #receive(text: string): void {
    const message = parseJson(text);
    if (message === undefined) {
      this.#socket.close(1003, 'not a DevTools message');
      return;
    }
    if (!isObject(message)) return;
    const { id, method, params, result, error } = message as Message;
    if (id === undefined) {
      // An EventEmitter throws an event named "error" that nobody listens to.
      if (method && this.#events.listenerCount(method) > 0) this.#events.emit(method, params);
      return;
    }
    const call = this.#pending.get(id);
    if (!call) return;
    if (error) call.reject(new ToolError('internal', `${call.method}: ${error.message}`, { details: error }));
    else call.resolve(result);
  }

  #closedError(method: string): ToolError {
    return new ToolError('browser_not_running', `${method}: the connection to the page is closed (${this.#closure})`, {
      hint: 'The page or the browser was closed, or the phone was unplugged. Check both, then run the command again.',
      retryable: true,
    });
  }
}
