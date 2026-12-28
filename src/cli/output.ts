import type { Envelope } from '../core/envelope.js';
import { exitCodeFor } from '../core/errors.js';
import { shellArgument } from '../core/shell.js';

/** Node crashes when it has tens of millions of characters to replace in one text. */
const SLICE = 1_000_000;

/**
 * Writes on one line, in ASCII only. A terminal would obey some control characters that JSON allows, and Windows
 * PowerShell reads the output of a program with an old code page, which alters every accent.
 */
export function toJson(value: unknown): string {
  const text = JSON.stringify(value);
  let line = '';
  for (let start = 0; start < text.length; start += SLICE) {
    line += text.slice(start, start + SLICE).replace(/[\u007f-\uffff]/g, (unit) => (
      `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`
    ));
  }
  return line;
}

/** A command to be copied into the terminal. */
export function commandLine(args: readonly string[], platform: NodeJS.Platform = process.platform): string {
  return ['cdphone', ...args.map((arg) => shellArgument(arg, platform))].join(' ');
}

export function exitCodeOf(env: Envelope<unknown>): number {
  return env.ok ? 0 : exitCodeFor(env.error.code);
}
