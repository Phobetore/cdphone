import type { Adb } from '../adb/adb.js';
import {
  parseAwake, parseDeviceName, parseDevtoolsInodes, parseGlesLine, parseKeyguard, parseProperties, parseVisibleApps,
  quoteForDeviceShell, VISIBLE_APPS, type AdbDevice,
} from '../adb/parse.js';
import { hintFor, ToolError, toToolError, withTimeout } from '../core/errors.js';
import { addressForMessage } from '../core/text.js';
import type { AndroidKey } from '../pages/keys.js';
import { absenceOf } from './app.js';
import {
  browserFor, findInstalled, hasBrowser, hasFirefox, launcherOf, noneInstalled, notOpen,
} from './browsers.js';
import { placeOf } from './names.js';
import { ReversePorts } from './reverse-ports.js';
import { identify, pidOf } from './sockets.js';
import type { DeviceStatus, Driver, ScanResult, TargetDescriptor, TargetHandle } from './types.js';

const STAY_ON = 'global stay_on_while_plugged_in';
// Emulators of the same version all have the same "ro.serialno".
const PHONE_ID = 'secure android_id';
/** Printed after the answer to a command, to tell that the answer is whole. */
const END = 'cdphone-end';
// "dumpsys window" is slow enough to disturb what is being measured on the phone.
const LOCK_CHECK_INTERVAL_MS = 10_000;
const RETRY_DELAY_MS = 10_000;
/** How long nothing has to use a phone before its screen may be off. To wake it takes 140 ms. */
const ALONE_MS = 10_000;
// A browser that Android has frozen in the background accepts connections, and never answers.
const ANSWER_LIMIT_MS = 5000;
/** How long a browser can go unnoticed once it answers, when it has just left a request without an answer. */
export const NOTICE_LIMIT_MS = ANSWER_LIMIT_MS + RETRY_DELAY_MS;
/** How long a scan waits for a phone, before it gives what it already knows of it. */
const LOOK_LIMIT_MS = 2000;
const FIRST_LOOK_LIMIT_MS = 10_000;
/** A phone that is hard at work can leave a command or two without an answer, while its browser is fine. */
const FAILURE_LIMIT = 3;

const KEY_CODES: Record<AndroidKey, string> = {
  back: 'KEYCODE_BACK', 'home-screen': 'KEYCODE_HOME', recents: 'KEYCODE_APP_SWITCH',
};

/** Printed in place of what only counts in front of the other applications. */
const NOT_IN_FRONT = 'cdphone-not-in-front';
const NO_FOCUS = {
  problem: 'did not have the focus, so the key was not pressed',
  hint: 'Run the command again, which brings it to the front. If it shares the screen with another application, touch '
    + 'it first.',
};

interface AndroidOptions {
  adb: Adb;
  /** Ports of this computer that every phone can reach at the same port of its own localhost. */
  reversePorts: number[];
  /** Where the screen setting of each phone is kept while it is changed, by the identifier of the phone in Android. */
  savedSettings?: SavedTexts;
  /** The same for what these phones are called. */
  savedNames?: SavedTexts;
  /** Where the ports that lead to the phones are kept while they are open, by "<serial> <name of the socket>". */
  savedForwards?: SavedPorts;
  /** The same for the ports of the phones that lead to this computer, by "<serial> <port>". */
  savedReverses?: SavedPorts;
  /** A clock in milliseconds. */
  now?: () => number;
}

interface SavedTexts { read(): Promise<Record<string, string>>; write(texts: Record<string, string>): Promise<void> }
interface SavedPorts { read(): Promise<Record<string, number>>; write(ports: Record<string, number>): Promise<void> }

interface Socket {
  readonly name: string;
  readonly inode: string;
  /** The port of this computer that leads to it, or 0. */
  port: number;
  target?: TargetDescriptor;
  retryAt: number;
}

/** The screen setting of one phone, which has two serial numbers when it is connected by USB and over Wi-Fi. */
interface Screen {
  /** The value from before cdphone changed it. */
  original?: string;
  /** Whether the phone may have another value now. */
  isChanged: boolean;
  /** What to call the phone once it is gone. */
  name?: string;
  /** The connections of a phone take turns: one must not read as original the value that the other has just set. */
  turn: Promise<void>;
}

interface Phone {
  readonly serial: string;
  /** Whether the last scan found it plugged in. */
  connected: boolean;
  /** How many times it was lost. */
  losses: number;
  /** What it is called, read once for each connection. Empty when it does not say. */
  name?: string;
  /** Whether Firefox is installed, read once for each connection too. */
  hasFirefox?: boolean;
  /** Whether it has a browser that cdphone can open, once it was seen there. */
  hasBrowser?: boolean;
  /** What to call it in a sentence, even once it is gone: its last name, or else its model or its serial number. */
  label: string;
  /** The activities that bring its applications to the front, by package. */
  readonly launchers: Map<string, string>;
  /** What the last look at it gave, since it was plugged in. Nothing until the first one ends. */
  known?: Outcome;
  /** How many looks have failed since the last good one. */
  failures: number;
  /** The look in progress, which can go on after the scan that began it. */
  look?: Promise<void>;
  readonly sockets: Map<string, Socket>;
  readonly reversePorts: ReversePorts;
  /** The ports that only this phone needs, each with the port of this computer where it leads. */
  readonly ownRoutes: Map<number, number>;
  /** Set when the phone does not respond at all, unless it was ready just before. It is then left alone for a while. */
  silence?: { error: ToolError; retryAt: number };
  /** When a command or a script has used it last. */
  usedAt: number;
  /** While its screen is being turned on. */
  waking?: Promise<void>;
  /** The last check that has succeeded. */
  lockCheck?: { at: number; isLocked: boolean };
  screen?: Screen;
  staysOn: boolean;
  stayOnRetryAt: number;
  stayOnProblem?: string;
}

type Outcome = Pick<DeviceStatus, 'state' | 'hint' | 'error'> & { targets?: TargetDescriptor[] };

export function createAndroidDriver(opts: AndroidOptions): Driver {
  return new AndroidDriver(opts);
}

/** What the phones got back, by their names, and what is still to be given back to each of the others. */
export interface GivenBack { restored: string[]; problems: ToolError[] }

/** Gives the phones back what a service that was killed has changed there. */
export function giveBackPhones(opts: Omit<AndroidOptions, 'reversePorts'>): Promise<GivenBack> {
  return new AndroidDriver({ ...opts, reversePorts: [] }).giveBack();
}

class AndroidDriver implements Driver {
  readonly name = 'android';
  readonly #adb: Adb;
  readonly #now: () => number;
  readonly #phones = new Map<string, Phone>();
  /** By the identifier of the phone in Android. */
  readonly #screens = new Map<string, Screen>();
  /** The ports that every phone needs, each with the port of this computer where it leads. */
  readonly #routes: Map<number, number>;
  #writing: Promise<void> = Promise.resolve();
  #writingNames: Promise<void> = Promise.resolve();
  #savingForwards: Promise<void> = Promise.resolve();
  #savingReverses: Promise<void> = Promise.resolve();
  #scan: Promise<ScanResult> | undefined;
  #stopped = false;

  constructor(private readonly opts: AndroidOptions) {
    this.#adb = opts.adb;
    this.#routes = new Map(opts.reversePorts.map((port) => [port, port]));
    this.#now = opts.now ?? (() => performance.now());
  }

  async start(): Promise<void> {
    // What is left here comes from a service that was killed: the phone then still has the value set by cdphone.
    const saved = await this.opts.savedSettings?.read() ?? {};
    const names = await this.opts.savedNames?.read() ?? {};
    for (const [id, value] of Object.entries(saved)) {
      if (!isSetting(value)) continue;
      this.#screens.set(id, { original: value, isChanged: true, name: names[id], turn: Promise.resolve() });
    }
    // The ports open on the phones can only be closed once their phone answers.
    for (const [key, hostPort] of Object.entries(await this.opts.savedReverses?.read() ?? {})) {
      const [, serial, port] = /^(.+) (\d+)$/.exec(key) ?? [];
      if (serial) this.#phoneOf(serial).reversePorts.addLeftover(Number(port), hostPort);
    }
    await this.#closeLeftovers().catch(() => {});
  }

  /** The ports of a service that was killed stay open, and each of them leads to the browser of a phone. */
  async #closeLeftovers(): Promise<void> {
    const saved = Object.entries(await this.opts.savedForwards?.read() ?? {});
    if (saved.length === 0) return;
    const open = await this.#adb.listForwards();
    await Promise.all(saved.map(async ([key, port]) => {
      const [, serial = '', name = ''] = /^(.*) (\S+)$/.exec(key) ?? [];
      // Another tool may have taken this port since.
      if (open.includes(`${serial} tcp:${port} localabstract:${name}`)) await this.#adb.removeForward(serial, port);
    }));
  }

  async giveBack(): Promise<GivenBack> {
    await this.start();
    const changed = [...this.#screens.values()];
    let cause: ToolError | undefined;
    try {
      const ready = (await this.#adb.devices()).filter(({ state }) => state === 'device');
      await Promise.allSettled(ready.map(async (device) => {
        const phone = this.#phoneOf(device.serial);
        phone.screen = await this.#screenOf(device.serial);
        phone.label = phone.screen.name ??= labelOf(device);
      }));
    } catch (e) {
      cause = toToolError(e);
    }
    const problems = await this.#release(cause);
    return { restored: changed.filter(({ original }) => original === undefined).map(({ name }) => name!), problems };
  }

  async scan(): Promise<ScanResult> {
    if (this.#stopped) return { devices: [], targets: [] };
    this.#scan ??= this.#scanAll().finally(() => { this.#scan = undefined; });
    return this.#scan;
  }

  async acquire(id: string): Promise<TargetHandle> {
    const { phone, target } = this.#find(id);
    const { serial } = phone;
    const deviceName = this.#nameOf(phone);
    const shell = (command: string) => this.#adb.shell(serial, command);
    const { package: app } = target.browser;
    return {
      descriptor: target,
      deviceName,
      cdpBase: async () => {
        const { phone, socket } = this.#find(id);
        return this.#openPort(phone, socket);
      },
      wake: (isForced) => this.#wake(phone, isForced),
      pressKey: async (key) => {
        const press = `input keyevent ${KEY_CODES[key]}`;
        // The other keys leave the application in front, whichever it is.
        const output = await shell(key === 'back' && app !== undefined ? onlyInFront(app, press) : press);
        if (output.includes(NOT_IN_FRONT)) throw absenceOf({ descriptor: target, deviceName }, NO_FOCUS);
      },
      isLocked: async () => {
        const answer = await readWindow(this.#adb, serial, deviceName);
        return parseKeyguard(answer) === true || parseAwake(answer) === false;
      },
      reverse: async (port, hostPort) => {
        const { phone } = this.#find(id);
        const outcomes = await phone.reversePorts.open(new Map([[port, hostPort]]), { insist: true });
        // Nothing is opened any more once the driver stops.
        const outcome = outcomes.get(port) ?? hostPort;
        if (outcome instanceof ToolError) throw outcome;
        phone.ownRoutes.set(port, hostPort);
        return outcome;
      },
      ...(app !== undefined && {
        bringToFront: () => this.#bringToFront(id, app),
        isInFront: async () => (await readVisibleApps(this.#adb, serial))?.includes(app),
      }),
      openUrl: async (url) => {
        const what = `-a android.intent.action.VIEW -d ${quoteForDeviceShell(url)}${app ? ` -p ${app}` : ''}`;
        const problem = await this.#startActivity(serial, what);
        if (!problem) return;
        const place = placeOf({ descriptor: target, deviceName });
        throw new ToolError('navigation_failed', `${place} did not open ${addressForMessage(url)}: ${problem}`);
      },
      deviceInfo: () => this.#deviceInfo(serial),
      screenCapture: () => this.#adb.screencap(serial),
    };
  }

  async openBrowser(serial: string, slug?: string): Promise<{ id: string; name: string }> {
    const phone = this.#phones.get(serial);
    if (!phone?.connected) throw unplugged(serial, phone?.label);
    const wanted = slug === undefined ? undefined : browserFor(slug);
    const { label } = phone;
    const found = await findInstalled(this.#adb, serial, wanted);
    if (!found) throw noneInstalled(label, wanted);
    const { browser, activity } = found;
    // Some phones refuse it, and their screen may well be on.
    await this.#wake(phone, true).catch(() => {});
    const problem = await this.#startActivity(serial, `-W -n ${quoteForDeviceShell(activity)}`).catch((e: unknown) => {
      // It is only slow to be displayed.
      if (toToolError(e).code !== 'timeout') throw e;
    });
    if (problem) {
      throw new ToolError('browser_not_running', `${browser.name} did not open on ${label}: ${problem}`, {
        hint: 'Open it by hand on the phone, then run the command again.',
      });
    }
    // One that Android had frozen in the background can answer by now.
    for (const socket of phone.sockets.values()) socket.retryAt = -Infinity;
    return { id: `${serial}:${browser.slug}`, name: browser.name };
  }

  /** One clock for all that uses the phone: the commands, the scripts, and each of its browsers. */
  async #wake(phone: Phone, isForced = false): Promise<void> {
    const now = this.#now();
    const wasAlone = now - phone.usedAt > ALONE_MS;
    phone.usedAt = now;
    if (wasAlone || isForced) {
      const waking = this.#adb.shell(phone.serial, 'input keyevent KEYCODE_WAKEUP').then(() => {});
      phone.waking = waking;
      const forget = () => { if (phone.waking === waking) phone.waking = undefined; };
      waking.then(forget, forget);
    }
    await phone.waking;
  }

  /** Brings the task of an application to the front as it is, without opening anything in it. */
  async #bringToFront(id: string, app: string): Promise<void> {
    const { phone } = this.#find(id);
    const { serial, launchers } = phone;
    const activity = launchers.get(app) ?? await launcherOf(this.#adb, serial, app);
    if (activity === undefined) throw new Error(`${app} has no icon to open it with`);
    launchers.set(app, activity);
    const what = '-a android.intent.action.MAIN -c android.intent.category.LAUNCHER';
    // The user may have just turned the screen off, which also hides the application.
    const [problem] = await Promise.all([
      this.#startActivity(serial, `${what} -n ${quoteForDeviceShell(activity)}`),
      this.#wake(phone, true).catch(() => {}),
    ]);
    if (problem) throw new Error(problem);
  }

  /** Gives the reason of Android when it refuses. */
  async #startActivity(serial: string, what: string): Promise<string | undefined> {
    // Depending on the version of Android, a failure is an exit code or only a message on the error output.
    const output = await this.#adb.shell(serial, `am start ${what} 2>&1 || true`);
    return /^(?:Error|Exception|java\.).*$/m.exec(output)?.[0];
  }

  async reverse(port: number, hostPort = port): Promise<void> {
    this.#routes.set(port, hostPort);
    const phones = [...this.#phones.values()].filter(({ connected }) => connected);
    // The next look at the phone tries again, and tells what goes wrong.
    await Promise.allSettled(phones.map(({ reversePorts }) => reversePorts.open(new Map([[port, hostPort]]))));
  }

  async stop(): Promise<void> {
    const problems = await this.#release();
    const [first] = problems;
    if (!first) return;
    const hints = new Set(problems.map(({ hint }) => hint));
    throw new ToolError(first.code, problems.map(({ message }) => message).join('\n'), { hint: [...hints].join(' ') });
  }

  /** Gives what to say of each phone that is still changed. "cause" is what has kept all of them from being reached. */
  async #release(cause?: ToolError): Promise<ToolError[]> {
    this.#stopped = true;
    await this.#scan?.catch(() => {});
    const phones = [...this.#phones.values()];
    // A look in progress can still change the setting of its phone.
    await Promise.all(phones.map(({ look }) => look));
    const [problems] = await Promise.all([this.#restoreScreens(phones), this.#closePorts(phones)]);
    await Promise.all([this.#saveForwards(), this.#savingReverses]);
    this.#phones.clear();
    // Those that a service from before has changed, and that were not seen since.
    const absent = [...this.#screens.values()].filter((screen) => (
      screen.original !== undefined && !phones.some((phone) => phone.screen === screen)
    ));
    return [...problems, ...absent.map(({ name = 'that was changed' }) => keepsItsScreenOn(name, cause, cause?.hint))];
  }

  async #scanAll(): Promise<ScanResult> {
    const listed = await this.#adb.devices();
    const ready = listed.filter(({ state }) => state === 'device').map((device) => {
      const phone = this.#phoneOf(device.serial);
      if (phone.label === phone.serial) phone.label = labelOf(device);
      return phone;
    });
    for (const phone of this.#phones.values()) {
      if (ready.includes(phone)) phone.connected = true;
      else disconnect(phone);
    }
    await this.#lookAt(ready);
    const results = listed.map((device) => {
      const phone = this.#phones.get(device.serial);
      const { targets = [], ...outcome } = phone && device.state === 'device'
        ? phone.known ?? failed(notAnswering(this.#nameOf(phone)))
        : notReady(device.state);
      const label = labelOf(device, phone?.name);
      const status: DeviceStatus = {
        serial: device.serial, label, driver: 'android', ...outcome,
        ...(phone?.hasFirefox && { otherBrowsers: ['Firefox'] }),
      };
      return { status, targets };
    });
    return { devices: results.map(({ status }) => status), targets: results.flatMap(({ targets }) => targets) };
  }

  #phoneOf(serial: string): Phone {
    const phone = this.#phones.get(serial) ?? newPhone(serial, new ReversePorts({
      adb: this.#adb,
      serial,
      isForAll: (port) => this.#routes.has(port),
      now: this.#now,
      save: () => this.#saveReverses(),
    }));
    this.#phones.set(serial, phone);
    return phone;
  }

  /** What to call a phone in a sentence. Two phones can have the same name. */
  #nameOf({ serial, label }: Phone): string {
    const isShared = [...this.#phones.values()].some((other) => other.serial !== serial && other.label === label);
    return isShared && label !== serial ? `${label} (${serial})` : label;
  }

  /** Updates what is known of these phones. A phone that is slow to answer goes on being looked at afterwards. */
  async #lookAt(phones: Phone[]): Promise<void> {
    const looks = phones.map((phone) => (
      phone.look ??= this.#look(phone).finally(() => { phone.look = undefined; })
    ));
    await withTimeout(Promise.all(looks), LOOK_LIMIT_MS, 'The look').catch(() => {});
    // The first look takes longer. As long as no phone can be used yet, waiting for one does not delay another.
    if (looks.length > 0 && !phones.some(({ known }) => known)) {
      await withTimeout(Promise.race(looks), FIRST_LOOK_LIMIT_MS, 'The first look').catch(() => {});
    }
  }

  /** Never rejects: a failure is what is then known of the phone. */
  async #look(phone: Phone): Promise<void> {
    const { losses } = phone;
    let outcome: Outcome;
    let failures = 0;
    try {
      outcome = await this.#stateOf(phone);
    } catch (e) {
      outcome = failed(toToolError(e));
      failures = phone.failures + 1;
    }
    // If a scan found the phone unplugged in the meantime, what was read no longer holds.
    const isCurrent = phone.losses === losses;
    const { known } = phone;
    if (!isCurrent || outcome.state === 'offline') forget(phone);
    if (!isCurrent) return;
    phone.failures = failures;
    // Without its targets, every script and command that uses the phone is cut off. What adb itself says of the phone
    // is another state, and counts at once.
    const isPassing = outcome.state === 'unavailable' && known?.state === 'ready' && failures < FAILURE_LIMIT;
    phone.known = isPassing
      ? { ...known, hint: `The last look at the phone has failed, and cdphone tries again: ${outcome.error?.message}` }
      : outcome;
  }

  async #stateOf(phone: Phone): Promise<Outcome> {
    const portProblems = await this.#openReversePorts(phone);
    await allDone([this.#keepScreenOn(phone), this.#readName(phone), this.#lookForFirefox(phone)]);
    await this.#noteName(phone);

    if (await this.#isLocked(phone)) {
      const next = phone.stayOnProblem ?? 'Its screen then stays on while it is plugged in.';
      return { state: 'locked', hint: `Unlock the phone once, then wait 10 seconds. ${next}` };
    }
    const targets = await this.#findTargets(phone);
    if (targets.length === 0) {
      if (phone.sockets.size > 0) return { state: 'no_browser', hint: silentBrowserHint('the phone') };
      if (await this.#canOpenBrowser(phone)) return { state: 'no_browser', hint: hintFor('browser_not_running') };
      const error = noneInstalled(this.#nameOf(phone));
      return { state: 'no_browser', hint: error.hint, error: error.toBody() };
    }
    const hint = [phone.stayOnProblem, ...portProblems].filter((problem) => problem !== undefined).join(' ');
    return { state: 'ready', targets, ...(hint && { hint }) };
  }

  async #keepScreenOn(phone: Phone): Promise<void> {
    if (phone.staysOn || this.#now() < phone.stayOnRetryAt) return;
    try {
      phone.screen ??= await this.#screenOf(phone.serial);
      await this.#changeSetting(phone.serial, phone.screen);
      phone.staysOn = true;
      phone.stayOnProblem = undefined;
    } catch (e) {
      const { message } = rethrowIfUnreachable(e);
      phone.stayOnRetryAt = this.#now() + RETRY_DELAY_MS;
      phone.stayOnProblem = `The screen of the phone may turn off: ${message}`;
    }
  }

  async #readName(phone: Phone): Promise<void> {
    if (phone.name !== undefined) return;
    try {
      phone.name = await readName(this.#adb, phone.serial) ?? '';
      phone.label = phone.name || phone.label;
    } catch (e) {
      rethrowIfUnreachable(e);
      phone.name = '';
    }
  }

  /** For whoever has to plug it in again, once the service that has changed its setting is gone. */
  async #noteName({ screen, label }: Phone): Promise<void> {
    if (!screen || screen.name === label) return;
    screen.name = label;
    await this.#writeNames();
  }

  async #lookForFirefox(phone: Phone): Promise<void> {
    if (phone.hasFirefox !== undefined) return;
    phone.hasFirefox = await hasFirefox(this.#adb, phone.serial).catch((e: unknown) => {
      rethrowIfUnreachable(e);
      return false;
    });
  }

  /** A phone that has none is asked again, as the user can install one at any time. */
  async #canOpenBrowser(phone: Phone): Promise<boolean> {
    phone.hasBrowser ||= await hasBrowser(this.#adb, phone.serial).catch((e: unknown) => {
      rethrowIfUnreachable(e);
      return true;
    });
    return phone.hasBrowser;
  }

  async #screenOf(serial: string): Promise<Screen> {
    const answer = await this.#readSetting(serial, PHONE_ID, (value) => /^\w+$/.test(value));
    const id = answer === 'null' ? serial : answer;
    const screen = this.#screens.get(id) ?? { isChanged: false, turn: Promise.resolve() };
    this.#screens.set(id, screen);
    return screen;
  }

  #changeSetting(serial: string, screen: Screen): Promise<void> {
    screen.turn = screen.turn.catch(() => {}).then(async () => {
      if (screen.original === undefined) await this.#saveOriginal(serial, screen);
      screen.isChanged = true;
      try {
        await this.#adb.shell(serial, 'svc power stayon usb');
      } catch (e) {
        // A phone that refuses normally keeps its own value, and then has nothing to get back.
        if (toToolError(e).code === 'internal') {
          const value = await this.#readSetting(serial, STAY_ON, isSetting).catch(() => undefined);
          screen.isChanged = value !== screen.original;
        }
        throw e;
      }
    });
    return screen.turn;
  }

  // Saved before the setting is changed: if cdphone is killed, the next start still knows the value to restore.
  async #saveOriginal(serial: string, screen: Screen): Promise<void> {
    screen.original = await this.#readSetting(serial, STAY_ON, isSetting);
    try {
      await this.#writeOriginals();
    } catch (e) {
      screen.original = undefined;
      throw e;
    }
  }

  async #readSetting(serial: string, name: string, isValid: (value: string) => boolean): Promise<string> {
    const value = (await this.#adb.shell(serial, `settings get ${name}`)).trim();
    if (!isValid(value)) throw new Error(`"settings get ${name}" answered "${value}"`);
    return value;
  }

  // One write at a time, so that the last one holds every phone.
  #writeOriginals(): Promise<void> {
    this.#writing = this.#writing.catch(() => {}).then(() => {
      const originals: Record<string, string> = {};
      for (const [id, { original }] of this.#screens) if (original !== undefined) originals[id] = original;
      return this.opts.savedSettings?.write(originals);
    });
    return this.#writing;
  }

  /** What to call the phones whose setting is changed. They get it back even if this fails. */
  #writeNames(): Promise<void> {
    this.#writingNames = this.#writingNames.then(() => {
      const changed = [...this.#screens].filter(([, { original }]) => original !== undefined);
      return this.opts.savedNames?.write(Object.fromEntries(changed.flatMap(([id, { name }]) => (
        name === undefined ? [] : [[id, name]]
      ))));
    }).catch(() => {});
    return this.#writingNames;
  }

  /** Gives what to say of the ports that the phone refuses. */
  async #openReversePorts(phone: Phone): Promise<string[]> {
    const { silence, known, reversePorts, ownRoutes } = phone;
    if (silence && this.#now() < silence.retryAt) throw silence.error;
    try {
      const outcomes = await reversePorts.open(new Map([...this.#routes, ...ownRoutes]));
      phone.silence = undefined;
      return [...outcomes.values()].filter((outcome) => outcome instanceof ToolError)
        .map(({ message, hint }) => `${message}. ${hint}`);
    } catch (e) {
      const error = toToolError(e);
      // adb does this without any program of the phone: the phone does not respond at all. But one command without an
      // answer does not tell it of a phone which was ready.
      if (error.code === 'timeout' && known?.state !== 'ready') {
        phone.silence = { error, retryAt: this.#now() + RETRY_DELAY_MS };
      }
      throw error;
    }
  }

  async #isLocked(phone: Phone): Promise<boolean> {
    const now = this.#now();
    if (!phone.lockCheck || now >= phone.lockCheck.at + LOCK_CHECK_INTERVAL_MS) {
      phone.lockCheck = undefined;
      phone.lockCheck = { at: now, isLocked: await this.#readLock(phone) };
    }
    return phone.lockCheck.isLocked;
  }

  async #readLock(phone: Phone): Promise<boolean> {
    try {
      return parseKeyguard(await readWindow(this.#adb, phone.serial, this.#nameOf(phone))) === true;
    } catch (e) {
      const { code, message, hint } = toToolError(e);
      throw new ToolError(code, message, {
        hint: `Wait a few seconds: cdphone then checks again whether the phone is locked. If this goes on: ${hint}`,
        retryable: true,
      });
    }
  }

  async #findTargets(phone: Phone): Promise<TargetDescriptor[]> {
    const { serial, sockets } = phone;
    const inodes = await readSockets(this.#adb, serial, this.#nameOf(phone));
    const closed = [...sockets.values()].filter(({ name, inode }) => inodes.get(name) !== inode);
    for (const { name } of closed) sockets.delete(name);
    await Promise.all(closed.map((socket) => this.#closePort(phone, socket).catch(() => {})));
    if (closed.length > 0) await this.#saveForwards();

    for (const [name, inode] of inodes) {
      if (!sockets.has(name)) sockets.set(name, { name, inode, port: 0, retryAt: -Infinity });
    }
    await allDone([...sockets.values()].map((socket) => this.#identify(phone, socket)));
    return [...sockets.values()].flatMap(({ target }) => target ?? []);
  }

  async #identify(phone: Phone, socket: Socket): Promise<void> {
    if (socket.target || this.#now() < socket.retryAt) return;
    try {
      const base = await this.#openPort(phone, socket);
      const target = await identify(this.#adb, phone.serial, socket.name, base, ANSWER_LIMIT_MS);
      // Two processes of one application can each have a socket.
      const isTaken = [...phone.sockets.values()].some((other) => other.target?.id === target.id);
      socket.target = isTaken ? { ...target, id: `${target.id}:${pidOf(socket.name) ?? socket.name}` } : target;
    } catch (e) {
      rethrowIfUnreachable(e);
      socket.retryAt = this.#now() + RETRY_DELAY_MS;
    }
  }

  /** Works on a port already open too: adb may have dropped it since, with the connection to the phone. */
  async #openPort({ serial }: Phone, socket: Socket): Promise<string> {
    const { port } = socket;
    try {
      socket.port = await this.#adb.forward(serial, socket.port, socket.name);
    } catch (e) {
      if (socket.port === 0 || toToolError(e).code !== 'port_in_use') throw e;
      socket.port = await this.#adb.forward(serial, 0, socket.name);
    }
    if (socket.port !== port) await this.#saveForwards();
    return `http://127.0.0.1:${socket.port}`;
  }

  async #closePort({ serial }: Phone, socket: Socket): Promise<void> {
    if (socket.port === 0) return;
    await this.#adb.removeForward(serial, socket.port);
    socket.port = 0;
  }

  /** One write at a time, so that the last one holds every port. The phones can be used even if it fails. */
  #saveForwards(): Promise<void> {
    this.#savingForwards = this.#savingForwards.then(async () => {
      const ports: Record<string, number> = {};
      for (const { serial, sockets } of this.#phones.values()) {
        for (const { name, port } of sockets.values()) if (port !== 0) ports[`${serial} ${name}`] = port;
      }
      await this.opts.savedForwards?.write(ports);
    }).catch(() => {});
    return this.#savingForwards;
  }

  /** The same for the ports of the phones. */
  #saveReverses(): Promise<void> {
    this.#savingReverses = this.#savingReverses.then(async () => {
      const ports: Record<string, number> = {};
      for (const { serial, reversePorts } of this.#phones.values()) {
        for (const [port, hostPort] of reversePorts.opened) ports[`${serial} ${port}`] = hostPort;
      }
      await this.opts.savedReverses?.write(ports);
    }).catch(() => {});
    return this.#savingReverses;
  }

  #find(id: string): { phone: Phone; socket: Socket; target: TargetDescriptor } {
    for (const phone of this.#phones.values()) {
      const { serial, connected, known } = phone;
      if (!id.startsWith(`${serial}:`)) continue;
      const name = this.#nameOf(phone);
      if (!connected || known?.state === 'offline') throw unplugged(serial, name, known?.hint);
      if (!known) throw notAnswering(name);
      const { state, hint, error } = known;
      if (state === 'unauthorized') {
        throw new ToolError('device_unauthorized', `The phone ${name} has not authorized this computer`, { hint });
      }
      if (state === 'locked') throw new ToolError('device_locked', `The phone ${name} is locked`, { hint });
      for (const socket of phone.sockets.values()) {
        if (socket.target?.id === id) return { phone, socket, target: socket.target };
      }
      // Last, because a browser found by an earlier look can still answer.
      if (error) throw new ToolError(error.code, error.message, error);
      throw notOpen(serial, id.slice(serial.length + 1), name);
    }
    throw new ToolError('target_not_found', `There is no target ${id}`);
  }

  async #deviceInfo(serial: string): Promise<Record<string, unknown>> {
    const [getprop, surfaceFlinger, density, size] = await Promise.all(
      ['getprop', 'dumpsys SurfaceFlinger', 'wm density', 'wm size'].map((command) => this.#adb.shell(serial, command)),
    ) as [string, string, string, string];
    const properties = parseProperties(getprop);
    return {
      name: parseDeviceName(properties),
      manufacturer: properties.get('ro.product.manufacturer'),
      model: properties.get('ro.product.model'),
      androidVersion: properties.get('ro.build.version.release'),
      sdk: Number(properties.get('ro.build.version.sdk')),
      // The first one exists since Android 12.
      soc: properties.get('ro.soc.model') || properties.get('ro.board.platform'),
      hardware: properties.get('ro.hardware'),
      gles: parseGlesLine(surfaceFlinger),
      // A value changed by the user comes on a second line, after the physical one.
      density: Number(/(\d+)\s*$/.exec(density)?.[1]),
      size: /(\d+x\d+)\s*$/.exec(size)?.[1],
    };
  }

  /** Returns the problems met, once every phone has been tried. */
  async #restoreScreens(phones: Phone[]): Promise<ToolError[]> {
    const screens = new Map<Screen, string[]>();
    for (const { screen, serial } of phones) if (screen) screens.set(screen, [...screens.get(screen) ?? [], serial]);
    const results = await Promise.allSettled(
      [...screens].map(([screen, serials]) => this.#restoreScreen(screen, serials)),
    );
    return results.flatMap((result) => (result.status === 'rejected' ? toToolError(result.reason) : []));
  }

  // A phone that keeps the value set by cdphone also keeps its saved one, for the next time it is plugged in.
  async #restoreScreen(screen: Screen, serials: string[]): Promise<void> {
    const { original, isChanged } = screen;
    if (original === undefined) return;
    if (isChanged) {
      const command = original === 'null' ? `settings delete ${STAY_ON}` : `settings put ${STAY_ON} ${original}`;
      const problem = await this.#shellOnAny(serials, command);
      if (problem) {
        const names = serials.map((serial) => this.#nameOf(this.#phoneOf(serial)));
        throw keepsItsScreenOn(names.join(', '), problem);
      }
    }
    screen.original = undefined;
    await this.#writeOriginals();
    await this.#writeNames();
  }

  /** Tries the connections of a phone until the command succeeds on one. Returns the last problem if none works. */
  async #shellOnAny(serials: string[], command: string): Promise<ToolError | undefined> {
    let problem: ToolError | undefined;
    for (const serial of serials) {
      try {
        await this.#adb.shell(serial, command);
        return undefined;
      } catch (e) {
        problem = toToolError(e);
      }
    }
    return problem;
  }

  // Failures do not matter here: adb drops what is left of these ports when the phone is unplugged.
  async #closePorts(phones: Phone[]): Promise<void> {
    await Promise.allSettled(phones.flatMap((phone) => [
      phone.reversePorts.close(),
      ...[...phone.sockets.values()].map((socket) => this.#closePort(phone, socket)),
    ]));
  }
}

/** What this phone is called, if it says so. */
export async function readName(adb: Adb, serial: string): Promise<string | undefined> {
  return parseDeviceName(parseProperties(await adb.shell(serial, 'getprop')));
}

/** What to call a phone, given the name that it gives itself, if any. adb only knows the model of one that is ready. */
export function labelOf({ serial, model }: AdbDevice, name?: string): string {
  // adb replaces every space of the model with an underscore.
  return name || (model?.replaceAll('_', ' ') ?? serial);
}

/** The answer of "dumpsys window", for parseKeyguard and parseAwake. "name" is what an error calls the phone. */
export async function readWindow(adb: Adb, serial: string, name: string): Promise<string> {
  // Without its last word, the answer was cut short by the loss of the phone, which adb does not report. It is
  // empty while the phone is starting, and incomplete when dumpsys itself gives up, on a phone that is only busy.
  const answer = (await adb.shell(serial, `dumpsys window && echo ${END}`)).trim();
  if (!answer.endsWith(END) || answer === END || answer.includes(' DUMP TIMEOUT ')) {
    throw new ToolError('timeout', `The phone ${name} did not say whether it is locked`, {
      hint: hintFor('device_offline'),
      retryable: true,
    });
  }
  return answer;
}

/** The packages of the applications that can be seen on the phone, or undefined when it does not say. */
async function readVisibleApps(adb: Adb, serial: string): Promise<string[] | undefined> {
  try {
    return parseVisibleApps(await adb.shell(serial, `dumpsys activity activities | grep -E '${VISIBLE_APPS}'`));
  } catch (e) {
    // "grep" fails when it finds nothing.
    if (toToolError(e).code === 'internal') return undefined;
    throw e;
  }
}

/**
 * A command that the phone only runs while this application has the focus, or when it does not say which one has it.
 * All in one line: between two commands, the user could go to another application.
 */
export function onlyInFront(app: string, command: string): string {
  return `seen=$(dumpsys activity activities | grep -E '${VISIBLE_APPS}'); `
    + `case "$seen" in *' ${app}/'*|'') ${command};; *) echo ${NOT_IN_FRONT};; esac`;
}

/** The DevTools sockets open on the phone: their inodes, by name. "name" is what an error calls the phone. */
export async function readSockets(adb: Adb, serial: string, name: string): Promise<Map<string, string>> {
  const table = await adb.shell(serial, 'cat /proc/net/unix');
  // This file is never empty, but a command cut short by the loss of the phone can end without an error.
  if (!table.trim()) throw unplugged(serial, name);
  return parseDevtoolsInodes(table);
}

/** What to do about a browser whose socket is open on this phone, and that gives no answer there. */
export function silentBrowserHint(phone: string): string {
  return `A browser is open on ${phone}, but does not answer. Bring it to the front, then wait 10 seconds.`;
}

function newPhone(serial: string, reversePorts: ReversePorts): Phone {
  return {
    serial,
    label: serial,
    connected: false,
    losses: 0,
    failures: 0,
    launchers: new Map(),
    sockets: new Map(),
    reversePorts,
    ownRoutes: new Map(),
    usedAt: -Infinity,
    staysOn: false,
    stayOnRetryAt: -Infinity,
  };
}

function disconnect(phone: Phone): void {
  phone.connected = false;
  phone.losses++;
  phone.usedAt = -Infinity;
  // Two emulators can have the same serial number, one after the other.
  phone.name = undefined;
  phone.hasFirefox = undefined;
  phone.hasBrowser = undefined;
  phone.launchers.clear();
  phone.reversePorts.forget();
  forget(phone);
}

/** Forgets what a new connection can change. The ports stay known, so that they are asked for again. */
function forget(phone: Phone): void {
  phone.known = undefined;
  phone.silence = undefined;
  phone.reversePorts.forgetRefusals();
  for (const socket of phone.sockets.values()) {
    socket.target = undefined;
    socket.retryAt = -Infinity;
  }
}

/** What to say of a phone that has not got its setting back. "remedy" is what to do before it can be reached. */
function keepsItsScreenOn(
  name: string,
  { code, message }: ToolError = new ToolError(
    'device_offline', 'it is not connected, or has not accepted this computer',
  ),
  remedy?: string,
): ToolError {
  const consequence = `The phone ${name} may keep its screen on while it is plugged in`;
  const retry = remedy === undefined ? 'Plug the phone in, then run "cdphone down" again.'
    : `${remedy} Then plug the phone in, and run "cdphone down" again.`;
  return new ToolError(code, `${consequence}. Its setting was not restored: ${message}`, {
    hint: `${retry} If this fails again, change "Stay awake" in the developer options of the phone.`,
  });
}

function unplugged(serial: string, name = serial, hint?: string): ToolError {
  const message = `The phone ${name} is no longer connected`;
  return new ToolError('device_offline', message, { hint, retryable: true, target: serial });
}

function notAnswering(name: string): ToolError {
  return new ToolError('timeout', `The phone ${name} has not answered yet`, {
    hint: 'Wait a few seconds, then run the command again. If this goes on, unplug the phone and plug it back in.',
    retryable: true,
  });
}

function failed(error: ToolError): Outcome {
  const { code, hint } = error;
  if (code === 'device_unauthorized') return { state: 'unauthorized', hint };
  if (code === 'device_offline') return { state: 'offline', hint };
  return { state: 'unavailable', hint, error: error.toBody() };
}

/** What a state given by adb, other than "device", means for the user. */
export function notReady(state: string): Outcome {
  switch (state) {
    case 'unauthorized':
      return { state, hint: hintFor('device_unauthorized') };
    case 'no permissions':
      return {
        state: 'unauthorized',
        hint: 'This user may not open the USB device of the phone. Install the udev rules for Android, on Debian and '
          + 'Ubuntu with "sudo apt install android-sdk-platform-tools-common", then plug the phone in again.',
      };
    case 'offline':
      return { state, hint: hintFor('device_offline') };
    case 'authorizing':
    case 'connecting':
      return {
        state: 'offline',
        hint: 'The phone is still connecting. Accept the USB debugging request if it shows one, then try again.',
      };
    default:
      return {
        state: 'offline',
        hint: `adb gives the state of the phone as "${state}". Restart the phone normally, then plug it in again.`,
      };
  }
}

/** The values of stay_on_while_plugged_in are numbers, or "null" when it was never set. */
function isSetting(value: string): boolean {
  return /^(?:\d+|null)$/.test(value);
}

/** Like Promise.all, but when one fails, waits for the others too: nothing goes on once a scan has ended. */
async function allDone<T>(promises: Promise<T>[]): Promise<T[]> {
  await Promise.allSettled(promises);
  return Promise.all(promises);
}

/** For a step that the phone can do without, unless the phone itself is out of reach. */
function rethrowIfUnreachable(e: unknown): ToolError {
  const error = toToolError(e);
  if (error.code === 'device_offline' || error.code === 'device_unauthorized') throw error;
  return error;
}
