import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Budget } from '../core/budget.js';
import type { Config } from '../core/config.js';
import { hintFor, ToolError, toToolError, withTimeout, type ErrorCode } from '../core/errors.js';
import { pngSize } from '../core/png.js';
import { answeringHosts, LAST_PORT } from '../core/ports.js';
import { withoutLogins } from '../core/text.js';
import { lockedScreen } from '../drivers/app.js';
import { browserFor, notOpen } from '../drivers/browsers.js';
import { isWebView, placeOf } from '../drivers/names.js';
import { missedByAdb } from '../drivers/reverse-ports.js';
import type { TargetDescriptor, TargetHandle } from '../drivers/types.js';
import { hitAt, locate, nameOf as elementName, type Touched, type Wanted } from '../pages/elements.js';
import { isAndroidKey, MAX_ANDROID_TIMES, parseKey, type AndroidKey } from '../pages/keys.js';
import {
  gestureSteps, type DialogAnswer, type Gesture, type Limits, type PageSession, type Press,
} from '../pages/page-session.js';
import { typeText } from '../pages/typing.js';
import type { StaticServer } from '../serve/static.js';
import { loadBuiltin, runTrial } from '../trial/runner.js';
import type { CurrentPage } from './current-page.js';
import { Dialogs } from './dialogs.js';
import { whileShown, type UseOptions } from './front.js';
import type { ListedTarget, Registry } from './registry.js';
import { waitForTabs } from './tabs.js';

export type Body = Record<string, unknown>;

/** The request that a command comes from. */
export interface Call {
  /** Aborted once the client has gone. */
  signal: AbortSignal;
  /** To be told the target of the command as soon as it is known, or until then the serial number of its phone. */
  noteTarget(id: string): void;
  /** To tell the user something besides the result, even when the command fails. */
  note(message: string): void;
}

/** A directory to serve, and how. */
export type ToServe = Config['serve'] & { dir: string };

/** Gives the "data" of the answer. */
export type Command = (body: Body, call: Call) => Promise<unknown>;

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
  /** Does something in this page, or in the tab that the browser shows when the command asks for it. */
  use<T>(work: (session: PageSession) => Promise<T>, opts?: UseOptions): Promise<T>;
}

const WAKE_LIMIT_MS = 5000;
const SLOW_CAPTURE_MS = 2000;
/** How long a touch waits for the page to say what is under the finger. */
const HIT_LIMIT_MS = 1000;
/** How long Android waits for a second tap before the page gets the click of the first one, and a little more. */
const SECOND_TAP_MS = 400;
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

const isText = (v: unknown): v is string => typeof v === 'string';
const isFlag = (v: unknown): v is boolean => typeof v === 'boolean';
const isNumber = (v: unknown): v is number => Number.isFinite(v);
const isLimit = (v: unknown): v is number => isNumber(v) && v > 0;
const isDuration = (v: unknown): v is number => isNumber(v) && v >= 0;
const isCount = (v: unknown): v is number => Number.isInteger(v) && Number(v) > 0;
const isPoint = (v: unknown): v is [number, number] => Array.isArray(v) && v.length === 2 && v.every(isNumber);
const isCondition = (v: unknown): v is string | boolean => isText(v) || isFlag(v);
const isToServe = (v: unknown): v is ToServe => {
  if (typeof v !== 'object' || v === null) return false;
  const { dir, port } = v as Body;
  return isText(dir) && Number.isInteger(port) && Number(port) >= 0 && Number(port) <= LAST_PORT;
};
const isEnding = (v: unknown): v is string => isText(v) && /^[?#]/.test(v);
const isDialogAnswer = (v: unknown): v is DialogAnswer => v === 'accept' || v === 'dismiss';
const isSource = (v: unknown): v is 'page' | 'screen' => v === 'page' || v === 'screen';

const GESTURES: { [K in Gesture['kind']]: Record<string, (v: unknown) => boolean> } = {
  tap: { x: isNumber, y: isNumber },
  hold: { x: isNumber, y: isNumber, ms: isDuration },
  swipe: { from: isPoint, to: isPoint, ms: isDuration },
  pinch: { center: isPoint, startDistance: isNumber, endDistance: isNumber, ms: isDuration },
};

const isGesture = (v: unknown): v is Gesture => {
  if (typeof v !== 'object' || v === null) return false;
  const gesture = v as Body;
  const { kind } = gesture;
  if (!isText(kind) || !Object.hasOwn(GESTURES, kind)) return false;
  return Object.entries(GESTURES[kind as Gesture['kind']]).every(([key, accepts]) => accepts(gesture[key]));
};

const isPress = (v: unknown): v is Press => {
  const { kind, ms } = (v ?? {}) as Body;
  return kind === 'tap' || (kind === 'hold' && isDuration(ms));
};
const isWanted = (v: unknown): v is Wanted => {
  const { selector, text } = (v ?? {}) as Body;
  return isText(selector) ? text === undefined : selector === undefined && isText(text);
};

/** The commands that act on one target. */
export function createTargetCommands(ctx: CommandContext): Record<string, Command> {
  const { config: { timeouts, serve }, registry } = ctx;

  return {
    open: async (body, call) => {
      const url = await addressOf(body, call, ctx);
      const waitFor = read(body, 'waitFor', isCondition, 'an expression, or true') || undefined;
      const port = localPortOf(url);
      return onTarget('open', body, call, async ({ handle, page, budget, onHide, dialogs }) => {
        const open = async (address: string) => {
          const opened = await page.open(handle, address, waitFor, budget, { onHide, dialogs });
          return { ...opened, url: withoutLogins(opened.url) };
        };
        if (port === undefined) return open(url);
        const hostPort = await bringPort(handle, port, budget);
        try {
          return await open(hostPort === undefined ? url : withoutIpv6(url));
        } catch (e) {
          const isRelayed = hostPort !== port;
          throw await explainLocal(toToolError(e), port, isRelayed ? undefined : handle.descriptor.serial, serve.port);
        }
      });
    },

    eval: async (body, call) => {
      const expression = read(body, 'expression', isText, 'the code to run');
      if (expression === undefined) throw missing('expression');
      const awaitPromise = read(body, 'awaitPromise', isFlag, 'true or false');
      const staysBehind = read(body, 'background', isFlag, 'true or false') ?? false;
      if (staysBehind && wantsShownTab(body)) {
        throw new ToolError('bad_usage', 'Give either "background" or "currentTab", not both');
      }
      return onTarget('eval', body, call, async ({ handle, page, budget, use, dialogs }) => {
        const run = (session: PageSession) => (
          session.evaluate(expression, { awaitPromise, timeoutMs: budget.left, signal: budget.signal })
        );
        if (!staysBehind) return use(run);
        return page.use(handle, budget, run, { canStayBehind: true, dialogs }).catch((e: unknown) => {
          throw explainBehind(toToolError(e), handle.descriptor);
        });
      }, { wakes: staysBehind ? 'never' : undefined });
    },

    shot: async (body, call) => {
      const source = read(body, 'source', isSource, '"page" or "screen"') ?? 'page';
      const canShow = ({ capabilities }: TargetDescriptor) => capabilities.screenshot.includes(source);
      const check = (target: TargetDescriptor) => {
        if (canShow(target)) return;
        const targets = ctx.listTargets().filter(canShow).map(({ id }) => id);
        throw new ToolError('unsupported_on_target', `${target.id} cannot give an image of the ${source}`, {
          hint: `Choose another target, or another source: ${target.capabilities.screenshot.join(', ')}.`,
          details: { targets },
        });
      };
      return onTarget('shot', body, call, async (work) => {
        const { handle, budget } = work;
        const image = await capture(handle, budget, async () => {
          if (source === 'screen') {
            return withTimeout(handle.screenCapture(), budget.left, 'Capturing the screen', budget.signal);
          }
          const hasBars = handle.descriptor.driver !== 'local';
          return onScreen(work, (page, limits) => page.screenshot({ hasBars, ...limits }));
        });
        return { pngBase64: image.toString('base64'), ...pngSize(image), name: nameOf(handle.descriptor) };
        // Nothing else would tell that the user has just turned the screen off: the image would be black.
      }, { check, wakes: source === 'screen' ? 'always' : undefined });
    },

    console: async (body, call) => {
      const since = read(body, 'since', isNumber, 'a number');
      const wantsShown = wantsShownTab(body);
      const current = ctx.pageOf(targetOf(body, call).id);
      // Reading what is already here does not disturb the phone, even several times per second.
      const known = wantsShown
        ? since !== undefined && current.shown.console(since)
        : current.hasConsole && current.console(since);
      return known || onTarget('console', body, call, async ({ handle, page, budget, dialogs }) => {
        if (!wantsShown) return page.use(handle, budget, async () => page.console(since), { canStayBehind: true });
        return page.shown.readConsole(handle, budget, since, dialogs).catch((e: unknown) => {
          throw dialogs.explain(e);
        });
      });
    },

    info: async (body, call) => (
      onTarget('info', body, call, async ({ handle, budget, use }) => {
        const { signal } = budget;
        const describePage = async () => {
          const trial = await loadBuiltin('core.page-info');
          const { result } = await use((session) => runTrial(session, trial, {}, { timeoutMs: budget.left, signal }));
          return result;
        };
        const [device, described] = await Promise.all([
          withTimeout(handle.deviceInfo(), budget.left, 'Reading the description of the device', signal),
          describePage(),
        ]);
        const target = ctx.listTargets().find(({ id }) => id === handle.descriptor.id);
        return { target: target ?? { ...handle.descriptor, gatewayPort: null }, device, page: described };
      })
    ),

    type: async (body, call) => {
      const text = read(body, 'text', isText, 'the text to type') ?? '';
      const into = read(body, 'into', isText, 'a selector');
      const clears = read(body, 'clear', isFlag, 'true or false') ?? false;
      if (text === '' && !clears) throw missing('text');
      return onTarget('type', body, call, async (work) => {
        const typing = { text, into, clears };
        const { note, ...typed } = await byHand(work, (page, limits) => typeText(page, typing, limits()));
        if (note !== undefined) call.note(note);
        return typed;
      });
    },

    key: async (body, call) => {
      const name = read(body, 'key', isText, 'the name of a key');
      const times = read(body, 'times', isCount, 'a whole number above 0') ?? 1;
      if (name === undefined) throw missing('key');
      if (isAndroidKey(name)) return pressOnPhone(name, times, body, call);
      const stroke = parseKey(name);
      if (!stroke) throw new ToolError('bad_usage', `There is no key "${name}"`);
      return onTarget('key', body, call, async (work) => {
        await byHand(work, (page, limits) => page.press(stroke, times, limits()));
        return {};
      });
    },

    touch: async (body, call) => {
      const element = read(body, 'element', isWanted, 'a selector or a text');
      const gesture = element ? read(body, 'gesture', isPress, 'a tap or a hold')
        : read(body, 'gesture', isGesture, 'a tap, hold, swipe or pinch, with all of its numbers');
      if (gesture === undefined) throw missing('gesture');
      return onTarget('touch', body, call, async (work) => {
        const touch = async (page: PageSession, limits: () => Limits): Promise<Touched | undefined> => {
          if (!element) return touchAt(page, gesture as Gesture, limits);
          const place = await locate(page, element, limits());
          await page.touch({ ...gesture as Press, x: place.x, y: place.y }, limits());
          return place;
        };
        const canWait = gesture.kind === 'tap' && work.handle.descriptor.driver !== 'local';
        const touched = await byHand(work, async (page, limits) => {
          const place = await touch(page, limits);
          // The click can open a dialog box, which this command has to answer.
          if (canWait && place?.isZoomable) await sleep(Math.min(SECOND_TAP_MS, limits().timeoutMs / 2));
          return place;
        }, { usualMs: 'ms' in gesture ? gesture.ms : 0 });
        if (!touched) return {};
        const { hit, isDisabled } = touched;
        if (hit && isDisabled) call.note(`${elementName(hit)} is disabled, so the page may ignore the touch.`);
        return { hit };
      });
    },
  };

  async function pressOnPhone(key: AndroidKey, times: number, body: Body, call: Call): Promise<object> {
    if (times > MAX_ANDROID_TIMES) {
      throw new ToolError('bad_usage', `"times" must be ${MAX_ANDROID_TIMES} at most for a key of Android`);
    }
    const check = ({ id, driver }: TargetDescriptor) => {
      if (driver !== 'local') return;
      throw new ToolError('unsupported_on_target', `${id} has no key "${key}": it is one of Android`);
    };
    // The other ones leave the browser, so there is no page to bring to the front first.
    const isForPage = key === 'back';
    return onTarget('key', body, call, async (work) => {
      const { handle, budget, dialogs } = work;
      const press = async (count = times) => {
        for (let done = 0; done < count; done++) {
          const pressed = withTimeout(handle.pressKey!(key), budget.left, 'Pressing the key', budget.signal);
          await pressed.catch((e: unknown) => { throw done > 0 ? pressedOnly(done, toToolError(e)) : e; });
        }
      };
      if (isForPage) {
        await byHand(work, async () => {
          // The key would only have closed it, and does something else by now.
          const wasOpen = dialogs.hasAnswered;
          if (wasOpen) call.note('A dialog box was open, and cdphone has answered it in place of one "back".');
          await press(wasOpen ? times - 1 : times);
        }, { canBeHeld: true });
      } else if (await withTimeout(handle.isLocked(), budget.left, 'Looking at the lock screen', budget.signal)) {
        throw new ToolError('device_locked', `The screen of ${handle.deviceName} is locked or off`);
      } else await press();
      return {};
    }, { check, wakes: isForPage ? undefined : 'always' });
  }

  async function onTarget<T>(
    name: string,
    body: Body,
    call: Call,
    work: (w: Work) => Promise<T>,
    { check, wakes }: TargetOptions = {},
  ): Promise<T> {
    const timeoutMs = read(body, 'timeoutMs', isLimit, 'a number of milliseconds above 0')
      ?? (name === 'open' ? timeouts.openMs : timeouts.commandMs);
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
      const { message, hint, retryable, details } = error;
      throw new ToolError('timeout', message.replace(/\d+ ms$/, `${timeoutMs} ms`), { hint, retryable, details });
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
      const opening = registry.openBrowser(serial, slug);
      const step = `Opening a browser on ${label}`;
      const { id, name } = await withTimeout(opening, budget.left, step, budget.signal);
      call.noteTarget(id);
      call.note(`cdphone has opened ${name} on ${label}.`);
      const target = await waitForBrowser(id, `${name} is open on ${label}`, budget);
      // Its tabs come a little after its port, and the one that cdphone had opened can be among them.
      await waitForTabs(await registry.handle(id), budget).catch(() => {});
      return target;
    }
  }

  async function waitForBrowser(id: string, whatIsDone: string, budget: Budget): Promise<TargetDescriptor> {
    const { signal } = budget;
    // What is left is to say that it does not answer, which helps more than a command out of time.
    const start = new Budget('The browser', Math.min(BROWSER_START_LIMIT_MS, budget.left * 0.8));
    for (;;) {
      await withTimeout(registry.refresh(), budget.left, 'Looking for the browser', signal);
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
      await sleep(CHECK_INTERVAL_MS, undefined, { signal }).catch(() => {});
    }
  }

  /** The id of a target, with the name of its phone in place of the serial number. */
  function nameOf({ id, serial, driver }: TargetDescriptor): string {
    const device = driver === 'local' ? undefined : registry.list().devices.find((known) => known.serial === serial);
    return device ? device.label + id.slice(serial.length) : id;
  }

  /**
   * On a phone, "localhost" is the phone itself: makes this port of it lead to this computer. Gives the port of this
   * computer where it leads, or nothing for the browser of this computer.
   */
  async function bringPort(handle: TargetHandle, port: number, budget: Budget): Promise<number | undefined> {
    if (!handle.reverse) return undefined;
    const opened = ctx.portForPhones(port).then((hostPort) => handle.reverse?.(port, hostPort));
    return withTimeout(opened, budget.left, `Opening port ${port} on the phone`, budget.signal);
  }

  async function wake(handle: TargetHandle, budget: Budget, isForced: boolean): Promise<void> {
    try {
      const { left, signal } = budget;
      await withTimeout(handle.wake(isForced), Math.min(WAKE_LIMIT_MS, left / 2), 'Waking the phone', signal);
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
    const { code, message, hint } = error;
    if (target.driver === 'local') {
      if (code !== 'browser_not_running' || hint !== hintFor(code)) return error;
      return new ToolError(code, message, {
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
      const slug = id.slice(serial.length + 1);
      // The same command would fail for a WebView, or for a browser whose application is not known.
      const advice = browserFor(slug)
        ? { hint: 'Run the command again: it also opens the browser of the phone.', retryable: true }
        : { hint: notOpen(serial, slug).hint };
      const place = placeOf({ descriptor: target, deviceName: registry.nameOf(serial) });
      return new ToolError(problem.code, `${place} closed while the page was opening`, advice);
    }
    if (name !== 'open' || code !== 'browser_not_running' || hint !== hintFor(code)) return error;
    // The usual advice is to run this very command.
    return new ToolError(code, message, {
      hint: 'Check that this browser is still open on the phone, then run the command again.', retryable: true,
    });
  }

  /**
   * Scans again, and gives true as soon as the phone is known to be gone. The scan alone could take seconds to tell it,
   * when another phone does not answer.
   */
  async function isUnplugged({ id }: TargetDescriptor, limitMs: number): Promise<boolean> {
    let isOver = false;
    const scan = withTimeout(registry.refresh(), limitMs, 'The scan').then(() => false, () => false);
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

/** What to say of a key that was not pressed as many times as asked. */
function pressedOnly(times: number, { code, message, hint, retryable, details }: ToolError): ToolError {
  if (code !== 'browser_not_running') return new ToolError(code, message, { hint, retryable, details });
  const about = `${message} after the first ${times === 1 ? 'time' : `${times} times`}`;
  return new ToolError(code, about, { hint, retryable, details });
}

/** What to say of a page that was left behind, and that has not answered in time. */
function explainBehind(error: ToolError, { driver }: TargetDescriptor): ToolError {
  const { code, message, details } = error;
  if (code !== 'timeout') return error;
  const freezes = 'Android can freeze a browser that stays behind another application, and nothing answers then. ';
  return new ToolError(code, message, {
    hint: `${driver === 'local' ? '' : freezes}A page that is not shown draws no image, which the script can be `
      + 'waiting for. Without --background, the command brings the page to the front.',
    details,
  });
}

/** Gives what was under the first finger, or nothing at all when the page is too busy to say so in time. */
async function touchAt(
  page: PageSession,
  gesture: Gesture,
  limits: () => Limits,
): Promise<Touched | undefined> {
  const [{ x, y } = { x: 0, y: 0 }] = gestureSteps(gesture)[0]!.touchPoints;
  const { timeoutMs, signal } = limits();
  const look = { timeoutMs: Math.min(HIT_LIMIT_MS, timeoutMs / 2), signal };
  // Before the touch, which can change the page.
  const touched = await hitAt(page, x, y, look).catch(() => undefined);
  await page.touch(gesture, limits());
  return touched;
}

/** A phone that is locked gives no image, or fails for a reason that does not mention it. */
async function capture(handle: TargetHandle, budget: Budget, take: () => Promise<Buffer>): Promise<Buffer> {
  const image = take();
  try {
    return await withTimeout(image, Math.min(SLOW_CAPTURE_MS, budget.left / 2), 'The capture');
  } catch (e) {
    const { code } = toToolError(e);
    if (code !== 'timeout' && code !== 'internal') throw e;
  }
  const { left, signal } = budget;
  const locked = withTimeout(handle.isLocked(), left, 'Looking at the lock screen', signal).catch(() => false);
  // The image can still come first, when the phone is only slow.
  const hasNoImage = await Promise.race([locked, image.then(() => false, () => locked)]);
  if (!hasNoImage) return image;
  throw lockedScreen(handle);
}

async function addressOf(body: Body, call: Call, { cwd, serve }: CommandContext): Promise<string> {
  const url = read(body, 'url', isText, 'an address');
  const file = read(body, 'file', isText, 'the path of a file');
  if (url !== undefined && file !== undefined) {
    throw new ToolError('bad_usage', 'Give either "url" or "file", not both');
  }
  if (url !== undefined) return url;
  if (file === undefined) throw missing('url');
  const wanted = read(body, 'serve', isToServe, 'a directory and a port');
  const ending = read(body, 'ending', isEnding, 'what follows a path in an address, from "?" or "#"') ?? '';
  const files = await serve(wanted && { ...wanted, dir: resolve(cwd, wanted.dir) }, call);
  if (files) return files.urlFor(resolve(cwd, file)) + ending;
  throw new ToolError('bad_usage', `No directory is served, so the target cannot load ${file}`, {
    hint: 'Run "cdphone down", then "cdphone up --serve <dir>" with a directory that contains this file.',
    details: { served: null },
  });
}

/** The port of the localhost of the device that this address leads to, if any. */
function localPortOf(address: string): number | undefined {
  if (!URL.canParse(address)) return undefined;
  const { protocol, hostname, port } = new URL(address);
  if (!/^https?:$/.test(protocol) || !/^(?:(?:.+\.)?localhost|127\.0\.0\.1|\[::1\])$/.test(hostname)) return undefined;
  return Number(port || (protocol === 'https:' ? 443 : 80)) || undefined;
}

/** The address for a phone, where the port is only open on 127.0.0.1. */
function withoutIpv6(url: string): string {
  const address = new URL(url);
  if (address.hostname !== '[::1]') return url;
  address.hostname = 'localhost';
  return address.href;
}

/**
 * The browser only tells that the connection has failed. Through adb, it even looks as if a server had accepted it.
 * "serial" is that of the phone when adb connects to the server itself, because another tool has opened the port.
 * "filesPort" is where cdphone serves its files, once it has a directory to serve.
 */
async function explainLocal(
  error: ToolError,
  port: number,
  serial: string | undefined,
  filesPort: number,
): Promise<ToolError> {
  const { code, message, retryable, details } = error;
  if (code !== 'navigation_failed') return error;
  const hosts = await answeringHosts(port);
  if (hosts.length === 0) {
    return new ToolError(code, `${message}, as nothing answers on port ${port} of this computer`, {
      // The address can come from cdphone itself, before it was stopped.
      hint: port === filesPort
        ? 'cdphone serves its files on this port, but none yet. Open the file by its path, or run "cdphone down", then '
          + '"cdphone up --serve <dir>".'
        : 'Start the server that this page comes from, then run the command again. If it is already running, check '
          + 'the port in the address.',
      retryable,
      details,
    });
  }
  const missed = serial === undefined ? undefined : missedByAdb(serial, port, hosts);
  if (!missed) return error;
  return new ToolError(code, `${message}, as ${missed.reason}`, { hint: missed.hint, retryable, details });
}

function selectorOf(body: Body): string | undefined {
  return read(body, 'target', isText, 'the id or the alias of a target, or the serial number of a device');
}

/** Whether a command asks for the tab that the browser shows, and not for the page of "open". */
function wantsShownTab(body: Body): boolean {
  return read(body, 'currentTab', isFlag, 'true or false') ?? false;
}

/** A property of the body, which may be absent. */
function read<T>(body: Body, key: string, accepts: (v: unknown) => v is T, expected: string): T | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (accepts(value)) return value;
  throw new ToolError('bad_usage', `"${key}" must be ${expected}`);
}

function missing(key: string): ToolError {
  return new ToolError('bad_usage', `"${key}" is missing`);
}
