import { setTimeout as sleep } from 'node:timers/promises';
import type { Budget } from '../core/budget.js';
import { ToolError, toToolError } from '../core/errors.js';
import { excerptOf } from '../core/text.js';
import { asksSomething, type Dialog, type DialogAnswer, type DialogRule } from '../pages/page-session.js';

/** How long a page can take to ask something after a gesture, as it often sends a request first. */
export const QUESTION_LIMIT_MS = 2000;
/** The same for another question, once it has an answer. */
const NEXT_QUESTION_MS = 400;
const POLL_MS = 100;
/** How much of a question is told. */
const QUESTION_LENGTH = 80;
const ANSWERED_NO = 'and cdphone has answered no. To answer yes, add --dialogs accept';

/** How a command answers the dialog boxes of the page, and what it says of them. */
export class Dialogs implements DialogRule {
  /** Whether it has answered one, even one that was open before the command. */
  hasAnswered = false;
  /** When it has answered the last question. */
  #askedAt = -Infinity;
  #isTold = false;
  /** The one that stays open for the user, and whether the command has made the page open it. */
  #left: { dialog: Dialog; isNew: boolean } | undefined;

  /**
   * "usual" is the answer when the user has not chosen any. Without it, they are for the user. "typed" is what the
   * command types: no message repeats it, even when the page does.
   */
  constructor(
    private readonly note: (message: string) => void,
    private readonly chosen: DialogAnswer | undefined,
    private readonly usual: DialogAnswer | undefined,
    private readonly typed = '',
  ) {}

  get answer(): DialogAnswer | undefined {
    return this.chosen ?? this.usual;
  }

  onAnswer(dialog: Dialog): void {
    this.hasAnswered = true;
    if (!asksSomething(dialog)) return;
    this.#askedAt = performance.now();
    // Once: this can be why nothing seems to happen.
    if (!this.chosen && !this.#isTold) this.note(`The page has asked ${this.#quote(dialog)}, ${ANSWERED_NO}.`);
    this.#isTold = true;
  }

  onMissed(dialog: Dialog): void {
    this.note(`Since the last command, the page has asked ${this.#quote(dialog)}, ${ANSWERED_NO} to the command that `
      + 'makes it ask.');
  }

  onEnd(dialog: Dialog | undefined, isNew: boolean): void {
    this.#left = dialog && { dialog, isNew };
  }

  /** Tells the user of the dialog box that waits for an answer, once the command has succeeded. */
  noteLeft(): void {
    if (this.#left?.isNew) this.note(this.#describeLeft(this.#left.dialog));
  }

  /** What to say of a command that has failed: the dialog box that is open is often the reason. */
  explain(failure: unknown): unknown {
    const { code, message, retryable, details } = toToolError(failure);
    if (!this.#left || (!this.#left.isNew && code !== 'timeout')) return failure;
    return new ToolError(code, message, { hint: this.#describeLeft(this.#left.dialog), retryable, details });
  }

  /** Leaves the page the time to ask what the user has chosen an answer for, after a gesture that began at "since". */
  async awaitQuestions(since: number, budget: Budget): Promise<void> {
    if (!this.chosen) return;
    const end = performance.now() + Math.min(QUESTION_LIMIT_MS, budget.left / 2);
    while (!budget.signal?.aborted) {
      const left = Math.min(end, this.#askedAt < since ? end : this.#askedAt + NEXT_QUESTION_MS) - performance.now();
      if (left <= 0) return;
      await sleep(Math.min(POLL_MS, left), undefined, { signal: budget.signal }).catch(() => {});
    }
  }

  #describeLeft(dialog: Dialog): string {
    return `The page shows a dialog box, ${this.#quote(dialog)}, and does nothing else until it is closed. Answer it `
      + 'on the phone, or add --dialogs accept or --dialogs dismiss to the next command, such as eval, which answers '
      + 'it first.';
  }

  #quote({ message }: Dialog): string {
    const onOneLine = (text: string) => text.replace(/\s+/g, ' ').trim();
    const [question, typed] = [onOneLine(message), onOneLine(this.typed)];
    if (typed && question.toLowerCase().includes(typed.toLowerCase())) return 'a question about this text';
    return `"${excerptOf(question, QUESTION_LENGTH)}"`;
  }
}
