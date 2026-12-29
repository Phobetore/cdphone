/** The keys of Android, which act on the phone and not on the page. */
export const ANDROID_KEYS = ['back', 'home-screen', 'recents'] as const;

export type AndroidKey = typeof ANDROID_KEYS[number];

/** How many times one command can press a key of Android: all of them go to adb at once. */
export const MAX_ANDROID_TIMES = 100;

type Modifier = keyof typeof MODIFIERS;

/** A key as a page sees it. */
interface Key {
  key: string;
  /** Its place on the keyboard. Empty for a character that has none on every keyboard. */
  code: string;
  keyCode: number;
  /** What it writes, if anything. */
  text?: string;
}

export interface KeyStroke extends Key { modifiers: Modifier[] }

/** What the DevTools Protocol takes for one move of a key. */
interface KeyEvent {
  type: 'keyDown' | 'rawKeyDown' | 'keyUp';
  key: string;
  code: string;
  windowsVirtualKeyCode: number;
  modifiers: number;
  text?: string;
  commands?: string[];
}

const KEYS: Record<string, Key> = {
  enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  up: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  down: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  left: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  right: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  home: { key: 'Home', code: 'Home', keyCode: 36 },
  end: { key: 'End', code: 'End', keyCode: 35 },
  pageup: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
};

const MODIFIERS = {
  alt: { bit: 1, key: 'Alt', code: 'AltLeft', keyCode: 18 },
  ctrl: { bit: 2, key: 'Control', code: 'ControlLeft', keyCode: 17 },
  meta: { bit: 4, key: 'Meta', code: 'MetaLeft', keyCode: 91 },
  shift: { bit: 8, key: 'Shift', code: 'ShiftLeft', keyCode: 16 },
};

const OTHER_NAMES: Record<string, string> = {
  return: 'enter', esc: 'escape', del: 'delete', arrowup: 'up', arrowdown: 'down', arrowleft: 'left',
  arrowright: 'right', pgup: 'pageup', pgdn: 'pagedown', pgdown: 'pagedown',
  control: 'ctrl', cmd: 'meta', command: 'meta', option: 'alt',
};

export const KEY_NAMES = Object.keys(KEYS);

export function isAndroidKey(name: string): name is AndroidKey {
  return (ANDROID_KEYS as readonly string[]).includes(name);
}

/** The key that this name stands for, such as "enter", "a" or "ctrl+shift+left", if any. */
export function parseKey(name: string): KeyStroke | undefined {
  // The plus sign is a key too.
  const parts = name.split(/\+(?=.)/u);
  const last = parts.pop()!;
  const modifiers = parts.map(usualName);
  if (!modifiers.every((part): part is Modifier => Object.hasOwn(MODIFIERS, part))) return undefined;
  const usual = usualName(last);
  const key = Object.hasOwn(KEYS, usual) ? KEYS[usual] : keyOfCharacter(last, modifiers);
  if (!key) return undefined;
  const { text, ...silent } = key;
  const isSilent = text === undefined || modifiers.some((modifier) => modifier !== 'shift');
  return { ...silent, ...(!isSilent && { text }), modifiers };
}

/** What to send to press this key, then release it. The second half undoes the first one, in the opposite order. */
export function keyEvents({ modifiers, text, ...stroke }: KeyStroke): KeyEvent[] {
  let held = 0;
  const event = (type: KeyEvent['type'], { key, code, keyCode }: Key): KeyEvent => (
    { type, key, code, windowsVirtualKeyCode: keyCode, modifiers: held }
  );
  const pressed = modifiers.map((name) => {
    held |= MODIFIERS[name].bit;
    return event('rawKeyDown', MODIFIERS[name]);
  });
  const down = event(text === undefined ? 'rawKeyDown' : 'keyDown', stroke);
  if (text !== undefined) down.text = text;
  // Without it, the browser of a Mac would leave this one to the menus of its window.
  if (stroke.key === 'a' && held === MODIFIERS.ctrl.bit) down.commands = ['selectAll'];
  const up = event('keyUp', stroke);
  const released = modifiers.toReversed().map((name) => {
    held &= ~MODIFIERS[name].bit;
    return event('keyUp', MODIFIERS[name]);
  });
  return [...pressed, down, up, ...released];
}

function usualName(name: string): string {
  const word = name.toLowerCase();
  return Object.hasOwn(OTHER_NAMES, word) ? OTHER_NAMES[word]! : word;
}

function keyOfCharacter(text: string, modifiers: Modifier[]): Key | undefined {
  if ([...text].length !== 1) return undefined;
  const capital = text.toUpperCase();
  if (/^[A-Z]$/.test(capital)) {
    const isCapital = modifiers.length === 0 ? text === capital : modifiers.includes('shift');
    const letter = isCapital ? capital : text.toLowerCase();
    return { key: letter, code: `Key${capital}`, keyCode: capital.charCodeAt(0), text: letter };
  }
  const isDigit = /^\d$/.test(text);
  return { key: text, code: isDigit ? `Digit${text}` : '', keyCode: isDigit ? text.charCodeAt(0) : 0, text };
}
