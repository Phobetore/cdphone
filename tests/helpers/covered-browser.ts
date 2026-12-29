import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createContext, runInContext, type Context } from 'node:vm';
import { WebSocketServer, type WebSocket } from 'ws';
import { cleanUp, type Cleanable } from './cleanup.js';

/** An image of 3 × 2 pixels. */
export const PIXELS = 'iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAC0lEQVR4nGNgwAQAABQAAX3+Hu4AAAAASUVORK5CYII=';

type Listener = () => void;

/** A tab, with what its page believes. Each script world has its own global object, and they share the document. */
interface Tab {
  id: string;
  url: string;
  isVisible: boolean;
  /** How many times the page has become visible or hidden, with its first state. */
  changes: number;
  worlds: Map<string, { id: number; scope: Context }>;
  /** What waits for an image, which takes some time to draw. */
  frames: { draw: Listener; isReady: boolean }[];
}

interface Message { id: number; method: string; params?: Record<string, any> }

/**
 * The browser of a phone, whose application can go behind another one. It was written after a real one:
 *
 * - Behind another application, the page in front says that it is hidden, and draws nothing.
 * - Once a tab is asked to come to the front there, or a new one opens, its page says that it is visible. Android has
 *   left the application where it was all the same, so that the page still draws nothing: no animation frame comes, and
 *   neither an image nor a touch gets an answer.
 * - This lasts until the application really comes back, for example through adb. The page then takes the touches that
 *   wait for it, except those of the connections that were closed meanwhile.
 * - It lists first the tab that was opened or shown last.
 *
 * The scripts that it is sent run for real, in a page that has nothing more than what the tests need.
 */
export async function coveredBrowser(t: Cleanable, app: string) {
  const tabs: Tab[] = [];
  let front: Tab | undefined;
  let focused: Tab | undefined;
  let isInFront = true;
  let lastId = 0;
  /** What was asked to show a tab while the application was behind. */
  const tooEarly: string[] = [];
  const touches: string[] = [];
  /** The connections that have a finger on their page. */
  const touching = new WeakSet<WebSocket>();
  let load = async (_url: string) => {};
  /** How many expressions the pages were asked to run. */
  let questions = 0;
  /** What to do just before some messages are answered, by method. */
  const interruptions = new Map<string, Listener>();
  /** How long a page takes to draw an image. */
  let frameMs = 5;
  /** Chrome stops counting at 50 how many times a page has changed, and older versions do not count at all. */
  let countLimit = 50;

  const draws = (tab: Tab) => tab === front && isInFront;
  const draw = (tab: Tab) => {
    if (!draws(tab)) return;
    const ready = tab.frames.filter(({ isReady }) => isReady);
    tab.frames = tab.frames.filter(({ isReady }) => !isReady);
    for (const frame of ready) frame.draw();
  };
  const nextImage = (tab: Tab) => new Promise<void>((resolve) => {
    const frame = { draw: resolve, isReady: false };
    tab.frames.push(frame);
    setTimeout(() => {
      frame.isReady = true;
      draw(tab);
    }, frameMs).unref();
  });
  const setVisible = (tab: Tab | undefined, isVisible: boolean) => {
    if (!tab || tab.isVisible === isVisible) return;
    tab.isVisible = isVisible;
    tab.changes++;
  };
  const show = (tab: Tab, what: string) => {
    if (!isInFront) tooEarly.push(what);
    if (front !== tab) {
      setVisible(front, false);
      tabs.unshift(...tabs.splice(tabs.indexOf(tab), 1));
    }
    front = tab;
    // The address bar takes the focus with a new tab.
    focused = what === 'Page.bringToFront' ? tab : undefined;
    setVisible(tab, true);
    draw(tab);
  };
  const addTab = (url: string, what: string): Tab => {
    const tab: Tab = { id: `${tabs.length + 1}`, url, isVisible: false, changes: 1, worlds: new Map(), frames: [] };
    tabs.push(tab);
    show(tab, what);
    return tab;
  };
  const worldOf = (tab: Tab, name: string) => {
    const known = tab.worlds.get(name);
    if (known) return known;
    const world = { id: ++lastId, scope: createContext({
      document: {
        readyState: 'complete',
        get hidden() { return !tab.isVisible; },
        get visibilityState() { return tab.isVisible ? 'visible' : 'hidden'; },
      },
      location: { href: tab.url },
      performance: {
        getEntriesByType: (type: string) => (
          Array(type === 'visibility-state' ? Math.min(tab.changes, countLimit) : 0).fill({})
        ),
      },
      requestAnimationFrame: (frame: Listener) => { void nextImage(tab).then(frame); },
      setTimeout,
    }) };
    tab.worlds.set(name, world);
    return world;
  };

  const onPage = async (tab: Tab, { method, params = {} }: Message, socket: WebSocket): Promise<object> => {
    const interrupt = interruptions.get(method);
    interruptions.delete(method);
    interrupt?.();
    switch (method) {
      case 'Page.bringToFront':
        show(tab, method);
        return {};
      case 'Page.getFrameTree':
        return { frameTree: { frame: { id: tab.id, url: tab.url } } };
      case 'Page.createIsolatedWorld':
        return { executionContextId: worldOf(tab, params.worldName).id };
      case 'Runtime.evaluate': {
        questions++;
        const { contextId = worldOf(tab, '').id, expression } = params;
        const world = [...tab.worlds.values()].find(({ id }) => id === contextId);
        if (!world) throw new Error('Cannot find context with specified id');
        try {
          const value: unknown = await runInContext(expression, world.scope);
          return { result: { type: typeof value, value } };
        } catch (e) {
          const text = String(e);
          return { result: { type: 'object' }, exceptionDetails: { text, lineNumber: 0 } };
        }
      }
      case 'Page.navigate': {
        const loaderId = `loader ${++lastId}`;
        await load(params.url);
        Object.assign(tab, { url: params.url, changes: 1, frames: [] });
        tab.worlds.clear();
        for (const [event, details] of [
          ['Page.frameNavigated', { frame: { id: tab.id, loaderId, url: tab.url } }], ['Page.loadEventFired', {}],
        ]) socket.send(JSON.stringify({ method: event, params: details }));
        return { frameId: tab.id, loaderId };
      }
      case 'Page.captureScreenshot':
        await nextImage(tab);
        return { data: PIXELS };
      case 'Page.getLayoutMetrics':
        return { visualViewport: { clientWidth: 3, clientHeight: 2, scale: 1 } };
      case 'Input.dispatchTouchEvent':
        if (params.type === 'touchStart') touching.add(socket);
        else if (!touching.has(socket)) throw new Error('Must send a TouchStart first to start a new touch.');
        if (['touchEnd', 'touchCancel'].includes(params.type)) touching.delete(socket);
        await nextImage(tab);
        if (socket.readyState === socket.OPEN) touches.push(params.type);
        return {};
      default:
        return {};
    }
  };
  const onBrowser = async ({ method, params = {} }: Message): Promise<object> => {
    if (method === 'Target.createTarget') return { targetId: addTab(params.url, method).id };
    if (method === 'Target.activateTarget') show(tabs.find(({ id }) => id === params.targetId)!, method);
    return {};
  };

  const server = createServer((req, res) => {
    const [, , command = '', id = ''] = (req.url ?? '').split('/');
    const { port } = server.address() as AddressInfo;
    const at = (path: string) => `ws://127.0.0.1:${port}/devtools/${path}`;
    if (command === 'version') {
      res.end(JSON.stringify({
        Browser: 'Chrome/139.0.0.0', 'Android-Package': app, webSocketDebuggerUrl: at('browser'),
      }));
    } else if (command === 'list') {
      res.end(JSON.stringify(tabs.map((tab) => (
        { id: tab.id, type: 'page', title: '', url: tab.url, webSocketDebuggerUrl: at(`page/${tab.id}`) }
      ))));
    } else if (command === 'activate') {
      show(tabs.find((tab) => tab.id === id)!, '/json/activate');
      res.end('Target activated');
    } else {
      res.writeHead(500).end('Could not create new page.');
    }
  });
  const sockets = new WebSocketServer({ server });
  sockets.on('connection', (socket, { url = '' }) => {
    const tab = tabs.find(({ id }) => url === `/devtools/page/${id}`);
    socket.on('message', async (data) => {
      const message = JSON.parse(String(data)) as Message;
      const answer = await (tab ? onPage(tab, message, socket) : onBrowser(message)).then(
        (result) => ({ result }), (e: Error) => ({ error: { code: -32000, message: e.message } }),
      );
      socket.send(JSON.stringify({ id: message.id, ...answer }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanUp(t, () => {
    for (const client of sockets.clients) client.terminate();
    server.close();
    server.closeAllConnections();
  });

  addTab('https://user.example/', 'the first tab');
  return {
    port: (server.address() as AddressInfo).port,
    tooEarly,
    touches,
    get questions() { return questions; },
    get urls() { return tabs.map(({ url }) => url); },
    /** The address of the page that can be seen, if any. */
    get onScreen() { return isInFront ? front?.url : undefined; },
    /** The address of the page that has the focus. Many games stop without it. */
    get focused() { return focused?.url; },
    /** How many connections its pages have. */
    get connections() { return sockets.clients.size; },
    /** What a page believes, without asking it anything through the protocol. */
    believesVisible: (url: string) => tabs.find((tab) => tab.url === url)!.isVisible,
    leave: () => {
      isInFront = false;
      setVisible(front, false);
    },
    comeBack: () => {
      isInFront = true;
      setVisible(front, true);
      if (front) draw(front);
    },
    /** Does this during each load, before the page changes. */
    whileLoading: (work: typeof load) => { load = work; },
    /** Does this the next time that a page receives this message, before it is answered. */
    interrupt: (method: string, work: Listener) => { interruptions.set(method, work); },
    drawEvery: (ms: number) => { frameMs = ms; },
    countUpTo: (limit: number) => { countLimit = limit; },
    /** Cuts every connection, as a browser that is closed. */
    hangUp: () => { for (const client of sockets.clients) client.terminate(); },
  };
}
