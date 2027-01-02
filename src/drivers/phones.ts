import { ToolError } from '../core/errors.js';

export function isOnPhone({ driver }: { driver: 'local' | 'android' }): boolean {
  return driver !== 'local';
}

/** The name of a phone with its serial number, which tells it from another one of the same model. */
export function fullName(serial: string, name: string): string {
  return name === serial ? serial : `${name} (${serial})`;
}

/** What to call a phone in a sentence, given the names of all of them. Two phones can have the same one. */
export function nameAmong(names: ReadonlyMap<string, string>, serial: string): string {
  const name = names.get(serial) ?? serial;
  const isShared = [...names.values()].filter((other) => other === name).length > 1;
  return isShared ? fullName(serial, name) : name;
}

export function unplugged(serial: string, name = serial, hint?: string): ToolError {
  const message = `The phone ${name} is no longer connected`;
  return new ToolError('device_offline', message, { hint, retryable: true, target: serial });
}

export function unauthorized(serial: string, name: string, hint?: string): ToolError {
  const message = `The phone ${name} has not authorized this computer`;
  return new ToolError('device_unauthorized', message, { hint, target: serial });
}

export function locked(serial: string, name: string, hint?: string): ToolError {
  return new ToolError('device_locked', `The phone ${name} is locked`, { hint, target: serial });
}

/** Whether this tells that the phone cannot be asked anything. */
export function isUnreachable({ code }: ToolError): boolean {
  return code === 'device_offline' || code === 'device_unauthorized';
}
