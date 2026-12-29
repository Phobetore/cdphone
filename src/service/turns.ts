import { Budget } from '../core/budget.js';
import { withTimeout } from '../core/errors.js';

/** A queue where each one only waits for its turn as long as its budget allows. */
export class Turns {
  #last: Promise<unknown> = Promise.resolve();

  /** "step" and "hint" are what to say to those whose time runs out before their turn. */
  constructor(private readonly step: string, private readonly hint: string) {}

  async take<T>(budget: Budget, work: () => Promise<T>): Promise<T> {
    const { left, signal } = budget;
    const wait = new Budget(this.step, left, { hint: this.hint, signal });
    const before = this.#last;
    let finish = () => {};
    const finished = new Promise<void>((resolve) => { finish = resolve; });
    this.#last = before.then(() => finished);
    try {
      await withTimeout(before, left, wait.step, signal).catch(() => { throw wait.spent(); });
      return await work();
    } finally {
      finish();
    }
  }
}
