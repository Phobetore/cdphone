import type { ClientRequest } from 'node:http';
import { text } from 'node:stream/consumers';
import { ToolError, toToolError, withTimeout } from '../core/errors.js';
import { request } from '../core/http.js';
import { addressForMessage, excerptOf } from '../core/text.js';

export interface CdpTargetInfo { id: string; type: string; title: string; url: string; webSocketDebuggerUrl: string }

export interface CdpVersion {
  Browser: string;
  'User-Agent': string;
  'Protocol-Version': string;
  webSocketDebuggerUrl?: string;
  'Android-Package'?: string;
}

export interface HttpAnswer { status: number; type: string; body: string }

/** Where a browser takes WebSocket connections, given the address where it answers and the path of a target. */
export function socketAt(base: string, path: string): string {
  return base.replace(/^http/, 'ws') + path;
}

export async function getVersion(base: string, timeoutMs: number): Promise<CdpVersion> {
  return parse(base, await call(base, 'GET', '/json/version', timeoutMs));
}

export async function listTargets(base: string, timeoutMs: number, signal?: AbortSignal): Promise<CdpTargetInfo[]> {
  return parse(base, await call(base, 'GET', '/json/list', timeoutMs, signal));
}

/**
 * Whether this is not a tab, but a page that a browser of Android keeps for itself. It lists it at times, without an
 * address, which even an empty tab has.
 */
export function isSpare({ url }: CdpTargetInfo): boolean {
  return url === '';
}

export async function newTarget(base: string, url: string, timeoutMs: number): Promise<CdpTargetInfo> {
  return parse(base, await call(base, 'PUT', `/json/new?${encode(url)}`, timeoutMs));
}

export async function closeTarget(base: string, id: string, timeoutMs: number): Promise<void> {
  await call(base, 'GET', `/json/close/${encode(id)}`, timeoutMs);
}

export async function activateTarget(base: string, id: string, timeoutMs: number): Promise<void> {
  await call(base, 'GET', `/json/activate/${encode(id)}`, timeoutMs);
}

async function call(
  base: string,
  method: string,
  path: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string> {
  const { status, body } = await ask(base, method, path, timeoutMs, signal);
  if (status === 200) return body;
  throw new ToolError(
    status === 404 ? 'target_not_found' : 'browser_not_running',
    `${nameOf(base, method, path)} answered ${status}: ${excerptOf(body.trim())}`,
    status === 404 ? { hint: 'The page may have been closed. Open it again with "cdphone open <url>".' } : {},
  );
}

/** Gives the answer of the browser as it is, even an error. The path is sent without any change. */
export async function ask(
  base: string,
  method: string,
  path: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<HttpAnswer> {
  let req: ClientRequest;
  try {
    // No connection is kept between calls: after a phone is unplugged, a pooled one would fail the next call.
    req = request(new URL(base), { method, path, agent: false });
  } catch (e) {
    throw invalidAddress(base, e);
  }
  const answer = new Promise<HttpAnswer>((resolve, reject) => {
    req.on('error', reject);
    req.on('response', (res) => {
      const { statusCode: status = 0, headers: { 'content-type': type = 'text/plain' } } = res;
      text(res).then((body) => resolve({ status, type, body }), reject);
    });
    req.end();
  });

  const what = nameOf(base, method, path);
  try {
    return await withTimeout(answer, timeoutMs, what, signal);
  } catch (e) {
    if (e instanceof ToolError) throw e;
    throw new ToolError('browser_not_running', `${what} failed: ${toToolError(e).message}`, { retryable: true });
  } finally {
    req.destroy();
  }
}

/** The query is left out: it may hold a whole page as a data: address. */
function nameOf(base: string, method: string, path: string): string {
  return `${method} ${base}${path.replace(/\?.*/, '')}`;
}

function encode(value: string): string {
  try {
    return encodeURIComponent(value);
  } catch (e) {
    throw invalidAddress(value, e);
  }
}

function invalidAddress(address: string, cause: unknown): ToolError {
  return new ToolError('bad_usage', `Invalid address "${addressForMessage(address)}": ${toToolError(cause).message}`, {
    hint: 'Give a complete address, such as http://127.0.0.1:9222.',
  });
}

function parse<T>(base: string, body: string): T {
  try {
    return JSON.parse(body) as T;
  } catch {
    throw new ToolError('browser_not_running', `${base} did not answer like a browser: ${excerptOf(body.trim())}`);
  }
}
