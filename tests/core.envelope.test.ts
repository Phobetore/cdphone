import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fail, ok } from '../src/core/envelope.js';
import { ToolError } from '../src/core/errors.js';

test('ok envelope shape', () => {
  const e = ok({ a: 1 }, { target: 'local:default', startedAt: Date.now() - 5 });
  assert.equal(e.ok, true);
  assert.equal(e.target, 'local:default');
  assert.deepEqual(e.data, { a: 1 });
  assert.ok(e.durationMs >= 5);
});

test('fail envelope exposes code, message, hint, retryable', () => {
  const e = fail(new ToolError('device_unauthorized', 'm', { retryable: true }), { startedAt: Date.now() });
  assert.equal(e.ok, false);
  assert.deepEqual(Object.keys(e.error).sort(), ['code', 'hint', 'message', 'retryable']);
  assert.equal(e.error.code, 'device_unauthorized');
  assert.equal(e.error.retryable, true);
});

test('fail envelope turns any thrown value into an internal error', () => {
  assert.equal(fail(new Error('boom'), { startedAt: Date.now() }).error.code, 'internal');
});

test('an error never gives the name and the password of an address', () => {
  const address = 'http://ann:hunter2@h/';
  const e = new ToolError('navigation_failed', `Cannot load ${address}`, { hint: `See ${address}` });
  const { error: { message, hint } } = fail(e, { startedAt: Date.now() });
  assert.deepEqual([message, hint], ['Cannot load http://h/', 'See http://h/']);
});

test('target is left out when no target is involved', () => {
  const meta = { startedAt: Date.now() };
  assert.equal('target' in ok(1, meta), false);
  assert.equal('target' in fail(new Error('boom'), meta), false);
});

test('durationMs is never negative when the clock moves back', () => {
  assert.equal(ok(1, { startedAt: Date.now() + 60_000 }).durationMs, 0);
});
