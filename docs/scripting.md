# Use cdphone in a script

There are two ways, and they can be mixed: run the commands and read their JSON, or connect a library to the port of
the browser.

Save the scripts below in a file whose name ends with `.mjs`, such as `check.mjs`, and run it with `node check.mjs`.

## Run the commands

When the output is not a terminal, each command prints one line of JSON and ends with an
[exit code](commands.md#results-and-exit-codes) that says what kind of problem it met. This Node.js script opens a page
and fails if it has written an error in its console:

```js
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const isWindows = process.platform === 'win32';

async function cdphone(...args) {
  const quoted = isWindows ? args.map((arg) => `"${arg}"`) : args;
  const { stdout } = await run('cdphone', quoted, { shell: isWindows }).catch((e) => e);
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

Without a phone, set the environment variable `CDPHONE_TARGET` to `local`, and it uses the browser of this computer.

On Windows, `shell` is needed because npm installs commands as `.cmd` files. The arguments then go through a shell, even
the addresses. Between double quotes, it leaves a space or a `&` alone, but neither a `"` nor something like `%PATH%`.
So write your JavaScript in a file, for `cdphone eval --file check.js`, and never pass a text that comes from somewhere
else, such as an address that a user gives: it could run another command. To type such a text, write it on the standard
input of `cdphone type --file -`, then close this input: the command waits for its end.

In a shell script, `jq` reads the same answers:

```sh
cdphone open https://example.com
cdphone eval "document.querySelectorAll('img').length" | jq .data.value
```

Give `--timeout` to a command that may take long, and look at `retryable` in the error before you try again.

## Puppeteer, Playwright and others

Each target has a port of this computer that answers like a Chrome started with `--remote-debugging-port`. It is open
while the service runs, so start it with `cdphone up` first. `cdphone devices` shows which port is whose:

```console
$ cdphone devices

  ● Pixel 8         R5CT1234
    └ Chrome 151    -t R5CT1234   127.0.0.1:9222
  ● This computer   local
    └ Chrome 151    -t local      127.0.0.1:9322

  Without -t, the commands go to Chrome on Pixel 8.
```

The first browser of a phone usually gets 9222, that of this computer 9322, and the first WebView 9422, or the next free
port. A target then keeps its port from one start of the service to the next, so a script can keep the address.

To look at a page with the DevTools of Chrome, open `http://127.0.0.1:9222/json/list` in Chrome on your computer, then
copy the `devtoolsFrontendUrl` of this page into the address bar.

### Keep your own tabs and sessions safe

The browser of a phone is the one that you use every day, and all its tabs share the same cookies. A script connected to
its port can read, change and close all of them, and most libraries were written for a browser that nobody else uses:

- `browser.pages()` of Puppeteer and `context.pages()` of Playwright give **your** tabs too. The first one is rarely
  that of the script: `goto()` would replace your page, and a loop that closes them would close everything.
- `browser.close()` of Puppeteer asks the whole browser to close, with all of its tabs. End with `browser.disconnect()`.
  That of Playwright only disconnects, and leaves open the pages that `context.newPage()` has opened.
- `context.clearCookies()` of Playwright signs you out of **every** site, and `context.storageState()` writes your
  sessions in a file. Do not call them there. `route()` and `addInitScript()` of that context act in your tabs too.

To avoid all of this, from the safest to the lightest:

1. Install a second browser on the phone, such as Chrome Beta, and use it for tests only. `cdphone devices` gives its
   port, and its name for `-t`.
2. Give your site a name of its own under `.localhost`, such as `http://tests.localhost:5173`. It reaches your computer
   like `localhost`, and has cookies and storage of its own.
3. Only use the pages that the script has opened itself, with `newPage()`, and close them one by one with
   `page.close()`, as below.

In the two scripts below, `9222` is the port of the phone. Without a phone, write `9322`, that of this computer.
Playwright also has a [support of Android](https://playwright.dev/docs/api/class-android) of its own, which is
experimental and needs a flag turned on in Chrome. Through this port, it needs none.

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

[examples/raw-cdp.mjs](../examples/raw-cdp.mjs) does the same with nothing but Node.js: it opens a tab,
loads a scene, touches it, takes a screenshot and closes the tab. Here in the browser of this computer:

```console
$ cdphone up --serve examples/pages
$ node examples/raw-cdp.mjs 9322 http://localhost:4780/scene.html
{"ok":true,"renderer":"ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)","pixel":[102,153,51,255],"screenshotBytes":3265,"consoleLines":1,"touchSeen":true}
```

cdphone itself takes care of two things. A tab of yours that opens a window never waits for a script, even one that is
paused in a debugger or killed. And your downloads stay in the usual directory of the phone while Playwright is
connected.

### What differs on a phone

- When the browser does not open a tab for `/json/new`, cdphone uses `Target.createTarget`, or else asks Android to open
  the address.
- `Emulation.setDeviceMetricsOverride` succeeds but does nothing, so that the page keeps the size of the real screen.
  Set [`gateway.metricsOverride`](configuration.md) to change this.
- The phone is woken before a message when neither a script nor a command has used it for 10 seconds. Its screen stays
  on while a script is connected, and for 10 minutes after.
- When the browser is behind another application, it is brought to the front before `Page.bringToFront`, an image, a
  touch, a click, or a move of the mouse. Its pages draw nothing until then. If it does not come within about five
  seconds, the script gets an error that says so, and cdphone waits five more seconds before it tries again.
- Puppeteer and Playwright wait for the page to draw before they click. When the browser can have been left behind
  another application, call `page.bringToFront()` first: the click would otherwise wait for good.
- A file that a script downloads goes where the phone puts all of its downloads, whatever the directory that the script
  asks for, as the browser has a single one for all of its tabs. Playwright still tells of the download and of its end,
  but `saveAs()` finds no file. Get it with `context.request.get(download.url())` instead.
- Some browsers keep pages of their own that have no address and answer nothing. They are left out of the lists and of
  what a script is told of, as Playwright would wait for them until it gives up.
- When the cable is unplugged, the connections are closed. Once the phone is back, connect again to the same port.

## Let the page help

A page can say when it is ready, and describe its own state. Scripts then no longer have to guess how long to wait.
See [Page hooks](page-hooks.md).
