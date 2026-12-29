import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Misuse, parseCli, plainAnswer, questionIn } from '../src/cli/args.js';
import { commandLine, exitCodeOf, toJson } from '../src/cli/output.js';
import { fail, ok } from '../src/core/envelope.js';
import { ToolError, type ErrorCode } from '../src/core/errors.js';

const meta = { startedAt: Date.now() };

const textAskedFor = (argv: string[]) => {
  const question = questionIn(argv);
  return question && plainAnswer(question);
};

const refuses = (argv: string[], message: RegExp, hint: RegExp) => assert.throws(() => parseCli(argv), (e: unknown) => {
  assert.ok(e instanceof ToolError, String(e));
  assert.equal(e.code, 'bad_usage', argv.join(' '));
  assert.match(e.message, message, argv.join(' '));
  assert.match(e.hint, hint, argv.join(' '));
  return true;
}, argv.join(' '));

test('eval with expression, --target or -t, and --timeout 2m', () => {
  const expected = { target: 'pixel7', timeoutMs: 120_000, json: false };
  for (const argv of [
    ['eval', '1 + 1', '--target', 'pixel7', '--timeout', '2m'],
    ['--target=pixel7', '--timeout=2m', 'eval', '1 + 1'],
    ['eval', '-t', 'pixel7', '1 + 1', '--timeout', '2m'],
    ['eval', '-tpixel7', '1 + 1', '--timeout', '2m'],
    ['eval', '-t=pixel7', '1 + 1', '--timeout', '2m'],
  ]) {
    assert.deepEqual(parseCli(argv), { command: 'eval', positionals: ['1 + 1'], flags: expected });
  }
});

test('an expression that starts with a dash comes after --', () => {
  assert.deepEqual(parseCli(['eval', '--json', '--', '-1']).positionals, ['-1']);
  assert.deepEqual(parseCli(['key', '-']).positionals, ['-']);
  refuses(['eval', '-1'], /-- "-1"/, /cdphone eval/);
});

test('a text to type that starts with a dash is not repeated, and says where it goes', () => {
  for (const text of ['-5', '-hunter2', '-secret', '-fun', '--hunter2', '--hunter2=secret', '--into-secret', '--']) {
    const argv = ['type', text, ...(text === '--' ? ['a', 'secret'] : [])];
    assert.throws(() => parseCli(argv), ({ message, hint }: ToolError) => {
      assert.doesNotMatch(message + hint, /hunter|secret|-fun/, text);
      assert.match(hint, text === '--' ? /cdphone type/ : /last, after --, .*--file\.\nUsage: cdphone type/, text);
      return true;
    });
  }
  refuses(['type', '--cler', 'a'], /no such option, or/, /^Did you mean "--clear"\?\nA text /);
  refuses(['type', '-f', 'a.txt'], /no such option, or/, /^Did you mean "--file"\?/);
  assert.deepEqual(parseCli(['type', '--clear', '--', '--hunter2']).positionals, ['--hunter2']);
});

test('an address with a password is not repeated by a command line that makes no sense', () => {
  for (const argv of [
    ['http://ann:hun#ter2@h/'], ['ann:hunter2@h'], ['open', 'a', 'http://ann:hun#ter2@h/'],
    ['open', 'ann:hun', 'ter2@h'],
  ]) refuses(argv, /"\.\.\.@h\/?"/, /cdphone open/);
  refuses(['launch'], /"launch"/, /cdphone open/);
});

test('touch swipe parses four numbers and --ms', () => {
  const { command, positionals, flags } = parseCli(['touch', 'swipe', '10', '20.5', '300', '40', '--ms', '250']);
  assert.deepEqual([command, positionals], ['touch', ['swipe', '10', '20.5', '300', '40']]);
  assert.equal(flags.ms, 250);
});

test('every other gesture has its own numbers', () => {
  assert.deepEqual(parseCli(['touch', 'tap', '1', '2']).positionals, ['tap', '1', '2']);
  assert.equal(parseCli(['touch', 'hold', '1', '2', '--ms', '0']).flags.ms, 0);
  assert.equal(parseCli(['touch', 'pinch', '1', '2', '3', '4', '--ms', '9']).positionals.length, 5);
});

test('the options of each command', () => {
  for (const [argv, flags] of [
    [['up', '--serve', 'www', '--foreground', '--no-local', '--no-android'],
      { serve: 'www', foreground: true, noLocal: true, noAndroid: true }],
    [['open', 'a.html', '--wait'], { wait: true }],
    [['open', 'a.html', '--wait-for', 'window.done'], { waitFor: 'window.done' }],
    [['eval', '--file', 'a.js', '--no-await'], { file: 'a.js', noAwait: true }],
    [['eval', '1', '--background'], { background: true }],
    [['shot', '--out', 'a.png', '--source', 'screen'], { out: 'a.png', source: 'screen' }],
    [['shot', '--no-preview'], { noPreview: true }],
    [['console', '--since', '12', '--follow'], { since: 12, follow: true }],
    [['eval', '1', '--current-tab'], { currentTab: true }],
    [['shot', '--current-tab', '--source', 'page'], { currentTab: true, source: 'page' }],
    [['console', '--current-tab', '--follow'], { currentTab: true, follow: true }],
    [['info', '--current-tab'], { currentTab: true }],
    [['touch', 'tap', '1', '2', '--current-tab'], { currentTab: true }],
    [['touch', 'tap', '--selector', '#send'], { selector: '#send' }],
    [['touch', 'hold', '--text', 'Send it', '--ms', '800'], { text: 'Send it', ms: 800 }],
    [['type', 'hello', '--into', '#name', '--clear'], { into: '#name', clear: true }],
    [['type', '--file', '-'], { file: '-' }],
    [['type', '--clear'], { clear: true }],
    [['type', '', '--clear'], { clear: true }],
    [['key', 'ctrl+a', '--times', '2', '--current-tab'], { times: 2, currentTab: true }],
    [['open', 'a.html', '--dialogs', 'accept'], { dialogs: 'accept' }],
    [['shot', '--dialogs', 'dismiss'], { dialogs: 'dismiss' }],
    [['status'], {}],
    [['doctor'], {}],
  ] as const) {
    assert.deepEqual(parseCli([...argv, '--json']).flags, { json: true, ...flags }, argv.join(' '));
  }
});

test('no argument, --help, -h and help give three examples and the usage, and --version the version', () => {
  for (const argv of [[], ['--help'], ['-h'], ['help'], ['help', '--json']]) {
    const text = textAskedFor(argv) ?? '';
    const [examples = '', usage = ''] = text.split('\n\n');
    assert.match(examples, /^Examples:(\n  cdphone \S+.*){3}$/, argv.join(' '));
    assert.match(usage, /^Usage:\n  cdphone up [^]*cdphone touch pinch[^]*--timeout[^]*-t local/, argv.join(' '));
    // Each example is what it says: a command that can be typed as it is.
    for (const line of examples.split('\n').slice(1)) {
      const [command = ''] = line.trim().split(/ {2,}/);
      assert.doesNotThrow(() => parseCli(command.split(' ').slice(1)), command);
    }
  }
  for (const argv of [['shot', '--help'], ['--help', 'shot'], ['shot', '-h', '--out', 'a.png'], ['help', 'shot']]) {
    const text = textAskedFor(argv) ?? '';
    assert.match(text, /^Usage: cdphone shot \[--out.*\n.*-t or --target <id\|alias\|serial>/, argv.join(' '));
    assert.doesNotMatch(text, /cdphone up/);
  }
  for (const [command, takesTarget] of [
    ['doctor', true], ['open', true], ['eval', true], ['console', true], ['info', true], ['type', true], ['key', true],
    ['touch', true],
    ['up', false], ['down', false], ['status', false], ['devices', false],
  ] as const) {
    const text = textAskedFor([command, '--help']) ?? '';
    assert.ok(text.includes(`cdphone ${command}`), text);
    assert.equal(text.includes('-t local'), takesTarget, command);
    assert.equal(text.includes('--current-tab'), takesTarget && command !== 'open' && command !== 'doctor', command);
  }
  assert.match(textAskedFor(['key', '--help']) ?? '', /\nThe keys are enter, .* pagedown and any character.* back, /);
  const { version } = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8'));
  for (const argv of [['--version'], ['version'], ['-v'], ['-V']]) assert.equal(textAskedFor(argv), version, argv[0]);

  // An expression, or a file, can have these names.
  for (const argv of [['eval', 'help'], ['open', 'help'], ['eval', '--', '--help'], ['status'], ['--json']]) {
    assert.equal(textAskedFor(argv), undefined, argv.join(' '));
  }
  assert.equal(parseCli(['eval', '--', '--help']).positionals[0], '--help');
  for (const argv of [['help', 'launch'], ['launch', '--help']]) {
    assert.throws(() => textAskedFor(argv), (e: ToolError) => e.code === 'bad_usage' && /"launch"/.test(e.message));
  }
});

test('an empty command line asks for an introduction, and the others for all the help or that of a command', () => {
  for (const [argv, question] of [
    [[], { about: 'start' }], [['--help'], { about: 'everything' }], [['help'], { about: 'everything' }],
    [['shot', '-h'], { about: 'command', name: 'shot' }], [['help', 'shot'], { about: 'command', name: 'shot' }],
    [['--version'], { about: 'version' }], [['shot'], undefined],
  ] as const) assert.deepEqual(questionIn([...argv]), question, argv.join(' '));
});

test('a mistyped command, option or gesture gets the nearest one, before the usage', () => {
  const suggestion = (argv: string[]) => {
    try {
      parseCli(argv);
    } catch (e) {
      assert.ok(e instanceof ToolError);
      assert.match(e.hint, /Usage:/, argv.join(' '));
      return /^Did you mean "(.*)"\?\n/.exec(e.hint)?.[1];
    }
    assert.fail(argv.join(' '));
  };
  for (const [argv, expected] of [
    [['sht'], 'shot'], [['conosle'], 'console'], [['devcies'], 'devices'], [['stat'], 'status'],
    [['Open', 'x'], 'open'], [['pu'], 'up'], [['cons'], 'console'], [['evaluate'], 'eval'],
    // What other tools call them.
    [['screenshot'], 'shot'], [['logs'], 'console'], [['stop'], 'down'], [['tap', '1', '2'], 'touch tap'],
    [['phones'], 'devices'],
    [['launch'], undefined], [['do'], undefined], [['update'], undefined], [['constructor'], undefined],
    [['shot', '--no-previw'], '--no-preview'], [['open', 'x', '--tiemout', '5s'], '--timeout'],
    [['eval', '1', '--traget', 'x'], '--target'], [['shot', '--output', 'a.png'], '--out'], [['--hlep'], '--help'],
    // A letter stands for the only option of the command that starts with it.
    [['shot', '-o', 'a.png'], '--out'], [['eval', '-f', 'a.js'], '--file'], [['console', '-f'], '--follow'],
    [['open', 'x', '-w'], undefined], [['eval', '-1'], undefined],
    // Only what this command takes.
    [['status', '--folow'], undefined], [['status', '--verbose'], undefined], [['status', '-v'], undefined],
    [['press', 'enter'], 'key'], [['write', 'a'], 'type'], [['key', 'entr'], 'enter'], [['key', 'pagedwn'], 'pagedown'],
    [['key', 'homescreen'], 'home-screen'], [['key', 'bacck'], 'back'], [['key', 'f1'], undefined],
    [['touch', 'tapp', '1', '2'], 'tap'], [['touch', 'press', '1', '2'], undefined], [['touch'], undefined],
  ] as const) assert.equal(suggestion([...argv]), expected, argv.join(' '));
});

test('in a terminal, the hint of a mistake names the help rather than every usage', () => {
  const hintOf = (argv: string[]) => {
    try {
      parseCli(argv);
    } catch (e) {
      assert.ok(e instanceof Misuse);
      const { code, message, hint } = e.toShort();
      assert.deepEqual([code, message], ['bad_usage', e.message]);
      return hint;
    }
    assert.fail(argv.join(' '));
  };
  assert.equal(hintOf(['sht']), 'Did you mean "shot"?\n"cdphone --help" lists the commands.');
  assert.equal(hintOf(['launch']), '"cdphone --help" lists the commands.');
  assert.equal(hintOf(['down', 'now']), 'Usage: cdphone down\n"cdphone down --help" tells more.');
  assert.equal(hintOf(['info', '-t']), 'Write it after the option, such as -t local.\n'
    + 'Usage: cdphone info [-t <browser>]\n"cdphone info --help" tells more.');
});

test('unknown command, missing argument, non-numeric coordinate → bad_usage with usage in hint', () => {
  for (const [argv, message] of [
    [[], /No command/], [['--json'], /No command/], [['launch'], /"launch"/], [['constructor'], /"constructor"/],
  ] as const) {
    refuses([...argv], message, /cdphone up [^]*cdphone touch pinch/);
  }
  for (const [argv, message, hint] of [
    [['open'], /address, a port of this computer or a file/, /^Usage: cdphone open <url\|port\|file>/],
    [['open', ''], /address, a port/, /cdphone open/],
    [['open', 'a.html', 'b.html'], /"b\.html"/, /cdphone open/],
    [['eval'], /expression/, /cdphone eval <expr>/],
    [['eval', '1', '--file', 'a.js'], /--file/, /cdphone eval/],
    [['open', 'a.html', '--wait', '--wait-for', 'x'], /--wait-for/, /cdphone open/],
    [['eval', '1', '--background', '--current-tab'], /--background or --current-tab/, /cdphone eval/],
    [['shot', '--source', 'screen', '--current-tab'], /--source screen or --current-tab/, /cdphone shot/],
    [['eval', '1', '--dialogs', 'yes'], /--dialogs must be accept or dismiss, not "yes"/, /cdphone eval/],
    [['console', '--dialogs', 'accept'], /no option --dialogs/, /cdphone console/],
    [['status', 'now'], /"now"/, /cdphone status/],
    [['type'], /a text, or a file with --file/, /cdphone type <text>/],
    [['type', ''], /The text is empty/, /cdphone type <text>/],
    [['type', 'a', '--file', 'b'], /either a text or --file/, /cdphone type/],
    [['type', 'two', 'words'], /^Put the text between quotes: it is in 2 parts$/, /cdphone type/],
    [['key'], /name of a key/, /cdphone key <name>/],
    [['key', 'ctrl+enterr'], /There is no key "ctrl\+enterr"/, /cdphone key/],
    [['key', 'f5'], /There is no key "f5"/, /^The keys are enter, .* ctrl\+a\. .* back, .*"cdphone type"\.\nUsage: /],
    [['key', 'ctrl+back'], /There is no key "ctrl\+back"/, /cdphone key/],
    [['key', 'a', 'b'], /"b"/, /cdphone key/],
    [['key', 'a', '--times', '0'], /--times must be a whole number above 0/, /cdphone key/],
    [['key', 'a', '--times', '1.5'], /--times must be a whole number/, /cdphone key/],
    [['key', 'back', '--times', '101'], /--times must be 100 at most for a key of Android, not 101/, /cdphone key/],
    [['touch'], /gesture/, /cdphone touch tap [^]*cdphone touch pinch/],
    [['touch', 'press', '1', '2'], /"press"/, /cdphone touch tap/],
    [['touch', 'tap', '1'], /<x> <y>/, /cdphone touch tap <x> <y>$/m],
    [['touch', 'tap', '1', '2', '3'], /<x> <y>/, /cdphone touch tap/],
    [['touch', 'tap', '1', 'left'], /"left"/, /cdphone touch tap/],
    [['touch', 'tap', '1', '0x10'], /"0x10"/, /cdphone touch tap/],
    [['touch', 'tap', '1', '2', '--ms', '5'], /--ms/, /cdphone touch tap/],
    [['touch', 'hold', '1', '2'], /--ms/, /cdphone touch hold/],
    [['touch', 'hold', '1', '2', '--ms', 'long'], /"long"/, /cdphone touch hold/],
    [['touch', 'tap', '1', '2', '--selector', 'a'], /either --selector or <x> <y>/, /cdphone touch tap --selector/],
    [['touch', 'tap', '--text', 'a', '--selector', 'a'], /either --selector or --text/, /touch tap --selector/],
    [['touch', 'hold', '--text', 'a'], /"touch hold" needs its duration, --ms/, /touch hold --selector .* --ms <n>$/],
    [['touch', 'tap', '--text', 'a', '--ms', '5'], /"touch tap" has no option --ms/, /cdphone touch tap/],
    [['touch', 'swipe', '--selector', 'a', '--ms', '5'], /"touch swipe" has no option --selector/, /touch swipe <x1>/],
    [['touch', '--selector', 'a'], /Give a gesture/, /cdphone touch tap --selector/],
    [['touch', 'tap'], /<x> <y>, --selector or --text/, /^Usage:\n  cdphone touch tap <x> <y>\n  cdphone touch tap --/],
    [['touch', 'tap', '#send'], /<x> <y>, --selector or --text/, /^To .*write --selector "#send" or --text "#send"\./],
    [['touch', 'hold', 'Sign', 'in', '--ms', '9'], /<x> <y>, --selector or --text/, /--text "Sign in"\.\nUsage:/],
  ] as const) {
    refuses([...argv], message, hint);
  }
  assert.equal(parseCli(['key', 'a', '--times', '101']).flags.times, 101);
});

test('an option that is unknown, out of place or without a value is refused', () => {
  for (const [argv, message] of [
    [['status', '--verbose'], /--verbose/],
    [['shot', '--wait'], /--wait/],
    // It always has a tab of its own.
    [['open', 'a.html', '--current-tab'], /no option --current-tab/],
    [['doctor', '--current-tab'], /no option --current-tab/],
    [['eval', '1', '--ms', '5'], /--ms/],
    [['up', '--serve', ''], /--serve has an empty value/],
    // These do not act on one browser, and must not let anyone think so.
    [['up', '--target', 'pc'], /no option --target/],
    [['down', '--target', 'pc'], /no option --target/],
    [['status', '--target', 'pc'], /no option --target/],
    [['devices', '--target', 'pc'], /no option --target/],
    [['devices', '-t', 'pc'], /no option --target/],
    [['up', '--serve='], /--serve/],
    [['eval', '1', '--target', ''], /--target/],
    [['eval', '1', '-t='], /--target/],
    [['eval', '1', '--timeout', '0'], /--timeout/],
    [['shot', '--source', 'canvas'], /--source/],
    [['console', '--since', '-1'], /--since/],
    [['console', '--since', 'yesterday'], /"yesterday"/],
  ] as const) {
    refuses([...argv], message, new RegExp(`cdphone ${argv[0]}`));
  }
  refuses(['eval', '1', '--timeout', 'soon'], /"soon"/, /30s/);
  // Node also explains how to give a value that starts with a dash, which is not what these are.
  for (const argv of [['status', '--verbose'], ['status', '-v'], ['eval', '--verbose'], ['--verbose']]) {
    assert.throws(() => parseCli(argv), (e: ToolError) => /^Unknown option '--?v\w*'$/.test(e.message), argv.join(' '));
  }
});

test('an option without its value gets an example of one', () => {
  for (const [argv, message, advice] of [
    [['shot', '--out'], '--out needs a value', 'Write it after the option, such as --out page.png.'],
    [['info', '-t'], '-t needs a value', 'Write it after the option, such as -t local.'],
    [['info', '--target'], '--target needs a value', 'Write it after the option, such as --target local.'],
    [['eval', '--file'], '--file needs a value', 'Write it after the option, such as --file script.js.'],
    [['type', '--file'], '--file needs a value', 'Write it after the option, such as --file notes.txt.'],
    [['shot', '--out', '--json'], '--out needs a value, and "--json" is another option', '--out page.png.'],
    [['shot', '--out', 'a', '--out', '-t', 'x'], '--out needs a value, and "-t" is another option', '--out page.png.'],
    [['up', '--serve', '--timeout=5s'], '--serve needs a value, and "--timeout=5s" is another option', '--serve site.'],
    [['touch', 'tap', '--text', '-5'], 'The value of --text starts with a dash', 'after an equals sign: --text=-5'],
    // Only -t and -h are options of one letter.
    ...['-the', '-hide', '-total', '-xfile'].map((text) => [
      ['touch', 'tap', '--text', text], 'The value of --text starts with a dash', `equals sign: --text=${text}`,
    ] as const),
    [['shot', '--out', '-test.png'], 'The value of --out starts with a dash', 'equals sign: --out=-test.png'],
    [['shot', '--out', '-h'], '--out needs a value, and "-h" is another option', '--out page.png.'],
    [['shot', '--out', '-t=local'], '--out needs a value, and "-t=local" is another option', '--out page.png.'],
    // No sign would make these right.
    [['touch', 'hold', '5', '5', '--ms', '-500'], '--ms must be a positive number, not "-500"', 'as in --ms 500.'],
    [['console', '--since', '-1'], '--since must be a positive number, not "-1"', 'as in --since 12.'],
    [['key', 'a', '--times', '-2'], '--times must be a whole number above 0, not "-2"', 'as in --times 3.'],
    [['shot', '--timeout', '-5s'], '--timeout must be a positive duration, not "-5s"', 'as in --timeout 30s.'],
    [['shot', '--json=1'], '--json takes no value', undefined],
  ] as const) {
    assert.throws(() => parseCli([...argv]), (e: unknown) => {
      assert.ok(e instanceof Misuse);
      assert.deepEqual([e.code, e.message], ['bad_usage', message]);
      const [first = '', usage] = e.hint.split('\n');
      if (advice === undefined) assert.match(first, /^Usage: cdphone shot/);
      else assert.ok(first.endsWith(advice) && usage?.startsWith('Usage:'), e.hint);
      return true;
    }, argv.join(' '));
  }
  assert.throws(() => parseCli(['--timeout']), (e: ToolError) => (
    /^Write it after the option, such as --timeout 30s\.\nUsage:\n  cdphone up /.test(e.hint)
  ));
  // With the sign, the answer is the same.
  refuses(['touch', 'hold', '5', '5', '--ms=-500'], /^--ms must be a positive number, not "-500"$/, /touch hold/);
  refuses(['key', 'a', '--times=-2'], /^--times must be a whole number above 0, not "-2"$/, /cdphone key/);
  // What it says to write is accepted.
  assert.equal(parseCli(['touch', 'tap', '--text=-5']).flags.text, '-5');
});

test('toJson: no control character reaches the terminal, and the data stays the same', () => {
  const all = Array.from({ length: 0xa2 }, (_, code) => String.fromCharCode(code)).join('');
  const answer = ok({ type: 'string', value: `${all}é` }, meta);
  const line = toJson(answer);
  assert.doesNotMatch(line, /\p{Cc}/u);
  for (const escaped of ['~\\u007f\\u0080', '\\u009b']) assert.ok(line.includes(escaped), line);
  assert.deepEqual(JSON.parse(line), answer);
});

test('toJson: only ASCII comes out, and what it stands for stays the same', () => {
  // Windows PowerShell reads the output of a program with an old code page.
  const value = 'D\u00e9veloppeur \u00e9t\u00e9 \u20ac \ud83d\ude00 alone \ud83d \uffff';
  const line = toJson({ value });
  assert.match(line, /^[ -~]+$/);
  assert.ok(line.includes('D\\u00e9veloppeur'), line);
  assert.deepEqual(JSON.parse(line), { value });
});

test('toJson: a very long text comes out whole, and does not take much more memory than itself', () => {
  // The quote before them shifts the pairs, so that a slice ends in the middle of one.
  const emojis = '\ud83d\ude00'.repeat(1_000_000);
  const line = toJson(emojis);
  assert.ok(/^[ -~]+$/.test(line) && JSON.parse(line) === emojis);

  // Node crashes when it has tens of millions of characters to replace at once. A small heap shows it with fewer.
  const script = `import { toJson } from ${JSON.stringify(import.meta.resolve('../src/cli/output.ts'))};
    console.log(toJson('a\\u00e9'.repeat(4_000_000)).length)`;
  const options = ['--import', 'tsx', '--max-old-space-size=150', '--input-type=module'];
  const { stdout, stderr } = spawnSync(process.execPath, [...options, '-e', script], { encoding: 'utf8' });
  assert.equal(stdout, '28000002\n', stderr);
});

test('commandLine quotes what a shell would change', () => {
  const page = ['open', 'site/page.html', '--wait-for', 'a > 1', '-t', 'R5CT1234:chrome'];
  assert.equal(commandLine(page, 'linux'), "cdphone open site/page.html --wait-for 'a > 1' -t R5CT1234:chrome");
  assert.equal(commandLine(page, 'win32'), 'cdphone open site/page.html --wait-for "a > 1" -t R5CT1234:chrome');
  for (const [arg, posix, windows] of [
    ["l'\u00e9t\u00e9", "'l'\\''\u00e9t\u00e9'", '"l\'\u00e9t\u00e9"'],
    ['C:\\my site\\a.html', "'C:\\my site\\a.html'", '"C:\\my site\\a.html"'],
    // Before a double quote, a backslash would change its meaning.
    ['C:\\', "'C:\\'", '"C:\\\\"'],
    // PowerShell replaces what follows a dollar sign between double quotes.
    ["$('a')", "'$('\\''a'\\'')'", "'$(''a'')'"],
    ['', "''", '""'],
  ] as const) {
    assert.equal(commandLine([arg], 'linux'), `cdphone ${posix}`);
    assert.equal(commandLine([arg], 'win32'), `cdphone ${windows}`);
  }
});

test('exitCodeOf gives the exit code of each error', () => {
  assert.equal(exitCodeOf(ok({}, meta)), 0);
  for (const [code, expected] of [
    ['bad_usage', 2], ['service_not_running', 3], ['no_device', 4], ['timeout', 5],
    ['page_exception', 6], ['unsupported_on_target', 7], ['internal', 70],
  ] as [ErrorCode, number][]) {
    assert.equal(exitCodeOf(fail(new ToolError(code, 'x'), meta)), expected, code);
  }
});
