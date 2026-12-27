import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { TestContext } from 'node:test';
import { closeTarget, newTarget } from '../../src/cdp/http.js';
import type { LaunchedChrome } from '../../src/drivers/local-chrome.js';
import { PageSession } from '../../src/pages/page-session.js';
import { sharedChrome } from './chrome.js';
import { cleanUp } from './cleanup.js';

const timeoutMs = 10_000;

/** A session on a new tab, of the browser shared by the test file unless told otherwise. */
export async function openPage(t: TestContext, chrome?: LaunchedChrome) {
  chrome ??= await sharedChrome(t);
  if (!chrome) return undefined;
  const { base } = chrome;
  const target = await newTarget(base, 'about:blank', timeoutMs);
  const wsUrl = target.webSocketDebuggerUrl;
  const closeTab = () => closeTarget(base, target.id, timeoutMs);
  const page = await PageSession.attach(wsUrl, { timeoutMs });
  cleanUp(t, async () => {
    await page.close();
    await closeTab().catch(() => {});
  });
  const valueOf = async (expression: string) => (await page.evaluate(expression, { timeoutMs })).value;
  return { page, wsUrl, closeTab, valueOf };
}

export const html = (content: string) => `data:text/html;charset=utf-8,${encodeURIComponent(content)}`;

/** Serves each page at its path, and returns the address of the site. */
export async function serve(t: TestContext, pages: Record<string, string | RequestListener>): Promise<string> {
  // Chrome asks for an icon on its own, and a 404 would show up in the console.
  const routes: typeof pages = { '/favicon.ico': '', ...pages };
  const server = createServer((req, res) => {
    const route = routes[req.url ?? ''];
    if (typeof route === 'function') return route(req, res);
    res.statusCode = route === undefined ? 404 : 200;
    res.setHeader('content-type', 'text/html').end(route);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanUp(t, () => {
    server.close();
    server.closeAllConnections();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
