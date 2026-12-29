import type { DeviceStatus, Driver, TargetDescriptor } from '../drivers/types.js';
import type { ConsoleEntry } from '../pages/console.js';
import type { ElementInfo } from '../pages/elements.js';

export interface ListedTarget extends TargetDescriptor {
  /** The port of this computer where the target answers like a local Chrome, or null as long as it has none. */
  gatewayPort: number | null;
  alias?: string;
}

export interface ServiceStatus {
  version: string;
  pid: number;
  startedAt: string;
  controlPort: number;
  /** "isImplicit" is set when the directory is only that of a file to open. What is hidden in it is then refused. */
  serve: { dir: string; port: number; isImplicit?: true } | null;
  /** What it looks at, even when it finds nothing there. */
  drivers: Driver['name'][];
  targets: ListedTarget[];
  /** As the last scan has found them. Only given to a client that asks for them. */
  devices?: DeviceStatus[];
  /** Why no command can use the target that the client has given as its usual one, if so. */
  usualProblem?: string;
}

/** The "data" that the service gives for each command: what it has to give, and what the command line can read. */
export interface Answers {
  open: { url: string; status: number | null };
  eval: { type: string; value: unknown };
  /** "name" is that of the target, for the name of the file. */
  shot: { pngBase64: string; width: number; height: number; name: string };
  console: { entries: ConsoleEntry[]; cursor: number };
  info: { target: ListedTarget; device: Record<string, unknown>; page: unknown };
  type: { field: ElementInfo; length: number };
  key: object;
  /** Without "hit" when the page was too busy to say what was there. */
  touch: { hit?: ElementInfo | null };
  status: ServiceStatus;
  devices: { devices: DeviceStatus[]; targets: ListedTarget[] };
  shutdown: { warnings: string[] };
}
