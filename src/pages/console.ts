import { withoutLogins } from '../core/text.js';

export interface ConsoleEntry {
  seq: number;
  /** Milliseconds since the epoch, by the clock of the device, or of this computer for a dialog box. */
  ts: number;
  kind: 'log' | 'debug' | 'info' | 'warning' | 'error' | 'exception' | 'browser';
  text: string;
  url?: string;
  line?: number;
}

const CONSOLE_LIMIT = 5000;
/** How many characters the entries can have together: a page can log an image for each frame that it draws. */
const CONSOLE_LENGTH = 25_000_000;
/** The longest text of a page that is kept as it is. */
const TEXT_LENGTH = 100_000;

/** What a page has said, numbered in order. */
export class ConsoleLog {
  #entries: ConsoleEntry[] = [];
  /** The characters of these entries. */
  #length = 0;
  #lastSeq: number;
  #start = 0;

  constructor(firstSeq: number) {
    this.#lastSeq = firstSeq - 1;
  }

  get lastSeq(): number {
    return this.#lastSeq;
  }

  /** The number given to "startAfter", or 0. */
  get start(): number {
    return this.#start;
  }

  /** The entries noted after the one that has this number. */
  since(seq: number): ConsoleEntry[] {
    return this.#entries.filter((entry) => entry.seq > seq);
  }

  note(
    kind: ConsoleEntry['kind'],
    ts: number,
    text: string,
    { url, lineNumber }: { url?: string; lineNumber?: number } = {},
  ): void {
    // Chrome gives the address of the page with each message, and in each stack.
    const entry: ConsoleEntry = { seq: ++this.#lastSeq, ts, kind, text: kept(text) };
    if (url) entry.url = kept(url);
    if (lineNumber !== undefined) entry.line = lineNumber + 1;
    this.#entries.push(entry);
    this.#length += lengthOf(entry);
    while (this.#entries.length > CONSOLE_LIMIT || this.#length > CONSOLE_LENGTH) this.#dropFirst();
  }

  /** Of what was said before the session, Chrome gives the part of the scripts first, then its own. */
  sort(): void {
    const start = this.#lastSeq - this.#entries.length;
    this.#entries.sort((a, b) => a.ts - b.ts).forEach((entry, i) => { entry.seq = start + i + 1; });
  }

  /** Forgets the entries up to this number, which come before the page loaded last. */
  startAfter(seq: number): void {
    this.#start = seq;
    while (this.#entries[0] && this.#entries[0].seq <= seq) this.#dropFirst();
  }

  /** Forgets the entries, whose numbers are not given again. */
  clear(): void {
    this.#entries = [];
    this.#length = 0;
  }

  #dropFirst(): void {
    this.#length -= lengthOf(this.#entries.shift()!);
  }
}

/** The last of these entries, as many as the console keeps. */
export function latest(entries: ConsoleEntry[]): ConsoleEntry[] {
  let start = entries.length;
  let length = 0;
  while (start > 0 && entries.length - start < CONSOLE_LIMIT) {
    length += lengthOf(entries[start - 1]!);
    if (length > CONSOLE_LENGTH) break;
    start--;
  }
  return entries.slice(start);
}

function lengthOf({ text, url = '' }: ConsoleEntry): number {
  return text.length + url.length;
}

/** What is kept of a text of the page: not more than a console can hold, and no login. */
export function kept(text: string): string {
  if (text.length <= TEXT_LENGTH) return withoutLogins(text);
  const beginning = withoutLogins(text.slice(0, TEXT_LENGTH), { isCut: true });
  // A copy, as the beginning of a text otherwise keeps all of it in memory.
  const start = Buffer.from(beginning, 'utf16le').toString('utf16le');
  return `${start}... (cut by cdphone, ${text.length} characters in all)`;
}

export function consoleKind(type: string): ConsoleEntry['kind'] {
  switch (type) {
    case 'debug':
    case 'info':
    case 'warning':
    case 'error':
      return type;
    case 'assert':
      return 'error';
    default:
      return 'log';
  }
}
