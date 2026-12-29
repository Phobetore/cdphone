import { setTimeout as sleep } from 'node:timers/promises';
import type { Display } from '../cdp/visibility.js';
import { Budget } from '../core/budget.js';
import { ToolError, toToolError } from '../core/errors.js';
import { absenceOf, isOnScreen, notShown, showApp, type AppState } from '../drivers/app.js';
import type { TargetHandle } from '../drivers/types.js';
import type { DialogRule, Limits, PageSession } from '../pages/page-session.js';
import { watchFront } from './tabs.js';

/** How long a page can take to say whether it is shown. */
const ANSWER_LIMIT_MS = 1000;
/** How long a page or its application can take to be displayed, for what can do without it, then for the rest. */
const DISPLAY_LIMIT_MS = 2000;
const LONG_DISPLAY_LIMIT_MS = 5000;
/** How long a page can take to be found and to draw, once its application is known to stay behind. */
const LOOK_LIMIT_MS = 2000;
const POLL_MS = 50;
/** How long a capture or a touch can take before the page and the phone are asked whether it is still there. */
const SLOW_MS = 2000;

const COVERED = 'Look at the phone: another tab, or another screen of the browser such as its settings, can cover the '
  + 'page. If you see the page,';
/** Android sees the browser, but its page draws nothing. */
const NOT_DRAWN = {
  problem: 'does not show its page',
  hint: `${COVERED} it is only slow to draw. Then run the command again.`,
};
/** The same for a command that goes on without it, then runs out of time: it may only have needed more. */
const NOT_DRAWN_YET = { ...NOT_DRAWN, hint: `${COVERED} allow more time with --timeout.` };
const LEFT = {
  problem: 'went behind another application of the phone',
  hint: 'Run the command again, which brings it back to the front, and leave it there until the end.',
};

type Log = (line: string) => void;

export interface UseOptions {
  /** Whether the work is of no use, or never ends, on a page that is not on the screen. */
  mustBeShown?: boolean;
  /** Called when the page has taken the place of a tab of somebody else. */
  onHide?: () => void;
  /** How to answer the dialog boxes of the page during the work. Without it, they are for whoever sees them. */
  dialogs?: DialogRule;
  /** Whether the page can ask something because of the work, even a moment after it. */
  canAskLater?: boolean;
  /** Whether the work asks nothing of the page, and can be done while a dialog box holds it back. */
  canBeHeld?: boolean;
}

interface ShowOptions extends UseOptions {
  /** What is known already of the application, when the phone has just been asked. */
  app?: AppState;
  /** Whether the page is that of the tab that the browser shows. The tabs are then left as they are. */
  isCurrentTab?: boolean;
  /**
   * Whether a page that draws nothing is accepted, even if it must be shown, as long as nothing else tells that it is
   * not there. This is then given back.
   */
  canBeSlow?: boolean;
}

/**
 * Makes sure that a page draws and takes touches: puts its application in front of those of the phone, then its tab in
 * front of the others. The page is asked first, which is quick, and the phone only when it is hidden or draws nothing.
 * Rejects when the page must be shown and is not. Otherwise, gives what prevents it.
 */
export async function showPage(
  page: PageSession,
  handle: TargetHandle,
  budget: Budget,
  log: Log,
  { mustBeShown = false, app, isCurrentTab = false, canBeSlow = false, onHide }: ShowOptions = {},
): Promise<ToolError | undefined> {
  const { signal } = budget;
  const showTab = async (limits: () => Limits) => {
    if (isCurrentTab) return;
    const { tabId } = page;
    const hasHidden = onHide && await watchFront(handle, budget, tabId);
    await page.bringToFront(limits());
    if (await hasHidden?.(tabId)) onHide?.();
  };
  if (!handle.bringToFront) {
    await showTab(() => ({ timeoutMs: budget.left, signal }));
    return undefined;
  }
  const tryToShowTab = () => unlessSilent(showTab(() => limitsOf(budget)), signal);

  let state = await displayOf(page, budget);
  if (state === 'shown') {
    // Its tab is in front already, but may not have the focus.
    if (mustBeShown) await tryToShowTab();
    return undefined;
  }
  const isSlow = state === 'still' && canBeSlow;
  const limitMs = mustBeShown ? LONG_DISPLAY_LIMIT_MS : DISPLAY_LIMIT_MS;
  if (app !== 'in front' && app !== 'brought') {
    try {
      app = await showApp(handle, budget, log, { isHidden: !isSlow, limitMs });
    } catch (e) {
      signal?.throwIfAborted();
      if (mustBeShown) throw e;
      const problem = toToolError(e);
      log(problem.message);
      return problem;
    }
  }
  // It is slow to draw, most of the time. Android sees the application, but not which of its screens this is.
  const isAccepted = isSlow ? app !== 'brought' : state === 'still' && app === 'in front' && !mustBeShown;
  if (isAccepted) return absenceOf(handle, NOT_DRAWN_YET);
  await tryToShowTab();

  const display = new Budget('Displaying the page', Math.min(limitMs, budget.left / 2));
  // A page that does not answer can be blocked by a script: waiting would only take time from the command.
  while (state === 'hidden' || state === 'still') {
    if (display.isSpent) {
      const notDrawn = mustBeShown ? NOT_DRAWN : NOT_DRAWN_YET;
      const problem = await notShown(handle, budget, app === 'unknown' ? undefined : notDrawn);
      if (mustBeShown) throw problem;
      log(problem.message);
      return problem;
    }
    await sleep(POLL_MS, undefined, { signal }).catch(() => {});
    state = await displayOf(page, budget);
  }
  return undefined;
}

/**
 * Does the work of a command on a page, once it is shown as far as it can be. A script that waits for an image never
 * ends on a page that is not: when the time is up, this is what the user has to know.
 */
export async function workOnShown<T>(
  page: PageSession,
  handle: TargetHandle,
  budget: Budget,
  log: Log,
  work: (page: PageSession) => Promise<T>,
  options: ShowOptions,
): Promise<T> {
  const problem = await showPage(page, handle, budget, log, options);
  try {
    return await work(page);
  } catch (e) {
    const { code, message, details } = toToolError(e);
    if (!problem || code !== 'timeout') throw e;
    throw new ToolError(code, message, { hint: `${problem.message}. ${problem.hint}`, details });
  }
}

/**
 * Puts the application of a page on the screen. Rejects when it stays behind, unless its page draws all the same:
 * Android only tells of the activities, and a WebView can also be in a keyboard, or in a window over the other
 * applications. "pageOf" gives this page, and is only called then.
 */
export async function showAppOf(
  pageOf: (budget: Budget) => PageSession | Promise<PageSession>,
  handle: TargetHandle,
  budget: Budget,
  log: Log,
): Promise<AppState> {
  try {
    return await showApp(handle, budget, log);
  } catch (e) {
    const { signal } = budget;
    const draws = async () => {
      const look = new Budget('Looking at the page', Math.min(LOOK_LIMIT_MS, budget.left / 2), { signal });
      return await displayOf(await pageOf(look), look) === 'shown';
    };
    const { code, message } = toToolError(e);
    const isUsable = code === 'browser_not_running' && await draws().catch(() => false);
    signal?.throwIfAborted();
    if (!isUsable) throw e;
    log(`${message}, but its page draws`);
    return 'unknown';
  }
}

/** Does what it can to put the application of a browser on the screen. Never rejects, except when nobody waits. */
export async function tryToShowApp(handle: TargetHandle, budget: Budget, log: Log): Promise<void> {
  try {
    await showApp(handle, budget, log, { isHidden: true, limitMs: DISPLAY_LIMIT_MS });
  } catch (e) {
    budget.signal?.throwIfAborted();
    log(toToolError(e).message);
  }
}

/**
 * Does something that needs the page on the screen, and that would never end once the user has left it. When it takes
 * longer than "usualMs", the page and the phone are asked from time to time. The work has to end soon after the signal
 * that it is given, and is always waited for: it may still have to lift a finger, before its connection is left.
 */
export async function whileShown<T>(
  page: PageSession,
  handle: TargetHandle,
  budget: Budget,
  log: Log,
  work: (signal: AbortSignal) => Promise<T>,
  usualMs = 0,
): Promise<T> {
  const over = new AbortController();
  const signal = AbortSignal.any([over.signal, ...budget.signal ? [budget.signal] : []]);
  const { left } = budget;
  const result = work(signal);
  let isOver = false;
  const end = result.then(() => {}, () => {}).then(() => { isOver = true; });
  try {
    for (let waitMs = Math.min(usualMs + SLOW_MS, (usualMs + left) / 2, left); ; waitMs = SLOW_MS) {
      await Promise.race([end, sleep(waitMs, undefined, { signal }).catch(() => {})]);
      // Once nobody waits any more, nothing here would take time, and another turn would block the whole service.
      if (isOver || signal.aborted) break;
      // It can still end first, on a phone that is only slow. Out of time, it says so itself.
      const problem = await Promise.race([end, hasLeft(page, handle, budget, log).catch(() => undefined)]);
      if (problem) throw problem;
    }
    return await result;
  } finally {
    over.abort();
    await end;
  }
}

/** What to say of a page that has left the screen, or nothing when it is still there as far as anything tells. */
async function hasLeft(
  page: PageSession,
  handle: TargetHandle,
  budget: Budget,
  log: Log,
): Promise<ToolError | undefined> {
  if (!handle.isInFront) return undefined;
  const display = await displayOf(page, budget);
  if (display === 'shown') return undefined;
  const isInFront = await isOnScreen(handle, budget, log);
  // A page that is busy may not answer in time, or may not draw.
  if (display !== 'hidden' && isInFront !== false) return undefined;
  return notShown(handle, budget, isInFront ? NOT_DRAWN : LEFT);
}

function displayOf(page: PageSession, budget: Budget): Promise<Display | 'silent'> {
  return unlessSilent(page.display(limitsOf(budget)), budget.signal);
}

function limitsOf({ left, signal }: Budget) {
  return { timeoutMs: Math.min(ANSWER_LIMIT_MS, left / 3), signal };
}

/** Android freezes some applications in the background: their pages then no longer answer. */
async function unlessSilent<T>(answer: Promise<T>, signal: AbortSignal | undefined): Promise<T | 'silent'> {
  try {
    return await answer;
  } catch (e) {
    if (signal?.aborted || toToolError(e).code !== 'timeout') throw e;
    return 'silent';
  }
}
