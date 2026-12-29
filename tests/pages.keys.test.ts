import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isAndroidKey, KEY_NAMES, keyEvents, parseKey } from '../src/pages/keys.js';

test('parseKey knows the keys by their usual names, and any character', () => {
  for (const name of KEY_NAMES) assert.ok(parseKey(name), name);
  for (const [name, key, code, text] of [
    ['enter', 'Enter', 'Enter', '\r'], ['Enter', 'Enter', 'Enter', '\r'], ['return', 'Enter', 'Enter', '\r'],
    ['esc', 'Escape', 'Escape', undefined], ['ArrowUp', 'ArrowUp', 'ArrowUp', undefined],
    ['up', 'ArrowUp', 'ArrowUp', undefined], ['PageDown', 'PageDown', 'PageDown', undefined],
    ['pgup', 'PageUp', 'PageUp', undefined],
    ['space', ' ', 'Space', ' '], ['del', 'Delete', 'Delete', undefined],
    ['a', 'a', 'KeyA', 'a'], ['A', 'A', 'KeyA', 'A'], ['7', '7', 'Digit7', '7'], ['+', '+', '', '+'],
    ['é', 'é', '', 'é'], ['😀', '😀', '', '😀'],
  ] as const) {
    const stroke = parseKey(name);
    assert.deepEqual([stroke?.key, stroke?.code, stroke?.text], [key, code, text], name);
  }
  for (const name of ['', 'entr', 'ab', 'ctrl', 'ctrl+', '+a', 'hyper+a', 'a+b', 'back', 'constructor', 'toString+a']) {
    assert.equal(parseKey(name), undefined, name);
  }
});

test('with a modifier, a key writes nothing, except in capitals', () => {
  for (const [name, key, text, modifiers] of [
    ['ctrl+a', 'a', undefined, ['ctrl']], ['Ctrl+A', 'a', undefined, ['ctrl']], ['control+a', 'a', undefined, ['ctrl']],
    ['cmd+a', 'a', undefined, ['meta']], ['option+left', 'ArrowLeft', undefined, ['alt']],
    ['shift+a', 'A', 'A', ['shift']], ['shift+tab', 'Tab', undefined, ['shift']],
    ['shift+enter', 'Enter', '\r', ['shift']],
    ['ctrl+shift+z', 'Z', undefined, ['ctrl', 'shift']], ['ctrl++', '+', undefined, ['ctrl']],
    ['ctrl+enter', 'Enter', undefined, ['ctrl']],
  ] as const) {
    const stroke = parseKey(name);
    assert.deepEqual([stroke?.key, stroke?.text, stroke?.modifiers], [key, text, modifiers], name);
  }
});

test('keyEvents presses the modifiers first, and releases them last', () => {
  const events = (name: string) => keyEvents(parseKey(name)!).map(({ type, key, modifiers }) => [type, key, modifiers]);
  assert.deepEqual(events('b'), [['keyDown', 'b', 0], ['keyUp', 'b', 0]]);
  assert.deepEqual(events('backspace'), [['rawKeyDown', 'Backspace', 0], ['keyUp', 'Backspace', 0]]);
  assert.deepEqual(events('ctrl+shift+z'), [
    ['rawKeyDown', 'Control', 2], ['rawKeyDown', 'Shift', 10], ['rawKeyDown', 'Z', 10],
    ['keyUp', 'Z', 10], ['keyUp', 'Shift', 2], ['keyUp', 'Control', 0],
  ]);
  assert.deepEqual(keyEvents(parseKey('enter')!)[0], {
    type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r', modifiers: 0,
  });
  // A Mac has another shortcut for it, which its own menus handle.
  const commandsOf = (name: string) => keyEvents(parseKey(name)!).flatMap(({ commands }) => commands ?? []);
  assert.deepEqual([commandsOf('ctrl+a'), commandsOf('ctrl+shift+a'), commandsOf('a')], [['selectAll'], [], []]);
});

test('the keys of Android are not those of the page', () => {
  for (const name of ['back', 'home-screen', 'recents']) assert.ok(isAndroidKey(name) && !parseKey(name), name);
  for (const name of ['home', 'enter', 'constructor']) assert.equal(isAndroidKey(name), false, name);
});
