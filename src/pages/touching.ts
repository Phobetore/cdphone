import { setTimeout as sleep } from 'node:timers/promises';
import { isTimeout, settlesWithin, ToolError } from '../core/errors.js';
import { hitAt, isFrame, locate, LOOK, nameOf, type Touched, type Wanted } from './elements.js';
import { gestureSteps, type ElementGesture, type Gesture } from './gestures.js';
import type { Limits, PageSession } from './page-session.js';

/** What was under the first finger, and what to tell the user besides. */
export interface TouchResult extends Touched { note?: string }

/** What the page has got of a tap or a hold. */
interface Reception {
  /**
   * "lost" when nothing has got it, and "elsewhere" when something that is gone since has. "unknown" is for what the
   * page cannot tell, such as what a frame gets.
   */
  arrival: 'received' | 'lost' | 'elsewhere' | 'unknown';
  isCancelled?: boolean;
  /** Whether what had to follow has come: a click for a tap, unless the page has refused it. */
  isComplete?: boolean;
  /** What has got the touch, or only its click, in place of what was there just before. */
  stray?: Touched & { isClick: boolean };
}

/** When nothing has come, also what is under the finger now, or null if it is still the same thing. */
type Conclusion = Reception & { under?: Reception['stray'] | null };

/** How long a touch waits for the page to say what is under the finger, then what it has got. */
const ANSWER_LIMIT_MS = 1000;
/** How long a click can take to come. Most of them come at once. */
const CLICK_LIMIT_MS = 1000;
/** How long Android waits for a second tap on a page that can be zoomed, before the click, and a little more. */
const SECOND_TAP_MS = 400;
const soon = ({ timeoutMs, signal }: Limits) => ({ timeoutMs: Math.min(ANSWER_LIMIT_MS, timeoutMs / 3), signal });
const LOOK_FIRST = `Look at the page before you touch it again. ${LOOK}`;
const CHECK = 'Check that the page has done what you expect.';

const IN_PAGE = String.raw`
  const POLL_MS = 50;
  /** The first one is also counted when a frame of the same site gets the touch. */
  const TOUCH_EVENTS = ['pointerdown', 'touchstart', 'touchend', 'touchcancel', 'click'];
  /** What the browser keeps for itself, without any click. The last two are lists that are always open. */
  const OWN_CONTROLS = 'video, audio, input[type=range], select[multiple], select[size]';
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
    /** Whether a frame was under the finger at some moment. It can close as soon as it gets the touch. */
    let hasSeenFrame = false;
    let isOver = false;
    const stop = () => {
      for (const type of TOUCH_EVENTS) removeEventListener(type, note, true);
      isOver = true;
      // The next touch can be watched already.
      if (globalThis.__cdphoneTouch === watch) delete globalThis.__cdphoneTouch;
    };
    const read = (needsClick) => {
      const isRefused = ['touchstart', 'touchend'].some((type) => events.get(type)?.defaultPrevented)
        || aim.hit.closest(OWN_CONTROLS) !== null;
      const isComplete = has('click') || (has('touchend') && (!needsClick || isRefused));
      const isReceived = events.size > 0 || TOUCH_EVENTS.slice(1).some(has);
      const isUnclear = counts === undefined || has('pointerdown');
      const otherwise = hasSeenFrame ? 'elsewhere' : isUnclear ? 'unknown' : 'lost';
      return { arrival: isReceived ? 'received' : otherwise, isCancelled: has('touchcancel'), isComplete, stray };
    };
    const conclude = (needsClick, x, y) => {
      stop();
      const reception = read(needsClick);
      if (reception.arrival === 'received') return reception;
      const el = elementUnder(x, y);
      return { ...reception, under: el && !isAimed(el) ? { ...touchedOn(el), isClick: false } : null };
    };
    const pause = (ms) => new Promise((resolve) => {
      wake = resolve;
      setTimeout(resolve, ms);
    });
    const awaitEnd = async (needsClick, x, y) => {
      while (!isOver) {
        hasSeenFrame ||= isFrame(elementUnder(x, y));
        const { isComplete, isCancelled } = read(needsClick);
        // A click can still follow: a browser also takes the touch away from a page that is slow to answer.
        if (isComplete || (isCancelled && !needsClick)) {
          // The click then comes long after the answer to the touch. What the page does of it has to be over too, as it
          // can open a dialog box, which this command has to answer.
          if (isZoomable()) await pause(0);
          return conclude(needsClick, x, y);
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
    // The page may have moved, or its keyboard closed, just before. Never twice if anything can have got the first one.
    if (isFirst && gesture.kind === 'tap' && reception?.arrival === 'lost') continue;
    return conclude(place, reception, gesture.kind === 'tap', true);
  }
}

/** Touches a place. Without "hit", the page was too busy to say in time what was there. */
export async function touchPlace(
  page: PageSession,
  gesture: Gesture,
  limits: () => Limits,
): Promise<Partial<TouchResult>> {
  const { kind } = gesture;
  // The page rarely gets the end of the others, as the browser takes them for a scroll or a zoom.
  const isWatched = kind === 'tap' || kind === 'hold';
  const [{ x, y } = { x: 0, y: 0 }] = gestureSteps(gesture)[0]!.touchPoints;
  const { timeoutMs, signal } = limits();
  const look = { timeoutMs: Math.min(ANSWER_LIMIT_MS, timeoutMs / 2), signal };
  // Before the touch, which can change the page.
  const touched = await hitAt(page, x, y, look, isWatched ? watch(limits()) : '').catch(() => undefined);
  if (touched?.hit && isWatched) {
    return conclude(touched, await touchAndWatch(page, gesture, touched, limits), kind === 'tap', false);
  }
  await page.touch(gesture, limits());
  if (touched?.hit === null) return { ...touched, note: nothingAt(x, y, touched.visible) };
  if (touched || !isWatched) return touched ?? {};
  return { note: `The page does not tell what is at ${x}, ${y}, nor whether it got the touch. ${CHECK}` };
}

const watch = ({ timeoutMs }: Limits) => `${IN_PAGE} watchTouch(${timeoutMs});`;

/** Gives nothing when there is nothing to say: the touch has opened a dialog box, or left for another address. */
async function touchAndWatch(
  page: PageSession,
  gesture: ElementGesture & { x: number; y: number },
  { hit, isDisabled, isZoomable, scrolled }: Touched,
  limits: () => Limits,
): Promise<Reception | undefined> {
  const { x, y } = gesture;
  const needsClick = gesture.kind === 'tap' && !isDisabled;
  if (hit && isFrame(hit)) {
    await page.touch(gesture, limits());
    // The click can open a dialog box, which this command has to answer.
    if (needsClick && isZoomable) await sleep(Math.min(SECOND_TAP_MS, limits().timeoutMs / 2));
    return { arrival: 'unknown' };
  }
  const ask = (name: 'awaitEnd' | 'conclude', { timeoutMs, signal }: Limits) => {
    const call = `globalThis.__cdphoneTouch?.${name}(${needsClick}, ${x}, ${y}) ?? null`;
    return page.ask<Conclusion | null>(call, 'Looking at the touch', { timeoutMs, signal })
      .catch((e: unknown): Conclusion | null => (isTimeout(e) ? { arrival: 'unknown' } : null));
  };
  // Before the touch: the answer then comes as soon as the click, even when the page is busy with it for long.
  const answer = ask('awaitEnd', limits());
  const start = limits();
  let wasForFrame = Promise.resolve(false);
  await page.touch(gesture, { ...start, onStart: () => {
    // A frame can close as soon as it gets the touch, and nothing then shows that it was there.
    wasForFrame = page.hasFrameAt(x, y, { ...soon(start), scrolled }).catch(() => true);
  } });
  const { timeoutMs, signal } = limits();
  const isOver = await settlesWithin(answer, Math.min(CLICK_LIMIT_MS, timeoutMs / 3), signal);
  // A dialog box keeps the page from answering, and the touch has opened it.
  if (!isOver && page.dialog) return undefined;
  const last = soon({ timeoutMs, signal });
  const conclusion = await (isOver ? answer : ask('conclude', last));
  if (conclusion?.under === undefined) return conclusion ?? undefined;
  const { under, ...reception } = conclusion;
  // A frame tells nothing of what it gets to the page around it.
  if (await page.hasFrameAt(x, y, last).catch(() => true)) {
    return { ...reception, arrival: 'unknown', stray: under ?? undefined };
  }
  return reception.arrival === 'lost' && await wasForFrame ? { ...reception, arrival: 'unknown' } : reception;
}

/** What to say of a tap or a hold, once the page has told what it has got of it. */
function conclude(aim: Touched, reception: Reception | undefined, isTap: boolean, isForElement: boolean): TouchResult {
  if (!reception || !aim.hit) return aim;
  const { arrival, isCancelled, isComplete, stray } = reception;
  const name = nameOf(aim.hit);
  if (stray && !stray.isClick) {
    if (!isForElement) return conclude(stray, { ...reception, stray: undefined }, isTap, false);
    const other = `${nameOf(stray.hit!)} ${arrival === 'received' ? 'got' : 'may have got'}`;
    throw new ToolError('page_exception', `The page moved: ${other} the touch in place of ${name}`, {
      hint: LOOK_FIRST, details: { element: aim.hit, touched: stray.hit },
    });
  }
  if (arrival === 'unknown') {
    return { ...aim, note: `The page does not tell whether ${name} got the touch. ${CHECK}` };
  }
  if (arrival !== 'received') {
    const isLost = arrival === 'lost';
    const hint = isLost ? 'Something can cover this part of the page, such as the keyboard of the phone. '
      + `${LOOK} Then run the command again.`
      : `Something else may have got it, such as a frame that has closed since. ${LOOK_FIRST}`;
    throw new ToolError('page_exception', `The page did not get the touch on ${name}`, { hint, retryable: isLost });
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

/** What to say of a place out of what can be seen of the page, which is often that of an image of the phone. */
function nothingAt(x: number, y: number, [width, height]: [number, number]): string {
  return `Nothing of the page is at ${x}, ${y}: its visible part is ${width} x ${height} CSS pixels. The image that `
    + '"cdphone shot" takes on a phone has more: divide a place in it by devicePixelRatio.';
}
