import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Budget } from '../core/budget.js';
import { ToolError, toToolError, withTimeout } from '../core/errors.js';
import { pngSize } from '../core/png.js';
import { withoutLogins } from '../core/text.js';
import { lockedScreen } from '../drivers/app.js';
import type { TargetDescriptor, TargetHandle } from '../drivers/types.js';
import { hitAt, locate, nameOf as elementName, type Touched } from '../pages/elements.js';
import { gestureSteps, type ElementGesture, type Gesture } from '../pages/gestures.js';
import { isAndroidKey, MAX_ANDROID_TIMES, parseKey, type AndroidKey } from '../pages/keys.js';
import type { Limits, PageSession } from '../pages/page-session.js';
import { typeText } from '../pages/typing.js';
import { loadBuiltin, runTrial } from '../trial/runner.js';
import type { Answers } from './answers.js';
import {
  isCondition, isCount, isElementGesture, isEnding, isFlag, isGesture, isNumber, isSource, isText, isToServe, isWanted,
  missing, read, wantsShownTab, type Body,
} from './body.js';
import { explainLocal, localPortOf, withoutIpv6 } from './localhost.js';
import { createRunner, type Call, type CommandContext } from './on-target.js';

export type Command<C extends keyof Answers = keyof Answers> = (body: Body, call: Call) => Promise<Answers[C]>;
type TargetCommand = Exclude<keyof Answers, 'status' | 'devices' | 'shutdown'>;

const SLOW_CAPTURE_MS = 2000;
/** How long a touch waits for the page to say what is under the finger. */
const HIT_LIMIT_MS = 1000;
/** How long Android waits for a second tap before the page gets the click of the first one, and a little more. */
const SECOND_TAP_MS = 400;

/** The commands that act on one target. */
export function createTargetCommands(ctx: CommandContext): { [C in TargetCommand]: Command<C> } {
  const { config: { serve }, registry } = ctx;
  const { onTarget, targetOf, onScreen, byHand } = createRunner(ctx);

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
            return budget.wait(() => handle.screenCapture(), 'Capturing the screen');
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
          budget.wait(() => handle.deviceInfo(), 'Reading the description of the device'),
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
      const gesture = element ? read(body, 'gesture', isElementGesture, 'a tap or a hold')
        : read(body, 'gesture', isGesture, 'a tap, hold, swipe or pinch, with all of its numbers');
      if (gesture === undefined) throw missing('gesture');
      return onTarget('touch', body, call, async (work) => {
        const touch = async (page: PageSession, limits: () => Limits): Promise<Touched | undefined> => {
          if (!element) return touchAt(page, gesture as Gesture, limits);
          const place = await locate(page, element, limits());
          await page.touch({ ...gesture as ElementGesture, x: place.x, y: place.y }, limits());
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
          await budget.wait(() => handle.pressKey!(key), 'Pressing the key').catch((e: unknown) => {
            throw done > 0 ? pressedOnly(done, toToolError(e)) : e;
          });
        }
      };
      if (isForPage) {
        await byHand(work, async () => {
          // The key would only have closed it, and does something else by now.
          const wasOpen = dialogs.hasAnswered;
          if (wasOpen) call.note('A dialog box was open, and cdphone has answered it in place of one "back".');
          await press(wasOpen ? times - 1 : times);
        }, { canBeHeld: true });
      } else if (await budget.wait(() => handle.isLocked(), 'Looking at the lock screen')) {
        throw new ToolError('device_locked', `The screen of ${handle.deviceName} is locked or off`);
      } else await press();
      return {};
    }, { check, wakes: isForPage ? undefined : 'always' });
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
    const open = async () => handle.reverse?.(port, await ctx.portForPhones(port));
    return budget.wait(open, `Opening port ${port} on the phone`);
  }
}

/** What to say of a key that was not pressed as many times as asked. */
function pressedOnly(times: number, error: ToolError): ToolError {
  if (error.code !== 'browser_not_running') return error;
  return error.with({ message: `${error.message} after the first ${times === 1 ? 'time' : `${times} times`}` });
}

/** What to say of a page that was left behind, and that has not answered in time. */
function explainBehind(error: ToolError, { driver }: TargetDescriptor): ToolError {
  if (error.code !== 'timeout') return error;
  const freezes = 'Android can freeze a browser that stays behind another application, and nothing answers then. ';
  return error.with({
    hint: `${driver === 'local' ? '' : freezes}A page that is not shown draws no image, which the script can be `
      + 'waiting for. Without --background, the command brings the page to the front.',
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
