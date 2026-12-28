import type { CdpTargetInfo } from '../cdp/http.js';
import type { Budget } from '../core/budget.js';
import { ToolError, toToolError } from '../core/errors.js';
import { placeOf } from '../drivers/names.js';
import type { TargetHandle } from '../drivers/types.js';
import { PageSession, type ConsoleEntry } from '../pages/page-session.js';
import { showAppOf, tryToShowApp, workOnShown, type UseOptions } from './front.js';
import { findShownTab, waitForTabs, type OnSilence } from './tabs.js';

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

interface ConsoleAnswer { entries: ConsoleEntry[]; cursor: number }

/**
 * The tab that a browser shows, which can be one of the user. Only the commands that ask for it by name use it. They
 * leave it as soon as they are done, or a little later for its console, and nothing that it said is kept.
 */
export class ShownTab {
  /** Each tab has numbers of its own, by its place here: a number then leads to the tab that has given it. */
  readonly #readings: Reading[] = [];
  /** The connections to the tabs that were hidden during a touch, and that have not seen its end yet. */
  readonly #touched = new Set<PageSession>();

  constructor(private readonly log: (line: string) => void = () => {}, private readonly stayMs = STAY_MS) {}

  /** The browser is brought in front of the other applications if needed, so that it shows its tab again. */
  async use<T>(
    handle: TargetHandle,
    budget: Budget,
    work: (page: PageSession) => Promise<T>,
    { mustBeShown = false }: UseOptions = {},
  ): Promise<T> {
    let session: PageSession | undefined;
    const goToTab = async (limits: Budget, onHidden?: OnSilence) => (
      session = await attach(handle, await findShownTab(handle, limits, onHidden), limits)
    );
    try {
      const app = mustBeShown ? await showAppOf(goToTab, handle, budget, this.log) : undefined;
      const page = session ?? await goToTab(budget, () => tryToShowApp(handle, budget, this.log));
      // A tab that says that it is visible may not be on the screen.
      return await workOnShown(page, handle, budget, this.log, work, { mustBeShown, app, isCurrentTab: true });
    } finally {
      if (session) await this.#quit(session);
    }
  }

  /** What the tab that has given this number has said since, or undefined when it is no longer followed. */
  console(since: number): ConsoleAnswer | undefined {
    const reading = this.#readingOf(since);
    return reading && this.#read(reading, since);
  }

  /**
   * The console of the tab that is shown now. With "since", which is a number of a previous answer, that of the tab
   * which has given it: to follow a tab must not lead to another one.
   */
  async readConsole(handle: TargetHandle, budget: Budget, since = 0): Promise<ConsoleAnswer> {
    const tab = since > 0 ? await this.#returnTo(since, handle, budget) : await findShownTab(handle, budget);
    const isSame = ({ tabId }: Reading) => tabId === tab.id;
    let reading = this.#readings.find(isSame);
    if (!reading?.session || reading.session.ended) {
      const session = await attach(handle, tab, budget).catch((e: unknown) => {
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
      ...this.#readings.map((reading) => this.#leave(reading)), ...[...this.#touched].map((session) => session.close()),
    ]);
  }

  /** The page may only see the end of a touch once the user comes back to it. The command does not wait for that. */
  async #quit(session: PageSession): Promise<void> {
    const { isTouched } = session;
    const left = session.leave();
    if (!isTouched) return left;
    this.#touched.add(session);
    void left.then(() => { this.#touched.delete(session); });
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

function attach(handle: TargetHandle, tab: CdpTargetInfo, { left, signal }: Budget): Promise<PageSession> {
  // Nobody is in front of the browser of this computer, which has a profile of its own.
  const isGuest = handle.descriptor.driver !== 'local';
  return PageSession.attach(tab.webSocketDebuggerUrl, { isGuest, timeoutMs: left, signal });
}

function crashedOn(place: string): ToolError {
  return new ToolError('page_crashed', `The page whose console was read in ${place} has crashed`, {
    hint: `Load this page again, then run the same command. ${READ_SHOWN}`,
    retryable: true,
  });
}
