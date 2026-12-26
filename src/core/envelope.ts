import { toToolError, type ErrorBody } from './errors.js';

export interface Ok<T> { ok: true; target?: string; durationMs: number; data: T }
export interface Fail { ok: false; target?: string; durationMs: number; error: ErrorBody }
export type Envelope<T> = Ok<T> | Fail;

interface Meta { target?: string; startedAt: number }

export function ok<T>(data: T, meta: Meta): Ok<T> {
  return { ok: true, ...common(meta), data };
}

export function fail(e: unknown, meta: Meta): Fail {
  return { ok: false, ...common(meta), error: toToolError(e).toBody() };
}

function common({ target, startedAt }: Meta): { target?: string; durationMs: number } {
  const durationMs = Math.max(0, Date.now() - startedAt);
  return target === undefined ? { durationMs } : { target, durationMs };
}
