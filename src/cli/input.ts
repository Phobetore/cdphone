import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { Budget } from '../core/budget.js';
import type { Config } from '../core/config.js';
import { ToolError, toToolError, withTimeout } from '../core/errors.js';
import { textOf } from '../core/files.js';
import type { Flags } from './args.js';
import type { Output } from './commands.js';

export async function readScript(path: string): Promise<string> {
  return textOf(await readBytes(path));
}

/**
 * A text to type, from a file or from the standard input with "-". The end of the last line is not a part of it. The
 * budget is that of the whole command, for the one who has chosen it with --timeout.
 */
export async function readTypedText(
  path: string,
  { timeouts }: Config,
  { timeoutMs }: Flags,
  budget: Budget,
  out: Output,
): Promise<string> {
  const isInput = path === '-';
  const limit = timeoutMs === undefined ? undefined : budget;
  const text = textOf(await (isInput ? readStandardInput(limit, timeouts.commandMs, out) : readBytes(path)));
  const source = isInput ? 'the standard input' : resolve(path);
  // What stands for the bytes that make no character.
  if (/[\0\ufffd]/.test(text)) {
    throw new ToolError('bad_usage', `What is in ${source} is not a text in UTF-8`, {
      hint: 'Write this text in UTF-8, then run the command again.',
    });
  }
  const typed = text.replace(/\r?\n$/, '');
  if (typed) return typed;
  throw new ToolError('bad_usage', `There is nothing to type in ${source}`, {
    hint: 'To empty a field, use --clear without any text.',
  });
}

async function readBytes(path: string): Promise<Buffer> {
  try {
    return await readFile(path);
  } catch (e) {
    throw new ToolError('bad_usage', `Cannot read ${resolve(path)}: ${toToolError(e).message}`, {
      hint: 'Check the path given to --file.',
    });
  }
}

/** Waits for the end of the standard input, but not for good: a script can forget to close it. */
async function readStandardInput(limit: Budget | undefined, usualMs: number, { note }: Output): Promise<Buffer> {
  const { stdin, platform } = process;
  const end = platform === 'win32' ? 'Ctrl+Z, then Enter' : 'Ctrl+D';
  if (stdin.isTTY) note(`Write the text, then press ${end}.`);
  // Whoever writes in a terminal can take all the time.
  const budget = limit ?? new Budget('', stdin.isTTY ? Infinity : usualMs);
  Object.assign(budget, {
    step: 'Reading the standard input',
    hint: 'The program that writes the text has to close the standard input at the end, as child.stdin.end() does in '
      + 'Node.js. To allow more time, use --timeout.',
  });
  try {
    return await withTimeout(buffer(stdin), budget.left, budget.step);
  } catch (e) {
    throw toToolError(e).code === 'timeout' ? budget.spent() : e;
  }
}
