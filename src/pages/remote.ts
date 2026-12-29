import { LESS_DATA, ToolError } from '../core/errors.js';
import { excerptOf, withoutLogins } from '../core/text.js';
import { kept } from './console.js';

export interface RemoteObject {
  type: string;
  subtype?: string;
  className?: string;
  value?: unknown;
  unserializableValue?: string;
  description?: string;
  objectId?: string;
  preview?: { overflow: boolean; properties: { name: string; type: string; value?: string }[] };
}

export interface StackTrace { callFrames: { url: string; lineNumber: number }[] }

export interface ExceptionDetails {
  text: string;
  lineNumber: number;
  url?: string;
  stackTrace?: StackTrace;
  exception?: RemoteObject;
}

export function isTruthy({ objectId, unserializableValue, value }: RemoteObject): boolean {
  if (objectId) return true;
  return unserializableValue ? !['NaN', '-0', '0n'].includes(unserializableValue) : Boolean(value);
}

/** Chrome copies what it cannot read, such as a DOMRect, as {}, and a list of nodes as an object full of them. */
export function isFaithful({ subtype, className }: RemoteObject, copy: unknown): boolean {
  if (subtype === 'array' || subtype === 'typedarray') return Array.isArray(copy);
  return className === 'Object' || Object.keys(copy as object).length > 0;
}

export function notSerializable(result: RemoteObject, cause?: string): ToolError {
  const isBytes = result.subtype === 'arraybuffer' || result.subtype === 'dataview';
  return new ToolError(
    'page_exception',
    `The expression gave ${excerptOf(describe(result))}, which cannot be sent as JSON${cause ? `: ${cause}` : ''}`,
    {
      hint: isBytes
        ? 'Return the bytes as an array: Array.from(new Uint8Array(buffer)). For a DataView, the buffer is view.buffer.'
        : 'Make the expression return JSON-serializable data, for example the properties you need from the object.',
    },
  );
}

export function tooLong(result: RemoteObject): ToolError {
  const message = `The expression gave ${excerptOf(describe(result))}, which is too long to copy`;
  return new ToolError('page_exception', message, { hint: LESS_DATA });
}

export function pageException(details: ExceptionDetails): ToolError {
  const text = kept(exceptionText(details));
  const { url, lineNumber } = exceptionPlace(details);
  // Not \s, which also stands for a line break: a text full of them would then take minutes.
  const [message = text] = text.split(/\n[ \t]+at /);
  // In REPL mode, nothing tells where a value that is not an Error was thrown.
  const hasPlace = details.stackTrace || details.exception?.subtype === 'error';
  return new ToolError('page_exception', message, {
    details: { text, ...(hasPlace && { line: lineNumber + 1 }), ...(url && { url: withoutLogins(url) }) },
  });
}

export function exceptionText({ text, exception }: ExceptionDetails): string {
  return exception ? `Uncaught ${describe(exception)}` : text;
}

export function exceptionPlace(details: ExceptionDetails): { url?: string; lineNumber: number } {
  // For a rejected promise, only the stack gives the right line.
  return topFrame(details.stackTrace) ?? details;
}

export function topFrame(stack?: StackTrace): { url: string; lineNumber: number } | undefined {
  return stack?.callFrames[0];
}

export function describe(object: RemoteObject): string {
  const { type, subtype, className, value, unserializableValue, description, preview } = object;
  if (type === 'string') return String(value);
  const isArray = subtype === 'array';
  if (preview && (isArray || subtype === undefined) && type === 'object') {
    const items = preview.properties.map((p) => {
      const text = p.type === 'string' ? JSON.stringify(p.value) : p.value ?? p.type;
      return isArray ? text : `${p.name}: ${text}`;
    });
    if (preview.overflow) items.push('...');
    if (isArray) return `[${items.join(', ')}]`;
    return `${className === 'Object' ? '' : `${description} `}{${items.join(', ')}}`;
  }
  return unserializableValue ?? description ?? (type === 'undefined' ? type : String(value));
}
