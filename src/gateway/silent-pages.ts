import { setTimeout as sleep } from 'node:timers/promises';
import { CdpClient } from '../cdp/client.js';
import { socketAt } from '../cdp/http.js';
import { CREATE, type Ask, type TargetInfo, type TargetMessage, type TargetMessages } from './target-messages.js';

const QUESTION = 'Page.getFrameTree';
/** How long a page without an address can take to answer before it is left out of a list. */
const ANSWER_LIMIT_MS = 1000;
const CONNECTION_LIMIT_MS = 5000;

interface Page { id: string; type: string; url: string }

interface Question {
  answered: Promise<void>;
  /** Resolves once the answer is late. */
  isLate: Promise<void>;
  giveUp: AbortController;
}

/**
 * Some browsers of Android keep pages that have no address and never answer. They belong to the browser, but Playwright
 * waits for each page that it is told of, and could no longer connect. A tab that has just opened has no address
 * either, for an instant, but it answers.
 */
export class SilentPages {
  /** Those that have not answered yet, by id. */
  readonly #questions = new Map<string, Question>();

  constructor(private readonly cdpBase: () => Promise<string>) {}

  /** Leaves out the pages that have no address and do not answer. "describe" gives what is known of each one. */
  async without<T>(pages: T[], describe: (page: T) => Page): Promise<T[]> {
    const areShown = await Promise.all(pages.map(async (page) => {
      const known = describe(page);
      if (!isBlank(known)) return true;
      const { answered, isLate } = this.#ask(known);
      // One that cannot be asked may only be closing.
      return Promise.race([answered.then(() => true, () => true), isLate.then(() => false)]);
    }));
    return pages.filter((_, i) => areShown[i]);
  }

  /** Resolves as soon as this page answers, which may be never. Rejects when it cannot be asked. */
  whenAnswered(page: Page): Promise<void> {
    return this.#ask(page).answered;
  }

  close(): void {
    for (const { giveUp } of this.#questions.values()) giveUp.abort(new Error('the port is closed'));
  }

  /** The connection stays open meanwhile, so that a page that begins to answer is known at once. */
  #ask({ id, type }: Page): Question {
    const known = this.#questions.get(id);
    if (known) return known;
    const giveUp = new AbortController();
    const answered = this.#converse(id, type, giveUp.signal).finally(() => this.#questions.delete(id));
    answered.catch(() => {});
    const question = { answered, isLate: sleep(ANSWER_LIMIT_MS, undefined, { ref: false }), giveUp };
    this.#questions.set(id, question);
    return question;
  }

  async #converse(id: string, type: string, signal: AbortSignal): Promise<void> {
    const url = socketAt(await this.cdpBase(), `/devtools/page/${id}`);
    const client = await CdpClient.connect(url, { timeoutMs: CONNECTION_LIMIT_MS, signal });
    try {
      if (type === 'tab') {
        // It answers by itself, whatever its page does.
        const page = new Promise<TargetInfo>((resolve) => {
          client.on('Target.attachedToTarget', ({ targetInfo }) => resolve(targetInfo));
        });
        await client.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
        await this.whenAnswered(pageOf(await page));
      } else {
        await client.send(QUESTION, {}, { timeoutMs: Infinity, signal });
      }
    } finally {
      void client.close();
    }
  }
}

/** What one client is told of the pages: a silent one is only announced once it answers, or has an address. */
export class Announcements {
  /** What was said of each page that the client does not know of yet, by its id. */
  readonly #held = new Map<string, (() => void)[]>();
  readonly #known = new Set<string>();
  /** The pages of the sessions that the client does not know of. */
  readonly #sessions = new Map<string, string>();

  constructor(
    private readonly pages: SilentPages,
    private readonly messages: TargetMessages,
    private readonly ask: Ask,
  ) {}

  /** Calls "pass" when the client can be told this, perhaps later, perhaps never. It can take another text. */
  tell(message: TargetMessage, pass: (text?: string) => void): void {
    const { method, answers, result, params: { targetInfo, sessionId, targetId } = {} } = message;
    if (answers === 'Target.getTargets') {
      void this.#list(message, pass);
      return;
    }
    // Playwright wants to know of a new tab before it gets its id.
    if (answers !== undefined && result?.targetId !== undefined) this.#announce(result.targetId);
    if (targetInfo) {
      this.#introduce(targetInfo, method === 'Target.attachedToTarget' ? sessionId : undefined, pass);
      return;
    }
    const id = targetId ?? (sessionId === undefined ? undefined : this.#sessions.get(sessionId));
    // The client does not know of it, so it does not have to know that it is over.
    if (id !== undefined && this.#held.delete(id)) return;
    if (method === 'Target.targetDestroyed' && id !== undefined) this.#known.delete(id);
    pass();
  }

  async #list({ answers: _, ...message }: TargetMessage, pass: (text?: string) => void): Promise<void> {
    const infos = message.result?.targetInfos ?? [];
    const shown = await this.pages.without(infos, pageOf);
    if (shown.length === infos.length) pass();
    else pass(JSON.stringify({ ...message, result: { ...message.result, targetInfos: shown } }));
  }

  #introduce(info: TargetInfo, sessionId: string | undefined, pass: () => void): void {
    const { targetId, openerId } = info;
    const page = pageOf(info);
    // The id that the client gets is that of the page, and nothing tells which tab goes with it.
    const isMaybeOwn = page.type === 'tab' && this.messages.isExpected(CREATE);
    if (this.#known.has(targetId) || !isBlank(page) || openerId !== undefined || isMaybeOwn) {
      this.#announce(targetId);
      pass();
      return;
    }
    const held = this.#held.get(targetId);
    if (held) held.push(pass);
    else this.#held.set(targetId, [pass]);
    const announce = () => this.#announce(targetId);
    if (sessionId !== undefined) this.#sessions.set(sessionId, targetId);
    // Through the session of the client itself, which is what counts for it.
    if (sessionId !== undefined && page.type === 'page') void this.ask(QUESTION, {}, sessionId).then(announce);
    else if (!held) this.pages.whenAnswered(page).then(announce, announce);
  }

  /** Tells the client all that was held back about a page, in the same order. */
  #announce(targetId: string): void {
    const held = this.#held.get(targetId) ?? [];
    this.#held.delete(targetId);
    this.#known.add(targetId);
    for (const pass of held) pass();
  }
}

const isBlank = ({ type, url }: Page) => url === '' && (type === 'page' || type === 'tab');

const pageOf = ({ targetId, type, url }: TargetInfo): Page => ({ id: targetId, type, url });
