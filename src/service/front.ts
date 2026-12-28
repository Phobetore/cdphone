import { setTimeout as sleep } from 'node:timers/promises';
import { Budget } from '../core/budget.js';
import { toToolError, withTimeout } from '../core/errors.js';
import type { TargetHandle } from '../drivers/types.js';
import type { PageSession } from '../pages/page-session.js';

/** How long a page can take to say whether it is shown. */
const ANSWER_LIMIT_MS = 1000;
const FRONT_LIMIT_MS = 5000;
/** How long an application can take to be displayed. */
const DISPLAY_LIMIT_MS = 2000;
const POLL_MS = 50;

type Log = (line: string) => void;

/**
 * Makes sure that a page draws and takes touches: puts its tab in front of the others, then its application in front of
 * those of the phone. The phone is only asked to when the page is hidden, or does not answer, as when Android has
 * frozen its application.
 */
export async function showPage(page: PageSession, handle: TargetHandle, budget: Budget, log: Log): Promise<void> {
  const { signal } = budget;
  if (!handle.bringToFront) return page.bringToFront({ timeoutMs: budget.left, signal });

  const look = async (): Promise<'shown' | 'hidden' | 'silent'> => {
    const limits = { timeoutMs: Math.min(ANSWER_LIMIT_MS, budget.left / 3), signal };
    try {
      await page.bringToFront(limits);
      return await page.isShown(limits) ? 'shown' : 'hidden';
    } catch (e) {
      if (signal?.aborted || toToolError(e).code !== 'timeout') throw e;
      return 'silent';
    }
  };
  const state = await look();
  if (state === 'shown') return;
  const isDone = await bringAppToFront(handle, budget, log);
  // A script can block the page: waiting would then only take time from the command.
  if (!isDone || state === 'silent') return;
  const display = new Budget('Displaying the page', Math.min(DISPLAY_LIMIT_MS, budget.left / 2));
  while (await look() === 'hidden') {
    if (display.isSpent) {
      log('the page stays hidden, although its application was brought to the front');
      return;
    }
    await sleep(POLL_MS, undefined, { signal }).catch(() => {});
  }
}

/** Gives whether the phone has accepted. If not, the command goes on: most of them do not need the page to be shown. */
export async function bringAppToFront(handle: TargetHandle, budget: Budget, log: Log): Promise<boolean> {
  if (!handle.bringToFront) return false;
  const { signal } = budget;
  try {
    const limitMs = Math.min(FRONT_LIMIT_MS, budget.left / 2);
    await withTimeout(handle.bringToFront(), limitMs, 'Bringing the application to the front', signal);
    return true;
  } catch (e) {
    if (signal?.aborted) throw signal.reason;
    log(`the application could not be brought to the front: ${toToolError(e).message}`);
    return false;
  }
}
