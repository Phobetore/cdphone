import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect, createServer, Server, type AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { connectedPorts, firstFreePort, isTaken, listenOnLocalhost, parseConnections } from '../src/core/ports.js';
import { cleanUp } from './helpers/cleanup.js';
import { failsWith } from './helpers/errors.js';
import { hasIpv6 } from './helpers/network.js';

/** Takes a port, and returns its number. */
async function take(t: TestContext, host = '127.0.0.1', port = 0): Promise<number> {
  const server = createServer();
  cleanUp(t, () => server.close());
  await new Promise<void>((resolve, reject) => server.on('error', reject).listen(port, host, resolve));
  return (server.address() as AddressInfo).port;
}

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

test('connectedPorts gives the ports where a program is connected, and not those where one only listens', async (t) => {
  const [used, unused] = [await take(t), await take(t)];
  assert.deepEqual(await connectedPorts([used, unused]), []);
  const client = connect(used, '127.0.0.1');
  cleanUp(t, () => client.destroy());
  await once(client, 'connect');
  assert.deepEqual(await connectedPorts([unused, used]), [used]);
});

test('parseConnections reads the table of each system, whatever its language', () => {
  const windows = [
    'Aktive Verbindungen', '', '  Proto  Lokale Adresse         Remoteadresse          Status           PID',
    '  TCP    127.0.0.1:9222         0.0.0.0:0              ABHÖREN         4988',
    '  TCP    127.0.0.1:9223         127.0.0.1:56237        HERGESTELLT     4988',
    '  TCP    127.0.0.1:9224         127.0.0.1:54925        WARTEND         0',
    '  TCP    [::1]:9225             [::1]:56238            HERGESTELLT     12', '',
  ].join('\r\n');
  const linux = [
    '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
    '   0: 0100007F:2406 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 31 1 0 100 0 0 10 0',
    '  12: 0100007F:2407 0100007F:DBAD 01 00000000:00000000 00:00000000 00000000  1000        0 32 1 0 20 4 30 10 -1',
    '  13: 0100007F:2408 0100007F:D68D 06 00000000:00000000 03:00001750 00000000     0        0 0 3 0', '',
  ].join('\n');
  const mac = [
    'Active Internet connections (including servers)',
    'Proto Recv-Q Send-Q  Local Address          Foreign Address        (state)    ',
    'tcp4       0      0  127.0.0.1.9223         127.0.0.1.56237        ESTABLISHED',
    'tcp4       0      0  127.0.0.1.9222         *.*                    LISTEN     ',
    'tcp4       0      0  127.0.0.1.9224         127.0.0.1.54925        TIME_WAIT  ', '',
  ].join('\n');
  assert.deepEqual([...parseConnections(windows, 'win32')], [9223, 9225]);
  assert.deepEqual([...parseConnections(linux, 'linux')], [9223]);
  assert.deepEqual([...parseConnections(mac, 'darwin')], [9223]);
});
