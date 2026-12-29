import { hintFor, toToolError, ToolError } from '../core/errors.js';
import { firstFreePort, LAST_PORT } from '../core/ports.js';
import { shellArgument } from '../core/shell.js';
import { browserFor, notOpen, slugForPackage } from '../drivers/browsers.js';
import { isWebView } from '../drivers/names.js';
import type { DeviceStatus, Driver, ScanResult, TargetDescriptor, TargetHandle } from '../drivers/types.js';
import { withSerial } from './selector.js';

export interface ListedTarget extends TargetDescriptor {
  /** The port of this computer where the target answers like a local Chrome, or null as long as it has none. */
  gatewayPort: number | null;
  alias?: string;
}

interface RegistryOptions {
  /** Target ids, by alias. */
  aliases: Record<string, string>;
  basePort: number;
  /** The ports already given, by target id. */
  ports: Record<string, number>;
  savePorts(p: Record<string, number>): Promise<void>;
}

interface Source {
  readonly driver: Driver;
  /** The last scan, perhaps in progress. Never rejects. Before the first one, the start of the driver. */
  last?: Promise<void>;
  /** The scan that will follow it. */
  next?: Promise<void>;
  /** What the last good scan has found, unless too many have failed since. */
  result: ScanResult;
  /** Why the last scan could not look at any device. */
  failure?: ToolError;
  /** How many scans have failed since the last good one. */
  failures: number;
}

const NOTHING: ScanResult = { devices: [], targets: [] };
/** On a busy computer, adb can fail once or twice while the phones and their connections are fine. */
const FAILURE_LIMIT = 3;

/**
 * How far from the ports of the browsers of the phones the others start. The browser of this computer, or the page of
 * an application, is often there first, and the examples that people copy to drive the browser of a phone would
 * otherwise reach it instead, without a word.
 */
const PC_PORTS = 100;
const WEBVIEW_PORTS = 200;

/** What the scans of each driver have found. */
export class Registry {
  readonly #sources: Source[];
  /** Every target found since the start, by id. */
  readonly #seen = new Map<string, TargetDescriptor>();
  /** What each phone found since the start is called, by serial number. */
  readonly #names = new Map<string, string>();
  #ports: Record<string, number>;
  #turn: Promise<unknown> = Promise.resolve();

  constructor(drivers: Driver[], private readonly opts: RegistryOptions) {
    this.#sources = drivers.map((driver) => ({ driver, result: NOTHING, failure: notScanned(driver), failures: 0 }));
    this.#ports = { ...opts.ports };
  }

  /**
   * Scans again, and starts the drivers the first time. Resolves once every driver has answered, but what one of them
   * finds is known as soon as it does.
   */
  async refresh(): Promise<void> {
    await Promise.all(this.#sources.map((source) => this.#scan(source)));
  }

  list(): { devices: DeviceStatus[]; targets: ListedTarget[] } {
    const aliases = Object.entries(this.opts.aliases);
    const targets = this.#targets().map((target) => {
      const [alias] = aliases.find(([, id]) => id === target.id) ?? [];
      return { ...target, gatewayPort: this.#ports[target.id] ?? null, ...(alias !== undefined && { alias }) };
    });
    return { devices: this.#devices(), targets };
  }

  /**
   * Gives the target with this alias or this id, or the browser of the device with this serial number. A part of the
   * name of a phone, or the beginning of its serial number, does too. Without a selector, gives the only browser of the
   * only phone, and never that of this computer.
   */
  resolve(selector?: string): TargetDescriptor {
    return selector === undefined ? this.#onlyPhone() : this.#find(this.#idFor(selector));
  }

  /** The id, or the serial number, that this selector stands for. */
  #idFor(selector: string): string {
    const { aliases } = this.opts;
    const id = Object.hasOwn(aliases, selector) ? aliases[selector] ?? '' : selector;
    const phones = this.#sources.flatMap(({ result }) => result.devices.filter(isOnPhone));
    const gone = [...this.#names].map(([serial, label]) => ({ serial, label }))
      .filter((known) => !phones.some(({ serial }) => serial === known.serial));
    return withShortName(withSerial(id, phones, gone));
  }

  /** Why no command can use this selector, or nothing when one can, or when "open" would first open a browser there. */
  problemWith(selector: string): string | undefined {
    try {
      this.resolve(selector);
      return undefined;
    } catch (e) {
      const { code, message } = toToolError(e);
      return code === 'browser_not_running' ? undefined : message;
    }
  }

  /**
   * Where a browser can be opened for a selector that "resolve" has refused: on the phone that it names, or on the only
   * one that can be used. Gives the slug of this browser when the selector tells it.
   */
  closedBrowser(selector?: string): { serial: string; label: string; slug?: string } | undefined {
    const phones = this.#devices().filter((device) => (
      isOnPhone(device) && (device.state === 'no_browser' || device.state === 'ready')
    ));
    const hasNone = ({ serial }: DeviceStatus) => (
      !this.#targets().some((target) => target.serial === serial && !isWebView(target.id))
    );
    if (selector === undefined) {
      const [phone] = phones;
      return phone && hasNone(phone) ? { serial: phone.serial, label: phone.label } : undefined;
    }
    const id = this.#idFor(selector);
    const phone = phones.find(({ serial }) => id === serial || id.startsWith(`${serial}:`));
    if (!phone) return undefined;
    const { serial, label } = phone;
    if (id === serial) return hasNone(phone) ? { serial, label } : undefined;
    const slug = id.slice(serial.length + 1);
    if (browserFor(slug)) return { serial, label, slug };
    if (isWebView(id)) return undefined;
    throw new ToolError('target_not_found', `cdphone knows no browser called "${slug}"`, {
      hint: 'Use chrome, brave, samsung or edge, or the package of another browser, such as org.example.browser.',
    });
  }

  /** What to call a phone in a sentence, even once it is gone. Two phones can have the same name. */
  nameOf(serial: string): string {
    const name = this.#names.get(serial) ?? serial;
    const isShared = [...this.#names.values()].filter((other) => other === name).length > 1;
    return isShared && name !== serial ? `${name} (${serial})` : name;
  }

  /** Opens it. The scans that follow find its target once it is ready. */
  async openBrowser(serial: string, slug?: string): Promise<{ id: string; name: string }> {
    const source = this.#sources.find(({ result }) => result.devices.some((device) => device.serial === serial));
    if (!source?.driver.openBrowser) {
      throw new ToolError('no_device', `The phone ${this.nameOf(serial)} is no longer there`, { target: serial });
    }
    try {
      return await source.driver.openBrowser(serial, slug);
    } catch (e) {
      const { code, message, hint } = toToolError(e);
      const inApplications = this.#targets().filter((target) => target.serial === serial && isWebView(target.id));
      if (code !== 'browser_not_running' || inApplications.length === 0) throw e;
      throw new ToolError(code, message, { hint: `${hint} ${useApplication(inApplications.map(({ id }) => id))}` });
    }
  }

  async handle(id: string): Promise<TargetHandle> {
    // A driver can still give a target that its last scan has reported as locked or unavailable.
    this.#find(id);
    const source = this.#sources.find(({ result }) => result.targets.some((target) => target.id === id));
    return source!.driver.acquire(id);
  }

  /**
   * Gives the target a port the first time, then always the same one, even if another program uses it meanwhile. The
   * first ones are for the browsers of the phones, even when none is there yet.
   */
  portFor(id: string): Promise<number> {
    // One at a time, or two targets could get the same port.
    const port = this.#turn.then(() => this.#givePort(id));
    this.#turn = port.catch(() => {});
    return port;
  }

  async #givePort(id: string): Promise<number> {
    const { basePort, savePorts } = this.opts;
    const range = basePort + (id.startsWith('local:') ? PC_PORTS : isWebView(id) ? WEBVIEW_PORTS : 0);
    const start = range <= LAST_PORT ? range : basePort;
    const known = this.#ports[id];
    if (known !== undefined && known >= start) return known;

    const reserved = new Set(Object.values(this.#ports));
    let port = await firstFreePort(start);
    while (reserved.has(port)) port = await firstFreePort(port + 1);
    const ports = { ...this.#ports, [id]: port };
    await savePorts({ ...ports });
    this.#ports = ports;
    return port;
  }

  #scan(source: Source): Promise<void> {
    source.last ??= source.driver.start().catch(() => {});
    // A scan in progress may have missed what has just changed.
    source.next ??= source.last.then(() => {
      source.next = undefined;
      source.last = this.#update(source);
      return source.last;
    });
    return source.next;
  }

  async #update(source: Source): Promise<void> {
    try {
      source.result = await source.driver.scan();
      source.failure = undefined;
      source.failures = 0;
    } catch (e) {
      source.failure = toToolError(e);
      source.failures++;
      // Without adb, the next scans would fail too.
      const isFinal = source.failure.code === 'adb_not_found' || source.failures >= FAILURE_LIMIT;
      if (isFinal) source.result = NOTHING;
    }
    for (const target of source.result.targets) this.#seen.set(target.id, target);
    for (const { serial, label } of source.result.devices.filter(isOnPhone)) this.#names.set(serial, label);
  }

  #targets(): TargetDescriptor[] {
    return this.#sources.flatMap(({ result }) => result.targets);
  }

  #devices(): DeviceStatus[] {
    return this.#sources.flatMap(({ driver: { name }, result: { devices: found }, failure }) => {
      const devices = found.map((device) => (
        device.state === 'no_browser' && device.hint === hintFor('browser_not_running')
          ? { ...device, hint: this.#openingHint(device.serial) } : device
      ));
      if (!failure) return devices;
      const label = name === 'local' ? 'This computer' : 'Android phones';
      const { hint } = failure;
      return [
        ...devices,
        { serial: name, label, driver: name, state: 'unavailable', hint, error: failure.toBody() },
      ];
    });
  }

  /** How to open a browser on a phone where there is none. "open" has to be told which phone when there are several. */
  #openingHint(serial: string): string {
    const phones = this.#sources.flatMap(({ result: { devices } }) => devices.filter(isOnPhone));
    const hint = hintFor('browser_not_running');
    return phones.length > 1 ? hint.replace('<url>', `<url> -t ${shellArgument(serial)}`) : hint;
  }

  #onlyPhone(): TargetDescriptor {
    // Even if a single one is ready: the same command would go to another one once the user has unlocked it.
    const phones = this.#devices().filter((device) => isOnPhone(device) && device.serial !== device.driver);
    if (phones.length > 1) throw this.#severalPhones(phones);
    const target = this.#onlyBrowserAmong(this.#targets().filter(isOnPhone));
    if (target) return target;

    const device = this.#devices().find(isOnPhone);
    if (device) {
      const problem = this.#problemOf(device);
      if (problem.code !== 'adb_not_found') throw problem;
      // Whoever has no adb may well have no phone either.
      throw new ToolError(problem.code, problem.message, { hint: problem.hint + this.#adviceForPc });
    }
    const lost = [...this.#seen.values()].findLast(isOnPhone);
    if (lost) throw this.disconnected(lost.serial);
    const { message, hint } = this.#has('android')
      ? { message: 'No phone is connected', hint: hintFor('no_device') }
      : startedWithout('android');
    throw new ToolError('no_device', message, { hint: hint + this.#adviceForPc });
  }

  #severalPhones(phones: DeviceStatus[]): ToolError {
    const names = phones.map(({ serial, label, state }) => {
      const about = [...(label === serial ? [] : [serial]), ...(state === 'ready' ? [] : [state.replace('_', ' ')])];
      return about.length > 0 ? `${label} (${about.join(', ')})` : label;
    });
    const candidates = phones.flatMap(({ serial }) => {
      const ids = this.#targets().filter((target) => target.serial === serial).map(({ id }) => id);
      return ids.length > 0 ? ids : serial;
    });
    return new ToolError('target_ambiguous', `Several phones are connected: ${names.join(', ')}`, {
      hint: `Choose one with -t, such as "-t ${shellArgument(phones[0]!.serial)}". To always use the same one, set `
        + 'CDPHONE_TARGET, or "target" in cdphone.config.json.',
      details: { candidates },
    });
  }

  /** How to do without a phone, when the service looks at the browser of this computer. */
  get #adviceForPc(): string {
    const pc = this.#devices().find((device) => !isOnPhone(device));
    if (!pc) return '';
    const [first, ...others] = this.#targets().filter((target) => !isOnPhone(target));
    const isEnough = !first || (others.length === 0 && !pc.error);
    return ` Or pass "-t ${isEnough ? pc.serial : first.id}" to use the browser of this computer.`;
  }

  #has(name: Driver['name']): boolean {
    return this.#sources.some(({ driver }) => driver.name === name);
  }

  #find(id: string): TargetDescriptor {
    const targets = this.#targets();
    const target = targets.find((found) => found.id === id) ?? this.#browserOf(id);
    if (target) return target;

    const device = this.#devices().find(({ serial }) => id === serial || id.startsWith(`${serial}:`));
    if (device) {
      const slug = id.slice(device.serial.length + 1);
      const canOpen = isOnPhone(device) && browserFor(slug) !== undefined && this.#isClosedOn(device);
      // A computer that is ready has an error when only some of its browsers could start.
      if (!canOpen && (device.state !== 'ready' || device.error)) throw this.#problemOf(device);
      if (canOpen || this.#seen.has(id)) throw notOpen(device.serial, slug, this.nameOf(device.serial));
    }
    if (!device && (id === 'local' || id.startsWith('local:'))) {
      if (!this.#has('local')) {
        const { message, hint } = startedWithout('local');
        throw new ToolError('target_not_found', message, { hint });
      }
    } else if (!device) {
      const failure = this.#sources.find((source) => source.failure && source.driver.name !== 'local')?.failure;
      if (failure) throw failure;
      const gone = [...this.#names.keys()].find((serial) => id === serial || id.startsWith(`${serial}:`));
      if (gone !== undefined) throw this.disconnected(gone);
    }
    throw new ToolError('target_not_found', `There is no target "${id}"`, {
      details: { known: targets.map((found) => found.id) },
    });
  }

  /**
   * Whether a browser that is not among the targets of this phone is only closed there, as it can also be open and
   * silent. A phone that is said to have none can still have one that cdphone only knows once it is named.
   */
  #isClosedOn({ serial, state, hint, error }: DeviceStatus): boolean {
    return state === 'ready' || (state === 'no_browser' && (!!error || hint === this.#openingHint(serial)));
  }

  /** What to say of a phone that is gone. */
  disconnected(serial: string): ToolError {
    const message = `The phone ${this.nameOf(serial)} is no longer connected`;
    return new ToolError('device_offline', message, { retryable: true, target: serial });
  }

  #problemOf({ serial, driver, state, hint, error }: DeviceStatus): ToolError {
    if (error) {
      // Only a phone has a serial number: this computer, and what stands for the phones when adb cannot list them,
      // have the name of their driver instead.
      const target = serial === driver ? undefined : serial;
      return new ToolError(error.code, error.message, { ...error, target });
    }
    const phone = `The phone ${this.nameOf(serial)}`;
    const about = { hint, target: serial };
    switch (state) {
      case 'unauthorized':
        return new ToolError('device_unauthorized', `${phone} has not authorized this computer`, about);
      case 'locked':
        return new ToolError('device_locked', `${phone} is locked`, about);
      case 'offline':
        return new ToolError('device_offline', `${phone} is offline`, { ...about, retryable: true });
      default:
        return new ToolError('browser_not_running', this.#withoutBrowser(serial), about);
    }
  }

  #withoutBrowser(serial: string): string {
    return `No browser can be used on ${this.nameOf(serial)}`;
  }

  /**
   * The only browser among these targets of a device, or undefined when there is no target at all. Never a WebView,
   * even alone: once the browser is closed, the same command would act on the page of an application.
   */
  #onlyBrowserAmong(targets: TargetDescriptor[]): TargetDescriptor | undefined {
    const [target, ...others] = targets.filter(({ id }) => !isWebView(id));
    if (others.length > 0) throw ambiguous(targets);
    if (target || targets.length === 0) return target;
    const candidates = targets.map(({ id }) => id);
    const [{ serial }] = targets as [TargetDescriptor];
    throw new ToolError('browser_not_running', this.#withoutBrowser(serial), {
      hint: `${this.#openingHint(serial)} ${useApplication(candidates)}`, details: { candidates }, target: serial,
    });
  }

  /** The only browser of a device, or undefined when none of its targets is ready. */
  #browserOf(serial: string): TargetDescriptor | undefined {
    const target = this.#onlyBrowserAmong(this.#targets().filter((found) => found.serial === serial));
    const device = this.#devices().find((found) => found.serial === serial);
    if (target && device?.error) {
      // Another browser of this computer may start later, and the same command would then have to choose.
      const { code, message, hint } = device.error;
      throw new ToolError(code, message, { hint: `${hint} Or choose the one that is ready: "-t ${target.id}".` });
    }
    return target;
  }
}

/** A browser that has a short name can also be called by its package. */
function withShortName(id: string): string {
  const [, device, app = ''] = /^(.+):([^:]+)$/.exec(id) ?? [];
  return device === undefined || isWebView(id) ? id : `${device}:${slugForPackage(app)}`;
}

function ambiguous(targets: TargetDescriptor[]): ToolError {
  const candidates = targets.map(({ id }) => id);
  return new ToolError('target_ambiguous', `Several targets are ready: ${candidates.join(', ')}`, {
    details: { candidates },
  });
}

/** How to do without a browser on a phone where these WebViews are open. */
function useApplication(ids: string[]): string {
  const options = ids.map((id) => `"-t ${shellArgument(id)}"`);
  return `To use the page of an application instead, pass ${options.join(' or ')}.`;
}

function isOnPhone({ driver }: { driver: Driver['name'] }): boolean {
  return driver !== 'local';
}

function notScanned({ name }: Driver): ToolError {
  const what = name === 'local' ? 'The browser of this computer has' : 'The phones have';
  return new ToolError('timeout', `${what} not answered yet`, {
    hint: 'Wait a few seconds, then run the command again.',
    retryable: true,
  });
}

/** What to say when the service does not look at these devices at all. */
export function startedWithout(name: Driver['name']): { message: string; hint: string } {
  return {
    message: `The service was started without ${name === 'local' ? 'the browser of this computer' : 'the phones'}`,
    hint: `Run "cdphone down", then "cdphone up" without --no-${name}. If this goes on, set ${name}.enabled to true in `
      + 'cdphone.config.json.',
  };
}

