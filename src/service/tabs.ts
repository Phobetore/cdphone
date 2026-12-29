import { setTimeout as sleep } from 'node:timers/promises';
import { CdpClient, whenCrashed } from '../cdp/client.js';
import { isSpare, listTargets, type CdpTargetInfo } from '../cdp/http.js';
import { isVisible } from '../cdp/visibility.js';
import { Budget } from '../core/budget.js';
import { ToolError, toToolError, withTimeout } from '../core/errors.js';
import { isWebView, placeOf } from '../drivers/names.js';
import type { TargetDescriptor, TargetHandle } from '../drivers/types.js';

/** How long a browser can take to list its tabs before it seems to be frozen. */
const SILENCE_LIMIT_MS = 2000;
const FIRST_TAB_LIMIT_MS = 2000;
/** How long none of the tabs can be shown, as when the screen comes on or the user goes from one to another. */
const SHOW_LIMIT_MS = 2000;
/** How long a tab that does not answer keeps the next ones from being looked at. */
const LOOK_LIMIT_MS = 2000;
const BROWSER_ANSWER_LIMIT_MS = 1000;
const POLL_MS = 100;

/** Brings to the front a browser that does not answer. */
export type OnSilence = () => Promise<unknown>;

export function baseOf(handle: TargetHandle, budget: Budget): Promise<string> {
  return withTimeout(handle.cdpBase(), budget.left, `Connecting to ${placeOf(handle)}`, budget.signal);
}

/**
 * The browser gives first the tab that was opened or shown last. This may not be the one that it shows: a tab opened in
 * the background comes first too.
 */
export async function listTabs(handle: TargetHandle, budget: Budget, onSilence?: OnSilence): Promise<CdpTargetInfo[]> {
  const base = await baseOf(handle, budget);
  const ask = async (signal = budget.signal) => listTargets(base, budget.left, signal);
  const targets = await (onSilence ? askDespiteSilence(ask, budget, onSilence) : ask());
  const isEmpty = hasTabsOfUser(handle.descriptor) ? isSpare : () => false;
  return targets.filter((target) => target.type === 'page' && !isEmpty(target));
}

/**
 * To be called just before cdphone shows a tab, with the id of the one that it has until then, if any. Gives what tells
 * then whether the tab shown, by its id, has taken the place of a tab of somebody else.
 *
 * The pages cannot tell it: Playwright makes all of them believe that they are visible, and one can take a while to
 * come back with its application. In the list, a tab that was in front of its window already keeps its place when it is
 * shown again, even after a tab opened in the background or in another window. Any other one becomes the first.
 */
export async function watchFront(
  handle: TargetHandle,
  budget: Budget,
  ownId: string | undefined,
): Promise<(shownId: string) => Promise<boolean>> {
  const first = async () => {
    const look = new Budget('Looking at the tabs', Math.min(BROWSER_ANSWER_LIMIT_MS, budget.left / 3), {
      signal: budget.signal,
    });
    return (await listTabs(handle, look).catch(() => []))[0]?.id;
  };
  const before = await first();
  return async (shownId) => before !== undefined && before !== ownId && await first() === shownId;
}

/**
 * Android freezes a browser that stays behind the other applications: it then accepts connections, and never answers.
 * So one that is silent is brought to the front, then asked again. As it may only be slow, the first request goes on
 * meanwhile: to begin it again would lose the time that it has already taken.
 */
async function askDespiteSilence<T>(
  ask: (signal: AbortSignal) => Promise<T>,
  budget: Budget,
  onSilence: OnSilence,
): Promise<T> {
  const over = new AbortController();
  const signal = AbortSignal.any([over.signal, ...budget.signal ? [budget.signal] : []]);
  try {
    const first = ask(signal);
    try {
      return await withTimeout(first, Math.min(SILENCE_LIMIT_MS, budget.left / 3), 'The first request');
    } catch (e) {
      if (signal.aborted || toToolError(e).code !== 'timeout') throw e;
    }
    await onSilence();
    const second = ask(signal);
    return await Promise.any([first, second]).catch(() => second);
  } finally {
    // The other request may never end by itself.
    over.abort();
  }
}

/** The browser of this computer has a profile of its own, and a WebView only has the page of its application. */
export function hasTabsOfUser({ id, driver }: TargetDescriptor): boolean {
  return driver !== 'local' && !isWebView(id);
}

/** A browser that has just started has no tab for a moment. Never gives an empty list. */
export async function waitForTabs(
  handle: TargetHandle,
  budget: Budget,
  onSilence?: OnSilence,
): Promise<CdpTargetInfo[]> {
  const { signal } = budget;
  let wait: Budget | undefined;
  for (;;) {
    const tabs = await listTabs(handle, budget, onSilence);
    if (tabs.length > 0) return tabs;
    // Only from its first answer, which can have taken a while.
    wait ??= new Budget('Waiting for the first tab', Math.min(FIRST_TAB_LIMIT_MS, budget.left / 2));
    if (wait.isSpent) throw withoutTab(handle);
    // If the signal ends it, the next request fails with the reason.
    await sleep(POLL_MS, undefined, { signal }).catch(() => {});
  }
}

/**
 * The tab that the browser shows. Only the tabs say it, so those that the browser lists before it are asked too. When
 * they are all hidden, or when the browser does not answer, "onHidden" can bring it to the front, once.
 */
export async function findShownTab(
  handle: TargetHandle,
  budget: Budget,
  onHidden?: () => Promise<unknown>,
): Promise<CdpTargetInfo> {
  const { signal } = budget;
  const newWait = () => new Budget('Waiting for a tab to be shown', Math.min(SHOW_LIMIT_MS, budget.left / 2));
  let wait = newWait();
  let bringToFront: (() => Promise<void>) | undefined = onHidden && (async () => {
    bringToFront = undefined;
    await onHidden();
    wait = newWait();
  });
  for (;;) {
    let hasCrashed = false;
    // A tab that does not answer can be the one that is shown.
    let isBusy = false;
    for (const [index, tab] of (await waitForTabs(handle, budget, bringToFront)).entries()) {
      const look = new Budget('Looking at a tab', Math.min(LOOK_LIMIT_MS, budget.left / 2), { signal });
      try {
        const state = await stateOf(tab, look);
        if (state === 'visible') return tab;
        if (state === 'not loaded') {
          // The browser lists these tabs last. When the first one seems to be one of them, the browser is only slow.
          isBusy ||= index === 0;
          break;
        }
        hasCrashed ||= state === 'crashed';
      } catch (e) {
        signal?.throwIfAborted();
        // Any other failure is that of a tab closed in the meantime.
        isBusy ||= toToolError(e).code === 'timeout';
      }
    }
    if (bringToFront) {
      await bringToFront();
    } else if (!isBusy && wait.isSpent) {
      throw withoutShownTab(handle, hasCrashed);
    }
    await sleep(POLL_MS, undefined, { signal }).catch(() => {});
  }
}

/** Whether a tab is shown. Nothing else is asked of its page. */
async function stateOf(
  { webSocketDebuggerUrl }: CdpTargetInfo,
  budget: Budget,
): Promise<'visible' | 'hidden' | 'crashed' | 'not loaded'> {
  const { signal } = budget;
  const client = await CdpClient.connect(webSocketDebuggerUrl, { timeoutMs: budget.left, signal });
  const send = <T>(method: string, params: object = {}, timeoutMs = budget.left) => (
    client.send<T>(method, params, { timeoutMs, signal })
  );
  try {
    const crashed = new Promise<'crashed'>((resolve) => { whenCrashed(client, () => resolve('crashed')); });
    try {
      // The browser answers this one itself, even while a script blocks the page. Chrome for Android accepts a session
      // on a tab that it has not loaded, and then never answers.
      await send('Inspector.enable', {}, Math.min(BROWSER_ANSWER_LIMIT_MS, budget.left));
    } catch (e) {
      if (toToolError(e).code === 'timeout') return 'not loaded';
      throw e;
    }
    const shown = isVisible(send).then((isShown) => (isShown ? 'visible' : 'hidden'));
    return await Promise.race([crashed, shown]);
  } finally {
    await client.close();
  }
}

function withoutShownTab(handle: TargetHandle, hasCrashed: boolean): ToolError {
  const { id, driver } = handle.descriptor;
  const place = driver === 'local' ? 'Bring the window of this browser to the front'
    : `Bring ${isWebView(id) ? 'its application' : 'this browser'} to the front on the phone`;
  const [problem, remedy] = hasCrashed ? [', or its page has crashed', ', and load its page again'] : ['', ''];
  return new ToolError('browser_not_running', `No tab is shown in ${placeOf(handle)}${problem}`, {
    hint: `${place}${remedy}. Then run the command again.`,
  });
}

function withoutTab(handle: TargetHandle): ToolError {
  return new ToolError('browser_not_running', `No page is open in ${placeOf(handle)}`, {
    hint: isWebView(handle.descriptor.id)
      ? 'Only the application can open one: show a web page in it, then run the command again.'
      : 'Open one with "cdphone open <url>".',
  });
}
