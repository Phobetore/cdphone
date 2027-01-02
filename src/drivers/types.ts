import type { ErrorBody } from '../core/errors.js';
import type { AndroidKey } from '../pages/keys.js';

export interface Capabilities {
  cdp: boolean;
  eval: boolean;
  screenshot: Array<'page' | 'screen'>;
  touch: 'real' | 'synthetic' | 'none';
}

export interface DeviceStatus {
  serial: string;
  label: string;
  driver: 'local' | 'android';
  state: 'ready' | 'unauthorized' | 'offline' | 'locked' | 'no_browser' | 'unavailable';
  hint?: string;
  /** The browsers installed on a phone that cdphone does not drive yet, if there are any. */
  otherBrowsers?: string[];
  /**
   * Set when the state is "unavailable", on a phone where there is no browser to open, and on a computer that is ready
   * when only some of its browsers could start.
   */
  error?: ErrorBody;
}

export interface TargetDescriptor {
  id: string;
  driver: 'local' | 'android';
  serial: string;
  browser: { slug: string; name: string; version: string; package?: string };
  /** Set when it has no window: nobody can see its pages, nor answer them. */
  headless?: true;
  capabilities: Capabilities;
}

export interface TargetHandle {
  readonly descriptor: TargetDescriptor;
  /** What its device is called. Absent when this is not enough to tell the browser from another one of this device. */
  readonly deviceName?: string;
  /**
   * "http://127.0.0.1:<port>", where the browser answers. Ask again before each connection: a phone that was unplugged
   * can come back on another port.
   */
  cdpBase(): Promise<string>;
  /**
   * Turns the screen on, unless something has used the device in the last seconds: its screen then stays on, as long as
   * the user does not turn it off. To be called before each use. With "isForced", does it in any case.
   */
  wake(isForced?: boolean): Promise<void>;
  /**
   * Presses a key of the device itself. "back" can close the browser: what comes behind it does not get the next one.
   * Absent when the browser runs on this computer.
   */
  pressKey?(key: AndroidKey): Promise<void>;
  /** Whether the screen is locked or off at this moment. It then cannot be captured, and neither can the page. */
  isLocked(): Promise<boolean>;
  /**
   * Makes a port of the localhost of the device lead to a port of this computer until the driver stops, even if the
   * device is unplugged in the meantime. Gives the port of this computer where it leads: it has the same number as on
   * the device when another tool has opened it already. Rejects when the device refuses. Absent when the browser runs
   * on this computer.
   */
  reverse?(port: number, hostPort: number): Promise<number>;
  /**
   * Brings the application of the browser in front of the others, with the tab that it was showing. Absent when it has
   * none, as on this computer.
   */
  bringToFront?(): Promise<void>;
  /** Whether this application can be seen on the screen, or undefined when the device does not say. */
  isInFront?(): Promise<boolean | undefined>;
  /** Opens an address without the DevTools Protocol. */
  openUrl(url: string): Promise<void>;
  deviceInfo(): Promise<Record<string, unknown>>;
  /** A PNG image of the whole screen. */
  screenCapture(): Promise<Buffer>;
}

export interface ScanResult { devices: DeviceStatus[]; targets: TargetDescriptor[] }

export interface Driver {
  readonly name: 'local' | 'android';
  start(): Promise<void>;
  /**
   * Rejects only when no device can be looked at. A problem with one device is reported in its status. A phone that is
   * slow to answer is given as it was last seen, so as not to delay the others.
   */
  scan(): Promise<ScanResult>;
  acquire(id: string): Promise<TargetHandle>;
  /**
   * Tells that something uses a device from now on, until the function that it gives is called. The screen of a phone
   * stays on for this time and ten minutes more.
   */
  use?(serial: string): () => void;
  /**
   * Does the same on every device, even those that come later. The two ports are the same by default. A device that
   * refuses says so in its status.
   */
  reverse?(port: number, hostPort?: number): Promise<void>;
  /**
   * Opens a browser on a device where it is not running: the one with this slug, or else the one that suits best. Gives
   * the id of its target, which the scans that follow find once the browser is ready.
   */
  openBrowser?(serial: string, slug?: string): Promise<{ id: string; name: string }>;
  /**
   * Releases every device, whatever goes wrong with one of them. It then rejects if a phone could not get its own
   * settings back: the driver has stopped all the same, and the user has to be told.
   */
  stop(): Promise<void>;
}
