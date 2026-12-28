import { CdpClient } from '../cdp/client.js';
import { activateTarget, closeTarget, getVersion, listTargets, type CdpTargetInfo } from '../cdp/http.js';
import { Budget } from '../core/budget.js';
import { ToolError, toToolError, withTimeout } from '../core/errors.js';
import { PageSession } from '../pages/page-session.js';
import type { ListedTarget } from '../service/registry.js';

const CLEAN_UP_LIMIT_MS = 2000;
/** How long a tab can still come, and be closed, after the time allowed to open it. */
const LATE_LIMIT_MS = 5000;

/** A tab that the checks have opened for themselves: those that are already there can be the user's. */
export interface OwnTab {
  evaluate(expression: string, timeoutMs: number): Promise<unknown>;
  navigate(url: string, timeoutMs: number): Promise<void>;
  /** Closes it, and leaves the user in front of the tab that was there before. Never rejects. */
  close(): Promise<void>;
}

/**
 * Opens an empty tab in the browser of this target, through its port. When this fails, "onCleanUp" receives the work
 * that goes on, which is to close the tab if it comes all the same.
 */
export async function openOwnTab(
  { gatewayPort }: ListedTarget,
  timeoutMs: number,
  onCleanUp: (work: Promise<void>) => void = () => {},
): Promise<OwnTab> {
  const base = `http://127.0.0.1:${gatewayPort}`;
  const budget = new Budget('Opening a tab', timeoutMs);
  try {
    const known = await listTabs(base, budget.left);
    const { webSocketDebuggerUrl = socketAt(base, 'browser') } = await getVersion(base, budget.left);
    const browser = await CdpClient.connect(webSocketDebuggerUrl, { timeoutMs: budget.left });
    // A recent browser keeps a hidden tab out of those of the user, and ends it with this connection. Another one can
    // leave it in the background. Chrome for Android has long done neither, and shows it.
    const params = { url: 'about:blank', hidden: true, background: true };
    const opening = browser.send<{ targetId: string }>('Target.createTarget', params, { timeoutMs: Infinity });
    const close = async (page?: PageSession): Promise<void> => {
      try {
        const { targetId } = await withTimeout(opening, LATE_LIMIT_MS, budget.step);
        const front = await mayBeInFront(base, targetId, page) ? frontOf(known) : undefined;
        await page?.close();
        if (front) await activateTarget(base, front.id, CLEAN_UP_LIMIT_MS).catch(() => {});
        await closeTarget(base, targetId, CLEAN_UP_LIMIT_MS);
      } catch {
        // The browser has opened none, or is gone.
      } finally {
        await browser.close();
      }
    };
    try {
      const { targetId } = await withTimeout(opening, budget.left, budget.step);
      // As a guest: it has nothing to show.
      const page = await PageSession.attach(socketAt(base, `page/${targetId}`), {
        isGuest: true, timeoutMs: budget.left,
      });
      return {
        evaluate: async (expression, limitMs) => (await page.evaluate(expression, { timeoutMs: limitMs })).value,
        navigate: async (url, limitMs) => { await page.navigate(url, { timeoutMs: limitMs }); },
        close: () => close(page),
      };
    } catch (e) {
      onCleanUp(close());
      throw e;
    }
  } catch (e) {
    const { code, message, retryable } = toToolError(e);
    throw new ToolError(code === 'timeout' ? code : 'browser_not_running', `No tab could be opened: ${message}`, {
      retryable,
    });
  }
}

/** Whether this tab can hide those of the user. Never rejects: the tab still has to be closed. */
async function mayBeInFront(base: string, id: string, page: PageSession | undefined): Promise<boolean> {
  // One that is not among the tabs of the browser believes that it is shown, but is not listed as a page.
  const isTab = await listTabs(base, CLEAN_UP_LIMIT_MS).then((tabs) => tabs.some((tab) => tab.id === id), () => true);
  if (!isTab || !page) return isTab;
  const look = page.evaluate('document.visibilityState', { timeoutMs: CLEAN_UP_LIMIT_MS });
  return look.then(({ value }) => value !== 'hidden', () => true);
}

/**
 * The tab that was in front, if the list is enough to tell it, as only the tabs themselves know it. The first one was
 * opened or shown last, but it can have been opened in the background. Chrome for Android numbers its tabs in the order
 * of their opening: when a more recent one comes after the first, the first one has been shown since.
 */
function frontOf([first, ...others]: CdpTargetInfo[]): CdpTargetInfo | undefined {
  return others.some(({ id }) => Number(id) > Number(first!.id)) ? first : undefined;
}

async function listTabs(base: string, timeoutMs: number): Promise<CdpTargetInfo[]> {
  return (await listTargets(base, timeoutMs)).filter(({ type }) => type === 'page');
}

function socketAt(base: string, path: string): string {
  return `${base.replace('http', 'ws')}/devtools/${path}`;
}
