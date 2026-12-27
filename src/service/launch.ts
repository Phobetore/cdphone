import type { Config } from '../core/config.js';
import { toToolError } from '../core/errors.js';
import { startService, type RunningService } from './server.js';

// Whoever reads the output may stop first. By default, Node would then end the process without a clean stop.
process.stderr.on('error', () => {});

export const log = (line: string) => { process.stderr.write(`${new Date().toISOString()} ${line}\n`); };

/** Starts the service in this process. A signal of the system, or "abandoned", then stops it cleanly. */
export async function launchService(
  { config, cwd, abandoned }: { config: Config; cwd: string; abandoned?: AbortSignal },
): Promise<RunningService> {
  // By default, Node ends the process: one oversight would cut off every phone.
  process.on('unhandledRejection', (e) => {
    log(`an unexpected failure was ignored: ${e instanceof Error && e.stack ? e.stack : toToolError(e).message}`);
  });
  const starting = startService({ config, cwd, log });
  const stop = (why: string) => {
    log(`stopping ${why}`);
    // The caller reports a start that fails.
    starting.then((service) => service.stop()).catch(() => {});
  };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'] as const) {
    // Not only the first time: by default, a second Ctrl-C would end the process before it has stopped the browser and
    // given the phones their settings back.
    process.on(signal, () => stop(`on ${signal}`));
  }
  abandoned?.addEventListener('abort', () => stop(`because ${abandoned.reason}`));
  const service = await starting;
  log(`the service is ready on port ${service.controlPort}`);
  void service.stopped.then(() => log('the service has stopped'));
  return service;
}
