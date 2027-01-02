import { setTimeout as sleep } from 'node:timers/promises';
import { settlesWithin, ToolError } from '../core/errors.js';
import { hitAt, isFrame, locate, LOOK, nameOf, type Touched, type Wanted } from './elements.js';
import { gestureSteps, type ElementGesture, type Gesture } from './gestures.js';
import type { Limits, PageSession } from './page-session.js';

/** What was under the first finger, and what to tell the user besides. */
export interface TouchResult extends Touched { note?: string }

/** What the page has got of a tap or a hold. */
interface Reception {
  isReceived: boolean;
  /** Whether nothing else can have got it, where the page does not see it. */
  isSure: boolean;
  isCancelled: boolean;
  /** Whether what had to follow has come: a click for a tap, unless the page has refused it. */
  isComplete: boolean;
  /** What has got the touch, or only its click, in place of what was there just before. */
  stray?: Touched & { isClick: boolean };
}

/** How long a touch waits for the page to say what is under the finger, then what it has got. */
const ANSWER_LIMIT_MS = 1000;
/** How long a click can take to come. Most of them come at once. */
const CLICK_LIMIT_MS = 1000;
/** How long Android waits for a second tap on a page that can be zoomed, before the click, and a little more. */
const SECOND_TAP_MS = 400;
const LOOK_FIRST = `Look at the page before you touch it again. ${LOOK}`;
const CHECK = 'Check that the page has done what you expect.';

const IN_PAGE = String.raw`
  const POLL_MS = 50;
  const TOUCH_EVENTS = ['pointerdown', 'touchstart', 'touchend', 'touchcancel', 'click'];
  /** What can have a shadow root, besides the elements that the page defines itself. */
  const HOSTS = 'article, aside, blockquote, body, div, footer, h1, h2, h3, h4, h5, h6, header, main, nav, p, section, '
    + 'span';
  /**
   * Whether something else than the page can get the touch there. A shadow root that is closed does not tell that it
   * exists, but what it replaces is no longer drawn. It can hold a frame.
   */
  const mayHideFrame = (el) => {
    if (el.shadowRoot || !(el.matches(HOSTS) || el.localName.includes('-'))) return false;
    const content = document.createRange();
    content.selectNodeContents(el);
    return content.getClientRects().length === 0;
  };
  /** Notes what the page gets of the next touch, which is meant for "aim". */
  const watchTouch = (lifeMs) => {
    // That of a command that was interrupted.
    globalThis.__cdphoneTouch?.stop();
    const events = new Map();
    // The browser also counts the events that a script of the page keeps from the listeners.
    const counts = performance.eventCounts;
    const before = new Map(counts);
    const has = (type) => events.has(type) || (counts?.get(type) ?? 0) > (before.get(type) ?? 0);
    const isAimed = (el) => {
      const { hit, name } = aim;
      if (controlOf(el) === controlOf(hit) || (aim.el && isTouchedBy(aim.el, el))) return true;
      if (hit.isConnected) return false;
      // The page may have drawn the same thing again meanwhile.
      const { tag, text, selector } = describe(controlOf(el));
      return tag === name.tag && (text === name.text || selector === name.selector);
    };
    let stray;
    let wake = () => {};
    const note = (event) => {
      if (!aim?.hit || !event.isTrusted || events.has(event.type)) return;
      const isClick = event.type === 'click';
      const [target] = event.composedPath();
      if ((events.size === 0 || isClick) && !isAimed(target)) stray ??= { ...touchedOn(target), isClick };
      events.set(event.type, event);
      wake();
      // The listeners of the page come next, and can refuse the click.
      setTimeout(() => wake());
    };
    let isOver = false;
    const stop = () => {
      for (const type of TOUCH_EVENTS) removeEventListener(type, note, true);
      isOver = true;
      // The next touch can be watched already.
      if (globalThis.__cdphoneTouch === watch) delete globalThis.__cdphoneTouch;
    };
    const read = (needsClick) => {
      // The browser keeps for itself what is done to its own controls.
      const isRefused = ['touchstart', 'touchend'].some((type) => events.get(type)?.defaultPrevented)
        || aim.hit.matches('video, audio, input[type=range]');
      const isComplete = has('click') || (has('touchend') && (!needsClick || isRefused));
      const isSure = events.size > 0 || isComplete || (counts !== undefined && !mayHideFrame(aim.hit));
      return { isReceived: TOUCH_EVENTS.some(has), isSure, isCancelled: has('touchcancel'), isComplete, stray };
    };
    const conclude = (needsClick) => {
      stop();
      return read(needsClick);
    };
    const pause = (ms) => new Promise((resolve) => {
      wake = resolve;
      setTimeout(resolve, ms);
    });
    const awaitEnd = async (needsClick) => {
      while (!isOver) {
        const { isComplete, isCancelled } = read(needsClick);
        // A click can still follow: a browser also takes the touch away from a page that is slow to answer.
        if (isComplete || (isCancelled && !needsClick)) {
          // The click then comes long after the answer to the touch. What the page does of it has to be over too, as it
          // can open a dialog box, which this command has to answer.
          if (isZoomable()) await pause(0);
          return conclude(needsClick);
        }
        await pause(POLL_MS);
      }
      return null;
    };
    const watch = { stop, conclude, awaitEnd };
    for (const type of TOUCH_EVENTS) addEventListener(type, note, { capture: true, passive: true });
    setTimeout(stop, lifeMs);
    globalThis.__cdphoneTouch = watch;
  };
`;

/** Touches an element, which is brought in view first. Rejects when the page tells that it did not get the touch. */
export async function touchElement(
  page: PageSession,
  wanted: Wanted,
  gesture: ElementGesture,
  limits: () => Limits,
): Promise<TouchResult> {
  for (let isFirst = true; ; isFirst = false) {
    const place = await locate(page, wanted, limits(), watch(limits()));
    const { x, y } = place;
    const reception = await touchAndWatch(page, { ...gesture, x, y }, place, limits);
    // The page may have moved, or its keyboard closed, just before. One that has got anything is not touched twice.
    if (isFirst && gesture.kind === 'tap' && reception?.isSure && !reception.isReceived) continue;
    return conclude(place, reception, gesture.kind === 'tap', true);
  }
}

/** Touches a place, and gives what was there, or nothing at all when the page is too busy to say so in time. */
export async function touchPlace(
  page: PageSession,
  gesture: Gesture,
  limits: () => Limits,
): Promise<TouchResult | undefined> {
  const { kind } = gesture;
  // The page rarely gets the end of the others, as the browser takes them for a scroll or a zoom.
  const isWatched = kind === 'tap' || kind === 'hold';
  const [{ x, y } = { x: 0, y: 0 }] = gestureSteps(gesture)[0]!.touchPoints;
  const { timeoutMs, signal } = limits();
  const look = { timeoutMs: Math.min(ANSWER_LIMIT_MS, timeoutMs / 2), signal };
  // Before the touch, which can change the page.
  const touched = await hitAt(page, x, y, look, isWatched ? watch(limits()) : '').catch(() => undefined);
  if (touched && isWatched) {
    return conclude(touched, await touchAndWatch(page, gesture, touched, limits), kind === 'tap', false);
  }
  await page.touch(gesture, limits());
  return touched;
}

const watch = ({ timeoutMs }: Limits) => `${IN_PAGE} watchTouch(${timeoutMs});`;

/** Gives nothing when the page cannot tell, or has gone to another address. */
async function touchAndWatch(
  page: PageSession,
  gesture: Gesture,
  { hit, isDisabled, isZoomable }: Touched,
  limits: () => Limits,
): Promise<Reception | undefined> {
  const needsClick = gesture.kind === 'tap' && !isDisabled;
  if (hit === null || isFrame(hit)) {
    await page.touch(gesture, limits());
    // The click can open a dialog box, which this command has to answer.
    if (needsClick && isZoomable) await sleep(Math.min(SECOND_TAP_MS, limits().timeoutMs / 2));
    return undefined;
  }
  const ask = (call: string, { timeoutMs, signal }: Limits) => (
    page.ask<Reception | null>(`globalThis.__cdphoneTouch?.${call}(${needsClick}) ?? null`, 'Looking at the touch', {
      timeoutMs, signal,
    }).catch(() => null)
  );
  // Before the touch: the answer then comes as soon as the click, even when the page is busy with it for long.
  const answer = ask('awaitEnd', limits());
  await page.touch(gesture, limits());
  const { timeoutMs, signal } = limits();
  const isOver = await settlesWithin(answer, Math.min(CLICK_LIMIT_MS, timeoutMs / 3), signal);
  // A dialog box keeps the page from answering, and the touch has opened it.
  if (!isOver && page.dialog) return undefined;
  const last = isOver ? answer : ask('conclude', { timeoutMs: Math.min(ANSWER_LIMIT_MS, timeoutMs / 3), signal });
  return await last ?? undefined;
}

/** What to say of a tap or a hold, once the page has told what it has got of it. */
function conclude(aim: Touched, reception: Reception | undefined, isTap: boolean, isForElement: boolean): TouchResult {
  if (!reception || !aim.hit) return aim;
  const { isReceived, isSure, isCancelled, isComplete, stray } = reception;
  const name = nameOf(aim.hit);
  if (!isSure) return { ...aim, note: `The page does not tell whether ${name} got the touch. ${CHECK}` };
  if (!isReceived) {
    throw new ToolError('page_exception', `The page did not get the touch on ${name}`, {
      hint: `Something can cover this part of the page, such as the keyboard of the phone. ${LOOK} Then run the `
        + 'command again.',
      retryable: true,
    });
  }
  if (stray && !stray.isClick) {
    if (!isForElement) return conclude(stray, { ...reception, stray: undefined }, isTap, false);
    throw new ToolError('page_exception', `The page moved: ${nameOf(stray.hit!)} got the touch in place of ${name}`, {
      hint: LOOK_FIRST, details: { element: aim.hit, touched: stray.hit },
    });
  }
  if (isCancelled && !isComplete) {
    if (!isTap) {
      return { ...aim, note: `The browser ended the touch on ${name} early, as it does to open a menu or to scroll.` };
    }
    throw new ToolError('page_exception', `The browser has cancelled the touch on ${name}, so there was no click`, {
      hint: `It does so when the page scrolls, or when a gesture of the phone takes over. ${LOOK_FIRST}`,
    });
  }
  if (!isComplete) return { ...aim, note: `${name} got the touch, but no click. ${CHECK}` };
  if (!stray) return aim;
  return { ...aim, note: `${name} got the touch, but its click went to ${nameOf(stray.hit!)}. ${CHECK}` };
}
