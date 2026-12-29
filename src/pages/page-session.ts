import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { Script } from 'node:vm';
import { CdpClient, tooLarge, whenCrashed } from '../cdp/client.js';
import { askPage, displayOf, type Display } from '../cdp/visibility.js';
import { Budget } from '../core/budget.js';
import { hintFor, LESS_DATA, ToolError, withTimeout } from '../core/errors.js';
import { cropPng, pngSize } from '../core/png.js';
import { addressForMessage, ENCODE_LOGIN, excerptOf, withoutLogins } from '../core/text.js';
import { keyEvents, type KeyStroke } from './keys.js';

export interface ConsoleEntry {
  seq: number;
  /** Milliseconds since the epoch, by the clock of the device, or of this computer for a dialog box. */
  ts: number;
  kind: 'log' | 'debug' | 'info' | 'warning' | 'error' | 'exception' | 'browser';
  text: string;
  url?: string;
  line?: number;
}

/** How long an operation can take, and what ends it before that. It then fails with the reason of the signal. */
export interface Limits { timeoutMs: number; signal?: AbortSignal }

/** What to answer to the dialog boxes of a page that ask something. */
export type DialogAnswer = 'accept' | 'dismiss';

/** A dialog box of the page. "defaultPrompt" is the text that it proposes, for a prompt. */
export interface Dialog { type: string; message: string; defaultPrompt?: string; url: string }

export interface DialogRule {
  /** Without it, the dialog boxes are for whoever sees the page. */
  answer?: DialogAnswer;
  /** Called with each one that is answered. */
  onAnswer?: (dialog: Dialog) => void;
  /** Called with a question that was answered by no before this rule, when nobody was there to know it. */
  onMissed?: (dialog: Dialog) => void;
  /** Called at the end of the rule with the one that stays open, if any, and whether it has opened meanwhile. */
  onEnd?: (dialog: Dialog | undefined, isNew: boolean) => void;
}

interface SessionOptions {
  firstSeq?: number;
  /** Whether nobody sees the page, and no other connection answers it. A dialog box would then block it for good. */
  isAlone?: () => boolean;
  onCrash?: () => void;
  /** Called with each address that the page goes to, even one that it cannot load. */
  onMove?: (url: string) => void;
}

/** Coordinates and distances are in CSS pixels. */
export type Gesture =
  | { kind: 'tap'; x: number; y: number }
  | { kind: 'hold'; x: number; y: number; ms: number }
  | { kind: 'swipe'; from: [number, number]; to: [number, number]; ms: number }
  | { kind: 'pinch'; center: [number, number]; startDistance: number; endDistance: number; ms: number };

/** A gesture of one finger on an element, whose place is only known by the page. */
export type Press = { kind: 'tap' } | { kind: 'hold'; ms: number };

export interface TouchStep {
  type: 'touchStart' | 'touchMove' | 'touchEnd';
  touchPoints: { x: number; y: number; id: number }[];
  /** Time between the previous step and this one. */
  delayMs: number;
}

interface RemoteObject {
  type: string;
  subtype?: string;
  className?: string;
  value?: unknown;
  unserializableValue?: string;
  description?: string;
  objectId?: string;
  preview?: { overflow: boolean; properties: { name: string; type: string; value?: string }[] };
}

/** "unreachableUrl" is there when the browser shows an error in place of this address. */
interface Frame { id: string; loaderId: string; url: string; urlFragment?: string; unreachableUrl?: string }

/** What happens to the frames of a page from some moment on. */
interface Frames {
  address(frameId: string): string | undefined;
  /** Resolves once the document of this loader has loaded. */
  load(loaderId: string): Promise<boolean>;
  /** Resolves once a frame is at this address, in the same document. It may set other ones before. */
  anchor(url: string, frameId: string): Promise<boolean>;
  /** Gives the loader of the next document of a frame. */
  nextDocument(frameId: string): Promise<string>;
  stop(): void;
}

interface StackTrace { callFrames: { url: string; lineNumber: number }[] }

interface ExceptionDetails {
  text: string;
  lineNumber: number;
  url?: string;
  stackTrace?: StackTrace;
  exception?: RemoteObject;
}

interface Evaluation { result: RemoteObject; exceptionDetails?: ExceptionDetails }

const CONSOLE_LIMIT = 5000;
/** How many characters the entries can have together: a page can log an image for each frame that it draws. */
const CONSOLE_LENGTH = 25_000_000;
/** The longest text of a page that is kept as it is. */
const TEXT_LENGTH = 100_000;
const POLL_MS = 100;
const ANCHOR_LIMIT_MS = 1000;
const MEASURE_LIMIT_MS = 1000;
const MOVE_MS = 16;
const RELEASE_MS = 100;
const SCRIPT_STOP_MARGIN_MS = 100;
/** For the commands whose reply still matters after the budget is spent. */
const UNTIL_ANSWERED = { timeoutMs: Infinity };
/** Whether yes and no differ for this dialog box. */
export const asksSomething = ({ type }: Dialog) => type === 'confirm' || type === 'prompt';
const READY_HOOK = 'Promise.resolve(window.__cdphone?.ready).then(() => true)';
// A new tab is on about:blank until it gets the answer of the server.
const HAS_LOADED = 'document.readyState === "complete" && location.href !== "about:blank"';
const ITSELF = 'function () { return this; }';
// Chrome copies a typed array as an object with one property per number, which takes five times as long as an array.
// The numbers that JSON lacks would become null.
const AS_ARRAY = `function () {
  const copy = [];
  for (let i = 0; i < this.length; i++) {
    const item = this[i];
    copy[i] = typeof item === 'number' && !Number.isFinite(item) ? String(item) : item;
  }
  return copy;
}`;
/**
 * Gives what "read" makes of the object, once something calls the global function that it creates under the given name.
 * The page may have replaced Promise, hence the bare "then". The array is there because an object that has a "then" of
 * its own would be taken for a promise.
 */
const whenCalled = (read: string) => `async function (name) {
  await { then(call) { globalThis[name] = call; } };
  delete globalThis[name];
  return [(${read}).call(this)];
}`;

export class PageSession {
  /** The id of its tab, as the browser lists it. */
  readonly tabId: string;
  readonly #client: CdpClient;
  readonly #disconnected = new AbortController();
  #entries: ConsoleEntry[] = [];
  /** The characters of these entries. */
  #length = 0;
  #lastSeq: number;
  #start = 0;
  /** The page that "navigate" has asked for last. */
  #asked: string | undefined;
  /** The last document that "navigate" has got, by its loader. It never comes from a form, unlike the others. */
  #loaded: string | undefined;
  /** Until this page comes, the number of the last entry before each one that does. */
  #arrivals: Map<string, number> | undefined;
  /** The touches that the page has not taken yet. */
  readonly #touches = new Set<Promise<void>>();
  #evaluations = 0;
  #releasePlanned = false;
  #crashed = false;
  /** Whether cdphone is ending the page itself. */
  #isEnding = false;
  /** The dialog box that is open, unless its answer is on its way. */
  #dialog: Dialog | undefined;
  /** How to answer the dialog boxes, by the last one that has an answer. */
  readonly #dialogRules: DialogRule[] = [];
  readonly #isAlone: () => boolean;
  /** What to answer then without any rule: the same as by the last one. */
  #usualAnswer: DialogAnswer = 'dismiss';
  /** The first question that was then answered by no, and that no rule was told of. */
  #missed: Dialog | undefined;
  /** Called each time that something this session was waiting for has come. */
  #onSettled = () => {};
  /** Until when the page can still ask something because of what was done there. */
  #stayUntil = -Infinity;
  #leaving: Promise<void> | undefined;

  /**
   * The tab stays where it is. The entries of the console are numbered from "firstSeq". "onCrash" is not called when
   * cdphone ends the page.
   */
  static async attach(
    wsUrl: string,
    { timeoutMs, signal, ...options }: Limits & SessionOptions,
  ): Promise<PageSession> {
    const budget = new Budget('Attaching to the page', timeoutMs, {
      hint: 'Check that no dialog box is open on the page and, if it is on a phone, that the screen is on. '
        + 'Allow more time with --timeout if the page is slow.',
      signal,
    });
    const tabId = wsUrl.slice(wsUrl.lastIndexOf('/') + 1);
    const client = await CdpClient.connect(wsUrl, { timeoutMs, signal });
    const session = new PageSession(tabId, client, options);
    try {
      await session.#run(budget, async () => {
        // Chrome then tells at once that the page has crashed. It would never answer the next ones.
        session.#client.send('Inspector.enable').catch(() => {});
        for (const method of ['Page.enable', 'Runtime.enable', 'Log.enable']) await session.#send(budget, method);
        session.#sortEntries();
      });
    } catch (e) {
      await session.close();
      throw e;
    }
    return session;
  }

  private constructor(
    tabId: string,
    client: CdpClient,
    { firstSeq = 1, isAlone = () => false, onCrash = () => {}, onMove = () => {} }: SessionOptions,
  ) {
    this.tabId = tabId;
    this.#client = client;
    this.#lastSeq = firstSeq - 1;
    this.#isAlone = isAlone;
    void client.closed.then(() => {
      this.#disconnected.abort();
      this.#onSettled();
    });

    client.on('Runtime.consoleAPICalled', ({ type, args, timestamp, stackTrace }) => {
      this.#note(consoleKind(type), timestamp, args.map(describe).join(' '), topFrame(stackTrace));
      this.#release(args);
    });
    client.on('Runtime.exceptionThrown', ({ timestamp, exceptionDetails }) => {
      this.#note('exception', timestamp, exceptionText(exceptionDetails), exceptionPlace(exceptionDetails));
      if (exceptionDetails.exception) this.#release([exceptionDetails.exception]);
    });
    client.on('Log.entryAdded', ({ entry }) => {
      this.#note('browser', entry.timestamp, entry.text, entry);
      if (entry.args) this.#release(entry.args);
    });

    let mainFrameId: string | undefined;
    client.on('Page.frameNavigated', ({ frame }) => {
      if (frame.parentId) return;
      mainFrameId = frame.id;
      onMove(frame.unreachableUrl ?? addressOf(frame));
      this.#arrivals?.set(frame.loaderId, this.#lastSeq);
      this.#startAgain();
    });
    client.on('Page.navigatedWithinDocument', ({ frameId, url }) => { if (frameId === mainFrameId) onMove(url); });

    // It blocks the page until somebody answers it.
    client.on('Page.javascriptDialogOpening', (dialog: Dialog) => {
      this.#dialog = dialog;
      this.#answerDialog();
      if (this.#dialog) this.#noteDialog(dialog, 'open');
    });
    client.on('Page.javascriptDialogClosed', () => {
      this.#dialog = undefined;
      this.#onSettled();
    });

    whenCrashed(client, () => {
      if (this.#crashed) return;
      this.#crashed = true;
      if (!this.#isEnding) {
        this.#note('browser', Date.now(), 'The page has crashed');
        onCrash();
      }
      // Chrome never answers the calls in progress. Closing the connection makes them fail now.
      void client.close();
    });
  }

  get crashed(): boolean {
    return this.#crashed;
  }

  /** Whether the connection to the page is lost, for any reason. Only what the console said can still be read. */
  get ended(): boolean {
    return this.#crashed || this.#disconnected.signal.aborted;
  }

  navigate(
    url: string,
    { waitFor, timeoutMs, signal }: Limits & { waitFor?: string | true },
  ): Promise<{ url: string }> {
    const budget = new Budget(`Loading ${addressForMessage(url)}`, timeoutMs, { signal });
    return this.#run(budget, async () => {
      const frames = this.#watchFrames();
      this.#asked = undefined;
      this.#arrivals = new Map();
      const startAt = (loaderId: string | undefined) => {
        this.#asked = loaderId;
        this.#loaded = loaderId ?? this.#loaded;
        this.#startAgain();
      };
      const go = async () => {
        const { frameId, loaderId, errorText } = await this.#go(url, budget);
        startAt(loaderId);
        if (errorText) throw cannotLoad(url, errorText);
        return { frameId, loaderId };
      };
      try {
        let { frameId, loaderId } = await go();
        if (!loaderId) {
          // The page was already there, and has only moved to one of its anchors.
          loaderId = await this.#reload(url, frameId, frames, budget);
          if (loaderId) startAt(loaderId);
          // The browser can show an error in its place, which only a navigation explains.
          if (!loaderId || (await this.#mainFrame(budget)).unreachableUrl) ({ loaderId } = await go());
        }
        if (loaderId) await withTimeout(frames.load(loaderId), budget.left, budget.step, signal);
        if (waitFor) await this.#waitFor(waitFor, budget);
        return { url: frames.address(frameId) ?? url };
      } finally {
        frames.stop();
      }
    });
  }

  /**
   * Like navigate, for an address that the tab is already loading. To load it a second time could matter to the page or
   * to its server. Gives undefined when the browser shows an error instead, which only a navigation explains.
   */
  awaitLoad(
    url: string,
    { waitFor, timeoutMs, signal }: Limits & { waitFor?: string | true },
  ): Promise<{ url: string } | undefined> {
    const budget = new Budget(`Loading ${addressForMessage(url)}`, timeoutMs, { signal });
    return this.#run(budget, async () => {
      await this.#waitFor(HAS_LOADED, budget, budget.step);
      if ((await this.#mainFrame(budget)).unreachableUrl) return undefined;
      if (waitFor) await this.#waitFor(waitFor, budget);
      return { url: addressOf(await this.#mainFrame(budget)) };
    });
  }

  /**
   * Another tab in front hides the page, which then draws nothing, and only takes a touch once it is shown again. On a
   * phone, the browser has to be in front already: its page would otherwise believe that it is shown.
   */
  bringToFront({ timeoutMs, signal }: Limits): Promise<void> {
    const budget = new Budget('Bringing the page to the front', timeoutMs, { signal });
    return this.#run(budget, async () => { await this.#sendOnceActive(budget, 'Page.bringToFront'); });
  }

  /** The dialog box that waits for whoever sees the page, which does nothing else until it is answered. */
  get dialog(): Dialog | undefined {
    return this.#dialog;
  }

  /**
   * Answers the dialog boxes of the page, and the one that is open already, until the function that it gives is called.
   * An alert is always closed, and a page can always be left.
   */
  answerDialogs(rule: DialogRule): () => void {
    const before = this.#dialog;
    this.#dialogRules.push(rule);
    this.#usualAnswer = rule.answer ?? this.#usualAnswer;
    if (this.#missed) rule.onMissed?.(this.#missed);
    this.#missed = undefined;
    this.#answerDialog();
    return () => {
      this.#dialogRules.splice(this.#dialogRules.indexOf(rule), 1);
      rule.onEnd?.(this.#dialog, this.#dialog !== before);
      this.#onSettled();
    };
  }

  /** Whether the page is on the screen. In front of the other tabs, it can still be behind another application. */
  display({ timeoutMs, signal }: Limits): Promise<Display> {
    const budget = new Budget('Looking whether the page is shown', timeoutMs, { signal });
    return this.#askUntilAnswered(budget, displayOf);
  }

  /**
   * The value of an expression that sees the elements of the page, but nothing of what its scripts have defined or
   * replaced. It is asked again when the page goes to another address. "step" says what it is for.
   */
  ask<T>(expression: string, step: string, { timeoutMs, signal }: Limits): Promise<T | undefined> {
    const budget = new Budget(step, timeoutMs, { signal });
    return this.#askUntilAnswered(budget, (send) => askPage<T | undefined>(send, expression));
  }

  /** Without "awaitPromise", a promise gives the type "promise" and no value, and what it stands for goes on. */
  evaluate(
    expression: string,
    { awaitPromise = true, userGesture = true, timeoutMs, signal }: Limits & {
      awaitPromise?: boolean;
      /** Whether the page may do what it can only do once the user has touched it, such as playing a sound. */
      userGesture?: boolean;
    },
  ): Promise<{ type: string; value: unknown }> {
    const budget = new Budget('Evaluating the expression', timeoutMs, {
      hint: `${hintFor('timeout')} `
        + 'Chrome also drops a value of more than 256 MiB without any answer: if so, return less data at a time.',
      signal,
    });
    return this.#run(budget, () => this.#evaluate(
      expression,
      { awaitPromise, userGesture },
      budget,
      async (result) => (!awaitPromise && result.subtype === 'promise'
        ? { type: 'promise', value: null }
        : { type: result.type, value: await this.#valueOf(result, budget) }),
    ));
  }

  /**
   * The visible part of the page, as a PNG. A browser that has bars around the page, as on a phone, adds as many empty
   * rows below it: "hasBars" leaves them out. Elsewhere, what is below is the scroll bar.
   */
  screenshot({ hasBars = false, timeoutMs, signal }: Limits & { hasBars?: boolean }): Promise<Buffer> {
    const budget = new Budget('Taking the screenshot', timeoutMs, { signal });
    return this.#run(budget, async () => {
      let unsubscribe = () => {};
      // Chrome may never answer when the page goes to another address during the capture.
      const again = new Promise<string>((resolve, reject) => {
        unsubscribe = this.#client.on('Page.frameNavigated', ({ frame }) => {
          if (!frame.parentId) this.#capture(budget).then(resolve, reject);
        });
      });
      try {
        const image = Buffer.from(await Promise.race([this.#capture(budget), again]), 'base64');
        return hasBars ? await this.#withoutBars(image, budget) : image;
      } finally {
        unsubscribe();
      }
    });
  }

  /** The number of the last entry before the page loaded by "navigate", or 0. The entries up to it are forgotten. */
  get start(): number {
    return this.#start;
  }

  /** The entries noted after the one numbered "since", and the number of the last one. */
  console(since = 0): { entries: ConsoleEntry[]; cursor: number } {
    return { entries: this.#entries.filter(({ seq }) => seq > since), cursor: this.#lastSeq };
  }

  /** Ends as soon as the page has taken it, or shows a dialog box that is not answered here. */
  touch(gesture: Gesture, { timeoutMs, signal }: Limits): Promise<void> {
    const budget = new Budget(`The ${gesture.kind} gesture`, timeoutMs, { signal });
    const ms = 'ms' in gesture ? gesture.ms : 0;
    const { signal: disconnected } = this.#disconnected;
    // Only one for the whole gesture: Node keeps some memory for each of them until the session ends.
    const ended = signal ? AbortSignal.any([disconnected, signal]) : disconnected;
    return this.#run(budget, async () => {
      if (ms >= timeoutMs) {
        throw new ToolError('bad_usage', `A ${gesture.kind} of ${ms} ms cannot finish within ${timeoutMs} ms`, {
          hint: 'Allow more time with --timeout, or make the gesture shorter.',
        });
      }
      try {
        // Steps are timed from the moment the page took the touch, so that slow replies do not stretch the gesture.
        let due = 0;
        for (const { type, touchPoints, delayMs } of gestureSteps(gesture)) {
          due += delayMs;
          const wait = due - performance.now();
          if (wait > 0) await this.#pause(wait, budget, ended);
          const { left } = budget;
          await withTimeout(this.#untilTaken(this.#sendTouch(type, touchPoints)), left, budget.step, signal);
          if (type === 'touchStart') due = performance.now();
        }
      } catch (e) {
        // A finger left down would spoil the next gesture.
        this.#sendTouch('touchCancel', []).catch(() => {});
        throw e;
      }
    });
  }

  /** Presses a key and releases it, this many times. */
  press(stroke: KeyStroke, times: number, { timeoutMs, signal }: Limits): Promise<void> {
    const budget = new Budget('Pressing the key', timeoutMs, { signal });
    const events = keyEvents(stroke);
    return this.#run(budget, async () => {
      for (let i = 0; i < times; i++) {
        let sent = 0;
        try {
          for (const event of events) {
            const answer = this.#send(budget, 'Input.dispatchKeyEvent', event);
            sent++;
            await this.#untilTaken(answer);
          }
        } catch (e) {
          // A key left down would go on in the page, and change what the next ones do.
          for (const event of events.slice(Math.max(sent, events.length - sent))) {
            this.#client.send('Input.dispatchKeyEvent', event).catch(() => {});
          }
          throw e;
        }
        if (this.#dialog && i + 1 < times) {
          const count = `${i + 1} of the ${times} keys`;
          throw new ToolError('page_exception', `The page has opened a dialog box, after ${count}`);
        }
      }
    });
  }

  /** Writes a text where the cursor is, in one piece, as a keyboard does with a word that it suggests. */
  insertText(text: string, { timeoutMs, signal }: Limits): Promise<void> {
    const budget = new Budget('Typing the text', timeoutMs, { signal });
    return this.#run(budget, () => this.#untilTaken(this.#send(budget, 'Input.insertText', { text })));
  }

  /**
   * Ends the process of the page, even one that a script blocks. Closing the tab would leave such a script running.
   * Does not fail when the time is up.
   */
  async crash({ timeoutMs }: { timeoutMs: number }): Promise<void> {
    this.#isEnding = true;
    // Chrome does not answer this command.
    this.#client.send('Page.crash').catch(() => {});
    await withTimeout(this.#client.closed, timeoutMs, 'Ending the page').catch(() => {});
  }

  close(): Promise<void> {
    // Nothing can be asked from now on, although the connection takes a moment to end.
    this.#disconnected.abort();
    return this.#client.close();
  }

  /** Notes that the page can ask something during this time, because of what a command has just done. */
  stay(ms: number): void {
    this.#stayUntil = Math.max(this.#stayUntil, performance.now() + ms);
  }

  /** Whether the connection still has to stay: a command uses it, or something is expected from the page. */
  get isWaiting(): boolean {
    return this.#isHeld || this.#dialogRules.length > 0 || performance.now() < this.#stayUntil;
  }

  /** Whether the page still has to take a touch, which it only does on the screen, or an answer to its dialog box. */
  get #isHeld(): boolean {
    return this.#touches.size > 0 || this.#dialog !== undefined;
  }

  /**
   * Closes the connection once it waits for nothing any more. Without it, Chrome would forget the touches that the page
   * has not taken, whose finger would stay down, and nobody would know of a dialog box that is open. A page that was
   * held back then has "quietMs" to ask something else. Meanwhile, nothing else of it is followed or kept. Another
   * command can still use the connection, and calls this too once it is done.
   */
  leave(quietMs: number): Promise<void> {
    this.#leaving ??= this.#leaveOnceQuiet(quietMs);
    return this.#leaving;
  }

  async #leaveOnceQuiet(quietMs: number): Promise<void> {
    const { signal } = this.#disconnected;
    for (const domain of ['Runtime', 'Log']) this.#client.send(`${domain}.disable`).catch(() => {});
    this.#entries = [];
    this.#length = 0;
    while (this.isWaiting && !signal.aborted) {
      const wasHeld = this.#isHeld;
      if (wasHeld || this.#dialogRules.length > 0) {
        await new Promise<void>((resolve) => { this.#onSettled = resolve; });
      } else {
        await sleep(this.#stayUntil - performance.now(), undefined, { signal, ref: false }).catch(() => {});
      }
      if (wasHeld && !this.#isHeld) this.stay(quietMs);
    }
    await this.close();
  }

  async #run<T>(budget: Budget, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (e) {
      if (this.#crashed) throw new ToolError('page_crashed', `${budget.step} failed: the page has crashed`);
      if (isTimeout(e)) throw budget.spent();
      throw e;
    }
  }

  #send<T>(budget: Budget, method: string, params: object = {}): Promise<T> {
    return this.#client.send<T>(method, params, { timeoutMs: budget.left, signal: budget.signal });
  }

  #askUntilAnswered<T>(budget: Budget, ask: (send: Parameters<typeof displayOf>[0]) => Promise<T>): Promise<T> {
    return this.#run(budget, async () => {
      for (;;) {
        try {
          return await ask((method, params) => this.#send(budget, method, params));
        } catch (e) {
          // The page is on its way to another address.
          if (!isRefusal(e)) throw e;
        }
        await this.#pause(POLL_MS, budget);
      }
    });
  }

  #sendTouch(type: string, touchPoints: TouchStep['touchPoints']): Promise<unknown> {
    const answer = this.#client.send('Input.dispatchTouchEvent', { type, touchPoints }, UNTIL_ANSWERED);
    const forget = () => {
      this.#touches.delete(taken);
      this.#onSettled();
    };
    const taken = answer.then(forget, forget);
    this.#touches.add(taken);
    return answer;
  }

  /**
   * Waits for the answer to what a finger or the keyboard does. A dialog box that is not answered here would hold it
   * back, although the page has taken what has opened it.
   */
  async #untilTaken(answer: Promise<unknown>): Promise<void> {
    let stop = () => {};
    const asked = new Promise<void>((resolve) => {
      const look = () => { if (this.#dialog) resolve(); };
      stop = this.#client.on('Page.javascriptDialogOpening', look);
      look();
    });
    await Promise.race([answer, asked]).finally(stop);
  }

  #answerDialog(): void {
    const dialog = this.#dialog;
    const rule = this.#dialogRules.findLast((known) => known.answer);
    const answer = rule?.answer ?? (this.#isAlone() ? this.#usualAnswer : undefined);
    if (!dialog || !answer) return;
    this.#dialog = undefined;
    const accept = answer === 'accept' || !asksSomething(dialog);
    this.#noteDialog(dialog, accept ? 'accepted' : 'dismissed');
    const promptText = accept ? dialog.defaultPrompt : undefined;
    this.#client.send('Page.handleJavaScriptDialog', { accept, promptText }).catch(() => {});
    if (rule) rule.onAnswer?.(dialog);
    else if (!accept) this.#missed ??= dialog;
  }

  #noteDialog({ type, message, url }: Dialog, state: string): void {
    this.#note('browser', Date.now(), `${type} dialog ${state}${message && `: ${message}`}`, { url });
  }

  async #pause(ms: number, budget: Budget, ended = this.#disconnected.signal): Promise<void> {
    const { left } = budget;
    try {
      await sleep(Math.min(ms, left), undefined, { signal: ended });
    } catch {
      // The next command reports why.
      return;
    }
    if (ms > left) throw budget.spent();
  }

  async #mainFrame(budget: Budget): Promise<Frame> {
    return (await this.#send<{ frameTree: { frame: Frame } }>(budget, 'Page.getFrameTree')).frameTree.frame;
  }

  async #capture(budget: Budget): Promise<string> {
    return (await this.#sendOnceActive<{ data: string }>(budget, 'Page.captureScreenshot', { format: 'png' })).data;
  }

  /** The "clip" of Chrome would do it too, but it draws the page again at another scale, where no pixel is exact. */
  async #withoutBars(image: Buffer, { left, signal }: Budget): Promise<Buffer> {
    const look = new Budget('Measuring the page', Math.min(MEASURE_LIMIT_MS, left), { signal });
    try {
      const { visualViewport: { clientWidth, clientHeight, scale } } = await this.#sendOnceActive<{
        visualViewport: { clientWidth: number; clientHeight: number; scale: number };
      }>(look, 'Page.getLayoutMetrics');
      // These are pixels of the screen, unless a script has given the page another size. When it is zoomed in, each
      // one takes several of them.
      if (Math.abs(clientWidth * scale - pngSize(image).width) > 1) return image;
      return await cropPng(image, Math.round(clientHeight * scale));
    } catch {
      signal?.throwIfAborted();
      return image;
    }
  }

  async #sendOnceActive<T>(budget: Budget, method: string, params?: object): Promise<T> {
    for (;;) {
      try {
        return await this.#send<T>(budget, method, params);
      } catch (e) {
        // For a moment, the page being left is no longer active and the next one is not there yet.
        if (!isRefusal(e) || !e.message.includes('Not attached to an active page')) throw e;
      }
      await this.#pause(POLL_MS, budget);
    }
  }

  async #go(url: string, budget: Budget): Promise<{ frameId: string; loaderId?: string; errorText?: string }> {
    try {
      return await this.#send(budget, 'Page.navigate', { url });
    } catch (e) {
      if (!isRefusal(e)) throw e;
      throw cannotLoad(url, e.message);
    }
  }

  /**
   * Loads the page again once it is at the given anchor. Gives the loader of its new document, or nothing when the page
   * was only left, for its address to be loaded like any other.
   */
  async #reload(
    url: string,
    frameId: string,
    frames: Frames,
    budget: Budget,
  ): Promise<string | undefined> {
    const { signal } = budget;
    if ((await this.#mainFrame(budget)).loaderId !== this.#loaded) {
      // It can be the answer to a form, which a reload would send a second time without a word.
      const { loaderId: blank = '' } = await this.#go('about:blank', budget);
      await withTimeout(frames.load(blank), budget.left, budget.step, signal);
      return undefined;
    }
    const limit = Math.min(ANCHOR_LIMIT_MS, budget.left / 2);
    await withTimeout(frames.anchor(url, frameId), limit, budget.step, signal).catch((e: unknown) => {
      // The page may refuse to move there, and no event tells it.
      if (!isTimeout(e)) throw e;
    });
    const reloading = Promise.all([frames.nextDocument(frameId), this.#sendOnceActive(budget, 'Page.reload')]);
    const [loaderId] = await withTimeout(reloading, budget.left, budget.step, signal);
    return loaderId;
  }

  /** To be started before the navigation: its events may come before the reply to Page.navigate, or after. */
  #watchFrames(): Frames {
    const addresses = new Map<string, string>();
    /** The document that each frame has got last. */
    const loaders = new Map<string, string>();
    const events: string[] = [];
    let onEvent = () => {};
    const record = (event: string) => {
      events.push(event);
      onEvent();
    };
    const until = <T>(found: () => T | undefined) => new Promise<T>((resolve, reject) => {
      onEvent = () => {
        const value = found();
        if (value !== undefined) resolve(value);
      };
      onEvent();
      // Sending over a closed connection fails with the reason why it ended.
      this.#client.closed.then(() => this.#client.send('Page.navigate')).catch(reject);
    });
    const unsubscribe = [
      this.#client.on('Page.frameNavigated', ({ frame }) => {
        addresses.set(frame.id, addressOf(frame));
        loaders.set(frame.id, frame.loaderId);
        record(frame.loaderId);
      }),
      this.#client.on('Page.navigatedWithinDocument', ({ frameId, url }) => {
        addresses.set(frameId, url);
        record(`${frameId} ${url}`);
      }),
      this.#client.on('Page.loadEventFired', () => record('load')),
    ];

    return {
      address: (frameId) => addresses.get(frameId),
      load: (loaderId) => until(() => {
        // The page being left may still fire its own load event, before the new one takes its place.
        const start = events.indexOf(loaderId);
        return (start >= 0 && events.includes('load', start)) || undefined;
      }),
      anchor: (url, frameId) => {
        const event = `${frameId} ${URL.canParse(url) ? new URL(url).href : url}`;
        return until(() => events.includes(event) || undefined);
      },
      nextDocument: (frameId) => {
        const last = loaders.get(frameId);
        return until(() => (loaders.get(frameId) === last ? undefined : loaders.get(frameId)));
      },
      stop: () => { for (const off of unsubscribe) off(); },
    };
  }

  async #waitFor(
    condition: string | true,
    budget: Budget,
    what = `Waiting for ${condition === true ? 'window.__cdphone.ready' : excerptOf(condition)}`,
  ): Promise<void> {
    const hook = condition === true;
    budget.step = what;
    for (;;) {
      try {
        if (await this.#evaluate(hook ? READY_HOOK : condition, { awaitPromise: true }, budget, isTruthy)) return;
        budget.step = what;
      } catch (e) {
        // What the expression reads may not exist yet, and the page may still be moving to another address.
        const mayPass = e instanceof ToolError && e.code === 'page_exception' && (!hook || e.retryable);
        if (!mayPass) throw e;
        budget.step = `${what} (${excerptOf(e.message)})`;
      }
      await this.#pause(POLL_MS, budget);
    }
  }

  async #evaluate<T>(
    expression: string,
    options: { awaitPromise: boolean; userGesture?: boolean },
    budget: Budget,
    read: (result: RemoteObject) => T | Promise<T>,
  ): Promise<T> {
    const objectGroup = `cdphone-${++this.#evaluations}`;
    const releaseResult = ({ result }: Evaluation) => {
      if (result.objectId) this.#client.send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => {});
    };
    const { left } = budget;
    // Only for the scripts that need it. In this mode, a promise that fails at once is also reported to the page, as
    // nothing awaits it yet, and what is thrown loses its line when it is not an Error.
    const replMode = declaresNames(expression);
    let reply = this.#client.send<Evaluation>('Runtime.evaluate', {
      ...options,
      expression,
      objectGroup,
      replMode,
      // Without this, a script that never ends would block the page for good, even for a later navigation.
      timeout: left + SCRIPT_STOP_MARGIN_MS,
    }, UNTIL_ANSWERED);
    if (replMode && options.awaitPromise) reply = reply.then((evaluation) => this.#settle(evaluation, objectGroup));
    const evaluation = await withTimeout(reply, left, budget.step, budget.signal).catch((e: unknown) => {
      // The page would keep the object that a slow promise gives in the end.
      reply.then(releaseResult).catch(() => {});
      if (!isRefusal(e)) throw e;
      throw new ToolError('page_exception', `The page did not return a value: ${e.message}`, {
        hint: 'The page probably reloaded or went to another address in the meantime. '
          + 'Run the command again once it has loaded.',
        retryable: true,
      });
    });
    try {
      if (evaluation.exceptionDetails) throw pageException(evaluation.exceptionDetails);
      return await read(evaluation.result);
    } finally {
      releaseResult(evaluation);
    }
  }

  /** Awaits the promise that a script gives in REPL mode, where Chrome leaves it as it is. */
  #settle(evaluation: Evaluation, objectGroup: string): Evaluation | Promise<Evaluation> {
    const { result: { type, objectId }, exceptionDetails } = evaluation;
    if (exceptionDetails || type !== 'object' || !objectId) return evaluation;
    const settled = this.#client.send<Evaluation>('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: ITSELF,
      awaitPromise: true,
      objectGroup,
    }, UNTIL_ANSWERED);
    this.#client.send('Runtime.releaseObject', { objectId }).catch(() => {});
    return settled;
  }

  /** Objects are looked at before they are copied: Chrome copies a DOM node, among others, as {}. */
  async #valueOf(result: RemoteObject, budget: Budget): Promise<unknown> {
    const { type, subtype, className, objectId, unserializableValue } = result;
    if (!objectId) return unserializableValue ?? result.value ?? null;

    const isData = subtype === undefined || subtype === 'array' || subtype === 'typedarray';
    if (type !== 'object' || !isData || className === 'Window') throw notSerializable(result);
    const isTyped = subtype === 'typedarray';
    if (isTyped) budget.hint = `${LESS_DATA} Or allow more time with --timeout.`;
    const { left } = budget;
    const name = `cdphone-${randomUUID()}`;
    const reply = this.#client.send<Evaluation>('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: whenCalled(isTyped ? AS_ARRAY : ITSELF),
      arguments: [{ value: name }],
      awaitPromise: true,
      returnByValue: true,
    }, UNTIL_ANSWERED);
    // A property that never finishes computing would block the page for good, and only Runtime.evaluate has a time
    // limit. Chrome applies it on its own, even once the connection is lost, to all that the expression sets off, here
    // the whole copy. Runtime.terminateExecution would stop whatever runs when it arrives, even a script of the page.
    const over = this.#client.send('Runtime.evaluate', {
      expression: `globalThis['${name}']?.()`,
      timeout: left + SCRIPT_STOP_MARGIN_MS,
    }, UNTIL_ANSWERED);
    // Replies come in order: if that of the copy has not come before this one, Chrome dropped it without a word, as it
    // does above 256 MiB.
    const dropped = over.then(() => { throw tooLarge(budget.step); });
    let copied: Evaluation;
    try {
      copied = await withTimeout(Promise.race([reply, dropped]), left, budget.step, budget.signal);
    } catch (e) {
      throw isRefusal(e) ? notSerializable(result, e.message) : e;
    }
    if (copied.exceptionDetails) {
      // A typed array can be longer than the longest array of JavaScript.
      const isTooLong = isTyped && copied.exceptionDetails.exception?.className === 'RangeError';
      throw isTooLong ? tooLong(result) : pageException(copied.exceptionDetails);
    }
    const [copy] = copied.result.value as [unknown];
    if (!isFaithful(result, copy)) throw notSerializable(result);
    return copy;
  }

  /** Forgets what comes before the page asked for. The answer of Chrome can come before this page, or after. */
  #startAgain(): void {
    const seq = this.#asked === undefined ? undefined : this.#arrivals?.get(this.#asked);
    if (seq === undefined) return;
    this.#arrivals = undefined;
    this.#start = seq;
    while (this.#entries[0] && this.#entries[0].seq <= seq) this.#dropFirst();
  }

  #dropFirst(): void {
    this.#length -= lengthOf(this.#entries.shift()!);
  }

  /** Of what was said before the session, Chrome gives the part of the scripts first, then its own. */
  #sortEntries(): void {
    const start = this.#lastSeq - this.#entries.length;
    this.#entries.sort((a, b) => a.ts - b.ts).forEach((entry, i) => { entry.seq = start + i + 1; });
  }

  #note(
    kind: ConsoleEntry['kind'],
    ts: number,
    text: string,
    { url, lineNumber }: { url?: string; lineNumber?: number } = {},
  ): void {
    // Chrome gives the address of the page with each message, and in each stack.
    const entry: ConsoleEntry = { seq: ++this.#lastSeq, ts, kind, text: kept(text) };
    if (url) entry.url = kept(url);
    if (lineNumber !== undefined) entry.line = lineNumber + 1;
    this.#entries.push(entry);
    this.#length += lengthOf(entry);
    while (this.#entries.length > CONSOLE_LIMIT || this.#length > CONSOLE_LENGTH) this.#dropFirst();
  }

  /** The page cannot free an object that came with a message until this session lets go of it. */
  #release(objects: RemoteObject[]): void {
    if (this.#releasePlanned || !objects.some(({ objectId }) => objectId)) return;
    this.#releasePlanned = true;
    // One call drops the objects of every message received so far, so a burst of messages only needs one.
    setTimeout(() => {
      this.#releasePlanned = false;
      this.#client.send('Runtime.releaseObjectGroup', { objectGroup: 'console' }).catch(() => {});
    }, RELEASE_MS).unref();
  }
}

function addressOf({ url, urlFragment = '' }: Frame): string {
  return url + urlFragment;
}

/** The last of these entries, as many as the console keeps. */
export function latest(entries: ConsoleEntry[]): ConsoleEntry[] {
  let start = entries.length;
  let length = 0;
  while (start > 0 && entries.length - start < CONSOLE_LIMIT) {
    length += lengthOf(entries[start - 1]!);
    if (length > CONSOLE_LENGTH) break;
    start--;
  }
  return entries.slice(start);
}

function lengthOf({ text, url = '' }: ConsoleEntry): number {
  return text.length + url.length;
}

/** What is kept of a text of the page: not more than a console can hold, and no login. */
function kept(text: string): string {
  if (text.length <= TEXT_LENGTH) return withoutLogins(text);
  const beginning = withoutLogins(text.slice(0, TEXT_LENGTH), { isCut: true });
  // A copy, as the beginning of a text otherwise keeps all of it in memory.
  const start = Buffer.from(beginning, 'utf16le').toString('utf16le');
  return `${start}... (cut by cdphone, ${text.length} characters in all)`;
}

export function gestureSteps(g: Gesture): TouchStep[] {
  switch (g.kind) {
    case 'tap':
    case 'hold':
      return [
        { type: 'touchStart', touchPoints: fingers([g.x, g.y]), delayMs: 0 },
        { type: 'touchEnd', touchPoints: [], delayMs: g.kind === 'hold' ? g.ms : 0 },
      ];
    case 'swipe':
      return movement(g.ms, (progress) => fingers([
        between(g.from[0], g.to[0], progress),
        between(g.from[1], g.to[1], progress),
      ]));
    case 'pinch':
      return movement(g.ms, (progress) => {
        const [x, y] = g.center;
        const reach = between(g.startDistance, g.endDistance, progress) / 2;
        return fingers([x - reach, y], [x + reach, y]);
      });
  }
}

function movement(ms: number, at: (progress: number) => TouchStep['touchPoints']): TouchStep[] {
  const steps: TouchStep[] = [{ type: 'touchStart', touchPoints: at(0), delayMs: 0 }];
  let elapsed = 0;
  do {
    const next = Math.min(elapsed + MOVE_MS, ms);
    steps.push({ type: 'touchMove', touchPoints: at(ms > 0 ? next / ms : 1), delayMs: next - elapsed });
    elapsed = next;
  } while (elapsed < ms);
  return [...steps, { type: 'touchEnd', touchPoints: [], delayMs: 0 }];
}

function fingers(...points: [number, number][]): TouchStep['touchPoints'] {
  return points.map(([x, y], id) => ({ x, y, id }));
}

function between(start: number, end: number, progress: number): number {
  return start + (end - start) * progress;
}

function cannotLoad(url: string, reason: string): ToolError {
  // With "http://name:12#34@example.com", the browser looks for the site "name".
  const place = addressForMessage(url, { isWrong: /ERR_(?:NAME|DNS|INTERNET)_/.test(reason) });
  const hint = place.startsWith('...') ? `${hintFor('navigation_failed')} ${ENCODE_LOGIN}` : undefined;
  return new ToolError('navigation_failed', `Cannot load ${place}: ${reason}`, { hint });
}

/** True when Chrome answered with an error, as opposed to a lost connection or a lack of time. */
function isRefusal(e: unknown): e is ToolError {
  return e instanceof ToolError && e.code === 'internal';
}

function isTimeout(e: unknown): boolean {
  return e instanceof ToolError && e.code === 'timeout';
}

function isTruthy({ objectId, unserializableValue, value }: RemoteObject): boolean {
  if (objectId) return true;
  return unserializableValue ? !['NaN', '-0', '0n'].includes(unserializableValue) : Boolean(value);
}

/** Chrome copies what it cannot read, such as a DOMRect, as {}, and a list of nodes as an object full of them. */
function isFaithful({ subtype, className }: RemoteObject, copy: unknown): boolean {
  if (subtype === 'array' || subtype === 'typedarray') return Array.isArray(copy);
  return className === 'Object' || Object.keys(copy as object).length > 0;
}

function notSerializable(result: RemoteObject, cause?: string): ToolError {
  const isBytes = result.subtype === 'arraybuffer' || result.subtype === 'dataview';
  return new ToolError(
    'page_exception',
    `The expression gave ${excerptOf(describe(result))}, which cannot be sent as JSON${cause ? `: ${cause}` : ''}`,
    {
      hint: isBytes
        ? 'Return the bytes as an array: Array.from(new Uint8Array(buffer)). For a DataView, the buffer is view.buffer.'
        : 'Make the expression return JSON-serializable data, for example the properties you need from the object.',
    },
  );
}

function tooLong(result: RemoteObject): ToolError {
  const message = `The expression gave ${excerptOf(describe(result))}, which is too long to copy`;
  return new ToolError('page_exception', message, { hint: LESS_DATA });
}

function pageException(details: ExceptionDetails): ToolError {
  const text = kept(exceptionText(details));
  const { url, lineNumber } = exceptionPlace(details);
  // Not \s, which also stands for a line break: a text full of them would then take minutes.
  const [message = text] = text.split(/\n[ \t]+at /);
  // In REPL mode, nothing tells where a value that is not an Error was thrown.
  const hasPlace = details.stackTrace || details.exception?.subtype === 'error';
  return new ToolError('page_exception', message, {
    details: { text, ...(hasPlace && { line: lineNumber + 1 }), ...(url && { url: withoutLogins(url) }) },
  });
}

/**
 * Whether a script has a "let", a "const" or a "class" outside of any block. Chrome refuses to run it again on the same
 * page, except in REPL mode, for the same reason that two copies of it cannot be in one script.
 */
function declaresNames(script: string): boolean {
  try {
    new Script(script);
  } catch {
    // The page tells what is wrong.
    return false;
  }
  try {
    new Script(`${script}\n;${script}`);
    return false;
  } catch {
    return true;
  }
}

function exceptionText({ text, exception }: ExceptionDetails): string {
  return exception ? `Uncaught ${describe(exception)}` : text;
}

function exceptionPlace(details: ExceptionDetails): { url?: string; lineNumber: number } {
  // For a rejected promise, only the stack gives the right line.
  return topFrame(details.stackTrace) ?? details;
}

function topFrame(stack?: StackTrace): { url: string; lineNumber: number } | undefined {
  return stack?.callFrames[0];
}

function consoleKind(type: string): ConsoleEntry['kind'] {
  switch (type) {
    case 'debug':
    case 'info':
    case 'warning':
    case 'error':
      return type;
    case 'assert':
      return 'error';
    default:
      return 'log';
  }
}

function describe(object: RemoteObject): string {
  const { type, subtype, className, value, unserializableValue, description, preview } = object;
  if (type === 'string') return String(value);
  const isArray = subtype === 'array';
  if (preview && (isArray || subtype === undefined) && type === 'object') {
    const items = preview.properties.map((p) => {
      const text = p.type === 'string' ? JSON.stringify(p.value) : p.value ?? p.type;
      return isArray ? text : `${p.name}: ${text}`;
    });
    if (preview.overflow) items.push('...');
    if (isArray) return `[${items.join(', ')}]`;
    return `${className === 'Object' ? '' : `${description} `}{${items.join(', ')}}`;
  }
  return unserializableValue ?? description ?? (type === 'undefined' ? type : String(value));
}
