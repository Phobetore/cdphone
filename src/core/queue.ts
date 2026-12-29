/** Does one thing at a time, in the order in which they are asked for. */
export class Queue {
  #last: Promise<void> = Promise.resolve();

  /** Gives what the work gives, once its turn has come. A work that fails does not stop the next one. */
  add<T>(work: () => Promise<T>): Promise<T> {
    const result = this.#last.then(work);
    this.#last = result.then(() => {}, () => {});
    return result;
  }

  /** Resolves once all that was asked for so far has ended. */
  get idle(): Promise<void> {
    return this.#last;
  }
}
