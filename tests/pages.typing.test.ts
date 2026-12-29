import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { lengthOf } from '../src/core/text.js';
import { parseKey } from '../src/pages/keys.js';
import { typeText } from '../src/pages/typing.js';
import { failsWith } from './helpers/errors.js';
import { html, openPage, serve } from './helpers/page.js';

const timeoutMs = 20_000;

/** A page with this content, which notes its events about texts in "seen". */
async function pageWith(t: TestContext, content: string) {
  const opened = await openPage(t);
  if (!opened) return undefined;
  const { page, valueOf } = opened;
  await page.navigate(html(`<!doctype html><meta name="viewport" content="width=device-width">${content}<script>
    window.seen = [];
    for (const type of ['input', 'change', 'keydown', 'submit']) {
      addEventListener(type, (event) => { seen.push(type + ' ' + (event.data ?? event.key ?? '')); }, true);
    }
  </script>`), { timeoutMs });
  await page.bringToFront({ timeoutMs });
  const type = (text: string, options: { into?: string; clears?: boolean } = {}) => (
    typeText(page, { text, ...options }, { timeoutMs })
  );
  const press = (name: string, times = 1) => page.press(parseKey(name)!, times, { timeoutMs });
  const focus = (id: string) => valueOf(`document.getElementById('${id}').focus(), seen.splice(0), 0`);
  return { ...opened, focus, press, type };
}

test('a text goes in the field that has the focus, whatever it is made of', async (t) => {
  const opened = await pageWith(t, `<input id="line"><input id="words"><textarea id="area"></textarea>
    <div id="rich" contenteditable></div><input id="mail" type="email"><input id="count" type="number">
    <input id="secret" type="password"><div id="host"></div><iframe id="frame" srcdoc="<input>"></iframe>
    <script>host.attachShadow({ mode: 'open' }).innerHTML = '<input id="inner">';</script>`);
  if (!opened) return;
  const { focus, type, valueOf } = opened;
  for (const [id, text, value = text] of [
    ['line', 'Hé 😀 <b> "quoted" $HOME'], ['area', 'one\ntwo\r\nthree\n', 'one\ntwo\nthree\n'],
    ['words', 'one\r\ntwo\n', 'one two'],
    ['mail', 'me@example.com'], ['count', '42'], ['secret', 'hunter2'], ['rich', 'rich'],
  ] as const) {
    await focus(id);
    const { field, length, note } = await type(text);
    assert.deepEqual([field.selector, length, note], [`#${id}`, lengthOf(value), undefined], id);
    assert.equal(await valueOf(`${id}.value ?? ${id}.textContent`), value);
    assert.doesNotMatch(field.text, /hunter|rich/);
  }
  await focus('line');
  await type(' and more');
  assert.deepEqual(await valueOf('[line.value.endsWith("$HOME and more"), seen]'), [true, ['input  and more']]);

  for (const [root, selector] of [['host.shadowRoot', '#inner'], ['frame.contentDocument', null]] as const) {
    await valueOf(`${root}.querySelector('input').focus(), 0`);
    assert.equal((await type('inside')).field.selector, selector);
    assert.equal(await valueOf(`${root}.querySelector('input').value`), 'inside');
  }
});

test('with a selector, the field is touched first, and the text goes at the end of what it holds', async (t) => {
  const opened = await pageWith(t, `<div style="height: 3000px"></div><input id="who" value="Ada">
    <input id="mail" type="email" value="ada"><textarea id="area">one two</textarea>
    <div id="rich" contenteditable>one <b>two</b></div><label id="label">Town <input id="town"></label>
    <button id="pill" onclick="setTimeout(() => search.focus(), 100)">x</button><input id="search">
    <x-pill id="open">Search</x-pill><script>
      document.querySelector('x-pill').onclick = () => setTimeout(() => search.focus(), 100);
      addEventListener('touchstart', () => seen.push('touch'), true);
    </script>`);
  if (!opened) return;
  const { type, valueOf } = opened;
  for (const [into, field, value] of [
    ['#who', 'who', 'Ada!'], ['#mail', 'mail', 'ada!'], ['#area', 'area', 'one two!'], ['#rich', 'rich', 'one two!'],
    ['#label', 'town', '!'], ['#open', 'search', '!'],
  ] as const) {
    await valueOf('seen.splice(0), 0');
    assert.equal((await type('!', { into })).field.selector, `#${field}`, into);
    assert.equal(await valueOf(`${field}.value ?? ${field}.textContent`), value, into);
    assert.ok((await valueOf('seen') as string[]).includes('touch'));
  }
  // It has the focus already.
  await type('?', { into: '#open' });
  assert.equal(await valueOf('search.value'), '!?');
});

test('clears replaces what the field holds, or only empties it', async (t) => {
  const opened = await pageWith(t, `<input id="line" value="old"><input id="count" type="number" value="5">
    <textarea id="area">a\nb</textarea><div id="rich" contenteditable><p>one</p><p>two</p></div><input id="empty">`);
  if (!opened) return;
  const { focus, type, valueOf } = opened;
  for (const id of ['line', 'count', 'area', 'rich', 'empty']) {
    await focus(id);
    assert.equal((await type('7', { clears: true })).length, 1);
    assert.equal(await valueOf(`(${id}.value ?? ${id}.textContent).trim()`), '7', id);
    // The same text again is no reason to say that the field has refused it.
    await type('7', { clears: true });
    assert.equal((await type('', { clears: true })).length, 0);
    assert.equal(await valueOf(`(${id}.value ?? ${id}.textContent).trim()`), '', id);
    // Many fields do something else with a key that has nothing to remove.
    await valueOf('seen.splice(0), 0');
    await type('', { clears: true });
    assert.deepEqual(await valueOf('seen'), [], id);
  }
});

test('a page that keeps its text is not said to be empty, and nothing goes on listening to it', async (t) => {
  const opened = await pageWith(t, `<input id="back" value="7"><input id="zero" value="7"><input id="bad" type="number">
    <input id="empty"><script>
      back.addEventListener('input', () => { back.value = '7'; });
      zero.addEventListener('input', () => { zero.value = '0'; });
    </script>`);
  if (!opened) return;
  const { focus, page, press, type, valueOf } = opened;
  const isListening = () => page.ask('globalThis.__cdphoneTyping !== undefined', 'Looking', { timeoutMs });
  await focus('back');
  await assert.rejects(type('', { clears: true }), failsWith('bad_usage', /^input \(#back\) still holds its text$/));
  await focus('zero');
  const { length, note } = await type('', { clears: true });
  assert.deepEqual([length, note], [0, 'The page has put something else in input (#zero).']);
  // What makes no number has no value, but can be seen all the same.
  await focus('bad');
  for (const key of ['1', 'e']) await press(key);
  assert.equal(await valueOf('bad.validity.badInput'), true);
  assert.equal((await type('', { clears: true })).length, 0);
  assert.equal(await valueOf('bad.validity.badInput'), false);
  await focus('empty');
  await type('', { clears: true });
  assert.equal(await isListening(), false);
});

test('a text that no field can take is refused, with the reason', async (t) => {
  const opened = await pageWith(t, `<input id="fixed" aria-label="Total" readonly value="9"><input id="off" disabled>
    <fieldset disabled><input id="group"></fieldset><input id="box" type="checkbox"><button id="send">Send</button>
    <input id="kept" value="7" onkeydown="event.preventDefault()"><input id="day" type="date">
    <input id="age" name="age" type="number"><p id="about">About it</p>`);
  if (!opened) return;
  const { focus, type, valueOf } = opened;
  const refused = (message: RegExp, hint: RegExp, work: Promise<unknown>) => (
    assert.rejects(work, (e: Error & { hint: string }) => {
      failsWith('bad_usage', message)(e);
      assert.match(e.hint, hint);
      assert.doesNotMatch(e.message + e.hint, /private/);
      return true;
    })
  );
  await refused(/^No field has the focus$/, /--into <css>.*"cdphone touch tap <x> <y>"/, type('private'));
  await focus('send');
  await refused(/^button "Send" has the focus, and takes no text$/, /--into <css>/, type('private'));
  await focus('fixed');
  await refused(/^input "Total" is read-only$/, /./, type('private'));
  await focus('age');
  await refused(/^input "age" did not take the text$/, /only accept some characters/, type('abc'));
  await valueOf('age.value = 7');
  await refused(/^input "age" did not take the text, and is empty now$/, /only accept some characters/, (
    type('abc', { clears: true })
  ));
  await focus('kept');
  await refused(/^input \(#kept\) did not take the text$/, /only has one line.*"cdphone key enter"/, type('\n'));
  await refused(/^input \(#kept\) still holds its text$/, /refused to empty it/, type('', { clears: true }));

  await valueOf('seen.splice(0), 0');
  for (const [into, message] of [
    ['#fixed', /^input "Total" is read-only$/], ['#off', /^input \(#off\) is disabled$/],
    ['#group', /^input \(#group\) is disabled$/], ['#send', /^button "Send" takes no text$/],
    ['#box', /^input \(#box\) takes no text$/], ['#day', /^input \(#day\) takes no text$/],
    ['#none', /^Nothing in the page matches "#none"$/],
  ] as const) await refused(message, /./, type('private', { into }));
  assert.equal(await valueOf('box.checked'), false, 'nothing was touched');
  await refused(/^Touching p "About it" did not put the cursor in a field$/, /leads to the field/, (
    type('private', { into: '#about' })
  ));
  assert.deepEqual(await valueOf('[age.value, fixed.value, off.value]'), ['', '9', '']);
});

test('a text that the page refuses, filters or uses at once is never lost without a word', async (t) => {
  const opened = await pageWith(t, `<input id="digits"><input id="strict"><input id="amount" value="5"><input id="chat">
    <textarea id="notes"></textarea><div id="rich" contenteditable>one</div><script>
      const onInput = (el, change) => el.addEventListener('input', () => { el.value = change(el.value); });
      onInput(digits, (value) => value.replace(/\\D/g, ''));
      strict.addEventListener('beforeinput', (event) => { if (/\\D/.test(event.data)) event.preventDefault(); });
      // As a field of React does, when its state stays the same.
      let last = '5';
      onInput(amount, (value) => (last = /^\\d*$/.test(value) ? value : last));
      onInput(chat, () => '');
      onInput(notes, (value) => value.replace(/-/g, ''));
      rich.addEventListener('input', () => { rich.textContent = 'one'; });
    </script>`);
  if (!opened) return;
  const { focus, type, valueOf } = opened;
  const lost = 'did not keep the text: the page may have refused it, or used it already.';
  const changed = (kept: number, all: number) => (
    `only took ${kept} of the ${all} characters, as the page has changed the text.`
  );
  for (const [id, text, length, problem, value] of [
    ['digits', 'hello', 0, lost, ''], ['digits', 'a1b2', 2, changed(2, 4), '12'],
    ['digits', '3a3', 2, changed(2, 3), '1233'], ['digits', '45', 2, undefined, '123345'],
    ['amount', 'abc', 0, lost, '5'], ['amount', '5', 1, undefined, '55'], ['chat', 'hello', 0, lost, ''],
    ['notes', '-5\n6', 3, changed(3, 4), '5\n6'], ['rich', 'two', 0, lost, 'one'],
  ] as const) {
    await focus(id);
    const typed = await type(text);
    assert.deepEqual([typed.length, typed.note], [length, problem && `${typed.field.tag} (#${id}) ${problem}`], text);
    assert.equal(await valueOf(`${id}.value ?? ${id}.textContent`), value, id);
  }
  await focus('strict');
  for (const clears of [false, true]) {
    await assert.rejects(type('abc', { clears }), failsWith('bad_usage', /^input \(#strict\) did not take the text$/));
  }
  assert.equal((await type('12')).note, undefined);
  await focus('amount');
  assert.equal((await type('6', { clears: true })).note, undefined);
  assert.match((await type('x', { clears: true })).note!, /did not keep the text/);
});

test('a page that lays out the text in its own way has taken all of it, even when nothing changes', async (t) => {
  const opened = await pageWith(t, `<input id="card"><input id="capitals"><input id="phone"><input id="own">
    <div id="rich" contenteditable></div><script>
      const onInput = (el, change) => el.addEventListener('input', () => { el.value = change(el.value); });
      onInput(card, (value) => value.replace(/ /g, '').replace(/(.{4})(?=.)/g, '$1 '));
      onInput(capitals, (value) => value.toUpperCase());
      onInput(phone, (value) => value.replace(/\\D/g, '').replace(/(...)(...)(.*)/, '($1) $2-$3'));
      own.addEventListener('beforeinput', (event) => {
        event.preventDefault();
        const { selectionStart, selectionEnd } = own;
        setTimeout(() => { own.setRangeText(event.data, selectionStart, selectionEnd, 'end'); }, 50);
      });
      rich.addEventListener('input', () => { rich.innerHTML = '<p>' + rich.textContent.replace(/ /g, '</p><p>'); });
    </script>`);
  if (!opened) return;
  const { focus, type, valueOf } = opened;
  for (const [id, text, value] of [
    ['card', '123412341', '1234 1234 1'], ['capitals', 'zoé', 'ZOÉ'], ['phone', '5551234567', '(555) 123-4567'],
    ['own', 'mine', 'mine'], ['rich', 'one two', 'onetwo'],
  ] as const) {
    await focus(id);
    for (const clears of [false, true, true]) {
      const { length, note } = await type(text, { clears });
      const now = await valueOf(`${id}.value ?? ${id}.textContent`);
      assert.deepEqual([length, note, now], [text.length, undefined, value], id);
    }
  }
});

test('a page that puts back what the text had to replace is told about, whatever it holds of the text', async (t) => {
  const opened = await pageWith(t, `<input id="count" value="13"><input id="town" value="Ada Lovelace">
    <input id="fixed" value="13"><div id="rich" contenteditable>one more</div><script>
      for (const el of [count, town]) {
        const { value } = el;
        el.addEventListener('input', () => { el.value = value; });
      }
      fixed.addEventListener('beforeinput', (event) => event.preventDefault());
      rich.addEventListener('input', () => { rich.textContent = 'one more'; });
    </script>`);
  if (!opened) return;
  const { focus, type, valueOf } = opened;
  const same = 'holds the same as before: the page may have refused the text.';
  const lost = 'did not keep the text: the page may have refused it, or used it already.';
  for (const [id, text, length, problem] of [
    ['count', '3', 1, same], ['count', '7', 0, lost], ['town', 'Grace', 3, same], ['rich', 'one', 0, lost],
  ] as const) {
    await focus(id);
    const typed = await type(text, { clears: true });
    assert.deepEqual([typed.length, typed.note], [length, `${typed.field.tag} (#${id}) ${problem}`], text);
  }
  assert.deepEqual(await valueOf('[count.value, town.value]'), ['13', 'Ada Lovelace']);
  await focus('fixed');
  const refused = failsWith('bad_usage', /^input \(#fixed\) did not take the text$/);
  await assert.rejects(type('12', { clears: true }), refused);
});

test('a character counts for one, whatever it is made of', async (t) => {
  assert.deepEqual(['', 'a\nb', '🎉', 'Zoë 👩‍👩‍👧 🎉'].map(lengthOf), [0, 3, 1, 7]);
  const opened = await pageWith(t, '<input id="line" maxlength="4">');
  if (!opened) return;
  await opened.focus('line');
  const { length, note } = await opened.type('🎉🎉🎉');
  assert.deepEqual([length, note], [2, 'input (#line) only took 2 of the 3 characters, as it holds 4 at most.']);
});

test('a page that handles the text by itself has taken it, and one that shortens it is told about', async (t) => {
  const opened = await pageWith(t, `<input id="code" maxlength="5"><input id="age" type="number">
    <div id="editor" contenteditable></div><script>
      editor.addEventListener('beforeinput', (event) => {
        event.preventDefault();
        setTimeout(() => { editor.textContent = event.data; }, 50);
      });
    </script>`);
  if (!opened) return;
  const { focus, type, valueOf } = opened;
  await focus('code');
  const { length, note } = await type('1234567');
  assert.deepEqual([length, note], [5, 'input (#code) only took 5 of the 7 characters, as it holds 5 at most.']);
  assert.equal(await valueOf('code.value'), '12345');
  await assert.rejects(type('8'), failsWith('bad_usage', /^input \(#code\) did not take the text$/));
  assert.equal((await type('89\n', { clears: true })).note, undefined);
  await focus('age');
  assert.equal((await type('1 year')).note, 'input (#age) only took 2 of the 6 characters.');
  await focus('editor');
  assert.equal((await type('hello')).note, undefined);
});

test('in a frame of another site, the text is typed, and a note says that nothing was checked', async (t) => {
  const inner = await serve(t, { '/': '<body style="margin: 0"><input style="width: 200px; height: 50px">' });
  const opened = await pageWith(t, `<style>body { margin: 0 }</style>
    <iframe id="pay" src="${inner.replace('127.0.0.1', 'localhost')}" style="border: 0"></iframe>`);
  if (!opened) return;
  const { page, press, type, valueOf } = opened;
  for (const end = Date.now() + timeoutMs; await valueOf('document.activeElement.id') !== 'pay'; await sleep(200)) {
    assert.ok(Date.now() < end, 'the frame never gets the focus');
    await page.touch({ kind: 'tap', x: 50, y: 20 }, { timeoutMs });
  }
  for (const clears of [false, true]) {
    const { field, note } = await type('4242', { clears });
    assert.equal(field.selector, '#pay');
    assert.match(note ?? '', /^The focus is in iframe \(#pay\), where cdphone cannot look: /);
  }
  await press('enter');
});

test('the keys do what they do on a keyboard', async (t) => {
  const opened = await pageWith(t, `<form onsubmit="event.preventDefault()"><input id="line" value="hello"></form>
    <textarea id="area"></textarea><div style="height: 5000px"></div>`);
  if (!opened) return;
  const { focus, press, type, valueOf } = opened;
  await focus('line');
  // On a Mac, these two scroll the page and leave the cursor where it is.
  const isMac = process.platform === 'darwin';
  await (isMac ? valueOf('line.setSelectionRange(5, 5)') : press('end'));
  await press('backspace', 2);
  await (isMac ? valueOf('line.setSelectionRange(0, 0)') : press('home'));
  await press('delete');
  for (const name of ['right', 'A', 'space', 'é', '+']) await press(name);
  assert.equal(await valueOf('line.value'), 'eA é+l');
  await press('ctrl+a');
  assert.deepEqual(await valueOf('[line.selectionStart, line.selectionEnd]'), [0, 6]);
  await valueOf('seen.splice(0), 0');
  await press('enter');
  assert.deepEqual(await valueOf('seen'), ['keydown Enter', 'change ', 'submit ']);
  await press('tab');
  assert.equal(await valueOf('document.activeElement.id'), 'area');
  await type('one');
  await press('enter');
  await type('two');
  assert.equal(await valueOf('area.value'), 'one\ntwo');
  await press('shift+tab');
  assert.equal(await valueOf('document.activeElement.id'), 'line');
  await valueOf('document.activeElement.blur()');
  // A page that has just lost its focus can miss the first one.
  for (const end = Date.now() + timeoutMs; await valueOf('scrollY') === 0; await sleep(200)) {
    assert.ok(Date.now() < end, 'the page never scrolls');
    await press('pagedown');
  }
});

test('a key that is interrupted does not stay down', async (t) => {
  const opened = await pageWith(t, `<script>
    window.held = [];
    window.pressed = 0;
    addEventListener('keydown', ({ code }) => {
      pressed++;
      held.push(code);
      for (const end = Date.now() + (window.busyMs ?? 0); Date.now() < end;);
    });
    addEventListener('keyup', ({ code }) => { held = held.filter((other) => other !== code); });
  </script>`);
  if (!opened) return;
  const { page, press, valueOf } = opened;
  const isReleased = async (count: number) => {
    for (const end = Date.now() + timeoutMs; await valueOf(`pressed < ${count} || held.length > 0`); await sleep(20)) {
      assert.ok(Date.now() < end, `still down: ${await valueOf('held.join()')}`);
    }
  };
  await valueOf('window.busyMs = 600');
  await assert.rejects(page.press(parseKey('right')!, 1, { timeoutMs: 200 }), failsWith('timeout'));
  await isReleased(1);
  // The page takes the first modifier, and is asked to stop there.
  const stop = new AbortController();
  const stopped = page.press(parseKey('ctrl+shift+right')!, 1, { timeoutMs, signal: stop.signal });
  setTimeout(() => stop.abort(new Error('stopped')), 100);
  await assert.rejects(stopped, /stopped/);
  await isReleased(2);
  await valueOf('window.busyMs = 0');
  assert.equal(await valueOf('pressed'), 2, 'what had not been pressed is left alone');
  await press('ctrl+shift+right');
  await isReleased(5);
});
