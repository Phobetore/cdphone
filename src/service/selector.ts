import type { Config } from '../core/config.js';
import { ToolError } from '../core/errors.js';
import { isOn, noTarget } from '../drivers/names.js';
import { fullName } from '../drivers/phones.js';
import type { Driver } from '../drivers/types.js';

interface Named { serial: string; label: string }

/** What to do when several phones are connected: no command then uses one of them without being told which. */
export const CHOOSE_PHONE = 'choose one with -t in each command, or for all of them with CDPHONE_TARGET';

export const KNOW_ALIAS = 'The service only learns this alias when it starts: run "cdphone down", then this command '
  + 'again.';

/** What to say when the service does not look at these devices at all. */
export function startedWithout(name: Driver['name']): { message: string; hint: string } {
  return {
    message: `The service was started without ${name === 'local' ? 'the browser of this computer' : 'the phones'}`,
    hint: `Run "cdphone down", then "cdphone up" without --no-${name}. If this goes on, set ${name}.enabled to true in `
      + 'cdphone.config.json.',
  };
}

/** Whether the service refuses an alias because it has read the configuration before this one was written there. */
export function isNewAlias(name: string | undefined, problem: string, { aliases }: Config): boolean {
  return name !== undefined && Object.hasOwn(aliases, name) && problem === noTarget(name);
}

/**
 * Puts the serial number in a selector that names a phone otherwise, such as "redmi" or "redmi:brave": by the beginning
 * of its serial number, or by a part of its name. Any other selector stays as it is. The phones that are no longer
 * connected, if they are given, only count when no other one has this name.
 */
export function withSerial(selector: string, phones: readonly Named[], gone: readonly Named[] = []): string {
  const isExact = ({ serial }: Named) => isOn(selector, serial);
  if (/^local(?::|$)/.test(selector) || [...phones, ...gone].some(isExact)) return selector;
  const [, name = '', browser] = /^([^:]+):(.+)$/s.exec(selector) ?? [];
  for (const known of [phones, gone]) {
    const whole = onlyPhoneNamed(selector, known);
    if (whole) return whole.serial;
    const phone = onlyPhoneNamed(name, known);
    if (phone) return `${phone.serial}:${browser}`;
  }
  return selector;
}

/** Throws when there are several. */
function onlyPhoneNamed(text: string, phones: readonly Named[]): Named | undefined {
  const wanted = text.trim().toLowerCase();
  if (!wanted) return undefined;
  // A "Pixel 8" is not the only phone whose name contains its own.
  const same = phones.filter(({ label }) => label.toLowerCase() === wanted);
  const found = same.length > 0 ? same : phones.filter(({ serial, label }) => (
    serial.toLowerCase().startsWith(wanted) || label.toLowerCase().includes(wanted)
  ));
  if (found.length < 2) return found[0];
  const names = found.map(({ serial, label }) => fullName(serial, label));
  throw new ToolError('target_ambiguous', `"${text}" stands for several phones: ${names.join(', ')}`, {
    hint: 'Give more of the name, or the serial number of the phone.',
    details: { candidates: found.map(({ serial }) => serial) },
  });
}
