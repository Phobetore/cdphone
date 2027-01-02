import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { CdpClient } from '../src/cdp/client.js';
import type { ToolError } from '../src/core/errors.js';
import type { ElementInfo, Wanted } from '../src/pages/elements.js';
import type { ElementGesture, Gesture } from '../src/pages/gestures.js';
import type { PageSession } from '../src/pages/page-session.js';
import { touchElement, touchPlace } from '../src/pages/touching.js';
import { cleanUp } from './helpers/cleanup.js';
import { failsWith } from './helpers/errors.js';
import { html, openPage } from './helpers/page.js';

const timeoutMs = 20_000;
const TAP: ElementGesture = { kind: 'tap' };
const SEND: Wanted = { selector: '#send' };
const send: ElementInfo = { tag: 'button', text: 'Send', selector: '#send' };
const other: ElementInfo = { tag: 'button', text: 'Delete', selector: '#other' };

type OnTouch = (touch: () => Promise<void>) => Promise<void>;

/**
 * A page of 400 × 800 pixels, as on a phone, which counts the touches and the clicks that its elements get, by id. What
 * happens to a touch on its way is played by "onTouch", in place of the next touches of the session, one by one.
 */
async function pageWith(t: TestContext, content: string, onTouch: OnTouch[] = []) {
  const opened = await openPage(t);
  if (!opened) return undefined;
  const { page, valueOf, wsUrl } = opened;
  const devtools = await CdpClient.connect(wsUrl, { timeoutMs });
  cleanUp(t, () => devtools.close());
  await devtools.send('Emulation.setDeviceMetricsOverride', {
    width: 400, height: 800, deviceScaleFactor: 1, mobile: true,
  });
  await page.navigate(html(`<!doctype html><meta name="viewport" content="width=device-width">
    <style>body { margin: 0 } button, a, div { display: block; width: 200px; height: 50px }</style>
    <script>
      window.seen = {};
      for (const type of ['touchstart', 'click']) document.addEventListener(type, ({ target: { id, localName } }) => {
        const name = type + ' ' + (id || localName);
        seen[name] = (seen[name] ?? 0) + 1;
      });
    </script>${content}`), { timeoutMs });
  const played = new Proxy(page, {
    get: (session, name) => {
      const value: unknown = Reflect.get(session, name, session);
      if (typeof value !== 'function') return value;
      if (name !== 'touch') return value.bind(session);
      return (gesture: Gesture, limits: Parameters<PageSession['touch']>[1]) => {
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
    seen: () => valueOf('const now = seen; seen = {}; now') as Promise<Record<string, number>>,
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

test('a touch that arrives is never done twice, whatever the page does of it', async (t) => {
  const on = 'document.getElementById("send").addEventListener';
  const remove = "document.getElementById('send').remove()";
  for (const [what, script, expected, note] of [
    ['nothing', '', once],
    ['the page keeps the events for itself', `for (const type of ['pointerdown', 'touchstart', 'touchend', 'click']) {
      addEventListener(type, (event) => {
        event.stopImmediatePropagation();
        seen[type] = (seen[type] ?? 0) + 1;
      }, true);
    }`, { pointerdown: 1, touchstart: 1, touchend: 1, click: 1 }],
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

test('nothing is made up when the page cannot tell, and the controls of the browser need no click', async (t) => {
  const opened = await pageWith(t, `<iframe id="frame" srcdoc="x"></iframe><input id="range" type="range">
    <video id="video" controls></video><a id="link" href="about:blank">Leave</a>`);
  if (!opened) return;
  const { touch } = opened;
  for (const id of ['frame', 'range', 'video', 'link']) {
    const { hit, note } = await touch({ selector: `#${id}` });
    assert.deepEqual([hit?.selector, note], [`#${id}`, undefined]);
  }
});

test('a frame that is hidden from the page gets one touch only, and the command cannot tell', async (t) => {
  const opened = await pageWith(t, `<div id="hidden"></div><script>
    const frame = document.createElement('iframe');
    document.getElementById('hidden').attachShadow({ mode: 'closed' }).append(frame);
    frame.contentWindow.addEventListener('touchstart', () => { seen.frame = (seen.frame ?? 0) + 1; });
  </script>`);
  if (!opened) return;
  const { note } = await opened.touch({ selector: '#hidden' });
  assert.match(note ?? '', /^The page does not tell whether div \(#hidden\) got the touch\. Check that /);
  assert.deepEqual(await opened.seen(), { frame: 1 });
});
