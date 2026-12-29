import type { WebSocket } from 'ws';
import { CREATE, TargetMessages, type Ask, type Params, type TargetMessage } from './target-messages.js';

const AUTO_ATTACH = 'Target.setAutoAttach';
const RESUME = 'Runtime.runIfWaitingForDebugger';

interface Attached {
  targetId: string;
  /** Whether it waits for a client before it runs anything. */
  isWaiting: boolean;
  /**
   * Whether it is a window that a page has opened. Chrome holds this page back until someone lets the window go, even
   * when the client has asked that nothing waits for it, and is told that nothing does.
   */
  isWindow: boolean;
  /** Whether it is known by now if this client has made it. */
  isSure: boolean;
}

/** Which client of a port has made each target, itself or from another one that it had made. */
export class Makers {
  readonly #makers = new Map<string, Attachments>();
  /** The pages opened by HTTP, whose client is not known. */
  readonly #byRequest = new Set<string>();
  /** How many targets were asked for, and have no id yet. */
  #expected = 0;
  /** What waits for these ids. */
  #undecided: (() => void)[] = [];

  of(targetId: string | undefined): Attachments | undefined {
    return targetId === undefined ? undefined : this.#makers.get(targetId);
  }

  set(targetId: string, maker: Attachments): void {
    this.#makers.set(targetId, maker);
  }

  noteRequested(targetId: string): void {
    this.#byRequest.add(targetId);
  }

  isRequested(targetId: string): boolean {
    return this.#byRequest.has(targetId);
  }

  expect(): void {
    this.#expected++;
  }

  /** To be called once this many of them have an id, or will have none. */
  settle(count: number): void {
    this.#expected -= count;
    if (this.#expected > 0) return;
    for (const decide of this.#undecided.splice(0)) decide();
  }

  /** The browser tells of a new target before it gives its id to whoever has asked for it. */
  whenKnown(decide: () => void): void {
    if (this.#expected > 0) this.#undecided.push(decide);
    else decide();
  }

  forget(maker: Attachments): void {
    for (const [targetId, known] of this.#makers) if (known === maker) this.#makers.delete(targetId);
  }
}

/**
 * The targets that one client is attached to. A library such as Playwright asks to be attached to each new one, which
 * then waits for it before it runs anything. When a page opens a window, this page waits too, and would do so for good
 * if the client was paused in a debugger, or killed. So only what a client has made waits for it, while it is there.
 */
export class Attachments {
  /** By session. */
  readonly #attached = new Map<string, Attached>();
  /** What the client has last asked about the targets to come, by session. */
  readonly #asked = new Map<string | undefined, Params>();
  /** How many targets it has asked for, and have no id yet. */
  #expected = 0;
  /** Whether the client is gone. No target is its own any more, not even one whose id is still to come. */
  #hasLeft = false;
  readonly isOnBrowser: boolean;
  /** Whether it is connected to a page that was opened for it. */
  readonly #isOnOwnPage: boolean;

  /** "path" is that of its connection, to the browser itself or to a page. */
  constructor(private readonly makers: Makers, private readonly ask: Ask, path: string) {
    const [, pageId] = /^\/devtools\/page\/([^/?]+)/.exec(path) ?? [];
    this.isOnBrowser = pageId === undefined;
    this.#isOnOwnPage = pageId !== undefined && makers.isRequested(pageId);
  }

  /** Whether the targets that it makes wait for it. */
  get isHolding(): boolean {
    return this.#asked.get(undefined)?.waitForDebuggerOnStart === true;
  }

  /** Notes what the client asks. Gives what to ask in its place, if this is something else. */
  noteRequest(message: TargetMessage): object | undefined {
    const { method, sessionId, params = {} } = message;
    const attached = sessionId === undefined ? undefined : this.#attached.get(sessionId);
    if (method === CREATE) {
      this.#expected++;
      this.makers.expect();
    } else if (method === RESUME && attached) {
      attached.isWaiting = false;
    } else if (method === AUTO_ATTACH) {
      this.#asked.set(sessionId, params);
      // What comes from the browser is let go one by one: the client can have made it.
      const isAllowed = this.#isOwn(sessionId) || (attached ? !attached.isSure : this.isOnBrowser);
      if (params.waitForDebuggerOnStart && !isAllowed) return { ...message, params: withoutWaiting(params) };
    }
    return undefined;
  }

  /** Notes what the browser tells, and lets go what waits for this client without being its own. */
  noteNews({ method, sessionId: parent, params = {}, answers, result }: TargetMessage): void {
    const { sessionId = '', targetInfo, waitingForDebugger = false } = params;
    if (answers === CREATE) {
      if (this.#hasLeft) return;
      if (result?.targetId !== undefined) this.makers.set(result.targetId, this);
      this.#expected--;
      this.makers.settle(1);
    } else if (method === 'Target.detachedFromTarget') {
      this.#attached.delete(sessionId);
      this.#asked.delete(sessionId);
    } else if (method === 'Target.attachedToTarget' && targetInfo) {
      const { targetId, openerId } = targetInfo;
      const maker = this.makers.of(openerId) ?? (this.#isOwn(parent) ? this : undefined);
      if (maker && !this.makers.of(targetId)) this.makers.set(targetId, maker);
      const isWindow = openerId !== undefined;
      const attached = { targetId, isWaiting: waitingForDebugger, isWindow, isSure: false };
      this.#attached.set(sessionId, attached);
      this.makers.whenKnown(() => this.#decide(sessionId, attached));
    }
  }

  /**
   * To be called once the client has left, even if the browser no longer answers. Resolves when nothing waits for this
   * client any more.
   */
  async leave(): Promise<void> {
    this.#hasLeft = true;
    this.makers.forget(this);
    this.makers.settle(this.#expected);
    // The browser answers in order: once it has done this, all the targets that wait are known.
    if (this.isOnBrowser && this.isHolding) await this.ask(AUTO_ATTACH, withoutWaiting(this.#asked.get(undefined)));
    const waiting = [...this.#attached].filter(([, { isWaiting, targetId }]) => isWaiting && !this.makers.of(targetId));
    await Promise.all(waiting.map(([sessionId]) => this.ask(RESUME, {}, sessionId)));
  }

  /** Whether what this session leads to is there because of the client. */
  #isOwn(sessionId: string | undefined): boolean {
    if (sessionId === undefined) return this.#isOnOwnPage && !this.#hasLeft;
    return this.makers.of(this.#attached.get(sessionId)?.targetId) === this;
  }

  #decide(sessionId: string, attached: Attached): void {
    attached.isSure = true;
    const maker = this.makers.of(attached.targetId);
    const { isWaiting, isWindow } = attached;
    if (maker === this) {
      if (isWindow && !isWaiting) void this.ask(RESUME, {}, sessionId);
      return;
    }
    const asked = this.#asked.get(sessionId);
    if (asked?.waitForDebuggerOnStart) void this.ask(AUTO_ATTACH, withoutWaiting(asked), sessionId);
    attached.isWaiting = false;
    // A target only waits for the first word, and that of the client that has made it is still to come.
    if ((isWaiting || isWindow) && !maker?.isHolding) void this.ask(RESUME, {}, sessionId);
  }
}

/**
 * Lets go the windows that the pages of the user open, in place of a client that reads nothing: the news of a window
 * would wait with all that it is told, and the page that has opened it too. "browser" is a connection for this only.
 */
export function watchWindows(browser: WebSocket, makers: Makers, path: string): void {
  let lastId = 0;
  const ask: Ask = async (method, params, sessionId) => {
    browser.send(JSON.stringify({ id: ++lastId, sessionId, method, params }));
    return '';
  };
  const messages = new TargetMessages();
  const attachments = new Attachments(makers, ask, path);
  browser.on('message', (data) => {
    const news = messages.fromBrowser(data);
    if (news) attachments.noteNews(news);
  });
  browser.resume();
  void ask(AUTO_ATTACH, { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
}

/** The same request, for targets that do not wait. */
function withoutWaiting(params: Params | undefined): Params {
  return { ...params, waitForDebuggerOnStart: false };
}
