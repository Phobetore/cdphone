import { toToolError, type ErrorBody } from './errors.js';
import { withoutLogins } from './text.js';

interface Common {
  target?: string;
  durationMs: number;
  /** What the service has to tell the user besides the result, in lines that go to the error output. */
  note?: string;
}

export interface Ok<T> extends Common { ok: true; data: T }
export interface Fail extends Common { ok: false; error: ErrorBody }
export type Envelope<T> = Ok<T> | Fail;

interface Meta { target?: string; startedAt: number; note?: string }

export function ok<T>(data: T, meta: Meta): Ok<T> {
  return { ok: true, ...common(meta), data };
}

export function fail(e: unknown, meta: Meta): Fail {
  const error = toToolError(e).toBody();
  // The address that somebody has typed is in many of them, and people share what goes wrong.
  const [message, hint] = [withoutLogins(error.message), withoutLogins(error.hint)];
  return { ok: false, ...common(meta), error: { ...error, message, hint } };
}

function common({ target, startedAt, note }: Meta): Common {
  const durationMs = Math.max(0, Date.now() - startedAt);
  return { ...(target !== undefined && { target }), durationMs, ...(note !== undefined && { note }) };
}
