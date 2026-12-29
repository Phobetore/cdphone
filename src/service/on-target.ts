import { setTimeout as sleep } from 'node:timers/promises';
import { Budget } from '../core/budget.js';
import { usualLimitOf, type Config } from '../core/config.js';
import { hintFor, settlesWithin, ToolError, toToolError, type ErrorCode } from '../core/errors.js';
import { browserFor, notOpen } from '../drivers/browsers.js';
import { isWebView, placeOf, slugIn } from '../drivers/names.js';
import type { TargetDescriptor, TargetHandle } from '../drivers/types.js';
import type { Limits, PageSession } from '../pages/page-session.js';
import type { StaticServer } from '../serve/static.js';
import type { ListedTarget } from './answers.js';
import { isDialogAnswer, isLimit, isText, read, selectorOf, wantsShownTab, type Body, type ToServe } from './body.js';
import type { CurrentPage } from './current-page.js';
import { Dialogs } from './dialogs.js';
import { whileShown, type UseOptions } from './front.js';
import type { Registry } from './registry.js';
import type { ShownTabOptions } from './shown-tab.js';
import { waitForTabs } from './tabs.js';

/** The request that a command comes from. */
export interface Call {
  /** Aborted once the client has gone. */
  signal: AbortSignal;
  /** To be told the target of the command as soon as it is known, or until then the serial number of its phone. */
  noteTarget(id: string): void;
  /** To tell the user something besides the result, even when the command fails. */
  note(message: string): void;
}

export interface CommandContext {
  config: Config;
  /** Where the relative paths start. */
  cwd: string;
  registry: Registry;
  /** Gives the file server. When there is none, starts it on the given directory, if any. */
  serve(wanted: ToServe | undefined, call: Call): Promise<StaticServer | undefined>;
  /** Gives the port of this computer that adb has to lead a phone to, for it to reach the server of this one. */
  portForPhones(port: number): Promise<number>;
  listTargets(): ListedTarget[];
  /** The port of a target, when a program is connected there. */
  portInUse(id: string): number | undefined;
  pageOf(id: string): CurrentPage;
  isStopping(): boolean;
  log: (line: string) => void;
}

interface TargetOptions {
  /** Throws when the target cannot do what is asked. */
  check?: (target: TargetDescriptor) => void;
  /** Whether to turn the screen on first. By default, only once nothing has used the phone for some seconds. */
  wakes?: 'always' | 'never';
}

interface Work {
  handle: TargetHandle;
  page: CurrentPage;
  budget: Budget;
  /** To be called when another tab is hidden, if this can disturb anyone. */
  onHide?: () => void;
  dialogs: Dialogs;
  /**
   * Does something in this page, or in the tab that the browser shows when the command asks for it. "canAskLater" and
   * "canBeHeld" only count there.
   */
  use<T>(work: (session: PageSession) => Promise<T>, opts?: UseOptions & ShownTabOptions): Promise<T>;
}

const WAKE_LIMIT_MS = 5000;
/** How long a command that failed waits to know whether its phone is still there. */
const CHECK_LIMIT_MS = 3000;
const CHECK_INTERVAL_MS = 200;
/** How long a browser can take to answer once it was opened. An entry-level phone takes more than 5 seconds. */
const BROWSER_START_LIMIT_MS = 20_000;
/** What tells that the browser of a command is not there, but could be opened. */
const MAY_BE_CLOSED: ErrorCode[] = ['browser_not_running', 'target_not_found'];
/** What is said of a browser that is still starting, which can keep its phone too busy to answer. */
const MAY_BE_STARTING: ErrorCode[] = ['browser_not_running', 'timeout'];
/** What a command can fail with when its phone has just been unplugged. adb can even end without a word. */
const MAY_BE_UNPLUGGED: ErrorCode[] = ['browser_not_running', 'timeout', 'target_not_found', 'internal'];

/** Runs each command on its target: finds it, wakes it, and says what is wrong with it when the command fails. */
export function createRunner(ctx: CommandContext) {
  const { config: { timeouts }, registry } = ctx;
  return { onTarget, targetOf, onScreen, byHand };

  async function onTarget<T>(
    name: string,
    body: Body,
    call: Call,
    work: (w: Work) => Promise<T>,
    { check, wakes }: TargetOptions = {},
  ): Promise<T> {
    const timeoutMs = read(body, 'timeoutMs', isLimit, 'a number of milliseconds above 0')
      ?? usualLimitOf(name, timeouts);
    const wantsShown = wantsShownTab(body);
    const answer = read(body, 'dialogs', isDialogAnswer, '"accept" or "dismiss"');
    const budget = new Budget(`The command "${name}"`, timeoutMs, { signal: call.signal });
    let target: TargetDescriptor | undefined;
    try {
      target = name === 'open' ? await targetToOpen(body, call, budget) : targetOf(body, call);
      check?.(target);
      const handle = await registry.handle(target.id);
      // Nothing else turns on the screen of a phone where cdphone cannot bring the browser to the front.
      if (wakes !== 'never') await wake(handle, budget, wakes === 'always' || !handle.bringToFront);
      const page = ctx.pageOf(target.id);
      const place = wantsShown ? page.shown : page;
      const onHide = hidingNote(name, handle, call);
      const typed = name === 'type' && isText(body.text) ? body.text : undefined;
      // The tab that a phone shows can be one of the user, who then answers unless told otherwise.
      const usual = wantsShown && target.driver !== 'local' ? undefined : 'dismiss';
      const dialogs = new Dialogs((message) => call.note(message), answer, usual, typed);
      return await work({
        handle, page, budget, onHide, dialogs,
        use: async (workInPage, options) => {
          try {
            const result = await place.use(handle, budget, workInPage, { ...options, onHide, dialogs });
            dialogs.noteLeft();
            return result;
          } catch (e) {
            throw dialogs.explain(e);
          }
        },
      });
    } catch (e) {
      call.signal.throwIfAborted();
      const error = await explain(toToolError(e), name, target, budget);
      // Each step only knows the time left by the previous ones, which is not the one that the user has chosen.
      if (error.code !== 'timeout' || !budget.isSpent) throw error;
      throw error.with({ message: error.message.replace(/\d+ ms$/, `${timeoutMs} ms`) });
    }
  }

  /** Tells once that the tab of a script may be hidden: its page then draws nothing, and the script can wait on it. */
  function hidingNote(name: string, handle: TargetHandle, call: Call): (() => void) | undefined {
    const { id } = handle.descriptor;
    const port = ctx.portInUse(id);
    // A WebView has no other tab.
    if (port === undefined || isWebView(id)) return undefined;
    let isTold = false;
    return () => {
      if (isTold) return;
      isTold = true;
      const choice = name === 'open' ? '' : ' To work on the tab that is shown instead, add --current-tab.';
      call.note(`A program is connected to port ${port}, and this command has hidden the tab that ${placeOf(handle)} `
        + `was showing. If it is that of your script, call page.bringToFront() there.${choice}`);
    };
  }

  /**
   * Does something that needs the page on the screen until its end, which usually takes "usualMs", then what no longer
   * needs it.
   */
  function onScreen<T>(
    { handle, budget, use }: Work,
    act: (page: PageSession, limits: Limits) => Promise<T>,
    { usualMs, next, canBeHeld }: { usualMs?: number; next?: () => Promise<void>; canBeHeld?: boolean } = {},
  ): Promise<T> {
    const log = (line: string) => ctx.log(`${handle.descriptor.id}: ${line}`);
    return use(async (page) => {
      const result = await whileShown(
        page, handle, budget, log, (signal) => act(page, { timeoutMs: budget.left, signal }), usualMs,
      );
      await next?.();
      return result;
    }, { mustBeShown: true, canAskLater: next !== undefined, canBeHeld });
  }

  /** The same for what fingers do, one command after the other. */
  function byHand<T>(
    work: Work,
    act: (page: PageSession, limits: () => Limits) => Promise<T>,
    opts: { usualMs?: number; canBeHeld?: boolean } = {},
  ): Promise<T> {
    let since = 0;
    return onScreen(work, (page, { timeoutMs, signal }) => {
      const share = new Budget('The gesture', timeoutMs, { signal });
      return work.page.gestures.take(share, () => {
        since = performance.now();
        return act(page, () => ({ timeoutMs: share.left, signal }));
      });
    }, { ...opts, next: () => work.dialogs.awaitQuestions(since, work.budget) });
  }

  function targetOf(body: Body, { noteTarget }: Call): TargetDescriptor {
    const target = registry.resolve(selectorOf(body));
    noteTarget(target.id);
    return target;
  }

  /** The same for "open", which first opens the browser of the phone when it has none open. */
  async function targetToOpen(body: Body, call: Call, budget: Budget): Promise<TargetDescriptor> {
    try {
      return targetOf(body, call);
    } catch (e) {
      const closed = MAY_BE_CLOSED.includes(toToolError(e).code) && registry.closedBrowser(selectorOf(body));
      if (!closed) throw e;
      const { serial, label, slug } = closed;
      call.noteTarget(slug === undefined ? serial : `${serial}:${slug}`);
      const { id, name } = await budget.wait(
        () => registry.openBrowser(serial, slug), `Opening a browser on ${label}`,
      );
      call.noteTarget(id);
      call.note(`cdphone has opened ${name} on ${label}.`);
      const target = await waitForBrowser(id, `${name} is open on ${label}`, budget);
      // Its tabs come a little after its port, and the one that cdphone had opened can be among them.
      await waitForTabs(await registry.handle(id), budget).catch(() => {});
      return target;
    }
  }

  async function waitForBrowser(id: string, whatIsDone: string, budget: Budget): Promise<TargetDescriptor> {
    // What is left is to say that it does not answer, which helps more than a command out of time.
    const start = new Budget('The browser', Math.min(BROWSER_START_LIMIT_MS, budget.left * 0.8));
    for (;;) {
      await budget.wait(() => registry.refresh(), 'Looking for the browser');
      let problem: ToolError;
      try {
        return registry.resolve(id);
      } catch (e) {
        problem = toToolError(e);
      }
      if (ctx.isStopping() || !MAY_BE_STARTING.includes(problem.code)) throw problem;
      if (start.isSpent) {
        if (problem.code === 'timeout') throw problem;
        throw new ToolError('browser_not_running', `${whatIsDone}, but does not answer`, {
          hint: 'Look at the phone: a browser that was never used can be waiting for you to go through its first '
            + 'screens. Then run the command again.',
          retryable: true,
        });
      }
      await budget.pause(CHECK_INTERVAL_MS);
    }
  }

  async function wake(handle: TargetHandle, budget: Budget, isForced: boolean): Promise<void> {
    try {
      await budget.wait(() => handle.wake(isForced), 'Waking the phone', Math.min(WAKE_LIMIT_MS, budget.left / 2));
    } catch (e) {
      budget.signal?.throwIfAborted();
      const error = toToolError(e);
      if (error.code === 'device_offline' || error.code === 'device_unauthorized') throw error;
      // Some phones refuse this command, and their screen may well be on.
      ctx.log(`${handle.descriptor.id}: the device could not be woken: ${error.message}`);
    }
  }

  /** A phone that is gone first shows as a lost connection, or as no answer at all. */
  async function explain(
    error: ToolError,
    name: string,
    target: TargetDescriptor | undefined,
    budget: Budget,
  ): Promise<ToolError> {
    if (ctx.isStopping()) return new ToolError('service_not_running', 'The service was stopped during the command');
    if (!target) return error;
    const { code, hint } = error;
    if (target.driver === 'local') {
      if (code !== 'browser_not_running' || hint !== hintFor(code)) return error;
      return error.with({
        hint: 'cdphone starts the browser of this computer again within a few seconds. Run the command again.',
        retryable: true,
      });
    }
    if (!MAY_BE_UNPLUGGED.includes(code)) return error;
    if (!budget.isSpent && await isUnplugged(target, Math.min(CHECK_LIMIT_MS, budget.left))) {
      return registry.disconnected(target.serial);
    }
    try {
      registry.resolve(target.id);
    } catch (e) {
      const problem = toToolError(e);
      if (name !== 'open' || problem.code !== 'browser_not_running') return problem;
      const { id, serial } = target;
      const slug = slugIn(id, serial);
      // The same command would fail for a WebView, or for a browser whose application is not known.
      const advice = browserFor(slug)
        ? { hint: 'Run the command again: it also opens the browser of the phone.', retryable: true }
        : { hint: notOpen(serial, slug).hint };
      const place = placeOf({ descriptor: target, deviceName: registry.nameOf(serial) });
      return new ToolError(problem.code, `${place} closed while the page was opening`, advice);
    }
    if (name !== 'open' || code !== 'browser_not_running' || hint !== hintFor(code)) return error;
    // The usual advice is to run this very command.
    return error.with({
      hint: 'Check that this browser is still open on the phone, then run the command again.', retryable: true,
    });
  }

  /**
   * Scans again, and gives true as soon as the phone is known to be gone. The scan alone could take seconds to tell it,
   * when another phone does not answer.
   */
  async function isUnplugged({ id }: TargetDescriptor, limitMs: number): Promise<boolean> {
    let isOver = false;
    const scan = settlesWithin(registry.refresh(), limitMs).then(() => false);
    const watch = async () => {
      while (!isOver) {
        try {
          // This makes adb look for this phone only.
          await (await registry.handle(id)).cdpBase();
        } catch (e) {
          if (toToolError(e).code === 'device_offline') return true;
        }
        await sleep(CHECK_INTERVAL_MS);
      }
      return false;
    };
    const result = await Promise.race([scan, watch()]);
    isOver = true;
    return result;
  }
}
