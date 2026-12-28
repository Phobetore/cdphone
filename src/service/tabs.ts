import { setTimeout as sleep } from 'node:timers/promises';
import { CdpClient } from '../cdp/client.js';
import { listTargets, type CdpTargetInfo } from '../cdp/http.js';
import { Budget } from '../core/budget.js';
import { ToolError, toToolError, withTimeout } from '../core/errors.js';
import { isWebView } from '../drivers/android.js';
import type { TargetDescriptor, TargetHandle } from '../drivers/types.js';

const FIRST_TAB_LIMIT_MS = 2000;
/** How long none of the tabs can be shown, as when the screen comes on or the user goes from one to another. */
const SHOW_LIMIT_MS = 2000;
/** How long a tab that does not answer keeps the next ones from being looked at. */
const LOOK_LIMIT_MS = 2000;
const BROWSER_ANSWER_LIMIT_MS = 1000;
const POLL_MS = 100;

export function baseOf(handle: TargetHandle, budget: Budget): Promise<string> {
  return withTimeout(handle.cdpBase(), budget.left, `Connecting to ${handle.descriptor.id}`, budget.signal);
}

/**
 * The browser gives first the tab that was opened or shown last. This may not be the one that it shows: a tab opened in
 * the background comes first too.
 */
export async function listTabs(handle: TargetHandle, budget: Budget): Promise<CdpTargetInfo[]> {
  const targets = await listTargets(await baseOf(handle, budget), budget.left, budget.signal);
  return targets.filter(({ type }) => type === 'page');
}

/** A browser that has just started has no tab for a moment. Never gives an empty list. */
export async function waitForTabs(handle: TargetHandle, budget: Budget): Promise<CdpTargetInfo[]> {
  const { left, signal } = budget;
  const wait = new Budget('Waiting for the first tab', Math.min(FIRST_TAB_LIMIT_MS, left / 2));
  for (;;) {
    const tabs = await listTabs(handle, budget);
    if (tabs.length > 0) return tabs;
    if (wait.isSpent) throw withoutTab(handle.descriptor.id);
    // If the signal ends it, the next request fails with the reason.
    await sleep(POLL_MS, undefined, { signal }).catch(() => {});
  }
}

/** The tab that the browser shows. Only the tabs say it, so those that the browser lists before it are asked too. */
export async function findShownTab(handle: TargetHandle, budget: Budget): Promise<CdpTargetInfo> {
  const { signal } = budget;
  const wait = new Budget('Waiting for a tab to be shown', Math.min(SHOW_LIMIT_MS, budget.left / 2));
  for (;;) {
    let hasCrashed = false;
    // A tab that does not answer can be the one that is shown.
    let isBusy = false;
    for (const [index, tab] of (await waitForTabs(handle, budget)).entries()) {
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
    if (!isBusy && wait.isSpent) throw withoutShownTab(handle.descriptor, hasCrashed);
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
    let hasCrashed = false;
    client.on('Inspector.targetCrashed', () => { hasCrashed = true; });
    try {
      // The browser answers this one itself, even while a script blocks the page. Chrome for Android accepts a session
      // on a tab that it has not loaded, and then never answers.
      await send('Inspector.enable', {}, Math.min(BROWSER_ANSWER_LIMIT_MS, budget.left));
    } catch (e) {
      if (toToolError(e).code === 'timeout') return 'not loaded';
      throw e;
    }
    if (hasCrashed) return 'crashed';
    // A page can replace what its own scripts read, for example to look visible at all times.
    const { frameTree: { frame } } = await send<{ frameTree: { frame: { id: string } } }>('Page.getFrameTree');
    const { executionContextId } = await send<{ executionContextId: number }>('Page.createIsolatedWorld', {
      frameId: frame.id,
    });
    const { result } = await send<{ result: { value: unknown } }>('Runtime.evaluate', {
      expression: 'document.visibilityState', contextId: executionContextId,
    });
    return result.value === 'visible' ? 'visible' : 'hidden';
  } finally {
    await client.close();
  }
}

function withoutShownTab({ id, driver }: TargetDescriptor, hasCrashed: boolean): ToolError {
  const place = driver === 'local' ? 'Bring the window of this browser to the front'
    : `Bring ${isWebView(id) ? 'its application' : 'this browser'} to the front on the phone`;
  const [problem, remedy] = hasCrashed ? [', or its page has crashed', ', and load its page again'] : ['', ''];
  return new ToolError('browser_not_running', `No tab is shown on ${id}${problem}`, {
    hint: `${place}${remedy}. Then run the command again.`,
  });
}

function withoutTab(id: string): ToolError {
  return new ToolError('browser_not_running', `No page is open on ${id}`, {
    hint: isWebView(id)
      ? 'Only the application can open one: show a web page in it, then run the command again.'
      : 'Open one with "cdphone open <url>".',
  });
}
