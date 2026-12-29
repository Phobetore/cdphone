import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { RequestListener } from 'node:http';
import { join, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { json, text } from 'node:stream/consumers';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fail, ok } from '../src/core/envelope.js';
import { ToolError, withTimeout } from '../src/core/errors.js';
import { cleanUp } from './helpers/cleanup.js';
import { newProject } from './helpers/cli.js';
import { serve } from './helpers/page.js';
import { png } from './helpers/png.js';

const HIDE_CURSOR = '\u001b[?25l';
const SHOW_CURSOR = '\u001b[?25h';
const ERASED = `\r\u001b[K${SHOW_CURSOR}`;
/** What stays visible: on a busy computer, any command can last long enough to say what it does, even several times. */
const visible = (stderr: string) => stderr.replace(/\u001b\[\?25l[^]*?\r\u001b\[K\u001b\[\?25h/g, '');

const id = 'R5CT1234:chrome';
const target = {
  id, driver: 'android', serial: 'R5CT1234', browser: { slug: 'chrome', name: 'Chrome', version: '151.0' },
  capabilities: {}, gatewayPort: 9222,
};
const devices = [{ serial: 'R5CT1234', label: 'Pixel 8', driver: 'android', state: 'ready' }];
const image = png(2, 2, [[0, 1, 2, 3, 4, 5, 6], [0, 7, 8, 9, 1, 1, 1]], { colorType: 2 });
const ANSWERS: Record<string, object> = {
  open: { url: 'https://example.com/', status: 200 },
  eval: { type: 'object', value: { a: 'é' } },
  shot: { pngBase64: image.toString('base64'), width: 2, height: 2, name: 'Moto g(7) Été:chrome' },
  console: { entries: [{ seq: 1, ts: 0, kind: 'warning', text: 'low\u001b[31m' }], cursor: 1 },
  type: { field: { tag: 'input', text: 'Nom', selector: '#name' }, length: 3 },
  key: {},
  touch: { hit: { tag: 'button', text: 'Envoyé', selector: '#send' } },
  devices: { devices, targets: [target] },
};

/** A project whose commands talk to a site that answers like a service with one phone. */
async function projectWithPhone(t: TestContext, changes: Record<string, RequestListener> = {}) {
  const project = await newProject(t);
  const answer = (data: object): RequestListener => (_req, res) => {
    res.end(JSON.stringify(ok(data, { target: id, startedAt: Date.now() })));
  };
  const status: RequestListener = (req, res) => {
    void json(req).then((body) => {
      const isAsked = (body as { devices?: boolean }).devices === true;
      answer({
        version: '0.1.0', pid: 42, startedAt: new Date().toISOString(), controlPort: 5000, serve: null,
        drivers: ['local', 'android'], targets: [target], ...(isAsked && { devices }),
      })(req, res);
    });
  };
  const commands = Object.entries(ANSWERS).map(([name, data]) => [name, answer(data)] as const);
  const all = { ...Object.fromEntries(commands), status, ...changes };
  project.pretend(await serve(t, Object.fromEntries(
    Object.entries(all).map(([name, listener]) => [`/v1/${name}`, listener]),
  )));
  return project;
}

const COMMANDS = [
  ['open', 'https://example.com/'], ['eval', '1'], ['shot', '--out', 'a.png'], ['console'], ['touch', 'tap', '1', '2'],
  ['devices'], ['status'], ['up'], ['shto'], ['--help'], ['shot', '--help'],
];

test('a program gets the same output with --json in a terminal, and with FORCE_COLOR without one', async (t) => {
  const { run, runInTerminal } = await projectWithPhone(t);
  const withoutTime = (output: string) => output.replace(/"durationMs":\d+/, '').replace(/"startedAt":"[^"]*"/, '');
  t.after(() => { delete process.env.FORCE_COLOR; });
  /** A command takes its environment when it starts, and not later. */
  const runWithColours = (args: string[]) => {
    process.env.FORCE_COLOR = '3';
    const result = run(...args);
    delete process.env.FORCE_COLOR;
    return result;
  };
  for (const args of COMMANDS) {
    const [{ stdout, stderr, code }, forced, asked] = await Promise.all([
      run(...args), runWithColours(args), runInTerminal({ colours: 2 ** 24 }, ...args, '--json'),
    ]);
    assert.doesNotMatch(stdout + stderr, /\u001b/, args.join(' '));
    if (!args.includes('--help')) assert.match(stdout, /^\{.*\}\n$/, args.join(' '));
    for (const other of [forced, asked]) {
      assert.deepEqual([withoutTime(other.stdout), other.code], [withoutTime(stdout), code], args.join(' '));
    }
    assert.equal(forced.stderr, stderr);
  }
});

test('only the waits are left out of what stays visible', () => {
  const waiting = (what: string) => `${HIDE_CURSOR}\r⠋ ${what}\u001b[K\r⠙ ${what}\u001b[K${ERASED}`;
  assert.equal(visible(`${waiting('Starting')}Started.\n${waiting('Looking')}`), 'Started.\n');
  assert.equal(visible('Started.\n'), 'Started.\n');
});

test('in a terminal, a result says where the command took place', async (t) => {
  const { run, runInTerminal } = await projectWithPhone(t);
  const show = async (...args: string[]) => {
    const { stdout, stderr, code } = await runInTerminal({}, ...args);
    assert.deepEqual([visible(stderr), code], ['', 0], args.join(' '));
    return stdout;
  };
  const opened = await show('open', 'https://example.com');
  assert.match(opened, /^✓ https:\/\/example\.com\/   200   Chrome on Pixel 8   0\.\d s\n$/);
  assert.equal(await show('touch', 'tap', '10', '20.5'), (
    '✓ Tapped at 10, 20.5   button "Envoyé"   Chrome on Pixel 8\n'
  ));
  assert.equal(await show('touch', 'tap', '--text', 'envoyé'), '✓ Tapped button "Envoyé"   Chrome on Pixel 8\n');
  assert.equal(await show('type', 'Zoé'), '✓ Typed 3 characters   input "Nom"   Chrome on Pixel 8\n');
  assert.equal(await show('key', 'tab', '--times', '2'), '✓ Pressed tab 2 times   Chrome on Pixel 8\n');
  assert.equal(await show('eval', '1'), "{ a: 'é' }\n");
  assert.match(await show('console'), /^\d\d:\d\d:\d\d  warning    low\[31m\n$/);
  const found = await show('devices');
  assert.match(found, /● Pixel 8        R5CT1234\n    └ Chrome 151   -t R5CT1234   127\.0\.0\.1:9222\n/);
  for (const command of ['status', 'up']) assert.ok((await show(command)).endsWith(found), command);
  // The result alone tells what it goes to: here, a file or another program.
  assert.match((await run('eval', '1')).stdout, /^\{"ok":true/);
  const { stdout } = await runInTerminal({ streams: ['stderr'] }, 'eval', '1');
  assert.match(stdout, /^\{"ok":true/);
});

test('in a terminal, what was done is told even when the service no longer says where', async (t) => {
  const { runInTerminal } = await projectWithPhone(t, { status: (_req, res) => {
    res.end(JSON.stringify(fail(new ToolError('internal', 'busy'), { startedAt: Date.now() })));
  } });
  const show = async (...args: string[]) => (await runInTerminal({}, ...args)).stdout;
  assert.equal(await show('touch', 'tap', '10', '20.5'), `✓ Tapped at 10, 20.5   button "Envoyé"   ${id}\n`);
  assert.equal(await show('key', 'tab', '--times', '2'), `✓ Pressed tab 2 times   ${id}\n`);
  assert.equal(await show('type', 'Zoé'), `✓ Typed 3 characters   input "Nom"   ${id}\n`);
});

test('shot draws the image in a terminal that has every colour, unless it is told not to', async (t) => {
  const { dir, runInTerminal } = await projectWithPhone(t);
  const shot = async (colours: number, ...args: string[]) => (await runInTerminal({ colours }, 'shot', ...args)).stdout;
  const line = `✓ ${join('new', 'a.png')}   2 x 2   ${image.length} bytes\n`;
  assert.equal(await shot(1, '--out', join('new', 'a.png')), line);
  assert.equal(await shot(1, '--out', join(dir, 'new', 'a.png')), line);
  const drawn = await shot(2 ** 24, '--out', join('new', 'a.png'));
  assert.match(drawn, /\u001b\[38;2;1;2;3m\u001b\[48;2;7;8;9m▀.*▀\u001b\[39;49m\n\n$/);
  assert.doesNotMatch(await shot(2 ** 24, '--no-preview'), /▀/);
  assert.doesNotMatch(await shot(256), /▀/);
  assert.ok((await shot(1)).startsWith(`✓ cdphone-out${sep}shot-moto-g-7-été-chrome-`));
});

test('what the service has done to open the page is told on the error output, one thing per line', async (t) => {
  const data = { url: 'https://example.com/', status: 200 };
  const notes = ['The service now serves C:\\site.', 'cdphone has opened Brave on Pixel 8.'];
  const { run, runInTerminal } = await projectWithPhone(t, { open: (_req, res) => {
    res.end(JSON.stringify(ok(data, { target: id, startedAt: Date.now(), note: notes.join('\n') })));
  } });
  const { stdout, stderr } = await run('open', 'https://example.com');
  assert.equal(stderr, `${notes.join('\n')}\n`);
  assert.equal('note' in JSON.parse(stdout), false);
  const shown = await runInTerminal({ streams: ['stdout', 'stderr'] }, 'open', 'https://example.com');
  assert.deepEqual(visible(shown.stderr).trim().split('\n'), notes);
});

test('shot tells where the image is before it draws it', async (t) => {
  const { runInTerminal } = await projectWithPhone(t);
  const { stdout } = await runInTerminal({ colours: 2 ** 24, marksWrites: true }, 'shot', '--out', 'a.png');
  const [first = '', second = '', ...others] = stdout.split('\f');
  assert.match(first, /✓\S* a\.png .*2 x 2.*bytes\S*\n$/);
  assert.match(second, /^\n  \S*▀.*\n\n$/);
  assert.deepEqual(others, ['']);
});

test('an image that cannot be drawn is saved all the same', async (t) => {
  const { runInTerminal } = await projectWithPhone(t, { shot: (_req, res) => {
    const data = { pngBase64: Buffer.from('not a PNG').toString('base64'), width: 3, height: 4, name: id };
    res.end(JSON.stringify(ok(data, { target: id, startedAt: Date.now() })));
  } });
  const { code, stdout, stderr } = await runInTerminal({ colours: 2 ** 24 }, 'shot', '--out', 'a.png');
  assert.match(stdout, /✓\S* a\.png .*3 x 4.*9 bytes/);
  assert.deepEqual([code, stdout.split('\n').length, visible(stderr)], [0, 2, '']);
});

test('in a terminal, a page that the server refuses is told once, in the result', async (t) => {
  const { runInTerminal } = await projectWithPhone(t, { open: (_req, res) => {
    res.end(JSON.stringify(ok({ url: 'https://example.com/a', status: 404 }, { startedAt: Date.now() })));
  } });
  const { code, stdout, stderr } = await runInTerminal({}, 'open', 'https://example.com/a');
  assert.match(stdout, /^! https:\/\/example\.com\/a   404 Not Found /);
  assert.deepEqual([code, visible(stderr)], [0, '']);
  // Somebody who sends the result elsewhere still sees the warning.
  const { stderr: warning } = await runInTerminal({ streams: ['stderr'] }, 'open', 'https://example.com/a');
  assert.match(visible(warning), /^warning: .* answered 404\n$/);
});

test('in a terminal, a mistake gets a short answer, and the same exit code', async (t) => {
  const { run, runInTerminal } = await newProject(t);
  const { code, stdout } = await runInTerminal({}, 'shto');
  assert.deepEqual(stdout.split('\n'), [
    '✗ There is no command "shto"   bad_usage',
    '  → Did you mean "shot"?',
    '    "cdphone --help" lists the commands.',
    '',
  ]);
  assert.equal(code, 2);
  assert.match(JSON.parse((await run('shto')).stdout).error.hint, /^Did you mean "shot"\?\nUsage:\n  cdphone up /);
  assert.match((await runInTerminal({})).stdout, /\n  Try\n    cdphone open \S+\n/);
  assert.match((await runInTerminal({}, 'open', '--help')).stdout, /\n  Usage\n    cdphone open <url\|port\|file> /);
});

test('in a terminal, a site typed without https:// gets the address to copy', async (t) => {
  const { dir, runInTerminal } = await newProject(t);
  for (const [address, message, hint] of [
    ['example.com', '"example.com" is not a complete address', 'For a site, write "https://example.com". For a file,'],
    ['www.example.co.uk/a?b=1#c', 'is not a complete address', '"https://www.example.co.uk/a?b=1#c"'],
    ['pages.v2/a', 'File not found', 'Check the path'],
    ['old.html/a.js', 'File not found', 'Check the path'],
    ['.\\example.com', 'File not found', 'Check the path'],
  ] as const) {
    const { code, stdout } = await runInTerminal({ columns: 200 + dir.length }, 'open', address);
    assert.equal(code, 2);
    assert.ok(stdout.startsWith('✗ ') && stdout.includes(message) && stdout.includes(hint), stdout);
  }
});

test('doctor prints each check as soon as it is done, then what to conclude', async (t) => {
  let release = () => {};
  const released = new Promise<void>((resolve) => { release = resolve; });
  const { startInTerminal } = await projectWithPhone(t, { status: (_req, res) => {
    void released.then(() => res.end(JSON.stringify(fail(new ToolError('internal', 'x'), { startedAt: Date.now() }))));
  } });
  const child = startInTerminal({}, 'doctor', '-t', 'local');
  cleanUp(t, () => child.kill('SIGKILL'));
  const ended = once(child, 'close');
  const errors = text(child.stderr);
  const lines = createInterface(child.stdout)[Symbol.asyncIterator]();
  const next = async () => (await withTimeout(lines.next(), 30_000, 'The line')).value as string;
  assert.match(await next(), /^✓ Node\.js is recent enough   +Node\.js \d/);
  assert.match(await next(), /^– adb   +Not needed for the browser of this computer/);
  // The service has not answered yet.
  for (let i = 0; i < 4; i++) assert.match(await next(), /^– |^    /);
  await sleep(500);
  release();
  const rest = [];
  for await (const line of { [Symbol.asyncIterator]: () => lines }) rest.push(line);
  assert.match(rest.join('\n'), /✗ Service   [^]*\n\n1 problem to fix$/);
  assert.deepEqual(await ended, [3, null]);
  const waiting = await errors;
  assert.ok(waiting.includes('Asking the service'), 'what is going on is told meanwhile');
  assert.ok(!waiting.includes('is running'), 'but not as if it had succeeded');
});

test('a command that lasts says what it does on the error output, then erases it', async (t) => {
  const slowly = (body: object): RequestListener => (_req, res) => {
    setTimeout(() => res.end(JSON.stringify(body)), 1500);
  };
  const meta = { startedAt: Date.now() };
  const { runInTerminal } = await projectWithPhone(t, {
    open: slowly(ok(ANSWERS.open, meta)), eval: slowly(fail(new ToolError('timeout', 'Too late'), meta)),
  });
  // Even when the result goes to a file or to another program.
  for (const streams of [['stdout', 'stderr'], ['stderr']] as const) {
    const { stdout, stderr } = await runInTerminal({ streams: [...streams] }, 'open', 'https://example.com/');
    assert.ok(stderr.startsWith(HIDE_CURSOR) && stderr.endsWith(ERASED), JSON.stringify(stderr));
    assert.match(stderr, /\r\S Opening https:\/\/example\.com\/\u001b\[K/);
    assert.ok(!stdout.includes('Opening'), stdout);
  }
  const failed = await runInTerminal({}, 'eval', '1');
  assert.match(failed.stdout, /^✗ Too late   timeout\n/);
  assert.ok(failed.stderr.includes('Running the script') && failed.stderr.endsWith(ERASED));
  assert.equal((await runInTerminal({ streams: ['stdout'] }, 'open', 'https://example.com/')).stderr, '');
});

test('a build server gets no animation in its log, even when it gives its commands a terminal', async (t) => {
  const { runInTerminal } = await projectWithPhone(t, { open: (_req, res) => {
    const data = { url: 'https://example.com/\u001b[2J', status: 404 };
    setTimeout(() => res.end(JSON.stringify(ok(data, { startedAt: Date.now() }))), 700);
  } });
  const open = async (streams?: ('stdout' | 'stderr')[]) => (
    (await runInTerminal({ isCi: true, streams }, 'open', 'https://example.com/')).stderr
  );
  assert.equal(await open(), '');
  assert.equal(await open(['stderr']), 'warning: https://example.com/[2J answered 404\n');
});

test('Ctrl+C during a wait leaves the terminal as it was, and ends the command as usual', {
  skip: process.platform === 'win32' && 'another process cannot send Ctrl+C there',
}, async (t) => {
  const { startInTerminal } = await projectWithPhone(t, { eval: () => {} });
  const child = startInTerminal({}, 'eval', '1');
  cleanUp(t, () => child.kill('SIGKILL'));
  const ended = once(child, 'close');
  let stderr = '';
  child.stderr.on('data', (part) => {
    if (!stderr) child.kill('SIGINT');
    stderr += part;
  });
  assert.deepEqual(await withTimeout(ended, 30_000, 'The end'), [null, 'SIGINT']);
  assert.ok(stderr.startsWith(HIDE_CURSOR) && stderr.endsWith(ERASED), JSON.stringify(stderr));
});

test('console --follow prints each message like console does, and says how to stop', async (t) => {
  let count = 0;
  const meta = { startedAt: Date.now() };
  const end = fail(new ToolError('browser_not_running', 'The browser is gone', { hint: 'Open it.' }), meta);
  const { runInTerminal } = await projectWithPhone(t, { console: (_req, res) => {
    count++;
    const entries = [{ seq: count, ts: 0, kind: 'log', text: `message ${count}` }];
    res.end(JSON.stringify(count > 3 ? end : ok({ entries, cursor: count }, meta)));
  } });
  const { code, stdout, stderr } = await runInTerminal({}, 'console', '--follow');
  const [messages, problem] = stdout.split(/(?=✗)/);
  assert.match(messages ?? '', /^(\d\d:\d\d:\d\d  log        message \d\n){3}$/);
  assert.equal(problem, '✗ The browser is gone   browser_not_running\n  → Open it.\n');
  assert.equal(visible(stderr), 'Following the console. Ctrl+C to stop.\n');
  assert.equal(code, 4);
});

test('in a terminal, a command that starts the service says so once it is done', async (t) => {
  const { runInTerminal, failure } = await newProject(t, { local: { enabled: false } });
  const { code, stdout, stderr } = await runInTerminal({}, 'devices');
  assert.equal(code, 0);
  assert.match(stdout, /○ Android phones   unavailable\n/);
  assert.match(visible(stderr), /^Started the service, which stays in the background until "cdphone down"\.\n$/);
  assert.equal((await runInTerminal({}, 'down')).stdout, '✓ The service has stopped\n');
  assert.match((await runInTerminal({}, 'down')).stdout, /^✓ Nothing to stop/);
  assert.equal((await failure('status')).code, 'service_not_running');
});
