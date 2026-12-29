import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { HttpAnswer } from '../cdp/http.js';
import { explain, isTimeout, ToolError, toToolError } from '../core/errors.js';
import { STATUS_CODES } from '../core/http.js';
import { excerptOf } from '../core/text.js';

export const TEXT = 'text/plain; charset=utf-8';
const REFUSAL_LOG_INTERVAL_MS = 60_000;
/** How long a client has to read its answer before the connection is cut. */
const READ_LIMIT_MS = 1000;

/** An answer that is not the one hoped for. */
export class Refusal extends Error {
  constructor(readonly answer: HttpAnswer) {
    super(answer.body);
  }
}

/**
 * Writes each reason to refuse a request once per minute, then how many times it came back. Any site open on this
 * computer can send such requests without end, and the log only starts again with the service.
 */
export function refusalLog(log: (line: string) => void): (what: string, refusal: HttpAnswer) => void {
  const counts = new Map<string, number>();
  let endsAt = -Infinity;
  return (what, { status, body }) => {
    const now = performance.now();
    if (now >= endsAt) {
      for (const [reason, count] of counts) if (count > 1) log(`refused ${count - 1} more times with ${reason}`);
      counts.clear();
      endsAt = now + REFUSAL_LOG_INTERVAL_MS;
    }
    const reason = `status ${status}: ${excerptOf(body.trim())}`;
    const count = counts.get(reason) ?? 0;
    counts.set(reason, count + 1);
    if (count === 0) log(`${what} was refused with ${reason}`);
  };
}

/**
 * Chrome refuses web pages by the headers of their requests, but here it only sees those of the gateway. Without the
 * same checks, any web site open on this computer could drive the phone.
 */
export function checkOrigin({ headers }: IncomingMessage, port: number): void {
  const { host = '', origin, 'sec-fetch-site': site } = headers;
  const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  // A web site can make its own name lead to this computer. Some programs, such as VS Code, leave out the port.
  if (![...hosts, '127.0.0.1', 'localhost'].includes(host.toLowerCase())) {
    forbid(`the Host header must be ${hosts.join(' or ')}`);
  }
  if (origin !== undefined && !origin.startsWith('devtools://')) forbid('the Origin header shows a web page');
  if (site !== undefined && site !== 'none' && site !== 'same-origin') {
    forbid('the Sec-Fetch-Site header shows another web site');
  }
}

function forbid(reason: string): never {
  throw new Refusal({ status: 403, type: TEXT, body: `This request is refused: ${reason}.` });
}

export function notFound(path: string): never {
  const body = `There is nothing at ${excerptOf(path)}. The gateway answers at /json and /devtools only.`;
  throw new Refusal({ status: 404, type: TEXT, body });
}

/** What to answer to a request that Node could not read. By itself, it would not say why. */
export function refusalOf({ code = '', message }: NodeJS.ErrnoException): HttpAnswer {
  const status = { HPE_HEADER_OVERFLOW: 431, ERR_HTTP_REQUEST_TIMEOUT: 408 }[code] ?? 400;
  const body = `This request cannot be read: ${message}.`;
  // A space ends the address: what follows it is then not the version of HTTP.
  const isAboutAddress = code === 'HPE_INVALID_URL' || code === 'HPE_INVALID_CONSTANT';
  const advice = ' Encode the address after /json/new?, as encodeURIComponent does in JavaScript: '
    + 'an accent or a space cannot be sent as it is.';
  return { status, type: TEXT, body: isAboutAddress ? body + advice : body };
}

/** Node only gives the reason of a failed connection, such as ECONNREFUSED. */
export function outOfReach(e: unknown): ToolError {
  return new ToolError('browser_not_running', `Cannot connect to the browser: ${toToolError(e).message}`, {
    retryable: true,
  });
}

/** Whether the browser gave no answer at all, in which case it would not answer another question either. */
export const isOutOfTime = ({ status }: HttpAnswer) => status === 504;

export function toAnswer(e: unknown): HttpAnswer {
  if (e instanceof Refusal) return e.answer;
  return { status: isTimeout(e) ? 504 : 502, type: TEXT, body: explain(toToolError(e)) };
}

export function reply(socket: Duplex, { status, type, body }: HttpAnswer): void {
  // Not at once: when the end of a request has not been read yet, its client would lose the answer.
  socket.once('finish', () => setTimeout(() => socket.destroy(), READ_LIMIT_MS).unref());
  socket.end([
    `HTTP/1.1 ${status} ${STATUS_CODES[status] ?? ''}`,
    'Connection: close',
    `Content-Type: ${type}`,
    `Content-Length: ${Buffer.byteLength(body)}`,
    '',
    body,
  ].join('\r\n'));
}
