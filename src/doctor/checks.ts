import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { withoutAdb, type Adb } from '../adb/adb.js';
import { parseKeyguard, type AdbDevice } from '../adb/parse.js';
import { Budget } from '../core/budget.js';
import type { Config } from '../core/config.js';
import { exitCodeFor, hintFor, ToolError, toToolError, withTimeout, type ErrorCode } from '../core/errors.js';
import { answeringHosts, connectedPorts } from '../core/ports.js';
import { openStateDir, readPorts, stateDir } from '../core/state.js';
import { version } from '../core/version.js';
import {
  labelOf, notReady, NOTICE_LIMIT_MS, readName, readSockets, readWindow, silentBrowserHint,
} from '../drivers/android.js';
import { browserFor, findInstalled, hasFirefox, noneInstalled, slugForName } from '../drivers/browsers.js';
import { findChrome } from '../drivers/local-chrome.js';
import { isWebView } from '../drivers/names.js';
import { missedByAdb } from '../drivers/reverse-ports.js';
import { isWebViewSocket, nameBehind } from '../drivers/sockets.js';
import type { DeviceStatus } from '../drivers/types.js';
import { NoService, STOPPING, type callService } from '../service/client.js';
import { startedWithout, type ListedTarget } from '../service/registry.js';
import { CHOOSE_PHONE, isNewAlias, KNOW_ALIAS, withSerial } from '../service/selector.js';
import type { ServiceStatus } from '../service/server.js';
import { openOwnTab, type OwnTab } from './own-tab.js';

export interface CheckResult {
  id: string;
  ok: boolean;
  /** Set when there was nothing to check, or when an earlier problem prevented it. The check is then not ok either. */
  skipped: boolean;
  detail: string;
  /** That of the problem found. */
  code?: ErrorCode;
  hint?: string;
}

export interface DoctorContext {
  config: Config;
  adb: Adb | null;
  call: typeof callService;
  /** Opens an empty tab in a browser, tells the name of one, and which ports are in use. Only the tests change them. */
  openTab?: typeof openOwnTab;
  nameOf?: typeof nameBehind;
  portsInUse?: typeof connectedPorts;
  /**
   * The id or the alias of the only target to check, or what designates the only device. By default, every browser of
   * the phones, or else of this computer. A WebView only counts when it is named, as for the other commands.
   */
  target?: string;
  /** To follow the checks: called when each one starts, then with its result. */
  onStart?(id: string): void;
  onResult?(result: CheckResult): void;
  /** Called with what to give to -t, when no target was chosen and a command would not know which one to use. */
  onChoice?(selector: string): void;
}

/** What to say when all is well, or why there is nothing to check. A problem is thrown. */
type Outcome = string | { skipped: string };

type CheckId = 'node' | 'adb' | 'devices' | 'authorization' | 'screen' | 'browsers' | 'service' | 'ports'
  | 'serve_reachable' | 'page_eval';

const PHONE_CHECKS: CheckId[] = ['adb', 'devices', 'authorization', 'screen', 'browsers'];

/** Goes before the path of the browser that cdphone uses here, at the end of what is said of those of the phones. */
export const BROWSER_HERE = '. On this computer, cdphone uses ';

/** The checks as they are given, each with those that it cannot do without. */
const NEEDS: Record<CheckId, CheckId[]> = {
  node: [],
  adb: [],
  devices: ['adb'],
  authorization: ['adb', 'devices'],
  screen: ['adb', 'devices', 'authorization'],
  browsers: ['adb', 'devices', 'authorization'],
  service: [],
  ports: ['service'],
  serve_reachable: [...PHONE_CHECKS, 'service', 'ports', 'page_eval'],
  page_eval: [...PHONE_CHECKS, 'service', 'ports'],
};
const CHECKS = Object.keys(NEEDS) as CheckId[];
const ENVIRONMENT_CHECKS = ['node', 'adb', 'service', 'ports'];

const OLDEST_NODE = 22;
const STATUS_LIMIT_MS = 5000;
/** How long before the time is up the service has to answer, even to say that it was too short. */
const ANSWER_MARGIN_MS = 1000;
const POLL_MS = 500;
/** How long the service can take to notice what has changed on a phone, with a margin for the time that adb takes. */
const CATCH_UP_LIMIT_MS = NOTICE_LIMIT_MS + 3000;
/**
 * What it takes to ask the service for its devices once more, then to do the checks that follow. A short time limit
 * only keeps a third of itself for that.
 */
const LAST_LOOK_MS = 5000;
const LOAD_LIMIT_MS = 10_000;

const NOT_STARTED = 'Not checked, because the service is not running';

const USB_HINT = process.platform === 'win32'
  ? ' If it is already connected, install the USB driver of its manufacturer.'
  : '';

/** Looks for what prevents cdphone from working. Does not start the service, nor change any setting of a phone. */
export function runDoctor(ctx: DoctorContext): Promise<CheckResult[]> {
  return new Examination(ctx).run();
}

export function doctorExitCode(results: CheckResult[]): number {
  const first = results.find(isRed);
  if (!first) return 0;
  // A check of the page can fail because something is missing on the computer, such as its browser.
  const isOnPc = ENVIRONMENT_CHECKS.includes(first.id) || (first.code !== undefined && exitCodeFor(first.code) === 3);
  return isOnPc ? 3 : 4;
}

class Examination {
  readonly #results = new Map<CheckId, CheckResult>();
  readonly #budget: Budget;
  /** The id of the only target to check, or the serial number of the only device, if any. */
  #wanted: string | undefined;
  readonly #isOnPc: boolean;
  #phones: AdbDevice[] = [];
  /** Whether several phones are connected, so that no command uses one without -t. */
  #mustChoose = false;
  /** What the phones are called, by serial number. */
  #names = new Map<string, string>();
  /** What the phones where Firefox is installed are called. */
  #withFirefox: string[] = [];
  /** The names of the DevTools sockets open on each phone. */
  #sockets = new Map<string, string[]>();
  /** The serial numbers of the devices that should have a target to check. */
  #expected: string[] = [];
  /** What the service says of itself, or nothing when it is not running. */
  #status: ServiceStatus | undefined;
  #devices: DeviceStatus[] = [];
  /** Everything that the service lists. */
  #listed: ListedTarget[] = [];
  /** The same, or only the target to check. */
  #targets: ListedTarget[] = [];
  /** The tabs of the last two checks, by target, even those that are still being opened. */
  readonly #tabs = new Map<string, Promise<OwnTab>>();
  /** What goes on in the browsers that have not opened theirs in time, or while they are asked for their names. */
  readonly #cleanUps: Promise<unknown>[] = [];

  constructor(private readonly ctx: DoctorContext) {
    const { config: { aliases, android, timeouts }, target } = ctx;
    this.#wanted = target !== undefined && Object.hasOwn(aliases, target) ? aliases[target] : target;
    this.#isOnPc = !android.enabled || this.#wanted === 'local' || this.#wanted?.startsWith('local:') === true;
    if (this.#isOnPc) this.#expected = ['local'];
    this.#budget = new Budget('The checks', timeouts.commandMs, { hint: 'Allow more time with --timeout.' });
  }

  async run(): Promise<CheckResult[]> {
    await this.#check('node', async () => nodeVersion());
    await this.#check('adb', async () => `adb ${await this.#adb.version()}`);
    await this.#check('devices', () => this.#findPhones());
    await this.#check('authorization', () => this.#checkAuthorization());
    await this.#check('screen', () => this.#checkScreens());
    await this.#check('browsers', () => this.#findBrowsers());
    await this.#check('service', () => this.#askService());
    await this.#check('ports', () => this.#checkPorts());
    await this.#noteReversePorts();
    try {
      // First, because a page that cannot compute cannot reach anything either.
      await this.#check('page_eval', () => this.#evaluate());
      await this.#check('serve_reachable', () => this.#reachFiles());
    } finally {
      await Promise.allSettled([...this.#tabs.values()].map(async (tab) => (await tab).close()));
      await Promise.all(this.#cleanUps);
    }
    return CHECKS.map((id) => this.#results.get(id)!);
  }

  async #check(id: CheckId, work: () => Promise<Outcome>): Promise<void> {
    this.ctx.onStart?.(id);
    const result = { id, ...await this.#resultOf(id, work) };
    this.#results.set(id, result);
    if (id === 'browsers') {
      if (this.#withFirefox.length > 0) {
        result.detail += `. Firefox is on ${this.#withFirefox.join(', ')}, but cdphone does not drive it yet`;
      }
      this.#noteBrowserOfPc(result);
    }
    this.ctx.onResult?.(result);
  }

  async #resultOf(id: CheckId, work: () => Promise<Outcome>): Promise<Omit<CheckResult, 'id'>> {
    const skip = (detail: string) => ({ ok: false, skipped: true, detail });
    if (this.#isOnPc && PHONE_CHECKS.includes(id)) return skip('Not needed for the browser of this computer');
    const cause = NEEDS[id].find((need) => isRed(this.#results.get(need)!));
    if (cause) return skip(`Not checked, because of the problem with "${cause}"`);
    try {
      const { left, step } = this.#budget;
      const outcome = await withTimeout(work(), left, step);
      return typeof outcome === 'string' ? { ok: true, skipped: false, detail: outcome } : skip(outcome.skipped);
    } catch (e) {
      const { code, message, hint } = toToolError(this.#budget.isSpent ? this.#budget.spent() : e);
      return { ok: false, skipped: false, detail: message, code, hint };
    }
  }

  get #adb(): Adb {
    const { adb, config: { android: { adbPath } } } = this.ctx;
    if (adb) return adb;
    throw withoutAdb(adbPath, this.#adviceForPc);
  }

  /** How to leave the phones out, if the browser of this computer can be checked. */
  get #adviceForPc(): string {
    const { enabled, backends } = this.ctx.config.local;
    if (!enabled || backends.length === 0) return '';
    return ' To check the browser of this computer only: "cdphone doctor -t local".';
  }

  /** The id of the only target to check. Undefined when it is a whole device, or all of them. */
  get #wantedId(): string | undefined {
    const isDevice = this.#wanted === 'local' || this.#serials.some((serial) => serial === this.#wanted);
    return isDevice ? undefined : this.#wanted;
  }

  get #serials(): string[] {
    return this.#phones.map(({ serial }) => serial);
  }

  /** What to call a phone. Its serial number is long, and only told once unless two phones have the same name. */
  #nameOf(serial: string): string {
    const name = this.#names.get(serial) ?? serial;
    return [...this.#names.values()].filter((other) => other === name).length > 1 ? this.#fullNameOf(serial) : name;
  }

  #fullNameOf(serial: string): string {
    const name = this.#names.get(serial) ?? serial;
    return name === serial ? serial : `${name} (${serial})`;
  }

  /** What to call a target, such as "Brave on Redmi Note 13", or a phone. */
  #placeOf(id: string): string {
    if (this.#serials.includes(id)) return this.#nameOf(id);
    const { driver, browser: { name } = {} } = this.#listed.find((target) => target.id === id) ?? {};
    if (driver === 'local') {
      // One that could not start is only in the configuration.
      const all = [...this.#listed.map((target) => target.id), ...this.ctx.config.local.backends.map((backend) => (
        `local:${backend}`
      ))];
      return all.some((known) => known.startsWith('local:') && known !== id) ? id : `${name} on this computer`;
    }
    const serial = this.#serials.find((known) => id.startsWith(`${known}:`));
    if (serial === undefined) return id;
    const isOnSame = (target: ListedTarget) => target.serial === serial;
    // Two versions of Chrome have the same name.
    const isClear = !isWebView(id)
      && this.#listed.filter((target) => isOnSame(target) && target.browser.name === name).length === 1;
    return `${isClear ? name : id.slice(serial.length + 1)} on ${this.#nameOf(serial)}`;
  }

  async #findPhones(): Promise<Outcome> {
    const listed = await this.#adb.devices();
    if (listed.length === 0) {
      const hint = hintFor('no_device') + USB_HINT + this.#adviceForPc;
      throw new ToolError('no_device', 'adb sees no phone', { hint });
    }
    this.#names = new Map(await Promise.all(listed.map(async (device): Promise<[string, string]> => {
      const { serial, state } = device;
      // The model does without it, and what is wrong with a phone comes with the next checks.
      const name = state === 'device' ? await readName(this.#adb, serial).catch(() => undefined) : undefined;
      return [serial, labelOf(device, name)];
    })));
    this.#wanted &&= withSerial(this.#wanted, [...this.#names].map(([serial, label]) => ({ serial, label })));
    const wanted = this.#wanted;
    const chosen = listed.filter(({ serial }) => (
      wanted === undefined || wanted === serial || wanted.startsWith(`${serial}:`)
    ));
    if (chosen.length === 0) {
      const seen = listed.map(({ serial }) => this.#fullNameOf(serial)).join(', ');
      throw new ToolError('target_not_found', `"${wanted}" is not on a connected phone. adb sees ${seen}`, {
        hint: 'Connect this phone, or choose another target. "cdphone devices" lists them.',
      });
    }
    // A phone that waits for its user is there. The next check tells what it waits for.
    const isThere = ({ state }: AdbDevice) => state === 'device' || notReady(state).state === 'unauthorized';
    this.#phones = chosen.filter(isThere);
    const others = chosen.filter((device) => !isThere(device));
    const problems = others.map(({ serial, state }) => `${this.#fullNameOf(serial)}: ${state}`);
    const names = this.#serials.map((serial) => this.#fullNameOf(serial));
    this.#mustChoose = wanted === undefined && listed.length > 1;
    const note = this.#mustChoose ? `. Several phones are connected: ${CHOOSE_PHONE}` : '';
    if (names.length > 0) return [...names, ...problems].join(', ') + note;
    throw new ToolError('device_offline', problems.join(', '), {
      hint: distinct(others.map(({ state }) => notReady(state).hint)),
    });
  }

  async #checkAuthorization(): Promise<Outcome> {
    const states = new Map(this.#phones.map(({ serial, state }) => [serial, state]));
    await this.#onEach(this.#serials, async (serial) => {
      const state = states.get(serial)!;
      if (state !== 'device') throw new ToolError('device_unauthorized', state, { hint: notReady(state).hint });
    });
    return 'This computer is authorized';
  }

  async #checkScreens(): Promise<Outcome> {
    await this.#onEach(this.#serials, async (serial) => {
      if (parseKeyguard(await readWindow(this.#adb, serial, this.#nameOf(serial))) !== true) return;
      throw new ToolError('device_locked', 'the phone is locked', {
        hint: 'Unlock the phone once. While the service runs, its screen then stays on as long as it is plugged in.',
      });
    });
    return 'Not locked';
  }

  async #findBrowsers(): Promise<Outcome> {
    const sockets = await this.#onEach(this.#serials, async (serial) => (
      [...(await readSockets(this.#adb, serial, this.#nameOf(serial))).keys()]
    ));
    this.#sockets = new Map(this.#serials.map((serial, i) => [serial, sockets[i]!]));
    const areThere = await Promise.all(this.#serials.map((serial) => hasFirefox(this.#adb, serial).catch(() => false)));
    this.#withFirefox = this.#serials.filter((_, i) => areThere[i]).map((serial) => this.#nameOf(serial));
    const hasSocket = (name: string) => this.#isForWebView || !isWebViewSocket(name);
    this.#expected = this.#serials.filter((_, i) => sockets[i]!.some(hasSocket));
    const { nameOf = nameBehind } = this.ctx;
    // The names only make the answer clearer, and the next checks need the time.
    const limitMs = this.#budget.left / 3;
    const asking = this.#serials.map((serial, i) => (
      Promise.all(sockets[i]!.map((socket) => nameOf(this.#adb, serial, socket, limitMs)))
    ));
    this.#cleanUps.push(...asking);
    const names = await Promise.all(asking);
    const [first] = this.#expected;
    if (first !== undefined) {
      const i = this.#serials.indexOf(first);
      this.#noteChoice(first, names[i]!.filter((_, j) => !isWebViewSocket(sockets[i]![j]!)));
    }
    const found = this.#serials.map((serial, i) => (
      `${this.#nameOf(serial)}: ${names[i]!.join(', ') || 'no browser is open'}`
    ));
    if (this.#expected.length > 0) return found.join('; ');
    // Only its application can open a WebView.
    if (this.#isForWebView) {
      const hint = 'Show a web page in the application, then run this command again.';
      throw new ToolError('browser_not_running', found.join('; '), { hint });
    }
    const command = this.#mustChoose ? '"cdphone open <url> -t <phone>"' : '"cdphone open"';
    const closed = await this.#findClosedBrowsers();
    this.#noteChoice(closed[0]!.serial);
    const places = closed.map(({ serial, name }) => `${name} on ${this.#nameOf(serial)}`).join(', ');
    return { skipped: `No browser is open yet. ${command} opens ${places}` };
  }

  /** Tells which phone to use, or which browser when several of them are open there. */
  #noteChoice(serial: string, names: string[] = []): void {
    if (this.#wanted !== undefined || (!this.#mustChoose && names.length < 2)) return;
    const slug = names.length > 1 ? slugForName(names[0]!) : undefined;
    this.ctx.onChoice?.(slug === undefined ? serial : `${serial}:${slug}`);
  }

  /** The browser that the target names, when it is one of a phone. */
  get #wantedBrowser(): ReturnType<typeof browserFor> {
    const id = this.#wantedId;
    const phone = this.#serials.find((serial) => id?.startsWith(`${serial}:`));
    return id === undefined || phone === undefined ? undefined : browserFor(id.slice(phone.length + 1));
  }

  /** Whether the target names a browser that is not open, next to another one. "open" can open it too. */
  async #isWantedClosed(): Promise<boolean> {
    const wanted = this.#wantedBrowser;
    if (!wanted || this.#targets.length > 0 || this.#silent.length > 0) return false;
    return await findInstalled(this.#adb, this.#serials[0]!, wanted) !== undefined;
  }

  /** The browser that "open" would open on each phone that has one. Throws when there is none at all. */
  async #findClosedBrowsers(): Promise<{ serial: string; name: string }[]> {
    const wanted = this.#wantedBrowser;
    const found = await this.#onEach(this.#serials, async (serial) => (
      (await findInstalled(this.#adb, serial, wanted))?.browser
    ));
    const closed = this.#serials.flatMap((serial, i) => (found[i] ? { serial, name: found[i].name } : []));
    if (closed.length > 0) return closed;
    throw noneInstalled(this.#serials.map((serial) => this.#nameOf(serial)).join(', '), wanted);
  }

  /**
   * Whatever the state of the phones: several browsers can be installed on this computer, and cdphone takes one of
   * them.
   */
  #noteBrowserOfPc(result: CheckResult): void {
    const { enabled, chromePath } = this.ctx.config.local;
    if (!enabled) return;
    try {
      result.detail += BROWSER_HERE + resolve(findChrome(chromePath));
    } catch (e) {
      result.detail += `. ${toToolError(e).message}`;
    }
  }

  async #askService(): Promise<Outcome> {
    const { config, target: usual } = this.ctx;
    let status: ServiceStatus;
    try {
      status = await this.#ask('status', { usual }, Math.min(STATUS_LIMIT_MS, this.#budget.left));
    } catch (e) {
      const { code, message } = toToolError(e);
      if (e instanceof NoService || message === STOPPING) {
        // The first command creates this directory, and fails at once if it cannot.
        await openStateDir();
        return { skipped: 'The service is not running. It starts with the first command' };
      }
      if (code !== 'timeout') throw e;
      const hint = 'Run "cdphone down", then "cdphone up".';
      throw new ToolError('service_not_running', 'The service does not answer', { hint });
    }
    const { usualProblem = '' } = status;
    if (isNewAlias(usual, usualProblem, config)) {
      throw new ToolError('target_not_found', usualProblem, { hint: KNOW_ALIAS });
    }
    this.#status = status;
    await this.#waitForDevices();
    const driver = this.#isOnPc ? 'local' : 'android';
    if (this.#expected.length > 0 && !this.#devices.some((device) => device.driver === driver)) {
      const { message, hint } = startedWithout(driver);
      throw new ToolError('service_not_running', message, {
        hint: this.#isOnPc ? hint : hint + this.#adviceForPc,
      });
    }
    const about = `cdphone ${status.version}, process ${status.pid}`;
    return status.version === version ? about : `${about}. ${await this.#fateOf(status)}`;
  }

  /** What becomes of the service of another version. */
  async #fateOf({ targets }: ServiceStatus): Promise<string> {
    const { portsInUse = connectedPorts } = this.ctx;
    const [port] = await portsInUse(targets.flatMap(({ gatewayPort }) => gatewayPort ?? []));
    return port === undefined ? `The next command starts the service of cdphone ${version} in its place`
      : `A program is connected to port ${port}. Once it has ended, "cdphone down" makes room for cdphone ${version}`;
  }

  /** The previous checks have just found the phones in order. When the service says otherwise, it may only be late. */
  async #waitForDevices(): Promise<void> {
    const reserveMs = Math.min(LAST_LOOK_MS, this.ctx.config.timeouts.commandMs / 3);
    const catchingUp = new Budget('Waiting for the service', CATCH_UP_LIMIT_MS);
    const isSettled = (serial: string): boolean => {
      const { state, error } = this.#statusOf(serial) ?? {};
      if (state === 'ready' && !this.#lacksTarget(serial)) return true;
      // A phone being looked at for the first time has a passing timeout, and is waited for as long as possible.
      if (state === 'unavailable') return !(error?.code === 'timeout' && error.retryable);
      return this.#isOnPc || catchingUp.isSpent;
    };
    for (;;) {
      const { devices, targets } = await this.#ask<{ devices: DeviceStatus[]; targets: ListedTarget[] }>('devices');
      this.#devices = devices;
      this.#listed = targets;
      const wanted = this.#wanted;
      this.#targets = targets.filter(({ id, serial }) => wanted === undefined || wanted === id || wanted === serial);
      const spareMs = this.#budget.left - reserveMs;
      if (this.#expected.every(isSettled) || spareMs <= 0) return;
      await sleep(Math.min(POLL_MS, spareMs));
    }
  }

  #statusOf(serial: string): DeviceStatus | undefined {
    // When the service cannot look at any phone, a single status says why, under the name of the driver.
    return this.#devices.find((device) => device.serial === serial)
      ?? this.#devices.find((device) => device.serial === 'android');
  }

  /** Whether a WebView is to be checked, and not a browser. */
  get #isForWebView(): boolean {
    return this.#wantedId !== undefined && isWebView(this.#wantedId);
  }

  /**
   * Whether the service lists nothing to check on this phone, but has yet to get an answer from a socket that can lead
   * to it. It says that a phone is ready as soon as one application answers.
   */
  #lacksTarget(serial: string): boolean {
    const isInApp = this.#isForWebView;
    const isAlike = (target: ListedTarget) => target.serial === serial && isWebView(target.id) === isInApp;
    if (this.#targets.some(isAlike)) return false;
    const sockets = this.#sockets.get(serial)?.filter((name) => isWebViewSocket(name) === isInApp) ?? [];
    return this.#listed.filter(isAlike).length < sockets.length;
  }

  async #checkPorts(): Promise<Outcome> {
    if (!this.#status) return { skipped: NOT_STARTED };
    if (this.#targets.length === 0) return { skipped: 'No target is ready' };
    const closed = this.#targets.filter(({ gatewayPort }) => gatewayPort === null);
    if (closed.length === 0) {
      return this.#targets.map(({ id, gatewayPort }) => `${this.#placeOf(id)} has port ${gatewayPort}`).join(', ');
    }
    const ports = await readPorts();
    const problems = closed.map(({ id }) => (
      `${this.#placeOf(id)} has no port. cdphone cannot open ${ports[id] ?? 'any'}`
    ));
    throw new ToolError('port_in_use', problems.join('; '), {
      hint: 'Stop the program that uses this port. Or set gateway.basePort to a higher port in cdphone.config.json, '
        + `then run "cdphone down" and "cdphone up". The reason is in ${join(stateDir(), 'service.log')}.`,
    });
  }

  /**
   * Tells which servers of this computer the pages of the phones cannot reach through android.reversePorts. A server
   * that is not started, or a port opened by another tool, is no problem of cdphone itself.
   */
  async #noteReversePorts(): Promise<void> {
    if (this.#isOnPc) return;
    const { reversePorts } = this.ctx.config.android;
    const hosts = await Promise.all(reversePorts.map(answeringHosts));
    const silent = reversePorts.filter((_, i) => hosts[i]!.length === 0);
    const notes = silent.length === 0 ? [] : [
      `Nothing answers on port${silent.length > 1 ? 's' : ''} ${silent.join(', ')} of this computer, which `
        + 'android.reversePorts opens on the phones: start the server if a page needs it',
    ];
    for (const serial of this.#serials) {
      const missed = reversePorts.flatMap((port, i) => {
        const problem = missedByAdb(serial, port, hosts[i]!);
        return problem ? [{ port, ...problem }] : [];
      });
      if (missed.length === 0) continue;
      const opened = await this.#openedOn(serial);
      for (const { port, reason, hint } of missed) {
        // cdphone makes it lead to another port, from where it reaches the server.
        if (opened.get(port) === `tcp:${port}`) notes.push(`On ${this.#nameOf(serial)}, ${reason}. ${hint}`);
      }
    }
    if (notes.length > 0) this.#results.get('ports')!.detail += `. ${notes.join('. ')}`;
  }

  /** Where the ports of a phone lead. None when it does not tell. */
  async #openedOn(serial: string): Promise<Map<number, string>> {
    try {
      const { left, step } = this.#budget;
      return await withTimeout(this.#adb.listReverses(serial), left, step);
    } catch {
      return new Map();
    }
  }

  /** The targets whose page is checked. */
  get #chosen(): ListedTarget[] {
    return this.#expected.flatMap((expected) => (
      this.#targets.filter(({ id, serial }) => serial === expected && isWebView(id) === this.#isForWebView)
    ));
  }

  /** The phones that the service finds ready, although the browser to check there does not answer it. */
  get #silent(): string[] {
    if (this.#isForWebView) return [];
    return this.#expected.filter((serial) => this.#statusOf(serial)?.state === 'ready' && this.#lacksTarget(serial));
  }

  async #evaluate(): Promise<Outcome> {
    if (!this.#status) {
      // The first command starts this browser with the service, and would only then tell that there is none.
      if (this.#isOnPc) findChrome(this.ctx.config.local.chromePath);
      return { skipped: NOT_STARTED };
    }
    if (this.#expected.length === 0) return { skipped: 'No browser is open yet' };
    if (await this.#isWantedClosed()) {
      return { skipped: `${this.#wantedBrowser!.name} is not open yet. "cdphone open" opens it with the same -t` };
    }
    const { left } = this.#budget;
    const timeoutMs = left - Math.min(ANSWER_MARGIN_MS, left / 2);
    const silent = this.#silent.map((serial) => this.#nameOf(serial));
    const advice = silent.length > 0 ? [silentBrowserHint(silent.join(', '))] : [];
    const ids = this.#idsToEvaluate;
    await this.#onEach(ids, (id) => this.#compute(id, timeoutMs)).catch((e) => {
      const { code, message, hint } = toToolError(e);
      throw new ToolError(code, message, { hint: [hint, ...advice].join(' ') });
    });
    const others = this.#targets.map(({ id }) => id).filter((id) => isWebView(id) && !ids.includes(id));
    const note = others.length > 0 ? [`Use -t to check a WebView too: ${others.join(', ')}`] : [];
    const warnings = [...this.#warnings, ...advice];
    const places = ids.map((id) => this.#placeOf(id)).join(', ');
    return [`"1+1" gave 2 in ${places}`, ...note, ...(warnings.length > 0 ? [warnings.join(' ')] : [])].join('. ');
  }

  async #compute(id: string, timeoutMs: number): Promise<void> {
    const target = this.#targets.find((known) => known.id === id);
    const value = target && !isWebView(id)
      ? await this.#computeInOwnTab(target, timeoutMs)
      : await this.#computeInService(id, timeoutMs);
    if (value === 2) return;
    throw new ToolError('page_exception', `"1+1" gave ${JSON.stringify(value)}`, {
      hint: 'Open another page with "cdphone open <url>", then run this command again.',
    });
  }

  /** For a WebView, which opens no tab, or where there is no target: the answer of the service then says why. */
  async #computeInService(id: string, timeoutMs: number): Promise<unknown> {
    try {
      return (await this.#ask<{ value: unknown }>('eval', { target: id, expression: '1+1', timeoutMs })).value;
    } catch (e) {
      // There is one by now, and the service only uses the pages that it has opened.
      if (toToolError(e).code !== 'bad_usage') throw e;
      throw new ToolError('browser_not_running', 'The browser was only found during the checks', {
        hint: 'Run this command again.',
      });
    }
  }

  async #computeInOwnTab(target: ListedTarget, timeoutMs: number): Promise<unknown> {
    const { openTab = openOwnTab } = this.ctx;
    const budget = new Budget('The computation', timeoutMs);
    try {
      const opening = openTab(target, budget.left, (work) => { this.#cleanUps.push(work); });
      this.#tabs.set(target.id, opening);
      return await (await opening).evaluate('1+1', budget.left);
    } catch (e) {
      const { code, message, hint } = toToolError(e);
      if (code !== 'browser_not_running' || hint !== hintFor(code)) throw e;
      throw new ToolError(code, message, {
        hint: this.#isOnPc
          ? 'Run "cdphone down", then "cdphone up", then this command again.'
          : 'Bring this browser to the front on the phone, then run this command again.',
      });
    }
  }

  get #idsToEvaluate(): string[] {
    if (this.#wantedId !== undefined) return [this.#wantedId];
    if (this.#isOnPc) return [...new Set(this.ctx.config.local.backends)].map((backend) => `local:${backend}`);
    const chosen = this.#chosen;
    const without = this.#expected.filter((expected) => !chosen.some(({ serial }) => serial === expected));
    // The service knows better which browser it misses there.
    return [...chosen.map(({ id }) => id), ...without];
  }

  /** What the service has to say of the devices that can be used, such as a screen that may turn off. */
  get #warnings(): string[] {
    return this.#expected.flatMap((expected) => {
      const { state, serial, hint, error } = this.#statusOf(expected) ?? {};
      if (state !== 'ready' || !hint) return [];
      return `${this.#nameOf(serial!)}: ${error ? `${error.message}. ` : ''}${hint}`;
    });
  }

  async #reachFiles(): Promise<Outcome> {
    if (!this.#status) return { skipped: NOT_STARTED };
    const { serve } = this.#status;
    if (!serve) return { skipped: 'No directory is served' };
    const targets = this.#chosen.filter(({ id }) => this.#tabs.has(id));
    if (targets.length === 0) {
      const webView = this.#isForWebView && this.#placeOf(this.#wantedId!);
      return { skipped: webView ? `${webView} opens no tab for this check` : 'No target is ready' };
    }

    const site = `http://localhost:${serve.port}`;
    // The port belongs to the phone: one of its browsers is enough to tell that it leads here.
    const reached = new Map<string, string>();
    const problems: { name: string; serial: string; error: ToolError }[] = [];
    for (const [i, { id, serial }] of targets.entries()) {
      if (reached.has(serial)) continue;
      const timeoutMs = Math.min(LOAD_LIMIT_MS, this.#budget.left / (targets.length - i + 1));
      try {
        await this.#load(await this.#tabs.get(id)!, `${site}/__cdphone/ping`, timeoutMs);
        reached.set(serial, this.#placeOf(id));
      } catch (e) {
        problems.push({ name: this.#placeOf(id), serial, error: this.#explain(e, serial, serve.port) });
      }
    }
    const lost = problems.filter(({ serial }) => !reached.has(serial));
    if (lost.length > 0) throw together(lost);
    return `${[...reached.values()].join(', ')} can load ${serve.dir} from ${site}/`;
  }

  /** Throws unless this address leads to cdphone. */
  async #load(tab: OwnTab, url: string, timeoutMs: number): Promise<void> {
    const budget = new Budget(`Loading ${url}`, timeoutMs);
    // An empty page, like a web site, is not allowed to reach this computer: only a page that comes from there is.
    await tab.navigate(url, budget.left);
    const answer = await tab.evaluate('fetch("").then((answer) => answer.text())', budget.left);
    if (answer !== '{"ok":true}') throw new Error(`another program answers at ${url}`);
  }

  #explain(e: unknown, serial: string, port: number): ToolError {
    const { code, message } = toToolError(e);
    // What the service knows of the phone is often the very reason.
    const known = this.#statusOf(serial)?.hint;
    const [first, where] = this.#isOnPc
      ? ['Run', '']
      : ['Unplug the phone and plug it back in. If this goes on, run', ' of the phone'];
    return new ToolError(code, message, {
      hint: `${known ? `${known} ` : ''}${first} "cdphone down", then "cdphone up" with the same options. `
        + `If another program uses port ${port}${where}, set serve.port in cdphone.config.json first.`,
    });
  }

  /** Does the same work on each target or phone, then tells all the problems at once. */
  async #onEach<T>(ids: string[], work: (id: string) => Promise<T>): Promise<T[]> {
    const works = ids.map(work);
    const problems = (await Promise.allSettled(works)).flatMap((result, i) => (
      result.status === 'fulfilled' ? [] : [{ name: this.#placeOf(ids[i]!), error: toToolError(result.reason) }]
    ));
    if (problems.length > 0) throw together(problems);
    return Promise.all(works);
  }

  async #ask<T>(command: string, body: object = {}, timeoutMs = this.#budget.left): Promise<T> {
    const answer = await this.ctx.call<T>(command, body, { timeoutMs });
    if (answer.ok) return answer.data;
    throw new ToolError(answer.error.code, answer.error.message, answer.error);
  }
}

function isRed({ ok, skipped }: CheckResult): boolean {
  return !ok && !skipped;
}

function nodeVersion(): string {
  const { node } = process.versions;
  if (Number.parseInt(node, 10) >= OLDEST_NODE) return `Node.js ${node}`;
  throw new ToolError('internal', `Node.js ${node} is too old`, {
    hint: `Install Node.js ${OLDEST_NODE} or later from https://nodejs.org, then open a new terminal.`,
  });
}

function together(problems: { name: string; error: ToolError }[]): ToolError {
  const messages = problems.map(({ name, error }) => `${name}: ${error.message}`);
  return new ToolError(problems[0]!.error.code, messages.join('; '), {
    hint: distinct(problems.map(({ error }) => error.hint)),
  });
}

function distinct(hints: (string | undefined)[]): string {
  return [...new Set(hints)].join(' ');
}
