import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Exec } from '../../src/adb/adb.js';

export const adbFixture = (name: string) =>
  readFileSync(join(import.meta.dirname, '..', 'fixtures', 'adb', name), 'utf8');
const LOCKED = adbFixture('dumpsys-window-locked.txt');
const UNLOCKED = adbFixture('dumpsys-window-unlocked.txt');
const OTHER_SOCKETS = adbFixture('proc-net-unix.txt').replace(/^.*_devtools_remote.*\n/gm, '');

const STAY_ON = 'global stay_on_while_plugged_in';

export interface FakePhone {
  /** As listed by "adb devices". */
  state: string;
  model: string;
  /** The identifier that Android gives to the phone, however it is connected. Its serial number by default. */
  androidId: string;
  locked: boolean;
  /** The value of stay_on_while_plugged_in, "null" when it is not set. */
  stayOn: string;
  /** The DevTools sockets open on the phone, each with the port of this PC where a browser answers for it. */
  sockets: Record<string, number>;
  /** Ports that an application of the phone already uses: "adb reverse" cannot open them. */
  takenPorts: number[];
  /** Answers to shell commands, before those that the fake knows. An Error makes the command fail with its message. */
  shell: Record<string, string | Error>;
  screen: Buffer;
}

/**
 * An adb whose phones are described by the test, which can change them at any time. The same phone under two serial
 * numbers is a phone connected both by USB and over Wi-Fi.
 */
export class FakeAdb {
  readonly phones: Record<string, FakePhone> = {};
  /** Every command received, as "<serial> <arguments>", or only the arguments when no phone is named. */
  readonly commands: string[] = [];
  /** The ports open at this moment, as "<serial> tcp:<port> <destination>". */
  readonly forwards = new Set<string>();
  readonly reverses = new Set<string>();
  /** Makes "adb devices" fail with this message. The phones and their ports stay as they are. */
  devicesProblem: string | undefined;
  readonly #unplugged = new Map<string, FakePhone>();

  constructor(phones: Record<string, Partial<FakePhone>>) {
    for (const [serial, phone] of Object.entries(phones)) {
      this.phones[serial] = {
        state: 'device',
        model: 'SM_S901U',
        androidId: serial,
        locked: false,
        stayOn: '0',
        sockets: {},
        takenPorts: [],
        shell: {},
        screen: Buffer.alloc(0),
        ...phone,
      };
    }
  }

  /** Like the real adb, closes the ports opened for the phone. */
  unplug(serial: string): void {
    const phone = this.phones[serial];
    if (!phone) throw new Error(`${serial} is not plugged in`);
    this.#unplugged.set(serial, phone);
    delete this.phones[serial];
    this.dropPorts(serial);
  }

  /** Plugs in again a phone that was unplugged. */
  replug(serial: string): void {
    const phone = this.#unplugged.get(serial);
    if (!phone) throw new Error(`${serial} was not unplugged`);
    this.phones[serial] = phone;
  }

  /** What is left of a connection lost and found again between two commands. */
  dropPorts(serial: string): void {
    for (const ports of [this.forwards, this.reverses]) {
      for (const entry of ports) if (entry.startsWith(`${serial} `)) ports.delete(entry);
    }
  }

  /** The commands received that contain this text. */
  received(text: string): string[] {
    return this.commands.filter((command) => command.includes(text));
  }

  readonly exec: Exec = async (args) => {
    const serial = args[0] === '-s' ? args[1] ?? '' : undefined;
    const [name = '', ...rest] = serial === undefined ? args : args.slice(2);
    this.commands.push([...(serial === undefined ? [] : [serial]), name, ...rest].join(' '));
    try {
      const output = serial === undefined ? this.#host(name) : this.#phone(serial, name, rest);
      return { code: 0, stdout: Buffer.from(output), stderr: '' };
    } catch (e) {
      return { code: 1, stdout: Buffer.alloc(0), stderr: `${(e as Error).message}\n` };
    }
  };

  #host(name: string): string {
    if (name === 'version') return 'Android Debug Bridge version 1.0.41\nVersion 35.0.2-12147458\n';
    // Only used to list them.
    if (name === 'forward') return [...this.forwards, ''].join('\n');
    if (name !== 'devices') throw new Error(`adb: unknown command ${name}`);
    if (this.devicesProblem) throw new Error(this.devicesProblem);
    const rows = Object.entries(this.phones).map(([serial, { state, model }]) => {
      const details = state === 'device' ? ` product:r0qsqw model:${model} device:r0q transport_id:1` : '';
      return `${serial}  ${state}${details}`;
    });
    return ['List of devices attached', ...rows, '', ''].join('\n');
  }

  #phone(serial: string, name: string, args: string[]): string | Buffer {
    const phone = this.phones[serial];
    if (!phone) throw new Error(`adb: device '${serial}' not found`);
    if (phone.state === 'unauthorized') throw new Error('adb: device unauthorized.');
    if (phone.state !== 'device') throw new Error(`adb: device ${phone.state}`);
    switch (name) {
      case 'shell': return this.#shell(phone, args.join(' '));
      case 'exec-out': return phone.screen;
      case 'forward': return this.#port(this.forwards, serial, args, phone);
      case 'reverse':
        if (phone.takenPorts.some((port) => args[0] === `tcp:${port}`)) {
          throw new Error('adb: error: cannot bind listener: Address already in use');
        }
        return this.#port(this.reverses, serial, args);
      default: throw new Error(`adb: unknown command ${name}`);
    }
  }

  #port(ports: Set<string>, serial: string, [from = '', to = '']: string[], phone?: FakePhone): string {
    if (from === '--remove') {
      const entry = [...ports].find((open) => open.startsWith(`${serial} ${to} `));
      if (!entry) throw new Error(`adb: error: listener '${to}' not found`);
      ports.delete(entry);
      return '';
    }
    if (!phone) {
      ports.add(`${serial} ${from} ${to}`);
      return '';
    }
    const asked = Number(from.replace('tcp:', ''));
    const browser = phone.sockets[to.replace('localabstract:', '')];
    // The browser listens on this port of the PC, so no other port can lead to it.
    if (asked && browser && asked !== browser) throw new Error(`adb: error: cannot bind listener: ${from} is in use`);
    // The real adb also opens a port for a socket that does not exist. Nothing answers on port 1.
    const port = asked || browser || 1;
    ports.add(`${serial} tcp:${port} ${to}`);
    return asked ? '' : `${port}\n`;
  }

  #shell(phone: FakePhone, command: string): string {
    const answer = phone.shell[command];
    if (answer instanceof Error) throw answer;
    if (answer !== undefined) return answer;
    const [, redirected] = /^(.+) 2>&1 \|\| true$/.exec(command) ?? [];
    if (redirected) {
      try {
        return this.#shell(phone, redirected);
      } catch (e) {
        return `${(e as Error).message}\n`;
      }
    }
    const [, first, word] = /^(.+) && echo (\S+)$/.exec(command) ?? [];
    if (first) return `${this.#shell(phone, first)}${word}\n`;
    if (command === `settings get ${STAY_ON}`) return `${phone.stayOn}\n`;
    if (command === `settings delete ${STAY_ON}`) {
      phone.stayOn = 'null';
      return 'Deleted 1 rows\n';
    }
    if (command.startsWith(`settings put ${STAY_ON} `)) {
      phone.stayOn = command.split(' ').at(-1) ?? '';
      return '';
    }
    switch (command) {
      case 'svc power stayon usb':
        phone.stayOn = '2';
        return '';
      case 'settings get secure android_id':
        return `${phone.androidId}\n`;
      case 'dumpsys window':
        return phone.locked ? LOCKED : UNLOCKED;
      case 'cat /proc/net/unix':
        // Another browser is another socket, even with the same name. The inode is the column before the name.
        return OTHER_SOCKETS + Object.entries(phone.sockets)
          .map(([name, port]) => `0000000000000000: 00000002 00000000 00010000 0001 01 ${9e5 + port} @${name}\n`)
          .join('');
      case 'input keyevent KEYCODE_WAKEUP':
        return '';
      default:
        if (command.startsWith('am start ')) return 'Starting: Intent { act=android.intent.action.VIEW }\n';
        throw new Error(`/system/bin/sh: ${command}: inaccessible or not found`);
    }
  }
}

/** Passes the commands to a fake adb, and keeps back the answers to some of them for as long as the test wants. */
export function slowAdb(fake: FakeAdb) {
  let held: string | undefined;
  let answers = Promise.resolve();
  let release = () => {};
  const exec: Exec = async (args, opts) => {
    const isHeld = held !== undefined && args.join(' ').includes(held);
    const result = await fake.exec(args, opts);
    if (isHeld) await answers;
    return result;
  };
  return {
    exec,
    /** From now on, the commands that contain this text get no answer. */
    hold: (text: string) => {
      held = text;
      answers = new Promise((resolve) => { release = resolve; });
    },
    release: () => {
      held = undefined;
      release();
    },
  };
}
