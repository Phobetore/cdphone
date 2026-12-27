// The entry point of the service when it runs in a process of its own.
import type { Config } from '../core/config.js';
import { exitCodeFor, ToolError, toToolError } from '../core/errors.js';
import { launchService, log } from './launch.js';

const starter = new AbortController();
if (process.send) {
  // "cdphone up" stays connected until the service has answered it, then says so. If it ends before that, nobody knows
  // that this service exists.
  if (!process.connected) {
    log('not starting: the command that wanted the service has ended');
    process.exit(0);
  }
  const abandon = () => starter.abort('the command that started the service has ended');
  process.once('disconnect', abandon);
  process.once('message', () => {
    process.off('disconnect', abandon);
    process.disconnect();
  });
}

try {
  const service = await launchService({ ...readOptions(), abandoned: starter.signal });
  await service.stopped;
  // A phone that no longer answers can keep a connection open for a while.
  process.exit(0);
} catch (e) {
  const error = toToolError(e);
  const { code, message, hint } = error;
  log(`the service could not start (${code}): ${message}. ${hint}`);
  if (process.connected) {
    await new Promise((sent) => { process.send!(error.toBody(), undefined, undefined, sent); });
  }
  process.exit(exitCodeFor(code));
}

function readOptions(): { config: Config; cwd: string } {
  const text = process.env.CDPHONE_SERVICE_OPTS;
  if (!text) {
    const hint = 'Start the service with "cdphone up".';
    throw new ToolError('bad_usage', 'CDPHONE_SERVICE_OPTS is not set', { hint });
  }
  return JSON.parse(text) as { config: Config; cwd: string };
}
