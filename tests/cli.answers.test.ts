import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { version } from '../src/core/version.js';
import { newProject, type Result } from './helpers/cli.js';
import { FakeAdb, type FakePhone } from './helpers/fake-adb.js';
import { freePort } from './helpers/network.js';
import { serve } from './helpers/page.js';
import { runService, testConfig } from './helpers/service.js';
import { setEnv } from './helpers/system.js';

// Scripts compare these texts, or look for words in them.
const HELP = `Examples:
  cdphone open https://example.com            opens this page on the phone
  cdphone shot                                saves an image of it
  cdphone open https://example.com -t local   opens it in a browser of this computer instead

Usage:
  cdphone up [--serve <dir>] [--foreground] [--no-local] [--no-android]
  cdphone down
  cdphone doctor [--target <id|alias|serial>]
  cdphone status
  cdphone devices
  cdphone open <url|port|file> [--wait-for <expr>] [--wait]
  cdphone eval <expr> | --file <script.js>  [--no-await] [--background]
  cdphone shot [--out <file.png>] [--source page|screen] [--no-preview]
  cdphone console [--since <seq>] [--follow]
  cdphone info
  cdphone type <text> | --file <path|->  [--into <css>] [--clear]
  cdphone key <name> [--times <n>]
  cdphone touch tap <x> <y>
  cdphone touch hold <x> <y> --ms <n>
  cdphone touch swipe <x1> <y1> <x2> <y2> --ms <n>
  cdphone touch pinch <cx> <cy> <d0> <d1> --ms <n>
  cdphone touch tap --selector <css> | --text <words>
  cdphone touch hold --selector <css> | --text <words> --ms <n>
  All of them take --timeout <duration>, such as 500, 30s or 2m, and --json.
  From "devices" to "touch", they start the service when it is not running.
  From "open" to "touch", they also take -t or --target <id|alias|serial>, such as -t local for this computer.
  From "eval" to "touch", --current-tab uses the tab that the browser shows, not that of "open".
  Those that act on a page take --dialogs accept, to answer yes to its questions. By default, the answer is no.
`;
const TARGET_HELP = 'Add -t or --target <id|alias|serial> to choose the browser, such as -t local for this computer.\n';
const CURRENT_TAB_HELP = 'Add --current-tab to use the tab that the browser shows, not that of "cdphone open".\n';
const DIALOGS_HELP = 'Add --dialogs accept to answer yes to the questions of the page. By default, the answer is no.\n';

const NOT_NEEDED = '"ok":false,"skipped":true,"detail":"Not needed for the browser of this computer';
const NOT_STARTED = '"ok":false,"skipped":true,"detail":"Not checked, because the service is not running"}';

const failed = (code: string, message: string, hint: string, details = '') => (
  `{"ok":false,"durationMs":0,"error":{"code":"${code}","message":"${message}","hint":"${hint}","retryable":false${
    details}}}\n`
);
const misused = (message: string, hint: string) => failed('bad_usage', message, hint);

/** The names of the paths depend on the computer, and the times on the moment. */
const withoutPlaces = (output: string, dir: string) => {
  const inJson = (path: string) => JSON.stringify(path).slice(1, -1);
  return output.replace(/"durationMs":\d+/, '"durationMs":0')
    .replaceAll(inJson(process.execPath), '<node>').replaceAll(inJson(join(dir, 'x')).slice(0, -1), '<dir>/');
};

/** A project whose service looks at simulated phones, and at a browser of this computer that cannot be found. */
async function projectWithPhones(t: TestContext, phones: Record<string, Partial<FakePhone>>, port = 0) {
  const project = await newProject(t);
  const site = join(project.dir, 'site');
  mkdirSync(site);
  const config = await testConfig(undefined, {
    serve: { dir: site, port }, local: { enabled: true, chromePath: 'no-browser-here' }, android: { enabled: true },
  });
  await runService(t, config, { adbExec: new FakeAdb(phones).exec, home: project.home });
  return project;
}

const browserPort = async (t: TestContext) => (
  Number(new URL(await serve(t, { '/json/version': '{"Browser":"Chrome/151.0.7350.12"}' })).port)
);

const checkAnswers = async (
  { dir, run }: { dir: string; run(...args: string[]): Promise<Result> },
  answers: readonly (readonly [args: string[], stdout: string, code: number, stderr?: string])[],
) => {
  for (const [args, expected, code, errors = ''] of answers) {
    const result = await run(...args);
    assert.equal(withoutPlaces(result.stdout, dir), expected, args.join(' '));
    assert.deepEqual([result.code, result.stderr], [code, errors], args.join(' '));
  }
};

test('without a service, a program gets these answers to the letter', async (t) => {
  // Node only has to be there: no browser is started.
  setEnv(t, { CDPHONE_CHROME: process.execPath });
  const project = await newProject(t);
  const tap = 'cdphone touch tap <x> <y>';
  await checkAnswers(project, [
    [[], HELP, 0],
    [['--help'], HELP, 0],
    [['--version'], `${version}\n`, 0],
    [['doctor', '--help'], `Usage: cdphone doctor [--target <id|alias|serial>]\n${TARGET_HELP}`, 0],
    [['info', '--help'], `Usage: cdphone info\n${TARGET_HELP}${CURRENT_TAB_HELP}${DIALOGS_HELP}`, 0],
    [['touch', 'tap', '1'], misused('\\"touch tap\\" takes <x> <y>', `Usage: ${tap}`), 2],
    [['doctor', 'x'], misused('Unexpected argument \\"x\\"', 'Usage: cdphone doctor [--target <id|alias|serial>]'), 2],
    [['info', '-t'], misused('-t needs a value',
      'Write it after the option, such as -t local.\\nUsage: cdphone info'), 2],
    [['launch'], misused('There is no command \\"launch\\"', JSON.stringify(
      HELP.slice(HELP.indexOf('Usage:')).trimEnd(),
    ).slice(1, -1)), 2],
    [['open', 'example.com'], misused('File not found: <dir>/example.com',
      'Check the path of this file. An address starts with http:// or https://, or is a port of this computer, as in '
        + '5173 or :5173/admin.'), 2],
    [['doctor', '-t', 'local'], `{"ok":true,"durationMs":0,"data":{"checks":[${[
      `{"id":"node","ok":true,"skipped":false,"detail":"Node.js ${process.versions.node}"}`,
      ...['adb', 'devices', 'authorization', 'screen'].map((id) => `{"id":"${id}",${NOT_NEEDED}"}`),
      `{"id":"browsers",${NOT_NEEDED}. On this computer, cdphone uses <node>"}`,
      '{"id":"service","ok":false,"skipped":true,"detail":"The service is not running. It starts with the first '
        + 'command"}',
      ...['ports', 'serve_reachable', 'page_eval'].map((id) => `{"id":"${id}",${NOT_STARTED}`),
    ].join(',')}]}}\n`, 0],
  ]);
});

test('about the phones and this computer, a program gets these answers to the letter', async (t) => {
  const waiting = await projectWithPhones(t, { R58N30XX: { state: 'unauthorized' } });
  await checkAnswers(waiting, [
    [['eval', '1'], failed('device_unauthorized', 'The phone R58N30XX has not authorized this computer',
      'Unlock the phone and accept the USB debugging request. If you have accepted it and nothing changes, unplug the '
        + 'phone and plug it back in, or run \\"adb kill-server\\".')
      .replace('"durationMs"', '"target":"R58N30XX","durationMs"'), 4],
    [['up', '--no-local'], misused('The service is already running, and uses the browser of this computer',
      'Run \\"cdphone down\\", then this command again.'), 2],
  ]);
  const none = await projectWithPhones(t, {});
  await checkAnswers(none, [
    [['eval', '1'], failed('no_device', 'No phone is connected', 'Connect a phone with a data cable and enable USB '
      + 'debugging. Or pass \\"-t local\\" to use the browser of this computer.'), 4],
  ]);
  const [first, second] = [await browserPort(t), await browserPort(t)];
  const several = await projectWithPhones(t, {
    A: { sockets: { chrome_devtools_remote: first } }, B: { sockets: { chrome_devtools_remote: second } },
  });
  await checkAnswers(several, [
    [['eval', '1'], failed('target_ambiguous', 'Several phones are connected: SM-S901U (A), SM-S901U (B)',
      'Choose one with -t, such as \\"-t A\\". To always use the same one, set CDPHONE_TARGET, or \\"target\\" in '
        + 'cdphone.config.json.',
      ',"details":{"candidates":["A:chrome","B:chrome"]}'), 4],
    [['eval', '1', '-t', 'A'], failed('bad_usage', 'No page was opened in Chrome on SM-S901U (A) yet', 'Open one with '
      + '\\"cdphone open <url>\\". Or add --current-tab to use the tab that the browser shows now, which can be one of '
      + 'yours.')
      .replace('"durationMs"', '"target":"A:chrome","durationMs"'), 2],
  ]);
});

test('a screen and a program get the same words about this computer and its browser', async (t) => {
  /** On a single line, wherever the terminal cuts them. */
  const wordsOf = async ({ runInTerminal }: Awaited<ReturnType<typeof newProject>>, args: readonly string[]) => (
    (await runInTerminal({}, ...args)).stdout.replace(/\s+/g, ' ')
  );
  const port = await freePort();
  const project = await projectWithPhones(t, {
    A: { sockets: { chrome_devtools_remote: await browserPort(t) }, takenPorts: [port] },
    R58N30XX: { state: 'unauthorized' },
  }, port);
  for (const [args, expected] of [
    [['devices'], /→ The phone cannot reach port \d+ of this computer: .* ○ This computer /],
    [['status'], /cannot reach port \d+ of this computer/],
    [['eval', '1', '-t', 'R58N30XX'], /^✗ The phone R58N30XX has not authorized this computer device_unauthorized /],
    [['up', '--no-local'], /uses the browser of this computer/],
    [['doctor'], /To check the browser of this computer only: "cdphone doctor -t local"\. /],
    [['doctor', '-t', 'local'], /– adb Not needed for the browser of this computer – /],
  ] as const) {
    assert.match(await wordsOf(project, args), expected);
    if (args[0] !== 'status') assert.match((await project.run(...args)).stdout, /this computer/i, args.join(' '));
  }
  const words = await wordsOf(await projectWithPhones(t, {}), ['eval', '1']);
  assert.match(words, /Or pass "-t local" to use the browser of this computer\. $/);
});
