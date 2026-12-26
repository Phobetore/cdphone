import { ToolError } from './errors.js';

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

  /** What to throw when the operation cannot go on: the reason of the signal, or else a timeout. */
  spent(): unknown {
    if (this.signal?.aborted) return this.signal.reason;
    return new ToolError('timeout', `${this.step} did not finish within ${this.#ms} ms`, { hint: this.hint });
  }
}
