import { setTimeout as sleep } from 'node:timers/promises';
import { Budget } from '../core/budget.js';
import { ToolError, toToolError, withTimeout } from '../core/errors.js';
import { isWebView, placeOf } from './names.js';
import type { TargetHandle } from './types.js';

/** How long the phone can take to say what is on its screen, which is about 200 ms when it has nothing else to do. */
const LOOK_LIMIT_MS = 3000;
const START_LIMIT_MS = 5000;
/** How long an application can take to be displayed. */
const DISPLAY_LIMIT_MS = 5000;
const POLL_MS = 100;

type Log = (line: string) => void;

/**
 * "unknown" when Android does not say what is on the screen, even if the application was brought to the front, and
 * "behind" when it was left there because nobody wanted it any more.
 */
export type AppState = 'in front' | 'brought' | 'unknown' | 'behind';

interface ShowAppOptions {
  /** Whether its page seems to be hidden, which decides when Android does not say. */
  isHidden?: boolean;
  /** How long it can take to be displayed. */
  limitMs?: number;
  /** Whether someone still waits for it. */
  isWanted?: () => boolean;
}

/** What to say of a browser whose page is not on the screen: "Chrome on Pixel 8 <problem>". */
export interface Absence { problem: string; hint?: string }

/**
 * Makes sure that the application of a browser is on the screen, and brings it to the front if it is not. When Android
 * does not say, it is only brought there for a page that seems to be hidden. Rejects when it is known to stay behind.
 *
 * It has to be done before the browser is asked to show a tab. Behind another application, the browser would try to
 * come to the front by itself, Android would refuse, and the page would then say that it is visible.
 */
export async function showApp(
  handle: TargetHandle,
  budget: Budget,
  log: Log,
  { isHidden = false, limitMs = DISPLAY_LIMIT_MS, isWanted = () => true }: ShowAppOptions = {},
): Promise<AppState> {
  const { signal } = budget;
  if (!handle.bringToFront) return 'unknown';
  const isInFront = await isOnScreen(handle, budget, log);
  if (isInFront) return 'in front';
  if (isInFront === undefined && !(isHidden && isWanted())) return 'unknown';
  if (!isWanted()) return 'behind';

  let problem: string | undefined;
  try {
    const startMs = Math.min(START_LIMIT_MS, budget.left / 2);
    await withTimeout(handle.bringToFront(), startMs, 'Bringing the application to the front', signal);
  } catch (e) {
    signal?.throwIfAborted();
    problem = `could not be brought to the front: ${toToolError(e).message}`;
  }
  if (isInFront === undefined) {
    // It may have been there all the same.
    if (problem !== undefined) log(`the application ${problem}`);
    return 'unknown';
  }
  const display = new Budget('Displaying the application', Math.min(limitMs, budget.left / 2));
  for (let isFirst = true; ; isFirst = false) {
    const isThere = await isOnScreen(handle, budget, log);
    if (isThere) return 'brought';
    if (!isWanted()) return 'behind';
    if (problem !== undefined || display.isSpent) {
      // A phone that is busy with the application may not answer: only the page can then tell.
      if (isThere === undefined) return 'unknown';
      throw await notShown(handle, budget, problem === undefined ? undefined : { problem });
    }
    // Nothing comes in front of the lock screen: waiting would be for nothing.
    if (isFirst && await isLocked(handle, budget)) throw lockedScreen(handle);
    await sleep(POLL_MS, undefined, { signal }).catch(() => {});
  }
}

/** Whether Android sees the application of a browser. Gives nothing when the phone does not say. */
export async function isOnScreen(handle: TargetHandle, budget: Budget, log: Log): Promise<boolean | undefined> {
  if (!handle.isInFront) return undefined;
  const { left, signal } = budget;
  try {
    return await withTimeout(handle.isInFront(), Math.min(LOOK_LIMIT_MS, left / 2), 'Looking at the screen', signal);
  } catch (e) {
    signal?.throwIfAborted();
    log(`the phone did not say what is on its screen: ${toToolError(e).message}`);
    return undefined;
  }
}

async function isLocked(handle: TargetHandle, { left, signal }: Budget): Promise<boolean> {
  const limitMs = Math.min(LOOK_LIMIT_MS, left / 2);
  try {
    return await withTimeout(handle.isLocked(), limitMs, 'Looking at the lock screen', signal);
  } catch {
    signal?.throwIfAborted();
    return false;
  }
}

/** What to say of a page that cannot be put on the screen, or that has left it. The lock screen comes first. */
export async function notShown(handle: TargetHandle, budget: Budget, absence?: Absence): Promise<ToolError> {
  return await isLocked(handle, budget) ? lockedScreen(handle) : absenceOf(handle, absence);
}

export function absenceOf(
  handle: Pick<TargetHandle, 'descriptor' | 'deviceName'>,
  { problem, hint }: Absence = { problem: 'stays behind another application of the phone' },
): ToolError {
  const what = isWebView(handle.descriptor.id) ? 'application' : 'browser';
  return new ToolError('browser_not_running', `${placeOf(handle)} ${problem}`, {
    hint: hint ?? `Look at the phone: something can cover the ${what}, or ask you a question. Bring the ${what} to the `
      + 'front, then run the command again.',
    retryable: true,
  });
}

export function lockedScreen({ descriptor: { serial }, deviceName = serial }: TargetHandle): ToolError {
  return new ToolError('device_locked', `The screen of ${deviceName} is locked or off: it gives no image`);
}
