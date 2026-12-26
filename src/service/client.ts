import { request } from 'node:http';
import { text } from 'node:stream/consumers';
import type { Envelope } from '../core/envelope.js';
import { ToolError, toToolError, withTimeout } from '../core/errors.js';
import { readState, type State } from '../core/state.js';

/** What the service answers to every command once it has begun to stop. */
export const STOPPING = 'The service is stopping';

/** Thrown when there is no service, and thus when no part of the command was done. */
export class NoService extends ToolError {
  constructor(message: string) {
    super('service_not_running', message);
  }
}

interface Answer { status: number; content: string }

/**
 * Sends a command to the running service, and gives its answer, even one that reports a failure. Rejects when the
 * service cannot be reached, or does not answer in time.
 */
export async function callService<T>(
  command: string,
  body: object,
  { timeoutMs }: { timeoutMs: number },
): Promise<Envelope<T>> {
  const state = await readState();
  if (!state) throw new NoService('The service is not running');
  const { status, content } = await post(state, command, JSON.stringify(body), timeoutMs);
  const envelope = parse(content);
  // The port may belong to another program by now, or to the service of another directory, which refuses the token.
  if (!envelope || status === 403) {
    throw new NoService(`The service is not running: another program answers on its port, ${state.controlPort}`);
  }
  return envelope as Envelope<T>;
}

async function post(
  { controlPort, token }: State,
  command: string,
  body: string,
  timeoutMs: number,
): Promise<Answer> {
  const req = request({
    host: '127.0.0.1',
    port: controlPort,
    path: `/v1/${command}`,
    method: 'POST',
    agent: false,
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(body),
    },
  });
  const answer = new Promise<Answer>((resolve, reject) => {
    req.on('error', reject);
    req.on('response', (res) => {
      text(res).then((content) => resolve({ status: res.statusCode ?? 0, content }), reject);
    });
    req.end(body);
  });
  try {
    return await withTimeout(answer, timeoutMs, `The command "${command}"`);
  } catch (e) {
    if (e instanceof ToolError) throw e;
    const message = `The service does not answer: ${toToolError(e).message}`;
    if ((e as NodeJS.ErrnoException).code === 'ECONNREFUSED') throw new NoService(message);
    // It may have done a part of the command.
    throw new ToolError('service_not_running', message);
  } finally {
    req.destroy();
  }
}

function parse(content: string): object | undefined {
  try {
    const answer: unknown = JSON.parse(content);
    return typeof answer === 'object' && answer !== null && 'ok' in answer ? answer : undefined;
  } catch {
    return undefined;
  }
}
