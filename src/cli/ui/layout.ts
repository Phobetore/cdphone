import type { Paint, Style } from './style.js';
import { TO_TYPE, widthOf, wrap } from './text.js';

/** A longer line would be hard to read, however wide the terminal is. */
export const TEXT_WIDTH = 100;

/** The least room for the meaning of a term beside it. */
const MEANING_WIDTH = 32;

const spaces = (count: number) => ' '.repeat(count);

/** Cuts a text into lines that all start at the same column. What is to be typed stands out. */
export function paragraph(text: string, columns: number, indent: number, paint: Paint = (part) => part): string[] {
  const longest = Math.max(1, columns - indent);
  return wrap(text, Math.min(longest, TEXT_WIDTH), { longest }).map((line) => (
    `${spaces(indent)}${line.replace(TO_TYPE, paint)}`.trimEnd()
  ));
}

/**
 * What was done, then what there is to know about it, on the same line if there is room. A text to copy, like a path,
 * stays whole even when the terminal has to cut it.
 */
export function headline(
  { columns, dim }: Style,
  sign: string,
  text: string,
  about: string[] = [],
  isToCopy = false,
): string[] {
  const title = (isToCopy ? [text] : wrap(text, columns - 2)).map((line, i) => `${i === 0 ? sign : ' '} ${line}`);
  const parts = about.filter(Boolean).flatMap((part) => (
    // One that has its own colour already is short.
    part.includes('\u001b') ? part : wrap(part, columns - 2).map(dim)
  ));
  const fits = (line: string) => widthOf(line) <= columns;
  const line = [...title, ...parts].join('   ');
  if (title.length === 1 && fits(line)) return [line];

  const others: string[] = [];
  for (const part of parts) {
    const joined = `${others.at(-1)}   ${part}`;
    if (others.length > 0 && fits(joined)) others.splice(-1, 1, joined);
    else others.push(`  ${part}`);
  }
  return [...title, ...others];
}

/** A command to type now. It stays whole, on a line of its own if it is too long to follow its title. */
export function suggestion(command: string, { columns, dim, cyan }: Style, indent = 0): string[] {
  const title = `${spaces(indent)}${dim('Try:')}`;
  const line = `${title} ${cyan(command)}`;
  if (widthOf(line) <= columns) return [line];
  const room = Math.max(0, columns - widthOf(command));
  return [title, spaces(Math.min(indent + 2, room)) + cyan(command)];
}

/**
 * What to do about a problem, after an arrow. A line that starts with two spaces is a command to copy: it stays whole,
 * even when the terminal has to cut it.
 */
export function advice(hint: string, { columns, cyan, dim, signs }: Style, indent: number): string[] {
  const start = indent + widthOf(signs.arrow) + 1;
  const lines = hint.split('\n').flatMap((line) => {
    const [, title = '', command] = /^(Usage: |  )(.*)/.exec(line) ?? [];
    if (command === undefined) return paragraph(line, columns, start, cyan);
    const isUsage = /[<[]/.test(command);
    const parts = isUsage ? wrapUsage(command, columns - start - title.length) : [command];
    return parts.map((part, i) => spaces(start) + (i === 0 ? title : spaces(title.length)) + cyan(part));
  });
  const [first = '', ...others] = lines;
  return [`${spaces(indent)}${dim(signs.arrow)} ${first.trimStart()}`, ...others];
}

type Definition = readonly [term: string, meaning: string];

const widest = (terms: readonly Definition[]) => Math.max(...terms.map(([term]) => widthOf(term)));

/** Whether there is room for a meaning beside terms of this width. */
export const hasRoomBeside = (width: number, { columns }: Style) => columns - (4 + width + 3) >= MEANING_WIDTH;

/** Gives each term with its meaning beside it, or below when there is no room. */
export function definitions(terms: readonly Definition[], style: Style, width = widest(terms)): string[] {
  const { columns, bold, cyan } = style;
  const start = 4 + width + 3;
  const isNarrow = !hasRoomBeside(width, style);
  return terms.flatMap(([term, meaning]) => {
    const names = wrapUsage(term, columns - 4).map((line, i) => (
      `    ${i === 0 ? line.replace(/^(?:cdphone |-\w, )?\S+/, bold) : line}`
    ));
    if (!meaning) return names;
    const lines = paragraph(meaning, columns, isNarrow ? 8 : start, cyan);
    const [name = ''] = names;
    if (isNarrow || names.length > 1 || widthOf(term) > width) return [...names, ...lines];
    return [name + lines[0]!.slice(widthOf(name)), ...lines.slice(1)];
  });
}

/** Keeps each optional part whole. */
function wrapUsage(usage: string, columns: number): string[] {
  const whole = usage.replace(/\[[^\]]*\]/g, (part) => part.replaceAll(' ', '\u00a0'));
  return wrap(whole, columns - 4, { first: columns }).map((line, i) => (i === 0 ? line : `    ${line}`));
}
