import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { COMMANDS, parseCli, type CommandName, type Question } from '../src/cli/args.js';
import { GUIDES, helpText } from '../src/cli/help.js';
import { createStyle, type Look } from '../src/cli/ui/style.js';
import { widthOf } from '../src/cli/ui/text.js';
import { neededSelector } from '../src/cli/views/devices.js';
import { activityOf, checkLines, verdictLines } from '../src/cli/views/doctor.js';
import { resultText, type Details } from '../src/cli/views/result.js';
import { fail, ok } from '../src/core/envelope.js';
import { ToolError } from '../src/core/errors.js';
import { shellArgument } from '../src/core/shell.js';
import { becauseOf, BROWSER_HERE, NOT_NEEDED, type CheckResult } from '../src/doctor/checks.js';
import type { DeviceStatus } from '../src/drivers/types.js';
import type { ConsoleEntry } from '../src/pages/console.js';
import type { Gesture } from '../src/pages/gestures.js';
import type { ListedTarget } from '../src/service/answers.js';

const styleOf = (look: Partial<Look> = {}) => (
  createStyle({ columns: 100, rows: 30, hasColors: false, hasImages: false, hasUnicode: true, ...look })
);
const show = (command: string, data: unknown, details: Details = {}, look: Partial<Look> = {}) => (
  resultText(command, { ...ok(data, { startedAt: Date.now() }), durationMs: 420 }, details, styleOf(look))
);
const showError = (error: ToolError, look: Partial<Look> = {}) => (
  resultText('eval', fail(error, { startedAt: Date.now() }), {}, styleOf(look))
);
const withoutColours = (text: string) => text.replace(/\u001b\[[\d;]*m/g, '');

const phone = (serial: string, label: string, state: DeviceStatus['state'] = 'ready', hint?: string): DeviceStatus => (
  { serial, label, driver: 'android', state, ...(hint && { hint }) }
);
const computer: DeviceStatus = { serial: 'local', label: 'This computer', driver: 'local', state: 'ready' };
const browser = (id: string, name: string, gatewayPort: number | null, alias?: string): ListedTarget => ({
  id,
  driver: id.startsWith('local:') ? 'local' : 'android',
  serial: id.split(':')[0]!,
  browser: { slug: id.split(':').slice(1).join(':'), name, version: '151.0.7350.12' },
  capabilities: { cdp: true, eval: true, screenshot: ['page'], touch: 'real' },
  gatewayPort,
  ...(alias && { alias }),
});

const pixel = [browser('R5CT1234:chrome', 'Chrome', 9222), browser('R5CT1234:samsung', 'Samsung Internet', 9223)];
const galaxy = phone('R58N30XX', 'Galaxy A54', 'unauthorized', 'Unlock the phone, then accept the request.');
const local = browser('local:default', 'Chrome', 9224);
const several = { devices: [computer, phone('R5CT1234', 'Pixel 8'), galaxy], targets: [local, ...pixel] };

test('devices shows each phone with its browsers, what to give to -t, and what to do', () => {
  assert.equal(show('devices', several), [
    '',
    '  ● Pixel 8                  R5CT1234',
    '    ├ Chrome 151             -t R5CT1234:chrome    127.0.0.1:9222',
    '    └ Samsung Internet 151   -t R5CT1234:samsung   127.0.0.1:9223',
    '  ○ Galaxy A54               R58N30XX              unauthorized',
    '    → Unlock the phone, then accept the request.',
    '  ● This computer            local',
    '    └ Chrome 151             -t local              127.0.0.1:9224',
    '',
    '  Several phones are connected: choose one with -t in each command, or for all of them with',
    '  CDPHONE_TARGET.',
    '',
  ].join('\n'));
  assert.ok(show('devices', several, {}, { columns: 64 }).includes('-t R5CT1234:chrome   :9222'));
});

test('devices shows a browser that cdphone does not drive in its place, without anything to give to -t', () => {
  const withFirefox = { ...phone('R5CT1234', 'Pixel 8'), otherBrowsers: ['Firefox'] };
  assert.equal(show('devices', { devices: [withFirefox], targets: [pixel[0]!] }), [
    '',
    '  ● Pixel 8        R5CT1234',
    '    ├ Chrome 151   -t R5CT1234         127.0.0.1:9222',
    '    └ Firefox      not supported yet',
    '',
    '  Without -t, the commands go to Chrome on Pixel 8.',
    '',
  ].join('\n'));
  const alone = { ...phone('R5CT1234', 'Pixel 8', 'no_browser', 'Open one.'), otherBrowsers: ['Firefox'] };
  const narrow = show('devices', { devices: [alone], targets: [] }, {}, { columns: 34 });
  assert.ok(narrow.includes('\n    └ Firefox  not supported yet\n'), narrow);
});

test('what designates a phone can be copied as it is, even when its serial number has spaces', () => {
  // As the one that adb gives to a phone over Wi-Fi, when another one has the same name.
  const serial = 'adb-R5CT1234-abCDef (2)._adb-tls-connect._tcp';
  const quoted = (text: string) => (process.platform === 'win32' ? `"${text}"` : `'${text}'`);
  const devices = [phone(serial, 'Pixel 8')];
  const one = [browser(`${serial}:chrome`, 'Chrome', 9222)];
  assert.ok(show('devices', { devices, targets: one }).includes(`-t ${quoted(serial)} `));
  const two = [...one, browser(`${serial}:brave`, 'Brave', 9223)];
  assert.ok(show('devices', { devices, targets: two }).includes(`-t ${quoted(`${serial}:brave`)} `));
});

test('devices gives the browsers the same shape, however narrow the terminal is', () => {
  const phones = {
    devices: [phone('3A021JEHN04512', 'Pixel 8'), galaxy],
    targets: [
      browser('3A021JEHN04512:chrome', 'Chrome', 29323), browser('3A021JEHN04512:samsung', 'Samsung Internet', 29324),
    ],
  };
  // Without the ports, which a person rarely needs, the names stay aligned.
  assert.equal(show('devices', phones, {}, { columns: 59 }), [
    '',
    '  ● Pixel 8                 3A021JEHN04512',
    '    ├ Chrome 151            -t 3A021JEHN04512:chrome',
    '    └ Samsung Internet 151  -t 3A021JEHN04512:samsung',
    '  ○ Galaxy A54              R58N30XX  unauthorized',
    '    → Unlock the phone, then accept the request.',
    '',
    '  Several phones are connected: choose one with -t in each',
    '  command, or for all of them with CDPHONE_TARGET.',
    '',
  ].join('\n'));
  // The serial number of a phone over Wi-Fi is long, and only takes a line of its own.
  const wireless = phone('adb-R5CT1234ABC-x1Yz2w._adb-tls-connect._tcp', 'Galaxy S22', 'locked');
  const more = show('devices', { ...phones, devices: [phones.devices[0]!, wireless] }, {}, { columns: 59 });
  assert.ok(more.includes('    ├ Chrome 151            -t 3A021JEHN04512:chrome\n'), more);
  assert.ok(more.includes(`  ○ Galaxy S22  locked\n      ${wireless.serial}\n`), more);
  assert.ok(show('devices', phones, {}, { columns: 45 }).startsWith([
    '',
    '  ● Pixel 8  3A021JEHN04512',
    '    ├ Chrome 151  :29323',
    '    │ -t 3A021JEHN04512:chrome',
    '    └ Samsung Internet 151  :29324',
    '      -t 3A021JEHN04512:samsung',
    '  ○ Galaxy A54  R58N30XX  unauthorized',
  ].join('\n')));
});

test('devices gives the shortest name that designates a browser, and never a serial number for a WebView', () => {
  const selectors = (devices: DeviceStatus[], targets: ListedTarget[]) => (
    [...show('devices', { devices, targets }).matchAll(/ -t (\S+) +127/g)].map(([, selector]) => selector)
  );
  const alone = phone('R5CT1234', 'Pixel 8');
  assert.deepEqual(selectors([alone], [browser('R5CT1234:chrome', 'Chrome', 1)]), ['R5CT1234']);
  assert.deepEqual(selectors([alone], [browser('R5CT1234:chrome', 'Chrome', 1, 'pixel')]), ['pixel']);
  const webView = browser('R5CT1234:webview:com.example', 'WebView', 2);
  assert.deepEqual(selectors([alone], [webView]), ['R5CT1234:webview:com.example']);
  assert.deepEqual(selectors([alone], [browser('R5CT1234:chrome', 'Chrome', 1), webView]), [
    'R5CT1234', 'R5CT1234:webview:com.example',
  ]);
  // Another browser of this computer can start later.
  const error = new ToolError('chrome_not_found', 'x').toBody();
  assert.deepEqual(selectors([{ ...computer, error }], [local]), ['local:default']);
});

test('devices ends with what a command does without -t, or with a command to try', () => {
  const one = { devices: [phone('R5CT1234', 'Pixel 8')], targets: [pixel[0]!, local] };
  assert.match(show('devices', one), /\n  Without -t, the commands go to Chrome on Pixel 8\.\n$/);
  assert.match(show('devices', { ...one, targets: pixel }), /\n  Several browsers are ready on the phone: choose one /);
  assert.match(show('devices', several, { usual: 'galaxy' }), /\n  Without -t, the commands go to galaxy, which CDP/);
  const usualProblem = 'There is no target "tel".';
  assert.match(show('devices', one, { usual: 'tel', usualProblem }), (
    /\n  Without -t, the commands look for tel, which [^]* names, and\s+fail\.\s+There is no target "tel"\.\n$/
  ));
  assert.match(show('devices', { devices: [computer], targets: [local] }), /\n  Try: cdphone open \S+ -t local\n$/);
  const closed = [computer, phone('R5CT1234', 'Pixel 8', 'no_browser', 'Open one.')];
  assert.match(show('devices', { devices: closed, targets: [local] }), /\n  Try: cdphone open https:\S+\n$/);
  const locked = [computer, phone('R5CT1234', 'Pixel 8', 'locked', 'Unlock it.')];
  assert.match(show('devices', { devices: locked, targets: [local] }), /\n  Try: cdphone open \S+ -t local\n$/);
});

test('a command to try gets -t when it would not know where to go without it', () => {
  const two = [computer, phone('R5CT1234', 'Pixel 8')];
  assert.equal(neededSelector([local, pixel[0]!], two), undefined);
  assert.equal(neededSelector([local, ...pixel], two), 'R5CT1234:chrome');
  assert.equal(neededSelector([local], [computer]), 'local');
  // "open" opens the browser of a phone that has none open, rather than that of this computer.
  const closed = [phone('R5CT1234', 'Pixel 8', 'no_browser'), phone('R58N30XX', 'Galaxy A54', 'no_browser')];
  assert.equal(neededSelector([local], [computer, closed[0]!]), undefined);
  assert.equal(neededSelector([local], [computer, ...closed]), 'R5CT1234');
  const none = { ...closed[0]!, error: new ToolError('browser_not_running', 'None is installed').toBody() };
  assert.equal(neededSelector([local], [computer, none, closed[1]!]), 'R58N30XX');
  // Even when a single one is ready.
  assert.equal(neededSelector([local, browser('B:chrome', 'Chrome', 1)], [computer, ...closed]), 'B');
  assert.equal(neededSelector([], []), undefined);
});

test('devices says that no phone is connected, unless the phones are left out', () => {
  const data = { devices: [computer], targets: [local] };
  const text = show('devices', data, { drivers: ['local', 'android'] });
  assert.match(text, /^\n  ○ No phone is connected\n    → Connect a phone with a data cable/);
  assert.doesNotMatch(show('devices', data, { drivers: ['local'] }), /No phone/);
  assert.match(show('devices', { devices: [], targets: [] }, { drivers: [] }), /without the phones and without/);
});

test('devices tells what is wrong when no phone can be looked at, or when adb does not know a phone', () => {
  const error = new ToolError('adb_not_found', 'adb was not found on this computer').toBody();
  const missing: DeviceStatus = {
    serial: 'android', label: 'Android phones', driver: 'android', state: 'unavailable', hint: 'Install adb.', error,
  };
  assert.match(show('devices', { devices: [missing], targets: [] }), new RegExp([
    '○ Android phones   unavailable', '    → adb was not found on this computer\\. Install adb\\.',
  ].join('\\n')));
  // Without a model, adb gives its serial number twice.
  const unknown = phone('R58N30XX', 'R58N30XX', 'unauthorized');
  assert.match(show('devices', { devices: [unknown], targets: [] }), /○ Phone   R58N30XX   unauthorized/);
  const silent = { devices: [phone('R5CT1234', 'Pixel 8')], targets: [browser('R5CT1234:chrome', 'Chrome', null)] };
  assert.match(show('devices', silent), /-t R5CT1234 +no port yet/);
});

const service = {
  version: '0.1.0', pid: 42, startedAt: '2026-01-02T03:04:05.000Z', controlPort: 5000,
  serve: { dir: '/www', port: 4780 }, drivers: ['local', 'android'], targets: several.targets,
};

test('up and status describe the service, then the devices like the command of this name', () => {
  const details = { devices: several.devices };
  const status = show('status', service, details);
  assert.match(status, /^✓ The service is running   cdphone 0\.1\.0   process 42   since 2026-01-0\d \d\d:\d\d\n/);
  assert.ok(status.includes('\n  Serves /www at http://localhost:4780/\n'), status);
  assert.ok(status.endsWith(show('devices', several)), status);
  assert.match(show('up', { ...service, alreadyRunning: false }, details), /^✓ The service has started  /);
  assert.match(show('up', { ...service, alreadyRunning: true }, details), /^✓ The service was already running  /);
  // A service of an earlier version does not give its devices.
  assert.equal(show('status', { ...service, serve: null }).split('\n').length, 1);
  assert.match(show('status', { ...service, startedAt: new Date().toISOString() }), /since \d\d:\d\d\n/);
});

test('down names the phones that only get their screen setting back then', () => {
  assert.equal(show('down', { wasRunning: false, restored: ['Redmi A5'] }), [
    '✓ Nothing to stop: the service was not running', '✓ The screen of Redmi A5 can turn off again',
  ].join('\n'));
});

test('down, open, touch and shot take one line, or two when the terminal is narrow', () => {
  const place = 'Chrome on Pixel 8';
  const url = 'https://example.com/';
  assert.equal(show('down', { wasRunning: true }), '✓ The service has stopped');
  assert.match(show('down', { wasRunning: false }), /^✓ Nothing to stop/);
  assert.equal(show('open', { url, status: 200 }, { place }), `✓ ${url}   200   ${place}   0.4 s`);
  assert.equal(show('open', { url: 'about:blank', status: null }, { place }), `✓ about:blank   ${place}   0.4 s`);
  assert.equal(show('open', { url, status: 200 }, { place }, { columns: 40 }), `✓ ${url}\n  200   ${place}   0.4 s`);
  assert.equal(show('open', { url, status: 200 }, { place, unseen: 'local' }), `✓ ${url}   200   ${place}   0.4 s\n`
    + '  This browser has no window: "cdphone shot -t local" shows the page.');
  const withAlias = show('open', { url, status: 200 }, { unseen: 'my pc' });
  assert.ok(withAlias.endsWith(`"cdphone shot -t ${shellArgument('my pc')}" shows the page.`), withAlias);
  assert.equal(show('open', { url: `${url}${'a'.repeat(50)}/end`, status: null }, {}, { columns: 32 }), [
    '✓ https://example…aaaaaaaaaa/end', '  0.4 s',
  ].join('\n'));
  // An error of the server is told by a sign and a word, and not only by a colour.
  assert.equal(show('open', { url, status: 404 }, { place }), `! ${url}   404 Not Found   ${place}   0.4 s`);
  assert.match(show('open', { url, status: 404 }, {}, { hasColors: true }), /\u001b\[33m404 Not Found/);
  assert.match(show('open', { url, status: 503 }, {}, { hasColors: true }), /\u001b\[31m503 Service Unavailable/);

  const swipe: Gesture = { kind: 'swipe', from: [1, 2], to: [3, 4.5], ms: 250 };
  assert.equal(show('touch', {}, { gesture: swipe, place }), `✓ Swiped from 1, 2 to 3, 4.5 in 250 ms   ${place}`);
  assert.equal(show('touch', {}, { gesture: { kind: 'tap', x: 1, y: 2 } }), '✓ Tapped at 1, 2');
  const pinch: Gesture = { kind: 'pinch', center: [200, 300], startDistance: 100, endDistance: 300, ms: 1000 };
  assert.equal(show('touch', {}, { gesture: pinch, place }, { columns: 59 }), [
    '✓ Pinched around 200, 300, from 100 to 300 pixels, in', '  1000 ms', `  ${place}`,
  ].join('\n'));

  // What was under the finger comes next to its place, or instead of it when it was found by its name.
  const hit = { tag: 'button', text: 'Send', selector: '#send' };
  const tap: Gesture = { kind: 'tap', x: 1, y: 2 };
  assert.equal(show('touch', { hit }, { gesture: tap, place }), `✓ Tapped at 1, 2   button "Send"   ${place}`);
  assert.equal(show('touch', { hit: null }, { gesture: tap, place }), `✓ Tapped at 1, 2   nothing there   ${place}`);
  assert.equal(show('touch', { hit }, { gesture: { kind: 'tap' }, place }), `✓ Tapped button "Send"   ${place}`);
  const hold = { kind: 'hold', ms: 800 } as const;
  assert.equal(show('touch', { hit }, { gesture: hold, place }), `✓ Held button "Send" for 800 ms   ${place}`);

  const field = { tag: 'input', text: 'Email', selector: '#email' };
  assert.equal(show('type', { field, length: 14 }, { place }), `✓ Typed 14 characters   input "Email"   ${place}`);
  assert.equal(show('type', { field, length: 1 }, { place }), `✓ Typed 1 character   input "Email"   ${place}`);
  assert.equal(show('type', { field, length: 0 }, { place }), `✓ Emptied input "Email"   ${place}`);
  // What the page has done with it comes in a note.
  assert.equal(show('type', { field, length: 0 }, { hasText: true, place }), (
    `✓ Typed the text in input "Email"   ${place}`
  ));
  assert.equal(show('key', {}, { key: 'ctrl+a', times: 1, place }), `✓ Pressed ctrl+a   ${place}`);
  assert.equal(show('key', {}, { key: 'tab', times: 3, place }), `✓ Pressed tab 3 times   ${place}`);

  const image = { path: join(process.cwd(), 'out', 'a.png'), width: 1080, height: 2400, bytes: 213_900 };
  assert.equal(show('shot', image), `✓ ${join('out', 'a.png')}   1080 x 2400   214 kB`);
  // Elsewhere, only the whole path leads to it. It is never cut.
  const far = join(process.cwd(), '..', 'x y'.repeat(20), 'a.png');
  assert.ok(show('shot', { ...image, path: far }, {}, { columns: 40 }).startsWith(`✓ ${far}\n  1080 x 2400`));
});

test('eval gives a text as it is, and the other values as the console of Node does', () => {
  const hasColors = true;
  assert.equal(show('eval', { type: 'string', value: 'two\nlines' }, {}, { hasColors }), 'two\nlines');
  assert.equal(show('eval', { type: 'undefined', value: null }), 'undefined');
  assert.equal(show('eval', { type: 'promise', value: null }), 'promise');
  assert.equal(show('eval', { type: 'object', value: null }), 'null');
  assert.equal(show('eval', { type: 'number', value: 'NaN' }), 'NaN');
  assert.equal(show('eval', { type: 'number', value: 1.5 }, {}, { hasColors }), '\u001b[33m1.5\u001b[39m');
  assert.equal(show('eval', { type: 'object', value: { a: [1, 'é'] } }), "{ a: [ 1, 'é' ] }");
  // Whole, however deep or long it is.
  assert.match(show('eval', { type: 'object', value: { a: { b: { c: { d: { e: 1 } } } } } }), /e: 1/);
  assert.equal(show('eval', { type: 'object', value: Array(500).fill(7) }).match(/7/g)?.length, 500);
});

const entry = (kind: ConsoleEntry['kind'], text: string, more: Partial<ConsoleEntry> = {}): ConsoleEntry => (
  { seq: 1, ts: new Date(2026, 0, 2, 3, 4, 5).getTime(), kind, text, ...more }
);

test('console aligns the time, the level, the text and the source', () => {
  const entries = [
    entry('log', 'hello', { url: 'http://localhost:4780/some/long/path/app.js', line: 12 }),
    entry('exception', 'Uncaught Error: x\n    at y', { url: 'http://localhost/a.js', line: 3 }),
    entry('warning', 'low on memory'),
  ];
  assert.equal(show('console', { entries }, {}, { columns: 60 }), [
    '03:04:05  log        hello                         app.js:12',
    '03:04:05  exception  Uncaught Error: x',
    '                         at y  http://localhost/a.js:3',
    '03:04:05  warning    low on memory',
  ].join('\n'));
  assert.equal(show('console', { entries: [] }), 'The console is empty.');
  const source = (url: string) => (
    show('console', { entries: [entry('log', 'x', { url, line: 1 })] }).split(/ +/).at(-1)
  );
  assert.equal(source('https://example.com/a.js'), 'https://example.com/a.js:1');
  // As the DevTools call a page without a file name: after a host, the line would look like a port.
  for (const url of ['http://localhost:3000/', 'https://shop.preview.a-company.com/?a=1', 'https://example.com/a/']) {
    assert.equal(source(url), '(index):1');
  }
  const whole = entry('log', 'x', { url: 'https://example.com/' });
  assert.match(show('console', { entries: [whole] }), / https:\/\/example\.com\/$/);
  assert.equal(source(`data:text/html,${'a'.repeat(1000)}`), 'data::1');
  assert.match(show('console', { entries: [entry('error', 'x')] }, {}, { hasColors: true }), /\u001b\[31merror/);
});

const page = {
  userAgent: 'Mozilla/5.0', devicePixelRatio: 2.625, screen: { width: 412, height: 915 },
  viewport: { width: 412, height: 785 }, diagnostics: null, webgl1: { supported: true },
  webgl2: {
    supported: true, vendor: 'WebKit', renderer: 'WebKit WebGL', unmaskedVendor: 'ARM', unmaskedRenderer: 'Mali-G715',
    version: 'WebGL 2.0', maxTextureSize: 8192, extensions: ['a', 'b'],
    precision: { fragment: { highp: { precision: 23 }, mediump: { precision: 10 } } },
  },
};
const device = {
  manufacturer: 'Google', model: 'Pixel 8', androidVersion: '16', sdk: 36, soc: 'Tensor G3', density: 420,
  size: '1080x2400', gles: { vendor: 'ARM', renderer: 'Mali-G715', version: 'OpenGL ES 3.2' },
};

test('info groups what it knows of a phone, and counts the extensions', () => {
  const text = show('info', { target: pixel[0], device, page });
  for (const line of [
    '  Phone', '    Model         Google Pixel 8', '    Android       16, API level 36', '  Browser',
    '    Version       Chrome 151.0.7350.12', '    DevTools      http://127.0.0.1:9222', '  Screen',
    '    Pixels        1080 x 2400, 420 dpi', '  Graphics', '    WebGL2        ✓ WebGL 2.0',
    '    Renderer      Mali-G715', '    Driver        ARM, Mali-G715, OpenGL ES 3.2',
    '    Precision     highp 23 bits, mediump 10 bits, in fragment shaders',
    '    Extensions    2 extensions, --json lists them',
  ]) assert.ok(text.split('\n').includes(line), `${line}\n${text}`);
  const own = show('info', { target: pixel[0], device, page: { ...page, diagnostics: { quality: 'low' } } });
  assert.match(own, /\n  Diagnostics given by the page\n    \{ quality: 'low' \}\n$/);
});

test('info gives the name of a phone next to its model when they differ, and a pixel ratio that can be read', () => {
  const factsOf = (more: object, devicePixelRatio: unknown) => (
    show('info', { target: pixel[0], device: { ...device, ...more }, page: { ...page, devicePixelRatio } }).split('\n')
      .filter((line) => /^    (Name|Model|Pixel ratio) /.test(line))
  );
  const redmi = { name: 'Redmi Note 13', manufacturer: 'Xiaomi', model: '23129RAA4G' };
  assert.deepEqual(factsOf(redmi, 1.7000000476837158), [
    '    Name          Redmi Note 13', '    Model         Xiaomi 23129RAA4G', '    Pixel ratio   1.7',
  ]);
  assert.deepEqual(factsOf({ name: 'Pixel 8' }, 2.625), [
    '    Model         Google Pixel 8', '    Pixel ratio   2.625',
  ]);
  assert.deepEqual(factsOf({}, 'odd').at(-1), '    Pixel ratio   odd');
});

test('info says clearly that WebGL2 is missing, and leaves out what it does not know', () => {
  const old = { ...page, webgl2: { supported: false } };
  const text = show('info', { target: local, device: { os: 'Windows' }, page: old });
  assert.match(text, /\n    WebGL2        ✗ Not available in this browser\n    WebGL1        ✓ Available\n$/);
  assert.match(text, /\n  Computer\n    System        Windows\n\n/);
  assert.doesNotMatch(text, /Processor|undefined|NaN/);
});

test('info shows what the page says, even when the page has changed what the browser tells', () => {
  const screen = { width: { toString: 1, valueOf: 1 }, height: undefined };
  const webgl2 = { ...page.webgl2, extensions: null, precision: { fragment: { highp: {}, mediump: {} } } };
  const text = show('info', { target: local, device: {}, page: { ...page, screen, webgl2 } });
  assert.match(text, /\n    Page +412 x 785 in CSS pixels, on a screen of \{"toString":1,"valueOf":1\} x \?\n/);
  assert.doesNotMatch(text, /Extensions|Precision/);
});

test('an error shows its message, its code, then what to do, where the commands stand out', () => {
  const error = new ToolError('device_locked', 'The phone is locked', { hint: 'Unlock it. Or run "cdphone up".' });
  assert.equal(showError(error), '✗ The phone is locked   device_locked\n  → Unlock it. Or run "cdphone up".');
  assert.equal(showError(error, { hasColors: true }), [
    '\u001b[31m✗\u001b[39m The phone is locked   \u001b[2mdevice_locked\u001b[22m',
    '  \u001b[2m→\u001b[22m Unlock it. Or run "\u001b[36mcdphone up\u001b[39m".',
  ].join('\n'));
  const quotes = (hint: string) => showError(new ToolError('internal', 'x', { hint }), { hasColors: true });
  for (const typed of ['-t local', '--serve site', 'http://localhost', 'winget install x']) {
    assert.ok(quotes(`Use "${typed}".`).includes(`"\u001b[36m${typed}\u001b[39m"`), typed);
  }
  for (const other of ['adb-R5CT1234', 'page or screen']) {
    assert.ok(quotes(`It said "${other}".`).includes(`"${other}"`), other);
  }
  assert.equal(showError(new ToolError('page_exception', 'Uncaught Error: x\n    at y', { hint: 'Fix it.' })), [
    '✗ Uncaught Error: x   page_exception', '      at y', '  → Fix it.',
  ].join('\n'));
  const late = new ToolError('timeout', 'It did not finish within 300 ms', { hint: 'Wait.' });
  assert.equal(showError(late, { columns: 30 }), [
    '✗ It did not finish within 300', '  ms   timeout', '  → Wait.',
  ].join('\n'));
  // Commands to copy stay on their own line, whole.
  const long = `  cdphone up --serve /${'a'.repeat(60)}`;
  const hint = `Run these commands:\n  cdphone down\n${long}`;
  assert.equal(showError(new ToolError('bad_usage', 'x', { hint }), { columns: 40 }), [
    '✗ x   bad_usage', '  → Run these commands:', '      cdphone down', `    ${long}`,
  ].join('\n'));
});

const check = (id: string, more: Partial<CheckResult>): CheckResult => (
  { id, ok: false, skipped: false, detail: 'detail', ...more }
);

const lines = (result: CheckResult, look: Partial<Look> = {}) => checkLines(result, styleOf(look)).join('\n');

test('doctor names each check, tells its result with a sign, and puts the advice below', () => {
  assert.equal(lines(check('node', { ok: true, detail: 'Node.js 22.16.0' })), (
    '✓ Node.js is recent enough         Node.js 22.16.0'
  ));
  // Only a check that succeeds says that all is well.
  assert.equal(lines(check('screen', { detail: 'R5CT:\nlocked', hint: 'Unlock it.\nAccept.' })), [
    '✗ Phone screen                     R5CT: locked', '                                   → Unlock it. Accept.',
  ].join('\n'));
  assert.equal(lines(check('service', { detail: 'The service is not running', hint: 'Start it.' }), { columns: 60 }), [
    '✗ Service', '    The service is not running', '    → Start it.',
  ].join('\n'));
  const hint = 'Install adb. To check the browser of this computer only: "cdphone doctor -t local".';
  assert.equal(lines(check('adb', { detail: 'adb was not found on this computer', hint }), { columns: 150 }), [
    '✗ adb                              adb was not found on this computer',
    '                                   → Install adb. To check the browser of this computer only: '
      + '"cdphone doctor -t local".',
  ].join('\n'));
  // The identifiers are for programs.
  const skipped = check('page_eval', { skipped: true, detail: 'Not checked, because of the problem with "devices"' });
  assert.equal(lines(skipped), '– JavaScript in the page           Not checked, because of the problem above');
  assert.equal(activityOf('service'), 'Asking the service');
  for (const text of [lines(check('unknown_yet', {})), activityOf('unknown_yet')]) assert.match(text, /unknown_yet/);
});

test('doctor keeps its two columns when a path is long, and leaves out what only helps with a problem', () => {
  const path = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  const columns = 79;
  const notNeeded = `${NOT_NEEDED}${BROWSER_HERE}${path}`;
  assert.equal(lines(check('browsers', { skipped: true, detail: notNeeded }), { columns }), [
    '– Browser of the phone             Not needed for the browser of this computer.',
    '                                   On this computer, cdphone uses C:\\Program',
    '                                   Files\\Google\\Chrome\\Application\\chrome.exe',
  ].join('\n'));
  assert.equal(lines(check('adb', { detail: `There is no adb at C:\\${'folder\\'.repeat(7)}adb.exe` }), { columns }), [
    '✗ adb                              There is no adb at',
    `                                   C:\\${'folder\\'.repeat(5)}`,
    '                                   folder\\folder\\adb.exe',
  ].join('\n'));
  const names = 'Redmi A5: Brave, WebView of com.example.shop; R6: no browser is open';
  const detail = `${names}${BROWSER_HERE}${path}`;
  assert.equal(lines(check('browsers', { ok: true, detail }), { columns: 120 }), (
    '✓ A browser is open on the phone   Redmi A5: Brave, WebView of com.example.shop; R6: no browser is open'
  ));
  const blocked = `Not checked,${becauseOf('adb')}${BROWSER_HERE}${path}`;
  assert.equal(lines(check('browsers', { skipped: true, detail: blocked }), { columns }), (
    '– Browser of the phone             Not checked, because of the problem above'
  ));
  const closed = `No browser is open yet. "cdphone open <url>" opens Brave on Pixel 8${BROWSER_HERE}${path}`;
  assert.equal(lines(check('browsers', { skipped: true, detail: closed }), { columns: 120 }), (
    '– Browser of the phone             No browser is open yet. "cdphone open <url>" opens Brave on Pixel 8'
  ));
  // A problem is told in full.
  assert.match(lines(check('browsers', { detail })), /Redmi A5: Brave[^]*On this computer, cdphone uses/);
});

test('doctor ends with the number of problems, or with a command to try', () => {
  const verdict = (checks: CheckResult[], target?: string) => verdictLines(checks, target, styleOf()).join('\n');
  const [red, green, grey] = [check('a', {}), check('b', { ok: true }), check('c', { skipped: true })];
  assert.equal(verdict([red, green, grey]), '\n1 problem to fix');
  assert.equal(verdict([red, red]), '\n2 problems to fix');
  assert.equal(verdict([green, grey]), '\nEverything works. Try: cdphone open https://example.com');
  assert.equal(verdict([green], 'local'), '\nEverything works. Try: cdphone open https://example.com -t local');
  // Nothing has run in a page yet.
  const notStarted = check('page_eval', { skipped: true });
  assert.equal(verdict([green, notStarted]), '\nEverything is ready. Try: cdphone open https://example.com');
  assert.equal(verdict([red, notStarted]), '\n1 problem to fix');
  const command = 'cdphone open https://example.com -t 3A021JEHN04512:chrome';
  const narrow = (columns: number) => verdictLines([green], '3A021JEHN04512:chrome', styleOf({ columns })).slice(1);
  assert.deepEqual(narrow(79), ['Everything works.', `Try: ${command}`]);
  assert.deepEqual(narrow(59), ['Everything works.', 'Try:', `  ${command}`]);
});

const HOSTILE = '\u001b]0;title\u0007red\u001b[31m\r\u009b2J\ttab 東京 \u202elong-enough-to-be-cut-somewhere';
const long = '3A021JEHN04512:samsung';

/** Every view, with texts that a page or a phone can choose. */
const samples: [name: string, draw: (look: Partial<Look>) => string][] = [
  ['devices', (look) => show('devices', several, { drivers: ['local', 'android'] }, look)],
  ['devices, hostile', (look) => show('devices', {
    devices: [phone('R5', HOSTILE), phone('\u001b]0;R6\r', HOSTILE, 'locked', HOSTILE)],
    targets: [browser('R5:chrome', HOSTILE, 9222)],
  }, {}, look)],
  ['status', (look) => show('status', { ...service, serve: { dir: HOSTILE, port: 1 } }, { devices: [computer] }, look)],
  ['status, without any device', (look) => show('status', service, { devices: [], drivers: [] }, look)],
  ['devices, without a phone', (look) => show('devices', {
    devices: [computer], targets: [browser('local:default', 'Chrome', 1, 'this-computer')],
  }, { drivers: ['local', 'android'] }, look)],
  ['down', (look) => show('down', { wasRunning: false }, {}, look)],
  ['open', (look) => show('open', { url: `https://example.com/${HOSTILE}`, status: 404 }, { place: 'Chrome' }, look)],
  ['open, on a phone with a long name', (look) => show('open', { url: 'https://example.com/', status: 431 }, {
    place: 'Samsung Internet on Galaxy S24 Ultra of the test bench',
  }, look)],
  ...([
    { kind: 'swipe', from: [1200.5, 1300.5], to: [1200.5, 1100.5], ms: 10_000 },
    { kind: 'pinch', center: [200, 300], startDistance: 100, endDistance: 300, ms: 1000 },
  ] satisfies Gesture[]).map((gesture): (typeof samples)[number] => (
    [`touch ${gesture.kind}`, (look) => show('touch', {}, { gesture, place: 'Chrome on Pixel 8' }, look)]
  )),
  ...([{ kind: 'tap', x: 1, y: 2 }, { kind: 'hold', ms: 800 }] as const).map((gesture): (typeof samples)[number] => (
    [`touch ${gesture.kind}, hostile`, (look) => show('touch', {
      hit: { tag: 'button', text: HOSTILE, selector: HOSTILE },
    }, { gesture, place: 'Chrome on Pixel 8' }, look)]
  )),
  ...[0, 12_345].map((length): (typeof samples)[number] => (
    [`type, ${length} characters`, (look) => show('type', {
      field: { tag: 'input', text: HOSTILE, selector: null }, length,
    }, { place: 'Chrome on Pixel 8' }, look)]
  )),
  ['key', (look) => show('key', {}, { key: 'ctrl+shift+pagedown', times: 1000, place: 'Chrome on Pixel 8' }, look)],
  ['shot', (look) => show('shot', { path: join('out', 'a.png'), width: 1080, height: 2400, bytes: 213_900 }, {}, look)],
  ['console', (look) => show('console', { entries: [
    entry('log', HOSTILE, { url: HOSTILE, line: 3 }), entry('error', `${HOSTILE}\n    ${HOSTILE}`),
  ] }, {}, look)],
  ['info', (look) => show('info', {
    target: pixel[0], device: { ...device, model: HOSTILE }, page: { ...page, userAgent: HOSTILE },
  }, {}, look)],
  ['info, all of it hostile', (look) => show('info', {
    target: browser('local:default', HOSTILE, 9224),
    device: { os: HOSTILE, release: HOSTILE, arch: HOSTILE, cpu: HOSTILE, size: HOSTILE, density: 1, gles: [HOSTILE] },
    page: {
      ...page,
      devicePixelRatio: HOSTILE,
      screen: { width: HOSTILE, height: HOSTILE },
      viewport: { width: HOSTILE, height: { [HOSTILE]: HOSTILE } },
      webgl2: {
        supported: true, renderer: HOSTILE, vendor: HOSTILE, version: HOSTILE, maxTextureSize: HOSTILE,
        extensions: HOSTILE,
        precision: { fragment: { highp: { precision: HOSTILE }, mediump: { precision: HOSTILE } } },
      },
    },
  }, {}, look)],
  ['info, hostile diagnostics', (look) => show('info', {
    target: local, device: {}, page: { ...page, diagnostics: { [HOSTILE]: HOSTILE } },
  }, {}, look)],
  ['eval', (look) => show('eval', { type: 'object', value: { [HOSTILE]: [HOSTILE, { a: HOSTILE }] } }, {}, look)],
  ['error', (look) => showError(new ToolError('page_exception', HOSTILE, { hint: HOSTILE }), look)],
  ['doctor', (look) => checkLines(check('adb', { detail: HOSTILE, hint: HOSTILE }), styleOf(look)).join('\n')],
  ['doctor, problems', (look) => verdictLines([check('adb', {})], long, styleOf(look)).join('\n')],
  ['doctor, no problem', (look) => verdictLines([], long, styleOf(look)).join('\n')],
  ...(['start', 'everything'] as const).map((about): (typeof samples)[number] => (
    [`help, ${about}`, (look) => helpText({ about }, styleOf(look))]
  )),
  ...(Object.keys(COMMANDS) as CommandName[]).map((name): (typeof samples)[number] => (
    [`help, ${name}`, (look) => helpText({ about: 'command', name }, styleOf(look))]
  )),
];

test('nothing is wider than the terminal, except the commands to copy', () => {
  for (const columns of [40, 59, 60, 79, 80, 119, 200]) {
    for (const [name, draw] of samples) {
      for (const hasUnicode of [true, false]) {
        for (const line of draw({ columns, hasUnicode }).split('\n')) {
          // One that is alone on its line. Those of the help and of these samples all fit in 60 columns.
          if (columns < 59 && /^ *cdphone (?!.* {3})/.test(line)) continue;
          // A value of the page is only cut by the terminal.
          if (/^eval|diagnostics$/.test(name)) continue;
          assert.ok(widthOf(line) <= columns, `${name}, ${columns} columns: ${line}`);
        }
      }
    }
  }
});

test('the colours add nothing to the text, and what a page says cannot control the terminal', () => {
  for (const [name, draw] of samples) {
    for (const hasUnicode of [true, false]) {
      const plain = draw({ hasUnicode });
      assert.doesNotMatch(plain, /[^\P{Cc}\n]|[\u202a-\u202e\u2066-\u2069]/u, name);
      const coloured = draw({ hasUnicode, hasColors: true });
      assert.notEqual(coloured, plain, name);
      assert.equal(withoutColours(coloured), plain, name);
      // Only the colours of the theme.
      assert.doesNotMatch(coloured, /\u001b\[[34]8;/, name);
    }
    // The data can hold any character, but not what cdphone adds.
    if (name.startsWith('help')) assert.match(draw({ hasUnicode: false }), /^[\n -~]+$/, name);
  }
});

test('a view that would forget to check a text cannot send commands to the terminal either', () => {
  const pid = '\u001b[2J\u001b]0;title\u0007\u202e42';
  assert.match(show('status', { ...service, pid }), /   process \[2J\]0;title42   /);
  const coloured = show('status', { ...service, pid }, {}, { hasColors: true });
  assert.equal(withoutColours(coloured), show('status', { ...service, pid }));
});

test('the help lists every command with its usage and what it does', () => {
  const start = helpText({ about: 'start' }, styleOf());
  const [wide, narrow] = [119, 79].map((columns) => helpText({ about: 'everything' }, styleOf({ columns })));
  for (const [name, { usage }] of Object.entries(COMMANDS)) {
    const { summary } = GUIDES[name as CommandName];
    for (const line of usage) assert.ok(wide!.includes(`\n    ${line}`), line);
    assert.ok(wide!.includes(summary), name);
    // The usage of each command would leave too little room.
    assert.match(narrow!, new RegExp(`^    ${name} +${summary}$`, 'm'));
    assert.match(start, new RegExp(`^  (Page|Phones|Service) .*\\b${name}\\b`, 'm'));
    // Each one is also read alone.
    assert.doesNotMatch(summary, /\bit\b(?! has)/);
  }
  assert.ok(narrow!.split('\n').length <= 51, narrow);
  const everything = wide!;
  for (const known of [everything, narrow!]) {
    for (const text of ['--target', '--timeout', '--json', '--version', 'NO_COLOR']) {
      assert.ok(known.includes(text), text);
    }
  }
  for (const text of [start, everything]) assert.match(text, /│ >_ {2}│ {3}cdphone \d+\.\d+\.\d+\n/);
  assert.match(helpText({ about: 'start' }, styleOf({ columns: 30 })), /^\n  cdphone \d/, 'no room for the drawing');
  // The first thing that somebody without a phone tries has something to show.
  assert.match(start, /^    cdphone open https:\/\/example\.com -t local   on this computer, without a phone$/m);
});

test('the help of a command gives its options with their meaning, and two examples that can be typed', () => {
  for (const [name, { usage, options }] of Object.entries(COMMANDS)) {
    const question: Question = { about: 'command', name: name as CommandName };
    const text = helpText(question, styleOf({ columns: 200 }));
    const end = options.includes('target') ? ' [-t <browser>]' : '';
    for (const line of usage) assert.ok(text.includes(`\n    cdphone ${line}${end}\n`), line);
    for (const option of [...options, 'timeout', 'json']) {
      assert.match(text, new RegExp(`^    (-t, )?--${option}\\b.* {3}\\S+ `, 'm'), `${name} --${option}`);
    }
    const [, last = ''] = text.split('  Examples\n');
    const examples = [...last.matchAll(/^    cdphone (.+)$/gm)].map(([, example]) => example!);
    assert.equal(examples.length, 2, name);
    for (const example of examples) {
      const args = [...example.matchAll(/"([^"]*)"|(\S+)/g)].map(([, quoted, plain]) => quoted ?? plain!);
      assert.equal(parseCli(args).command, name, example);
    }
  }
  const helpOf = (name: CommandName) => (
    helpText({ about: 'command', name }, styleOf({ columns: 200 })).replace(/\s+/g, ' ')
  );
  assert.match(helpOf('shot'), /--no-preview/);
  // It is about browsers and not about phones, which can have several of them.
  assert.match(helpOf('shot'), /-t, --target <browser> .*Not needed with CDPHONE_TARGET, .* a single browser ready\./);
  assert.match(helpOf('doctor'), /-t, --target <browser> Only check this browser, .*By default, all those of the/);
});
