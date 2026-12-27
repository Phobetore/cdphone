import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { WriteStream } from 'node:tty';
import { headline, suggestion } from '../src/cli/ui/layout.js';
import { drawImage } from '../src/cli/ui/preview.js';
import { createStyle, lookOf, type Look } from '../src/cli/ui/style.js';
import { alignColumns } from '../src/cli/ui/table.js';
import {
  cutEnd, cutMiddle, onOneLine, printable, printableColours, screenWords, widthOf, wrap,
} from '../src/cli/ui/text.js';
import { createWait } from '../src/cli/ui/wait.js';

const plain: Look = { columns: 80, rows: 24, hasColors: false, hasImages: false, hasUnicode: true };

test('widthOf counts the columns that a terminal uses', () => {
  for (const [text, width] of [
    ['', 0], ['abc', 3], ['\u001b[31mabc\u001b[39m', 3], ['l\u2019\u00e9t\u00e9', 5],
    // The same accent, written after its letter.
    ['e\u0301te\u0301', 3],
    ['\u6771\u4eac', 4], ['\ud55c\uae00', 4], ['\uff21\uff22', 4], ['\uff76\uff85', 2],
    ['\u{1f600}', 2], ['\u{1f468}\u200d\u{1f469}\u200d\u{1f467}', 2], ['\u{1f1eb}\u{1f1f7}', 2],
    ['\u200b', 0], ['\u2713 \u2192 \u2580', 5],
  ] as const) assert.equal(widthOf(text), width, JSON.stringify(text));
});

test('printable keeps the lines and the tabs, and onOneLine neither', () => {
  const text = '\u001b]0;title\u0007red\u001b[31m\r\u009b2J\ttab\n end ';
  assert.equal(printable(text), ']0;titlered[31m2J\ttab\n end ');
  assert.equal(onOneLine(text), ']0;titlered[31m2J tab end');
});

test('printable leaves out what would turn the rest of the line around, but not what a language needs', () => {
  assert.equal(printable('hi \u202e {a: 1}\u202c \u2066b\u2069'), 'hi  {a: 1} b');
  // Hebrew with a number and a mark, then Persian with a joiner.
  for (const text of ['\u05e9\u05dc\u05d5\u05dd 12\u200f!', '\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645']) {
    assert.equal(printable(text), text);
  }
});

test('printableColours keeps the colours, and nothing else that a terminal would obey', () => {
  const coloured = '\u001b[31mred\u001b[39m\t\u001b[38;2;1;2;3mx\u001b[39;49m\n';
  assert.equal(printableColours(coloured), coloured);
  const others = '\u001b]52;c;cm0=\u0007\u001b[2J\u001b[?25l\u009b2J\r\u202eend';
  assert.equal(printableColours(others), ']52;c;cm0=[2J[?25l2Jend');
});

test('screenWords changes what a sentence says of this computer and of -t, but not what the user wrote', () => {
  for (const [sentence, expected] of [
    ['The phone has not authorized this PC', 'The phone has not authorized this computer'],
    ['No browser. On this PC, cdphone uses /b', 'No browser. On this computer, cdphone uses /b'],
    ['Choose one target with --target. Then', 'Choose one target with -t. Then'],
    ['Use --target to check a WebView too', 'Use -t to check a WebView too'],
    ['Pass "--target A:x" or "--target B:x".', 'Pass "-t A:x" or "-t B:x".'],
  ] as const) assert.equal(screenWords(sentence), expected);
  for (const sentence of [
    "Option '-t, --target <value>' argument missing", '--target has an empty value', 'It has no option --target',
    'Did you mean "--target"?', 'Unexpected argument "this PC"', 'Cannot read D:\\this PC\\a.js',
    'Run these commands:\n  cdphone up --serve "D:\\Files from this PC"\n  cdphone open a.html --target local',
  ]) assert.equal(screenWords(sentence), sentence);
});

test('cutMiddle keeps both ends of an address, and cutEnd its beginning', () => {
  const address = 'https://example.com/a/long/way/to/page.html';
  assert.equal(cutMiddle(address, 43, '\u2026'), address);
  assert.equal(cutMiddle(address, 25, '\u2026'), 'https://exam\u2026to/page.html');
  assert.equal(cutMiddle(address, 25, '...'), 'https://exa...o/page.html');
  assert.equal(cutEnd(address, 10, '\u2026'), 'https://e\u2026');
  // Half of a wide character does not fit.
  assert.equal(cutMiddle('\u6771\u4eac\u5927\u5b66\u6821', 6, '\u2026'), '\u6771\u2026\u6821');
  const emoji = '\u{1f468}\u200d\u{1f469}\u200d\u{1f467}';
  assert.equal(cutMiddle(emoji.repeat(4), 5, '\u2026'), `${emoji}\u2026${emoji}`);
  assert.equal(cutMiddle(address, 0, '\u2026'), '');
});

test('wrap breaks between words, keeps the indentation, and cuts what is wider than a line', () => {
  assert.deepEqual(wrap('one two three', 7), ['one two', 'three']);
  assert.deepEqual(wrap('one two three', 80), ['one two three']);
  assert.deepEqual(wrap('one\n\n  two  2\nthree', 7), ['one', '', '  two', '  2', 'three']);
  assert.deepEqual(wrap('    at the place', 11), ['    at the', '    place']);
  assert.deepEqual(wrap('abcdefghij kl', 4), ['abcd', 'efgh', 'ij', 'kl']);
  assert.deepEqual(wrap('\u6771\u4eac\u5927\u5b66', 5), ['\u6771\u4eac', '\u5927\u5b66']);
  assert.deepEqual(wrap('/long/path/to/some-file', 12), ['/long/path/', 'to/some-file']);
  // The first line can have less room, and a long word more than the others.
  assert.deepEqual(wrap('one two three', 9, { first: 4 }), ['one', 'two three']);
  assert.deepEqual(wrap('see /a/long/path now', 8, { longest: 20 }), ['see', '/a/long/path', 'now']);
});

test('wrap cuts an address rather than leave a short word alone before it', () => {
  assert.deepEqual(wrap('    at http://localhost:51456/app.js:7:20', 38), [
    '    at http://localhost:51456/', '    app.js:7:20',
  ]);
  assert.deepEqual(wrap('    at C:\\Users\\someone\\site\\app.js:7:20', 30), [
    '    at C:\\Users\\someone\\site\\', '    app.js:7:20',
  ]);
  // Unless it could only be cut in the middle of a name, or at its very beginning.
  assert.deepEqual(wrap('    at http://a-long-name.example.com', 34), ['    at', '    http://a-long-name.example.com']);
  assert.deepEqual(wrap('at some.function (http://localhost/a.js:1:2)', 30), [
    'at some.function', '(http://localhost/a.js:1:2)',
  ]);
  assert.deepEqual(wrap('Run "cdphone open https://e.com/a/b"', 34), ['Run', '"cdphone open https://e.com/a/b"']);
});

test('wrap never breaks a command between quotes, unless it is wider than a line', () => {
  const text = 'Start it with "cdphone up --no-local" now';
  assert.deepEqual(wrap(text, 26), ['Start it with', '"cdphone up --no-local"', 'now']);
  assert.deepEqual(wrap(text, 14), ['Start it with', '"cdphone up', '--no-local"', 'now']);
});

test('a text of a page is wrapped in a time that grows with its length only', () => {
  for (const letter of ['a', '\u044f', '\u6771']) {
    const lines = wrap(`  ${letter.repeat(100_000)}`, 102);
    assert.equal(lines.length, letter === '\u6771' ? 2000 : 1000);
  }
});

test('headline goes to the next line when there is no room, and only leaves a text to copy whole', () => {
  const style = createStyle({ ...plain, columns: 30 });
  const show = (text: string, about?: string[], isToCopy?: boolean) => headline(style, '\u2713', text, about, isToCopy);
  assert.deepEqual(show('Done', ['Chrome', '', '0.4 s']), ['\u2713 Done   Chrome   0.4 s']);
  assert.deepEqual(show('Pinched around 200, 300, from 100 to 300 pixels', ['Chrome on Pixel 8', '1.0 s']), [
    '\u2713 Pinched around 200, 300,', '  from 100 to 300 pixels', '  Chrome on Pixel 8   1.0 s',
  ]);
  assert.deepEqual(show('Done', ['200', 'Chrome on a phone with a very long name', '0.4 s']), [
    '\u2713 Done', '  200', '  Chrome on a phone with a', '  very long name   0.4 s',
  ]);
  const path = `C:\\my site\\${'a'.repeat(30)}.png`;
  assert.deepEqual(show(path, ['2 x 2'], true), [`\u2713 ${path}`, '  2 x 2']);
});

test('suggestion gives a command to copy on a line of its own when there is no room', () => {
  const show = (columns: number) => suggestion('cdphone open x -t local', createStyle({ ...plain, columns }), 2);
  assert.deepEqual(show(30), ['  Try: cdphone open x -t local']);
  assert.deepEqual(show(29), ['  Try:', '    cdphone open x -t local']);
  assert.deepEqual(show(24), ['  Try:', ' cdphone open x -t local']);
  assert.deepEqual(show(20), ['  Try:', 'cdphone open x -t local']);
});

test('alignColumns pads by displayed width, and leaves nothing at the end of a line', () => {
  assert.deepEqual(alignColumns([['\u6771', 'b', 'c'], ['aaaa', 'bb'], ['a', '', 'c']], 2), [
    '\u6771    b   c', 'aaaa  bb', 'a         c',
  ]);
});

/** A terminal with this number of colours. */
const terminal = (colours = 1) => (
  { columns: 100, rows: 30, hasColors: (count = 16) => count <= colours } as unknown as WriteStream
);

test('lookOf only uses the characters that the terminal is known to have', () => {
  const hasUnicode = (platform: NodeJS.Platform, env: NodeJS.ProcessEnv) => (
    lookOf(terminal(), env, platform).hasUnicode
  );
  for (const env of [
    { WT_SESSION: 'x' }, { TERM_PROGRAM: 'vscode' }, { ConEmuANSI: 'ON' }, { TERM: 'xterm-256color' },
    { TERMINAL_EMULATOR: 'JetBrains-JediTerm' },
  ]) assert.equal(hasUnicode('win32', env), true, JSON.stringify(env));
  assert.equal(hasUnicode('win32', {}), false);
  assert.equal(hasUnicode('win32', { TERM: 'cygwin' }), false);
  for (const [env, expected] of [
    [{}, true], [{ TERM: 'xterm' }, true], [{ TERM: 'linux', LANG: 'fr_FR.UTF-8' }, false],
    [{ LANG: 'fr_FR.UTF-8' }, true], [{ LANG: 'en_US.utf8' }, true], [{ LANG: 'fr_FR.ISO-8859-1' }, false],
    [{ LANG: 'fr_FR.UTF-8', LC_ALL: 'C' }, false], [{ LC_ALL: '', LANG: 'C.UTF-8' }, true],
  ] as const) assert.equal(hasUnicode('linux', env), expected, JSON.stringify(env));
});

test('lookOf asks the stream for its colours and its size', () => {
  const look = (stream: Partial<WriteStream>) => lookOf(stream as WriteStream, {}, 'linux');
  assert.deepEqual(look(terminal(2 ** 24)), {
    columns: 99, rows: 30, hasColors: true, hasImages: true, hasUnicode: true,
  });
  const { hasColors, hasImages } = look(terminal(1));
  assert.deepEqual([hasColors, hasImages], [false, false]);
  assert.equal(look(terminal(256)).hasImages, false);
  // Some pseudo-terminals have no size.
  const { columns, rows } = look({ ...terminal(), columns: 0, rows: 0 });
  assert.deepEqual([columns, rows], [79, 24]);
});

test('a style without colours only gives the text, and one without Unicode only signs that are safe', () => {
  const { green, dim, signs } = createStyle(plain);
  assert.equal(green('a') + dim('b'), 'ab');
  assert.equal(signs.ok, '\u2713');
  assert.equal(createStyle({ ...plain, hasColors: true }).green('a'), '\u001b[32ma\u001b[39m');
  const { frames, ...others } = createStyle({ ...plain, hasUnicode: false }).signs;
  assert.deepEqual([others.ok, others.fail, others.arrow, others.on, others.off], ['\u221a', '\u00d7', '->', '*', 'o']);
  for (const sign of [frames, ...Object.values(others)].flat()) assert.match(sign, /^[ -~\u221a\u00d7]+$/);
});

const PIXEL = '\u2580';
const colour = (kind: 38 | 48, [r, g, b]: readonly number[]) => `\u001b[${kind};2;${r};${g};${b}m`;

test('drawImage puts two pixels in each character, and leaves the colours of the terminal as they were', () => {
  const [red, green, blue, white] = [[255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 255]] as const;
  const image = (width: number, height: number, colours: (readonly number[])[]) => (
    { width, height, rgba: Buffer.from(colours.flatMap((c) => [...c, 255])) }
  );
  assert.deepEqual(drawImage(image(2, 2, [red, green, blue, white]), 40, 20), [
    `${colour(38, red)}${colour(48, blue)}${PIXEL}${colour(38, green)}${colour(48, white)}${PIXEL}\u001b[39;49m`,
  ]);
  // An odd row has nothing below it, and a colour is only given when it changes.
  assert.deepEqual(drawImage(image(2, 1, [red, red]), 40, 20), [`${colour(38, red)}${PIXEL}${PIXEL}\u001b[39;49m`]);
});

test('drawImage keeps the proportions within the room given, and averages the pixels', () => {
  const grey = (width: number, height: number, valueAt: (x: number, y: number) => number) => {
    const rgba = Buffer.alloc(width * height * 4, 255);
    for (let i = 0; i < width * height; i++) rgba.fill(valueAt(i % width, Math.floor(i / width)), i * 4, i * 4 + 3);
    return { width, height, rgba };
  };
  const sizeOf = (width: number, height: number) => {
    const lines = drawImage(grey(width, height, () => 9), 40, 20).map(widthOf);
    assert.equal(new Set(lines).size, 1);
    return [lines[0], lines.length];
  };
  assert.deepEqual(sizeOf(1080, 2400), [18, 20]);
  assert.deepEqual(sizeOf(1280, 720), [40, 12]);
  assert.deepEqual(sizeOf(400, 400), [40, 20]);
  assert.deepEqual(sizeOf(4000, 3), [40, 1]);
  // A small image is not made larger.
  assert.deepEqual(sizeOf(10, 8), [10, 4]);

  // Thin black and white columns look grey, and not only black or only white.
  const [line = ''] = drawImage(grey(400, 400, (x) => (x % 2 === 0 ? 0 : 255)), 40, 20);
  assert.ok(line.startsWith(`${colour(38, [128, 128, 128])}${colour(48, [128, 128, 128])}${PIXEL}`), line);
  const clear = { width: 1, height: 1, rgba: Buffer.from([0, 0, 0, 0]) };
  assert.ok(drawImage(clear, 40, 20)[0]!.startsWith(colour(38, [255, 255, 255])), 'a page is white where it is empty');
});

/** A wait whose output is kept, with a clock that only the test moves. */
function waitUnderTest(look: Partial<Look> = {}) {
  let text = '';
  const wait = createWait((part) => { text += part; }, () => createStyle({ ...plain, ...look }));
  const take = () => {
    const taken = text;
    text = '';
    return taken;
  };
  return { wait, take };
}

test('a wait only shows up once it lasts, and leaves nothing behind', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const { wait, take } = waitUnderTest({ columns: 23 });
  wait.start('Opening');
  t.mock.timers.tick(250);
  wait.stop();
  t.mock.timers.tick(1000);
  assert.equal(take(), '', 'a quick command shows nothing');

  wait.start('Opening https://example.com/');
  t.mock.timers.tick(300);
  const first = take();
  assert.ok(first.startsWith('\u001b[?25l'), 'the cursor is hidden');
  assert.match(first, /\r\S Opening .*\u2026.*\u001b\[K$/);
  assert.ok(widthOf(first.replace(/\u001b\[(\?25l|K)|\r/g, '')) < 24, first);
  t.mock.timers.tick(80);
  const second = take();
  assert.ok(second && second !== first);

  // Another step takes the same line, at once.
  wait.start('Starting');
  assert.match(take(), /^\r\S Starting\u001b\[K$/);
  assert.equal(process.listenerCount('SIGINT'), 1);
  wait.stop();
  assert.equal(take(), '\r\u001b[K\u001b[?25h');
  wait.stop();
  t.mock.timers.tick(1000);
  assert.equal(take(), '');
  assert.equal(process.listenerCount('SIGINT'), 0);
});

test('a long wait tells how long it has lasted', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const { wait, take } = waitUnderTest({ hasUnicode: false });
  wait.start('Opening');
  t.mock.timers.tick(1500);
  assert.doesNotMatch(take(), /\d s/);
  t.mock.timers.tick(3000);
  assert.match(take(), /\r[|/\\-] Opening  4 s\u001b\[K$/);
  wait.stop();
});
