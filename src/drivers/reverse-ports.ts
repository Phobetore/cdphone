import type { Adb } from '../adb/adb.js';
import { ToolError, toToolError } from '../core/errors.js';
import { shellArgument } from '../core/shell.js';

const RETRY_DELAY_MS = 10_000;
/** The addresses of localhost that adb tries, to reach a server of this computer. */
const ADB_HOSTS = process.platform === 'win32' ? ['127.0.0.1'] : ['127.0.0.1', '::1'];

interface Options {
  adb: Adb;
  serial: string;
  /** Whether every phone needs this port, and not only this one. */
  isForAll: (port: number) => boolean;
  now: () => number;
  /** Called when "opened" has changed. Never rejects. */
  save: () => Promise<void>;
}

/**
 * The ports of the localhost of one phone that lead to this computer. Those that another tool has opened are used when
 * they lead to the same place, and are neither replaced nor closed.
 */
export class ReversePorts {
  /** Those that cdphone has opened, each with the port of this computer where it leads. */
  readonly #opened = new Map<number, number>();
  /** The same for a service that was killed. */
  readonly #leftovers = new Map<number, number>();
  /** Why the phone refuses some ports, and when to try again. */
  readonly #refusals = new Map<number, { error: ToolError; retryAt: number }>();
  #turn: Promise<unknown> = Promise.resolve();
  #isClosed = false;

  constructor(private readonly opts: Options) {}

  /** What has to be closed one day. */
  get opened(): ReadonlyMap<number, number> {
    return new Map([...this.#leftovers, ...this.#opened]);
  }

  /** Notes a port opened by a service that was killed, which is closed as soon as the phone is reached. */
  addLeftover(port: number, hostPort: number): void {
    this.#leftovers.set(port, hostPort);
  }

  /**
   * Makes each of these ports of the phone lead to the given port of this computer. Gives the port of this computer
   * where each one leads, which is its own number when another tool has opened it, or the reason of the phone if it
   * refuses. Such a port is only asked for again after a while, unless "insist" is set. Rejects when the phone cannot
   * be reached.
   */
  open(wanted: ReadonlyMap<number, number>, { insist = false } = {}): Promise<Map<number, number | ToolError>> {
    return this.#inTurn(async () => {
      const outcomes = new Map<number, number | ToolError>();
      if (this.#isClosed || wanted.size + this.#leftovers.size === 0) return outcomes;
      let found: Map<number, string>;
      try {
        found = await this.#list();
      } catch (e) {
        const error = toToolError(e);
        if (isOutOfReach(error)) throw error;
        // The phone can still open the pages that are not on this computer.
        for (const [port, hostPort] of wanted) {
          outcomes.set(port, refused(port, this.#useAnother(port, hostPort), error));
        }
        return outcomes;
      }
      await this.#close(this.#leftovers, found);
      for (const [port, hostPort] of wanted) {
        const refusal = this.#refusals.get(port);
        if (refusal && !insist && !found.has(port) && this.opts.now() < refusal.retryAt) {
          outcomes.set(port, refusal.error);
          continue;
        }
        const outcome = await this.#openOne(port, hostPort, found.get(port));
        outcomes.set(port, outcome);
        if (outcome instanceof ToolError) {
          this.#refusals.set(port, { error: outcome, retryAt: this.opts.now() + RETRY_DELAY_MS });
        } else {
          this.#refusals.delete(port);
        }
      }
      return outcomes;
    });
  }

  /** Closes what cdphone has opened. Nothing is opened afterwards. */
  close(): Promise<void> {
    this.#isClosed = true;
    return this.#inTurn(async () => {
      if (this.opened.size === 0) return;
      const found = await this.#list();
      await this.#close(this.#leftovers, found);
      await this.#close(this.#opened, found);
    });
  }

  /** To be called when the phone may have changed its mind. */
  forgetRefusals(): void {
    this.#refusals.clear();
  }

  /** To be called when the phone is unplugged: adb has then closed its ports. */
  forget(): void {
    this.#refusals.clear();
    if (this.opened.size === 0) return;
    this.#opened.clear();
    this.#leftovers.clear();
    void this.opts.save();
  }

  /** Asked each time: adb closes these ports without a word when the connection is lost, even for a moment. */
  #list(): Promise<Map<number, string>> {
    return this.opts.adb.listReverses(this.opts.serial);
  }

  /** One thing at a time: a port that has just been opened must not look like that of another tool. */
  #inTurn<T>(work: () => Promise<T>): Promise<T> {
    const done = this.#turn.then(work);
    this.#turn = done.catch(() => {});
    return done;
  }

  /** Gives the same as "open", for one port. "to" is where it leads already. */
  async #openOne(port: number, hostPort: number, to: string | undefined): Promise<number | ToolError> {
    const { adb, serial, save } = this.opts;
    if (to === undefined) {
      // Noted first, because the phone can open the port without its answer coming back.
      this.#opened.set(port, hostPort);
      await save();
      try {
        await adb.reverse(serial, port, hostPort);
        return hostPort;
      } catch (e) {
        const error = toToolError(e);
        if (isOutOfReach(error)) throw error;
        this.#opened.delete(port);
        await save();
        if (!error.message.includes('cannot rebind')) return refused(port, this.#useAnother(port, hostPort), error);
        // Opened just now by another tool, or by cdphone when the same phone is connected by USB and over Wi-Fi.
        to = (await this.#list()).get(port);
        if (to === undefined) return refused(port, this.#useAnother(port, hostPort), error);
      }
    }
    const expected = this.#opened.get(port) ?? hostPort;
    if (to === `tcp:${expected}`) return expected;
    if (this.#opened.delete(port)) await save();
    return to === `tcp:${port}` ? port : leadsElsewhere(port, this.#useAnother(port, hostPort), to, serial);
  }

  /** Closes these ports, except those that lead elsewhere by now. */
  async #close(ports: Map<number, number>, found: Map<number, string>): Promise<void> {
    if (ports.size === 0) return;
    const { adb, serial, save } = this.opts;
    for (const [port, hostPort] of ports) {
      if (found.get(port) === `tcp:${hostPort}`) {
        await adb.removeReverse(serial, port);
        found.delete(port);
      }
      ports.delete(port);
    }
    await save();
  }

  /**
   * A port that leads to itself is that of the files that cdphone serves. The others are those of the user's servers,
   * and come from android.reversePorts when they are for every phone.
   */
  #useAnother(port: number, hostPort: number): string {
    const restart = 'then run "cdphone down" and "cdphone up".';
    if (port === hostPort) return `set serve.port to another port in cdphone.config.json, ${restart}`;
    const change = 'start the server on another port';
    if (!this.opts.isForAll(port)) return `${change}.`;
    return `${change}, change it in android.reversePorts of cdphone.config.json too, ${restart}`;
  }
}

/** The command that closes a port of the phone, for the user to type. */
function removalOf(serial: string, port: number): string {
  return `adb -s ${shellArgument(serial)} reverse --remove tcp:${port}`;
}

/**
 * Why adb does not reach a server of this computer through a port that another tool has opened on the phone, and what
 * to do. Undefined when it does, or when there is no server. "hosts" are the addresses of localhost where the server
 * answers.
 */
export function missedByAdb(
  serial: string,
  port: number,
  hosts: string[],
): { reason: string; hint: string } | undefined {
  if (hosts.length === 0 || hosts.some((host) => ADB_HOSTS.includes(host))) return undefined;
  return {
    reason: `the server on port ${port} of this computer only listens on ::1, which the "adb reverse" already set for `
      + 'this port does not reach',
    hint: `Run "${removalOf(serial, port)}", then this command again: cdphone then opens the port itself, and reaches `
      + '::1 too. Or start the server on 127.0.0.1.',
  };
}

/** Whether the phone itself does not answer. The other problems are those of one port. */
function isOutOfReach({ code }: ToolError): boolean {
  return code === 'device_offline' || code === 'device_unauthorized' || code === 'timeout';
}

const problemWith = (port: number) => `The phone cannot reach port ${port} of this computer`;

/** "useAnother" is the end of the advice, for a port that cannot be freed. */
function refused(port: number, useAnother: string, error: ToolError): ToolError {
  const { code, message, retryable, details } = error;
  if (code !== 'port_in_use') return new ToolError(code, `${problemWith(port)}: ${message}`, error);
  const [reason, hint] = /permission denied/i.test(message)
    ? [`Android does not let adb open port ${port}`, 'Only the ports from 1024 up can be used there: ']
    : ['this port is already in use on the phone', 'Close the application of the phone that uses it, or '];
  return new ToolError('device_port_unavailable', `${problemWith(port)}: ${reason}`, {
    hint: hint + useAnother, retryable, details,
  });
}

function leadsElsewhere(port: number, useAnother: string, to: string, serial: string): ToolError {
  const reason = `another tool makes port ${port} of the phone lead to ${to}`;
  return new ToolError('device_port_unavailable', `${problemWith(port)}: ${reason}`, {
    hint: `If nothing needs it any more, run "${removalOf(serial, port)}". Or ${useAnother}`,
  });
}
