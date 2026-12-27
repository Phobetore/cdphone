type Step = () => unknown;

export interface Cleanable { after(hook: () => Promise<void>): void }

const stepsOf = new WeakMap<Cleanable, Step[]>();
const pending = new Set<() => Promise<void>>();
const INTERRUPTED_LIMIT_MS = 20_000;

/**
 * Like t.after, except that the last step registered runs first, and that every step runs even if another one fails.
 * A browser launched in a temporary directory is thus stopped before the directory is removed.
 */
export function cleanUp(t: Cleanable, step: Step): void {
  const known = stepsOf.get(t);
  if (known) {
    known.push(step);
    return;
  }
  const steps = [step];
  stepsOf.set(t, steps);
  let running: Promise<void> | undefined;
  const run = () => running ??= runAll(steps).finally(() => pending.delete(run));
  pending.add(run);
  t.after(run);
}

async function runAll(steps: Step[]): Promise<void> {
  const errors: unknown[] = [];
  for (let next = steps.pop(); next; next = steps.pop()) {
    try {
      await next();
    } catch (e) {
      errors.push(e);
    }
  }
  if (errors.length > 1) throw new AggregateError(errors, 'Several cleanups failed');
  if (errors.length === 1) throw errors[0];
}

// Ctrl-C ends the test files before their hooks run, and does not reach the browsers, which have a process group of
// their own on Linux and macOS.
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    setTimeout(() => process.exit(1), INTERRUPTED_LIMIT_MS);
    void Promise.allSettled([...pending].map((run) => run())).then(() => process.exit(1));
  });
}
