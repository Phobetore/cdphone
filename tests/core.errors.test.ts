import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { test } from 'node:test';
import { exitCodeFor, toToolError, ToolError, withTimeout, type ErrorCode } from '../src/core/errors.js';

const exitCodes: Record<ErrorCode, number> = {
  bad_usage: 2, config_invalid: 2,
  adb_not_found: 3, chrome_not_found: 3, service_not_running: 3, port_in_use: 3,
  no_device: 4, device_unauthorized: 4, device_offline: 4, device_locked: 4,
  device_port_unavailable: 4, browser_not_running: 4, target_not_found: 4, target_ambiguous: 4,
  timeout: 5,
  page_exception: 6, page_crashed: 6, navigation_failed: 6,
  unsupported_on_target: 7, internal: 70,
};
const codes = Object.keys(exitCodes) as ErrorCode[];

test('every error code maps to its exit code', () => {
  for (const code of codes) assert.equal(exitCodeFor(code), exitCodes[code], code);
});

test('every ToolError carries a non-empty hint', () => {
  for (const code of codes) {
    assert.notEqual(new ToolError(code, 'x').hint.trim(), '', code);
    assert.notEqual(new ToolError(code, 'x', { hint: '' }).hint, '', code);
  }
});

test('a given hint replaces the default one', () => {
  assert.equal(new ToolError('timeout', 'x', { hint: 'wait longer' }).hint, 'wait longer');
});

test('toBody is not retryable by default and leaves out absent details', () => {
  const body = new ToolError('timeout', 'x', { hint: 'h' }).toBody();
  assert.deepEqual(body, { code: 'timeout', message: 'x', hint: 'h', retryable: false });
});

test('toBody keeps details, even falsy ones', () => {
  assert.deepEqual(new ToolError('timeout', 'x', { details: { ms: 20 } }).toBody().details, { ms: 20 });
  assert.equal(new ToolError('timeout', 'x', { details: 0 }).toBody().details, 0);
});

test('from gives back the error that a body was made of', () => {
  const body = new ToolError('port_in_use', 'x', { hint: 'h', retryable: true, details: { port: 1 } }).toBody();
  assert.deepEqual(ToolError.from(body).toBody(), body);
});

test('with only changes what is given', () => {
  const cause = new Error('boom');
  const about = { hint: 'h', retryable: true, details: { port: 1 }, target: 'A' };
  const error = Object.assign(new ToolError('port_in_use', 'x', about), { cause });
  const fieldsOf = ({ code, message, hint, retryable, details, target, cause: reason }: ToolError) => (
    { code, message, hint, retryable, details, target, cause: reason }
  );
  const before = { code: 'port_in_use', message: 'x', ...about, cause };
  assert.deepEqual(fieldsOf(error.with({ message: 'y' })), { ...before, message: 'y' });
  assert.deepEqual(fieldsOf(error.with({ hint: 'other', target: undefined })), {
    ...before, hint: 'other', target: undefined,
  });
  assert.deepEqual(fieldsOf(error), before);
});

test('toToolError returns a ToolError unchanged', () => {
  const e = new ToolError('no_device', 'x');
  assert.equal(toToolError(e), e);
});

test('toToolError wraps a plain Error as internal', () => {
  const boom = new Error('boom');
  const e = toToolError(boom);
  assert.equal(e.code, 'internal');
  assert.equal(e.message, 'boom');
  assert.equal(e.cause, boom);
});

test('toToolError describes thrown values that have no message', () => {
  assert.equal(toToolError('plain text').message, 'plain text');
  assert.match(toToolError({ status: 500 }).message, /status: 500/);
  assert.equal(toToolError(undefined).message, 'undefined');
  assert.equal(toToolError(new AggregateError([])).message, 'AggregateError');
});

test('toToolError says why a connection to a name with several addresses failed', () => {
  const refused = (address: string) => new Error(`connect ECONNREFUSED ${address}`);
  const failure = (errors: Error[]) => Object.assign(new AggregateError(errors), { code: 'ECONNREFUSED' });
  assert.equal(
    toToolError(failure([refused('::1:9222'), refused('127.0.0.1:9222')])).message,
    'connect ECONNREFUSED ::1:9222; connect ECONNREFUSED 127.0.0.1:9222',
  );
  assert.equal(toToolError(failure([])).message, 'ECONNREFUSED');
});

test('withTimeout rejects with code timeout', async () => {
  await assert.rejects(
    withTimeout(new Promise(() => {}), 20, 'eval'),
    (e: ToolError) => e.code === 'timeout' && e.message.includes('eval') && e.message.includes('20 ms'),
  );
});

test('withTimeout passes the result or the original error through', async () => {
  assert.equal(await withTimeout(Promise.resolve(7), 1000, 'eval'), 7);
  const boom = new Error('boom');
  await assert.rejects(withTimeout(Promise.reject(boom), 1000, 'eval'), (e) => e === boom);
});

test('withTimeout rejects with the reason of its signal', async () => {
  const controller = new AbortController();
  const wait = withTimeout(new Promise(() => {}), 60_000, 'eval', controller.signal);
  const reason = new Error('gone');
  controller.abort(reason);
  await assert.rejects(wait, (e) => e === reason);
  const late = withTimeout(new Promise(() => {}), 60_000, 'eval', controller.signal);
  await assert.rejects(late, (e) => e === reason);
});

test('withTimeout leaves nothing behind once it settles', async () => {
  const timers = () => process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
  const before = timers();
  const never = new Promise(() => {});
  const { signal } = new AbortController();
  await withTimeout(Promise.resolve(), 60_000, 'eval', signal);
  await assert.rejects(withTimeout(Promise.reject(new Error('boom')), 60_000, 'eval', signal));
  await assert.rejects(withTimeout(never, 10, 'eval', signal));
  assert.deepEqual(getEventListeners(signal, 'abort'), []);
  await assert.rejects(withTimeout(never, 60_000, 'eval', AbortSignal.abort()));
  assert.equal(timers(), before);
});

test('withTimeout accepts delays beyond the limit of setTimeout', async () => {
  const slow = new Promise((resolve) => setTimeout(resolve, 30, 'done'));
  assert.equal(await withTimeout(slow, 2 ** 31, 'eval'), 'done');
});
