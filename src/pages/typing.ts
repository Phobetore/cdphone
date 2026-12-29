import { Budget } from '../core/budget.js';
import { ToolError, toToolError } from '../core/errors.js';
import { lengthOf } from '../core/text.js';
import { askElements, locate, nameOf, type ElementInfo, type FieldState } from './elements.js';
import { parseKey, type KeyStroke } from './keys.js';
import type { Limits, PageSession } from './page-session.js';

interface Typing {
  text: string;
  /** The selector of a field to touch first, as a finger does. By default, the text goes where the focus is. */
  into?: string;
  /** Whether the text takes the place of what the field holds. */
  clears?: boolean;
}

export interface Typed {
  /** What has taken the text. */
  field: ElementInfo;
  /** How many characters of the text it holds. */
  length: number;
  /** What to tell the user besides. */
  note?: string;
}

/** The field that has the focus, once it is ready for a text. */
interface Preparation { state: FieldState | 'none'; field: ElementInfo; isEmpty: boolean }

/** What a field has done with a text, or with the key that empties it. */
interface Outcome {
  isTaken: boolean;
  /** What it holds of the text. An editor that has changed at all is thought to hold everything. */
  kept: string;
  isEmpty: boolean;
  /** Whether the page has changed what the browser had written. */
  isChanged?: boolean;
  /** Whether it holds again what the text had to replace, and not only the text laid out in the same way. */
  isBack?: boolean;
  /** How many characters it can hold, once it is full. */
  limit?: number;
}

/** How long the focus can take to come after a touch: where the page can be zoomed, a second tap is waited for. */
const FOCUS_LIMIT_MS = 3000;
const CHECK_LIMIT_MS = 2000;
const SELECT_ALL = parseKey('ctrl+a') as KeyStroke;
const BACKSPACE = parseKey('backspace') as KeyStroke;
const HOW_TO_FOCUS = 'Touch a field first, with "cdphone touch", or give its selector with --into <selector>.';

const IN_PAGE = String.raw`
  /** What has the focus, even inside a shadow root or a frame of the same site. */
  const focused = () => {
    let el = document.activeElement;
    for (let inner = el; inner; inner = (inner.shadowRoot ?? inner.contentDocument)?.activeElement) el = inner;
    return el && (el.isContentEditable || !['html', 'body'].includes(el.localName)) ? el : null;
  };
  const watchFocus = (selector) => {
    const touched = { el: findFirst(selector), before: focused(), hasMoved: false };
    addEventListener('focusin', () => { touched.hasMoved = true; }, { capture: true, once: true });
    globalThis.__cdphoneTouched = touched;
  };
  /** Whether the touch leads to a field, which can be another one: some elements only stand for a field, or open it. */
  const awaitFocus = async (limitMs) => {
    const { el, before } = globalThis.__cdphoneTouched ?? {};
    for (const end = performance.now() + limitMs; performance.now() < end; await nextImage()) {
      const field = focused();
      if (!field || ['no-text', 'other'].includes(fieldState(field))) continue;
      const hasMoved = globalThis.__cdphoneTouched?.hasMoved || field !== before;
      if (hasMoved || isIn(field, el) || el.control === field) return true;
    }
    return false;
  };
  /** How long the page can take to write a text itself, once it has kept the browser from doing it. */
  const OWN_WRITING_MS = 500;
  const contentOf = (el) => (el.isContentEditable ? el.innerHTML : el.value);
  const isBlank = (el) => {
    if (el.isContentEditable) return !el.textContent && !el.querySelector('img');
    // The value of a number that makes no sense is empty too.
    return el.value === '' && !el.validity.badInput;
  };
  /** Selects what a text has to replace, or puts the cursor where it goes, and begins to note what the field gets. */
  const prepare = (clears, goesToEnd, hasText) => {
    // Those of a command that was interrupted.
    globalThis.__cdphoneTyping?.stop();
    const el = focused();
    if (!el) return { state: 'none' };
    const [state, field] = [fieldState(el), describe(el)];
    if (state !== 'ready') return { state, field };
    const isEmpty = isBlank(el);
    if (isEmpty && !hasText) return { state, field, isEmpty };
    const typing = { el, before: contentOf(el), events: [] };
    const selection = el.ownerDocument.getSelection();
    if (clears && el.isContentEditable) selection.selectAllChildren(el);
    else if (clears) el.select();
    else if (goesToEnd) selection.modify('move', 'forward', 'documentboundary');
    const { defaultView: view } = el.ownerDocument;
    const note = (event) => {
      // Before the page can change it.
      if (event.type === 'input' && event.isTrusted) typing.written ??= contentOf(el);
      typing.events.push(event);
    };
    for (const type of ['beforeinput', 'input']) view.addEventListener(type, note, true);
    typing.stop = () => {
      for (const type of ['beforeinput', 'input']) view.removeEventListener(type, note, true);
      delete globalThis.__cdphoneTyping;
    };
    globalThis.__cdphoneTyping = typing;
    return { state, field, isEmpty };
  };
  /** The characters of a text that a field has gained, in the same order. The page can have added others to them. */
  const gained = (text, before, now) => {
    const shortest = Math.min(before.length, now.length);
    let start = 0;
    while (start < shortest && before[start] === now[start]) start++;
    let end = 0;
    while (end < shortest - start && before[before.length - 1 - end] === now[now.length - 1 - end]) end++;
    const added = now.slice(start, now.length - end).toLowerCase();
    let next = 0;
    return [...text].filter((character) => {
      const place = added.indexOf(character.toLowerCase(), next);
      if (place >= 0) next = place + character.length;
      return place >= 0;
    }).join('');
  };
  /** What stays the same in a text that a page lays out, such as a card number or a name in capitals. */
  const bareOf = (text) => text.toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{So}]/gu, '');
  /** What the field has done of the text, or without any, of the key that empties it. */
  const check = async (text, clears) => {
    // Nothing is left of it when the text has led to another page.
    if (!globalThis.__cdphoneTyping) return { isTaken: true, kept: text, isEmpty: !text };
    const { el, before, events, written, stop } = globalThis.__cdphoneTyping;
    const isRefused = events.some(({ defaultPrevented }) => defaultPrevented);
    const end = performance.now() + OWN_WRITING_MS;
    while (isRefused && contentOf(el) === before && performance.now() < end) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    stop();
    const now = contentOf(el);
    const isEmpty = isBlank(el);
    if (!text) return { isTaken: isEmpty || now !== before, kept: '', isEmpty };
    const isChanged = now !== written;
    const isSame = clears && bareOf(el.isContentEditable ? el.textContent : now) === bareOf(text);
    const isBack = isChanged && now === before && !isSame;
    if (el.isContentEditable) {
      const isTaken = isRefused || events.some(({ type }) => type === 'input') || now !== before;
      return { isTaken, kept: isBack ? '' : text, isEmpty };
    }
    // A new line in a long text comes without any data.
    const typed = events.filter(({ type, isTrusted }) => type === 'input' && isTrusted)
      .map(({ data }) => data ?? '\n').join('');
    const kept = !isChanged ? typed : gained(text, clears ? '' : before, now);
    const isFull = el.maxLength >= 0 && el.value.length >= el.maxLength;
    return {
      isTaken: typed !== '' || (isBack ? kept === text : kept !== ''), kept, isEmpty, isBack,
      ...(typed && isChanged ? { isChanged } : isFull && { limit: el.maxLength }),
    };
  };
`;

/** Writes a text in a field. Rejects when no field takes it, so that it is never lost without a word. */
export async function typeText(
  page: PageSession,
  { text, into, clears = false }: Typing,
  { timeoutMs, signal }: Limits,
): Promise<Typed> {
  const budget = new Budget('Typing the text', timeoutMs, { signal });
  const limits = (limitMs = Infinity) => ({ timeoutMs: Math.min(limitMs, budget.left), signal });
  const ask = <T>(call: string, within = limits()) => (
    askElements<T>(page, `${IN_PAGE} return ${call};`, 'Looking at the field', within)
  );

  if (into !== undefined) {
    const { x, y, hit, field } = await locate(page, { selector: into }, limits());
    if (field !== 'ready' && field !== 'other' && field !== 'unseen') throw refusalOf(field, hit, false);
    await ask(`(watchFocus(${JSON.stringify(into)}), true)`);
    await page.touch({ kind: 'tap', x, y }, limits());
    if (!await ask<boolean>(`awaitFocus(${Math.min(FOCUS_LIMIT_MS, budget.left / 2)})`)) {
      throw new ToolError('bad_usage', `Touching ${nameOf(hit)} did not put the cursor in a field`, {
        hint: 'Check that the selector given to --into leads to the field itself. "cdphone shot" shows the page as it '
          + 'is now.',
      });
    }
  }

  const { state, field, isEmpty } = await ask<Preparation>(`prepare(${clears}, ${into !== undefined}, ${text !== ''})`);
  if (state !== 'ready' && state !== 'unseen') throw refusalOf(state, field, true);
  const isUnseen = state === 'unseen';
  if (isUnseen && clears) await page.press(SELECT_ALL, 1, limits());
  if (text) await page.insertText(text, limits());
  else if (isUnseen || !isEmpty) await page.press(BACKSPACE, 1, limits());

  const name = nameOf(field);
  const lines = text.replace(/\r\n?/g, '\n');
  // A field on one line leaves out the end of the last one, and puts a space in place of the others.
  const expected = field.tag === 'input' ? lines.replace(/\n+$/, '').replaceAll('\n', ' ') : lines;
  const total = lengthOf(expected);
  if (isUnseen) {
    return {
      field,
      length: total,
      note: `The focus is in ${name}, where cdphone cannot look: check that a field has taken the text.`,
    };
  }
  if (!text && isEmpty) return { field, length: 0 };
  let outcome: Outcome;
  try {
    outcome = await ask<Outcome>(`check(${JSON.stringify(expected)}, ${clears})`, limits(CHECK_LIMIT_MS));
  } catch (e) {
    if (toToolError(e).code !== 'timeout') throw e;
    return { field, length: total, note: `The page is busy: check what ${name} holds now.` };
  }
  if (text) return { field, ...conclude(name, total, outcome, isEmpty) };
  if (!outcome.isTaken) {
    throw new ToolError('bad_usage', `${name} still holds its text`, { hint: 'The page has refused to empty it.' });
  }
  return { field, length: 0, ...(!outcome.isEmpty && { note: `The page has put something else in ${name}.` }) };
}

/** What to say of a text of this many characters, once it was sent to a field, which was empty before or not. */
function conclude(name: string, total: number, outcome: Outcome, wasEmpty: boolean): Omit<Typed, 'field'> {
  const { isTaken, kept, isEmpty, isChanged, isBack, limit } = outcome;
  if (!isTaken || total === 0) {
    const loss = isEmpty && !wasEmpty ? ', and is empty now' : '';
    let hint = 'It may only accept some characters, such as digits. Or the page has refused them.';
    if (limit !== undefined) hint = `It holds ${limit} characters at most, and is full. Add --clear to replace them.`;
    if (total === 0) hint = 'It only has one line. "cdphone key enter" presses the key.';
    throw new ToolError('bad_usage', `${name} did not take the text${loss}`, { hint });
  }
  const length = lengthOf(kept);
  if (length === 0) {
    return { length, note: `${name} did not keep the text: the page may have refused it, or used it already.` };
  }
  if (isBack) return { length, note: `${name} holds the same as before: the page may have refused the text.` };
  if (length >= total) return { length };
  const reason = isChanged ? ', as the page has changed the text' : limit === undefined ? ''
    : `, as it holds ${limit} at most`;
  return { length, note: `${name} only took ${length} of the ${total} characters${reason}.` };
}

/** What to say of a field that takes no text, or of what has the focus in place of a field. */
function refusalOf(state: FieldState | 'none', field: ElementInfo, isFocused: boolean): ToolError {
  if (state === 'none') return new ToolError('bad_usage', 'No field has the focus', { hint: HOW_TO_FOCUS });
  const name = nameOf(field);
  if (state === 'read-only' || state === 'disabled') {
    return new ToolError('bad_usage', `${name} is ${state}`, {
      hint: 'Choose another field, or do first what makes the page unlock this one.',
    });
  }
  return new ToolError('bad_usage', `${name} ${isFocused ? 'has the focus, and takes no text' : 'takes no text'}`, {
    hint: isFocused ? `${HOW_TO_FOCUS} "cdphone key" presses a key without any field.`
      : 'Give the selector of a field where a keyboard can write. "cdphone eval" can change the other ones.',
  });
}
