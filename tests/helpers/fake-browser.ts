import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import WebSocket, { WebSocketServer } from 'ws';
import { connectToBrowser } from '../../src/cdp/browser.js';
import { MAX_PAYLOAD } from '../../src/cdp/client.js';
import { getVersion, listTargets, newTarget } from '../../src/cdp/http.js';
import { cleanUp } from './cleanup.js';
import { tempDir } from './system.js';

/** A DevTools endpoint that behaves as told with each connection. Returns its port. */
export async function fakeBrowser(
  t: Parameters<typeof cleanUp>[0],
  onConnection: (socket: WebSocket, path: string) => void,
): Promise<number> {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, maxPayload: MAX_PAYLOAD });
  cleanUp(t, () => {
    server.close();
    for (const client of server.clients) client.terminate();
  });
  server.on('connection', (socket, { url = '' }) => onConnection(socket, url));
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

/**
 * A real browser that behaves like Chrome for Android in what matters to the tabs. It gives these ones, in the order of
 * their opening, a number for an id. It opens a tab only through a connection to the browser itself, always in front,
 * and after "opensAfterMs". With "refuses", it opens none, with "isMute", the new one never answers, and with
 * "listsOnce", the list of the tabs is only given once. With "hasSpare", it keeps a page of its own, which has no
 * address and answers nothing, and tells of it like of the others. With "createsAfterMs", it also opens a tab by HTTP,
 * after this time.
 */
export async function browserOfPhone(
  t: TestContext,
  base: string,
  tabs: string[],
  { opensAfterMs = 0, refuses = false, isMute = false, listsOnce = false, hasSpare = false, createsAfterMs }: {
    opensAfterMs?: number; refuses?: boolean; isMute?: boolean; listsOnce?: boolean; hasSpare?: boolean;
    createsAfterMs?: number;
  } = {},
) {
  const timeoutMs = 30_000;
  const spareId = '517';
  const spare = {
    targetId: spareId, type: 'page', title: '', url: '', attached: false,
    // Playwright leaves out the pages that have none.
    browserContextId: hasSpare ? await defaultContextOf(base) : undefined,
  };
  /** What the page kept ready was asked, and has not answered. */
  let unanswered: (() => void)[] = [];
  let isSpareMute = true;
  const askSpare = (client: WebSocket, { id, sessionId }: { id: number; sessionId?: string }) => {
    const answer = () => client.send(JSON.stringify({ id, result: {}, sessionId }));
    if (isSpareMute) unanswered.push(answer);
    else answer();
  };
  /** The tabs opened through it. */
  const opened: string[] = [];
  /** The requests that change something, such as "activate 1", and the connections to the page kept ready. */
  const asked: string[] = [];
  let lists = 0;
  const server = createServer(async (req, res) => {
    const [, , command = '', id = ''] = (req.url ?? '').split('/');
    if (command === 'version') {
      const { port } = server.address() as AddressInfo;
      const webSocketDebuggerUrl = `ws://127.0.0.1:${port}/devtools/browser`;
      res.end(JSON.stringify({ ...await getVersion(base, timeoutMs), webSocketDebuggerUrl }));
    } else if (command === 'list' && !(listsOnce && lists++ > 0)) {
      // Not after the wait: the test can end meanwhile, and the server with it.
      const { port } = server.address() as AddressInfo;
      const listed = (await listTargets(base, timeoutMs)).filter((tab) => [...tabs, ...opened].includes(tab.id));
      const webSocketDebuggerUrl = `ws://127.0.0.1:${port}/devtools/page/${spareId}`;
      const listedSpare = { id: spareId, type: 'page', title: '', url: spare.url, webSocketDebuggerUrl };
      res.end(JSON.stringify([...(hasSpare ? [listedSpare] : []), ...listed.map((tab) => {
        const i = tabs.indexOf(tab.id);
        return i < 0 ? tab : { ...tab, id: `${i + 1}` };
      })]));
    } else if (command.startsWith('new') && createsAfterMs !== undefined) {
      await sleep(createsAfterMs);
      const tab = await newTarget(base, 'about:blank', timeoutMs);
      opened.push(tab.id);
      res.end(JSON.stringify(tab));
    } else if (command === 'activate' || command === 'close') {
      asked.push(`${command} ${opened.includes(id) ? 'new' : id}`);
      const answer = await fetch(`${base}/json/${command}/${tabs[Number(id) - 1] ?? id}`);
      res.writeHead(answer.status).end(await answer.text());
    } else {
      res.writeHead(500).end('Could not create new page.');
    }
  });
  const webSockets = new WebSocketServer({ server });
  webSockets.on('connection', async (client, { url = '' }) => {
    const isPage = url.startsWith('/devtools/page/');
    if (isPage && isMute) return;
    if (url.endsWith(spareId)) {
      asked.push('attach spare');
      client.on('message', (data) => askSpare(client, JSON.parse(String(data)) as { id: number }));
      return;
    }
    client.pause();
    const { webSocketDebuggerUrl } = await getVersion(base, timeoutMs);
    const upstream = new WebSocket(isPage ? `${base.replace('http', 'ws')}${url}` : webSocketDebuggerUrl!);
    client.on('close', () => upstream.close());
    upstream.on('close', () => client.close());
    upstream.on('error', () => client.terminate());
    upstream.on('open', () => client.resume());
    upstream.on('message', (data) => {
      const answer = JSON.parse(String(data)) as { result?: { targetId?: string; targetInfos?: object[] } };
      const { targetId, targetInfos } = answer.result ?? {};
      if (targetId) opened.push(targetId);
      if (hasSpare) targetInfos?.push(spare);
      client.send(JSON.stringify(answer));
    });
    client.on('message', async (data) => {
      const message = JSON.parse(String(data)) as {
        id: number; method: string; params: { url: string }; sessionId?: string;
      };
      if (message.sessionId === spareId) {
        askSpare(client, message);
        return;
      }
      const tell = (method: string, more = {}) => {
        client.send(JSON.stringify({ method, params: { targetInfo: spare, ...more } }));
      };
      if (hasSpare && message.method === 'Target.setDiscoverTargets') tell('Target.targetCreated');
      if (hasSpare && message.method === 'Target.setAutoAttach' && !message.sessionId && !isPage) {
        tell('Target.attachedToTarget', { sessionId: spareId, waitingForDebugger: false });
      }
      if (message.method === 'Target.createTarget') {
        if (refuses) {
          client.send(JSON.stringify({ id: message.id, error: { code: -32000, message: 'Could not create a Tab' } }));
          return;
        }
        message.params = { url: message.params.url };
        await sleep(opensAfterMs);
      }
      upstream.send(JSON.stringify(message));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanUp(t, () => {
    for (const client of webSockets.clients) client.terminate();
    server.close();
    server.closeAllConnections();
  });
  return {
    port: (server.address() as AddressInfo).port,
    opened,
    asked,
    /** Makes the page kept ready answer what it was asked, and what it will be. */
    wakeSpare: () => {
      isSpareMute = false;
      for (const answer of unanswered.splice(0)) answer();
    },
    /** Gives an address to this page, which goes on without answering. */
    sendSpareTo: (url: string) => {
      spare.url = url;
      const message = { method: 'Target.targetInfoChanged', params: { targetInfo: spare } };
      for (const client of webSockets.clients) client.send(JSON.stringify(message));
    },
  };
}

/** What the tabs of the user have in common, for a client of the browser. */
async function defaultContextOf(base: string): Promise<string | undefined> {
  const browser = await connectToBrowser(base, 30_000);
  try {
    type Infos = { targetInfos: { type: string; browserContextId?: string }[] };
    const { targetInfos } = await browser.send<Infos>('Target.getTargets');
    return targetInfos.find(({ type }) => type === 'page')?.browserContextId;
  } finally {
    await browser.close();
  }
}
