import type { Adb, HeldCommand } from '../adb/adb.js';
import { ToolError, toToolError } from '../core/errors.js';
import { Queue } from '../core/queue.js';
import { quoteForPosix } from '../core/shell.js';
import type { Saved } from '../core/state.js';
import { isUnreachable } from './phones.js';

const STAY_ON = 'global stay_on_while_plugged_in';
// Emulators of the same version all have the same "ro.serialno".
const PHONE_ID = 'secure android_id';
/** What keeps the screen on while a computer charges the phone. The setting adds up such values, one for each plug. */
const USB = 2;
/** How long the screen of a phone stays on once nothing uses it any more. */
const IDLE_LIMIT_MS = 10 * 60_000;
const RETRY_DELAY_MS = 10_000;
const KEPT_ON = 'cdphone-kept-on';
const GIVEN_BACK = 'cdphone-given-back';
const DONE = 'cdphone-done';

/** The screen setting of one phone, which has two serial numbers when it is connected by USB and over Wi-Fi. */
interface Setting {
  /** The value to give back, as long as the phone may have that of cdphone. */
  original?: string;
  /** What to call the phone once it is gone. */
  name?: string;
  /** What keeps the screen on. "own" is for a phone that does it by its own setting. */
  keeper?: HeldCommand | 'own';
  /** The connections of a phone take turns: one must not read as original the value that the other has just set. */
  readonly turns: Queue;
}

export interface ScreensOptions {
  adb: Adb;
  /** Where the value of each phone is kept while it is changed, by the identifier of the phone in Android. */
  savedSettings?: Saved<string>;
  /** The same for what these phones are called. */
  savedNames?: Saved<string>;
  log?: (line: string) => void;
}

/** What the phones got back, by their names, and what is still to be given back to each of the others. */
export interface GivenBack { restored: string[]; problems: ToolError[] }

/**
 * Keeps the screens of the phones on while something uses them. Each phone gives its own setting back by itself: a
 * shell changes it, waits for the end of its input, then restores it. This end comes when cdphone asks for it, but also
 * when cdphone is killed, when the computer stops and when the cable is pulled out. The setting is kept in a file too,
 * for a phone where the shell could not do it, as when it restarts.
 */
export class Screens {
  /** By the identifier of the phone in Android. */
  readonly #settings = new Map<string, Setting>();
  readonly #screens: PhoneScreen[] = [];
  readonly #writing = new Queue();
  /** Whether the setting of every phone has to stay as it is from now on. */
  isStopped = false;

  constructor(private readonly opts: ScreensOptions, private readonly now: () => number) {}

  /** Learns what an earlier service has changed, and may have left so. */
  async load(): Promise<void> {
    const originals = await this.opts.savedSettings?.read() ?? {};
    const names = await this.opts.savedNames?.read() ?? {};
    for (const [id, original] of Object.entries(originals)) {
      if (isSetting(original)) this.#settings.set(id, { original, name: names[id], turns: new Queue() });
    }
  }

  /** The screen of the phone with this serial number. "nameOf" gives what the phone is called. */
  add(serial: string, nameOf: () => string): PhoneScreen {
    const screen = new PhoneScreen(serial, nameOf, this, this.now);
    this.#screens.push(screen);
    return screen;
  }

  /** Gives every phone its setting back, and changes none any more. "cause" is what prevents all the connections. */
  async stop(nameOf: (serial: string) => string, cause?: ToolError): Promise<GivenBack> {
    this.isStopped = true;
    await Promise.all(this.#screens.map(({ idle }) => idle));
    const outcomes = await Promise.all(this.#changed.map(async (setting) => {
      const serials = this.#screens.filter((screen) => screen.setting === setting).map(({ serial }) => serial);
      const name = serials.map(nameOf).join(', ') || (setting.name ?? 'that was changed');
      try {
        const outcome = await this.giveBack(setting, serials);
        return outcome instanceof ToolError ? keepsItsScreenOn(name, cause ?? outcome, cause?.hint) : outcome && name;
      } catch (e) {
        return toToolError(e);
      }
    }));
    return {
      restored: outcomes.filter((outcome) => typeof outcome === 'string'),
      problems: outcomes.filter((outcome) => outcome instanceof ToolError),
    };
  }

  /** Whether some phone may have the value of cdphone. */
  get hasChanged(): boolean {
    return this.#changed.length > 0;
  }

  get #changed(): Setting[] {
    return [...this.#settings.values()].filter(({ original }) => original !== undefined);
  }

  async settingOf(serial: string): Promise<Setting> {
    const answer = await this.#read(serial, PHONE_ID, (value) => /^\w+$/.test(value));
    const id = answer === 'null' ? serial : answer;
    const setting = this.#settings.get(id) ?? { turns: new Queue() };
    this.#settings.set(id, setting);
    return setting;
  }

  isUsed(setting: Setting): boolean {
    return this.#screens.some((screen) => screen.setting === setting && screen.isUsed);
  }

  /** "name" is what to call the phone once it is gone. Does nothing when its screen is kept on already. */
  keepOn(setting: Setting, serial: string, name: string): Promise<void> {
    return setting.turns.add(async () => {
      if (isKept(setting)) return;
      setting.name = name;
      const value = await this.#read(serial, STAY_ON, isSetting);
      // That of cdphone is what an earlier keeper has left there. Any other one is that of the user.
      if (setting.original === undefined || value !== String(USB)) {
        const isEnough = (Number(value) & USB) !== 0;
        // Saved before the change: if the phone cannot restore it, the next service still knows it.
        await this.#note(setting, isEnough ? undefined : value);
        if (isEnough) {
          setting.keeper = 'own';
          return;
        }
      }
      try {
        setting.keeper = await this.opts.adb.hold(serial, keepOnCommand(setting.original!), KEPT_ON);
      } catch (e) {
        // A phone that refuses keeps its own value, and then has nothing to get back.
        if (toToolError(e).code === 'internal') await this.#restore(setting, [serial]).catch(() => {});
        throw e;
      }
      this.opts.log?.(`${serial}: its screen stays on while it is used`);
    });
  }

  /**
   * Gives a phone its own value back, through one of its connections if the keeper cannot do it, unless the user has
   * changed it meanwhile. Tells whether the phone still had that of cdphone, or what has kept it from being asked.
   */
  giveBack(setting: Setting, serials: string[]): Promise<boolean | ToolError> {
    return setting.turns.add(() => this.#restore(setting, serials));
  }

  async #restore(setting: Setting, serials: string[]): Promise<boolean | ToolError> {
    const { keeper, original } = setting;
    setting.keeper = undefined;
    if (original === undefined) return false;
    let output = keeper && keeper !== 'own' ? await keeper.release().catch(() => '') : '';
    // Without its last word, the phone may not have gone to the end.
    if (!output.includes(DONE)) {
      const answer = await this.#shellOnAny(serials, giveBackCommand(original));
      if (answer instanceof ToolError) return answer;
      output = answer;
    }
    await this.#note(setting, undefined);
    const wasChanged = output.includes(GIVEN_BACK);
    if (wasChanged) this.opts.log?.(`${serials.join(', ')}: its screen has its own setting back`);
    return wasChanged;
  }

  async #note(setting: Setting, original: string | undefined): Promise<void> {
    const before = setting.original;
    if (original === before) return;
    setting.original = original;
    try {
      await this.#write(this.opts.savedSettings, (changed) => changed.original);
    } catch (e) {
      setting.original = before;
      throw e;
    }
    // The phones get their setting back even if this fails.
    await this.#write(this.opts.savedNames, ({ name }) => name).catch(() => {});
  }

  /** One write at a time, so that the last one holds every phone. */
  #write(file: Saved<string> | undefined, valueOf: (setting: Setting) => string | undefined): Promise<void> {
    return this.#writing.add(async () => {
      const values: Record<string, string> = {};
      for (const [id, setting] of this.#settings) {
        const value = setting.original === undefined ? undefined : valueOf(setting);
        if (value !== undefined) values[id] = value;
      }
      await file?.write(values);
    });
  }

  async #read(serial: string, name: string, isValid: (value: string) => boolean): Promise<string> {
    const value = (await this.opts.adb.shell(serial, `settings get ${name}`)).trim();
    if (!isValid(value)) throw new Error(`"settings get ${name}" answered "${value}"`);
    return value;
  }

  /** Tries the connections of a phone until the command succeeds on one. Gives the last problem if none works. */
  async #shellOnAny(serials: string[], command: string): Promise<string | ToolError> {
    let problem = new ToolError('device_offline', 'it is not connected, or has not accepted this computer');
    for (const serial of serials) {
      try {
        return await this.opts.adb.shell(serial, command);
      } catch (e) {
        problem = toToolError(e);
      }
    }
    return problem;
  }
}

/** The screen of a phone, through one of its connections. */
export class PhoneScreen {
  setting?: Setting;
  /** What the user has to know of it, if anything. */
  problem?: string;
  /** Whether the setting is that of the phone that is connected now: two emulators can have the same serial number. */
  #isCurrent = false;
  /** What uses the phone at this moment: the commands, and the scripts connected to its ports. */
  readonly #users = new Set<object>();
  /** When the last of them has ended. */
  #leftAt = -Infinity;
  #retryAt = -Infinity;
  #settling: Promise<void> | undefined;

  constructor(
    readonly serial: string,
    private readonly nameOf: () => string,
    private readonly screens: Screens,
    private readonly now: () => number,
  ) {}

  get isUsed(): boolean {
    return this.#users.size > 0 || this.now() - this.#leftAt < IDLE_LIMIT_MS;
  }

  /** Keeps the screen on from now on, until the function that it gives is called, and for some time after. */
  use(): () => void {
    const user = {};
    this.#users.add(user);
    // Nobody waits for it: a screen that has just been woken stays on for much longer than this takes.
    this.settle().catch(() => {});
    return () => { if (this.#users.delete(user)) this.#leftAt = this.now(); };
  }

  /**
   * Keeps the screen on if something uses the phone. Otherwise, gives back what cdphone has changed there, even before
   * this service. Costs nothing when there is nothing to do. Only rejects when the phone is out of reach.
   */
  settle(): Promise<void> {
    this.#settling ??= this.#settle().finally(() => { this.#settling = undefined; });
    return this.#settling;
  }

  /** Resolves once nothing more is being changed. */
  get idle(): Promise<void> {
    return Promise.resolve(this.#settling).catch(() => {});
  }

  /** To be called when the phone is gone. Whoever plugs it in again may want it for something else. */
  forget(): void {
    this.#isCurrent = false;
    this.#users.clear();
    this.#leftAt = -Infinity;
    this.#retryAt = -Infinity;
    this.problem = undefined;
  }

  async recognize(): Promise<Setting> {
    if (!this.#isCurrent || !this.setting) this.setting = await this.screens.settingOf(this.serial);
    this.#isCurrent = true;
    return this.setting;
  }

  async #settle(): Promise<void> {
    const { isUsed, screens, serial, setting: last } = this;
    if (screens.isStopped || this.now() < this.#retryAt) return;
    if (!isUsed && !last?.keeper && !screens.hasChanged) return;
    if (isUsed && last?.keeper && !isKept(last)) {
      // It has just ended, and the phone may not have its setting back yet: this must not undo what the next one does.
      last.keeper = undefined;
      this.#retryAt = this.now() + RETRY_DELAY_MS;
      return;
    }
    try {
      const setting = await this.recognize();
      if (isUsed) await screens.keepOn(setting, serial, this.nameOf());
      else if (!screens.isUsed(setting)) {
        const outcome = await screens.giveBack(setting, [serial]);
        if (outcome instanceof ToolError) throw outcome;
      }
      this.problem = undefined;
    } catch (e) {
      const error = toToolError(e);
      if (isUnreachable(error)) throw error;
      this.#retryAt = this.now() + RETRY_DELAY_MS;
      this.problem = `The screen of the phone may ${isUsed ? 'turn off' : 'stay on'}: ${error.message}.`;
    }
  }
}

/**
 * For the shell of a phone, which gets a signal when the connection is lost. It leaves it aside, as it has to go on
 * once its input ends.
 */
export function keepOnCommand(original: string): string {
  return `trap '' HUP; settings put ${STAY_ON} ${USB} || exit; echo ${KEPT_ON}; cat >/dev/null; `
    + giveBackCommand(original);
}

/** A value that the user has chosen meanwhile stays. A phone that does not say which one it has gets its own back. */
export function giveBackCommand(original: string): string {
  const restore = original === 'null' ? `settings delete ${STAY_ON}`
    : `settings put ${STAY_ON} ${quoteForPosix(original)}`;
  return `case "$(settings get ${STAY_ON})" in ${USB}|'') ${restore} && echo ${GIVEN_BACK};; esac && echo ${DONE}`;
}

/** What to say of a phone that may not have its own value. "remedy" is what to do before it can be reached. */
function keepsItsScreenOn(name: string, { code, message }: ToolError, remedy?: string): ToolError {
  const consequence = `The phone ${name} may keep its screen on while it is plugged in`;
  if (code === 'device_offline') {
    return new ToolError(code, `${consequence}. Its setting could not be checked: ${message}`, {
      hint: 'A phone gives it back by itself once it is unplugged. To make sure, plug it in, then run "cdphone down" '
        + 'again.',
    });
  }
  const retry = remedy === undefined ? 'Plug the phone in, then run "cdphone down" again.'
    : `${remedy} Then plug the phone in, and run "cdphone down" again.`;
  return new ToolError(code, `${consequence}. Its setting was not restored: ${message}`, {
    hint: `${retry} If this fails again, change "Stay awake" in the developer options of the phone.`,
  });
}

function isKept({ keeper }: Setting): boolean {
  return keeper === 'own' || keeper?.isOver === false;
}

/** The values of this setting are numbers, or "null" when it was never set. */
function isSetting(value: string): boolean {
  return /^(?:\d+|null)$/.test(value);
}
