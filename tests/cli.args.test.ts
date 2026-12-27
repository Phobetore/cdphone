import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseCli, textAskedFor } from '../src/cli/args.js';
import { commandLine, exitCodeOf, render, toJson } from '../src/cli/output.js';
import { fail, ok } from '../src/core/envelope.js';
import { ToolError, type ErrorCode } from '../src/core/errors.js';

const meta = { startedAt: Date.now() };
const terminal = { json: false, isTTY: true };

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
  refuses(['eval', '-1'], /-- "-1"/, /cdphone eval/);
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
    [['shot', '--out', 'a.png', '--source', 'screen'], { out: 'a.png', source: 'screen' }],
    [['console', '--since', '12', '--follow'], { since: 12, follow: true }],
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
    ['doctor', true], ['open', true], ['eval', true], ['console', true], ['info', true], ['touch', true],
    ['up', false], ['down', false], ['status', false], ['devices', false],
  ] as const) {
    const text = textAskedFor([command, '--help']) ?? '';
    assert.ok(text.includes(`cdphone ${command}`), text);
    assert.equal(text.includes('-t local'), takesTarget, command);
  }
  const { version } = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8'));
  assert.equal(textAskedFor(['--version']), version);

  // An expression, or a file, can have these names.
  for (const argv of [['eval', 'help'], ['open', 'help'], ['eval', '--', '--help'], ['status'], ['--json']]) {
    assert.equal(textAskedFor(argv), undefined, argv.join(' '));
  }
  assert.equal(parseCli(['eval', '--', '--help']).positionals[0], '--help');
  for (const argv of [['help', 'launch'], ['launch', '--help']]) {
    assert.throws(() => textAskedFor(argv), (e: ToolError) => e.code === 'bad_usage' && /"launch"/.test(e.message));
  }
});

test('unknown command, missing argument, non-numeric coordinate → bad_usage with usage in hint', () => {
  for (const [argv, message] of [
    [[], /No command/], [['--json'], /No command/], [['launch'], /"launch"/], [['constructor'], /"constructor"/],
  ] as const) {
    refuses([...argv], message, /cdphone up [^]*cdphone touch pinch/);
  }
  for (const [argv, message, hint] of [
    [['open'], /address or a file/, /^Usage: cdphone open <url\|file>/],
    [['open', ''], /address or a file/, /cdphone open/],
    [['open', 'a.html', 'b.html'], /"b\.html"/, /cdphone open/],
    [['eval'], /expression/, /cdphone eval <expr>/],
    [['eval', '1', '--file', 'a.js'], /--file/, /cdphone eval/],
    [['open', 'a.html', '--wait', '--wait-for', 'x'], /--wait-for/, /cdphone open/],
    [['status', 'now'], /"now"/, /cdphone status/],
    [['touch'], /gesture/, /cdphone touch tap [^]*cdphone touch pinch/],
    [['touch', 'press', '1', '2'], /"press"/, /cdphone touch tap/],
    [['touch', 'tap', '1'], /<x> <y>/, /cdphone touch tap <x> <y>$/m],
    [['touch', 'tap', '1', '2', '3'], /<x> <y>/, /cdphone touch tap/],
    [['touch', 'tap', '1', 'left'], /"left"/, /cdphone touch tap/],
    [['touch', 'tap', '1', '0x10'], /"0x10"/, /cdphone touch tap/],
    [['touch', 'tap', '1', '2', '--ms', '5'], /--ms/, /cdphone touch tap/],
    [['touch', 'hold', '1', '2'], /--ms/, /cdphone touch hold/],
    [['touch', 'hold', '1', '2', '--ms', 'long'], /"long"/, /cdphone touch hold/],
  ] as const) {
    refuses([...argv], message, hint);
  }
});

test('an option that is unknown, out of place or without a value is refused', () => {
  for (const [argv, message] of [
    [['status', '--verbose'], /--verbose/],
    [['shot', '--wait'], /--wait/],
    [['eval', '1', '--ms', '5'], /--ms/],
    [['up', '--serve'], /--serve/],
    [['up', '--serve', ''], /--serve/],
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
  // Node writes some of its messages on several lines.
  assert.throws(() => parseCli(['up', '--serve', '--json']), (e: ToolError) => !e.message.includes('\n'));
});

test('render: non-TTY prints one JSON line ; --json forces JSON on a TTY', () => {
  const answer = ok({ type: 'string', value: 'two\nlines' }, { target: 'local:default', startedAt: Date.now() });
  const failure = fail(new ToolError('bad_usage', 'a\nb', { hint: 'c\nd' }), meta);
  for (const envelope of [answer, failure]) {
    for (const opts of [{ json: false, isTTY: false }, { json: true, isTTY: true }, { json: true, isTTY: false }]) {
      const text = render('eval', envelope, opts);
      assert.ok(!text.includes('\n'));
      assert.deepEqual(JSON.parse(text), envelope);
    }
  }
});

test('render: TTY error shows code, message and hint', () => {
  const error = new ToolError('device_locked', 'The phone R5CT1234 is locked', { hint: 'Unlock it.' });
  assert.equal(render('eval', fail(error, meta), terminal), 'device_locked: The phone R5CT1234 is locked\nUnlock it.');
});

test('render: a TTY gets a value for eval, a path for shot, tables for status and devices', () => {
  const show = (command: string, data: unknown) => render(command, ok(data, meta), terminal);
  assert.equal(show('eval', { type: 'string', value: 'two\nlines' }), 'two\nlines');
  assert.equal(show('eval', { type: 'number', value: 'NaN' }), 'NaN');
  assert.equal(show('eval', { type: 'undefined', value: null }), 'undefined');
  assert.equal(show('eval', { type: 'promise', value: null }), 'promise');
  assert.equal(show('eval', { type: 'object', value: { a: [1] } }), JSON.stringify({ a: [1] }, null, 2));
  assert.equal(show('shot', { path: '/tmp/a.png', width: 1, height: 2, bytes: 3 }), '/tmp/a.png');

  const target = { driver: 'local', serial: 'local', browser: { slug: 'x', name: 'Chrome', version: '140.0' } };
  const targets = [
    { ...target, id: 'local:default', gatewayPort: 9222 },
    { ...target, id: 'local:swiftshader', alias: 'cpu', gatewayPort: null },
  ];
  const status = {
    version: '0.1.0', pid: 42, startedAt: '2026-01-02T03:04:05.000Z', controlPort: 5000,
    serve: { dir: '/www', port: 4780 }, targets,
  };
  const table = [
    'TARGET             ALIAS  BROWSER       PORT',
    'local:default      -      Chrome 140.0  9222',
    'local:swiftshader  cpu    Chrome 140.0  -',
  ].join('\n');
  for (const [command, data] of [['status', status], ['up', { ...status, alreadyRunning: true }]] as const) {
    const text = show(command, data);
    assert.ok(text.includes(table), text);
    for (const part of ['0.1.0', '42', '/www', 'http://localhost:4780/']) assert.ok(text.includes(part), part);
  }
  assert.match(show('up', { ...status, alreadyRunning: true }), /already/);
  assert.match(show('status', { ...status, targets: [] }), /cdphone devices/);

  const text = show('devices', {
    devices: [
      { serial: 'local', label: 'This PC', driver: 'local', state: 'ready' },
      { serial: 'R5CT1234', label: 'Pixel 7', driver: 'android', state: 'unauthorized', hint: 'Accept the request.' },
    ],
    targets,
  });
  assert.ok(text.includes(table), text);
  assert.match(text, /^R5CT1234 +Pixel 7 +unauthorized$/m);
  assert.match(text, /R5CT1234: Accept the request\./);
});

test('render: a TTY gets a line per check for doctor, with the hint below and a colour for the mark only', () => {
  const checks = [
    { id: 'node', ok: true, skipped: false, detail: 'Node.js 22.16.0' },
    { id: 'authorization', ok: false, skipped: false, detail: 'ok\nR5CT:\u001b[32m x', hint: 'Unlock it.\nAccept.' },
    { id: 'screen', ok: false, skipped: true, detail: 'Not checked' },
  ];
  const plain = [
    'ok    node           Node.js 22.16.0',
    'fail  authorization  ok R5CT:[32m x',
    '      Unlock it. Accept.',
    'skip  screen         Not checked',
  ].join('\n');
  const answer = ok({ checks }, meta);
  assert.equal(render('doctor', answer, terminal), plain);
  const coloured = plain.replace(/^ok/, '\u001b[32mok\u001b[39m').replace(/^fail/m, '\u001b[31mfail\u001b[39m');
  assert.equal(render('doctor', answer, { ...terminal, hasColors: true }), coloured);
  // Only the marks of this command: a page can say "ok" too.
  const page = ok({ type: 'string', value: 'ok\nfail' }, meta);
  assert.equal(render('eval', page, { ...terminal, hasColors: true }), 'ok\nfail');
});

test('render: what a page says cannot control the terminal', () => {
  const text = '\u001b]0;title\u0007red\u001b[31m\r\u009b2J\ttab';
  const entry = { seq: 1, ts: 0, kind: 'warning', text, url: 'http://localhost/a.js', line: 3 };
  assert.equal(render('eval', ok({ type: 'string', value: text }, meta), terminal), ']0;titlered[31m2J\ttab');
  const shown = render('console', ok({ entries: [entry], cursor: 1 }, meta), terminal);
  assert.equal(shown, 'warning ]0;titlered[31m2J\ttab (http://localhost/a.js:3)');
});

test('toJson: no control character reaches the terminal, and the data stays the same', () => {
  const all = Array.from({ length: 0xa2 }, (_, code) => String.fromCharCode(code)).join('');
  const answer = ok({ type: 'string', value: `${all}é` }, meta);
  for (const line of [render('eval', answer, { json: true, isTTY: true }), toJson(answer)]) {
    assert.doesNotMatch(line, /\p{Cc}/u);
    for (const escaped of ['~\\u007f\\u0080', '\\u009b']) assert.ok(line.includes(escaped), line);
    assert.deepEqual(JSON.parse(line), answer);
  }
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
    ['trial_failed', 1], ['bad_usage', 2], ['service_not_running', 3], ['no_device', 4], ['timeout', 5],
    ['page_exception', 6], ['unsupported_on_target', 7], ['internal', 70],
  ] as [ErrorCode, number][]) {
    assert.equal(exitCodeOf(fail(new ToolError(code, 'x'), meta)), expected, code);
  }
});
