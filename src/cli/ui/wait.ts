import type { Style } from './style.js';
import { cutMiddle, onOneLine } from './text.js';

/** A line that says what is going on, on a terminal that can erase it. */
export interface Wait {
  /** Only shows it when it lasts. */
  start(what: string): void;
  /** To be called before anything else is written. */
  stop(): void;
}

const DELAY_MS = 300;
const FRAME_MS = 80;
/** How long before the time is told. */
const LONG_MS = 2000;
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'] as const;
/** That of a program that Windows ends on Ctrl+C. */
const CONTROL_C_EXIT = 0xc000013a | 0;

const HIDE_CURSOR = '\u001b[?25l';
const SHOW_CURSOR = '\u001b[?25h';
const ERASE_TO_END = '\u001b[K';

export function createWait(write: (text: string) => void, style: () => Style): Wait {
  let timer: NodeJS.Timeout | undefined;
  let isShown = false;
  let what = '';
  let startedAt = 0;

  const draw = () => {
    const { columns, cyan, dim, signs: { frames, cut } } = style();
    const elapsedMs = Date.now() - startedAt;
    const frame = frames[Math.floor(elapsedMs / FRAME_MS) % frames.length]!;
    const time = elapsedMs < LONG_MS ? '' : `  ${Math.floor(elapsedMs / 1000)} s`;
    const text = cutMiddle(what, columns - 2 - time.length, cut);
    write(`\r${cyan(frame)} ${text}${dim(time)}${ERASE_TO_END}`);
  };
  const show = () => {
    isShown = true;
    // From here on, whatever ends this process has to give the cursor back.
    for (const signal of SIGNALS) process.on(signal, interrupt);
    process.on('exit', stop);
    write(HIDE_CURSOR);
    draw();
    timer = setInterval(draw, FRAME_MS);
  };
  const stop = () => {
    // Both kinds of timers end this way.
    clearTimeout(timer);
    if (!isShown) return;
    isShown = false;
    write(`\r${ERASE_TO_END}${SHOW_CURSOR}`);
    for (const signal of SIGNALS) process.off(signal, interrupt);
    process.off('exit', stop);
  };
  /** Ends this process as if it had not caught the signal, once the line is erased. */
  const interrupt = (signal: NodeJS.Signals) => {
    stop();
    if (process.platform === 'win32') process.exit(CONTROL_C_EXIT);
    process.kill(process.pid, signal);
  };
  return {
    start: (next) => {
      what = onOneLine(next);
      startedAt = Date.now();
      if (isShown) return draw();
      clearTimeout(timer);
      timer = setTimeout(show, DELAY_MS);
    },
    stop,
  };
}
