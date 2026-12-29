import type { RawData, WebSocket } from 'ws';

/** How much of what one side says can wait for the other side to take it. A single message can be larger. */
const WAITING_LIMIT = 4 * 1024 * 1024;
/** What a message that waits takes in memory, besides its content. */
const MESSAGE_COST = 512;
/** How long a client can take nothing before something else has to be done for it. It may be paused in a debugger. */
const STALL_MS = 1000;

interface StallOptions {
  /** Called when this side has been held back for a while. */
  onStall?(): void;
  /** Called when it no longer is. */
  onEnd?(): void;
}

/**
 * Stops reading one side while too much of what it has said waits for the other one, which may have stopped reading.
 * All of it would otherwise pile up in the memory that every target shares. To be called with each message, it gives
 * what to call once the message has left.
 */
export function holdBack(
  sender: WebSocket,
  { onStall, onEnd = () => {} }: StallOptions = {},
): (message: RawData) => () => void {
  let waiting = 0;
  let timer: NodeJS.Timeout | undefined;
  let isStalled = false;
  const stall = () => {
    isStalled = true;
    onStall?.();
  };
  return (message) => {
    const cost = (message as Buffer).length + MESSAGE_COST;
    waiting += cost;
    if (waiting > WAITING_LIMIT) {
      sender.pause();
      if (onStall && !isStalled) timer ??= setTimeout(stall, STALL_MS);
    }
    return () => {
      waiting -= cost;
      if (waiting > WAITING_LIMIT) return;
      sender.resume();
      clearTimeout(timer);
      timer = undefined;
      if (isStalled) onEnd();
      isStalled = false;
    };
  };
}
