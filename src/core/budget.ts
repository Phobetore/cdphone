import { setTimeout as sleep } from 'node:timers/promises';
import { isTimeout, ToolError, withTimeout } from './errors.js';

/** What an operation is doing, the time it has left for all of its steps, and the signal that ends it before that. */
export class Budget {
  readonly #ms: number;
  readonly #end: number;
  readonly signal: AbortSignal | undefined;
  step: string;
  hint: string | undefined;

  constructor(step: string, ms: number, { hint, signal }: { hint?: string; signal?: AbortSignal } = {}) {
    this.step = step;
    this.#ms = ms;
    this.#end = performance.now() + ms;
    this.hint = hint;
    this.signal = signal;
  }

  /** At least 1. Throws once the time is up, or the signal aborted. */
  get left(): number {
    const left = Math.ceil(this.#end - performance.now());
    if (left <= 0 || this.signal?.aborted) throw this.spent();
    return left;
  }

  get isSpent(): boolean {
    // A timer can fire a little early.
    return performance.now() > this.#end - 5;
  }

  /**
   * Gives what the work gives within the time left, and within "limitMs" if it is shorter. Once the time is up, the
   * work does not even start: nobody would listen to its failure.
   */
  async wait<T>(work: () => Promise<T>, step = this.step, limitMs = Infinity): Promise<T> {
    const { left } = this;
    return withTimeout(work(), Math.min(limitMs, left), step, this.signal);
  }

  /** Waits for a moment before another attempt. If the signal ends it, the next use of the budget tells why. */
  async pause(ms: number): Promise<void> {
    await sleep(Math.min(ms, this.left), undefined, { signal: this.signal }).catch(() => {});
  }

  /** What to throw when the operation cannot go on: the reason of the signal, or else a timeout. */
  spent(): unknown {
    if (this.signal?.aborted) return this.signal.reason;
    return new ToolError('timeout', `${this.step} did not finish within ${this.#ms} ms`, { hint: this.hint });
  }

  /** What to throw in place of a failure. A step that is out of time only knows the time that was left for it. */
  reasonFor(e: unknown): unknown {
    return isTimeout(e) ? this.spent() : e;
  }
}
