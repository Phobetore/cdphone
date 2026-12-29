import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  parseActivity, parseAwake, parseDevices, parseDevtoolsInodes, parseGlesLine, parseKeyguard, parseProperties,
  parseReverses, parseVisibleApps, VISIBLE_APPS,
} from '../src/adb/parse.js';
import { quoteForPosix } from '../src/core/shell.js';

// Those whose name starts with "recorded" come from a phone with Android 15. The others follow the documented formats.
const fixture = (name: string) => readFileSync(join(import.meta.dirname, 'fixtures', 'adb', name), 'utf8');

test('parseDevices reads device, unauthorized and offline rows with model', () => {
  const expected = [
    { serial: 'R5CT1234ABC', state: 'device', model: 'SM_S901U' },
    { serial: '9A251FFAZ000XY', state: 'unauthorized' },
    { serial: '192.168.1.20:5555', state: 'offline', model: 'Pixel_5' },
  ];
  const output = fixture('devices-l.txt');
  assert.deepEqual(parseDevices(output), expected);
  assert.deepEqual(parseDevices(output.replaceAll('\n', '\r\n')), expected);
});

test('parseDevices skips the messages of adb', () => {
  assert.deepEqual(parseDevices('List of devices attached\n\n'), []);
  assert.deepEqual(parseDevices([
    "adb server version (40) doesn't match this client (41); killing...",
    '* daemon not running; starting now at tcp:5037',
    '* daemon started successfully',
    'List of devices attached',
    'R5CT1234ABC\tdevice',
  ].join('\n')), [{ serial: 'R5CT1234ABC', state: 'device' }]);
});

test('parseDevices reads a state or a serial number that contains a space', () => {
  assert.deepEqual(parseDevices([
    'R5CT1234ABC            no permissions (missing udev rules? user is in the plugdev group); see [http://x] usb:1-4',
    '????????????           no permissions; see [http://x] usb:1-5 transport_id:2',
    'adb-R5CT1234ABC-x1y2z3 (2)._adb-tls-connect._tcp device product:r0qsqw model:SM_S901U device:r0q',
  ].join('\n')), [
    { serial: 'R5CT1234ABC', state: 'no permissions' },
    { serial: '????????????', state: 'no permissions' },
    {
      serial: 'adb-R5CT1234ABC-x1y2z3 (2)._adb-tls-connect._tcp',
      state: 'device',
      model: 'SM_S901U',
    },
  ]);
});

test('parseDevtoolsInodes finds the socket of a browser with its own prefix', () => {
  const row = '0000000000000000: 00000002 00000000 00010000 0001 01 51224 @Terrace_devtools_remote\r\n';
  assert.deepEqual([...parseDevtoolsInodes(row)], [['Terrace_devtools_remote', '51224']]);
});

test('parseDevtoolsInodes gives the inode of the sockets that listen, not those of their connections', () => {
  assert.deepEqual([...parseDevtoolsInodes(fixture('proc-net-unix.txt'))].sort(),
    [['chrome_devtools_remote', '915602'], ['webview_devtools_remote_18279', '901377']]);
});

test('parseReverses gives where each port of the phone leads, whatever its version of Android calls it', () => {
  assert.deepEqual([...parseReverses([
    'UsbFfs tcp:5173 tcp:5173',
    'host-19 tcp:8081 tcp:49152\r',
    '(reverse) tcp:3000 localabstract:other',
    // The port is the one of this computer here, and no port of the phone leads there.
    'UsbFfs localabstract:scrcpy_1a2b tcp:27183',
    '',
  ].join('\n'))], [[5173, 'tcp:5173'], [8081, 'tcp:49152'], [3000, 'localabstract:other']]);
  assert.equal(parseReverses('\n').size, 0);
});

test('parseGlesLine extracts vendor, renderer, driver version', () => {
  assert.deepEqual(parseGlesLine(fixture('surfaceflinger.txt')), {
    vendor: 'Qualcomm',
    renderer: 'Adreno (TM) 730',
    version: 'OpenGL ES 3.2 V@0615.65 (GIT@3ca3a34f72, I8c5f95be32, 1662550425) (Date:09/07/22)',
  });
});

test('parseGlesLine allows for commas in the vendor and in the renderer', () => {
  for (const [vendor, renderer, version] of [
    ['ARM', 'Mali-G78', 'OpenGL ES 3.2 v1.r38p1-01eac0.b2f2b4e6a0c5e7a1'],
    ['Samsung Electronics Co., Ltd.', 'ANGLE (Samsung Xclipse 920) on Vulkan 1.1.179', 'OpenGL ES 3.2 ANGLE'],
    ['Google (Samsung Electronics Co., Ltd.)', 'ANGLE (Samsung Xclipse 940)', 'OpenGL ES 3.2 (ANGLE 2.1.1)'],
    ['Google Inc. (Qualcomm)', 'ANGLE (Qualcomm, Adreno (TM) 730, OpenGL ES 3.2)', 'OpenGL ES 3.0 (ANGLE 2.1)'],
  ] as const) {
    assert.deepEqual(parseGlesLine(`GLES: ${vendor}, ${renderer}, ${version}\r\n`), { vendor, renderer, version });
  }
});

test('parseGlesLine gives null when there is no such line', () => {
  assert.equal(parseGlesLine('------------RE Vulkan------------\nGLES: none\n'), null);
});

test('parseKeyguard true / false / null', () => {
  assert.equal(parseKeyguard(fixture('dumpsys-window-locked.txt')), true);
  assert.equal(parseKeyguard(fixture('dumpsys-window-unlocked.txt')), false);
  assert.equal(parseKeyguard('WINDOW MANAGER POLICY STATE\n    mSafeMode=false\n'), null);
  for (const marker of ['mDreamingLockscreen', 'mShowingLockscreen', 'isKeyguardShowing', 'KeyguardShowing']) {
    assert.equal(parseKeyguard(`  mAwake=true ${marker}=true mOther=false`), true, marker);
    assert.equal(parseKeyguard(`  mAwake=true ${marker}=false mOther=true`), false, marker);
  }
});

test('parseKeyguard takes one positive marker for a locked screen', () => {
  assert.equal(parseKeyguard('mShowingLockscreen=false mDreamingLockscreen=true isKeyguardShowing=false'), true);
});

test('parseAwake true / false / null', () => {
  const output = fixture('dumpsys-window-unlocked.txt');
  assert.equal(parseAwake(output), true);
  assert.equal(parseAwake(output.replace('mAwake=true', 'mAwake=false')), false);
  assert.equal(parseAwake('WINDOW MANAGER POLICY STATE\n    mSafeMode=false\n'), null);
});

test('parseProperties reads names and values, whatever their brackets and line endings', () => {
  const output = '[ro.product.model]: [SM-S901U]\r\n[ro.empty]: []\n[ro.odd]: [a [b]: [c]]\nnot a property\n';
  assert.deepEqual([...parseProperties(output)], [
    ['ro.product.model', 'SM-S901U'], ['ro.empty', ''], ['ro.odd', 'a [b]: [c]'],
  ]);
});

test('what a phone with Android 15 answers is read', () => {
  assert.deepEqual(parseDevices(fixture('recorded-devices-l.txt')).map(({ serial, state }) => [serial, state]),
    [['R5CT1234', 'device']]);
  assert.deepEqual([...parseDevtoolsInodes(fixture('recorded-proc-net-unix.txt'))],
    [['chrome_devtools_remote', '82986']]);
  // The title " ------------RE GLES------------" comes before the line itself.
  assert.deepEqual(parseGlesLine(fixture('recorded-surfaceflinger.txt')), {
    vendor: 'ARM', renderer: 'Mali-G57', version: 'OpenGL ES 3.2 v1.r49p1-04eac0.c82d7dfafb554e451d70465a9a21fa98',
  });
  const window = fixture('recorded-dumpsys-window.txt');
  assert.deepEqual([parseKeyguard(window), parseAwake(window)], [false, true]);
  for (const [name, app] of [
    ['browser-in-front', 'com.brave.browser'], ['home-screen', 'com.gogo.launcher'],
    ['other-app', 'com.android.settings'],
  ]) assert.deepEqual(parseVisibleApps(fixture(`recorded-activities-${name}.txt`)), [app]);
});

test('parseVisibleApps gives both sides of a split screen, and tells nothing in front from no answer', () => {
  const process = (name: string) => ` ProcessRecord{75b66da 20628:${name}/u0a225}`;
  const list = (...names: string[]) => `  VisibleActivityProcess:[${names.map(process).join('')}]\r\n`;
  const activity = (app: string) => `ActivityRecord{cf193f7 u0 ${app}/.Main t110 d0}\n`;
  for (const [output, expected] of [
    [list('com.android.chrome', 'com.example.notes'), ['com.android.chrome', 'com.example.notes']],
    [list('com.example.shop:web'), ['com.example.shop']],
    // An application can run under another name than its own.
    [`topResumedActivity=${activity('com.example.shop')}${list('com.example.engine')}`,
      ['com.example.engine', 'com.example.shop']],
    [list(), []],
    // Android 10, then 9.
    [`    topResumedActivity=${activity('com.android.chrome')}`, ['com.android.chrome']],
    [`    mResumedActivity: ${activity('com.android.chrome')}`, ['com.android.chrome']],
    ['', undefined],
    ['    mResumedActivity: null\n', undefined],
  ] as const) {
    assert.deepEqual(parseVisibleApps(output), expected, output);
    // These are the only lines that the phone sends.
    assert.ok(output.split('\n').filter(Boolean).every((line) => new RegExp(VISIBLE_APPS).test(line)));
  }
});

test('quoteForPosix survives quotes, ampersands and spaces', () => {
  assert.equal(quoteForPosix("http://h/a?x=1&y=it's"), `'http://h/a?x=1&y=it'\\''s'`);
  assert.equal(quoteForPosix('a "b" $c `d` \\'), `'a "b" $c \`d\` \\'`);
  assert.equal(quoteForPosix(''), "''");
});

test('parseActivity reads the last line, unless it is not an activity', () => {
  const brave = 'com.brave.browser/com.google.android.apps.chrome.IntentDispatcher';
  const first = 'priority=0 preferredOrder=0 match=0x208000 specificIndex=-1 isDefault=true';
  assert.deepEqual(parseActivity(`${first}\r\n${brave}\r\n`), { package: 'com.brave.browser', activity: brave });
  assert.deepEqual(parseActivity('a.b/.Main$Alias\n'), { package: 'a.b', activity: 'a.b/.Main$Alias' });
  for (const output of ['No activity found\n', '', first, `${brave}; reboot`]) {
    assert.equal(parseActivity(output), undefined, output);
  }
});
