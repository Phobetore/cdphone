import type { RawData } from 'ws';

export type Params = NonNullable<TargetMessage['params']>;

export interface TargetInfo { targetId: string; type: string; url: string; openerId?: string }

/** A message about the targets of the browser, as far as the gateway is concerned. */
export interface TargetMessage {
  id?: number;
  method?: string;
  /** Without it, the message is for what the client is connected to, or comes from there. */
  sessionId?: string;
  params?: {
    sessionId?: string;
    targetId?: string;
    targetInfo?: TargetInfo;
    waitingForDebugger?: boolean;
    waitForDebuggerOnStart?: boolean;
  };
  result?: { targetId?: string; targetInfos?: TargetInfo[] };
  /** For an answer, the method of its request. */
  answers?: string;
}

/** Asks the browser something in place of the client, which sees neither the question nor the answer. */
export type Ask = (method: string, params?: object, sessionId?: string) => Promise<string>;

export const CREATE = 'Target.createTarget';
/** What a client says that the gateway has to know. */
const REQUEST = /"(?:Target\.\w+|Runtime\.runIfWaitingForDebugger)"/;
/** The requests whose answer it has to know too. */
const WITH_ANSWER = [CREATE, 'Target.getTargets'];
const HEAD_LENGTH = 100;
const EVENT = /^\{"method":"Target\.(?:(?:attachedTo|detachedFrom)Target|target(?:Created|InfoChanged|Destroyed))"/;
const ANSWER = /^\{"id":(\d+),/;

/** Chrome starts with the name of an event, or with the number of an answer. The rest can be very long. */
export const headOf = (data: RawData): string => (data as Buffer).toString('latin1', 0, HEAD_LENGTH);

/** Finds the messages about the targets among those of one connection. The others are not even parsed. */
export class TargetMessages {
  /** The requests that wait for their answer, by number and by session. */
  readonly #requests = new Map<string, string>();

  fromClient(text: string): TargetMessage | undefined {
    const message = REQUEST.test(text) ? parse(text) : undefined;
    const { method = '' } = message ?? {};
    if (message && WITH_ANSWER.includes(method)) this.#requests.set(keyOf(message), method);
    return message;
  }

  /** Whether an answer to such a request is still to come. */
  isExpected(method: string): boolean {
    return [...this.#requests.values()].includes(method);
  }

  fromBrowser(data: RawData): TargetMessage | undefined {
    const head = headOf(data);
    if (EVENT.test(head)) return parse(String(data));
    const [, id] = (this.#requests.size > 0 && ANSWER.exec(head)) || [];
    if (id === undefined || ![...this.#requests.keys()].some((key) => key.startsWith(`${id} `))) return undefined;
    const message = parse(String(data));
    const answers = message && this.#requests.get(keyOf(message));
    if (answers === undefined) return undefined;
    this.#requests.delete(keyOf(message!));
    return { ...message, answers };
  }
}

const keyOf = ({ id, sessionId = '' }: TargetMessage) => `${id} ${sessionId}`;

function parse(text: string): TargetMessage | undefined {
  try {
    const message = JSON.parse(text) as TargetMessage | null;
    return typeof message === 'object' && message !== null ? message : undefined;
  } catch {
    return undefined;
  }
}
