import { setTimeout as sleep } from 'node:timers/promises';
import { Budget } from '../core/budget.js';
import { withTimeout } from '../core/errors.js';
import { CdpClient } from './client.js';
import { closeTarget, getVersion, listTargets, newTarget, type CdpTargetInfo } from './http.js';

const POLL_MS = 50;
/** How long a tab can still come, and be closed, after the time allowed to open it. */
export const LATE_LIMIT_MS = 5000;
const CLOSE_LIMIT_MS = 2000;

/** Connects to a browser itself, and not to one of its pages. */
export async function connectToBrowser(base: string, timeoutMs: number): Promise<CdpClient> {
  const budget = new Budget('Connecting to the browser', timeoutMs);
  const { webSocketDebuggerUrl } = await getVersion(base, budget.left);
  // Older versions of Chrome do not give it.
  const url = webSocketDebuggerUrl ?? `${base.replace('http', 'ws')}/devtools/browser`;
  return CdpClient.connect(url, { timeoutMs: budget.left });
}

/** Opens a tab by HTTP. One that only comes once this has failed is closed. */
export async function requestTab(base: string, url: string, timeoutMs: number): Promise<CdpTargetInfo> {
  const opening = newTarget(base, url, timeoutMs + LATE_LIMIT_MS);
  try {
    return await withTimeout(opening, timeoutMs, 'Opening a tab');
  } catch (e) {
    void opening.then(({ id }) => closeTarget(base, id, CLOSE_LIMIT_MS)).catch(() => {});
    throw e;
  }
}

/**
 * Opens a tab, and gives it as the browser lists it. Some browsers of Android refuse to do it by HTTP, and do it this
 * way. A tab that only comes once this has failed is closed.
 */
export async function createTab(base: string, url: string, timeoutMs: number): Promise<CdpTargetInfo> {
  const budget = new Budget('Opening a tab', timeoutMs);
  const browser = await connectToBrowser(base, budget.left);
  const opening = browser.send<{ targetId: string }>('Target.createTarget', { url }, { timeoutMs: Infinity });
  try {
    const { targetId } = await withTimeout(opening, budget.left, budget.step);
    for (;;) {
      const tab = (await listTargets(base, budget.left)).find(({ id }) => id === targetId);
      if (tab) {
        void browser.close();
        return tab;
      }
      await sleep(Math.min(POLL_MS, budget.left));
    }
  } catch (e) {
    void withTimeout(opening, LATE_LIMIT_MS, budget.step)
      .then(({ targetId }) => closeTarget(base, targetId, CLOSE_LIMIT_MS))
      .catch(() => {})
      .then(() => browser.close());
    throw e;
  }
}
