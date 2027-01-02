import { readFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { join } from 'node:path';
import type { Exec, Input } from '../../src/adb/adb.js';
import type { ServerAddress } from '../../src/adb/server.js';
import { listenOnLocalhost } from '../../src/core/ports.js';
import { cleanUp, type Cleanable } from './cleanup.js';

export const adbFixture = (name: string) =>
  readFileSync(join(import.meta.dirname, '..', 'fixtures', 'adb', name), 'utf8');
const LOCKED = adbFixture('dumpsys-window-locked.txt');
const UNLOCKED = adbFixture('dumpsys-window-unlocked.txt');
const OTHER_SOCKETS = adbFixture('proc-net-unix.txt').replace(/^.*_devtools_remote.*\n/gm, '');

const STAY_ON = 'global stay_on_while_plugged_in';
const RESOLVE_LAUNCHER = 'cmd package resolve-activity --brief -c android.intent.category.LAUNCHER ';
const LIST_PACKAGES = /^cmd package list packages -e ?(\S*)$/;
const ACTIVITIES = 'dumpsys activity activities | grep ';
const ONLY_IN_FRONT = /^seen=\$\((.+)\); case "\$seen" in \*' ([\w.]+)\/'\*\|''\) (.+);; \*\) echo (\S+);; esac$/;
const GIVE_BACK = /^case "\$\(settings get (.+)\)" in (\d+)\|''\) (.+) && echo (\S+);; esac && echo (\S+)$/;
const KEEP_ON = /^trap '' HUP; (.+) \|\| exit; echo (\S+); cat >\/dev\/null; (case .+)$/;
const MAIN_ACTIVITY = 'com.google.android.apps.chrome.Main';

export interface FakePhone {
  /** As listed by "adb devices". */
  state: string;
  model: string;
  /** What "getprop" gives. The model by default, as the phone writes it. */
  properties: Record<string, string>;
  /** The identifier that Android gives to the phone, however it is connected. Its serial number by default. */
  androidId: string;
  locked: boolean;
  /** The value of stay_on_while_plugged_in, "null" when it is not set. */
  stayOn: string;
  /** The DevTools sockets open on the phone, each with the port of this computer where a browser answers for it. */
  sockets: Record<string, number>;
  /** The browsers installed on the phone and not disabled, by package, with what happens when each one is opened. */
  browsers: Record<string, () => void>;
  /** The package of the one that opens the links. Without it, Android asks the user. */
  defaultBrowser: string | undefined;
  /** The package of the application that was brought to the front last. */
  front: string | undefined;
  /** What happens when a key of Android is pressed, given as "KEYCODE_BACK". */
  onKey: (key: string) => void;
  /** The packages of the applications that can be seen. Without them, Android does not say, like an old version. */
  seen: string[] | undefined;
  /** Ports that an application of the phone already uses: "adb reverse" cannot open them. */
  takenPorts: number[];
  /** Answers to shell commands, before those that the fake knows. An Error makes the command fail with its message. */
  shell: Record<string, string | Error>;
  /** Whether its shells go on once their connection is lost. They do not when the phone restarts. */
  keepsShells: boolean;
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
  /** Those of the ports of the phones that only the phone itself can reach, written in the same way. */
  readonly onLocalhost = new Set<string>();
  /** Makes "adb devices" fail with this message. The phones and their ports stay as they are. */
  devicesProblem: string | undefined;
  readonly #unplugged = new Map<string, FakePhone>();
  /** What ends the input of the commands that wait for it, by what loses the connection, with their serial numbers. */
  readonly #held = new Map<() => void, string>();

  constructor(phones: Record<string, Partial<FakePhone>>) {
    for (const [serial, phone] of Object.entries(phones)) {
      this.phones[serial] = {
        state: 'device',
        model: 'SM_S901U',
        properties: { 'ro.product.model': 'SM-S901U' },
        androidId: serial,
        locked: false,
        stayOn: '0',
        sockets: {},
        browsers: {},
        defaultBrowser: undefined,
        front: undefined,
        seen: undefined,
        onKey: () => {},
        takenPorts: [],
        shell: {},
        keepsShells: true,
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
    this.cutShells(serial);
  }

  /** Ends the commands that go on in a phone, as when their adb is killed. */
  cutShells(serial: string): void {
    for (const [cut, owner] of this.#held) if (owner === serial) cut();
  }

  /** How many commands go on in the phones at this moment. */
  get held(): number {
    return this.#held.size;
  }

  /** Plugs in again a phone that was unplugged. */
  replug(serial: string): void {
    const phone = this.#unplugged.get(serial);
    if (!phone) throw new Error(`${serial} was not unplugged`);
    this.phones[serial] = phone;
  }

  /** What is left of a connection lost and found again between two commands. */
  dropPorts(serial: string): void {
    for (const ports of [this.forwards, this.reverses, this.onLocalhost]) {
      for (const entry of ports) if (entry.startsWith(`${serial} `)) ports.delete(entry);
    }
  }

  /** The commands received that contain this text. */
  received(text: string): string[] {
    return this.commands.filter((command) => command.includes(text));
  }

  readonly exec: Exec = async (args, { input }) => {
    const serial = args[0] === '-s' ? args[1] ?? '' : undefined;
    const [name = '', ...rest] = serial === undefined ? args : args.slice(2);
    this.commands.push([...(serial === undefined ? [] : [serial]), name, ...rest].join(' '));
    try {
      const output = serial === undefined ? this.#host(name)
        : input ? await this.#hold(serial, rest.join(' '), input) : this.#phone(serial, name, rest);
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
      case 'forward': return this.#forward(serial, phone, args);
      case 'reverse': return this.#reverse(serial, phone, args);
      default: throw new Error(`adb: unknown command ${name}`);
    }
  }

  /** A shell that keeps the screen on until the end of its input, or of its connection. */
  async #hold(serial: string, command: string, { closed, onOutput }: Input): Promise<string> {
    const phone = this.phones[serial];
    const [, start = '', mark, end = ''] = KEEP_ON.exec(command) ?? [];
    this.#phone(serial, 'shell', [start]);
    onOutput(`${mark}\n`);
    return new Promise((resolve, reject) => {
      const cut = () => {
        this.#held.delete(cut);
        if (phone!.keepsShells) this.#shell(phone!, end);
        reject(new Error('error: closed'));
      };
      this.#held.set(cut, serial);
      void closed.then(() => {
        if (!this.#held.delete(cut)) return;
        try {
          resolve(`${mark}\n${this.#shell(phone!, end)}`);
        } catch (e) {
          reject(e);
        }
      });
    });
  }

  #remove(ports: Set<string>, entry: string | undefined, from: string): string {
    if (!entry) throw new Error(`adb: error: listener '${from}' not found`);
    ports.delete(entry);
    return '';
  }

  /** The ports belong to the phone: each of its connections lists and removes those of the others too. */
  #reversesOf({ androidId }: FakePhone): string[] {
    const serials = Object.keys(this.phones).filter((serial) => this.phones[serial]!.androidId === androidId);
    return [...this.reverses].filter((entry) => serials.some((serial) => entry.startsWith(`${serial} `)));
  }

  #reverse(serial: string, phone: FakePhone, args: string[]): string {
    const open = this.#reversesOf(phone);
    if (args[0] === '--list') return open.map((entry) => entry.replace(/^.* (?=tcp:\d+ )/, 'UsbFfs ')).join('\n');
    const canReplace = args[0]?.startsWith('tcp:') === true;
    const [from = '', to = ''] = canReplace ? args : args.slice(1);
    if (args[0] === '--remove') {
      const entry = open.find((known) => known.includes(` ${from} `));
      if (entry) this.onLocalhost.delete(entry);
      return this.#remove(this.reverses, entry, from);
    }
    if (!/^tcp:\d+$/.test(from)) throw new Error(`adb: error: Invalid source port: '${from.slice(4)}'`);
    try {
      this.openReverse(serial, from, to, canReplace);
    } catch (e) {
      throw new Error(`adb: error: ${(e as Error).message}`);
    }
    return '';
  }

  /** What the phone does for the program adb and for its server. Gives how the port is written in the lists. */
  openReverse(serial: string, from: string, to: string, canReplace = false): string {
    const phone = this.phones[serial];
    if (!phone) throw new Error(`device '${serial}' not found`);
    const entry = this.#reversesOf(phone).find((known) => known.includes(` ${from} `));
    if (entry && !canReplace) throw new Error('cannot rebind existing socket');
    const port = Number(from.replace('tcp:', ''));
    if (port < 1024) throw new Error('cannot bind listener: Permission denied');
    if (phone.takenPorts.includes(port)) throw new Error('cannot bind listener: Address already in use');
    if (entry) this.reverses.delete(entry);
    this.reverses.add(`${serial} ${from} ${to}`);
    return `${serial} ${from} ${to}`;
  }

  #forward(serial: string, { sockets }: FakePhone, [from = '', to = '']: string[]): string {
    if (from === '--remove') {
      return this.#remove(this.forwards, [...this.forwards].find((open) => open.startsWith(`${serial} ${to} `)), to);
    }
    const asked = Number(from.replace('tcp:', ''));
    const browser = sockets[to.replace('localabstract:', '')];
    // The browser listens on this port of the computer, so no other port can lead to it.
    if (asked && browser && asked !== browser) throw new Error(`adb: error: cannot bind listener: ${from} is in use`);
    // The real adb also opens a port for a socket that does not exist. Nothing answers on port 1.
    const port = asked || browser || 1;
    this.forwards.add(`${serial} tcp:${port} ${to}`);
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
    const [, look = '', pkg, action = '', otherwise] = ONLY_IN_FRONT.exec(command) ?? [];
    if (pkg) {
      let seen = '';
      // "grep" fails when it finds nothing, and only its output counts here.
      try { seen = this.#shell(phone, look); } catch {}
      return seen === '' || seen.includes(` ${pkg}/`) ? this.#shell(phone, action) : `${otherwise}\n`;
    }
    const [, setting, changed = '', restore = '', restored, done] = GIVE_BACK.exec(command) ?? [];
    if (setting) {
      const isChanged = [changed, ''].includes(this.#shell(phone, `settings get ${setting}`).trim());
      if (isChanged) this.#shell(phone, restore);
      return `${isChanged ? `${restored}\n` : ''}${done}\n`;
    }
    const [, first, word] = /^(.+) && echo (\S+)$/.exec(command) ?? [];
    if (first) return `${this.#shell(phone, first)}${word}\n`;
    if (command === `settings get ${STAY_ON}`) return `${phone.stayOn}\n`;
    if (command === `settings delete ${STAY_ON}`) {
      phone.stayOn = 'null';
      return 'Deleted 1 rows\n';
    }
    if (command.startsWith(`settings put ${STAY_ON} `)) {
      phone.stayOn = command.split(' ').at(-1)!.replaceAll("'", '');
      return '';
    }
    switch (command) {
      case 'getprop':
        return Object.entries(phone.properties).map(([name, value]) => `[${name}]: [${value}]\n`).join('');
      case 'settings get secure android_id':
        return `${phone.androidId}\n`;
      case 'dumpsys window':
        return phone.locked ? LOCKED : UNLOCKED;
      case 'cat /proc/net/unix':
        // Another browser is another socket, even with the same name. The inode is the column before the name.
        return OTHER_SOCKETS + Object.entries(phone.sockets)
          .map(([name, port]) => `0000000000000000: 00000002 00000000 00010000 0001 01 ${9e5 + port} @${name}\n`)
          .join('');
      case 'cmd package resolve-activity --brief -a android.intent.action.VIEW -d https://example.com':
        return activityLines(phone.defaultBrowser
          ? `${phone.defaultBrowser}/com.google.android.apps.chrome.IntentDispatcher`
          : 'android/com.android.internal.app.ResolverActivity');
      default:
        if (command.startsWith(ACTIVITIES)) return activitiesOf(phone);
        if (command.startsWith(RESOLVE_LAUNCHER)) {
          const pkg = command.slice(RESOLVE_LAUNCHER.length);
          return pkg in phone.browsers ? activityLines(`${pkg}/${MAIN_ACTIVITY}`) : 'No activity found\n';
        }
        const [, part] = LIST_PACKAGES.exec(command) ?? [];
        if (part !== undefined) {
          const found = ['android', ...Object.keys(phone.browsers)].filter((pkg) => pkg.includes(part));
          return found.map((pkg) => `package:${pkg}\n`).join('');
        }
        if (command.startsWith('am start ')) return this.#startActivity(phone, command);
        if (command.startsWith('input keyevent ')) {
          for (const key of command.split(' ').slice(2)) phone.onKey(key);
          return '';
        }
        throw new Error(`/system/bin/sh: ${command}: inaccessible or not found`);
    }
  }

  #startActivity(phone: FakePhone, command: string): string {
    const [, pkg, activity] = / -n '?([\w.]+)\/([\w.$]+)'?$/.exec(command) ?? [];
    if (!pkg) return 'Starting: Intent { act=android.intent.action.VIEW }\n';
    if (!(pkg in phone.browsers) || activity !== MAIN_ACTIVITY) {
      return `Starting: Intent { cmp=${pkg}/${activity} }\nError type 3\nError: Activity class does not exist.\n`;
    }
    phone.front = pkg;
    phone.browsers[pkg]!();
    return `Starting: Intent { cmp=${pkg}/${activity} }\n`;
  }
}

/** The lines that "grep" keeps, as a phone with Android 15 writes them. */
function activitiesOf({ seen, locked }: FakePhone): string {
  // "grep" then finds nothing, which is a failure.
  if (!seen) throw new Error('');
  const [top] = locked ? [] : seen;
  const resumed = `    topResumedActivity=ActivityRecord{cf193f7 u0 ${top}/${MAIN_ACTIVITY} t110 d0}\n`;
  const processes = (locked ? [] : seen).map((pkg) => ` ProcessRecord{75b66da 20628:${pkg}/u0a225}`);
  return `${top ? resumed : ''}  VisibleActivityProcess:[${processes.join('')}]\n`;
}

/** As "resolve-activity --brief" gives an activity. */
function activityLines(activity: string): string {
  return `priority=0 preferredOrder=0 match=0x208000 specificIndex=-1 isDefault=true\n${activity}\n`;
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

/**
 * The server of a fake adb, on a port of its own. Gives what it was asked, as "<serial> <service>". With "answer", the
 * test chooses what comes after the request of a port, and nothing is opened. What it throws is a refusal of the phone.
 */
export async function fakeAdbServer(
  t: Cleanable,
  fake: FakeAdb,
  { answer }: { answer?: (socket: Socket) => void } = {},
): Promise<{ address: ServerAddress; asked: string[] }> {
  const asked: string[] = [];
  const withLength = (text: string) => text.length.toString(16).padStart(4, '0') + text;
  const open = (serial: string, service: string): string => {
    const [, port, to = ''] = /^reverse:forward:norebind:tcp:localhost:(\d+);(tcp:\d+)$/.exec(service) ?? [];
    if (!port) return `FAIL${withLength(`unknown service: ${service}`)}`;
    try {
      fake.onLocalhost.add(fake.openReverse(serial, `tcp:${port}`, to));
      return `OKAYOKAY${withLength(port)}`;
    } catch (e) {
      return `OKAYFAIL${withLength((e as Error).message)}`;
    }
  };
  const server = createServer((socket) => {
    cleanUp(t, () => socket.destroy());
    let received = '';
    let serial: string | undefined;
    socket.on('error', () => {});
    socket.on('data', (data) => {
      received += String(data);
      for (;;) {
        const length = Number.parseInt(received.slice(0, 4), 16);
        if (!(received.length >= 4 + length)) return;
        const service = received.slice(4, 4 + length);
        received = received.slice(4 + length);
        if (serial === undefined) {
          serial = service.replace('host:transport:', '');
          const isThere = serial in fake.phones;
          socket.write(isThere ? 'OKAY' : `FAIL${withLength(`device '${serial}' not found`)}`);
          if (!isThere) socket.end();
          continue;
        }
        asked.push(`${serial} ${service}`);
        if (!answer) {
          socket.end(open(serial, service));
          continue;
        }
        try {
          answer(socket);
        } catch (e) {
          socket.end(`OKAYFAIL${withLength((e as Error).message)}`);
        }
      }
    });
  });
  cleanUp(t, () => server.close());
  return { address: { host: '127.0.0.1', port: await listenOnLocalhost(server, 0) }, asked };
}
