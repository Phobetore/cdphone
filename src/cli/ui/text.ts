const COLOURS = /\u001b\[[\d;]*m/g;

/** The most usual texts, with our own signs: each character takes one column. */
const PLAIN = new RegExp('^[ -~\\u00a0-\\u00ac\\u00ae-\\u02ff\\u2010-\\u2027\\u2190-\\u2193\\u2500-\\u2580'
  + '\\u25cb\\u25cf\\u2713\\u2717\\u2800-\\u28ff]*$');
/** The characters that take two columns, and those that take none. */
const WIDE = new RegExp('[\\u1100-\\u115f\\u2329\\u232a\\u2e80-\\u303e\\u3041-\\ua4cf\\ua960-\\ua97f\\uac00-\\ud7a3'
  + '\\uf900-\\ufaff\\ufe10-\\ufe19\\ufe30-\\ufe6f\\uff01-\\uff60\\uffe0-\\uffe6\\u{1b000}-\\u{1b2ff}'
  + '\\u{1f200}-\\u{1f265}\\u{20000}-\\u{3fffd}\\p{Emoji_Presentation}\\ufe0f]', 'u');
const EMPTY = /^[\p{Mn}\p{Me}\p{Cf}]*$/u;

/** Far more letters than what looks like one character is made of. */
const LONGEST_CHARACTER = 32;

/** As long as the "at" of a stack trace, or the "see" of a message. */
const SHORT_WORD = 4;

/** What a hint gives between quotes for the user to type. */
export const TO_TYPE = /(?<=")(?:(?:cdphone|winget|brew|sudo|adb|-t) |https?:|--\w)[^"]*(?=")|(?<=you mean ")[^"]+/g;

let segmenter: Intl.Segmenter | undefined;
/** What looks like one character can be made of several. */
const charactersOf = (text: string) => {
  // The first one takes a while to create, and few texts need it.
  segmenter ??= new Intl.Segmenter();
  return segmenter.segment(text);
};

/** A page chooses its texts, which could send commands to the terminal, or turn around what follows on the line. */
export function printable(text: string): string {
  return text.replace(/[^\P{Cc}\n\t]|[\u202a-\u202e\u2066-\u2069]/gu, '');
}

/** The same for a text that has its colours already. */
export function printableColours(text: string): string {
  return text.replace(/\u001b(?!\[[\d;]*m)|[^\P{Cc}\n\t\u001b]|[\u202a-\u202e\u2066-\u2069]/gu, '');
}

export function onOneLine(text: string): string {
  return printable(text).replace(/\s+/g, ' ').trim();
}

/**
 * The sentences that programs also get keep saying "this PC" and "--target". On a screen, they say "this computer" and
 * "-t" like everything around them. What the user has typed, or named a folder, stays as it is.
 */
export function screenWords(sentence: string): string {
  return sentence.replace(/(?<![\w"'\\/])([Tt]his) PC(?![\w"'\\/])/g, '$1 computer')
    .replace(/(?<=\b(?:[Uu]se|with) |")--target(?=[ .])/g, '-t');
}

/** The number of columns that a line takes in a terminal, whatever its colours. */
export function widthOf(line: string): number {
  const text = line.replace(COLOURS, '');
  if (PLAIN.test(text)) return text.length;
  let width = 0;
  for (const { segment } of charactersOf(text)) width += widthOfCharacter(segment);
  return width;
}

export function cutEnd(text: string, columns: number, sign: string): string {
  const end = fitting(text, columns);
  if (end === text.length) return text;
  return columns > sign.length ? text.slice(0, fitting(text, columns - sign.length)) + sign : text.slice(0, end);
}

/** Keeps both ends, which tell the most in an address or a path. */
export function cutMiddle(text: string, columns: number, sign: string): string {
  if (fitting(text, columns) === text.length) return text;
  const half = Math.floor((columns - sign.length) / 2);
  if (half < 1) return cutEnd(text, columns, sign);
  return text.slice(0, fitting(text, columns - sign.length - half)) + sign + lastColumns(text, half);
}

interface WrapOptions {
  /** The number of columns of the first line, when something else is on it. */
  first?: number;
  /** That of a line that only holds one word, such as a path. */
  longest?: number;
}

/**
 * Cuts a text without colours into lines, between two words if possible, and never in the middle of a command to type.
 * What is left of an indented line stays as indented.
 */
export function wrap(text: string, columns: number, options: WrapOptions = {}): string[] {
  const { first = columns, longest = columns } = options;
  // A tab goes to a column that depends on what is before it.
  const whole = text.replaceAll('\t', '  ').replace(TO_TYPE, (command) => (
    widthOf(command) + 2 <= columns ? command.replaceAll(' ', '\u00a0') : command
  ));
  const lines: string[] = [];
  for (const paragraph of whole.split('\n')) {
    const [indent = ''] = /^ */.exec(paragraph.slice(0, columns / 2)) ?? [];
    let rest = paragraph;
    do {
      const end = endOfLine(rest, lines.length === 0 ? first : columns, longest);
      lines.push(rest.slice(0, end).trimEnd().replaceAll('\u00a0', ' '));
      const next = rest.slice(end).trimStart();
      rest = next && indent + next;
    } while (rest);
  }
  return lines;
}

/** Where to cut a text whose first line has this many columns. */
function endOfLine(text: string, columns: number, longest: number): number {
  const end = fitting(text, columns);
  if (end === text.length) return end;
  const [before] = /^[^]*[^ ](?= )/.exec(text.slice(0, end + 1)) ?? [];
  if (before !== undefined) {
    // An address can have a line of its own, but not at the price of another one for the "at" before it. What is
    // between quotes can be a command.
    const isAlone = columns === longest && before.trim().length <= SHORT_WORD;
    const isAddress = isAlone && !/["\u00a0]/.test(text.slice(before.length, end));
    return Math.max(before.length, isAddress ? endOfPart(text.slice(0, end)) : 0);
  }
  const limit = fitting(text, longest);
  const [word = ''] = /^ *[^ ]+/.exec(text.slice(0, limit)) ?? [];
  if (word.length < limit) return Math.max(1, word.length);
  return Math.max(1, endOfPart(word) || limit);
}

/**
 * Where the last whole part of an address or of a path ends, in a text that is cut in the middle of it: it is easier to
 * read this way. Gives 0 when too little would be left.
 */
function endOfPart(text: string): number {
  const half = Math.floor(text.length / 2);
  const part = text.slice(half).search(/[/\\?&][^/\\?&]*$/);
  return part < 0 ? 0 : half + part + 1;
}

/** The length of the longest beginning of a text that takes at most this many columns. */
function fitting(text: string, columns: number): number {
  const start = text.slice(0, Math.max(0, columns) + 1);
  if (PLAIN.test(start)) return Math.min(text.length, Math.max(0, columns));
  // A page can give a very long text, of which only the beginning is looked at.
  const beginning = text.slice(0, (columns + 1) * LONGEST_CHARACTER);
  let width = 0;
  for (const { segment, index } of charactersOf(beginning)) {
    width += widthOfCharacter(segment);
    if (width > columns) return index;
  }
  return beginning.length;
}

function lastColumns(text: string, columns: number): string {
  const all = [...charactersOf(text.slice(-columns * LONGEST_CHARACTER))];
  let width = 0;
  for (const { segment, index, input } of all.reverse()) {
    width += widthOfCharacter(segment);
    if (width > columns) return input.slice(index + segment.length);
  }
  return text;
}

function widthOfCharacter(character: string): number {
  if (EMPTY.test(character)) return 0;
  return WIDE.test(character) ? 2 : 1;
}
