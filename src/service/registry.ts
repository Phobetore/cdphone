import { hintFor, toToolError, ToolError } from '../core/errors.js';
import { firstFreePort } from '../core/ports.js';
import { isWebView } from '../drivers/android.js';
import type { DeviceStatus, Driver, ScanResult, TargetDescriptor, TargetHandle } from '../drivers/types.js';

export interface ListedTarget extends TargetDescriptor {
  /** The port of this PC where the target answers like a local Chrome, or null as long as it has none. */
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
/** On a busy PC, adb can fail once or twice while the phones and their connections are fine. */
const FAILURE_LIMIT = 3;

/** When no phone can be used, the problem reported is that of the phone that needs the least to be ready. */
const CLOSEST_TO_READY: DeviceStatus['state'][] = [
  'ready', 'no_browser', 'locked', 'unauthorized', 'unavailable', 'offline',
];

/** What the scans of each driver have found. */
export class Registry {
  readonly #sources: Source[];
  /** Every target found since the start, by id. */
  readonly #seen = new Map<string, TargetDescriptor>();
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
   * Gives the target with this alias or this id, or the browser of the device with this serial number. Without a
   * selector, gives the only browser of the phones, and never that of this PC.
   */
  resolve(selector?: string): TargetDescriptor {
    if (selector === undefined) return this.#onlyPhone();
    const { aliases } = this.opts;
    return this.#find(Object.hasOwn(aliases, selector) ? aliases[selector] ?? '' : selector);
  }

  async handle(id: string): Promise<TargetHandle> {
    // A driver can still give a target that its last scan has reported as locked or unavailable.
    this.#find(id);
    const source = this.#sources.find(({ result }) => result.targets.some((target) => target.id === id));
    return source!.driver.acquire(id);
  }

  /** Gives the target a port the first time, then always the same one, even if another program uses it meanwhile. */
  portFor(id: string): Promise<number> {
    // One at a time, or two targets could get the same port.
    const port = this.#turn.then(() => this.#givePort(id));
    this.#turn = port.catch(() => {});
    return port;
  }

  async #givePort(id: string): Promise<number> {
    const { basePort, savePorts } = this.opts;
    const known = this.#ports[id];
    if (known !== undefined && known >= basePort) return known;

    const reserved = new Set(Object.values(this.#ports));
    let port = await firstFreePort(basePort);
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
  }

  #targets(): TargetDescriptor[] {
    return this.#sources.flatMap(({ result }) => result.targets);
  }

  #devices(): DeviceStatus[] {
    return this.#sources.flatMap(({ driver: { name }, result, failure }) => {
      if (!failure) return result.devices;
      const label = name === 'local' ? 'This PC' : 'Android phones';
      const { hint } = failure;
      return [
        ...result.devices,
        { serial: name, label, driver: name, state: 'unavailable', hint, error: failure.toBody() },
      ];
    });
  }

  #onlyPhone(): TargetDescriptor {
    const target = onlyBrowserAmong(this.#targets().filter(isOnPhone));
    if (target) return target;

    const rank = ({ state }: DeviceStatus) => CLOSEST_TO_READY.indexOf(state);
    const [device] = this.#devices().filter(isOnPhone).sort((a, b) => rank(a) - rank(b));
    if (device) {
      const problem = problemOf(device);
      if (problem.code !== 'adb_not_found') throw problem;
      // Whoever has no adb may well have no phone either.
      throw new ToolError(problem.code, problem.message, { hint: problem.hint + this.#adviceForPc });
    }
    const lost = [...this.#seen.values()].findLast(isOnPhone);
    if (lost) throw disconnected(lost);
    const { message, hint } = this.#has('android')
      ? { message: 'No phone is connected', hint: hintFor('no_device') }
      : startedWithout('android');
    throw new ToolError('no_device', message, { hint: hint + this.#adviceForPc });
  }

  /** How to do without a phone, when the service looks at the browser of this PC. */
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
    // A PC that is ready has an error when only some of its browsers could start.
    if (device && (device.state !== 'ready' || device.error)) throw problemOf(device);
    const seen = this.#seen.get(id) ?? [...this.#seen.values()].findLast(({ serial }) => serial === id);
    if (device && seen) {
      throw new ToolError('browser_not_running', `The browser of ${id} is not open on the phone`, {
        hint: 'Open this browser on the phone, then run the command again.',
      });
    }
    if (!device && (id === 'local' || id.startsWith('local:'))) {
      if (!this.#has('local')) {
        const { message, hint } = startedWithout('local');
        throw new ToolError('target_not_found', message, { hint });
      }
    } else if (!device) {
      const failure = this.#sources.find((source) => source.failure && source.driver.name !== 'local')?.failure;
      if (failure) throw failure;
      if (seen) throw disconnected(seen);
    }
    throw new ToolError('target_not_found', `There is no target "${id}"`, {
      details: { known: targets.map((found) => found.id) },
    });
  }

  /** The only browser of a device, or undefined when none of its targets is ready. */
  #browserOf(serial: string): TargetDescriptor | undefined {
    const target = onlyBrowserAmong(this.#targets().filter((found) => found.serial === serial));
    const device = this.#devices().find((found) => found.serial === serial);
    if (target && device?.error) {
      // Another browser of this PC may start later, and the same command would then have to choose.
      const { code, message, hint } = device.error;
      throw new ToolError(code, message, { hint: `${hint} Or choose the one that is ready: "-t ${target.id}".` });
    }
    return target;
  }
}

/**
 * The only browser among these targets, or undefined when there is no target at all. Never a WebView, even alone: once
 * the browser is closed, the same command would act on the page of an application.
 */
function onlyBrowserAmong(targets: TargetDescriptor[]): TargetDescriptor | undefined {
  const [target, ...others] = targets.filter(({ id }) => !isWebView(id));
  if (others.length > 0) throw ambiguous(targets);
  if (!target && targets.length > 0) throw onlyInApplications(targets);
  return target;
}

function ambiguous(targets: TargetDescriptor[]): ToolError {
  const candidates = targets.map(({ id }) => id);
  return new ToolError('target_ambiguous', `Several targets are ready: ${candidates.join(', ')}`, {
    details: { candidates },
  });
}

function onlyInApplications(targets: TargetDescriptor[]): ToolError {
  const candidates = targets.map(({ id }) => id);
  const serials = [...new Set(targets.map(({ serial }) => serial))];
  const choices = candidates.map((id) => `"-t ${id}"`).join(' or ');
  const where = `the phone${serials.length > 1 ? 's' : ''} ${serials.join(', ')}`;
  return new ToolError('browser_not_running', `No browser can be used on ${where}`, {
    hint: 'Open a browser there, or bring it to the front, then run the command again. To use the page of an '
      + `application instead, pass ${choices}.`,
    details: { candidates },
  });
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

export function disconnected({ serial }: TargetDescriptor): ToolError {
  return new ToolError('device_offline', `The phone ${serial} is no longer connected`, { retryable: true });
}

function problemOf({ serial, state, hint, error }: DeviceStatus): ToolError {
  if (error) return new ToolError(error.code, error.message, error);
  switch (state) {
    case 'unauthorized':
      return new ToolError('device_unauthorized', `The phone ${serial} has not authorized this computer`, { hint });
    case 'locked':
      return new ToolError('device_locked', `The phone ${serial} is locked`, { hint });
    case 'offline':
      return new ToolError('device_offline', `The phone ${serial} is offline`, { hint, retryable: true });
    default:
      return new ToolError('browser_not_running', `No browser can be used on the phone ${serial}`, { hint });
  }
}
