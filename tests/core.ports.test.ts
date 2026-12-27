import assert from 'node:assert/strict';
import { createServer, Server, type AddressInfo } from 'node:net';
import { networkInterfaces } from 'node:os';
import { test, type TestContext } from 'node:test';
import { firstFreePort, isTaken, listenOnLocalhost } from '../src/core/ports.js';
import { cleanUp } from './helpers/cleanup.js';
import { failsWith } from './helpers/errors.js';

/** Takes a port, and returns its number. */
async function take(t: TestContext, host = '127.0.0.1', port = 0): Promise<number> {
  const server = createServer();
  cleanUp(t, () => server.close());
  await new Promise<void>((resolve, reject) => server.on('error', reject).listen(port, host, resolve));
  return (server.address() as AddressInfo).port;
}

const hasIpv6 = Object.values(networkInterfaces()).flat().some((known) => known?.address === '::1');

test('isTaken sees a program that listens on any of the addresses of localhost', async (t) => {
  for (const host of ['127.0.0.1', '0.0.0.0', ...(hasIpv6 ? ['::1', '::'] : [])]) {
    assert.equal(await isTaken(await take(t, host)), true, host);
  }
});

test('isTaken and firstFreePort leave the port free', async (t) => {
  const port = await firstFreePort(20_000);
  assert.ok(port >= 20_000);
  assert.equal(await isTaken(port), false);
  assert.equal(await take(t, '127.0.0.1', port), port);
});

test('firstFreePort skips the ports in use, whatever the address they are used on', async (t) => {
  // Looks for two ports in a row, as another program may have the second one.
  let first = await firstFreePort(20_000);
  while (await firstFreePort(first + 1) !== first + 1) first = await firstFreePort(first + 1);

  assert.equal(await firstFreePort(first), first);
  await take(t, '127.0.0.1', first);
  assert.equal(await firstFreePort(first), first + 1);
  await take(t, hasIpv6 ? '::1' : '0.0.0.0', first + 1);
  assert.ok(await firstFreePort(first) > first + 1);
});

/** Makes the system refuse a port, as Windows does for the ranges that it reserves, and returns its number. */
async function reservePort(t: TestContext): Promise<number> {
  const reserved = await firstFreePort(20_000);
  const { listen } = Server.prototype;
  t.mock.method(Server.prototype, 'listen', function (this: Server, port: number, ...rest: unknown[]) {
    if (port !== reserved) return Reflect.apply(listen, this, [port, ...rest]);
    process.nextTick(() => this.emit('error', Object.assign(new Error('listen EACCES'), { code: 'EACCES' })));
    return this;
  });
  return reserved;
}

test('firstFreePort skips a port that the system reserves, where nothing answers', async (t) => {
  const reserved = await reservePort(t);
  assert.ok(await firstFreePort(reserved) > reserved);
});

test('firstFreePort fails when no port is left', async (t) => {
  // If another program has it, or the system reserves it, it is not free either.
  await take(t, '127.0.0.1', 65_535).catch(() => {});
  await assert.rejects(firstFreePort(65_535), failsWith('port_in_use', /65535/));
});

/** Opens a server, and closes it at the end of the test even when it was expected to fail. */
function open(t: TestContext, port: number): Promise<number> {
  const server = createServer();
  cleanUp(t, () => server.close());
  return listenOnLocalhost(server, port);
}

test('listenOnLocalhost opens the port asked for, or any free port for 0', async (t) => {
  const port = await firstFreePort(20_000);
  assert.equal(await open(t, port), port);
  const chosen = await open(t, 0);
  assert.notEqual(chosen, 0);
  assert.equal(await isTaken(chosen), true);
});

test('listenOnLocalhost refuses a port in use, whatever the address it is used on', async (t) => {
  for (const host of ['127.0.0.1', '0.0.0.0', ...(hasIpv6 ? ['::1', '::'] : [])]) {
    const port = await take(t, host);
    await assert.rejects(open(t, port), failsWith('port_in_use', new RegExp(`${port} is already in use`)), host);
  }
});

test('listenOnLocalhost says when the system refuses the port', async (t) => {
  const reserved = await reservePort(t);
  await assert.rejects(open(t, reserved), failsWith('port_in_use', new RegExp(`refuses to open port ${reserved}`)));
});
