import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { CdpClient } from '../src/cdp/client.js';
import type { ErrorCode, ToolError } from '../src/core/errors.js';
import { hitAt, locate, nameOf, type Wanted } from '../src/pages/elements.js';
import { cleanUp } from './helpers/cleanup.js';
import { failsWith } from './helpers/errors.js';
import { html, openPage } from './helpers/page.js';

const timeoutMs = 20_000;

/** A page of 400 × 800 pixels, as on a phone, which notes the id of what is touched. */
async function pageWith(t: TestContext, content: string) {
  const opened = await openPage(t);
  if (!opened) return undefined;
  const { page, valueOf, wsUrl } = opened;
  const devtools = await CdpClient.connect(wsUrl, { timeoutMs });
  cleanUp(t, () => devtools.close());
  await devtools.send('Emulation.setDeviceMetricsOverride', {
    width: 400, height: 800, deviceScaleFactor: 1, mobile: true,
  });
  await page.navigate(html(`<!doctype html><meta name="viewport" content="width=device-width">
    <style>body { margin: 0 } button, input { width: 100px; height: 40px }</style>${content}
    <script>
      window.seen = [];
      addEventListener('touchstart', (event) => {
        seen.push(event.composedPath().find(({ id }) => id)?.id ?? '');
      }, true);
    </script>`), { timeoutMs });
  const find = (wanted: Wanted, limitMs = timeoutMs) => locate(page, wanted, { timeoutMs: limitMs });
  /** Touches what was found, and gives what the page has seen. */
  const tap = async (wanted: Wanted) => {
    const { x, y } = await find(wanted);
    await page.touch({ kind: 'tap', x, y }, { timeoutMs });
    return valueOf('seen.splice(0)');
  };
  return { ...opened, devtools, find, tap };
}

const refuses = (code: ErrorCode, message: RegExp, details?: object) => (e: unknown) => {
  failsWith(code, message)(e);
  if (details) assert.deepEqual((e as ToolError).details, details);
  return true;
};

test('an element is found by its selector, scrolled into view, and its centre is given', async (t) => {
  const opened = await pageWith(t, `<button id="first">First</button>
    <div style="height: 3000px"></div><button id="last">Last</button><div style="height: 3000px"></div>
    <div style="height: 100px; overflow: auto"><div style="height: 900px"></div><button id="deep">Deep</button></div>
    <button id="fixed" style="position: fixed; bottom: 0; right: 0">Fixed</button>`);
  if (!opened) return;
  const { find, tap, valueOf } = opened;
  assert.deepEqual(await find({ selector: '#first' }), {
    x: 50, y: 20, hit: { tag: 'button', text: 'First', selector: '#first' }, field: 'no-text', isDisabled: false,
    isZoomable: false,
  });
  assert.equal(await valueOf('scrollY'), 0);
  for (const id of ['first', 'last', 'deep', 'fixed']) assert.deepEqual(await tap({ selector: `#${id}` }), [id]);
});

test('an element is found in the visible part of the page, which a keyboard or a zoom makes smaller', async (t) => {
  const opened = await pageWith(t, `<button id="top">Top</button><button id="right" style="position: absolute;
    left: 290px; top: 700px">Right</button><button id="fixed" style="position: fixed; bottom: 0; left: 0">Fixed</button>
    <div style="height: 2000px"></div>`);
  if (!opened) return;
  const { devtools, find, page, tap, valueOf } = opened;
  await devtools.send('Emulation.setPageScaleFactor', { pageScaleFactor: 2 });
  for (const id of ['right', 'fixed', 'top', 'right']) {
    const { x, y } = await find({ selector: `#${id}` });
    assert.ok(x > 0 && x < 200 && y > 0 && y < 400, `${id}: ${x}, ${y}`);
    assert.equal((await hitAt(page, x, y, { timeoutMs })).hit?.selector, `#${id}`);
    assert.deepEqual(await tap({ selector: `#${id}` }), [id]);
  }
  assert.ok(await valueOf('visualViewport.offsetLeft') as number > 0);
});

test('an element that moves is waited for', async (t) => {
  const opened = await pageWith(t, `<style>@keyframes come { from { transform: translateX(-90px) } }
    @keyframes turn { to { transform: translateX(200px) } }</style>
    <button id="menu" style="animation: come 600ms">Menu</button>
    <button id="wild" style="animation: turn 1s infinite alternate linear">Wild</button>`);
  if (!opened) return;
  assert.deepEqual(await opened.tap({ selector: '#menu' }), ['menu']);
  assert.equal(await opened.valueOf('document.getAnimations().length'), 1);
  const never = opened.find({ selector: '#wild' }, 1500);
  await assert.rejects(never, refuses('timeout', /^button "Wild" does not stop moving$/));
});

test('an element is not taken for still between two images, however long they take', async (t) => {
  const opened = await pageWith(t, '<button id="slow" style="position: relative">Slow</button>');
  if (!opened) return;
  const { find, page } = opened;
  // In place of a slow phone: an image every 200 ms, and the button at another place every two images.
  await page.ask(`{
    let images = 0;
    globalThis.requestAnimationFrame = (draw) => setTimeout(() => {
      images++;
      document.getElementById('slow').style.left = Math.floor(Math.min(images, 8) / 2) * 10 + 'px';
      draw();
    }, 200);
  }`, 'Slowing the page down', { timeoutMs });
  assert.equal((await find({ selector: '#slow' })).x, 90);
});

test('an element is found by the words that it shows, whatever is around them', async (t) => {
  const opened = await pageWith(t, `<title>Send it all</title><script>const Send = 'send';</script>
    <button id="plain">  Send\n now </button><a id="link" href="#x">Read <b id="bold">more</b></a>
    <p>Choose whether to log out of here</p><button id="exact">Log out</button>
    <button id="broken">Sign<br>in</button><input id="submit" type="submit" value="Pay">
    <input id="field" placeholder="City"><label for="mail">Mail</label><input id="mail" placeholder="Mail">
    <button id="icon" aria-label="Close"><svg width="9" height="9"></svg></button>
    <button id="drawn"><svg width="9" height="9"><title>Print</title></svg></button>
    <button style="display: none">Help</button><button id="shown">Help</button><button id="own" title="Own">Own</button>
    <a id="count" href="#x">Inbox<b>12</b></a><div id="spaceless">送信する</div><div id="signs">Pay 5€ (now)</div>
    <a id="card" href="#x"><img alt="Shoes" width="9" height="9"> <i>Shoes</i></a>
    <select><option>Orange</option></select><textarea>Lemon</textarea>`);
  if (!opened) return;
  const { find, valueOf } = opened;
  for (const [text, selector] of [
    ['send now', '#plain'], ['SEND', '#plain'], ['Read more', '#link'], ['Log out', '#exact'], ['log out of', 'p'],
    ['Sign in', '#broken'], ['Pay', '#submit'], ['City', '#field'], ['Mail', '#mail'], ['Close', '#icon'],
    ['Help', '#shown'], ['Own', '#own'], ['Print', '#drawn'], ['Inbox', '#count'], ['12', '#count'],
    ['送信', '#spaceless'], ['5€ (now)', '#signs'], ['€', '#signs'], ['Shoes', '#card'],
  ] as const) assert.equal((await find({ text })).hit.selector, selector, text);
  assert.equal((await find({ text: 'more' })).hit.selector, '#link', 'what holds the words is named');
  // The last ones are in the middle of a word, or across two of them.
  for (const text of ['const', 'it all', 'Orange', 'Lemon', 'Nowhere', ' ', 'end', 'ad mo', 'readmore', 'hoes']) {
    await assert.rejects(find({ text }), refuses('bad_usage', /^Nothing in the page shows the words/), text);
  }
  assert.equal(await valueOf('document.activeElement.localName'), 'body');
});

test('words are not found in the middle of others, and those that are alone are waited for', async (t) => {
  const opened = await pageWith(t, `<a id="design" href="#x">Design inspiration</a>
    <a id="keep" href="#x">Go to keep shopping</a><button id="cookies">Cookies</button><p id="how">How to log out</p>`);
  if (!opened) return;
  const { find, tap, valueOf } = opened;
  for (const text of ['Sign in', 'OK']) {
    await assert.rejects(find({ text }), refuses('bad_usage', /^Nothing in the page shows the words/), text);
  }
  assert.deepEqual(await valueOf('seen'), []);
  const add = (content: string) => valueOf(`setTimeout(() => {
    how.insertAdjacentHTML('afterend', '${content}');
  }, 400), 0`);
  await add('<button id="in">Sign in</button>');
  assert.deepEqual(await tap({ text: 'Sign in' }), ['in']);
  await add('<button id="out">Log out</button>');
  assert.deepEqual(await tap({ text: 'Log out' }), ['out']);
  await valueOf('out.remove(), 0');
  assert.deepEqual(await tap({ text: 'Log out' }), ['how'], 'nothing else has come');
});

test('the text of an element is read once for each look, however many hold it', async (t) => {
  const opened = await pageWith(t, `<main>${'<div>'.repeat(20)}<p id="deep">Cookies</p>${'</div>'.repeat(20)}</main>`);
  if (!opened) return;
  const { find, page } = opened;
  await page.ask(`{
    const styleOf = getComputedStyle;
    globalThis.asked = new Map();
    globalThis.getComputedStyle = (el) => {
      asked.set(el.localName, (asked.get(el.localName) ?? 0) + 1);
      return styleOf(el);
    };
  }`, 'Counting', { timeoutMs });
  await assert.rejects(find({ text: 'OK' }), refuses('bad_usage', /^Nothing in the page shows the words "OK"$/));
  const [deep, outer] = await page.ask<number[]>('["p", "main"].map((name) => asked.get(name))', 'Reading', {
    timeoutMs,
  }) ?? [];
  assert.ok(deep! <= outer! * 2, `${deep} times, for ${outer} times what holds everything`);
});

test('the only control that has the words is touched, and several of them are listed first', async (t) => {
  const opened = await pageWith(t, `<h1>Sign in</h1><button id="in">Sign in</button>
    <h2>Buy</h2><button id="one">Buy</button><button id="two">Buy</button>`);
  if (!opened) return;
  const { find } = opened;
  assert.equal((await find({ text: 'Sign in' })).hit.selector, '#in');
  await assert.rejects(find({ text: 'Buy' }), (e: ToolError) => {
    failsWith('bad_usage', /^3 elements show .*: button "Buy" \(#one\), button "Buy" \(#two\), h2 "Buy"/)(e);
    assert.match(e.hint, /--selector "#one"/);
    return true;
  });
});

test('several elements with the same words are listed instead of touching any of them', async (t) => {
  const opened = await pageWith(t, `<ul>${'<li><button>Buy</button></li>'.repeat(7)}</ul>
    <button id="all">Buy them all</button>`);
  if (!opened) return;
  await assert.rejects(opened.find({ text: 'buy' }), (e: ToolError) => {
    failsWith('bad_usage', /^7 elements show the words "buy": button "Buy" \(li:nth-of-type\(1\) > button\), /)(e);
    const { found } = e.details as { found: object[] };
    assert.equal(found.length, 5);
    assert.deepEqual(found[1], { tag: 'button', text: 'Buy', selector: 'li:nth-of-type(2) > button' });
    assert.match(e.hint, /--selector "li:nth-of-type\(1\) > button"/);
    return true;
  });
  // Each of these selectors leads to its element.
  for (const i of [1, 7]) {
    const selector = `li:nth-of-type(${i}) > button`;
    assert.equal((await opened.find({ selector })).hit.selector, selector);
  }
});

test('what is missing, hidden, covered or out of reach is told, with a name', async (t) => {
  const opened = await pageWith(t, `<button id="hidden" style="visibility: hidden">Hidden</button>
    <button id="none" style="display: none">None</button>
    <details><summary>More</summary><button id="folded">Folded</button></details>
    <button id="under">Under</button>
    <div id="banner" style="position: fixed; inset: 0 0 auto; height: 800px">We use cookies</div>
    <button id="away" style="position: fixed; left: -500px">Away</button>`);
  if (!opened) return;
  const { find } = opened;
  for (const [selector, message, details] of [
    ['#missing', /^Nothing in the page matches "#missing"$/],
    ['##', /^"##" is not a CSS selector$/],
    ['#hidden', /^button "Hidden" is in the page, but is not shown$/],
    ['#none', /^button "None" is in the page, but is not shown$/],
    ['#under', /^button "Under" is covered by div "We use cookies"$/, {
      element: { tag: 'button', text: 'Under', selector: '#under' },
      covering: { tag: 'div', text: 'We use cookies', selector: '#banner' },
    }],
    ['#folded', /^button "Folded" is in the page, but is not shown$/],
    ['#away', /^button "Away" is out of the screen, and the page does not scroll to it$/],
  ] as const) await assert.rejects(find({ selector }), refuses('bad_usage', message, details), selector);
});

test('words that are hidden are not found in what is around them', async (t) => {
  const opened = await pageWith(t, `<nav><button id="empty">Empty the cart</button>
    <ul style="visibility: hidden; opacity: 0"><li><a href="#x">Log out</a></li></ul></nav>
    <details><summary id="more">Shipping</summary><p>Free over 50 euros. <a href="#x">See terms</a></p></details>
    <div style="visibility: hidden">Not this <b id="seen" style="visibility: visible">but that</b></div>
    <p style="display: none">Total</p>
    <div style="max-height: 0; overflow: hidden"><button id="cut">Cut off</button></div>`);
  if (!opened) return;
  const { find, valueOf } = opened;
  for (const [text, message] of [
    ['Log out', /^a "Log out" is in the page, but is not shown$/],
    ['See terms', /^a "See terms" is in the page, but is not shown$/],
    ['Not this', /^div "Not this but that" is in the page, but is not shown$/],
    ['total', /^p "Total" is in the page, but is not shown$/],
    ['Cut off', /^button "Cut off" is in the page, but is not shown$/],
  ] as const) await assert.rejects(find({ text }), refuses('bad_usage', message), text);
  assert.equal((await find({ text: 'but that' })).hit.selector, '#seen');
  assert.deepEqual(await valueOf('seen'), []);
});

test('what is folded or closed is not said to be covered by what is there instead', async (t) => {
  const folds = [
    'max-height: 0', 'height: 0', 'display: grid; grid-template-rows: 0fr', 'height: 0; pointer-events: none',
  ];
  const opened = await pageWith(t, `<style>section > div, section p { overflow: hidden; min-height: 0; margin: 0 }
    section button { height: 48px } body { overflow-x: hidden }</style>
    ${folds.map((style, i) => `<section><button>Title ${i}</button>
      <div style="${style}"><p><a href="#x">Read about ${i}</a></p></div></section>`).join('')}
    <nav style="padding-bottom: 40px">Menu<div style="opacity: 0; pointer-events: none; position: absolute">
      <b id="out">Log out</b></div></nav>
    <footer>Contact<div style="height: 2000px"></div></footer>`);
  if (!opened) return;
  const { find, valueOf } = opened;
  for (const text of [...folds.map((_, i) => `Read about ${i}`), 'Log out']) {
    await assert.rejects(find({ text }), refuses('bad_usage', /^(a|b) ".*" is in the page, but is not shown$/), text);
  }
  await valueOf('document.querySelector("section > div").style.maxHeight = "none", out.closest("div").style = "", 0');
  for (const text of ['Read about 0', 'Log out']) assert.equal((await find({ text })).hit.text, text);
});

test('what is shown under something else is said to be covered, even by what holds it', async (t) => {
  const opened = await pageWith(t, `<style>body { overflow-x: hidden; height: 100px }
    .busy { position: relative } .busy::after { content: ''; position: absolute; inset: 0; background: #fff8 }</style>
    <form class="busy"><button id="save">Save</button></form>
    <div class="busy" style="height: 40px"><div style="height: 0; overflow: hidden">
      <button id="free" style="position: absolute; top: 0">Free</button></div></div>
    <div style="height: 2000px"></div><button id="low">Low</button><div style="height: 2000px"></div>
    <dialog id="ask">Sure?</dialog>`);
  if (!opened) return;
  const { find, valueOf } = opened;
  const covered = async (selector: string, name: string) => assert.rejects(find({ selector }), (e: ToolError) => {
    failsWith('bad_usage', new RegExp(`^button ".*" is covered by ${name}`))(e);
    assert.match(e.hint, /^Close what covers it, or wait until it is gone\. /);
    return true;
  }, selector);
  await covered('#save', 'form "Save"');
  await covered('#free', 'div "Free"');
  await valueOf('ask.showModal()');
  await covered('#low', 'dialog "Sure\\?"');
});

test('a browser that cannot tell what is folded still finds the elements', async (t) => {
  const opened = await pageWith(t, `<button id="shown">Shown</button>
    <button id="none" style="display: none">None</button>
    <div style="display: contents"><button id="inner">Inner</button></div>`);
  if (!opened) return;
  const { find, page } = opened;
  await page.ask('delete Element.prototype.checkVisibility', 'Making the browser older', { timeoutMs });
  assert.equal((await find({ selector: '#shown' })).hit.selector, '#shown');
  for (const text of ['Shown', 'Inner']) assert.equal((await find({ text })).hit.text, text);
  await assert.rejects(find({ selector: '#none' }), refuses('bad_usage', /^button "None" is in the page, but is not/));
});

test('an element that comes, or that is uncovered, a moment later is waited for', async (t) => {
  const opened = await pageWith(t, `<button id="under">Under</button>
    <div id="cover" style="position: fixed; inset: 0"></div>`);
  if (!opened) return;
  const { tap, valueOf } = opened;
  await valueOf(`setTimeout(() => { cover.remove(); }, 400), 0`);
  assert.deepEqual(await tap({ selector: '#under' }), ['under']);
  const late = '<button id="late">Late</button>';
  await valueOf(`setTimeout(() => { under.insertAdjacentHTML('afterend', '${late}'); }, 400), 0`);
  assert.deepEqual(await tap({ text: 'Late' }), ['late']);
});

test('what only seems to be covered is touched', async (t) => {
  const opened = await pageWith(t, `<style>.over { position: absolute; left: 0; width: 100px; height: 40px }</style>
    <div style="height: 40px"><input id="box" type="checkbox"><label for="box" class="over">Box</label></div>
    <button id="icon"><span id="words" style="pointer-events: none">Words</span></button>
    <label>Switch <input id="switch" type="checkbox" style="opacity: 0; width: 0; height: 0"><i></i></label>
    <button id="gear"><span id="name" style="position: absolute; width: 1px; height: 1px; overflow: hidden;
      clip: rect(0, 0, 0, 0)">Settings</span><svg width="20" height="20"></svg></button>
    <p style="width: 120px"><a id="two" href="#">A link that goes on over several lines</a></p>
    <div id="wrapper" style="display: contents"><button id="inner">Inner</button></div>`);
  if (!opened) return;
  const { find, tap, valueOf } = opened;
  for (const [selector, touched] of [
    ['#box', ''], ['#words', 'icon'], ['#two', 'two'], ['#wrapper', 'inner'], ['#switch', ''], ['#name', 'gear'],
  ] as const) assert.deepEqual(await tap({ selector }), [touched], selector);
  assert.deepEqual(await valueOf('[box.checked, document.getElementById("switch").checked]'), [true, true]);
  assert.equal((await find({ text: 'Words' })).hit.selector, '#icon');
  assert.equal((await find({ text: 'Settings' })).hit.selector, '#gear');
});

test('a link in the label of a box is not touched in its place', async (t) => {
  const opened = await pageWith(t, `<label style="display: block; width: 200px; text-align: center">
    <input id="agree" type="checkbox" style="opacity: 0; position: absolute; width: 0; height: 0">
    <a id="terms" href="#x">I accept the terms</a></label>`);
  if (!opened) return;
  const covered = refuses('bad_usage', /is covered by a "I accept the terms"$/);
  await assert.rejects(opened.find({ selector: '#agree' }), covered);
});

test('what is disabled is told, even by its label', async (t) => {
  const opened = await pageWith(t, `<button id="pay" disabled>Pay</button>
    <button id="aria" aria-disabled="true">Go</button><button id="on">On</button>
    <label id="label">Box <input type="checkbox" disabled></label>`);
  if (!opened) return;
  const { find, page } = opened;
  for (const [selector, isDisabled] of [['#pay', true], ['#aria', true], ['#label', true], ['#on', false]] as const) {
    const place = await find({ selector });
    assert.equal(place.isDisabled, isDisabled, selector);
    const { hit } = place;
    assert.deepEqual(await hitAt(page, place.x, place.y, { timeoutMs }), { hit, isDisabled, isZoomable: false });
  }
});

test('the elements of open shadow roots are found too', async (t) => {
  const opened = await pageWith(t, `<x-card></x-card><x-card></x-card><x-slot>Slotted</x-slot><script>
    for (const [i, host] of document.querySelectorAll('x-card').entries()) {
      host.attachShadow({ mode: 'open' }).innerHTML = '<button id="b' + i + '">Card ' + i + '</button><i>same</i>';
    }
    document.querySelector('x-slot').attachShadow({ mode: 'open' }).innerHTML = '<button id="s"><slot></slot></button>';
  </script>`);
  if (!opened) return;
  const { find, page, tap } = opened;
  assert.deepEqual(await tap({ selector: '#b1' }), ['b1']);
  assert.deepEqual(await tap({ text: 'card 0' }), ['b0']);
  assert.deepEqual(await tap({ selector: '#s' }), ['s']);
  assert.deepEqual(await tap({ text: 'Slotted' }), ['s']);
  assert.deepEqual((await find({ text: 'Slotted' })).hit, { tag: 'button', text: 'Slotted', selector: '#s' });
  const { x, y, hit } = await find({ selector: '#b1' });
  assert.deepEqual(hit, { tag: 'button', text: 'Card 1', selector: '#b1' });
  assert.deepEqual((await hitAt(page, x, y, { timeoutMs })).hit, hit);
  // The same selector would lead to the first card.
  const [same] = (await opened.valueOf(`(() => {
    const { x, y } = document.querySelectorAll('x-card')[1].shadowRoot.querySelector('i').getBoundingClientRect();
    return [[x + 5, y + 5]];
  })()`)) as [number, number][];
  assert.deepEqual((await hitAt(page, ...same!, { timeoutMs })).hit, { tag: 'i', text: 'same', selector: null });
});

test('hitAt names the control under a point, not what was typed in it, and nothing out of the page', async (t) => {
  const opened = await pageWith(t, `<style>* { box-sizing: border-box } body > * { display: block; height: 40px;
      width: 200px; margin: 0; padding: 0; border: 0; overflow: hidden }</style>
    <button name="go"><svg width="30" height="30"><path d="M0 0h30v30z"/></svg> Go  \n there</button>
    <label>Mail <input value="me@example.com" style="width: 90px"></label>
    <input name="secret" type="password" value="hunter2">
    <div contenteditable aria-label="Message">my <b>message</b></div>
    <p>${'word '.repeat(40)}</p>
    <iframe id="frame" srcdoc="inside"></iframe>
    <div data-testid="total">9 €</div><div class="empty"></div>
    <div id="chat"><b>To</b>Ada<br>Now<div contenteditable style="width: 50px">my message</div></div>`);
  if (!opened) return;
  const { page } = opened;
  const at = async (x: number, y: number) => (await hitAt(page, x, y, { timeoutMs })).hit;
  for (const [y, expected] of [
    [15, { tag: 'button', text: 'Go there', selector: "button[name='go']" }],
    [100, { tag: 'input', text: 'secret', selector: "input[name='secret']" }],
    [130, { tag: 'div', text: 'Message', selector: 'body > div:nth-of-type(1)' }],
    [220, { tag: 'iframe', text: '', selector: '#frame' }],
    [245, { tag: 'div', text: '9 €', selector: "div[data-testid='total']" }],
    [300, { tag: 'div', text: '', selector: 'div:nth-of-type(3)' }],
  ] as const) assert.deepEqual(await at(3, y), expected, `at ${y}`);
  assert.deepEqual(await at(150, 340), { tag: 'div', text: 'ToAda Now', selector: '#chat' });
  assert.deepEqual(await at(80, 60), { tag: 'input', text: 'Mail', selector: 'label > input' });
  const { text } = (await at(3, 165))!;
  assert.ok(text.length <= 80 && text.startsWith('word word') && text.endsWith('...'), text);
  for (const [x, y] of [[-1, 5], [5, 9000]] as const) assert.equal(await at(x, y), null);
});

test('what a field holds is never given, whatever the field and however it was filled in', async (t) => {
  const types = ['text', 'password', 'search', 'email', 'url', 'tel', 'number', 'date', 'color', 'range', 'file'];
  const opened = await pageWith(t, `<style>* { margin: 0; padding: 0; border: 0; box-sizing: border-box }
      body > * { display: block; width: 200px; height: 20px; overflow: hidden }</style>
    ${types.map((type) => `<input type="${type}">`).join('')}<textarea></textarea>
    <select><option>hunter2</option></select><div contenteditable></div><div contenteditable><p>hunter2</p></div>
    <label>Note <textarea>hunter2</textarea></label><div>Bio <span contenteditable>hunter2</span></div>
    <x-field></x-field><script>
      document.querySelector('x-field').attachShadow({ mode: 'open' }).innerHTML = '<textarea>hunter2</textarea>';
      for (const el of document.querySelectorAll('input, body > textarea, [contenteditable]:empty')) {
        const values = { email: 'hunter2@h', url: 'http://hunter2/', number: '42', range: '42', date: '2042-02-02' };
        if (el.type !== 'file') el['value' in el ? 'value' : 'innerText'] = values[el.type] ?? 'hunter2';
      }
    </script>`);
  if (!opened) return;
  const count = await opened.valueOf('document.querySelectorAll("body > :not(style, script)").length') as number;
  assert.equal(count, types.length + 7);
  for (let i = 0; i < count; i++) {
    for (const x of [5, 100]) {
      const { hit } = await hitAt(opened.page, x, i * 20 + 10, { timeoutMs });
      assert.doesNotMatch(JSON.stringify(hit ?? assert.fail(`nothing at ${i}`)), /hunter|42/, `at ${i}`);
    }
  }
});

test('hitAt gives nothing at all for a page that does not say, and nameOf is short', async (t) => {
  const opened = await openPage(t);
  if (!opened) return;
  opened.page.evaluate('for (const end = Date.now() + 1500; Date.now() < end;);', { timeoutMs }).catch(() => {});
  await assert.rejects(hitAt(opened.page, 1, 1, { timeoutMs: 300 }), failsWith('timeout'));

  assert.equal(nameOf({ tag: 'button', text: 'Send', selector: '#send' }), 'button "Send"');
  assert.equal(nameOf({ tag: 'div', text: '', selector: '#map' }), 'div (#map)');
  for (const selector of ['body', null]) assert.equal(nameOf({ tag: 'body', text: '', selector }), 'body');
});
