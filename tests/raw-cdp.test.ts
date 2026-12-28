import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFileSync, cpSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { closeTarget } from '../src/cdp/http.js';
import { startStaticServer } from '../src/serve/static.js';
import { chromeOrSkip, firstTabs, listTabs, sharedChrome, webglChrome } from './helpers/chrome.js';
import { cleanUp, type Cleanable } from './helpers/cleanup.js';
import { newProject } from './helpers/cli.js';
import { freePort } from './helpers/network.js';
import { html } from './helpers/page.js';
import { tempDir } from './helpers/system.js';

const EXAMPLES = join(import.meta.dirname, '..', 'examples');
const RUN_LIMIT_MS = 60_000;

/** Runs a copy of the script, in a directory where it can only import what comes with Node.js. */
async function runExample(t: Cleanable, port: number, address: string) {
  const script = join(tempDir(t), 'raw-cdp.mjs');
  copyFileSync(join(EXAMPLES, 'raw-cdp.mjs'), script);
  const { code, stdout, stderr } = await new Promise<{ code: unknown; stdout: string; stderr: string }>((resolve) => {
    execFile(process.execPath, [script, String(port), address], { timeout: RUN_LIMIT_MS }, (e, stdout, stderr) => {
      resolve({ code: e ? e.code : 0, stdout, stderr });
    });
  });
  assert.match(stdout, /^\{.*\}\n$/, stderr);
  return { code, stderr, out: JSON.parse(stdout) };
}

const idsOf = (tabs: { id: string }[]) => tabs.map(({ id }) => id);

/** A tab that is being closed can stay in the list for a moment. */
async function assertTabs(base: string, expected: string[]): Promise<void> {
  const deadline = Date.now() + 5000;
  let ids = idsOf(await listTabs(base));
  while (ids.length > expected.length && Date.now() < deadline) {
    await sleep(50);
    ids = idsOf(await listTabs(base));
  }
  assert.deepEqual(ids, expected);
}

test('the example of the raw protocol passes against the local gateway using raw CDP only', async (t) => {
  if (!chromeOrSkip(t)) return;
  const { dir, call } = await newProject(t, { local: { backends: ['swiftshader'] } });
  cpSync(join(EXAMPLES, 'pages'), join(dir, 'pages'), { recursive: true });
  const { data: { serve, targets } } = await call('up', '--no-android', '--serve', 'pages');
  const port = targets[0].gatewayPort;
  const base = `http://127.0.0.1:${port}`;
  const before = idsOf(await firstTabs(base));

  const { code, stderr, out } = await runExample(t, port, `http://localhost:${serve.port}/scene.html`);
  assert.deepEqual([code, stderr], [0, '']);
  assert.equal(out.ok, true);
  assert.match(out.renderer, /\w/);
  assert.equal(out.pixel.length, 4);
  assert.ok(out.screenshotBytes > 100);
  assert.ok(out.consoleLines >= 1);
  assert.equal(out.touchSeen, true);
  await assertTabs(base, before);
});

test('the example of the raw protocol exits 1 when the page draws something else, stays silent, or gets no touch', async (t) => {
  const chrome = await webglChrome(t);
  if (!chrome) return;
  const root = tempDir(t);
  cpSync(join(EXAMPLES, 'pages'), root, { recursive: true });
  const files = await startStaticServer({ root, port: 0 });
  cleanUp(t, () => files.close());
  const run = (page: string) => runExample(t, chrome.port, `http://localhost:${files.port}/${page}`);
  const before = idsOf(await listTabs(chrome.base));

  // The browser itself, without cdphone in between, shows that only the page makes the difference.
  assert.equal((await run('scene.html')).code, 0);

  const [drawn, touched] = [[102, 153, 51, 255], [[1, 2]]];
  for (const { pixel = drawn, touches = touched, isSilent = false } of [
    { pixel: [0, 0, 0, 255] }, { touches: [] }, { isSilent: true },
  ]) {
    const diagnostics = JSON.stringify({ renderer: 'none', pixel, touches });
    writeFileSync(join(root, 'other.html'), `<script>
      ${isSilent ? '' : 'console.log("here");'}
      window.__cdphone = { ready: Promise.resolve(), diagnostics: async () => (${diagnostics}) };
    </script>`);
    const { code, stderr, out: { screenshotBytes, ...rest } } = await run('other.html');
    assert.deepEqual([code, stderr], [1, ''], diagnostics);
    assert.ok(screenshotBytes > 100);
    assert.deepEqual(rest, {
      ok: false, renderer: 'none', pixel, consoleLines: isSilent ? 0 : 1, touchSeen: touches.length > 0,
    });
  }

  writeFileSync(join(root, 'broken.html'), `<script>
    window.__cdphone = { ready: Promise.reject(new Error('no WebGL2 here')) };
  </script>`);
  const broken = await run('broken.html');
  assert.deepEqual([broken.code, broken.out.ok], [1, false]);
  assert.match(broken.stderr, /no WebGL2 here/);
  await assertTabs(chrome.base, before);
});

test('the example of the raw protocol gives its result at once when the connection to the page is lost', async (t) => {
  const chrome = await sharedChrome(t);
  if (!chrome) return;
  const address = html('<title>loaded</title><script>window.__cdphone = { ready: new Promise(() => {}) };</script>');
  const running = runExample(t, chrome.port, address);
  // A tab already has its address while it loads. Closing it then would only cancel this.
  const loaded = async () => (await listTabs(chrome.base)).find(({ title }) => title === 'loaded');
  let tab = await loaded();
  for (const deadline = Date.now() + 10_000; !tab && Date.now() < deadline; await sleep(20)) tab = await loaded();
  assert.ok(tab, 'the page was not opened');
  const startedAt = Date.now();
  await closeTarget(chrome.base, tab.id, 5000);
  const { code, stderr, out } = await running;
  assert.deepEqual([code, out.ok], [1, false]);
  assert.match(stderr, /^The connection to ws:.* has ended\n$/);
  assert.ok(Date.now() - startedAt < 10_000);
});

test('the example of the raw protocol exits 1 and says why when no browser answers on the port', async (t) => {
  const port = await freePort();
  const { code, stderr, out } = await runExample(t, port, 'http://localhost/scene.html');
  assert.equal(code, 1);
  assert.match(stderr, new RegExp(`^GET http://127\\.0\\.0\\.1:${port}/json/version: .*ECONNREFUSED.*\n$`));
  assert.deepEqual(out, {
    ok: false, renderer: null, pixel: null, screenshotBytes: 0, consoleLines: 0, touchSeen: false,
  });
});
