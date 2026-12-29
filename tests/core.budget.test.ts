import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Budget } from '../src/core/budget.js';
import { ToolError } from '../src/core/errors.js';
import { failsWith } from './helpers/errors.js';

const never = () => new Promise<never>(() => {});

test('wait has a limit, that of the budget or a shorter one, and names the step', async () => {
  const budget = new Budget('It', 60_000);
  assert.equal(await budget.wait(async () => 7), 7);
  const isLate = failsWith('timeout', /^The look did not finish within 20 ms$/);
  await assert.rejects(budget.wait(never, 'The look', 20), isLate);
  await assert.rejects(new Budget('It', 20).wait(never), failsWith('timeout', /^It did not finish within \d+ ms$/));
});

test('no work begins once the time is up or the signal aborted, and the reason is told', async () => {
  const reason = new ToolError('timeout', 'nobody waits any more');
  for (const [budget, isExpected] of [
    [new Budget('It', 0, { hint: 'Wait.' }), (e: ToolError) => (
      failsWith('timeout', /^It did not finish within 0 ms$/)(e) && e.hint === 'Wait.'
    )],
    [new Budget('It', 60_000, { signal: AbortSignal.abort(reason) }), (e: ToolError) => e === reason],
  ] as const) {
    let hasBegun = false;
    await assert.rejects(budget.wait(async () => { hasBegun = true; }), isExpected);
    assert.equal(hasBegun, false);
    await assert.rejects(budget.pause(10), isExpected);
  }
});

test('pause ends with the budget or the signal, whichever comes first', async () => {
  const startedAt = performance.now();
  await new Budget('It', 20).pause(60_000);
  await new Budget('It', 60_000, { signal: AbortSignal.timeout(20) }).pause(60_000);
  assert.ok(performance.now() - startedAt < 10_000);
});

test('a step that is out of time gives the time and the hint of the whole operation', () => {
  const budget = new Budget('Starting', 500, { hint: 'Read the log.' });
  const { message, hint } = budget.reasonFor(new ToolError('timeout', 'It did not finish within 28 ms')) as ToolError;
  assert.deepEqual([message, hint], ['Starting did not finish within 500 ms', 'Read the log.']);
  const other = new Error('boom');
  assert.equal(budget.reasonFor(other), other);
});
