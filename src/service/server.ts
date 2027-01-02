import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Adb, findAdb, realExec, withoutAdb, type Exec } from '../adb/adb.js';
import { serverAddress, type ServerAddress } from '../adb/server.js';
import type { Config } from '../core/config.js';
import { fail, ok, type Ok } from '../core/envelope.js';
import { hintFor, LESS_DATA, settlesWithin, ToolError, toToolError, withTimeout } from '../core/errors.js';
import { createServer } from '../core/http.js';
import { listenOnLocalhost } from '../core/ports.js';
import { Queue } from '../core/queue.js';
import {
  clearState, PHONE_RECORDS, readState, savedPorts, savedTabs, stateDir, writeState, type KnownTab,
} from '../core/state.js';
import { excerptOf } from '../core/text.js';
import { isObject } from '../core/values.js';
import { version } from '../core/version.js';
import { createAndroidDriver } from '../drivers/android.js';
import { createLocalDriver, START_LIMIT_MS } from '../drivers/local.js';
import type { Driver } from '../drivers/types.js';
import { startGateway, type Gateway } from '../gateway/gateway.js';
import { startRelay, type Relay } from '../serve/relay.js';
import { startStaticServer, type StaticServer } from '../serve/static.js';
import type { Answers, ListedTarget, ServiceStatus } from './answers.js';
import type { Body, ToServe } from './body.js';
import { STOPPING } from './client.js';
import { createTargetCommands, type Command } from './commands.js';
import { CurrentPage } from './current-page.js';
import type { Call } from './on-target.js';
import { Registry } from './registry.js';

export interface RunningService {
  controlPort: number;
  token: string;
  /** Resolves once the service has stopped, whoever asked for it. */
  stopped: Promise<void>;
  /** Never rejects: what went wrong is in the log. */
  stop(): Promise<void>;
}

interface ServiceOptions {
  config: Config;
  cwd: string;
  /** Those of the configuration by default. */
  drivers?: Driver[];
  /** Runs the commands of adb. By default, with the adb of the configuration, or the one found on this computer. */
  adbExec?: Exec;
  /** Where the server of adb listens. By default, the one that this adb uses, and none with an "adbExec". */
  adbServer?: ServerAddress;
  /** That of the service itself by default. */
  program?: Program;
  log: (line: string) => void;
}

/** A file of the program that the service runs, which ends once this file has been gone for longer than an update. */
export interface Program { file: string; goneLimitMs: number }

const REFRESH_INTERVAL_MS = 2000;
const REFRESH_LIMIT_MS = 3000;
// The first command can come right after the first look, and has to be told why the browser of this computer did not
// start.
const FIRST_REFRESH_LIMIT_MS = START_LIMIT_MS + 1000;
const DRIVER_STOP_LIMIT_MS = 30_000;
const CLOSE_LIMIT_MS = 1000;
/** npm removes the files of cdphone to update it, and can then have to download the next ones. */
const OWN_PROGRAM: Program = { file: fileURLToPath(import.meta.url), goneLimitMs: 30_000 };
const MAX_BODY = 16 * 1024 * 1024;
const CLEAN_UP_HINT = 'Run "cdphone down" again, with the phone connected, to clean up what is left.';

/** The answer to a request that does not lead to any command. */
class Refusal extends ToolError {
  constructor(readonly status: number, message: string, hint?: string) {
    super('bad_usage', message, { hint });
  }
}

export async function startService(opts: ServiceOptions): Promise<RunningService> {
  const { config } = opts;
  const { dir, ...how } = config.serve;
  const files = dir === null ? undefined : await startStaticServer({ root: dir, ...how });
  const drivers = opts.drivers ?? createDrivers(opts, files ? [files.port] : []);
  const service = new Service({ ...opts, drivers }, files, await savedPorts.read(), await savedTabs.read());
  try {
    await service.start();
  } catch (e) {
    await service.stop();
    throw e;
  }
  return service;
}

function createDrivers({ config, adbExec, adbServer, log }: ServiceOptions, reversePorts: number[]): Driver[] {
  const { local, android, timeouts } = config;
  const drivers: Driver[] = [];
  if (local.enabled) drivers.push(createLocalDriver(local, { profileRoot: join(stateDir(), 'profiles') }));
  if (android.enabled) {
    const adbPath = findAdb(android.adbPath);
    const exec = adbExec ?? (adbPath === null ? undefined : realExec(adbPath));
    const server = adbExec ? adbServer : serverAddress();
    drivers.push(!exec ? driverWithoutAdb(android.adbPath) : createAndroidDriver({
      adb: new Adb(exec, timeouts.adbMs, { server, log }),
      reversePorts,
      ...PHONE_RECORDS,
      log,
    }));
  }
  return drivers;
}

/** Says that adb is missing in place of the phones. The browser of this computer does not need it. */
function driverWithoutAdb(adbPath: string | null): Driver {
  const failure = async (): Promise<never> => {
    throw withoutAdb(adbPath, ' Then run "cdphone down" and "cdphone up".');
  };
  return { name: 'android', start: async () => {}, scan: failure, acquire: failure, stop: async () => {} };
}

class Service implements RunningService {
  readonly token = randomBytes(32).toString('hex');
  readonly stopped: Promise<void>;
  controlPort = 0;
  readonly #startedAt = new Date().toISOString();
  readonly #registry: Registry;
  readonly #commands: Map<string, Command>;
  readonly #server = createServer({ requireHostHeader: false }, (req, res) => {
    this.#answer(req, res).catch((e: unknown) => {
      this.opts.log(`a command could not be answered: ${toToolError(e).message}`);
      res.destroy();
    });
  });
  readonly #gateways = new Map<string, Gateway>();
  /** Why some targets have no gateway, so that each reason is only written once. */
  readonly #problems = new Map<string, string>();
  /** Kept when a target goes away, for its console to go on when it comes back. */
  readonly #pages = new Map<string, CurrentPage>();
  /** What leads the phones to the servers of this computer, by the port of the server. */
  readonly #relays = new Map<number, Promise<Relay>>();
  /** How many commands are in progress. */
  #running = 0;
  readonly #ending = new AbortController();
  #files: StaticServer | undefined;
  readonly #serving = new Queue();
  readonly #savingTabs = new Queue();
  readonly #reconciling = new Queue();
  #release: Promise<string[]> | undefined;
  #closing: Promise<void> | undefined;
  #noteStopped = () => {};

  constructor(
    private readonly opts: ServiceOptions & { drivers: Driver[] },
    files: StaticServer | undefined,
    ports: Record<string, number>,
    /** The tabs of the phones that cdphone has opened, by target id. */
    private readonly tabs: Record<string, KnownTab>,
  ) {
    const { config, cwd, drivers, log } = opts;
    this.#files = files;
    this.stopped = new Promise((resolve) => { this.#noteStopped = resolve; });
    this.#registry = new Registry(drivers, {
      aliases: config.aliases,
      basePort: config.gateway.basePort,
      ports,
      savePorts: savedPorts.write,
    });
    const listTargets = () => this.#listTargets();
    const commands: { [C in keyof Answers]: Command<C> } = {
      ...createTargetCommands({
        config,
        cwd,
        registry: this.#registry,
        serve: (wanted, call) => this.#serve(wanted, call),
        portForPhones: (port) => this.#portForPhones(port),
        listTargets,
        portInUse: (id) => {
          const gateway = this.#gateways.get(id);
          return gateway?.isInUse ? gateway.port : undefined;
        },
        pageOf: (id) => this.#pageOf(id),
        isStopping: () => this.#isStopping,
        log,
      }),
      status: async ({ devices, usual }) => ({
        version,
        pid: process.pid,
        startedAt: this.#startedAt,
        controlPort: this.controlPort,
        serve: this.#served,
        drivers: [...new Set(drivers.map(({ name }) => name))],
        targets: listTargets(),
        ...(devices === true && { devices: this.#registry.list().devices }),
        ...(typeof usual === 'string' && { usualProblem: this.#registry.problemWith(usual) }),
      }),
      devices: async () => {
        await this.#refresh(REFRESH_LIMIT_MS);
        return { devices: this.#registry.list().devices, targets: listTargets() };
      },
      shutdown: async () => ({ warnings: await this.#releaseAll() }),
    };
    this.#commands = new Map(Object.entries(commands));
  }

  async start(): Promise<void> {
    await this.#openConfiguredPorts();
    await this.#refresh(FIRST_REFRESH_LIMIT_MS);
    this.controlPort = await listenOnLocalhost(this.#server, 0);
    const { token, controlPort } = this;
    await writeState({ pid: process.pid, controlPort, token, startedAt: this.#startedAt, version });
    void this.#watch();
  }

  stop(): Promise<void> {
    this.#closing ??= this.#close();
    return this.#closing;
  }

  get #isStopping(): boolean {
    return this.#ending.signal.aborted;
  }

  async #watch(): Promise<void> {
    const { program: { file, goneLimitMs } = OWN_PROGRAM, log } = this.opts;
    let goneSince: number | undefined;
    while (!this.#isStopping) {
      await sleep(REFRESH_INTERVAL_MS, undefined, { signal: this.#ending.signal }).catch(() => {});
      await this.#refresh(REFRESH_LIMIT_MS);
      goneSince = existsSync(file) ? undefined : goneSince ?? performance.now();
      const isInUse = this.#running > 0 || [...this.#gateways.values()].some((gateway) => gateway.isInUse);
      if (goneSince !== undefined && performance.now() - goneSince > goneLimitMs && !isInUse) {
        log(`stopping because cdphone was removed: ${file} is gone`);
        void this.stop();
      }
    }
  }

  /** Never rejects. What a device says after the limit is taken into account the next time. */
  async #refresh(limitMs: number): Promise<void> {
    if (this.#isStopping) return;
    await settlesWithin(this.#registry.refresh(), limitMs);
    await this.#reconciling.add(() => this.#reconcile());
  }

  /** Opens a gateway for each target found, and closes what belongs to the targets that are gone. Never rejects. */
  async #reconcile(): Promise<void> {
    if (this.#isStopping) return;
    const targets = this.#listTargets();
    const isGone = ([id]: [string, unknown]) => !targets.some((target) => target.id === id);
    await Promise.all([
      ...targets.map((target) => this.#openGateway(target)),
      ...[...this.#gateways].filter(isGone).map(([id, gateway]) => {
        this.#gateways.delete(id);
        this.opts.log(`${id}: the target is gone`);
        return gateway.close();
      }),
      ...[...this.#pages].filter(isGone).map(([, page]) => page.release()),
    ]);
  }

  async #openGateway({ id, driver }: ListedTarget): Promise<void> {
    if (this.#gateways.has(id)) return;
    const { config: { gateway: { metricsOverride, raw } }, log } = this.opts;
    try {
      const gateway = await startGateway({
        port: await this.#registry.portFor(id),
        handle: await this.#registry.handle(id),
        noteClient: () => this.#registry.use(id),
        metricsOverride: driver === 'local' ? 'pass' : metricsOverride,
        raw,
        log,
      });
      this.#gateways.set(id, gateway);
      this.#problems.delete(id);
      log(`${id}: ready at http://127.0.0.1:${gateway.port}`);
    } catch (e) {
      const { message } = toToolError(e);
      if (this.#problems.get(id) !== message) log(`${id}: no gateway for this target: ${message}`);
      this.#problems.set(id, message);
    }
  }

  #listTargets(): ListedTarget[] {
    return this.#registry.list().targets.map(({ alias, ...target }) => ({
      ...target,
      // The port given to a target does not lead to it as long as another program uses it.
      gatewayPort: this.#gateways.get(target.id)?.port ?? null,
      ...(alias !== undefined && { alias }),
    }));
  }

  get #served(): ServiceStatus['serve'] {
    if (!this.#files) return null;
    const { root, port, isImplicit } = this.#files;
    return { dir: root, port, ...(isImplicit && { isImplicit }) };
  }

  /** Never replaces what is served: a page may still be loading files from there. */
  #serve(wanted: ToServe | undefined, call: Call): Promise<StaticServer | undefined> {
    // One at a time: two commands can each bring a directory.
    return this.#serving.add(async () => {
      if (this.#files || !wanted) return this.#files;
      if (this.#isStopping) throw new ToolError('service_not_running', STOPPING);
      const { dir, ...how } = wanted;
      const started = await startStaticServer({ root: dir, ...how });
      this.#files = started;
      const { root, port } = started;
      this.opts.log(`${root} is served at http://localhost:${port}/`);
      call.note(`The service now serves ${root}, until "cdphone down".`);
      // This makes every phone open the port, even those that come later. "open" only waits for its own.
      for (const driver of this.opts.drivers) driver.reverse?.(port).catch(() => {});
      return started;
    });
  }

  async #openConfiguredPorts(): Promise<void> {
    const { drivers, config: { android: { reversePorts } } } = this.opts;
    for (const driver of drivers) {
      if (!driver.reverse) continue;
      for (const port of reversePorts) await driver.reverse(port, await this.#portForPhones(port));
    }
  }

  async #portForPhones(port: number): Promise<number> {
    if (port === this.#files?.port) return port;
    if (this.#isStopping) throw new ToolError('service_not_running', STOPPING);
    let relay = this.#relays.get(port);
    if (!relay) {
      relay = startRelay(port);
      this.#relays.set(port, relay);
      relay.catch(() => this.#relays.delete(port));
    }
    return (await relay).port;
  }

  #pageOf(id: string): CurrentPage {
    const known = this.#pages.get(id);
    if (known) return known;
    const log = (line: string) => this.opts.log(`${id}: ${line}`);
    // The browser of this computer ends with the service, and its tabs with it.
    const memory = { last: this.tabs[id], save: (tab: KnownTab) => this.#saveTab(id, tab) };
    const page = new CurrentPage(log, id.startsWith('local:') ? undefined : memory);
    this.#pages.set(id, page);
    return page;
  }

  /** One write at a time, so that the last one holds every tab. The page can be used even if it fails. */
  #saveTab(id: string, tab: KnownTab): void {
    if (this.tabs[id]?.id === tab.id && this.tabs[id].digest === tab.digest) return;
    this.tabs[id] = tab;
    this.#savingTabs.add(() => savedTabs.write(this.tabs)).catch((e: unknown) => {
      this.opts.log(`${id}: the next service will not find its tab again: ${toToolError(e).message}`);
    });
  }

  /** Lets go of everything, except the server of the commands. Gives what the user has to be told. */
  #releaseAll(): Promise<string[]> {
    this.#release ??= this.#releaseInOrder();
    return this.#release;
  }

  async #releaseInOrder(): Promise<string[]> {
    const warnings: string[] = [];
    const attempt = async (work: () => Promise<void>) => {
      try {
        await work();
      } catch (e) {
        const { code, message, hint } = toToolError(e);
        // The usual advice is about a command that failed, not about a service that stops.
        const warning = `${message}. ${hint === hintFor(code) ? CLEAN_UP_HINT : hint}`;
        warnings.push(warning);
        this.opts.log(warning);
      }
    };
    this.#ending.abort();
    await this.#reconciling.idle;
    // Their pages can have changed address by themselves since they were opened.
    await Promise.all([...this.#pages.values()].map((page) => page.remember()));
    await Promise.all([...this.#pages.values()].map((page) => page.release()));
    await this.#savingTabs.idle;
    await Promise.all([...this.#gateways.values()].map((gateway) => gateway.close()));
    await this.#serving.idle;
    await this.#files?.close();
    await Promise.allSettled([...this.#relays.values()].map(async (relay) => (await relay).close()));
    await Promise.all(this.opts.drivers.map((driver) => attempt(() => (
      withTimeout(driver.stop(), DRIVER_STOP_LIMIT_MS, `Stopping the ${driver.name} driver`)
    ))));
    await attempt(async () => {
      // Another service may have started since.
      if ((await readState())?.token === this.token) await clearState();
    });
    return warnings;
  }

  async #close(): Promise<void> {
    await this.#releaseAll();
    const closed = new Promise<void>((resolve) => { this.#server.close(() => resolve()); });
    await settlesWithin(closed, CLOSE_LIMIT_MS);
    this.#server.closeAllConnections();
    await closed;
    this.#noteStopped();
  }

  async #answer(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const { status, body } = await this.#run(req, res);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(body),
    }).end(body);
  }

  async #run(req: IncomingMessage, res: ServerResponse): Promise<{ status: number; body: string }> {
    const startedAt = Date.now();
    let target: string | undefined;
    let note: string | undefined;
    let stopUsing = () => {};
    const client = new AbortController();
    // Also emitted once the answer is sent, when nothing is left to end.
    res.on('close', () => client.abort(new ToolError('timeout', 'The client no longer waits for this command')));
    this.#running++;
    try {
      this.#authorize(req);
      const { url = '', method } = req;
      const [, name = ''] = /^\/v1\/(\w+)$/.exec(url) ?? [];
      const command = this.#commands.get(name);
      if (!command) throw new Refusal(404, `There is no command at ${excerptOf(url)}`);
      if (method !== 'POST') throw new Refusal(405, 'A command must be sent with the method POST');
      const body = await readBody(req);
      // The service ends once this answer is sent, or its client gone.
      if (name === 'shutdown') res.on('close', () => { void this.stop(); });
      else if (this.#isStopping) throw new ToolError('service_not_running', STOPPING);
      const data = await command(body, {
        signal: client.signal,
        noteTarget: (id) => {
          target = id;
          // A check of "doctor" leaves the phone as it is.
          if (body.isCheck === true) return;
          stopUsing();
          stopUsing = this.#registry.use(id);
        },
        note: (message) => { note = note === undefined ? message : `${note}\n${message}`; },
      });
      return { status: 200, body: toText(ok(data, { target, startedAt, note })) };
    } catch (e) {
      const status = e instanceof Refusal ? e.status : 200;
      target ??= toToolError(e).target;
      return { status, body: JSON.stringify(fail(e, { target, startedAt, note })) };
    } finally {
      this.#running--;
      stopUsing();
    }
  }

  #authorize({ headers: { host = '', origin, authorization = '' } }: IncomingMessage): void {
    const hosts = [`127.0.0.1:${this.controlPort}`, `localhost:${this.controlPort}`];
    // A web site can make its own name lead to this computer.
    if (!hosts.includes(host.toLowerCase())) {
      throw new Refusal(403, `The Host header must be ${hosts.join(' or ')}`);
    }
    if (origin !== undefined) throw new Refusal(403, 'A web page cannot send commands');
    // The comparison requires the same length on both sides, which digests always have.
    const digest = (text: string) => createHash('sha256').update(text).digest();
    if (!timingSafeEqual(digest(authorization), digest(`Bearer ${this.token}`))) {
      throw new Refusal(403, 'The Authorization header does not hold the token of this service', (
        `Send "Authorization: Bearer <token>". The token is in state.json, in ${stateDir()}.`
      ));
    }
  }
}

/** Fails when the answer is longer than the longest text that Node can make. */
function toText(answer: Ok<unknown>): string {
  try {
    return JSON.stringify(answer);
  } catch (e) {
    throw new ToolError('internal', `The answer cannot be sent: ${toToolError(e).message}`, { hint: LESS_DATA });
  }
}

async function readBody(req: IncomingMessage): Promise<Body> {
  const text = await new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      // What exceeds the limit is read all the same: a client cut off while it sends would not see the answer.
      if (size <= MAX_BODY) chunks.push(chunk);
    });
    req.on('end', () => {
      if (size <= MAX_BODY) resolve(Buffer.concat(chunks).toString('utf8'));
      else reject(new Refusal(413, `A command cannot be larger than ${MAX_BODY / 1024 / 1024} MiB`));
    });
    req.on('error', reject);
  });
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    // The reason that Node gives quotes a part of it, which can be a text to type.
    throw new Refusal(400, 'The command is not valid JSON');
  }
  if (isObject(body)) return body;
  throw new Refusal(400, 'The command must be a JSON object');
}
