import { ToolError } from '../core/errors.js';
import type { Limits, PageSession } from './page-session.js';

/** What to call an element of the page. */
export interface ElementInfo {
  tag: string;
  /** What it says to whoever looks at it, cut if it is long. Never what was typed in it. */
  text: string;
  /** What finds it again, or null when nothing short does. */
  selector: string | null;
}

/** An element to find, by a CSS selector or by the words that it shows. */
export type Wanted = { selector: string } | { text: string };

/**
 * Whether an element takes text: "ready" if it does. "no-text" is for a control of another kind, "other" for what is
 * no control, and "unseen" for what may hold a field where cdphone cannot look, such as the page of another site.
 */
export type FieldState = 'ready' | 'read-only' | 'disabled' | 'no-text' | 'other' | 'unseen';

/**
 * What a finger touches, or null for nothing. A page may ignore the touch when it is disabled. "isZoomable" tells
 * whether the page is wider than the screen: Android then takes two quick taps for a zoom. "scrolled" is how far the
 * visible part of the page is in its document.
 */
export interface Touched {
  hit: ElementInfo | null;
  isDisabled: boolean;
  isZoomable: boolean;
  scrolled: [x: number, y: number];
}

/** Where to put a finger, in the visible part of the page, and what is there. */
export interface Place extends Touched { x: number; y: number; hit: ElementInfo; field: FieldState }

interface Problem {
  problem: 'invalid' | 'none' | 'several' | 'hidden' | 'moving' | 'outside' | 'covered';
  element?: ElementInfo;
  covering?: ElementInfo;
  found?: ElementInfo[];
  count?: number;
}

/** What the page keeps for itself of the time limit, to say what is wrong before nobody listens any more. */
const ANSWER_MS = 200;
export const LOOK = '"cdphone shot" shows the page as it is now.';
const MAY_BE_CLOSED = 'Something may have to be opened first, such as a menu.';

/** What a finger does in them is not told to the page around them, and nothing there can be looked at. */
const FRAMES = ['iframe', 'frame', 'fencedframe', 'object', 'embed'];
export const isFrame = ({ tag }: Pick<ElementInfo, 'tag'>) => FRAMES.includes(tag);

/**
 * What the page runs to look at its elements. The coordinates of a finger start from the visible part of the page, and
 * those of the elements from the whole window: a keyboard or a zoom makes the first one smaller, and moves it.
 */
const IN_PAGE = String.raw`
  /** How long something can be missing, hidden or covered before it is a problem: a menu takes a moment to open. */
  const PATIENCE_MS = 1000;
  const TEXT_LENGTH = 80;
  /** A text that is longer is that of a large part of the page, and names nothing. */
  const LONG_LENGTH = 20000;
  const LISTED = 5;
  const CONTROLS = 'a, button, input, select, textarea, label, summary, [contenteditable], [role=button], [role=link], '
    + '[role=tab], [role=menuitem], [role=option], [role=checkbox], [role=radio], [role=switch]';
  const UNREAD = ['head', 'title', 'script', 'style', 'noscript', 'template', 'select', 'textarea'];
  const BUTTONS = ['button', 'submit', 'reset', 'image'];
  /** What a finger on their label acts on, even when a style hides them to draw something else. */
  const LABELLED = ['checkbox', 'radio', 'file'];
  const TYPED = ['text', 'search', 'url', 'tel', 'email', 'password', 'number'];

  /** The limit is for a page that draws nothing any more. */
  const IMAGE_LIMIT_MS = 1000;
  /** Between two images, even what moves stays in place. */
  const nextImage = () => new Promise((resolve) => {
    requestAnimationFrame(resolve);
    setTimeout(resolve, IMAGE_LIMIT_MS);
  });
  const isFrame = (el) => ['${FRAMES.join("', '")}'].includes(el?.localName);
  const isInput = (el, types) => el.localName === 'input' && types.includes(el.type);
  const holdsText = (el) => (
    el.isContentEditable || (['input', 'textarea', 'select'].includes(el.localName) && !isInput(el, BUTTONS))
  );

  /** What holds an element on the screen, even through the shadow roots. */
  const parentOf = (el) => el.assignedSlot ?? el.parentElement ?? el.getRootNode().host;
  const isIn = (el, container) => {
    for (let node = el; node; node = parentOf(node)) if (node === container) return true;
    return false;
  };
  const controlOf = (el) => {
    for (let node = el; node; node = parentOf(node)) {
      if (node.matches(CONTROLS)) return node.isContentEditable ? editorOf(node) : node;
    }
    return el;
  };
  const editorOf = (el) => (el.parentElement?.isContentEditable ? editorOf(el.parentElement) : el);

  /** The document and all of its open shadow roots. */
  const rootsIn = (root) => [root, ...[...root.querySelectorAll('*')].flatMap(({ shadowRoot }) => (
    shadowRoot ? rootsIn(shadowRoot) : []
  ))];
  const areaOf = ({ width, height }) => width * height;
  /** The largest part of an element: a link on two lines has one on each, and its centre can be between them. */
  const partOf = (el) => (
    [...el.getClientRects()].filter((box) => areaOf(box) > 0).sort((a, b) => areaOf(b) - areaOf(a))[0]
  );
  /** Some elements have no size of their own, but what they hold does. */
  const boxOf = (el) => {
    let box = partOf(el);
    for (const inner of box ? [] : el.querySelectorAll('*')) if (box = partOf(inner)) break;
    return box;
  };
  /** Whether an element takes some room, or leaves it to what it holds. */
  const isDrawn = (el) => (
    getComputedStyle(el).display === 'contents'
      // Only the first one tells what is in a part of the page that is folded, but Chrome lacks it before version 105.
      || (el.checkVisibility ? el.checkVisibility() : el.getClientRects().length > 0)
  );
  const isVisible = (el) => getComputedStyle(el).visibility === 'visible';
  const isShown = (el) => isVisible(el) && isDrawn(el) && boxOf(el) !== undefined;

  const shorten = (text) => {
    const letters = [...text.replace(/\s+/g, ' ').trim()];
    return letters.length > TEXT_LENGTH ? letters.slice(0, TEXT_LENGTH - 3).join('') + '...' : letters.join('');
  };
  /**
   * The words that an element shows, without those of a list to choose from, nor what was typed in an editor. With
   * "isAll", those that are hidden too. "known" keeps the texts already read, for all that holds them.
   */
  const textOf = (el, isAll, known = new Map()) => {
    if (known.has(el)) return known.get(el);
    const given = el.localName === 'slot' ? el.assignedNodes() : [];
    const hasOwn = isAll || isVisible(el);
    const text = (given.length > 0 ? given : [...el.childNodes]).map((node) => {
      if (node.nodeType === Node.TEXT_NODE) return hasOwn ? node.data : '';
      if (node.nodeType !== Node.ELEMENT_NODE || UNREAD.includes(node.localName)) return '';
      if (!(isAll || isDrawn(node)) || (node.isContentEditable && !el.isContentEditable)) return '';
      const isInline = getComputedStyle(node).display === 'inline' && node.localName !== 'br';
      return isInline ? textOf(node, isAll, known) : ' ' + textOf(node, isAll, known) + ' ';
    }).join('');
    known.set(el, text);
    return text;
  };
  const readableText = (el) => (el.textContent.length > LONG_LENGTH ? '' : textOf(el, !isShown(el)));
  /** The name of an icon, if it has one. */
  const iconOf = (el) => (el.localName === 'svg' ? el : el.querySelector('svg'))?.querySelector('title')?.textContent;
  const wordsOf = (el) => {
    const [label, hint, name] = ['aria-label', 'placeholder', 'name'].map((key) => el.getAttribute(key));
    if (isInput(el, BUTTONS)) return el.value || el.alt || label || el.type;
    if (holdsText(el)) return (el.labels?.[0] && readableText(el.labels[0])) || label || hint || name || '';
    return readableText(el).trim() || label || el.alt || el.getAttribute('title') || iconOf(el) || '';
  };

  const findAll = (selector) => rootsIn(document).flatMap((root) => [...root.querySelectorAll(selector)]);
  const findFirst = (selector) => {
    const all = findAll(selector);
    return all.find(isShown) ?? all[0];
  };
  /** The shortest selector that is only for this element, starting from the closest thing that has a name. */
  const selectorOf = (el) => {
    const root = el.getRootNode();
    const isAlone = (selector) => root.querySelectorAll(selector).length === 1;
    const nameOf = (node) => [
      node.id && '#' + CSS.escape(node.id),
      ...['data-testid', 'name'].map((key) => (
        node.getAttribute(key) && node.localName + '[' + key + "='" + CSS.escape(node.getAttribute(key)) + "']"
      )),
    ].find((selector) => selector && isAlone(selector));
    const stepTo = (node) => {
      const alike = [...node.parentNode?.children ?? []].filter(({ localName }) => localName === node.localName);
      const place = alike.length > 1 ? ':nth-of-type(' + (alike.indexOf(node) + 1) + ')' : '';
      return CSS.escape(node.localName) + place;
    };
    const steps = [];
    for (let node = el; node; node = node.parentElement) {
      const name = nameOf(node);
      steps.unshift(name ?? stepTo(node));
      if (name !== undefined || isAlone(steps.join(' > '))) break;
    }
    const selector = steps.join(' > ');
    return findFirst(selector) === el ? selector : null;
  };
  const describe = (el) => ({ tag: el.localName, text: shorten(wordsOf(el)), selector: selectorOf(el) });

  /** What a word is made of. Some languages put nothing between theirs, so that any part of a text can be one. */
  const LETTER = '(?![\\p{scx=Hani}\\p{scx=Hira}\\p{scx=Kana}\\p{scx=Thai}\\p{scx=Laoo}\\p{scx=Khmr}\\p{scx=Mymr}])'
    + '[\\p{L}\\p{M}\\p{N}]';
  const EDGE = '(?:(?<!' + LETTER + ')|(?!' + LETTER + '))';
  /** Spaces depend on how the page is written, and capitals on its style. */
  const tidy = (text) => (text ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
  const pack = (text) => tidy(text).replace(/ /g, '');
  const titlesOf = (el) => [
    isInput(el, BUTTONS) ? el.value : el.getAttribute('placeholder'),
    el.localName === 'svg' ? iconOf(el) : '',
    ...['aria-label', 'alt', 'title'].map((key) => el.getAttribute(key)),
  ];
  const isControl = (el) => controlOf(el).matches(CONTROLS);
  /**
   * The elements that show these words, the controls first. "isExact" tells whether they show no others. With "isAll",
   * those that are hidden too.
   */
  const findWords = (text, isAll = false) => {
    const wanted = tidy(text);
    if (!wanted) return { found: [], isExact: false };
    const whole = new RegExp(EDGE + wanted.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&') + EDGE, 'u');
    const holds = (words) => whole.test(tidy(words));
    const packed = pack(text);
    const known = new Map();
    const isSeen = (el) => isAll || isShown(el);
    const innermost = (el) => {
      // The second one is quicker than the rest, and leaves out most of the page.
      if (UNREAD.includes(el.localName) || !pack(el.textContent).includes(packed)) return [];
      const inner = [...el.children].flatMap(innermost);
      if (inner.length > 0 || !isSeen(el)) return inner;
      // Alone too: often, only the style of the page keeps a label apart from the number that follows it.
      const own = [...el.childNodes].filter(({ nodeType }) => nodeType === Node.TEXT_NODE).map(({ data }) => data);
      return [textOf(el, isAll, known), ...own].some(holds) ? [el] : [];
    };
    const all = rootsIn(document).flatMap((root) => [
      ...[...root.children].flatMap(innermost),
      ...[...root.querySelectorAll('input, textarea, svg, [aria-label], [alt], [title]')].filter((el) => (
        titlesOf(el).some(holds) && isSeen(el)
      )),
    ]);
    const exact = all.filter((el) => (
      [textOf(el, isAll, known), ...titlesOf(el)].some((words) => tidy(words) === wanted)
    ));
    const isExact = exact.length > 0;
    const best = new Set(isExact ? exact : all);
    // A button and the icon in it, or a field and its label, are one thing to touch.
    const outer = new Set();
    for (const el of best) for (let node = parentOf(el); node; node = parentOf(node)) outer.add(node);
    const apart = [...best].filter((el) => !outer.has(el) && !(el.control && best.has(el.control)));
    const controls = apart.filter((el, i) => (
      isControl(el) && apart.findIndex((other) => controlOf(other) === controlOf(el)) === i
    ));
    // The title of a page often has the words of its button.
    const isClear = isExact && controls.length === 1;
    return { found: isClear ? controls : [...controls, ...apart.filter((el) => !isControl(el))], isExact };
  };

  const elementAt = (x, y) => {
    let el = document.elementFromPoint(x, y);
    while (el?.shadowRoot) {
      const { shadowRoot } = el;
      const inner = shadowRoot.elementsFromPoint(x, y).find((other) => shadowRoot.contains(other));
      if (!inner) break;
      el = inner;
    }
    return el;
  };
  /** Whether a finger on the second element touches the first one, as a finger on its label does. */
  const isTouchedBy = (el, hit) => (
    isIn(hit, el)
      // A link in a label does something else.
      || [...el.labels ?? []].includes(controlOf(hit))
      // Some words are only there for those who cannot see the icon of their button.
      || (isControl(el) && controlOf(hit) === controlOf(el))
  );
  const isPassedThrough = (el) => getComputedStyle(el).pointerEvents === 'none';
  /**
   * Whether an element has nothing at this point for a finger to touch, whatever is there instead: it is in a part of
   * the page that is folded, or in a menu that is closed, which often stays in its place, transparent.
   */
  const isClosed = async (el, x, y) => {
    const drawn = [el, ...el.querySelectorAll('*')].find(partOf);
    if (isPassedThrough(drawn) && drawn.checkVisibility?.({ checkOpacity: true }) === false) return true;
    // Only the browser knows what cuts an element off: some styles let it out of what holds it.
    const { left, top, right, bottom } = await new Promise((resolve) => {
      const observer = new IntersectionObserver(([{ intersectionRect }]) => {
        observer.disconnect();
        resolve(intersectionRect);
      }, { rootMargin: '10000px' });
      observer.observe(drawn);
      setTimeout(resolve, IMAGE_LIMIT_MS, {});
    });
    return x < left || y < top || x >= right || y >= bottom;
  };
  const isZoomable = () => (
    document.documentElement.scrollWidth > Math.ceil(visualViewport.width * visualViewport.scale)
  );
  const view = () => ({ isZoomable: isZoomable(), scrolled: [visualViewport.pageLeft, visualViewport.pageTop] });
  /** What a finger has to touch, for the code that looks at it then: "el" if it was asked for, or else "hit". */
  let aim;
  const touchedOn = (el) => {
    const control = controlOf(el);
    const target = (control.localName === 'label' && control.control) || control;
    const isDisabled = target.matches(':disabled, [aria-disabled=true]');
    return { hit: describe(control), isDisabled, ...view() };
  };
  /** The element under a finger. */
  const elementUnder = (x, y) => elementAt(x + visualViewport.offsetLeft, y + visualViewport.offsetTop);
  const hitAt = (x, y) => {
    const { width, height } = visualViewport;
    const el = elementUnder(x, y);
    const touched = el ? touchedOn(el)
      : { hit: null, isDisabled: false, ...view(), visible: [width, height].map(Math.round) };
    aim = { hit: el, name: touched.hit };
    return touched;
  };

  const fieldState = (el) => {
    if (isFrame(el) || el.editContext) return 'unseen';
    if (el.isContentEditable || el.localName === 'textarea' || isInput(el, TYPED)) {
      if (el.matches(':disabled')) return 'disabled';
      return el.readOnly ? 'read-only' : 'ready';
    }
    if (el.matches('a[href], button, input, select, summary, canvas, video, audio')) return 'no-text';
    return el.localName.includes('-') && !el.shadowRoot ? 'unseen' : 'other';
  };

  /** Waits until an element no longer moves, and scrolls to it if a finger could not reach it. */
  const settle = async (el, end) => {
    let last = [];
    let isScrolled = false;
    for (let images = 0; ; images++) {
      const shown = [el, ...isInput(el, LABELLED) ? el.labels : []].find(isShown);
      if (!shown) return { problem: 'hidden', element: describe(el) };
      const { offsetLeft, offsetTop, width, height } = visualViewport;
      const box = boxOf(shown);
      const [x, y] = [box.x + box.width / 2 - offsetLeft, box.y + box.height / 2 - offsetTop];
      const place = [x, y, offsetLeft, offsetTop, width, height];
      if (place.some((value, i) => value !== last[i])) images = 0;
      last = place;
      if (images >= 2) {
        const isInside = x >= 0 && y >= 0 && x < width && y < height;
        const point = [x + offsetLeft, y + offsetTop];
        const hit = isInside && elementAt(...point);
        const isTouched = hit && isTouchedBy(el, hit);
        const isHidden = hit && !isTouched && await isClosed(shown, ...point);
        if (isTouched || (hit && !isHidden && isPassedThrough(el) && isIn(el, hit))) {
          const touched = touchedOn(hit);
          aim = { el, hit, name: touched.hit };
          return { x, y, ...touched, field: fieldState(el) };
        }
        if (isScrolled) {
          const element = describe(el);
          if (!hit) return { problem: 'outside', element };
          return isHidden ? { problem: 'hidden', element } : { problem: 'covered', element, covering: describe(hit) };
        }
        shown.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        isScrolled = true;
        images = 0;
      }
      if (performance.now() > end) return { problem: 'moving', element: describe(el) };
      await nextImage();
    }
  };
  const look = (selector, text, isOver) => {
    if (selector !== undefined) {
      let el;
      try {
        el = findFirst(selector);
      } catch (e) {
        if (e.name !== 'SyntaxError') throw e;
        return { problem: 'invalid' };
      }
      return el ? { el } : { problem: 'none' };
    }
    const { found, isExact } = findWords(text);
    const { length: count } = found;
    if (count > 1) return { problem: 'several', found: found.slice(0, LISTED).map(describe), count };
    // What shows more than these words may only be there before the right one.
    if (count === 1 && (isExact || isOver)) return { el: found[0] };
    const [hidden] = isOver ? findWords(text, true).found : [];
    return hidden ? { problem: 'hidden', element: describe(hidden) } : { problem: 'none' };
  };
  const locate = async ({ selector, text }, limitMs) => {
    const start = performance.now();
    for (;;) {
      const isOver = performance.now() >= start + Math.min(PATIENCE_MS, limitMs / 2);
      const { el, ...problem } = look(selector, text, isOver);
      const answer = el ? await settle(el, start + limitMs) : problem;
      if (!answer.problem || answer.problem === 'invalid' || isOver) return answer;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
`;

/** Runs code that can use these functions in the page, and gives what it returns. */
export async function askElements<T>(page: PageSession, code: string, step: string, limits: Limits): Promise<T> {
  const answer = await page.ask<T>(`(async () => { ${IN_PAGE} ${code} })()`, step, limits);
  if (answer !== undefined) return answer;
  throw new ToolError('page_exception', `${step} failed: this page has no elements that cdphone can look at`, {
    hint: 'Open a web page. An image or a PDF is not one.',
  });
}

/**
 * Finds an element, brings it in view and waits until it stays in place. Rejects when a finger cannot touch it. With
 * "before", runs this code first, which can read later in "aim" what there is to touch.
 */
export async function locate(
  page: PageSession,
  wanted: Wanted,
  { timeoutMs, signal }: Limits,
  before = '',
): Promise<Place> {
  const limitMs = Math.max(1, timeoutMs - ANSWER_MS);
  const code = `${before} return locate(${JSON.stringify(wanted)}, ${limitMs});`;
  const answer = await askElements<Place | Problem>(page, code, 'Finding the element', { timeoutMs, signal });
  if ('problem' in answer) throw explain(wanted, answer);
  return answer;
}

/** The element under a finger, or null with the size of what can be seen of the page. With "before" as above. */
export function hitAt(
  page: PageSession,
  x: number,
  y: number,
  limits: Limits,
  before = '',
): Promise<Touched & ({ hit: ElementInfo } | { hit: null; visible: [width: number, height: number] })> {
  return askElements(page, `${before} return hitAt(${x}, ${y});`, 'Looking under the finger', limits);
}

/** The name of an element in a sentence, such as: button "Send". */
export function nameOf({ tag, text, selector }: ElementInfo): string {
  if (text) return `${tag} "${text}"`;
  return selector === null || selector === tag ? tag : `${tag} (${selector})`;
}

function explain(wanted: Wanted, { problem, element, covering, found = [], count = 0 }: Problem): ToolError {
  const sought = 'text' in wanted ? wanted.text : wanted.selector;
  const name = element ? nameOf(element) : '';
  const refusal = (message: string, hint: string, details?: object) => (
    new ToolError('bad_usage', message, { hint, details, retryable: problem !== 'invalid' })
  );
  switch (problem) {
    case 'invalid':
      return refusal(`"${sought}" is not a CSS selector`, 'Write it as in a style sheet, such as "#send" or "form a". '
        + 'The shell can also have changed it.');
    case 'none':
      return refusal(
        `Nothing in the page ${'text' in wanted ? 'shows the words' : 'matches'} "${sought}"`,
        `${LOOK} What is inside a frame can only be touched by its coordinates.`,
      );
    case 'several': {
      const list = found.map((info) => nameOf(info) + (info.text && info.selector ? ` (${info.selector})` : ''));
      const known = found.find(({ selector }) => selector)?.selector;
      return refusal(
        `${count} elements show the words "${sought}": ${list.join(', ')}${count > found.length ? '...' : ''}`,
        `Choose one of them ${known ? `with --selector "${known}"` : 'by its coordinates'}.`,
        { found },
      );
    }
    case 'hidden':
      return refusal(`${name} is in the page, but is not shown`, `${MAY_BE_CLOSED} ${LOOK}`, { element });
    case 'outside':
      return refusal(`${name} is out of the screen, and the page does not scroll to it`, `${MAY_BE_CLOSED} ${LOOK}`, {
        element,
      });
    case 'covered':
      return refusal(
        `${name} is covered by ${nameOf(covering!)}`,
        `Close what covers it, or wait until it is gone. ${LOOK}`,
        { element, covering },
      );
    case 'moving':
      return new ToolError('timeout', `${name} does not stop moving`, {
        hint: 'Touch it by its coordinates, which waits for nothing. Or allow more time with --timeout.',
        details: { element },
      });
  }
}
