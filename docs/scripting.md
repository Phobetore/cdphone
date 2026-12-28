# Use cdphone in a script

There are two ways, and they can be mixed: run the commands and read their JSON, or connect a library to the port of
the browser.

## Run the commands

When the output is not a terminal, each command prints one line of JSON and ends with an
[exit code](commands.md#results-and-exit-codes) that says what kind of problem it met. This Node.js script opens a page
and fails if it has written an error in its console:

```js
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

async function cdphone(...args) {
  const { stdout } = await run('cdphone', args, { shell: process.platform === 'win32' }).catch((e) => e);
  const { ok, data, error } = JSON.parse(stdout);
  if (!ok) throw new Error(`${error.message}. ${error.hint}`);
  return data;
}

await cdphone('open', 'https://example.com');
const { entries } = await cdphone('console');
const errors = entries.filter(({ kind }) => kind === 'error' || kind === 'exception');
console.log(errors.map(({ text }) => text).join('\n') || 'No error');
process.exitCode = errors.length > 0 ? 1 : 0;
```

On Windows, `shell` is needed because npm installs commands as `.cmd` files. It also means that the arguments go through
a shell: for anything longer than a word, write the JavaScript in a file and use `cdphone eval --file check.js`.

In a shell script, `jq` reads the same answers:

```sh
cdphone open https://example.com
cdphone eval "document.querySelectorAll('img').length" | jq .data.value
```

Give `--timeout` to a command that may take long, and look at `retryable` in the error before you try again.

## Puppeteer, Playwright and others

Each target has a port of this computer that answers like a Chrome started with `--remote-debugging-port`.
`cdphone devices` shows it:

```console
$ cdphone devices
DEVICE  NAME     STATE
local   This PC  ready

TARGET         ALIAS  BROWSER               PORT
local:default  -      Chrome 151.0.7922.34  9222
```

A target keeps its port from one start of the service to the next, so a script can keep the address.

With [Puppeteer](https://pptr.dev) (`npm install puppeteer-core`):

```js
import puppeteer from 'puppeteer-core';

const browser = await puppeteer.connect({ browserURL: 'http://127.0.0.1:9222', defaultViewport: null });
const page = await browser.newPage();
await page.goto('https://example.com');
await page.screenshot({ path: 'page.png' });
await page.close();
await browser.disconnect();
```

With [Playwright](https://playwright.dev) (`npm install playwright-core`):

```js
import { chromium } from 'playwright-core';

const browser = await chromium.connectOverCDP('http://127.0.0.1:9222');
const [context] = browser.contexts();
const page = await context.newPage();
await page.goto('https://example.com');
await page.screenshot({ path: 'page.png' });
await page.close();
await browser.close();
```

[examples/witness-bench.mjs](../examples/witness-bench.mjs) does the same with nothing but Node.js: it opens a tab,
loads a scene, touches it, takes a screenshot and closes the tab.

```console
$ cdphone up --serve examples/pages
$ node examples/witness-bench.mjs 9222 http://localhost:4780/scene.html
{"ok":true,"renderer":"ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)","pixel":[102,153,51,255],"screenshotBytes":3265,"consoleLines":1,"touchSeen":true}
```

### What differs on a phone

- When the browser does not open a tab for `/json/new`, cdphone uses `Target.createTarget`, or else asks Android to open
  the address.
- `Emulation.setDeviceMetricsOverride` succeeds but does nothing, so that the page keeps the size of the real screen.
  Set [`gateway.metricsOverride`](configuration.md) to change this.
- The phone is woken before a message that follows 10 seconds of silence.
- When the browser is behind another application, it is brought to the front before `Page.bringToFront`, an image, a
  click or a touch. Its pages draw nothing until then. If it does not come within about five seconds, the script gets an
  error that says so, and cdphone waits five more seconds before it tries again.
- When the cable is unplugged, the connections are closed. Once the phone is back, connect again to the same port.

## Let the page help

A page can say when it is ready, and describe its own state. Scripts then no longer have to guess how long to wait.
See [Page hooks](page-hooks.md).
