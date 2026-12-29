import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { text } from 'node:stream/consumers';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { withTimeout } from '../src/core/errors.js';
import { isTaken } from '../src/core/ports.js';
import { startRelay } from '../src/serve/relay.js';
import { cleanUp } from './helpers/cleanup.js';
import { freePort, hasIpv6 } from './helpers/network.js';

const timeoutMs = 10_000;

async function listen(t: TestContext, host: string, port: number, onConnection: (socket: Socket) => void) {
  const server: Server = createServer({ allowHalfOpen: true }, onConnection);
  cleanUp(t, () => server.close());
  await new Promise<void>((resolve, reject) => { server.on('error', reject).listen(port, host, resolve); });
  return { server, port: (server.address() as AddressInfo).port };
}

async function relayTo(t: TestContext, port: number) {
  const relay = await startRelay(port);
  cleanUp(t, () => relay.close());
  return relay;
}

/** All that comes until the other side has finished. Unlike the consumers of Node, leaves the socket open. */
const readAll = (socket: Socket) => withTimeout(new Promise<Buffer>((resolve, reject) => {
  const chunks: Buffer[] = [];
  socket.on('data', (chunk) => chunks.push(chunk)).on('end', () => resolve(Buffer.concat(chunks)));
  socket.on('close', () => reject(new Error('the connection was cut'))).on('error', reject);
}), timeoutMs, 'Reading');

/** Sends this through the port, then gives what comes back. */
function say(port: number, message: string | Buffer): Promise<Buffer> {
  const socket = connect({ host: '127.0.0.1', port, allowHalfOpen: true });
  socket.end(message);
  return readAll(socket);
}

/** Answers once the client has finished, with who it is and what it was told. */
const answerAs = (name: string) => async (socket: Socket) => { socket.end(`${name}: ${await readAll(socket)}`); };

test('a relay reaches a server on either address of localhost, even one that has changed', async (t) => {
  const port = await freePort();
  const relay = await relayTo(t, port);
  for (const host of ['127.0.0.1', ...(hasIpv6 ? ['::1'] : []), '127.0.0.1']) {
    const { server } = await listen(t, host, port, answerAs(host));
    assert.equal(String(await say(relay.port, 'hello')), `${host}: hello`);
    await new Promise((resolve) => { server.close(resolve); });
  }
});

test('a relay loses nothing of what a client has said and ended before the server is reached', async (t) => {
  const { port } = await listen(t, '127.0.0.1', 0, answerAs('server'));
  const relay = await relayTo(t, port);
  const client = spawn(process.execPath, ['-e', `
    const socket = require('node:net').connect({ port: ${relay.port}, host: '127.0.0.1', allowHalfOpen: true });
    socket.end('hello');
    socket.pipe(process.stdout);
  `], { stdio: ['ignore', 'pipe', 'inherit'] });
  cleanUp(t, () => client.kill());
  const answer = text(client.stdout);
  await sleep(5);
  // Meanwhile, the client connects and says everything: the relay then finds it all at once.
  for (const end = performance.now() + 600; performance.now() < end;);
  assert.equal(await withTimeout(answer, timeoutMs, 'The answer'), 'server: hello');
});

test('without a server, a relay ends the connection, and reaches the server that comes later', async (t) => {
  const port = await freePort();
  const relay = await relayTo(t, port);
  // Depending on the system, this looks like an answer that is empty, or like a connection that was cut.
  const answer = await say(relay.port, 'hello').catch(({ message }: Error) => {
    assert.match(message, /ECONNRESET|the connection was cut/);
    return '';
  });
  assert.equal(String(answer), '');
  await listen(t, '127.0.0.1', port, answerAs('late'));
  assert.equal(String(await say(relay.port, 'hello')), 'late: hello');
});

test('a relay passes large contents both ways, and tells each side that the other has gone', async (t) => {
  const content = Buffer.alloc(5_000_000, 'cdphone ');
  let left: Promise<unknown> | undefined;
  const { port } = await listen(t, '127.0.0.1', 0, async (socket) => {
    left = new Promise((resolve) => { socket.on('close', resolve); });
    await readAll(socket).then((copy) => socket.end(copy), () => {});
  });
  const relay = await relayTo(t, port);
  assert.ok(content.equals(await say(relay.port, content)));

  const gone = connect(relay.port, '127.0.0.1').on('error', () => {});
  await once(gone, 'connect');
  const before = left;
  while (left === before) await new Promise(setImmediate);
  gone.resetAndDestroy();
  await withTimeout(left!, timeoutMs, 'The end of the other side');
});

test('closing a relay ends its connections and frees its port', async (t) => {
  const { port } = await listen(t, '127.0.0.1', 0, (socket) => { socket.on('error', () => {}).write('ready'); });
  const relay = await startRelay(port);
  const socket = connect(relay.port, '127.0.0.1').on('error', () => {});
  await once(socket, 'data');
  const ended = once(socket, 'close');
  await relay.close();
  await withTimeout(ended, timeoutMs, 'The end of the connection');
  assert.equal(await isTaken(relay.port), false);
});
