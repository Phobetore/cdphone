import assert from 'node:assert/strict';
import { request } from 'node:http';
import type { TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Adb, type Exec } from '../../src/adb/adb.js';
import type { ServerAddress } from '../../src/adb/server.js';
import { DEFAULTS, type Config, type DeepPartial } from '../../src/core/config.js';
import { ToolError, type ErrorBody } from '../../src/core/errors.js';
import { createAndroidDriver } from '../../src/drivers/android.js';
import type { Driver } from '../../src/drivers/types.js';
import { callService } from '../../src/service/client.js';
import type { ListedTarget } from '../../src/service/registry.js';
import { startService } from '../../src/service/server.js';
import { chromeOrSkip, sharedChrome } from './chrome.js';
import { cleanUp } from './cleanup.js';
import { FakeAdb, type FakePhone } from './fake-adb.js';
import { freePort } from './network.js';
import { setEnv, tempDir } from './system.js';

export const SERIAL = 'R5CT1234';
export const PHONE = `${SERIAL}:chrome`;

/** A configuration that uses no fixed port. Without a browser to launch, the one of this computer is left out. */
export async function testConfig(chromePath: string | undefined, changes: DeepPartial<Config> = {}): Promise<Config> {
  const { serve, gateway, local, android, aliases } = changes;
  return {
    ...structuredClone(DEFAULTS),
    serve: { ...DEFAULTS.serve, port: 0, ...serve } as Config['serve'],
    gateway: { ...DEFAULTS.gateway, basePort: await freePort(), ...gateway } as Config['gateway'],
    local: { ...DEFAULTS.local, enabled: chromePath !== undefined, chromePath: chromePath ?? null, ...local } as
      Config['local'],
    android: { ...DEFAULTS.android, enabled: false, ...android } as Config['android'],
    aliases: { ...aliases } as Config['aliases'],
  };
}

/** A service that is stopped at the end of the test, and the means to send it commands like another program. */
export async function runService(
  t: TestContext,
  config: Config,
  { home = tempDir(t), ...means }: {
    drivers?: Driver[]; adbExec?: Exec; adbServer?: ServerAddress; home?: string;
  } = {},
) {
  setEnv(t, { CDPHONE_HOME: home });
  const lines: string[] = [];
  const starting = startService({ config, cwd: home, ...means, log: (line) => { lines.push(line); } });
  cleanUp(t, () => starting.then((service) => service.stop(), () => {}));
  const service = await starting;

  const ask = (command: string, body: object = {}) => callService<any>(command, body, { timeoutMs: 60_000 });
  const call = async (command: string, body: object = {}) => {
    const answer = await ask(command, body);
    if (answer.ok) return answer.data;
    throw new ToolError(answer.error.code, answer.error.message, answer.error);
  };
  const failure = async (command: string, body: object = {}): Promise<ErrorBody> => {
    const answer = await ask(command, body);
    if (!answer.ok) return answer.error;
    throw new Error(`${command} succeeded: ${JSON.stringify(answer.data)}`);
  };
  const targets = async (): Promise<ListedTarget[]> => (await call('devices')).targets;
  /** Sends a command, and gives the means to leave before its answer, like a client stopped with Ctrl-C. */
  const begin = (command: string, body: object): { leave(): void } => {
    const { controlPort: port, token } = service;
    const headers = { authorization: `Bearer ${token}` };
    const req = request({ host: '127.0.0.1', port, path: `/v1/${command}`, method: 'POST', agent: false, headers });
    req.on('error', () => {}).end(JSON.stringify(body));
    return { leave: () => { req.destroy(); } };
  };
  return { service, config, home, lines, ask, call, failure, targets, begin };
}

/** Waits until an expression is true in the page, which may still be on its way from one address to another. */
function untilTrue(valueOf: (expression: string) => Promise<unknown>) {
  return async (expression: string): Promise<void> => {
    for (const deadline = Date.now() + 30_000; ; await sleep(20)) {
      const isTrue = await valueOf(expression).catch((e: ToolError) => {
        if (e.code !== 'page_exception') throw e;
      });
      if (isTrue) return;
      assert.ok(Date.now() < deadline, `never true: ${expression}`);
    }
  };
}

/** A service with the browser of this computer only. Its target is "local:default", unless the backend is changed. */
export async function localService(t: TestContext, changes: DeepPartial<Config> = {}) {
  const chromePath = chromeOrSkip(t);
  if (!chromePath) return undefined;
  const running = await runService(t, await testConfig(chromePath, changes));
  const target = `local:${running.config.local.backends[0]}`;
  const valueOf = async (expression: string) => (await running.call('eval', { target, expression })).value;
  return { ...running, target, valueOf, until: untilTrue(valueOf) };
}

/** A service with one phone, whose browser is in truth the one that the test file shares. */
export async function phoneService(
  t: TestContext,
  opts: {
    phone?: Partial<FakePhone>; config?: DeepPartial<Config>; drivers?: Driver[]; home?: string; now?: () => number;
  } = {},
) {
  const chrome = await sharedChrome(t);
  if (!chrome) return undefined;
  const fake = new FakeAdb({ [SERIAL]: { sockets: { chrome_devtools_remote: chrome.port }, ...opts.phone } });
  const android = createAndroidDriver({ adb: new Adb(fake.exec, 5000), reversePorts: [], now: opts.now });
  const drivers = [android, ...opts.drivers ?? []];
  const running = await runService(t, await testConfig(undefined, opts.config), { drivers, home: opts.home });
  const valueOf = async (expression: string) => (await running.call('eval', { expression })).value;
  return { ...running, chrome, fake, phone: fake.phones[SERIAL]!, valueOf, until: untilTrue(valueOf) };
}
