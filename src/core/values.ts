export const LAST_PORT = 65_535;

export function isPort(value: unknown, first = 1): value is number {
  return Number.isInteger(value) && Number(value) >= first && Number(value) <= LAST_PORT;
}

/** Whether this is an object with keys of its own, and not a list. */
export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The value of a text that may not be JSON, or undefined. */
export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
