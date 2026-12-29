import { Adb, findAdb, realExec } from '../adb/adb.js';
import { loadConfig } from '../core/config.js';
import { doctorExitCode, runDoctor, type CheckResult } from '../doctor/checks.js';
import { callService } from '../service/client.js';
import type { Flags } from './args.js';
import type { Output } from './commands.js';
import { findSelector } from './details.js';
import { activityOf, checkLines, verdictLines } from './views/doctor.js';

/** Runs the checks. In a terminal, prints each result as it comes, then what to conclude. */
export async function doctor(
  { target: named, timeoutMs }: Flags,
  out: Output,
): Promise<{ checks: CheckResult[]; exitCode: number }> {
  const config = await loadConfig(process.cwd(), { timeouts: { commandMs: timeoutMs } }, out.warn);
  const target = named ?? config.target ?? undefined;
  const { android, timeouts: { adbMs, commandMs } } = config;
  const adbPath = findAdb(android.adbPath);
  const adb = adbPath === null ? null : new Adb(realExec(adbPath), Math.min(adbMs, commandMs));
  /** What the command to try has to give to -t, as far as is known without the service. */
  let choice: string | undefined;
  const checks = await runDoctor({
    config,
    adb,
    call: callService,
    target,
    onStart: (id) => out.wait(activityOf(id)),
    onResult: (result) => { if (out.style) void out.print(checkLines(result, out.style).join('\n')); },
    onChoice: (selector) => { choice = selector; },
  });
  const exitCode = doctorExitCode(checks);
  const { style } = out;
  if (style) {
    // The command to try has to work as it is. The checks have just looked for the browsers that are not open.
    const isClosed = checks.some(({ id, skipped }) => id === 'browsers' && skipped);
    const isKnown = target !== undefined || exitCode !== 0;
    const selector = isKnown ? named : (isClosed && choice) || await findSelector().catch(() => choice);
    await out.print(verdictLines(checks, selector, style).join('\n'));
  }
  return { checks, exitCode };
}
