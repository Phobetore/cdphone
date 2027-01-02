import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { CdpClient } from '../src/cdp/client.js';
import type { ToolError } from '../src/core/errors.js';
import type { ElementInfo, Wanted } from '../src/pages/elements.js';
import type { ElementGesture, Gesture } from '../src/pages/gestures.js';
import type { PageSession } from '../src/pages/page-session.js';
import { touchElement, touchPlace, type TouchResult } from '../src/pages/touching.js';
import { cleanUp } from './helpers/cleanup.js';
import { failsWith } from './helpers/errors.js';
import { html, openPage, serve } from './helpers/page.js';
import { until } from './helpers/system.js';

const timeoutMs = 20_000;
const TAP: ElementGesture = { kind: 'tap' };
const SEND: Wanted = { selector: '#send' };
const send: ElementInfo = { tag: 'button', text: 'Send', selector: '#send' };
const other: ElementInfo = { tag: 'button', text: 'Delete', selector: '#other' };

type OnTouch = (touch: () => Promise<void>) => Promise<void>;

/**
 * A page of 400 × 800 pixels, as on a phone, which counts the touches and the clicks that its elements get, by id. What
 * happens to a touch on its way is played by "onTouch", in place of the next touches of the session, one by one.
 * "addressOf" gives the page an address.
 */
async function pageWith(t: TestContext, content: string, onTouch: OnTouch[] = [], addressOf = html) {
  const opened = await openPage(t);
  if (!opened) return undefined;
  const { page, valueOf, wsUrl } = opened;
  const devtools = await CdpClient.connect(wsUrl, { timeoutMs });
  cleanUp(t, () => devtools.close());
  await devtools.send('Emulation.setDeviceMetricsOverride', {
    width: 400, height: 800, deviceScaleFactor: 1, mobile: true,
  });
  await page.navigate(addressOf(`<!doctype html><meta name="viewport" content="width=device-width">
    <style>body { margin: 0 } button, a, div { display: block; width: 200px; height: 50px }</style>
    <script>
      window.seen = {};
      for (const type of ['touchstart', 'click']) document.addEventListener(type, ({ target: { id, localName } }) => {
        const name = type + ' ' + (id || localName);
        seen[name] = (seen[name] ?? 0) + 1;
      });
    </script>${content}`), { timeoutMs });
  let sent = 0;
  const played = new Proxy(page, {
    get: (session, name) => {
      const value: unknown = Reflect.get(session, name, session);
      if (typeof value !== 'function') return value;
      if (name !== 'touch') return value.bind(session);
      return (gesture: Gesture, limits: Parameters<PageSession['touch']>[1]) => {
        sent++;
        const touch = () => session.touch(gesture, limits);
        return onTouch.length > 0 ? onTouch.shift()!(touch) : touch();
      };
    },
  });
  const limits = () => ({ timeoutMs });
  return {
    ...opened,
    devtools,
    touch: (wanted = SEND, gesture = TAP) => touchElement(played, wanted, gesture, limits),
    touchAt: (gesture: Gesture) => touchPlace(played, gesture, limits),
    /** Waits until an expression is true in the page. */
    until: (expression: string) => until(() => valueOf(expression), expression),
    seen: () => valueOf('const now = seen; seen = {}; now') as Promise<Record<string, number>>,
    /** How many gestures were done since the last time. */
    sent: () => {
      const count = sent;
      sent = 0;
      return count;
    },
  };
}

const BUTTONS = '<button id="send">Send</button><button id="other">Delete</button>';
const once = { 'touchstart send': 1, 'click send': 1 };

test('a touch that never reaches the page is done once more for an element, and then told', async (t) => {
  const lose = async () => {};
  const losses: OnTouch[] = [lose];
  const opened = await pageWith(t, BUTTONS, losses);
  if (!opened) return;
  const { seen, touch, touchAt } = opened;
  const { hit, note } = await touch();
  assert.deepEqual([hit, note, await seen()], [send, undefined, once]);

  const isLost = (e: unknown) => failsWith('page_exception', /^The page did not get the touch on button "Send"$/)(e)
    && (e as ToolError).retryable && /such as the keyboard of the phone/.test((e as ToolError).hint);
  losses.push(lose, lose);
  await assert.rejects(touch(), isLost);
  // Nothing tells what a place was for, nor how long a finger was held.
  for (const lost of [
    () => touchAt({ kind: 'tap', x: 20, y: 20 }), () => touchAt({ kind: 'hold', x: 20, y: 20, ms: 10 }),
    () => touch(SEND, { kind: 'hold', ms: 10 }),
  ]) {
    losses.push(lose);
    await assert.rejects(lost, isLost);
    assert.equal(losses.length, 0);
  }
  assert.deepEqual(await seen(), {});
});

/** A script that hides every event of a touch from the listeners that come after it. */
const keepEvents = (then = '') => `for (const type of ['pointerdown', 'touchstart', 'touchend', 'click']) {
  addEventListener(type, (event) => {
    event.stopImmediatePropagation();
    seen[type] = (seen[type] ?? 0) + 1;
    ${then}
  }, true);
}`;
const kept = { pointerdown: 1, touchstart: 1, touchend: 1, click: 1 };

test('a touch that arrives is never done twice, whatever the page does of it', async (t) => {
  const on = 'document.getElementById("send").addEventListener';
  const remove = "document.getElementById('send').remove()";
  for (const [what, script, expected, note] of [
    ['nothing', '', once],
    ['the page keeps the events for itself', keepEvents(), kept],
    ['the page keeps them, and its click opens a frame under the finger', keepEvents(`if (type === 'click') {
      const frame = document.createElement('iframe');
      frame.style = 'position: fixed; inset: 0; width: 100%; height: 100%';
      document.body.append(frame);
    }`), kept],
    ['the page refuses the click', `${on}('touchstart', (event) => event.preventDefault())`,
      { 'touchstart send': 1 }],
    ['the click takes the button away', `${on}('click', () => ${remove})`, once],
    ['the button is drawn again under the finger', `${on}('pointerdown', () => {
      document.getElementById('send').outerHTML = '<button id="send">Send</button>';
    })`, { 'click send': 1 }],
    ['the click goes elsewhere', `${on}('touchstart', () => ${remove})`,
      { 'touchstart send': 1, 'click other': 1 },
      /^button "Send" got the touch, but its click went to button "Delete"/],
    ['there is no click', `${on}('mousedown', () => ${remove})`,
      { 'touchstart send': 1 }, /^button "Send" got the touch, but no click\. Check that the page /],
  ] as [string, string, object, RegExp?][]) {
    // The script comes first, as one that hides the events would be there before cdphone.
    const opened = await pageWith(t, `${BUTTONS}<script>${script}</script>`);
    if (!opened) return;
    const result = await opened.touch();
    assert.deepEqual([result.hit, await opened.seen()], [send, expected], what);
    assert.match(result.note ?? '', note ?? /^$/, what);
  }
});

test('what the finger has touched is told when the page moves just before', async (t) => {
  const moves: OnTouch[] = [];
  const opened = await pageWith(t, BUTTONS, moves);
  if (!opened) return;
  const { devtools, seen, touch, touchAt, valueOf } = opened;
  const move = (top: number) => async (act: () => Promise<void>) => {
    await valueOf(`document.body.style.marginTop = '${top}px', 0`);
    await act();
  };
  moves.push(move(-50));
  await assert.rejects(touch(), (e: ToolError) => {
    failsWith('page_exception', /^The page moved: button "Delete" got the touch in place of button "Send"$/)(e);
    assert.deepEqual([e.details, e.retryable], [{ element: send, touched: other }, false]);
    return true;
  });
  assert.deepEqual(await seen(), { 'touchstart other': 1, 'click other': 1 }, 'the wrong one is touched once');
  // A place is not for one element more than for another.
  moves.push(move(0));
  const { hit, note } = (await touchAt({ kind: 'tap', x: 20, y: 20 }))!;
  assert.deepEqual([hit, note, await seen()], [send, undefined, once]);

  // Many pages draw the same thing again at any time.
  for (const again of ["send.innerHTML = '<b>Send</b>'", `send.outerHTML = '<button id="send">Send</button>'`]) {
    await valueOf("send.innerHTML = '<span>Send</span>', 0");
    moves.push(async (act) => {
      await valueOf(`${again}, 0`);
      await act();
    });
    const result = await touch({ text: 'send' });
    assert.deepEqual([result.hit, result.note], [send, undefined]);
  }
  await seen();

  // The keyboard of the phone closes, which gives the page its whole height back.
  await valueOf(`document.body.style.marginTop = '0', send.style.position = 'fixed', send.style.bottom = '0', 0`);
  const resize = (height: number) => devtools.send('Emulation.setDeviceMetricsOverride', {
    width: 400, height, deviceScaleFactor: 1, mobile: true,
  });
  await resize(60);
  moves.push(async (act) => {
    await resize(800);
    await valueOf('new Promise(requestAnimationFrame), 0');
    await act();
  });
  await assert.rejects(touch(), failsWith('page_exception', /^The page moved: .* in place of button "Send"$/));
  assert.equal(Object.keys(await seen()).some((name) => name.endsWith('send')), false);
});

test('a touch that the browser cancels is an error for a tap, and told for a hold', async (t) => {
  const cancelled: OnTouch[] = [];
  const opened = await pageWith(t, BUTTONS, cancelled);
  if (!opened) return;
  const { devtools, seen, touch } = opened;
  const cancel = async () => {
    await devtools.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 20, y: 20 }] });
    await devtools.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
  };
  cancelled.push(cancel);
  await assert.rejects(touch(), (e: ToolError) => {
    failsWith('page_exception', /^The browser has cancelled the touch on button "Send", so there was no click$/)(e);
    return !e.retryable && /before you touch it again/.test(e.hint);
  });
  assert.deepEqual(await seen(), { 'touchstart send': 1 }, 'the page may have begun something');
  cancelled.push(cancel);
  const { hit, note } = await touch(SEND, { kind: 'hold', ms: 500 });
  assert.deepEqual([hit, await seen()], [send, { 'touchstart send': 1 }]);
  assert.match(note ?? '', /^The browser ended the touch on button "Send" early, as it does to open a menu/);
});

test('a click that Android keeps back in case of a second tap is waited for, with what it opens', async (t) => {
  const delays: OnTouch[] = [];
  const opened = await pageWith(t, `<p style="width: 5000px">wide</p>${BUTTONS}<script>
    document.getElementById('send').addEventListener('click', () => { seen.answer = confirm('Send?'); });
  </script>`, delays);
  if (!opened) return;
  const { page, seen, touch } = opened;
  let late = Promise.resolve();
  // The browser answers the touch at once.
  delays.push(async (act) => { late = sleep(300).then(act); });
  const questions: string[] = [];
  const stop = page.answerDialogs({ answer: 'accept', onAnswer: ({ message }) => questions.push(message) });
  const { note } = await touch();
  stop();
  assert.deepEqual([note, questions], [undefined, ['Send?']]);
  await late;
  assert.deepEqual(await seen(), { ...once, answer: true });
});

test('the controls of the browser need no click, nor does a link that leaves the page', async (t) => {
  const opened = await pageWith(t, `<input id="range" type="range"><video id="video" controls></video>
    <select id="list" size="2"><option>A<option>B</select><select id="several" multiple><option>A<option>B</select>
    <a id="link" href="about:blank">Leave</a>`);
  if (!opened) return;
  const { touch } = opened;
  for (const id of ['range', 'video', 'list', 'several', 'link']) {
    const { hit, note } = await touch({ selector: `#${id}` });
    assert.deepEqual([hit?.selector, note], [`#${id}`, undefined]);
  }
});

/** A frame that tells the page around it what it gets, which is then counted too, and when it can be used. */
const FRAME = `<!doctype html><body style="margin: 0; height: 400px"><script>
  for (const type of ['touchstart', 'click']) {
    addEventListener(type, () => parent.postMessage(type + ' frame', '*'));
  }
  addEventListener('mousemove', () => parent.postMessage('reached', '*'));
  requestAnimationFrame(() => requestAnimationFrame(() => parent.postMessage('drawn', '*')));
</script>`;
const COUNT_FRAME = `<style>iframe { position: absolute; left: 0; width: 200px; height: 50px; border: 0 }</style>
<script>
  addEventListener('message', ({ data }) => {
    if (data === 'reached') window.isReached = true;
    else if (data !== 'drawn') seen[data] = (seen[data] ?? 0) + 1;
  });
</script>`;
const inFrame = { 'touchstart frame': 1, 'click frame': 1 };

/** Waits until the frame at the top gets what is meant for it: the browser can give it to the page for a while. */
async function reachFrame({ devtools, valueOf }: NonNullable<Awaited<ReturnType<typeof pageWith>>>): Promise<void> {
  await valueOf('window.isReached = false');
  await until(async () => {
    for (const x of [20, 21]) await devtools.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y: 20 });
    await sleep(50);
    return valueOf('window.isReached');
  }, 'the frame gets what is meant for it');
}

/** A page as above, and the address of a frame of another site. */
async function siteWithFrame(t: TestContext) {
  let content = '';
  const site = await serve(t, {
    '/': (_req, res) => { res.setHeader('content-type', 'text/html').end(content); },
    '/frame': FRAME,
  });
  const addressOf = (page: string) => {
    content = page;
    return `${site}/`;
  };
  return { addressOf, frame: `${site.replace('127.0.0.1', 'localhost')}/frame` };
}

test('a tap in a frame is done once, and the command says that the page cannot tell', async (t) => {
  const { addressOf, frame } = await siteWithFrame(t);
  const hosts = {
    'iframe (#target)': `<iframe id="target" src="${frame}"></iframe>`,
    'div (#target)': '<div id="target"></div>',
    'pay-button "Pay"': '<pay-button id="target">Pay</pay-button>',
  };
  for (const [name, host] of Object.entries(hosts)) {
    const isClosed = !host.startsWith('<iframe');
    const opened = await pageWith(t, `${COUNT_FRAME}<style>#target { display: block; height: 50px }</style>${host}
      ${isClosed ? `<script>
        const root = document.getElementById('target').attachShadow({ mode: 'closed' });
        root.innerHTML = '<slot></slot><iframe src="${frame}" style="position: absolute; inset: 0 auto auto 0; '
          + 'height: 50px; border: 0"></iframe>';
      </script>` : ''}`, [], addressOf);
    if (!opened) return;
    const { seen, sent, touch, touchAt, until } = opened;
    await reachFrame(opened);
    const isTouchedOnce = async () => {
      await until('seen["touchstart frame"] > 0');
      return (await seen())['touchstart frame'] === 1 && sent() === 1;
    };
    const { note } = await touch({ selector: '#target' });
    assert.equal(note, `The page does not tell whether ${name} got the touch. Check that the page has done what you `
      + 'expect.');
    assert.ok(await isTouchedOnce(), name);
    if (isClosed) continue;
    const { hit, note: noteOfPlace } = await touchAt({ kind: 'tap', x: 20, y: 20 });
    assert.ok(await isTouchedOnce());
    assert.equal(hit?.selector, '#target');
    assert.match(noteOfPlace ?? '', /^The page does not tell whether iframe \(#target\) got the touch\. /);
  }
});

test('a frame that comes under the finger gets one touch only, which is not taken for a lost one', async (t) => {
  const { addressOf, frame } = await siteWithFrame(t);
  const comes: OnTouch[] = [];
  for (const source of [`src = '${frame}'`, `srcdoc = ${JSON.stringify(FRAME).replaceAll('</', '<\\/')}`]) {
    const opened = await pageWith(t, `${COUNT_FRAME}${BUTTONS}<script>
      const ad = Object.assign(document.createElement('iframe'), { id: 'ad' });
      ad.style.top = '200px';
      ad.${source};
      document.body.append(ad);
    </script>`, comes, addressOf);
    if (!opened) return;
    const { seen, sent, touch, touchAt, until, valueOf } = opened;
    const place = (top: number) => valueOf(`ad.style.top = '${top}px', 0`);
    const come: OnTouch = async (act) => {
      await place(0);
      await reachFrame(opened);
      await act();
      await until('seen["click frame"] > 0');
    };
    const isForFrame = (e: unknown) => failsWith(
      'page_exception', /^The page moved: iframe \(#ad\) may have got the touch in place of button "Send"$/,
    )(e) && !(e as ToolError).retryable && /before you touch it again/.test((e as ToolError).hint);

    for (const gesture of [TAP, { kind: 'hold', ms: 10 }] as const) {
      await place(200);
      comes.push(come);
      await assert.rejects(touch(SEND, gesture), isForFrame);
      assert.deepEqual([await seen(), sent()], [inFrame, 1], `${source} ${gesture.kind}`);
    }
    await place(200);
    comes.push(come);
    const { hit, note } = await touchAt({ kind: 'tap', x: 20, y: 20 });
    assert.equal(hit?.selector, '#ad');
    assert.match(note ?? '', /^The page does not tell whether iframe \(#ad\) got the touch\. /);
    assert.deepEqual([await seen(), sent()], [inFrame, 1]);

    // Nothing shows it any more once the touch is over.
    await valueOf("addEventListener('message', ({ data }) => { if (data === 'click frame') ad.remove(); }), 0");
    await place(200);
    comes.push(come);
    await assert.rejects(touch(), (e: ToolError) => (
      failsWith('page_exception', /^The page did not get the touch on button "Send"$/)(e)
        && !e.retryable && /such as a frame that has closed since/.test(e.hint)
    ));
    assert.deepEqual([await seen(), sent()], [inFrame, 1]);
  }
});

test('a frame that closes as soon as it gets a touch has still got it, even in a closed shadow root', async (t) => {
  const { addressOf, frame } = await siteWithFrame(t);
  const comes: OnTouch[] = [];
  const opened = await pageWith(t, `${COUNT_FRAME}<style>
      body { height: 5000px }
      #pay, #banner { position: absolute; top: 200px; left: 0; width: 200px; height: 50px }
    </style>${BUTTONS}<pay-button id="pay"></pay-button><div id="banner"></div><script>
      const [payment, offer] = [pay, banner].map((host) => host.attachShadow({ mode: 'closed' }));
      let delayMs = 0;
      let onDrawn;
      let src = '${frame}';
      /** Gives one of them a frame, which is only drawn once it can be seen. */
      const fill = (root) => {
        root.innerHTML = '<iframe style="position: absolute; left: 0; height: 50px; border: 0">';
        root.firstChild.src = src;
        window.drawn = new Promise((resolve) => { onDrawn = resolve; });
      };
      addEventListener('message', ({ data }) => {
        if (data === 'drawn') onDrawn();
        if (data !== 'click frame') return;
        setTimeout(() => {
          payment.innerHTML = '<span>Processing...</span>';
          banner.style.top = '200px';
          offer.innerHTML = '';
        }, delayMs);
      });
    </script>`, comes, addressOf);
  if (!opened) return;
  const { seen, sent, touch, touchAt, valueOf } = opened;
  const show = async (script: string) => {
    await valueOf(`(async () => { ${script}; await drawn; })()`);
    await reachFrame(opened);
  };
  const HOLD: ElementGesture = { kind: 'hold', ms: 10 };
  const actsOn = (wanted: Wanted) => [
    () => touch(wanted), () => touch(wanted, HOLD), () => touchAt({ ...TAP, x: 20, y: 20 } as Gesture),
  ];
  const getsOne = async (act: () => Promise<Partial<TouchResult>>, name: string, what: string) => {
    const { note } = await act();
    assert.deepEqual([await seen(), sent()], [inFrame, 1], what);
    assert.equal(note, `The page does not tell whether ${name} got the touch. Check that the page has done what you `
      + 'expect.', what);
  };
  // The browser counts some of what a frame of the same site gets as if the page had got it.
  for (const [src, delayMs] of [['/frame', 0], [frame, 0], [frame, 400]] as const) {
    for (const [i, act] of actsOn({ selector: '#pay' }).entries()) {
      await show(`src = '${src}'; delayMs = ${delayMs}; pay.style.top = '0'; fill(payment)`);
      await getsOne(act, 'pay-button (#pay)', `${i}, ${src} closed after ${delayMs} ms`);
    }
  }
  // Just before the touch, one comes over the button, or the page moves and brings it there.
  for (const [top, move, acts] of [
    [200, "banner.style.top = '0'", actsOn(SEND)], [1000, 'scrollTo(0, 1000)', actsOn(SEND).slice(0, 1)],
  ] as const) {
    for (const [i, act] of acts.entries()) {
      await valueOf(`scrollTo(0, 0); pay.style.top = '200px'; banner.style.top = '${top}px'; fill(offer), 0`);
      comes.push(async (send) => {
        await show(move);
        await send();
      });
      await getsOne(act, 'button "Send"', `${i}, ${move}`);
    }
  }
});

test('a page that is too busy to tell what it has got is not touched twice, and the command says so', async (t) => {
  const losses: OnTouch[] = [];
  const opened = await pageWith(t, BUTTONS, losses);
  if (!opened) return;
  const { sent, touch, touchAt, valueOf } = opened;
  const keepBusy = () => valueOf('setTimeout(() => { for (const end = Date.now() + 5000; Date.now() < end;); }), 0');
  losses.push(async () => { await keepBusy(); });
  const { hit, note } = await touch();
  assert.deepEqual([hit, sent()], [send, 1]);
  assert.match(note ?? '', /^The page does not tell whether button "Send" got the touch\. Check /);
  await valueOf('0');
  await keepBusy();
  const unseen = await touchAt({ kind: 'tap', x: 20, y: 20 });
  assert.deepEqual([unseen.hit, sent()], [undefined, 1]);
  assert.match(unseen.note ?? '', /^The page does not tell what is at 20, 20, nor whether it got the touch\. Check /);
});

test('a place where the page has nothing is told with the size of what can be seen', async (t) => {
  const opened = await pageWith(t, BUTTONS);
  if (!opened) return;
  for (const gesture of [
    { kind: 'tap', x: 1200, y: 3000 }, { kind: 'hold', x: 1200, y: 3000, ms: 10 },
    { kind: 'swipe', from: [1200, 3000], to: [1200, 2000], ms: 20 },
  ] as Gesture[]) {
    const { hit, note } = await opened.touchAt(gesture);
    assert.equal(hit, null);
    assert.match(note ?? '', /^Nothing of the page is at 1200, 3000: its visible part is 400 x 800 CSS pixels\. /);
  }
});

test('nothing of cdphone goes on listening to the page after a touch', async (t) => {
  const losses: OnTouch[] = [];
  const opened = await pageWith(t, BUTTONS, losses);
  if (!opened) return;
  const { devtools, touch } = opened;
  // cdphone listens in a world of its own.
  const worlds: { id: number; name: string }[] = [];
  devtools.on('Runtime.executionContextCreated', ({ context }) => { worlds.push(context); });
  await devtools.send('Runtime.enable');
  const listened = async () => {
    const { result: { objectId } } = await devtools.send<{ result: { objectId: string } }>('Runtime.evaluate', {
      expression: 'window', contextId: worlds.findLast(({ name }) => name === 'cdphone')?.id,
    });
    const { listeners } = await devtools.send<{ listeners: { type: string }[] }>('DOMDebugger.getEventListeners', {
      objectId,
    });
    return listeners.map(({ type }) => type);
  };
  let during: string[] = [];
  losses.push(async (act) => {
    during = await listened();
    await act();
  });
  await touch();
  assert.ok(during.includes('touchstart'), 'the page is listened to during the touch');
  assert.deepEqual(await listened(), []);
  losses.push(async () => {}, async () => {});
  await assert.rejects(touch());
  assert.deepEqual(await listened(), []);
});
