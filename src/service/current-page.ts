import { setTimeout as sleep } from 'node:timers/promises';
import { closeTarget, listTargets, newTarget, type CdpTargetInfo } from '../cdp/http.js';
import { Budget } from '../core/budget.js';
import { ToolError, toToolError, withTimeout } from '../core/errors.js';
import { forLog } from '../core/log.js';
import { isWebView } from '../drivers/android.js';
import type { TargetHandle } from '../drivers/types.js';
import { openOnDevice } from '../gateway/gateway.js';
import { latest, PageSession, type ConsoleEntry } from '../pages/page-session.js';

/** How long one tab can keep the others from being tried. */
const ATTACH_LIMIT_MS = 5000;
const PROBE_LIMIT_MS = 3000;
const FIRST_TAB_LIMIT_MS = 2000;
const FIRST_TAB_POLL_MS = 100;
const NEW_TAB_LIMIT_MS = 5000;
const CLOSE_LIMIT_MS = 2000;
/** How long the first "open" waits for the commands in progress, which lose their page with it. */
const LEAVE_LIMIT_MS = 3000;
const STATUS_LIMIT_MS = 2000;
const WAIT_HINT = 'Another command is still opening a page on this target. Wait for it to end, or stop it. '
  + 'You can also allow more time with --timeout.';
/** The hint of a command whose page is gone, although its browser has just answered. */
export const PAGE_GONE = 'Its tab or its browser was closed. Open the page again with "cdphone open <url>".';
/** The same for a WebView, where "open" needs a page to load the address in. */
const WEBVIEW_PAGE_GONE = 'Only the application can bring a page back: show a web page in it, '
  + 'then use "cdphone open <url>".';
const STATUS = 'performance.getEntriesByType("navigation")[0]?.responseStatus';

/** A tab that was opened, perhaps with an address that it is already loading. */
interface NewTab {
  tab: CdpTargetInfo;
  /** False when it may have been there before, and be a tab of the user. */
  isOwn: boolean;
  isLoading: boolean;
}

/**
 * The page that the commands given to one target work on. The page can be replaced by another one, but the numbers of
 * the console go on, and what the previous pages said stays readable.
 */
export class CurrentPage {
  /** The last session, even once it has ended. */
  #session: PageSession | undefined;
  #tab: CdpTargetInfo | undefined;
  /**
   * Whether "open" has chosen this tab. The commands then use no other one, even once it is gone: on a phone, the
   * others belong to the user.
   */
  #isOpened = false;
  /** Whether this tab was made by "open", which can then close it. */
  #isOwn = false;
  /** What was said during the sessions before this one. */
  #past: ConsoleEntry[] = [];
  #turn: Promise<unknown> = Promise.resolve();
  /** The commands that work on the page, apart from "open". */
  readonly #inProgress = new Set<Promise<void>>();
  /** Whether "open" is going to another tab. A new command then waits for this tab. */
  #isLeaving = false;
  #releases = 0;

  constructor(private readonly log: (line: string) => void) {}

  /** Whether the console can be read without attaching to a page: after a crash, it still tells what happened. */
  get hasConsole(): boolean {
    return this.#session !== undefined && (!this.#session.ended || this.#session.crashed);
  }

  console(since = 0): { entries: ConsoleEntry[]; cursor: number } {
    const { entries = [], cursor = 0 } = this.#session?.console() ?? {};
    // Chrome tells a new session what the page has said before it, but no longer what the objects contained.
    const keyOf = ({ ts, kind, url, line }: ConsoleEntry) => `${ts} ${kind} ${line} ${url}`;
    const known = new Map<string, number>();
    for (const key of this.#past.map(keyOf)) known.set(key, (known.get(key) ?? 0) + 1);
    // A loop can say several things at the same time and on the same line: each known one only stands for one of them.
    const isNew = (entry: ConsoleEntry) => {
      const count = known.get(keyOf(entry)) ?? 0;
      known.set(keyOf(entry), count - 1);
      return count <= 0;
    };
    const all = latest([...this.#past, ...entries.filter(isNew)]);
    return { entries: all.filter(({ seq }) => seq > since), cursor };
  }

  /**
   * Does the work of a command on the page of the last "open", or else on the first tab that accepts a session. This
   * page is brought to the front.
   */
  async use<T>(handle: TargetHandle, budget: Budget, work: (page: PageSession) => Promise<T>): Promise<T> {
    const live = this.#isLeaving ? undefined : this.#live();
    const { page, end } = live ? this.#begin(live) : await this.#inTurn(budget, async () => {
      const find = () => (this.#isOpened ? this.#returnToOpened(handle, budget) : this.#attachToFirst(handle, budget));
      return this.#begin(this.#live() ?? await find());
    });
    try {
      if (live) await live.bringToFront({ timeoutMs: budget.left, signal: budget.signal });
      return await work(page);
    } catch (e) {
      throw await this.#explain(e, page, handle, budget);
    } finally {
      end();
    }
  }

  /** Loads an address in the page of the last "open", or in a new tab when there is none or when it does not answer. */
  open(
    handle: TargetHandle,
    url: string,
    waitFor: string | true | undefined,
    budget: Budget,
  ): Promise<{ url: string; status: number | null }> {
    return this.#inTurn(budget, async () => {
      const { page, isLoading } = await this.#pageToLoad(handle, url, budget);
      const limits = () => ({ waitFor, timeoutMs: budget.left, signal: budget.signal });
      try {
        const arrival = (isLoading && await page.awaitLoad(url, limits())) || await page.navigate(url, limits());
        return { ...arrival, status: await statusOf(page, budget) };
      } catch (e) {
        throw await this.#explain(e, page, handle, budget);
      }
    });
  }

  /** Ends the session, for example because the phone is no longer there. */
  async release(): Promise<void> {
    this.#releases++;
    await this.#session?.close();
  }

  #live(): PageSession | undefined {
    return this.#session?.ended ? undefined : this.#session;
  }

  /** Notes that a command works on this page, until it calls "end". */
  #begin(page: PageSession): { page: PageSession; end: () => void } {
    let end = () => {};
    const work = new Promise<void>((resolve) => { end = resolve; });
    this.#inProgress.add(work);
    void work.then(() => this.#inProgress.delete(work));
    return { page, end };
  }

  /** Two commands at once would otherwise each open a session, or load their pages over each other. */
  async #inTurn<T>(budget: Budget, work: () => Promise<T>): Promise<T> {
    const { left, signal } = budget;
    const wait = new Budget('Waiting for the previous command', left, { hint: WAIT_HINT, signal });
    const before = this.#turn;
    let finish = () => {};
    const finished = new Promise<void>((resolve) => { finish = resolve; });
    this.#turn = before.then(() => finished);
    try {
      await withTimeout(before, left, wait.step, signal).catch(() => { throw wait.spent(); });
      return await work();
    } finally {
      finish();
    }
  }

  async #pageToLoad(
    handle: TargetHandle,
    url: string,
    budget: Budget,
  ): Promise<{ page: PageSession; isLoading: boolean }> {
    // A WebView opens no tab: there is only the page that its application shows.
    const isInApp = isWebView(handle.descriptor.id);
    const known = this.#isOpened || isInApp ? await this.#responding(handle, budget) : undefined;
    if (!known && !isInApp) {
      this.#isLeaving = true;
      try {
        return await this.#openTab(handle, url, budget);
      } finally {
        this.#isLeaving = false;
      }
    }
    const page = known ?? await this.#attachToFirst(handle, budget);
    this.#isOpened = true;
    return { page, isLoading: false };
  }

  /**
   * The page in use if it still answers, or undefined. A script that never ends blocks its tab for good, even for a
   * navigation.
   */
  async #responding(handle: TargetHandle, budget: Budget): Promise<PageSession | undefined> {
    const { left, signal } = budget;
    const probe = new Budget('Looking at the page in use', Math.min(PROBE_LIMIT_MS, left / 3), { signal });
    try {
      const page = this.#live() ?? await this.#returnToTab(handle, probe);
      await page?.bringToFront({ timeoutMs: probe.left, signal });
      await page?.evaluate('0', { userGesture: false, timeoutMs: probe.left, signal });
      return page;
    } catch (e) {
      // The page is on its way to another address, which is an answer too.
      return toToolError(e).code === 'page_exception' ? this.#live() : undefined;
    }
  }

  /** A connection lost for a moment leaves the tab where it was. */
  async #returnToTab(handle: TargetHandle, budget: Budget): Promise<PageSession | undefined> {
    if (!this.#tab || this.#session?.crashed) return undefined;
    const tab = await this.#findTab(handle, budget);
    return tab && this.#attach(tab, budget);
  }

  /** The tab in use, as the browser lists it now, or undefined when it is no longer there. */
  async #findTab(handle: TargetHandle, budget: Budget): Promise<CdpTargetInfo | undefined> {
    return (await listTabs(handle, budget)).find(({ id }) => id === this.#tab?.id);
  }

  /**
   * What to say of a command that has failed. When the opened page is closed meanwhile, it only fails with a lost
   * connection, where the next command would say that the page, or its browser, is gone.
   */
  async #explain(failure: unknown, page: PageSession, handle: TargetHandle, budget: Budget): Promise<unknown> {
    const isLost = toToolError(failure).code === 'browser_not_running';
    if (!isLost || !this.#isOpened || page !== this.#session) return failure;
    try {
      const { left, signal } = budget;
      const look = new Budget('Looking for the page', Math.min(PROBE_LIMIT_MS, left), { signal });
      return await this.#findTab(handle, look) ? failure : goneFrom(handle.descriptor.id);
    } catch (e) {
      return toToolError(e).code === 'browser_not_running' ? e : failure;
    }
  }

  async #returnToOpened(handle: TargetHandle, budget: Budget): Promise<PageSession> {
    const { id } = handle.descriptor;
    if (this.#session?.crashed) {
      // Fails when the browser is gone too, which is then what to tell.
      await listTabs(handle, budget);
      throw crashedOn(id);
    }
    const page = await this.#returnToTab(handle, budget);
    if (page) return page;
    throw goneFrom(id);
  }

  async #attachToFirst(handle: TargetHandle, budget: Budget): Promise<PageSession> {
    const { id } = handle.descriptor;
    const isLast = (tab: CdpTargetInfo) => tab.id === this.#tab?.id;
    let tabs = await waitForTabs(handle, budget);
    if (this.#session?.crashed) {
      // It stays in the list, but may never answer a new session.
      tabs = tabs.filter((tab) => !isLast(tab));
      if (tabs.length === 0) throw crashedOn(id);
    }
    if (tabs.length === 0) {
      throw new ToolError('browser_not_running', `No page is open on ${id}`, {
        hint: isWebView(id)
          ? 'Only the application can open one: show a web page in it, then run the command again.'
          : 'Open one with "cdphone open <url>".',
      });
    }
    // The browser gives the most recent tab first, but the one in use before comes back first of all.
    tabs.sort((a, b) => Number(isLast(b)) - Number(isLast(a)));

    let failure: unknown;
    for (const [index, tab] of tabs.entries()) {
      const { left } = budget;
      const isOnlyOneLeft = index === tabs.length - 1;
      try {
        return await this.#attach(tab, budget, isOnlyOneLeft ? left : Math.min(ATTACH_LIMIT_MS, left / 2));
      } catch (e) {
        budget.signal?.throwIfAborted();
        failure ??= e;
        this.log(`cannot use the tab at ${forLog(tab.url).slice(0, 200)}: ${toToolError(e).message}`);
      }
    }
    throw failure;
  }

  async #openTab(
    handle: TargetHandle,
    url: string,
    budget: Budget,
  ): Promise<{ page: PageSession; isLoading: boolean }> {
    const previous = this.#isOwn ? this.#tab : undefined;
    if (!previous) {
      const limitMs = Math.min(LEAVE_LIMIT_MS, budget.left / 3);
      const ended = Promise.all(this.#inProgress);
      await withTimeout(ended, limitMs, 'The commands in progress', budget.signal).catch(() => {});
    }
    // Without the signal: even when nobody waits any more, the new tab takes the place of the previous one, or one of
    // them would be left behind.
    const change = new Budget('Changing tabs', budget.left);
    const { tab, isOwn, isLoading } = await this.#createTab(handle, url, budget);
    if (previous && previous.id !== tab.id) {
      // The page still has a session when it no longer answers.
      await this.#live()?.crash({ timeoutMs: Math.min(CLOSE_LIMIT_MS, change.left / 2) });
      // Closed after the new one is open, as some browsers exit with their last tab.
      await closeTab(handle, previous.id, change);
    }
    this.#tab = tab;
    this.#isOpened = true;
    this.#isOwn = isOwn || previous?.id === tab.id;
    return { page: await this.#attach(tab, budget), isLoading };
  }

  /** The address is only loaded afterwards: nobody could close a dialog box that opens before the session. */
  async #createTab(handle: TargetHandle, url: string, budget: Budget): Promise<NewTab> {
    // Without the signal: the browser may open the tab all the same, and nobody would know which one it is.
    const share = new Budget('Opening a tab', Math.min(NEW_TAB_LIMIT_MS, budget.left / 2));
    try {
      const tab = await newTarget(await baseOf(handle, share), 'about:blank', share.left);
      return { tab, isOwn: true, isLoading: false };
    } catch (e) {
      const problem = `the browser did not open a new tab: ${toToolError(e).message}`;
      const { left, signal } = budget;
      try {
        const isWanted = () => !budget.isSpent && !signal?.aborted;
        const opening = openOnDevice(handle, url, { isWanted });
        const { page, isNew = false, outcome } = await withTimeout(opening, left, 'Opening it on the device', signal);
        this.log(`${problem}. ${outcome}`);
        if (page) return { tab: page, isOwn: isNew, isLoading: isNew && url !== 'about:blank' };
      } catch (other) {
        signal?.throwIfAborted();
        this.log(forLog(`${problem}. The device could not open it either: ${toToolError(other).message}`));
      }
      throw e;
    }
  }

  async #attach(tab: CdpTargetInfo, { left, signal }: Budget, timeoutMs = left): Promise<PageSession> {
    const releases = this.#releases;
    await this.#session?.close();
    const { entries = [], cursor = 0 } = this.#session ? this.console() : {};
    const session = await PageSession.attach(tab.webSocketDebuggerUrl, {
      timeoutMs, signal, firstSeq: cursor + 1, onCrash: () => this.log('the page has crashed'),
    });
    if (releases !== this.#releases) {
      await session.close();
      throw new ToolError('browser_not_running', 'The connection to the page was closed', { retryable: true });
    }
    this.#past = entries;
    this.#session = session;
    this.#tab = tab;
    return session;
  }
}

function baseOf(handle: TargetHandle, budget: Budget): Promise<string> {
  return withTimeout(handle.cdpBase(), budget.left, `Connecting to ${handle.descriptor.id}`, budget.signal);
}

async function listTabs(handle: TargetHandle, budget: Budget): Promise<CdpTargetInfo[]> {
  const targets = await listTargets(await baseOf(handle, budget), budget.left, budget.signal);
  return targets.filter(({ type }) => type === 'page');
}

function goneFrom(id: string): ToolError {
  return new ToolError('browser_not_running', `The page opened on ${id} is no longer there`, {
    hint: isWebView(id) ? WEBVIEW_PAGE_GONE : PAGE_GONE,
  });
}

function crashedOn(id: string): ToolError {
  const message = `The page open on ${id} has crashed`;
  return new ToolError('page_crashed', message, isWebView(id) ? { hint: WEBVIEW_PAGE_GONE } : {});
}

/** A browser that has just started has no tab for a moment. */
async function waitForTabs(handle: TargetHandle, budget: Budget): Promise<CdpTargetInfo[]> {
  const { left, signal } = budget;
  const wait = new Budget('Waiting for the first tab', Math.min(FIRST_TAB_LIMIT_MS, left / 2));
  for (;;) {
    const tabs = await listTabs(handle, budget);
    if (tabs.length > 0 || wait.isSpent) return tabs;
    // If the signal ends it, the next request fails with the reason.
    await sleep(FIRST_TAB_POLL_MS, undefined, { signal }).catch(() => {});
  }
}

async function closeTab(handle: TargetHandle, id: string, budget: Budget): Promise<void> {
  const share = new Budget('Closing a tab', Math.min(CLOSE_LIMIT_MS, budget.left / 2));
  try {
    await closeTarget(await baseOf(handle, share), id, share.left);
  } catch {
    // It may be gone already.
  }
}

/** A page that shows an error of the server has loaded normally: only this number tells it. */
async function statusOf(page: PageSession, budget: Budget): Promise<number | null> {
  try {
    const { left, signal } = budget;
    const timeoutMs = Math.min(STATUS_LIMIT_MS, left);
    const { value } = await page.evaluate(STATUS, { userGesture: false, timeoutMs, signal });
    return typeof value === 'number' && value > 0 ? value : null;
  } catch {
    return null;
  }
}
