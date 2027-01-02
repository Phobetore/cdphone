import assert from 'node:assert/strict';
import type { RequestListener } from 'node:http';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { CdpClient } from '../src/cdp/client.js';
import { displayOf } from '../src/cdp/visibility.js';
import { ToolError, withTimeout } from '../src/core/errors.js';
import { cropPng, decodePng, pngSize } from '../src/core/png.js';
import { launchChrome } from '../src/drivers/local-chrome.js';
import { gestureSteps, type Gesture } from '../src/pages/gestures.js';
import { PageSession } from '../src/pages/page-session.js';
import { chromeOrSkip } from './helpers/chrome.js';
import { cleanUp } from './helpers/cleanup.js';
import { failsWith } from './helpers/errors.js';
import { fakeBrowser } from './helpers/fake-browser.js';
import { html, openPage, serve } from './helpers/page.js';
import { png } from './helpers/png.js';
import { until } from './helpers/system.js';

// A slow computer can take more than 10 seconds to say that nothing answers at an address.
const timeoutMs = 30_000;

test('navigate to a data: URL then evaluate document.title', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  const { page } = opened;
  const url = html('<title>héllo & co</title>');
  assert.deepEqual(await page.navigate(url, { timeoutMs }), { url });
  assert.deepEqual(await page.evaluate('document.title', { timeoutMs }), { type: 'string', value: 'héllo & co' });
});

test('navigate to an unreachable host → navigation_failed', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  await assert.rejects(
    opened.page.navigate('http://127.0.0.1:1/', { timeoutMs }),
    failsWith('navigation_failed', /http:\/\/127\.0\.0\.1:1\/.*net::ERR_/),
  );
});

test('navigate to something that is not an address → navigation_failed', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  await assert.rejects(
    opened.page.navigate('index.html', { timeoutMs }),
    failsWith('navigation_failed', /index\.html/),
  );
});

test('navigate returns the address the page ended on', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  const site = await serve(t, {
    '/': (_req, res) => { res.writeHead(302, { location: '/hop' }).end(); },
    '/hop': '<script>location.replace("/end")</script>',
    '/end': '<title>end</title>',
    '/end?a=1': '<title>end</title>',
  });
  assert.deepEqual(await opened.page.navigate(`${site}/`, { timeoutMs }), { url: `${site}/end` });
  assert.equal(await opened.valueOf('document.title'), 'end');
  assert.deepEqual(await opened.page.navigate(`${site}/hop#top`, { timeoutMs }), { url: `${site}/end` });
  assert.deepEqual(await opened.page.navigate(`${site}/end?a=1#top`, { timeoutMs }), { url: `${site}/end?a=1#top` });
});

test('navigate loads the page again when the browser only moves to one of its anchors', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  const { page, valueOf } = opened;
  let visits = 0;
  const site = await serve(t, { '/': (_req, res) => {
    const visit = ++visits;
    if (visit > 4) res.destroy();
    else res.setHeader('content-type', 'text/html').end(`<p id="part"><script>console.log(${visit})</script>`);
  } });
  await page.navigate(`${site}/`, { timeoutMs });
  // The encoded address only comes from the page, once it has moved.
  for (const [i, [anchor, encoded]] of [['part', 'part'], ['part', 'part'], ['été', '%C3%A9t%C3%A9']].entries()) {
    const url = `${site}/#${encoded}`;
    await valueOf('window.isOld = true');
    assert.deepEqual(await page.navigate(`${site}/#${anchor}`, { timeoutMs }), { url });
    assert.deepEqual(await valueOf('[location.href, self.isOld ?? "new"]'), [url, 'new']);
    // Only what the new document has said is left.
    assert.deepEqual(page.console().entries.map(({ text }) => text), [`${i + 2}`]);
  }
  await assert.rejects(page.navigate(`${site}/#part`, { timeoutMs }), failsWith('navigation_failed', /net::ERR/));
});

test('navigate never sends a form again, whatever the way to the page that it has given', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  const { page, valueOf } = opened;
  const methods: string[] = [];
  const answer: RequestListener = ({ method = '' }, res) => {
    methods.push(method);
    res.setHeader('content-type', 'text/html')
      .end(`<title>${method} ${methods.length}</title><form method="post"><button>Send</button></form>`);
  };
  const site = await serve(t, { '/': answer });
  const go = async (end = '') => {
    assert.deepEqual(await page.navigate(`${site}/${end}`, { timeoutMs }), { url: `${site}/${end}` });
    assert.equal(await valueOf('document.title'), `GET ${methods.length}`);
  };
  const send = async (action = '') => {
    await valueOf(`document.forms[0].action = "${action}"; document.forms[0].submit()`);
    await until(async () => {
      const title = await valueOf('document.readyState === "complete" && document.title').catch(() => undefined);
      return title === `POST ${methods.length}`;
    }, 'the form is answered');
  };
  await go();
  await send();
  await go('#top');
  await send('#form');
  await go('#form');
  await send();
  // The page has moved by itself since, and is still the answer to the form.
  await valueOf('location.hash = "part"');
  await go('#part');
  await go('#part');
  await send();
  await go();
  assert.deepEqual(methods, ['GET', 'POST', 'GET', 'POST', 'GET', 'POST', 'GET', 'GET', 'POST', 'GET']);
});

test('navigate asks the server for a page that it loads again, even one that the browser could keep', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  let visits = 0;
  const site = await serve(t, { '/': (_req, res) => {
    const headers = { 'cache-control': 'max-age=600', 'content-type': 'text/html' };
    res.writeHead(200, headers).end(`<title>${++visits}</title>`);
  } });
  for (const visit of ['1', '2', '3']) {
    await opened.page.navigate(`${site}/#top`, { timeoutMs });
    assert.equal(await opened.valueOf('document.title'), visit);
  }
});

test('navigate to an anchor does not take another address set by the page for its arrival', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  const { page, valueOf } = opened;
  let noteBusy = () => {};
  const busy = new Promise<void>((resolve) => { noteBusy = resolve; });
  const site = await serve(t, {
    '/': '<p id="part">',
    '/busy': (_req, res) => {
      res.end();
      noteBusy();
    },
  });
  await page.navigate(`${site}/`, { timeoutMs });
  // The page is busy when the navigation is asked for, and changes its address before it moves.
  await valueOf(`setTimeout(() => {
    const request = new XMLHttpRequest();
    request.open('GET', '/busy', false);
    request.send();
    for (const end = performance.now() + 300; performance.now() < end;);
    history.replaceState(null, '', '#detour');
  }); 0`);
  await withTimeout(busy, timeoutMs, 'The request');
  assert.deepEqual(await page.navigate(`${site}/#part`, { timeoutMs }), { url: `${site}/#part` });
  assert.equal(await valueOf('location.href'), `${site}/#part`);
});

test('navigate to an anchor loads the page again even when it refuses to move, and gives its address', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  const { page, valueOf } = opened;
  const site = await serve(t, { '/': '<p id="part">' });
  await page.navigate(`${site}/#top`, { timeoutMs });
  for (const limit of [timeoutMs, 3000]) {
    await valueOf('navigation.addEventListener("navigate", (e) => e.preventDefault()); window.isOld = true');
    const { url } = await page.navigate(`${site}/#part`, { timeoutMs: limit });
    assert.deepEqual(await valueOf('[location.href, self.isOld ?? "new"]'), [url, 'new']);
  }
});

test('navigate does not take the load of the page being left for that of the new one', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  let finishLeaving = () => {};
  const site = await serve(t, {
    '/leaving': '<img src="/slow.png">',
    '/slow.png': (_req, res) => { finishLeaving = () => { res.end(); }; },
    '/arriving': (_req, res) => {
      finishLeaving();
      setTimeout(() => res.setHeader('content-type', 'text/html').end('<img src="/late.png">'), 500);
    },
    '/late.png': (_req, res) => { setTimeout(() => res.end(), 300); },
  });
  await assert.rejects(
    opened.page.navigate(`${site}/leaving`, { timeoutMs: 1000 }),
    failsWith('timeout', /Loading .*\/leaving did not finish within 1000 ms/),
  );
  await opened.page.navigate(`${site}/arriving`, { timeoutMs });
  assert.equal(await opened.valueOf('location.pathname + " " + document.readyState'), '/arriving complete');
});

test('navigate fails at once when the tab closes before the page has loaded', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  const site = await serve(t, {
    '/': '<img src="/never.png">',
    '/never.png': () => { opened.closeTab().catch(() => {}); },
  });
  const started = Date.now();
  await assert.rejects(opened.page.navigate(site, { timeoutMs }), failsWith('browser_not_running'));
  assert.ok(Date.now() - started < 5000);
});

test('waitFor expression resolves when the page sets a flag after 300 ms', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  // Until then the expression throws, as "app" does not exist.
  const url = html('<script>setTimeout(() => { window.app = { scene: document.body }; }, 300)</script>');
  // The expression is tried several times.
  for (const waitFor of ['app.scene', 'const { app } = window; app?.scene']) {
    await opened.page.navigate(url, { waitFor, timeoutMs });
    assert.equal(await opened.valueOf('typeof window.app'), 'object');
  }
});

test('waitFor: true awaits window.__cdphone.ready', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  const { page, valueOf } = opened;
  const hook = (executor: string) => html(`<script>window.__cdphone = { ready: new Promise(${executor}) }</script>`);

  await page.navigate(hook('(done) => setTimeout(() => { window.drawn = true; done(); }, 300)'), {
    waitFor: true, timeoutMs,
  });
  assert.equal(await valueOf('window.drawn'), true);

  await assert.rejects(
    page.navigate(hook('(_, fail) => fail(new Error("no shader"))'), { waitFor: true, timeoutMs }),
    failsWith('page_exception', /no shader/),
  );

  await page.navigate(html('no hook here'), { waitFor: true, timeoutMs });
});

test('waitFor never true → timeout within timeoutMs', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  for (const [waitFor, message] of [
    ['window.never', /^Waiting for window\.never did not finish within 700 ms$/],
    ['never.ready', /^Waiting for never\.ready \(.*never is not defined\) did not finish within 700 ms$/],
    ['new Promise(() => {})', /did not finish within 700 ms$/],
  ] as const) {
    const started = Date.now();
    await assert.rejects(
      opened.page.navigate(html('x'), { waitFor, timeoutMs: 700 }),
      failsWith('timeout', message),
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 650 && elapsed < 2000, `${waitFor}: ${elapsed} ms`);
  }
});

test('an operation ends at once when its signal is aborted, and the page can still be used', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  const { page, wsUrl, valueOf } = opened;
  const site = await serve(t, { '/mute': () => {}, '/slow': '<img src="/mute">', '/ok': '<title>ok</title>' });
  await page.navigate(touchRecorder, { timeoutMs });
  const slowObject = `({ get late() {
    for (const end = performance.now() + 1500; performance.now() < end;);
    return 1;
  } })`;
  const long = 60_000;
  const operations: Record<string, (signal: AbortSignal) => Promise<unknown>> = {
    touch: (signal) => page.touch({ kind: 'hold', x: 40, y: 50, ms: 50_000 }, { timeoutMs: long, signal }),
    evaluate: (signal) => page.evaluate('new Promise(() => {})', { timeoutMs: long, signal }),
    copy: (signal) => page.evaluate(slowObject, { timeoutMs: long, signal }),
    navigate: (signal) => page.navigate(`${site}/mute`, { timeoutMs: long, signal }),
    load: (signal) => page.navigate(`${site}/slow`, { timeoutMs: long, signal }),
    waitFor: (signal) => page.navigate(`${site}/ok`, { waitFor: 'window.never', timeoutMs: long, signal }),
  };
  const isReason = (e: unknown) => e === reason;
  const reason = new ToolError('timeout', 'nobody waits any more');
  for (const [name, start] of Object.entries(operations)) {
    const controller = new AbortController();
    const ended = assert.rejects(start(controller.signal), isReason, name);
    await sleep(300);
    // The page that it waits for has to be there first, which can take longer.
    if (name === 'waitFor') await until(async () => await valueOf('document.title').catch(() => '') === 'ok', name);
    const aborted = Date.now();
    controller.abort(reason);
    await ended;
    assert.ok(Date.now() - aborted < 2000, name);
    if (name === 'touch') {
      await page.touch({ kind: 'tap', x: 10, y: 10 }, { timeoutMs });
      assert.deepEqual(await valueOf('seen.map(({ type }) => type)'), [
        'touchstart', 'touchcancel', 'touchstart', 'touchend',
      ]);
    }
  }
  assert.equal(await valueOf('document.title'), 'ok');

  const signal = AbortSignal.abort(reason);
  await assert.rejects(page.navigate('about:blank', { timeoutMs, signal }), isReason);
  await assert.rejects(page.screenshot({ timeoutMs, signal }), isReason);
  await assert.rejects(PageSession.attach(wsUrl, { timeoutMs, signal }), isReason);
  assert.equal(await valueOf('document.title'), 'ok');
});

test('evaluate counts as a user gesture, waitFor does not', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  await opened.page.navigate(html('<script>setTimeout(() => { window.settled = true; }, 250)</script>'), {
    waitFor: 'window.settled && (window.activeBefore = String(navigator.userActivation.hasBeenActive))', timeoutMs,
  });
  assert.equal(await opened.valueOf('activeBefore'), 'false');
  assert.equal(await opened.valueOf('navigator.userActivation.hasBeenActive'), true);
});

test('evaluate without userGesture leaves the page as if nobody had used it', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  const expression = 'navigator.userActivation.hasBeenActive';
  for (const [userGesture, value] of [[false, false], [false, false], [undefined, true]] as const) {
    assert.equal((await opened.page.evaluate(expression, { userGesture, timeoutMs })).value, value);
  }
});

test('evaluate awaits promises by default', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  const { page } = opened;
  assert.deepEqual(await page.evaluate('Promise.resolve(7)', { timeoutMs }), { type: 'number', value: 7 });
});

test('evaluate that does not await leaves a promise at work in the page', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  const { page, valueOf } = opened;
  const once = { awaitPromise: false, timeoutMs };
  const start = 'new Promise((done) => setTimeout(done, 200)).then(() => { window.steps = (window.steps ?? 0) + 1; })';
  // With a declaration, Chrome runs the script in another mode.
  for (const script of [start, `const delay = 200;\n${start}`]) {
    assert.deepEqual(await page.evaluate(script, once), { type: 'promise', value: null });
  }
  assert.deepEqual(await page.evaluate('Promise.reject(new Error("later"))', once), { type: 'promise', value: null });
  assert.deepEqual(await page.evaluate('1 + 1', once), { type: 'number', value: 2 });
  assert.equal(await valueOf('typeof steps'), 'undefined');
  await until(async () => await valueOf('window.steps') === 2, 'the promises go on');
});

test('evaluate of a throwing expression → page_exception with message', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  const failure = async (expression: string) => {
    try {
      await opened.page.evaluate(expression, { timeoutMs });
    } catch (e) {
      assert.ok(e instanceof ToolError);
      assert.equal(e.code, 'page_exception');
      assert.equal(e.retryable, false);
      return { message: e.message, details: e.details as { text: string; line: number } };
    }
    assert.fail(`${expression} did not throw`);
  };

  const thrown = await failure('\n\nthrow new TypeError("first\\nsecond")');
  assert.equal(thrown.message, 'Uncaught TypeError: first\nsecond');
  assert.equal(thrown.details.line, 3);
  assert.match(thrown.details.text, /TypeError: first\nsecond\n\s+at /);

  const rejected = await failure('\nPromise.reject(new Error("late"))');
  assert.equal(rejected.message, 'Uncaught Error: late');
  assert.equal(rejected.details.line, 2);

  assert.match((await failure('a b')).message, /SyntaxError/);
  assert.equal((await failure('throw "text"')).message, 'Uncaught text');
  assert.equal((await failure('throw { code: 3 }')).message, 'Uncaught {code: 3}');
});

test('a script with declarations can be run again on the same page, and the next ones can use its names', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  const { page, valueOf } = opened;
  await page.navigate(html('<title>two words</title><script>const mine = 1;</script>'), { timeoutMs });
  const script = `
    const words = document.title.split(' ');
    let count = words.length;
    class Shape {}
    count += 1; // The value of the script`;
  for (let i = 0; i < 3; i++) assert.equal(await valueOf(script), 3);
  assert.deepEqual(await valueOf('[words, count, typeof Shape]'), [['two', 'words'], 3, 'function']);
  assert.equal(await valueOf('let count = 10; count'), 10);
  assert.equal(await valueOf('count'), 10);
  // A name of the page itself stays protected.
  await assert.rejects(valueOf('const mine = 2;'), failsWith('page_exception', /'mine' has already been declared/));
  assert.equal(await valueOf('mine'), 1);
});

test('declarations change nothing else in what a script gives', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  const outcome = async (script: string, awaitPromise: boolean) => {
    try {
      return await opened.page.evaluate(script, { awaitPromise, timeoutMs });
    } catch (e) {
      assert.ok(e instanceof ToolError);
      const { code, message, hint, details } = e;
      return { code, message, hint, line: (details as { line?: number } | undefined)?.line };
    }
  };
  for (const script of [
    '1 + 1', '"é"', 'null', 'undefined', '', 'NaN', '-0', '2n ** 64n', '({ a: [1, { b: null }] })',
    'new Float32Array([0.5, NaN])', 'document.body', 'Symbol("s")', '() => 1',
    'Promise.resolve({ a: 1 })', 'Promise.resolve(NaN)', 'Promise.resolve(new Uint8Array([7]))', 'Promise.resolve()',
    'new Promise((done) => setTimeout(done, 50, "late"))', '({ then(done) { done(7); } })',
    'missing.thing', 'throw new TypeError("first\\nsecond")', 'throw { code: 3 }', 'a b', 'await 1',
    'Promise.reject(new Error("late"))', 'Promise.reject("text")', '(async () => { await 0; missing.thing; })()',
  ]) {
    for (const awaitPromise of [true, false]) {
      const expected = await outcome(`var name1 = 1;\n${script}`, awaitPromise);
      const actual = await outcome(`const name2 = 1;\n${script}`, awaitPromise);
      // Without a stack, nobody knows where the value was thrown.
      if (script === 'throw { code: 3 }') Object.assign(expected, { line: undefined });
      assert.deepEqual(actual, expected, `${script} (${awaitPromise})`);
    }
  }
});

test('evaluate undefined → { type: "undefined", value: null }', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  assert.deepEqual(await opened.page.evaluate('undefined', { timeoutMs }), { type: 'undefined', value: null });
});

test('evaluate returns JSON data as it is', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  for (const value of [null, true, 0, '', 'é\u2028"', [], {}, [1, [2, { a: null }]], { a: { b: [false] } }]) {
    assert.deepEqual(await opened.valueOf(`(${JSON.stringify(value)})`), value);
  }
  assert.deepEqual(await opened.valueOf('new (class { width = 3 })'), { width: 3 });
});

test('evaluate returns the numbers that JSON lacks as text', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  for (const [expression, type, value] of [
    ['0 / 0', 'number', 'NaN'],
    ['1 / 0', 'number', 'Infinity'],
    ['-1 / 0', 'number', '-Infinity'],
    ['-0', 'number', '-0'],
    ['2n ** 64n', 'bigint', '18446744073709551616n'],
  ] as const) {
    assert.deepEqual(await opened.page.evaluate(expression, { timeoutMs }), { type, value });
  }
});

test('evaluate returns an 8 MB array intact, and a typed array as fast as a plain one', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  await opened.valueOf('window.pixels = new Uint8Array(8 * 1024 * 1024).map((_, i) => i % 251); 0');
  const timeToRead = async (expression: string) => {
    const started = Date.now();
    const { value } = await opened.page.evaluate(expression, { timeoutMs: 30_000 });
    const elapsed = Date.now() - started;
    assert.ok(Array.isArray(value));
    assert.equal(value.length, 8 * 1024 * 1024);
    assert.ok(value.every((item, i) => item === i % 251));
    return elapsed;
  };
  const plain = await timeToRead('Array.from(pixels)');
  const typed = await timeToRead('pixels');
  assert.ok(typed < plain * 2.5, `${typed} ms instead of ${plain} ms`);
});

test('evaluate returns a typed array as an array of numbers', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  for (const [expression, value] of [
    ['new Uint8Array([7, 8])', [7, 8]],
    ['new Int16Array()', []],
    ['new Float32Array([0.5, -2])', [0.5, -2]],
    ['new Float64Array([1, NaN, Infinity, -Infinity])', [1, 'NaN', 'Infinity', '-Infinity']],
    ['new (class Pixels extends Uint8ClampedArray {})([300])', [255]],
  ] as const) {
    assert.deepEqual(await opened.page.evaluate(expression, { timeoutMs }), { type: 'object', value }, expression);
  }
});

test('evaluate of a typed array that cannot be read → page_exception with message', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  const expression = 'new (class Broken extends Uint8Array { get length() { throw new Error("no length"); } })(1)';
  await assert.rejects(
    opened.page.evaluate(expression, { timeoutMs }),
    failsWith('page_exception', /^Uncaught Error: no length$/),
  );
});

test('evaluate copies an object even if the page has replaced Promise, and leaves nothing in the page', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  const { valueOf } = opened;
  await valueOf('window.known = new Set(Reflect.ownKeys(window)); window.Promise = undefined; 0');
  assert.deepEqual(await valueOf('({ a: 1 })'), { a: 1 });
  assert.deepEqual(await valueOf('Reflect.ownKeys(window).filter((key) => !known.has(key)).map(String)'), ['known']);
});

test('evaluate of a DOM node or cyclic object → page_exception, not a hang', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  for (const [expression, what] of [
    ['document.body', /body/],
    ['Object.assign(document.createElement("p"), { own: 1 })', /\bp\b/],
    ['document.querySelectorAll("body")', /NodeList/],
    ['document.body.getBoundingClientRect()', /DOMRect/],
    ['window', /Window/],
    ['(() => { const a = {}; a.self = a; return a; })()', /Object reference chain is too long/],
    ['() => 1', /\(\) => 1/],
    ['Symbol("mark")', /Symbol\(mark\)/],
    ['new Map([[1, 2]])', /Map\(1\)/],
    ['new Date(0)', /1970/],
    ['new Error("lost")', /Error: lost/],
    ['new Proxy({ a: 1 }, {})', /Proxy/],
    ['new BigInt64Array(2)', /BigInt64Array\(2\)/],
  ] as const) {
    await assert.rejects(
      opened.page.evaluate(expression, { timeoutMs }),
      (e) => failsWith('page_exception', what)(e) && /return JSON-serializable data/i.test((e as ToolError).hint),
      expression,
    );
  }
});

test('a text thrown by the page is read quickly and cut, whatever it holds', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  for (const blank of ['\\n', '\\n ', ' \\n']) {
    const started = performance.now();
    const thrown = opened.page.evaluate(`throw '${blank}'.repeat(400_000) + 'x'`, { timeoutMs });
    await assert.rejects(thrown, (e: ToolError) => {
      assert.ok(e.message.length < 100_100, `${e.message.length} characters`);
      assert.ok((e.details as { text: string }).text.length < 100_100);
      return failsWith('page_exception', /^Uncaught/)(e);
    });
    assert.ok(performance.now() - started < 2000, `${performance.now() - started} ms`);
  }
});

test('evaluate of raw bytes → page_exception that tells how to read them', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  for (const [expression, what] of [
    ['new ArrayBuffer(8)', /ArrayBuffer\(8\)/],
    ['new DataView(new ArrayBuffer(8))', /DataView\(8\)/],
  ] as const) {
    await assert.rejects(
      opened.page.evaluate(expression, { timeoutMs }),
      (e) => failsWith('page_exception', what)(e)
        && (e as ToolError).hint.includes('Array.from(new Uint8Array(buffer))'),
    );
  }
});

test('evaluate lets the page forget the object it returned', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  const devtools = await CdpClient.connect(opened.wsUrl, { timeoutMs });
  cleanUp(t, () => devtools.close());
  for (const expression of [
    'remember({ a: 1 })', 'throw remember({ a: 1 })',
    'const x = 1; remember({ a: 1 })', 'const x = 1; Promise.resolve(remember({ a: 1 }))',
    'const x = 1; remember(Promise.resolve(1))',
  ]) {
    await opened.valueOf('window.remember = (o) => { window.ref = new WeakRef(o); return o; }; 0');
    await opened.page.evaluate(expression, { timeoutMs }).catch(failsWith('page_exception'));
    // The collection goes through another connection, where it could overtake the release.
    await opened.valueOf('0');
    await devtools.send('HeapProfiler.collectGarbage');
    assert.equal(await opened.valueOf('ref.deref() === undefined'), true, expression);
  }
});

test('evaluate that ran out of time lets the page forget the object that comes later', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  const { page, wsUrl, valueOf } = opened;
  const devtools = await CdpClient.connect(wsUrl, { timeoutMs });
  cleanUp(t, () => devtools.close());
  for (const settle of ['done', 'fail']) {
    await assert.rejects(
      page.evaluate(`new Promise((done, fail) => { window.settle = ${settle}; })`, { timeoutMs: 100 }),
      failsWith('timeout'),
    );
    await valueOf(`(() => {
      const late = { a: 1 };
      window.ref = new WeakRef(late);
      settle(late);
      delete window.settle;
    })()`);

    const end = Date.now() + 3000;
    let isAlive: unknown;
    do {
      await devtools.send('HeapProfiler.collectGarbage');
      isAlive = await valueOf('ref.deref() !== undefined');
    } while (isAlive && Date.now() < end);
    assert.equal(isAlive, false, settle);
  }
});

test('attach asks for all that it needs at once, without waiting for each answer', async (t) => {
  const port = await fakeBrowser(t, (socket) => {
    const waiting = new Map<string, number>();
    socket.on('message', (data) => {
      const { id, method } = JSON.parse(String(data)) as { id: number; method: string };
      waiting.set(method, id);
      if (!['Page.enable', 'Runtime.enable', 'Log.enable'].every((name) => waiting.has(name))) return;
      for (const asked of waiting.values()) socket.send(JSON.stringify({ id: asked, result: {} }));
      waiting.clear();
    });
  });
  const page = await PageSession.attach(`ws://127.0.0.1:${port}`, { timeoutMs: 5000 });
  await page.close();
});

test('evaluate that ran out of time ignores a late reply that makes no sense', async (t) => {
  const malformed = [{ result: {} }, { result: null }, {}];
  const late: object[] = [];
  const port = await fakeBrowser(t, (socket) => {
    socket.on('message', (data) => {
      const { id, method, params } = JSON.parse(String(data));
      if (params.expression === 'slow') {
        late.push({ id, ...malformed[late.length] });
        return;
      }
      const result = method === 'Runtime.evaluate' ? { result: { type: 'number', value: 2 } } : {};
      for (const reply of [late.at(-1), { id, result }]) if (reply) socket.send(JSON.stringify(reply));
    });
  });
  const page = await PageSession.attach(`ws://127.0.0.1:${port}`, { timeoutMs });
  cleanUp(t, () => page.close());
  for (const _ of malformed) {
    await assert.rejects(page.evaluate('slow', { timeoutMs: 100 }), failsWith('timeout'));
    assert.deepEqual(await page.evaluate('1 + 1', { timeoutMs }), { type: 'number', value: 2 });
  }
  assert.equal(late.length, malformed.length);
});

test('evaluate stops an endless script, and the page goes on', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  for (const script of ['while (true) {}', 'const x = 1; while (true) {}', 'const x = 1; new Promise(() => {})']) {
    await assert.rejects(
      opened.page.evaluate(script, { timeoutMs: 500 }),
      failsWith('timeout', /Evaluating the expression did not finish within 500 ms/),
    );
    assert.equal(await opened.valueOf('1 + 1'), 2, script);
  }
});

const endless = '({ get endless() { while (true) {} } })';

test('evaluate stops a property that never finishes computing, and the page goes on', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  for (const [expression, limit] of [
    [endless, 600],
    [endless, 100],
    ['new (class Endless extends Uint8Array { get length() { while (true) {} } })(1)', 100],
  ] as const) {
    await assert.rejects(
      opened.page.evaluate(expression, { timeoutMs: limit }),
      failsWith('timeout', new RegExp(`Evaluating the expression did not finish within ${limit} ms`)),
    );
    assert.equal(await opened.valueOf('1 + 1'), 2);
  }
});

test('evaluate stops several properties that never finish computing', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  await Promise.all([200, 200, 300].map((limit) => assert.rejects(
    opened.page.evaluate(endless, { timeoutMs: limit }),
    failsWith('timeout'),
  )));
  assert.equal(await opened.valueOf('1 + 1'), 2);
});

test('a property that never finishes computing does not outlive its session for long', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  for (const closeAfter of ['the failure', 'a lost connection']) {
    const brief = await PageSession.attach(opened.wsUrl, { timeoutMs });
    const failure = brief.evaluate(endless, { timeoutMs: 300 });
    if (closeAfter === 'the failure') {
      await assert.rejects(failure.finally(() => brief.close()), failsWith('timeout'));
    } else {
      await Promise.all([
        assert.rejects(failure, failsWith('browser_not_running')),
        sleep(100).then(() => brief.close()),
      ]);
    }
    assert.equal(await opened.valueOf('1 + 1'), 2, closeAfter);
  }
});

/** Nothing would start a drawing loop again once it has been stopped. */
async function assertStillDrawing(valueOf: (expression: string) => Promise<unknown>, message: string) {
  const goal = await valueOf('framesDrawn') as number + 2;
  await until(async () => await valueOf('framesDrawn') as number >= goal, `the drawing goes on: ${message}`, 5000);
}

test('evaluate that runs out of time during the copy leaves the scripts of the page alone', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  const { page, valueOf } = opened;
  await valueOf(`
    window.framesDrawn = 0;
    window.frameMs = 0;
    requestAnimationFrame(function draw() {
      for (const end = performance.now() + frameMs; performance.now() < end;);
      framesDrawn++;
      requestAnimationFrame(draw);
    });
    window.pixels = new Array(4 * 1024 * 1024).fill(7); 0
  `);
  for (const frameMs of [12, 200]) {
    await valueOf(`frameMs = ${frameMs}`);
    for (let i = 0; i < 4; i++) {
      await assert.rejects(page.evaluate('pixels', { timeoutMs: 100 }), failsWith('timeout'));
      await assertStillDrawing(valueOf, `${frameMs} ms per frame`);
    }
  }
});

test('evaluate that runs out of time before the copy leaves the scripts of the page alone', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  const { page, valueOf } = opened;
  // The frame that gives the object goes on for 800 ms after the answer has left, and the copy has to wait for its end.
  await valueOf(`
    window.framesDrawn = 0;
    window.give = undefined;
    requestAnimationFrame(async function draw() {
      const ms = give ? 800 : 0;
      give?.({ a: 1 });
      give = undefined;
      await null;
      for (const end = performance.now() + ms; performance.now() < end;);
      framesDrawn++;
      requestAnimationFrame(draw);
    }); 0
  `);
  for (const limit of [400, 600]) {
    await assert.rejects(
      page.evaluate('new Promise((done) => { give = done; })', { timeoutMs: limit }),
      failsWith('timeout'),
    );
    await assertStillDrawing(valueOf, `limit of ${limit} ms`);
  }
});

test('evaluate of a value too large for Chrome to send → page_exception with advice', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  await assert.rejects(
    opened.page.evaluate('["x".repeat(257 * 1024 * 1024)]', { timeoutMs: 60_000 }),
    (e) => failsWith('page_exception', /larger than 256 MiB/)(e) && /less data/.test((e as ToolError).hint),
  );
  assert.equal(await opened.valueOf('1 + 1'), 2);
});

test('evaluate of a typed array too long to copy → advice to return less data', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  const advises = (e: unknown) => /return less data at a time/i.test((e as ToolError).hint);
  // Longer than any array of JavaScript.
  await assert.rejects(
    opened.page.evaluate('new Uint8Array(140 * 1024 * 1024)', { timeoutMs: 60_000 }),
    (e) => failsWith('page_exception', /Uint8Array\(146800640\).* too long/)(e) && advises(e),
  );
  // Stands for an array that takes more than the time allowed.
  await assert.rejects(
    opened.page.evaluate('new (class Slow extends Uint8Array { get length() { for (;;); } })(1)', { timeoutMs: 300 }),
    (e) => failsWith('timeout', /300 ms/)(e) && advises(e),
  );
  assert.equal(await opened.valueOf('1 + 1'), 2);
});

test('evaluate that runs out of time says that a value too large gets no answer', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  await assert.rejects(
    opened.page.evaluate('new Promise(() => {})', { timeoutMs: 200 }),
    (e) => failsWith('timeout')(e) && /--timeout.* 256 MiB/.test((e as ToolError).hint),
  );
});

test('evaluate interrupted by a navigation → page_exception that can be retried', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  const site = await serve(t, { '/a': 'a', '/b': 'b' });
  await opened.page.navigate(`${site}/a`, { timeoutMs });
  await assert.rejects(
    opened.page.evaluate('location.href = "/b"; new Promise(() => {})', { timeoutMs }),
    (e) => failsWith('page_exception', /navigated/)(e) && (e as ToolError).retryable,
  );
});

test('dialog boxes are answered by the last rule given, and noted in the console', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  const { page, valueOf } = opened;
  const answered: string[] = [];
  const onAnswer = ({ type }: { type: string }) => { answered.push(type); };
  const end = page.answerDialogs({ answer: 'dismiss', onAnswer });
  assert.deepEqual(await page.evaluate('alert("x"); 42', { timeoutMs }), { type: 'number', value: 42 });
  assert.equal(await valueOf('confirm("sure?")'), false);
  assert.equal(await valueOf('prompt("name?", "bob")'), null);
  assert.deepEqual(answered, ['alert', 'confirm', 'prompt']);
  const endYes = page.answerDialogs({ answer: 'accept' });
  assert.equal(await valueOf('confirm("sure?")'), true);
  assert.equal(await valueOf('prompt("name?", "bob")'), 'bob');
  endYes();
  assert.equal(await valueOf('confirm("again?")'), false);
  end();

  // Without any rule, it waits for whoever sees it. The next rule also answers the one that is open.
  await valueOf('setTimeout(() => { window.isSure = confirm("really?"); }); 0');
  const last = () => page.console().entries.at(-1)?.text;
  while (last() !== 'confirm dialog open: really?') await sleep(20);
  await assert.rejects(page.evaluate('1', { timeoutMs: 300 }), failsWith('timeout'));
  page.answerDialogs({ answer: 'dismiss' });
  assert.equal(await valueOf('isSure'), false);
  assert.deepEqual(page.console().entries.map(({ kind, text }) => [kind, text]), [
    ['browser', 'alert dialog accepted: x'],
    ['browser', 'confirm dialog dismissed: sure?'],
    ['browser', 'prompt dialog dismissed: name?'],
    ['browser', 'confirm dialog accepted: sure?'],
    ['browser', 'prompt dialog accepted: name?'],
    ['browser', 'confirm dialog dismissed: again?'],
    ['browser', 'confirm dialog open: really?'],
    ['browser', 'confirm dialog dismissed: really?'],
  ]);

  // Chrome only asks before leaving a page that the user has interacted with.
  await valueOf('addEventListener("beforeunload", (e) => e.preventDefault())');
  await page.navigate(html('<title>next</title>'), { timeoutMs });
  assert.equal(await valueOf('document.title'), 'next');
});

test('console captures log, error and uncaught exception in order, since filters', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  const { page, valueOf } = opened;
  assert.deepEqual(page.console(), { entries: [], cursor: 0 });

  const site = await serve(t, {
    '/': '<script src="/main.js"></script>',
    '/main.js': (_req, res) => {
      res.setHeader('content-type', 'text/javascript').end([
        'console.log("size", 3, true, null, undefined, NaN, { a: 1, b: "x", c: [1] }, [1, "y"]);',
        'console.error(new Error("bad"));',
        'missing();',
      ].join('\n'));
    },
  });
  const before = Date.now();
  await page.navigate(`${site}/`, { timeoutMs });
  const { entries, cursor } = page.console();

  assert.deepEqual(entries.map(({ seq, kind, url, line }) => ({ seq, kind, url, line })), [
    { seq: 1, kind: 'log', url: `${site}/main.js`, line: 1 },
    { seq: 2, kind: 'error', url: `${site}/main.js`, line: 2 },
    { seq: 3, kind: 'exception', url: `${site}/main.js`, line: 3 },
  ]);
  assert.equal(entries[0]?.text, 'size 3 true null undefined NaN {a: 1, b: "x", c: Array(1)} [1, "y"]');
  assert.match(entries[1]?.text ?? '', /^Error: bad\n\s+at /);
  assert.match(entries[2]?.text ?? '', /^Uncaught ReferenceError: missing is not defined/);
  assert.ok(entries.every(({ ts }) => Math.abs(ts - before) < 60_000));
  assert.equal(cursor, 3);

  await valueOf(`
    console.warn("w"); console.info("i"); console.debug("d"); console.assert(false, "a"); console.table([1]);
  `);
  const newer = page.console(cursor);
  assert.deepEqual(newer.entries.map(({ seq, kind }) => [seq, kind]), [
    [4, 'warning'], [5, 'info'], [6, 'debug'], [7, 'error'], [8, 'log'],
  ]);
  assert.deepEqual(page.console(newer.cursor), { entries: [], cursor: 8 });
});

test('console notes what the browser itself reports', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  const site = await serve(t, { '/': '<img src="/missing.png">' });
  await opened.page.navigate(`${site}/`, { timeoutMs });
  const [entry] = opened.page.console().entries;
  assert.equal(entry?.kind, 'browser');
  assert.equal(entry?.url, `${site}/missing.png`);
  assert.match(entry?.text ?? '', /404/);
});

test('console includes what the page logged before the session was attached, in the same order', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  const { page, valueOf, wsUrl } = opened;
  const site = await serve(t, { '/': `<body><script>
    console.log("early");
    document.body.append(Object.assign(new Image(), { src: "/missing.png" }));
  </script>` });
  await page.navigate(`${site}/`, { timeoutMs });
  await valueOf('console.log("later")');
  const { entries } = page.console();
  assert.deepEqual(entries.map(({ kind }) => kind), ['log', 'browser', 'log']);
  const later = await PageSession.attach(wsUrl, { timeoutMs, firstSeq: 11 });
  cleanUp(t, () => later.close());
  assert.deepEqual(later.console().entries, entries.map((entry) => ({ ...entry, seq: entry.seq + 10 })));
});

test('navigate starts the console again with the new page, while its numbers go on', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  const { page, valueOf } = opened;
  const site = await serve(t, {
    // It speaks until the very end.
    '/a': '<script>setInterval(() => console.log("a"), 1); onpagehide = () => console.log("a ends")</script>',
    '/b': '<script>console.log("b")</script>',
    '/b?again': '<script>console.log("b again")</script>',
    '/refused': (_req, res) => {
      res.writeHead(404, { 'content-type': 'text/html' }).end('<script>console.log("refused")</script>');
    },
  });
  const texts = () => page.console().entries.map(({ text }) => text);
  // The same process of Chrome shows a page of the same site, and another one takes over for the other site.
  for (const to of [site, site.replace('127.0.0.1', 'localhost')]) {
    for (const [path, said] of [['/b', ['b']], ['/refused', [/404/, 'refused']]] as const) {
      await page.navigate(`${site}/a`, { timeoutMs });
      while (texts().length < 5) await sleep(5);
      const { cursor } = page.console();
      await page.navigate(to + path, { timeoutMs });
      const { entries } = page.console();
      assert.equal(entries.length, said.length, `${to + path}: ${texts().join()}`);
      for (const [i, text] of said.entries()) {
        if (typeof text === 'string') assert.equal(entries[i]!.text, text);
        else assert.match(entries[i]!.text, text);
      }
      assert.ok(entries[0]!.seq > cursor, 'the numbers go on');
      assert.deepEqual(page.console(cursor).entries, entries);
    }
  }

  // It is still the same page.
  await page.navigate(`${site}/b`, { timeoutMs });
  await page.navigate(`${site}/b#end`, { timeoutMs });
  await assert.rejects(page.navigate('http://[bad', { timeoutMs }), failsWith('navigation_failed'));
  assert.deepEqual(texts(), ['b']);
  // The page goes elsewhere by itself.
  await valueOf(`setTimeout(() => { location.href = "${site}/b?again"; }), 0`);
  while (texts().length < 2) await sleep(10);
  assert.deepEqual(texts(), ['b', 'b again']);

  // An error of the browser takes the place of the page.
  await assert.rejects(page.navigate('http://127.0.0.1:1/', { timeoutMs }), failsWith('navigation_failed'));
  await until(() => texts().length === 0, 'the console starts again');
});

test('the console starts again whether the answer to the navigation comes before the new page or after', async (t) => {
  for (const isAnswerFirst of [true, false]) {
    const port = await fakeBrowser(t, (socket) => socket.on('message', (data) => {
      const { id, method } = JSON.parse(String(data)) as { id: number; method: string };
      const say = (text: string) => ({ method: 'Log.entryAdded', params: { entry: { timestamp: 1, text } } });
      const answer = { id, result: { frameId: 'main', loaderId: 'new' } };
      const arrival = (frame: object) => ({ method: 'Page.frameNavigated', params: { frame: { url: 'x', ...frame } } });
      const messages = method !== 'Page.navigate' ? [{ id, result: {} }] : [
        say('old'), ...(isAnswerFirst ? [answer] : []), say('old too'),
        arrival({ id: 'main', loaderId: 'new' }), say('new'),
        // Neither of these is what was asked for.
        arrival({ id: 'inner', parentId: 'main', loaderId: 'other' }), arrival({ id: 'main', loaderId: 'next' }),
        ...(isAnswerFirst ? [] : [answer]), say('newer'), { method: 'Page.loadEventFired', params: {} },
      ];
      for (const message of messages) socket.send(JSON.stringify(message));
    }));
    const page = await PageSession.attach(`ws://127.0.0.1:${port}`, { timeoutMs, firstSeq: 7 });
    cleanUp(t, () => page.close());
    await page.navigate('http://localhost/', { timeoutMs });
    assert.deepEqual(page.console().entries.map(({ seq, text }) => [seq, text]), [[9, 'new'], [10, 'newer']]);
    assert.equal(page.console().cursor, 10);
  }
});

test('console keeps the last 5000 entries', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  await opened.valueOf('for (let i = 1; i <= 5010; i++) console.log(i)');
  const { entries, cursor } = opened.page.console();
  assert.equal(cursor, 5010);
  assert.equal(entries.length, 5000);
  assert.deepEqual([entries[0]?.seq, entries[0]?.text], [11, '11']);
});

test('console cuts long messages, and keeps the last ones when they are too much together', async (t) => {
  let emit = (_method: string, _params: object) => {};
  const port = await fakeBrowser(t, (socket) => {
    emit = (method, params) => socket.send(JSON.stringify({ method, params }));
    socket.on('message', (data) => { socket.send(JSON.stringify({ id: JSON.parse(String(data)).id, result: {} })); });
  });
  const page = await PageSession.attach(`ws://127.0.0.1:${port}`, { timeoutMs });
  cleanUp(t, () => page.close());
  const long = 'x'.repeat(150_000);
  const says = async (count: number, entry: (i: number) => object) => {
    const last = page.console().cursor + count;
    for (let i = 1; i <= count; i++) emit('Log.entryAdded', { entry: { timestamp: 0, ...entry(i) } });
    for (const end = Date.now() + timeoutMs; page.console().cursor < last && Date.now() < end;) await sleep(10);
    return page.console().entries;
  };

  // One unit of a pair, on its own, stays as it is.
  const [entry] = await says(1, () => ({ text: `\ud83d${long}`, url: `data:text/html,${long}` }));
  assert.ok(entry!.text.startsWith('\ud83dxxx') && entry!.url!.startsWith('data:text/html,xxx'));
  assert.match(entry!.text, /xxx\.\.\. \(cut by cdphone, 150001 characters in all\)$/);
  for (const { length } of [entry!.text, entry!.url!]) assert.ok(length > 100_000 && length < 100_100, String(length));

  const entries = await says(400, (i) => ({ text: `${i} ${long}` }));
  assert.equal(page.console().cursor, 401);
  assert.ok(entries.length > 200 && entries.length < 260, `${entries.length} entries`);
  assert.deepEqual(entries.map(({ seq }) => seq), entries.map((_, i) => 402 - entries.length + i));
  assert.match(entries.at(-1)!.text, /^400 xxx/);
  // Many short messages can follow.
  assert.equal((await says(5000, () => ({ text: '.' }))).length, 5000);
});

test('the numbers of the console can follow those of another session', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  const page = await PageSession.attach(opened.wsUrl, { timeoutMs, firstSeq: 41 });
  cleanUp(t, () => page.close());
  assert.deepEqual(page.console(), { entries: [], cursor: 40 });
  await page.evaluate('console.log("a"); console.log("b")', { timeoutMs });
  const { entries, cursor } = page.console(40);
  assert.deepEqual(entries.map(({ seq, text }) => [seq, text]), [[41, 'a'], [42, 'b']]);
  assert.equal(cursor, 42);
});

test('console lets the page forget the objects it logged or threw', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  const { page, wsUrl, valueOf } = opened;
  const devtools = await CdpClient.connect(wsUrl, { timeoutMs });
  cleanUp(t, () => devtools.close());
  for (const report of ['console.log(o)', 'setTimeout(() => { throw o; })']) {
    const { cursor } = page.console();
    await valueOf(`
      window.refs = [];
      for (let i = 0; i < 1500; i++) {
        const o = { i };
        refs.push(new WeakRef(o));
        ${report};
      }
      new Promise((done) => setTimeout(done));
    `);
    assert.equal(page.console().cursor - cursor, 1500, report);
    // Chrome remembers the last 1000 messages by itself. Plain text takes the place of the objects there.
    await valueOf('for (let i = 0; i < 1000; i++) console.log(i)');

    const end = Date.now() + timeoutMs;
    let alive: unknown;
    do {
      await devtools.send('HeapProfiler.collectGarbage');
      alive = await valueOf('refs.filter((ref) => ref.deref()).length');
    } while (alive !== 0 && Date.now() < end);
    assert.equal(alive, 0, report);
  }
});

test('console releases the objects of a burst of messages together', async (t) => {
  const released: string[] = [];
  let emit = (_method: string, _params: object) => {};
  const port = await fakeBrowser(t, (socket) => {
    emit = (method, params) => socket.send(JSON.stringify({ method, params }));
    socket.on('message', (data) => {
      const { id, method, params } = JSON.parse(String(data));
      if (method === 'Runtime.releaseObjectGroup') released.push(params.objectGroup);
      socket.send(JSON.stringify({ id, result: {} }));
    });
  });
  const page = await PageSession.attach(`ws://127.0.0.1:${port}`, { timeoutMs });
  cleanUp(t, () => page.close());

  const object = { type: 'object', description: 'Object', objectId: '1' };
  const log = (...args: object[]) => emit('Runtime.consoleAPICalled', { type: 'log', timestamp: 0, args });
  const releasesAfter = async (messages: number, report: () => void) => {
    released.length = 0;
    const last = page.console().cursor + messages;
    report();
    for (const end = Date.now() + timeoutMs; page.console().cursor < last && Date.now() < end;) await sleep(10);
    await sleep(300);
    // Commands arrive in order: the answer to this one means that the releases sent before it are counted.
    await page.touch({ kind: 'tap', x: 0, y: 0 }, { timeoutMs });
    assert.ok(released.every((group) => group === 'console'), released.join());
    return released.length;
  };

  const forBurst = await releasesAfter(500, () => {
    for (let i = 0; i < 500; i++) log({ type: 'number', value: i }, object);
  });
  assert.ok(forBurst >= 1 && forBurst <= 4, `${forBurst} releases`);
  assert.equal(await releasesAfter(1, () => emit('Runtime.exceptionThrown', {
    timestamp: 0, exceptionDetails: { text: 'Uncaught', lineNumber: 0, exception: object },
  })), 1);
  assert.equal(await releasesAfter(1, () => emit('Log.entryAdded', {
    entry: { timestamp: 0, text: 'about an element', args: [object] },
  })), 1);

  assert.equal(await releasesAfter(3, () => {
    log({ type: 'string', value: 'text' });
    emit('Runtime.exceptionThrown', { timestamp: 0, exceptionDetails: { text: 'Uncaught', lineNumber: 0 } });
    emit('Log.entryAdded', { entry: { timestamp: 0, text: 'no element' } });
  }), 0);
  assert.equal(page.console().cursor, 505);
});

test('screenshot is a PNG whose size matches the viewport × devicePixelRatio', async (t) => {
  const chromePath = chromeOrSkip(t);
  if (!chromePath) return;
  // With a ratio of 1, as on most computers, an image in CSS pixels would have the right size too.
  const chrome = await launchChrome({
    chromePath, headless: true, backend: 'default', timeoutMs: 30_000, switches: ['--force-device-scale-factor=2'],
  });
  cleanUp(t, () => chrome.kill());
  const opened = await openPage(t, chrome);
  assert.ok(opened);
  await opened.page.navigate(html('<body style="background: red">'), { timeoutMs });
  assert.equal(await opened.valueOf('devicePixelRatio'), 2);
  const expected = await opened.valueOf('({ width: innerWidth * 2, height: innerHeight * 2 })');
  assert.deepEqual(pngSize(await opened.page.screenshot({ timeoutMs })), expected);
});

test('where the browser has bars, the screenshot stops where the visible page does', async (t) => {
  // Eight rows of ten pixels, of which each one tells the number of its row.
  const image = png(10, 8, Array.from({ length: 8 }, (_, y) => [0, ...Array(10).fill(y)]), { colorType: 0 });
  let metrics: object | undefined;
  const port = await fakeBrowser(t, (socket) => socket.on('message', (data) => {
    const { id, method } = JSON.parse(String(data)) as { id: number; method: string };
    if (method !== 'Page.getLayoutMetrics') {
      socket.send(JSON.stringify({ id, result: { data: image.toString('base64') } }));
    } else if (metrics) socket.send(JSON.stringify({ id, ...metrics }));
  }));
  const page = await PageSession.attach(`ws://127.0.0.1:${port}`, { timeoutMs });
  cleanUp(t, () => page.close());
  const viewport = (clientHeight: number, scale: number, clientWidth = 10 / scale) => (
    { result: { visualViewport: { clientWidth, clientHeight, scale } } }
  );
  for (const [what, answer, height] of [
    ['a strip below the page', viewport(6, 1), 6],
    // The same page, five times as large.
    ['zoomed in', viewport(1.2, 5), 6],
    ['no strip', viewport(8, 1), 8],
    ['an image that is smaller than the page', viewport(9, 1), 8],
    // Its size is then given in other units than the pixels of the image.
    ['a page whose size is changed by a script', viewport(3, 1, 4), 8],
    ['a browser that does not measure', { error: { code: -32_601, message: 'not found' } }, 8],
    ['a browser that measures something else', { result: {} }, 8],
    ['a browser that does not answer', undefined, 8],
  ] as const) {
    metrics = answer;
    const taken = await page.screenshot({ hasBars: true, timeoutMs });
    const { rgba } = decodePng(taken);
    assert.deepEqual([...rgba.filter((_, i) => i % 40 === 0)], [0, 1, 2, 3, 4, 5, 6, 7].slice(0, height), what);
    if (height === 8) assert.ok(taken.equals(image), what);
  }
  metrics = viewport(6, 1);
  assert.ok((await page.screenshot({ timeoutMs })).equals(image), 'elsewhere, what is below is a scroll bar');
});

test('the image of a page that a script has given another size is whole', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  const { page, valueOf, wsUrl } = opened;
  await page.navigate(html('<meta name="viewport" content="width=device-width">'), { timeoutMs });
  const devtools = await CdpClient.connect(wsUrl, { timeoutMs });
  cleanUp(t, () => devtools.close());
  await devtools.send('Emulation.setDeviceMetricsOverride', {
    width: 400, height: 700, deviceScaleFactor: 3, mobile: true,
  });
  assert.deepEqual(await valueOf('[innerWidth, innerHeight, devicePixelRatio]'), [400, 700, 3]);
  const whole = pngSize(await page.screenshot({ timeoutMs }));
  assert.deepEqual(pngSize(await page.screenshot({ hasBars: true, timeoutMs })), whole);
});

test('Chrome reads an image that was cut', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  const { page, valueOf } = opened;
  await page.navigate(html('<body style="background: linear-gradient(135deg, red, blue)">'), { timeoutMs });
  const whole = await page.screenshot({ timeoutMs });
  const { width, height, rgba } = decodePng(whole);
  const cropped = await cropPng(whole, height - 30);
  assert.ok(decodePng(cropped).rgba.equals(rgba.subarray(0, width * (height - 30) * 4)));
  const size = await valueOf(`(async () => {
    const image = new Image();
    image.src = 'data:image/png;base64,${cropped.toString('base64')}';
    await image.decode();
    return [image.naturalWidth, image.naturalHeight];
  })()`);
  assert.deepEqual(size, [width, height - 30]);
});

test('a screenshot is taken even if the page goes to another address meanwhile', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  const { page, valueOf } = opened;
  // Another process of Chrome takes over the tab each time.
  const site = await serve(t, { '/': '<title>arrived</title>' });
  const sites = [site, site.replace('127.0.0.1', 'localhost')];
  for (const next of [...sites, ...sites]) {
    await valueOf(`setTimeout(() => { location.href = '${next}/'; }), 0`);
    assert.ok(pngSize(await page.screenshot({ timeoutMs })).width > 0);
    while (!await valueOf(`location.href === '${next}/'`).catch(() => false)) await sleep(20);
  }
});

test('gestureSteps tap = start, end; swipe interpolates; pinch has two points', () => {
  const end = (delayMs: number) => ({ type: 'touchEnd', touchPoints: [], delayMs });

  assert.deepEqual(gestureSteps({ kind: 'tap', x: 5, y: 6 }), [
    { type: 'touchStart', touchPoints: [{ x: 5, y: 6, id: 0 }], delayMs: 0 },
    end(0),
  ]);
  assert.deepEqual(gestureSteps({ kind: 'hold', x: 5, y: 6, ms: 800 }), [
    { type: 'touchStart', touchPoints: [{ x: 5, y: 6, id: 0 }], delayMs: 0 },
    end(800),
  ]);
  // 40 ms: two moves 16 ms apart, then one that ends the swipe on time.
  assert.deepEqual(gestureSteps({ kind: 'swipe', from: [0, 100], to: [80, 20], ms: 40 }), [
    { type: 'touchStart', touchPoints: [{ x: 0, y: 100, id: 0 }], delayMs: 0 },
    { type: 'touchMove', touchPoints: [{ x: 32, y: 68, id: 0 }], delayMs: 16 },
    { type: 'touchMove', touchPoints: [{ x: 64, y: 36, id: 0 }], delayMs: 16 },
    { type: 'touchMove', touchPoints: [{ x: 80, y: 20, id: 0 }], delayMs: 8 },
    end(0),
  ]);
  assert.deepEqual(gestureSteps({ kind: 'swipe', from: [0, 0], to: [9, 9], ms: 0 }), [
    { type: 'touchStart', touchPoints: [{ x: 0, y: 0, id: 0 }], delayMs: 0 },
    { type: 'touchMove', touchPoints: [{ x: 9, y: 9, id: 0 }], delayMs: 0 },
    end(0),
  ]);
  assert.deepEqual(gestureSteps({ kind: 'pinch', center: [100, 50], startDistance: 40, endDistance: 120, ms: 32 }), [
    { type: 'touchStart', touchPoints: [{ x: 80, y: 50, id: 0 }, { x: 120, y: 50, id: 1 }], delayMs: 0 },
    { type: 'touchMove', touchPoints: [{ x: 60, y: 50, id: 0 }, { x: 140, y: 50, id: 1 }], delayMs: 16 },
    { type: 'touchMove', touchPoints: [{ x: 40, y: 50, id: 0 }, { x: 160, y: 50, id: 1 }], delayMs: 16 },
    end(0),
  ]);
});

const touchRecorder = html(`<body style="touch-action: none"><script>
  window.seen = [];
  for (const type of ['touchstart', 'touchmove', 'touchend', 'touchcancel']) {
    addEventListener(type, (e) => {
      seen.push({ type, at: e.timeStamp, points: [...e.changedTouches].map((p) => [p.clientX, p.clientY]) });
    });
  }
</script>`);
interface Seen { type: string; at: number; points: [number, number][] }

test('touch tap fires touchstart and touchend at the right client coordinates', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  await opened.page.navigate(touchRecorder, { timeoutMs });
  await opened.page.touch({ kind: 'tap', x: 40, y: 50.5 }, { timeoutMs });
  const seen = await opened.valueOf('seen') as Seen[];
  assert.deepEqual(seen.map(({ type, points }) => [type, points]), [
    ['touchstart', [[40, 50.5]]],
    ['touchend', [[40, 50.5]]],
  ]);
});

test('touch hold and swipe last as long as asked', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  const { page, valueOf } = opened;
  await page.navigate(touchRecorder, { timeoutMs });
  const gestures: Gesture[] = [
    { kind: 'hold', x: 40, y: 50, ms: 400 },
    { kind: 'swipe', from: [40, 50], to: [140, 90], ms: 400 },
  ];
  for (const gesture of gestures) {
    await page.touch(gesture, { timeoutMs });
    const seen = await valueOf('seen.splice(0)') as Seen[];
    const lasted = (seen.at(-1)?.at ?? 0) - (seen[0]?.at ?? 0);
    assert.ok(lasted >= 380 && lasted < 10_000, `${gesture.kind}: ${lasted} ms`);
    if (gesture.kind === 'hold') continue;
    const moves = seen.filter(({ type }) => type === 'touchmove');
    assert.ok(moves.length >= 2, `${moves.length} moves`);
    assert.deepEqual(moves.at(-1)?.points, [[140, 90]]);
  }
});

test('touch hold lasts as long as asked even when the page is slow to take the touch', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  const { page, valueOf } = opened;
  await page.navigate(touchRecorder, { timeoutMs });
  await valueOf(`addEventListener('touchstart', () => {
    for (const end = performance.now() + 250; performance.now() < end;);
    seen.length = 0;
    seen.push(performance.now());
  }, { passive: false }); addEventListener('touchend', () => seen.push(performance.now())); 0`);
  await page.touch({ kind: 'hold', x: 40, y: 50, ms: 300 }, { timeoutMs });
  const lasted = await valueOf('seen.at(-1) - seen[0]') as number;
  assert.ok(lasted >= 280, `${lasted} ms`);
});

test('a frame under a finger is looked for before the touch, and known even if it closes meanwhile', async (t) => {
  const asked: [method: string, params: object][] = [];
  let answers: Record<string, object> = {};
  const port = await fakeBrowser(t, (socket) => socket.on('message', (data) => {
    const { id, method, params } = JSON.parse(String(data));
    asked.push([method, params]);
    socket.send(JSON.stringify({ id, ...(answers[method] ?? { result: {} }) }));
  }));
  const page = await PageSession.attach(`ws://127.0.0.1:${port}`, { timeoutMs });
  cleanUp(t, () => page.close());
  const answer = (frameId: string, localName: string, pageY: number) => {
    asked.length = 0;
    answers = {
      'Page.getLayoutMetrics': { result: { visualViewport: { pageX: 0, pageY } } },
      'Page.getFrameTree': { result: { frameTree: { frame: { id: 'main' } } } },
      'DOM.getNodeForLocation': { result: { backendNodeId: 1, frameId } },
      // Chrome only gives the id of a frame as long as it is in the page.
      'DOM.describeNode': { result: { node: { localName } } },
    };
  };
  const places = () => asked.filter(([method]) => method === 'DOM.getNodeForLocation').map(([, place]) => place);
  for (const [frameId, localName, expected] of [
    ['main', 'iframe', true], ['inner', 'button', true], ['main', 'button', false],
  ] as const) {
    answer(frameId, localName, 300);
    let hasFrame: Promise<boolean> | undefined;
    const onStart = () => { hasFrame = page.hasFrameAt(20, 30, { timeoutMs, scrolled: [0, 300] }); };
    await page.touch({ kind: 'tap', x: 20, y: 30 }, { timeoutMs, onStart });
    assert.equal(await hasFrame, expected, `${localName} in ${frameId}`);
    const methods = asked.map(([method]) => method);
    assert.ok(methods.includes('Input.dispatchTouchEvent'));
    assert.equal(methods[0], 'DOM.getNodeForLocation');
    assert.deepEqual(places(), [{ x: 20, y: 330 }]);
  }
  // The page has moved since.
  answer('main', 'button', 500);
  assert.equal(await page.hasFrameAt(20, 30, { timeoutMs, scrolled: [0, 300] }), false);
  assert.deepEqual(places(), [{ x: 20, y: 330 }, { x: 20, y: 530 }]);
  answers['DOM.getNodeForLocation'] = { error: { code: -32000, message: 'No node found at given location' } };
  assert.equal(await page.hasFrameAt(20, 30, { timeoutMs }), false);
});

test('a gesture longer than the time limit is refused before it starts', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  const { page, valueOf } = opened;
  await page.navigate(touchRecorder, { timeoutMs });
  const gestures: Gesture[] = [
    { kind: 'hold', x: 40, y: 50, ms: 300 },
    // Its steps would fill the memory if they were prepared.
    { kind: 'swipe', from: [0, 0], to: [90, 90], ms: 1e12 },
    { kind: 'pinch', center: [90, 90], startDistance: 10, endDistance: 90, ms: Infinity },
  ];
  for (const gesture of gestures) {
    await assert.rejects(page.touch(gesture, { timeoutMs: 300 }), (e) => failsWith('bad_usage', /300 ms/)(e)
      && /--timeout/.test((e as ToolError).hint), gesture.kind);
  }
  assert.deepEqual(await valueOf('seen'), []);
});

test('a gesture that runs out of time lifts the finger', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  const { page, valueOf } = opened;
  await page.navigate(touchRecorder, { timeoutMs });
  // The page takes the touch too late for the gesture to last as long as asked.
  await valueOf(`addEventListener('touchstart', () => {
    for (const end = performance.now() + 400; performance.now() < end;);
  }, { once: true, passive: false }); 0`);
  const started = Date.now();
  await assert.rejects(
    page.touch({ kind: 'hold', x: 40, y: 50, ms: 250 }, { timeoutMs: 300 }),
    failsWith('timeout', /The hold gesture did not finish within 300 ms/),
  );
  assert.ok(Date.now() - started < 2000);
  await page.touch({ kind: 'tap', x: 10, y: 10 }, { timeoutMs });
  assert.deepEqual(await valueOf('seen.map(({ type }) => type)'), [
    'touchstart', 'touchcancel', 'touchstart', 'touchend',
  ]);
});

test('Page.crash → pending evaluate rejects with page_crashed', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  const { page, wsUrl, valueOf } = opened;
  await page.navigate(touchRecorder, { timeoutMs });
  await valueOf('console.log("last words")');
  assert.equal(page.crashed, false);

  // Chrome announces a crash once the process of the page has ended, which takes seconds on a busy computer.
  const patient = { timeoutMs: 60_000 };
  const started = Date.now();
  const pending = [
    page.evaluate('new Promise(() => {})', patient),
    page.touch({ kind: 'hold', x: 40, y: 50, ms: 50_000 }, patient),
  ].map((call) => assert.rejects(call, failsWith('page_crashed')));
  await sleep(100);
  const devtools = await CdpClient.connect(wsUrl, { timeoutMs });
  cleanUp(t, () => devtools.close());
  // Chrome only answers this command to refuse it.
  await Promise.race([Promise.all(pending), devtools.send('Page.crash', {}, patient)]);
  assert.ok(Date.now() - started < 45_000);

  assert.equal(page.crashed, true);
  await assert.rejects(page.evaluate('1', { timeoutMs }), failsWith('page_crashed'));
  await assert.rejects(page.navigate('about:blank', { timeoutMs }), failsWith('page_crashed'));
  await assert.rejects(page.screenshot({ timeoutMs }), failsWith('page_crashed'));
  const { entries } = page.console();
  assert.deepEqual(entries.slice(-2).map(({ kind, text }) => [kind, text]),
    [['log', 'last words'], ['browser', 'The page has crashed']]);
});

test('a page that runs out of memory has crashed too', async (t) => {
  const chromePath = chromeOrSkip(t);
  if (!chromePath) return;
  const chrome = await launchChrome({
    chromePath, headless: true, backend: 'default', timeoutMs: 30_000,
    // Soon full, and without any effect on the rest of the computer.
    switches: ['--js-flags=--max-old-space-size=20'],
  });
  cleanUp(t, () => chrome.kill());
  const { page, wsUrl, valueOf } = (await openPage(t, chrome))!;
  await valueOf('console.log("last words")');
  const filling = 'const all = []; for (;;) all.push(new Array(10_000).fill(Math.random()));';
  await assert.rejects(page.evaluate(filling, { timeoutMs: 60_000 }), failsWith('page_crashed'));
  assert.equal(page.crashed, true);
  await assert.rejects(page.screenshot({ timeoutMs }), failsWith('page_crashed'));
  assert.deepEqual(page.console().entries.map(({ text }) => text), ['last words', 'The page has crashed']);
  await assert.rejects(PageSession.attach(wsUrl, { timeoutMs }), failsWith('page_crashed'));
});

test('a tab that has crashed refuses a new session at once', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  await opened.page.crash({ timeoutMs });
  const startedAt = performance.now();
  await assert.rejects(PageSession.attach(opened.wsUrl, { timeoutMs: 30_000 }), failsWith('page_crashed'));
  assert.ok(performance.now() - startedAt < 5000);
});

test('crash ends a page that a script blocks', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  const { page } = opened;
  const site = await serve(t, { '/': '<script>setInterval(() => { for (;;); }); for (;;);</script>' });
  await assert.rejects(page.navigate(site, { timeoutMs: 1000 }), failsWith('timeout'));
  await page.crash({ timeoutMs });
  // Chrome says it once the process of the page has ended.
  assert.equal(page.crashed, true);
  await page.crash({ timeoutMs });
});

test('attach leaves the tabs where they are, and bringToFront shows the page', async (t) => {
  const behind = await openPage(t);
  const inFront = await openPage(t);
  if (!behind || !inFront) return;
  assert.equal(await behind.valueOf('document.visibilityState'), 'hidden');
  const again = await PageSession.attach(behind.wsUrl, { timeoutMs });
  cleanUp(t, () => again.close());
  assert.equal(await behind.valueOf('document.visibilityState'), 'hidden');
  await again.bringToFront({ timeoutMs });
  assert.equal(await behind.valueOf('document.visibilityState'), 'visible');
});

test('a page tells whether it is on the screen, whatever its scripts say, and little is left in it', async (t) => {
  const behind = await openPage(t);
  const inFront = await openPage(t);
  if (!behind || !inFront) return;
  const client = await CdpClient.connect(behind.wsUrl, { timeoutMs });
  cleanUp(t, () => client.close());
  const worlds: string[] = [];
  client.on('Runtime.executionContextCreated', ({ context }) => { worlds.push(context.name); });
  await client.send('Runtime.enable');
  const lie = 'Object.defineProperty(document, "visibilityState", { get: () => "visible" }), document.visibilityState';
  assert.equal(await behind.valueOf(lie), 'visible');
  for (let i = 0; i < 3; i++) assert.equal(await behind.page.display({ timeoutMs }), 'hidden');
  assert.equal(await inFront.page.display({ timeoutMs }), 'shown');
  assert.deepEqual(worlds, ['', 'cdphone']);

  // While the page goes to another address, the frame or its world can be gone from one question to the next.
  const site = await serve(t, { '/': '<title>next</title>' });
  const answers = await Promise.all([
    ...Array.from({ length: 20 }, async (_, i) => sleep(i * 5).then(() => inFront.page.display({ timeoutMs }))),
    inFront.page.navigate(`${site}/`, { timeoutMs }),
  ]);
  assert.ok(answers.slice(0, -1).every((answer) => answer === 'shown'));
});

test('a page that is visible, but draws nothing, is not on the screen', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  const client = await CdpClient.connect(opened.wsUrl, { timeoutMs });
  cleanUp(t, () => client.close());
  const display = () => displayOf((method, params) => client.send(method, params));
  const { frameTree } = await client.send<{ frameTree: { frame: { id: string } } }>('Page.getFrameTree');
  const { executionContextId: contextId } = await client.send<{ executionContextId: number }>(
    'Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: 'cdphone' },
  );
  const run = async (expression: string) => (
    (await client.send<{ result: { value: unknown } }>('Runtime.evaluate', { expression, contextId })).result.value
  );
  // As behind another application of a phone, where the images asked for wait until it is back.
  await run('globalThis.images = [], globalThis.requestAnimationFrame = (draw) => images.push(draw)');
  const draw = () => run('images.splice(0).map((draw) => draw()).length');
  for (let i = 0; i < 2; i++) {
    assert.deepEqual([await display(), await display()], ['still', 'still']);
    assert.equal(await draw(), 1);
    assert.deepEqual([await display(), await draw()], ['shown', 0]);

    // What it drew before it was hidden proves nothing afterwards, even if nobody has asked meanwhile.
    const other = await openPage(t);
    assert.equal(await opened.valueOf('document.visibilityState'), 'hidden');
    if (i > 0) assert.equal(await display(), 'hidden');
    await other!.closeTab();
    await opened.page.bringToFront({ timeoutMs });
  }
});

test('a session tells when its connection has ended', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  const { page, closeTab } = opened;
  assert.equal(page.ended, false);
  const pending = page.evaluate('new Promise(() => {})', { timeoutMs });
  await Promise.all([assert.rejects(pending, failsWith('browser_not_running')), closeTab()]);
  assert.equal(page.ended, true);
  assert.equal(page.crashed, false);
});

test('attach to a page that does not answer fails in time and closes the connection', async (t) => {
  let noteDisconnection = () => {};
  const disconnected = new Promise<void>((resolve) => { noteDisconnection = resolve; });
  const port = await fakeBrowser(t, (socket) => socket.on('close', noteDisconnection));
  const started = Date.now();
  await assert.rejects(
    PageSession.attach(`ws://127.0.0.1:${port}`, { timeoutMs: 300 }),
    failsWith('timeout', /Attaching to the page did not finish within 300 ms/),
  );
  assert.ok(Date.now() - started < 2000);
  await withTimeout(disconnected, 2000, 'Closing the connection');
});
