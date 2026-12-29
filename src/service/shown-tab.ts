import type { CdpTargetInfo } from '../cdp/http.js';
import type { Budget } from '../core/budget.js';
import { ToolError, toToolError } from '../core/errors.js';
import { placeOf } from '../drivers/names.js';
import type { Driver, TargetHandle } from '../drivers/types.js';
import type { ConsoleEntry } from '../pages/console.js';
import { PageSession, type DialogRule } from '../pages/page-session.js';
import { QUESTION_LIMIT_MS } from './dialogs.js';
import { showAppOf, tryToShowApp, workOnShown, type UseOptions } from './front.js';
import { findShownTab, listTabs, waitForTabs, type OnSilence } from './tabs.js';

/** How long the console of a tab is followed after the last look at it. */
const STAY_MS = 10_000;
/** How many numbers each tab has for its entries: more than a page can say in hours, even without a pause. */
const NUMBERS_PER_TAB = 1e9;
const READ_SHOWN = 'Without --since, the command reads the tab that the browser shows now.';

/** A tab whose console was read, even once it is no longer followed. */
interface Reading {
  readonly tabId: string;
  /** What follows its console. */
  session?: PageSession;
  /** What to add to the numbers of this session. */
  offset: number;
  /** The number and the time of the last entry when it was left: enough for the numbers to go on from there. */
  last: { seq: number; ts: number };
  departure?: NodeJS.Timeout;
}

/** The tabs of the browser are left as they are, so nothing is hidden. */
export interface ShownTabOptions extends Omit<UseOptions, 'onHide'> {
  /** Whether the page can ask something because of the work, even a moment after it. */
  canAskLater?: boolean;
  /** Whether the work asks nothing of the page, and can be done while a dialog box holds it back. */
  canBeHeld?: boolean;
}

interface ConsoleAnswer { entries: ConsoleEntry[]; cursor: number }

/** The connection to the page of "open". "begin" notes that a command uses it, until what it gives is called. */
interface Kept { page: PageSession; begin(): () => void }

/**
 * The tab that a browser shows, which can be one of the user. Only the commands that ask for it by name use it. They
 * leave it as soon as they are done, or a little later for its console or its questions, and nothing that it said is
 * kept. When it is the tab of "open", they use the connection that is there already: two of them would both answer its
 * dialog boxes.
 */
export class ShownTab {
  /** Each tab has numbers of its own, by its place here: a number then leads to the tab that has given it. */
  readonly #readings: Reading[] = [];
  /** The connections of the commands, even of those that have ended when their page still has something to say. */
  readonly #sessions = new Set<PageSession>();

  constructor(
    private readonly log: (line: string) => void = () => {},
    private readonly stayMs = STAY_MS,
    private readonly kept: () => Kept | undefined = () => undefined,
  ) {}

  /** The browser is brought in front of the other applications if needed, so that it shows its tab again. */
  async use<T>(
    handle: TargetHandle,
    budget: Budget,
    work: (page: PageSession) => Promise<T>,
    { mustBeShown = false, canAskLater = false, canBeHeld = false, dialogs = {} }: ShownTabOptions = {},
  ): Promise<T> {
    const { headless = false, driver } = handle.descriptor;
    const ends: (() => void)[] = [];
    const stop = () => { for (const end of ends.splice(0)) end(); };
    const follow = (page: PageSession) => {
      stop();
      const kept = this.kept();
      if (kept?.page === page) ends.push(kept.begin());
      ends.push(page.answerDialogs(dialogs));
    };
    let held: PageSession | undefined;
    let own: PageSession | undefined;
    let page: PageSession | undefined;
    const goToTab = async (limits: Budget, onHidden?: OnSilence) => {
      const tab = await findShownTab(handle, limits, onHidden);
      let session = this.#connectionTo(tab.id);
      if (!session) {
        // The one of "open" can come later, and has its own answer.
        session = await attach(tab, limits, () => headless && this.#connectionTo(tab.id) === own);
        own = session;
        this.#sessions.add(own);
      }
      if (session !== held) follow(session);
      page = session;
      return session;
    };
    try {
      held = await this.#heldTab(handle, budget, () => tryToShowApp(handle, budget, this.log));
      if (held) follow(held);
      // Unless this command has just answered the dialog box.
      if (canBeHeld && held?.dialog) page = held;
      const app = mustBeShown ? await showAppOf(async (limits) => page ?? goToTab(limits), handle, budget, this.log)
        : undefined;
      const shown = page ?? await goToTab(budget, () => tryToShowApp(handle, budget, this.log));
      // A tab that says that it is visible may not be on the screen.
      return await workOnShown(shown, handle, budget, this.log, work, { mustBeShown, app, isCurrentTab: true });
    } catch (e) {
      throw page ? e : withoutAnswer(e, driver);
    } finally {
      stop();
      if (page && this.#sessions.has(page)) await this.#quit(page, canAskLater);
    }
  }

  /** What the tab that has given this number has said since, or undefined when it is no longer followed. */
  console(since: number): ConsoleAnswer | undefined {
    const reading = this.#readingOf(since);
    return reading && this.#read(reading, since);
  }

  /**
   * The console of the tab that is shown now. With "since", which is a number of a previous answer, that of the tab
   * which has given it: to follow a tab must not lead to another one. When a dialog box keeps the page from answering,
   * "dialogs" is told of it, but nothing answers it: to read the console is not to work on the page.
   */
  async readConsole(
    handle: TargetHandle,
    budget: Budget,
    since = 0,
    dialogs: DialogRule = {},
  ): Promise<ConsoleAnswer> {
    const { driver } = handle.descriptor;
    let held: PageSession | undefined;
    try {
      if (driver !== 'local') {
        held = since > 0 ? this.#connectionTo(this.#readingOf(since)?.tabId) : await this.#heldTab(handle, budget);
      }
      // What is followed already can be told without asking the page.
      const followed = held && this.#readings.find(({ tabId }) => tabId === held?.tabId);
      return (followed && this.#read(followed, since)) ?? await this.#follow(handle, budget, since);
    } catch (e) {
      dialogs.onEnd?.(held?.dialog, false);
      throw withoutAnswer(e, driver);
    }
  }

  async #follow(handle: TargetHandle, budget: Budget, since: number): Promise<ConsoleAnswer> {
    const tab = since > 0 ? await this.#returnTo(since, handle, budget) : await findShownTab(handle, budget);
    const isSame = ({ tabId }: Reading) => tabId === tab.id;
    let reading = this.#readings.find(isSame);
    if (!reading?.session || reading.session.ended) {
      // A command that works on this tab has its own answer.
      const isAlone = () => handle.descriptor.headless === true && !this.#connectionTo(tab.id);
      const session = await attach(tab, budget, isAlone).catch((e: unknown) => {
        throw since > 0 && toToolError(e).code === 'page_crashed' ? crashedOn(placeOf(handle)) : e;
      });
      const { entries } = session.console();
      // Another command may have come first.
      reading = this.#readings.find(isSame) ?? this.#add(tab.id, entries.length > 0);
      void this.#leave(reading);
      // Chrome tells again what the page has said so far. The entries already told get their numbers back.
      const { last: { seq, ts } } = reading;
      reading.offset = seq - entries.filter((entry) => entry.ts <= ts).length;
      reading.session = session;
    }
    const answer = this.#read(reading, since);
    if (answer) return answer;
    throw new ToolError('browser_not_running', 'The connection to the page was closed', { retryable: true });
  }

  /** Leaves every tab, and forgets what it said. */
  async release(): Promise<void> {
    await Promise.all([
      ...this.#readings.map((reading) => this.#leave(reading)),
      ...[...this.#sessions].map((session) => session.close()),
    ]);
  }

  /** The connections that commands can use, the one of "open" last. Those that read a console have other numbers. */
  get #connections(): PageSession[] {
    const { page } = this.kept() ?? {};
    return [...this.#sessions, ...page ? [page] : []].filter(({ ended }) => !ended);
  }

  #connectionTo(id: string | undefined): PageSession | undefined {
    return this.#connections.findLast(({ tabId }) => tabId === id);
  }

  /**
   * The connection to the tab in front, when a dialog box is open there. Its page cannot say that it is shown, and a
   * new connection would not know of the box.
   */
  async #heldTab(handle: TargetHandle, budget: Budget, onSilence?: OnSilence): Promise<PageSession | undefined> {
    const held = () => this.#connections.filter(({ dialog }) => dialog);
    if (held().length === 0) return undefined;
    const [first] = await listTabs(handle, budget, onSilence);
    return held().findLast(({ tabId }) => tabId === first?.id);
  }

  /**
   * Whichever command has made the connection, the last one that uses it closes it. The page may only see the end of a
   * touch once the user comes back to it, or ask something a moment later. The command does not wait for that.
   */
  async #quit(session: PageSession, canAskLater: boolean): Promise<void> {
    if (canAskLater) session.stay(QUESTION_LIMIT_MS);
    const { isWaiting } = session;
    const left = session.leave(QUESTION_LIMIT_MS).then(() => { this.#sessions.delete(session); });
    if (!isWaiting) await left;
  }

  #add(tabId: string, hasSpoken: boolean): Reading {
    const start = this.#readings.length * NUMBERS_PER_TAB;
    // The number given for a tab that has said nothing yet has to lead to it too, so it takes one.
    const reading = { tabId, offset: 0, last: { seq: hasSpoken ? start : start + 1, ts: -Infinity } };
    this.#readings.push(reading);
    return reading;
  }

  /** The tab that has given this number. A service that has stopped since may have given it for any other tab. */
  #readingOf(since: number): Reading | undefined {
    const reading = this.#readings[Math.floor((since - 1) / NUMBERS_PER_TAB)];
    if (!reading) return undefined;
    const { session, offset, last } = reading;
    return since <= (session ? session.console().cursor + offset : last.seq) ? reading : undefined;
  }

  #read(reading: Reading, since: number): ConsoleAnswer | undefined {
    const { session, offset } = reading;
    if (!session || (session.ended && !session.crashed)) return undefined;
    const { entries, cursor } = session.console(since - offset);
    // The tab can load a page again after a crash, but this session would not know it.
    if (session.crashed && entries.length === 0) return undefined;
    if (!session.crashed) {
      clearTimeout(reading.departure);
      reading.departure = setTimeout(() => { void this.#leave(reading); }, this.stayMs).unref();
    }
    return { entries: entries.map((entry) => ({ ...entry, seq: entry.seq + offset })), cursor: cursor + offset };
  }

  async #leave(reading: Reading): Promise<void> {
    const { session, offset, last } = reading;
    if (!session) return;
    const { entries, cursor } = session.console();
    // Nothing of a page that has crashed is told again.
    const ts = session.crashed ? -Infinity : entries.at(-1)?.ts ?? last.ts;
    reading.last = { seq: cursor + offset, ts };
    reading.session = undefined;
    clearTimeout(reading.departure);
    await session.close();
  }

  async #returnTo(since: number, handle: TargetHandle, budget: Budget): Promise<CdpTargetInfo> {
    const place = placeOf(handle);
    const reading = this.#readingOf(since);
    if (!reading) {
      throw new ToolError('bad_usage', `No tab of ${place} has given the number ${since}`, {
        hint: `The numbers of the consoles start again each time the service starts. ${READ_SHOWN}`,
      });
    }
    const tab = (await waitForTabs(handle, budget)).find(({ id }) => id === reading.tabId);
    if (tab) return tab;
    throw new ToolError('browser_not_running', `The tab whose console was read in ${place} is closed`, {
      hint: READ_SHOWN,
    });
  }
}

function attach(tab: CdpTargetInfo, { left, signal }: Budget, isAlone: () => boolean): Promise<PageSession> {
  return PageSession.attach(tab.webSocketDebuggerUrl, { isAlone, timeoutMs: left, signal });
}

/** What to say when the time is up before the page has answered anything. */
function withoutAnswer(failure: unknown, driver: Driver['name']): unknown {
  const error = toToolError(failure);
  if (error.code !== 'timeout') return failure;
  const hint = driver === 'local'
    ? 'A script or a dialog box can be blocking the page: open it again with "cdphone open <url>". If it is only slow, '
      + 'allow more time with --timeout.'
    : 'Look at the phone: its screen must be on, and a dialog box can be open on the page. Answer it there, as cdphone '
      + 'cannot answer one that it has not seen open. If the page is only slow, allow more time with --timeout.';
  return error.with({ hint });
}

function crashedOn(place: string): ToolError {
  return new ToolError('page_crashed', `The page whose console was read in ${place} has crashed`, {
    hint: `Load this page again, then run the same command. ${READ_SHOWN}`,
    retryable: true,
  });
}
