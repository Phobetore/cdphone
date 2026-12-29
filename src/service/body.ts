import type { Config } from '../core/config.js';
import { ToolError } from '../core/errors.js';
import { isObject, isPort } from '../core/values.js';
import type { Wanted } from '../pages/elements.js';
import type { ElementGesture, Gesture } from '../pages/gestures.js';
import type { DialogAnswer } from '../pages/page-session.js';

/** What a request brings to its command. Nothing is known of it until it is read. */
export type Body = Record<string, unknown>;

/** A directory to serve, and how. */
export type ToServe = Config['serve'] & { dir: string };

export function selectorOf(body: Body): string | undefined {
  return read(body, 'target', isText, 'the id or the alias of a target, or the serial number of a device');
}

/** Whether a command asks for the tab that the browser shows, and not for the page of "open". */
export function wantsShownTab(body: Body): boolean {
  return read(body, 'currentTab', isFlag, 'true or false') ?? false;
}

/** A property of the body, which may be absent. */
export function read<T>(body: Body, key: string, accepts: (v: unknown) => v is T, expected: string): T | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (accepts(value)) return value;
  throw new ToolError('bad_usage', `"${key}" must be ${expected}`);
}

export function missing(key: string): ToolError {
  return new ToolError('bad_usage', `"${key}" is missing`);
}

export const isText = (v: unknown): v is string => typeof v === 'string';
export const isFlag = (v: unknown): v is boolean => typeof v === 'boolean';
export const isNumber = (v: unknown): v is number => Number.isFinite(v);
export const isLimit = (v: unknown): v is number => isNumber(v) && v > 0;
const isDuration = (v: unknown): v is number => isNumber(v) && v >= 0;
export const isCount = (v: unknown): v is number => Number.isInteger(v) && Number(v) > 0;
const isPoint = (v: unknown): v is [number, number] => Array.isArray(v) && v.length === 2 && v.every(isNumber);
export const isCondition = (v: unknown): v is string | boolean => isText(v) || isFlag(v);
export const isToServe = (v: unknown): v is ToServe => isObject(v) && isText(v.dir) && isPort(v.port, 0);
export const isEnding = (v: unknown): v is string => isText(v) && /^[?#]/.test(v);
export const isDialogAnswer = (v: unknown): v is DialogAnswer => v === 'accept' || v === 'dismiss';
export const isSource = (v: unknown): v is 'page' | 'screen' => v === 'page' || v === 'screen';

const GESTURES: { [K in Gesture['kind']]: Record<string, (v: unknown) => boolean> } = {
  tap: { x: isNumber, y: isNumber },
  hold: { x: isNumber, y: isNumber, ms: isDuration },
  swipe: { from: isPoint, to: isPoint, ms: isDuration },
  pinch: { center: isPoint, startDistance: isNumber, endDistance: isNumber, ms: isDuration },
};

export const isGesture = (v: unknown): v is Gesture => {
  if (!isObject(v) || !isText(v.kind) || !Object.hasOwn(GESTURES, v.kind)) return false;
  return Object.entries(GESTURES[v.kind as Gesture['kind']]).every(([key, accepts]) => accepts(v[key]));
};

export const isElementGesture = (v: unknown): v is ElementGesture => {
  const { kind, ms } = (v ?? {}) as Body;
  return kind === 'tap' || (kind === 'hold' && isDuration(ms));
};
export const isWanted = (v: unknown): v is Wanted => {
  const { selector, text } = (v ?? {}) as Body;
  return isText(selector) ? text === undefined : selector === undefined && isText(text);
};
