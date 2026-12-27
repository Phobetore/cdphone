import { toToolError, type ErrorBody } from './errors.js';

interface Common {
  target?: string;
  durationMs: number;
  /** What the service has to tell the user besides the result. The command line writes it on the error output. */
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
  return { ok: false, ...common(meta), error: toToolError(e).toBody() };
}

function common({ target, startedAt, note }: Meta): Common {
  const durationMs = Math.max(0, Date.now() - startedAt);
  return { ...(target !== undefined && { target }), durationMs, ...(note !== undefined && { note }) };
}
