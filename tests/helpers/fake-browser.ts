import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { WebSocketServer, type WebSocket } from 'ws';
import { MAX_PAYLOAD } from '../../src/cdp/client.js';
import { cleanUp } from './cleanup.js';
import { tempDir } from './system.js';

/** A DevTools endpoint that behaves as told with each connection. Returns its port. */
export async function fakeBrowser(
  t: Parameters<typeof cleanUp>[0],
  onConnection: (socket: WebSocket) => void,
): Promise<number> {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, maxPayload: MAX_PAYLOAD });
  cleanUp(t, () => {
    server.close();
    for (const client of server.clients) client.terminate();
  });
  server.on('connection', onConnection);
  await new Promise((resolve) => server.once('listening', resolve));
  return (server.address() as AddressInfo).port;
}

/** A profile left behind, with the process of its browser and a DevTools endpoint that answers as told. */
export async function fakeOrphan(
  t: TestContext,
  answer: (method: string, pid: number, disconnect: () => void) => object | Promise<object>,
) {
  const browser = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  cleanUp(t, () => browser.kill());
  const { pid } = browser;
  assert.ok(pid);

  const port = await fakeBrowser(t, (socket) => {
    browser.once('exit', () => socket.terminate());
    socket.on('message', async (data) => {
      const { id, method } = JSON.parse(String(data)) as { id: number; method: string };
      socket.send(JSON.stringify({ id, ...await answer(method, pid, () => socket.close()) }));
    });
  });

  const profileRoot = tempDir(t);
  const profile = join(profileRoot, 'cdphone-chrome-fake');
  mkdirSync(profile);
  writeFileSync(join(profile, 'DevToolsActivePort'), `${port}\n/devtools/browser/00000000-0000-0000-0000-000000000000`);
  return { pid, profileRoot };
}
