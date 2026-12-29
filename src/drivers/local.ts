import { arch, cpus, release, version } from 'node:os';
import { getVersion, type CdpVersion } from '../cdp/http.js';
import type { Config } from '../core/config.js';
import { ToolError, toToolError } from '../core/errors.js';
import {
  findChrome, launchChrome, nameOfBrowser, sweepOrphanBrowsers, type LaunchedChrome,
} from './local-chrome.js';
import type { Capabilities, DeviceStatus, Driver, ScanResult, TargetDescriptor, TargetHandle } from './types.js';

const SERIAL = 'local';
const LAUNCH_LIMIT_MS = 15_000;
/** The least time that a browser has to give its first answer, however long it took to open its port. */
const FIRST_ANSWER_LIMIT_MS = 3000;
/** The longest time before the result of a launch is known. */
export const START_LIMIT_MS = LAUNCH_LIMIT_MS + FIRST_ANSWER_LIMIT_MS;
const RELAUNCH_DELAY_MS = 30_000;
const ANSWER_LIMIT_MS = 5000;

const CAPABILITIES: Capabilities = {
  cdp: true, eval: true, screenshot: ['page'], touch: 'synthetic',
};

interface Slot {
  readonly backend: string;
  browser?: { chrome: LaunchedChrome; version: CdpVersion; path: string };
  /** Why the last launch failed, and when to try another one. */
  failure?: { error: ToolError; retryAt: number };
}

interface LocalOptions {
  /** Where the browsers keep their profiles. No other program may use this directory. */
  profileRoot: string;
  /** The time allowed for a browser to open its port. It answers within what is left of it, or a little later. */
  launchTimeoutMs?: number;
  /** The time allowed for a browser left behind to give each of its answers. */
  sweepTimeoutMs?: number;
}

/** Runs one browser of this computer for each graphics backend. */
export function createLocalDriver(cfg: Config['local'], opts: LocalOptions): Driver {
  return new LocalDriver(cfg, opts);
}

class LocalDriver implements Driver {
  readonly name = 'local';
  readonly #slots: Slot[];
  #sweep: Promise<void> | undefined;
  #removals: Promise<unknown> = Promise.resolve();
  #scan: Promise<ScanResult> | undefined;
  #hasFailed = false;
  #stopped = false;

  constructor(private readonly cfg: Config['local'], private readonly opts: LocalOptions) {
    this.#slots = [...new Set(cfg.backends)].map((backend) => ({ backend }));
  }

  /** A browser that cannot be launched does not make this fail: scan reports it. */
  async start(): Promise<void> {
    await this.scan();
  }

  async scan(): Promise<ScanResult> {
    if (this.#stopped) return { devices: [], targets: [] };
    // Only once, before any launch. It can take a minute if one of the browsers left is frozen.
    this.#sweep ??= this.#sweepAll();
    // Two scans at once would both launch the missing browsers.
    this.#scan ??= this.#scanAll().finally(() => { this.#scan = undefined; });
    return this.#scan;
  }

  async acquire(id: string): Promise<TargetHandle> {
    const slot = this.#slots.find(({ backend }) => id === `${SERIAL}:${backend}`);
    if (!slot) throw new ToolError('target_not_found', `There is no target ${id} on this computer`);
    const unsupported = (action: string) => async (): Promise<never> => {
      throw new ToolError('unsupported_on_target', `${id} cannot ${action}`);
    };
    return {
      descriptor: this.#describe(slot.backend, browserOf(slot)),
      deviceName: this.#slots.length === 1 ? 'this computer' : undefined,
      cdpBase: async () => browserOf(slot).chrome.base,
      wake: async () => {},
      isLocked: async () => false,
      openUrl: unsupported('open an address without the DevTools Protocol'),
      deviceInfo: async () => ({ os: version(), release: release(), arch: arch(), cpu: cpus()[0]?.model.trim() }),
      screenCapture: unsupported('capture the whole screen'),
    };
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    await this.#scan?.catch(() => {});
    for (const slot of this.#slots) this.#discard(slot);
    await Promise.all([this.#removals, this.#sweep]);
    // A browser can open its port long after its launch was given up, when another program has started it.
    if (this.#hasFailed) await this.#sweepAll();
  }

  /** Closes every browser that it finds. If it fails, the leftovers wait for the next start. */
  async #sweepAll(): Promise<void> {
    await sweepOrphanBrowsers(this.opts.profileRoot, this.opts.sweepTimeoutMs).catch(() => {});
  }

  async #scanAll(): Promise<ScanResult> {
    if (this.#slots.length === 0) return { devices: [], targets: [] };
    await Promise.all(this.#slots.map((slot) => this.#keepRunning(slot)));

    const targets = this.#slots.flatMap(({ backend, browser }) => (browser ? this.#describe(backend, browser) : []));
    const status: DeviceStatus = {
      serial: SERIAL, label: 'This computer', driver: 'local', state: targets.length > 0 ? 'ready' : 'unavailable',
    };
    const error = this.#slots.find(({ failure }) => failure)?.failure?.error;
    if (error) Object.assign(status, { hint: error.hint, error: error.toBody() });
    return { devices: [status], targets };
  }

  #describe(backend: string, { version: { Browser }, path }: NonNullable<Slot['browser']>): TargetDescriptor {
    const [product = '', number = ''] = Browser.split('/');
    return {
      id: `${SERIAL}:${backend}`,
      driver: 'local',
      serial: SERIAL,
      browser: { slug: backend, name: nameOfBrowser(path, product), version: number },
      ...(this.cfg.headless && { headless: true }),
      capabilities: CAPABILITIES,
    };
  }

  async #keepRunning(slot: Slot): Promise<void> {
    if (slot.browser && await isRunning(slot.browser)) return;
    this.#discard(slot);
    if (slot.failure && Date.now() < slot.failure.retryAt) return;
    try {
      slot.browser = await this.#launch(slot.backend);
      slot.failure = undefined;
    } catch (e) {
      this.#hasFailed = true;
      slot.failure = { error: toToolError(e), retryAt: Date.now() + RELAUNCH_DELAY_MS };
    }
  }

  async #launch(backend: string): Promise<Slot['browser']> {
    const { profileRoot, launchTimeoutMs: timeoutMs = LAUNCH_LIMIT_MS } = this.opts;
    const deadline = Date.now() + timeoutMs;
    const chromePath = findChrome(this.cfg.chromePath);
    const chrome = await launchChrome({
      chromePath,
      headless: this.cfg.headless,
      backend,
      timeoutMs,
      profileRoot,
      onCleanUp: (work) => this.#finishLater(work),
    });
    try {
      const version = await getVersion(chrome.base, Math.max(FIRST_ANSWER_LIMIT_MS, deadline - Date.now()));
      return { chrome, version, path: chromePath };
    } catch (e) {
      this.#finishLater(chrome.kill());
      if (toToolError(e).code !== 'timeout') throw e;
      throw new ToolError('timeout', `${chromePath} opened its debugging port, but did not answer in time`, {
        hint: 'This computer may be too busy: run the command again in a minute.',
      });
    }
  }

  #discard(slot: Slot): void {
    if (!slot.browser) return;
    this.#finishLater(slot.browser.chrome.kill());
    slot.browser = undefined;
  }

  /** Only stop waits for it: removing the profile of a dead browser can take several seconds on Windows. */
  #finishLater(removal: Promise<void>): void {
    this.#removals = Promise.all([this.#removals, removal]);
  }
}

function browserOf({ backend, browser, failure }: Slot): NonNullable<Slot['browser']> {
  if (browser?.chrome.isRunning()) return browser;
  throw failure?.error ?? new ToolError('browser_not_running', `The browser of ${SERIAL}:${backend} is not running`, {
    hint: 'cdphone starts it again within a few seconds. Run the command again.',
    retryable: true,
  });
}

/** The address holds an identifier unique to each launch, which tells another browser on the same port. */
async function isRunning({ chrome, version: launched }: NonNullable<Slot['browser']>): Promise<boolean> {
  if (!chrome.isRunning()) return false;
  try {
    const { webSocketDebuggerUrl } = await getVersion(chrome.base, ANSWER_LIMIT_MS);
    return webSocketDebuggerUrl === launched.webSocketDebuggerUrl;
  } catch (e) {
    // A browser too busy to answer keeps its pages, unless it has ended meanwhile.
    return toToolError(e).code === 'timeout' && chrome.isRunning();
  }
}
