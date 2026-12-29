import { createHash } from 'node:crypto';
import { createTab, requestTab } from '../cdp/browser.js';
import { closeTarget, type CdpTargetInfo } from '../cdp/http.js';
import { Budget } from '../core/budget.js';
import { ToolError, toToolError, withTimeout } from '../core/errors.js';
import { forLog } from '../core/log.js';
import type { KnownTab } from '../core/state.js';
import { showApp } from '../drivers/app.js';
import { isWebView, placeOf } from '../drivers/names.js';
import type { TargetHandle } from '../drivers/types.js';
import { openOnDevice } from '../gateway/opening.js';
import { latest, PageSession, type ConsoleEntry, type DialogRule } from '../pages/page-session.js';
import { showAppOf, showPage, tryToShowApp, workOnShown, type UseOptions } from './front.js';
import { ShownTab } from './shown-tab.js';
import { baseOf, hasTabsOfUser, listTabs, waitForTabs, watchFront, type OnSilence } from './tabs.js';
import { Turns } from './turns.js';

/** How long one tab can keep the others from being tried. */
const ATTACH_LIMIT_MS = 5000;
const PROBE_LIMIT_MS = 3000;
/** Enough for an entry-level phone to bring to the front a browser that was frozen, and for this one to answer. */
const TAKE_BACK_LIMIT_MS = 10_000;
const NEW_TAB_LIMIT_MS = 5000;
const CLOSE_LIMIT_MS = 2000;
/** How long the first "open" waits for the commands in progress, which lose their page with it. */
const LEAVE_LIMIT_MS = 3000;
const STATUS_LIMIT_MS = 2000;
const NOTE_LIMIT_MS = 1000;
const WAIT_HINT = 'Another command is still opening a page on this target. Wait for it to end, or stop it. '
  + 'You can also allow more time with --timeout.';
const GESTURE_HINT = 'The gestures of a page are done one after the other. Allow more time with --timeout, or use a '
  + 'pinch for two fingers at once.';
/** The hint of a command whose page is gone, although its browser has just answered. */
const PAGE_GONE = 'Its tab or its browser was closed. Open the page again with "cdphone open <url>".';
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

/** What outlives the service: its tab stays open, and the next service goes on with it. */
interface TabMemory {
  /** The tab of the last service, if any. */
  last?: KnownTab;
  save(tab: KnownTab): void;
}

/**
 * The page that the commands given to one target work on. When "open" brings another one, the console starts again with
 * it, but its numbers go on.
 */
export class CurrentPage {
  /** For the commands that ask for the tab that the browser shows, whatever "open" has done. */
  readonly shown: ShownTab;
  /** The last session, even once it has ended. */
  #session: PageSession | undefined;
  /** With the last address that its session, or else its browser, has given. */
  #tab: CdpTargetInfo | undefined;
  /**
   * Whether "open" has chosen this tab. The commands then use no other one, even once it is gone: on a phone, the
   * others belong to the user.
   */
  #isOpened = false;
  /** Whether this tab was made by "open", which can then close it. */
  #isOwn = false;
  /** The browser that "open" has used. */
  #handle: TargetHandle | undefined;
  /** What was said during the sessions before this one. */
  #past: ConsoleEntry[] = [];
  /** The number of the last entry before "open" went to this tab. */
  #start = 0;
  /** Whether "open" has gone to a tab that was there before, whose page no session has told anything of yet. */
  #hasPast = false;
  /** The time of the last entry of this page before "open" went to it. */
  #pastEnd = -Infinity;
  /** The number of the last entry that the session has got again from before "open". */
  #lastOld = 0;
  /** Two commands at once would otherwise each open a session, or load their pages over each other. */
  readonly #turns = new Turns('Waiting for the previous command', WAIT_HINT);
  /** Two gestures at once would lift the fingers of each other. */
  readonly gestures = new Turns('Waiting for the previous gesture', GESTURE_HINT);
  /** The commands that work on the page, apart from "open". */
  readonly #inProgress = new Set<Promise<void>>();
  /** Whether "open" is going to another tab. A new command then waits for this tab. */
  #isLeaving = false;
  #releases = 0;
  /** What "open" does with each page that it goes to. */
  #onAttach: (session: PageSession) => void = () => {};

  constructor(private readonly log: (line: string) => void, private readonly memory?: TabMemory) {
    this.shown = new ShownTab(log, undefined, () => {
      const page = this.#isLeaving ? undefined : this.#live();
      return page && { page, begin: () => this.#begin(page).end };
    });
  }

  /** Whether the console can be read without attaching to a page: after a crash, it still tells what happened. */
  get hasConsole(): boolean {
    return this.#session !== undefined && (!this.#session.ended || this.#session.crashed);
  }

  console(since = 0): { entries: ConsoleEntry[]; cursor: number } {
    const { entries = [], cursor = 0 } = this.#session?.console() ?? {};
    const start = Math.max(this.#start, this.#session?.start ?? 0);
    const past = this.#past.filter(({ seq }) => seq > start);
    // Chrome tells a new session what the page has said before it, but no longer what the objects contained.
    const keyOf = ({ ts, kind, url, line }: ConsoleEntry) => `${ts} ${kind} ${line} ${url}`;
    const known = new Map<string, number>();
    for (const key of past.map(keyOf)) known.set(key, (known.get(key) ?? 0) + 1);
    // A loop can say several things at the same time and on the same line: each known one only stands for one of them.
    const isNew = (entry: ConsoleEntry) => {
      const count = known.get(keyOf(entry)) ?? 0;
      known.set(keyOf(entry), count - 1);
      return count <= 0;
    };
    const all = latest([...past, ...entries.filter((entry) => entry.seq > this.#lastOld && isNew(entry))]);
    return { entries: all.filter(({ seq }) => seq > Math.max(start, since)), cursor };
  }

  /**
   * Does the work of a command on the page of the last "open", which is shown first, unless it can stay behind. Before
   * any "open", this is the first tab that accepts a session, except in the browser of a phone, whose tabs belong to
   * the user.
   */
  async use<T>(
    handle: TargetHandle,
    budget: Budget,
    work: (page: PageSession) => Promise<T>,
    { canStayBehind = false, mustBeShown, onHide, dialogs }: UseOptions & { canStayBehind?: boolean } = {},
  ): Promise<T> {
    const live = this.#isLeaving ? undefined : this.#live();
    const { page, end } = live ? this.#begin(live) : await this.#turns.take(budget, async () => {
      const onSilence = canStayBehind ? undefined : this.#bringerOf(handle, budget);
      const find = () => {
        if (this.#isOpened) return this.#returnToOpened(handle, budget, onSilence);
        if (hasTabsOfUser(handle.descriptor)) throw notOpened(handle);
        return this.#attachToFirst(handle, budget, onSilence);
      };
      return this.#begin(this.#live() ?? await find());
    });
    const leaveDialogs = dialogs && page.answerDialogs(dialogs);
    try {
      if (canStayBehind) return await work(page);
      // What the page says of itself can be wrong, and Android knows.
      const app = mustBeShown ? await showAppOf(() => page, handle, budget, this.log) : undefined;
      return await workOnShown(page, handle, budget, this.log, work, { mustBeShown, app, onHide });
    } catch (e) {
      throw await this.#explain(e, page, handle, budget);
    } finally {
      leaveDialogs?.();
      end();
    }
  }

  /** Loads an address in the page of the last "open", or in a new tab when there is none or when it does not answer. */
  open(
    handle: TargetHandle,
    url: string,
    waitFor: string | true | undefined,
    budget: Budget,
    { onHide, dialogs }: Pick<UseOptions, 'onHide' | 'dialogs'> = {},
  ): Promise<{ url: string; status: number | null }> {
    return this.#turns.take(budget, () => this.#withDialogs(dialogs, async () => {
      this.#handle = handle;
      // Before the browser opens or shows any tab. A WebView has none, and its page is enough to tell.
      if (!isWebView(handle.descriptor.id)) await showApp(handle, budget, this.log);
      const { page, isLoading } = await this.#pageToLoad(handle, url, budget, onHide);
      const limits = () => ({ waitFor, timeoutMs: budget.left, signal: budget.signal });
      const show = (canBeSlow: boolean) => (
        showPage(page, handle, budget, this.log, { mustBeShown: true, canBeSlow, onHide })
      );
      try {
        // The page to leave may have stopped drawing for good.
        const problem = await show(true);
        const arrival = (isLoading && await page.awaitLoad(url, limits())) || await page.navigate(url, limits());
        // The session does not tell it of a page that the tab was already loading.
        this.#tab!.url = arrival.url;
        // The user may have left the browser while the page was loading. In a tab that was seen to draw, a page that
        // does not yet is a heavy one.
        if (handle.bringToFront) await show(problem === undefined);
        return { ...arrival, status: await statusOf(page, budget) };
      } catch (e) {
        throw await this.#explain(e, page, handle, budget, closedOnTheWay);
      } finally {
        void this.remember();
      }
    }));
  }

  /** Does the work of "open", and answers the dialog boxes of each page that it goes to. */
  async #withDialogs<T>(rule: DialogRule | undefined, work: () => Promise<T>): Promise<T> {
    const ends: (() => void)[] = [];
    this.#onAttach = (session) => { if (rule) ends.push(session.answerDialogs(rule)); };
    const live = this.#live();
    if (live) this.#onAttach(live);
    try {
      return await work();
    } finally {
      this.#onAttach = () => {};
      for (const end of ends) end();
    }
  }

  /** Notes the tab made by "open" and its address, for the next service. Never rejects. */
  async remember(): Promise<void> {
    const { memory } = this;
    const tab = this.#tab;
    if (!memory || !this.#isOwn || !tab || !this.#handle) return;
    const { url } = tab;
    const note = () => memory.save({ id: tab.id, digest: digestOf(tab) });
    // A browser that is slow or frozen does not answer in time.
    note();
    try {
      // It can write this address in another way, and only it knows where the page has gone without any session.
      const tabs = await listTabs(this.#handle, new Budget('Looking at the tab', NOTE_LIMIT_MS));
      const listed = tabs.find(({ id }) => id === tab.id);
      if (listed && tab.url === url) tab.url = listed.url;
    } catch (e) {
      if (!this.#live()) {
        const { message } = toToolError(e);
        this.log(`the next service may not find the tab again, as the browser did not give its address: ${message}`);
      }
    }
    // The page can have moved in the meantime.
    if (tab === this.#tab) note();
  }

  /** Ends the session, for example because the phone is no longer there. */
  async release(): Promise<void> {
    this.#releases++;
    await Promise.all([this.#session?.close(), this.shown.release()]);
  }

  /** What to do of a browser that does not answer. */
  #bringerOf(handle: TargetHandle, budget: Budget): OnSilence {
    return () => tryToShowApp(handle, budget, this.log);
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

  async #pageToLoad(
    handle: TargetHandle,
    url: string,
    budget: Budget,
    onHide: (() => void) | undefined,
  ): Promise<{ page: PageSession; isLoading: boolean }> {
    // A WebView opens no tab: there is only the page that its application shows.
    const isInApp = isWebView(handle.descriptor.id);
    const last = !this.#tab && !isInApp ? await this.#takeBack(handle, budget) : undefined;
    const known = this.#isOpened || isInApp ? await this.#responding(handle, budget, onHide, last) : undefined;
    if (!known && !isInApp) {
      this.#isLeaving = true;
      try {
        // The tab in use is closed then, if "open" had made it.
        const hasHidden = onHide && await watchFront(handle, budget, this.#isOwn ? this.#tab?.id : undefined);
        const opened = await this.#openTab(handle, url, budget);
        if (await hasHidden?.(opened.page.tabId)) onHide?.();
        return opened;
      } finally {
        this.#isLeaving = false;
      }
    }
    const page = known ?? await this.#attachToFirst(handle, budget, this.#bringerOf(handle, budget));
    this.#isOpened = true;
    return { page, isLoading: false };
  }

  /**
   * Goes back to the tab of the last service, or each service would leave one more in the browser of the user. Once it
   * has another address, the user has gone on with it: it is no longer ours.
   */
  async #takeBack(handle: TargetHandle, budget: Budget): Promise<CdpTargetInfo | undefined> {
    if (!this.memory) return undefined;
    const { last } = this.memory;
    const { left, signal } = budget;
    const look = new Budget('Looking for the last tab', Math.min(TAKE_BACK_LIMIT_MS, left / 2), { signal });
    // Even without such a tab: a browser that is frozen would only open the new one long after it was asked to.
    const tabs = await listTabs(handle, look, this.#bringerOf(handle, look)).catch((e: unknown) => {
      signal?.throwIfAborted();
      if (last) this.log(`the tab of the last service is left behind, as it was not found: ${toToolError(e).message}`);
      return [];
    });
    const tab = tabs.find(({ id }) => id === last?.id);
    if (!tab) return undefined;
    if (digestOf(tab) !== last?.digest) {
      this.log('the tab of the last service is left as it is: its address has changed');
      return undefined;
    }
    this.#tab = tab;
    this.#isOpened = true;
    this.#isOwn = true;
    this.#hasPast = true;
    return tab;
  }

  /**
   * The page in use if it still answers, or undefined. A script that never ends blocks its tab for good, even for a
   * navigation. "listed" is its tab, when the browser has just given it.
   */
  async #responding(
    handle: TargetHandle,
    budget: Budget,
    onHide: (() => void) | undefined,
    listed?: CdpTargetInfo,
  ): Promise<PageSession | undefined> {
    const { left, signal } = budget;
    const probe = new Budget('Looking at the page in use', Math.min(PROBE_LIMIT_MS, left / 3), { signal });
    try {
      const page = this.#live() ?? await (listed ? this.#attach(handle, listed, probe)
        : this.#returnToTab(handle, probe, this.#bringerOf(handle, probe)));
      if (!page) return undefined;
      await showPage(page, handle, probe, this.log, { onHide });
      await page.evaluate('0', { userGesture: false, timeoutMs: probe.left, signal });
      return page;
    } catch (e) {
      // The page is on its way to another address, which is an answer too.
      return toToolError(e).code === 'page_exception' ? this.#live() : undefined;
    }
  }

  /** A connection lost for a moment leaves the tab where it was. */
  async #returnToTab(handle: TargetHandle, budget: Budget, onSilence?: OnSilence): Promise<PageSession | undefined> {
    if (!this.#tab || this.#session?.crashed) return undefined;
    const tab = await this.#findTab(handle, budget, onSilence);
    return tab && this.#attach(handle, tab, budget);
  }

  /** The tab in use, as the browser lists it now, or undefined when it is no longer there. */
  async #findTab(handle: TargetHandle, budget: Budget, onSilence?: OnSilence): Promise<CdpTargetInfo | undefined> {
    return (await listTabs(handle, budget, onSilence)).find(({ id }) => id === this.#tab?.id);
  }

  /**
   * What to say of a command that has failed. When the opened page is closed meanwhile, it only fails with a lost
   * connection, where the next command would say that the page, or its browser, is gone.
   */
  async #explain(
    failure: unknown,
    page: PageSession,
    handle: TargetHandle,
    budget: Budget,
    whenGone = goneFrom,
  ): Promise<unknown> {
    const isLost = toToolError(failure).code === 'browser_not_running';
    if (!isLost || !this.#isOpened || page !== this.#session) return failure;
    try {
      const { left, signal } = budget;
      const look = new Budget('Looking for the page', Math.min(PROBE_LIMIT_MS, left), { signal });
      return await this.#findTab(handle, look) ? failure : whenGone(handle);
    } catch (e) {
      return toToolError(e).code === 'browser_not_running' ? e : failure;
    }
  }

  async #returnToOpened(handle: TargetHandle, budget: Budget, onSilence?: OnSilence): Promise<PageSession> {
    if (this.#session?.crashed) {
      // Fails when the browser is gone too, which is then what to tell.
      await listTabs(handle, budget, onSilence);
      throw crashedOn(handle);
    }
    const page = await this.#returnToTab(handle, budget, onSilence);
    if (page) return page;
    throw goneFrom(handle);
  }

  async #attachToFirst(handle: TargetHandle, budget: Budget, onSilence?: OnSilence): Promise<PageSession> {
    const isLast = (tab: CdpTargetInfo) => tab.id === this.#tab?.id;
    let tabs = await waitForTabs(handle, budget, onSilence);
    if (this.#session?.crashed) {
      // It stays in the list, but may never answer a new session.
      tabs = tabs.filter((tab) => !isLast(tab));
      if (tabs.length === 0) throw crashedOn(handle);
    }
    // The browser gives the most recent tab first, but the one in use before comes back first of all.
    tabs.sort((a, b) => Number(isLast(b)) - Number(isLast(a)));

    let failure: unknown;
    for (const [index, tab] of tabs.entries()) {
      const { left } = budget;
      const isOnlyOneLeft = index === tabs.length - 1;
      try {
        return await this.#attach(handle, tab, budget, isOnlyOneLeft ? left : Math.min(ATTACH_LIMIT_MS, left / 2));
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
    this.#start = this.console().cursor;
    this.#hasPast = !isOwn;
    this.#pastEnd = -Infinity;
    this.#isOpened = true;
    this.#isOwn = isOwn || previous?.id === tab.id;
    try {
      return { page: await this.#attach(handle, tab, budget), isLoading };
    } catch (e) {
      const { code, message } = toToolError(e);
      throw code === 'target_not_found' ? withoutItsTab(handle, message) : e;
    }
  }

  /** The address is only loaded afterwards: nobody could close a dialog box that opens before the session. */
  async #createTab(handle: TargetHandle, url: string, budget: Budget): Promise<NewTab> {
    const failures: ToolError[] = [];
    /** Whether the browser was late although this step had all the time that it can ever get. */
    let isSlow = false;
    for (const create of [requestTab, createTab]) {
      const limitMs = Math.min(NEW_TAB_LIMIT_MS, budget.left / 2);
      // Without the signal: the browser may open the tab all the same, and nobody would know which one it is.
      const share = new Budget('Opening a tab', limitMs);
      try {
        const tab = await create(await baseOf(handle, share), 'about:blank', share.left);
        return { tab, isOwn: true, isLoading: false };
      } catch (e) {
        failures.push(toToolError(e));
        isSlow = toToolError(e).code === 'timeout' && limitMs === NEW_TAB_LIMIT_MS;
        // It would not answer the other way either.
        if (toToolError(e).code === 'timeout') break;
      }
    }
    const problem = `the browser did not open a new tab: ${failures.map(({ message }) => message).join('; ')}`;
    const { left, signal } = budget;
    try {
      const isWanted = () => !budget.isSpent && !signal?.aborted;
      const opening = openOnDevice(handle, url, { isWanted });
      const { page, isNew = false, outcome } = await withTimeout(opening, left, 'Opening it on the device', signal);
      this.log(`${problem}. ${outcome}`);
      if (page) return { tab: page, isOwn: isNew, isLoading: isNew && url !== 'about:blank' };
    } catch (e) {
      signal?.throwIfAborted();
      this.log(forLog(`${problem}. The device could not open it either: ${toToolError(e).message}`));
    }
    throw withoutNewTab(handle, failures[0]!, isSlow);
  }

  async #attach(
    { descriptor: { headless } }: TargetHandle,
    tab: CdpTargetInfo,
    { left, signal }: Budget,
    timeoutMs = left,
  ): Promise<PageSession> {
    const releases = this.#releases;
    await this.#session?.close();
    const { entries = [], cursor = 0 } = this.#session ? this.console() : {};
    const session = await PageSession.attach(tab.webSocketDebuggerUrl, {
      timeoutMs,
      signal,
      firstSeq: cursor + 1,
      isAlone: () => headless === true,
      onCrash: () => this.log('the page has crashed'),
      onMove: (url) => { tab.url = url; },
    });
    if (releases !== this.#releases) {
      await session.close();
      throw new ToolError('browser_not_running', 'The connection to the page was closed', { retryable: true });
    }
    // Chrome tells each new session all that the page has said, even before "open" went to it.
    const { entries: told } = session.console();
    if (this.#hasPast) this.#pastEnd = told.at(-1)?.ts ?? -Infinity;
    this.#hasPast = false;
    this.#lastOld = told.findLast(({ ts }) => ts <= this.#pastEnd)?.seq ?? 0;
    this.#past = entries;
    this.#session = session;
    this.#tab = tab;
    this.#onAttach(session);
    return session;
  }
}

/** Enough to recognize an address, which can hold a password or a token and has no business in a file. */
function digestOf({ url }: CdpTargetInfo): string {
  return createHash('sha256').update(url).digest('hex');
}

function notOpened(handle: TargetHandle): ToolError {
  return new ToolError('bad_usage', `No page was opened in ${placeOf(handle)} yet`, {
    hint: 'Open one with "cdphone open <url>". Or add --current-tab to use the tab that the browser shows now, which '
      + 'can be one of yours.',
  });
}

/** What to say once Android has not opened the address either. The usual advice is to run this very command. */
function withoutNewTab(handle: TargetHandle, failure: ToolError, isSlow: boolean): ToolError {
  const { code, message } = failure;
  const { driver } = handle.descriptor;
  if (isSlow) {
    // More time for the command would not give more to this step.
    const hint = driver === 'local' ? 'The browser may be busy: run the command again in a few seconds.'
      : 'Look at the phone: the browser can be busy, or behind another application. Then run the command again.';
    return new ToolError(code, message, { hint, retryable: true });
  }
  if (driver === 'local' || (code !== 'browser_not_running' && code !== 'target_not_found')) return failure;
  return new ToolError('browser_not_running', `${placeOf(handle)} did not open a tab: ${message}`, {
    hint: 'Look at the phone: the browser can be waiting for you to go through its first screens, or something can '
      + 'cover it. Then run the command again.',
    retryable: true,
  });
}

/** The browser has given this tab, then refused a session on it. */
function withoutItsTab(handle: TargetHandle, reason: string): ToolError {
  return new ToolError('browser_not_running', `${placeOf(handle)} did not keep its new tab: ${reason}`, {
    hint: 'This tab may have been closed at once. Run the command again.', retryable: true,
  });
}

/** What "open" says in place of "goneFrom", which advises to run it. */
function closedOnTheWay(handle: TargetHandle): ToolError {
  if (isWebView(handle.descriptor.id)) return goneFrom(handle);
  return new ToolError('browser_not_running', `The tab of ${placeOf(handle)} closed while the page was opening`, {
    hint: 'Run the command again.', retryable: true,
  });
}

function goneFrom(handle: TargetHandle): ToolError {
  return new ToolError('browser_not_running', `The page opened in ${placeOf(handle)} is no longer there`, {
    hint: isWebView(handle.descriptor.id) ? WEBVIEW_PAGE_GONE : PAGE_GONE,
  });
}

function crashedOn(handle: TargetHandle): ToolError {
  const message = `The page open in ${placeOf(handle)} has crashed`;
  return new ToolError('page_crashed', message, isWebView(handle.descriptor.id) ? { hint: WEBVIEW_PAGE_GONE } : {});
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
