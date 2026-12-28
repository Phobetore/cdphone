import { once } from 'node:events';
import { connect, type Socket } from 'node:net';
import { toToolError, withTimeout } from '../core/errors.js';

export interface ServerAddress { host: string; port: number }

const DEFAULT_PORT = 5037;
/** The lengths and the statuses are all of four characters. */
const WORD = 4;

/** The server or the phone has said no. */
export class Refusal extends Error {}

/** The end of the answer never came, so the phone may have opened the port all the same. */
export class NoAnswer extends Error {}

/** Where the server of adb listens, by the same variables as adb itself. Undefined when it is not a port. */
export function serverAddress(env: NodeJS.ProcessEnv = process.env): ServerAddress | undefined {
  const { ADB_SERVER_SOCKET: socket, ANDROID_ADB_SERVER_ADDRESS: host, ANDROID_ADB_SERVER_PORT: port } = env;
  const address = socket || `tcp:${host ? `${host}:` : ''}${port || DEFAULT_PORT}`;
  const [, name = '127.0.0.1', number] = /^tcp:(?:\[?(.+?)\]?:)?(\d+)$/.exec(address) ?? [];
  return number === undefined ? undefined : { host: name, port: Number(number) };
}

/**
 * Makes a port of the phone lead to a port of this computer, for the programs of the phone only. The command "adb
 * reverse" opens it on every network of the phone, and refuses any address, but its server does not. Gives the port of
 * the phone that is open: a version of Android that does not know this form can choose another one. Fails with NoAnswer
 * when nothing tells whether a port is open.
 */
export async function reverseOnLocalhost(
  { host, port }: ServerAddress,
  serial: string,
  devicePort: number,
  hostPort: number,
  timeoutMs: number,
): Promise<number> {
  const socket = connect({ host, port });
  // Whoever waits for an answer is told. Between two answers, this would end the process.
  socket.on('error', () => {});
  let isAsked = false;
  const converse = async () => {
    await once(socket, 'connect');
    const read = reader(socket);
    const ask = (service: string) => { socket.write(withLength(service)); };
    ask(`host:transport:${serial}`);
    await readStatus(read);
    isAsked = true;
    ask(`reverse:forward:norebind:tcp:localhost:${devicePort};tcp:${hostPort}`);
    // The first one only tells that the phone has received the request.
    await readStatus(read);
    await readStatus(read);
    // Older versions only give the port when they have chosen it.
    return Number(await readText(read)) || devicePort;
  };
  try {
    return await withTimeout(converse(), timeoutMs, 'The answer of the adb server');
  } catch (e) {
    throw isAsked && !(e instanceof Refusal) ? new NoAnswer(toToolError(e).message) : e;
  } finally {
    socket.destroy();
  }
}

/** Gives as many bytes as it is asked for, or fewer when the connection ends before. */
type Read = (length: number) => Promise<Buffer>;

function reader(socket: Socket): Read {
  const chunks = socket[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  let received = Buffer.alloc(0);
  return async (length) => {
    while (received.length < length) {
      const { value, done } = await chunks.next();
      if (done) break;
      received = Buffer.concat([received, value]);
    }
    const bytes = received.subarray(0, length);
    received = received.subarray(length);
    return bytes;
  };
}

function withLength(text: string): string {
  return Buffer.byteLength(text).toString(16).padStart(WORD, '0') + text;
}

/** Gives an empty text when the connection ends in its place. */
async function readText(read: Read): Promise<string> {
  const start = await read(WORD);
  const length = Number.parseInt(String(start), 16) || 0;
  const text = await read(length);
  // The beginning of a port would be taken for another port.
  const isCut = (start.length > 0 && start.length < WORD) || text.length < length;
  if (isCut) throw new Error('its answer is cut short');
  return String(text);
}

async function readStatus(read: Read): Promise<void> {
  const status = String(await read(WORD));
  if (status === 'OKAY') return;
  if (status === 'FAIL') throw new Refusal(await readText(read));
  throw new Error(`it answered "${status}"`);
}
