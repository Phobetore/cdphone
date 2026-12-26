type Step = () => unknown;

export interface Cleanable { after(hook: () => Promise<void>): void }

const stepsOf = new WeakMap<Cleanable, Step[]>();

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
  t.after(async () => {
    const errors: unknown[] = [];
    for (const next of steps.reverse()) {
      try {
        await next();
      } catch (e) {
        errors.push(e);
      }
    }
    if (errors.length > 1) throw new AggregateError(errors, 'Several cleanups failed');
    if (errors.length === 1) throw errors[0];
  });
}
