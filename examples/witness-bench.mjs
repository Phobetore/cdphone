// Drives examples/pages/scene.html with the DevTools Protocol alone, like any script written for a Chrome started with
// --remote-debugging-port. It needs nothing but Node.js: if it passes on the port of a target, so can other scripts.
//
//   node examples/witness-bench.mjs <port> <address of scene.html>
import { setTimeout as sleep } from 'node:timers/promises';

const LIMIT_MS = 30_000;
const TOUCH_LIMIT_MS = 2000;
const POLL_MS = 100;
/** What scene.html draws at its centre: red, green, blue, alpha. */
const CENTRE = [102, 153, 51, 255];

/** The browser has answered a command with an error, as opposed to a lost connection. */
class Refusal extends Error {}

const [port, address] = process.argv.slice(2);
const result = { ok: false, renderer: null, pixel: null, screenshotBytes: 0, consoleLines: 0, touchSeen: false };

try {
  if (!port || !URL.canParse(address)) throw new Error('Usage: node witness-bench.mjs <port> <address of scene.html>');
  await run();
  const { renderer, pixel, screenshotBytes, consoleLines, touchSeen } = result;
  const isDrawn = CENTRE.every((value, i) => Math.abs(value - pixel[i]) <= 1);
  result.ok = Boolean(renderer) && isDrawn && screenshotBytes > 100 && consoleLines > 0 && touchSeen;
} catch (e) {
  console.error(e.message);
}
console.log(JSON.stringify(result));
process.exitCode = result.ok ? 0 : 1;

async function run() {
  await ask('GET', '/json/version');
  const tab = await ask('PUT', '/json/new?about:blank');
  const closeTab = () => ask('GET', `/json/close/${tab.id}`);
  let page;
  try {
    page = await connect(tab.webSocketDebuggerUrl);
    await drive(page);
  } catch (e) {
    await closeTab().catch(() => {});
    throw e;
  } finally {
    page?.close();
  }
  await closeTab();
}

async function drive({ send, evaluate }) {
  await send('Runtime.enable');
  // The screen of a phone keeps its own size: cdphone ignores this one there, and the script goes on.
  await send('Emulation.setDeviceMetricsOverride', { width: 412, height: 915, deviceScaleFactor: 1, mobile: true });

  const { href: url } = new URL(address);
  const { errorText } = await send('Page.navigate', { url });
  if (errorText) throw new Error(`Cannot load ${url}: ${errorText}`);
  const isLoaded = () => (
    evaluate(`location.href === ${JSON.stringify(url)} && document.readyState === 'complete'`).catch((e) => {
      // For a moment, one page takes the place of the other, and there is none to answer.
      if (e instanceof Refusal) return false;
      throw e;
    })
  );
  while (!await isLoaded()) await sleep(POLL_MS);
  await evaluate('__cdphone.ready');

  await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 100, y: 200 }] });
  await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  for (const end = Date.now() + TOUCH_LIMIT_MS; ; await sleep(POLL_MS)) {
    const { renderer, pixel, touches } = await evaluate('__cdphone.diagnostics()');
    Object.assign(result, { renderer, pixel, touchSeen: touches.length > 0 });
    if (result.touchSeen || Date.now() > end) break;
  }

  const { data } = await send('Page.captureScreenshot', { format: 'png' });
  result.screenshotBytes = Buffer.from(data, 'base64').length;
}

async function ask(method, path) {
  const url = `http://127.0.0.1:${port}${path}`;
  let answer;
  try {
    answer = await fetch(url, { method, signal: AbortSignal.timeout(LIMIT_MS) });
  } catch (e) {
    throw new Error(`${method} ${url}: ${e.cause?.message ?? e.message}`);
  }
  const text = await answer.text();
  if (!answer.ok) throw new Error(`${method} ${url} answered ${answer.status}: ${text}`);
  // The answer to /json/close is a sentence.
  return path.startsWith('/json/close/') ? text : JSON.parse(text);
}

async function connect(url) {
  const socket = new WebSocket(url);
  const opened = Promise.withResolvers();
  const calls = new Map([[0, opened]]);
  let problem;
  const end = (message) => {
    clearTimeout(limit);
    problem ??= new Error(message);
    for (const { reject } of calls.values()) reject(problem);
    socket.close();
  };
  const limit = setTimeout(() => end(`The bench did not finish within ${LIMIT_MS} ms`), LIMIT_MS);
  socket.onopen = opened.resolve;
  socket.onclose = () => end(`The connection to ${url} has ended`);
  socket.onmessage = ({ data }) => {
    const { id, method, result: value, error } = JSON.parse(data);
    if (method === 'Runtime.consoleAPICalled') result.consoleLines++;
    const call = calls.get(id);
    if (error) call?.reject(new Refusal(error.message));
    else call?.resolve(value);
    calls.delete(id);
  };
  await opened.promise;

  let lastId = 0;
  const send = (method, params = {}) => {
    if (problem) return Promise.reject(problem);
    const call = Promise.withResolvers();
    const id = ++lastId;
    calls.set(id, call);
    socket.send(JSON.stringify({ id, method, params }));
    return call.promise;
  };
  const evaluate = async (expression) => {
    const options = { expression, awaitPromise: true, returnByValue: true };
    const { result: { value }, exceptionDetails } = await send('Runtime.evaluate', options);
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return value;
  };
  return { send, evaluate, close: () => end('The connection was closed') };
}
