# cdphone

cdphone is a command-line tool that lets scripts drive the browser of an Android phone over a USB cable: open a page,
run JavaScript in it, take a screenshot, read its console, touch it. It also gives each browser a port of this PC where
existing scripts for the Chrome DevTools Protocol can connect, as they would to a local Chrome.

The same commands work on a browser of the PC, so you can try cdphone without a phone.

**The Android side has only been tried against a simulated `adb` so far, never on a real phone.**
[docs/device-checklist.md](docs/device-checklist.md) lists what remains to be checked there.

## Example

`examples/pages/scene.html` draws a small WebGL2 scene and notes where it is touched. Here, the service was started with
`cdphone up --no-android --serve examples/pages`, and the page runs in the browser of the PC. This browser always has to
be named, with `--target local:default`. A phone does not, as long as it is the only one.

```console
$ cdphone open examples/pages/scene.html --wait --target local:default
http://localhost:4780/scene.html (200)

$ cdphone eval "document.title" --target local:default
Scene

$ cdphone touch swipe 200 300 200 100 --ms 250 --target local:default
Done.

$ cdphone eval "__cdphone.diagnostics().then((state) => state.touches)" --target local:default --json
{"ok":true,"target":"local:default","durationMs":2,"data":{"type":"object","value":[[200,300]]}}
```

`__cdphone` is an object that this page defines for scripts, and that any page can define: see
[docs/page-hooks.md](docs/page-hooks.md).

In a script, `--json` can be left out: when the output is not a terminal, each command prints its result as one line of
JSON.

## Installation

You need:

- Node.js 22 or later
- to use a browser of the PC: Chrome, Edge, Brave or Chromium
- to use a phone: `adb`, from the Android platform-tools

cdphone is not published on npm yet. Install it from the sources:

```sh
git clone https://github.com/Phobetore/cdphone.git
cd cdphone
npm ci
npm run build
npm link
```

`npm link` makes the `cdphone` command available in every directory. It runs the files of this clone, so keep it where
it is, and run `npm ci` and `npm run build` again after an update.

cdphone is developed on Windows 11. Nothing in it is meant to be specific to Windows, but it has not been used on macOS
or Linux yet.

## First try, without a phone

From the directory of the clone:

```sh
cdphone up --no-android --serve examples/pages
cdphone open examples/pages/scene.html --wait --target local:default
cdphone info --target local:default
cdphone shot --target local:default
cdphone down
```

`up` starts a service in the background, and returns once it is ready. The service launches one of the browsers
installed on the PC, without a window and with a temporary profile: your own windows, tabs and accounts are left alone.
It also serves the directory given with `--serve` at `http://localhost:4780/`. A service that already runs keeps the
options that it was started with. To change them, run `cdphone down` first.

`shot` prints the path of the image, which is in `cdphone-out/` unless you give another one with `--out`.

The scene needs WebGL2. On a PC without a graphics card, such as a virtual machine, `open` can fail with
`This browser has no WebGL2`. Chrome can then draw in software: run `cdphone down`, write this in `cdphone.config.json`,
and start again with `--target local:swiftshader` in place of `--target local:default`.

```json
{ "local": { "backends": ["swiftshader"] } }
```

If a step fails, `cdphone doctor --target local:default` looks for the reason and says what to do.

## First try, with a phone

1. Install `adb`: `winget install Google.PlatformTools` on Windows, `brew install android-platform-tools` on macOS,
   `sudo apt install adb` on Debian and Ubuntu. Then open a new terminal.
2. On the phone, enable the developer options (in most cases, tap the build number seven times in the "About phone"
   settings), then enable USB debugging there.
3. Connect the phone with a data cable, unlock it, accept the USB debugging request, and open Chrome.
4. Run:

   ```sh
   cdphone up --serve examples/pages
   cdphone doctor
   cdphone devices
   cdphone open examples/pages/scene.html --wait
   cdphone shot --source screen
   ```

`doctor` checks, in order, everything between the PC and the page. Each problem comes with what to do about it.

The phone loads the served files from its own `http://localhost:4780/`, through the cable: it needs no network, and the
page gets the features that browsers keep for secure addresses.

While the service runs, the screen of the phone stays on as long as it is plugged in. `cdphone down` gives this setting
its previous value back, and closes the ports of the PC that led to the phone. If the service was killed, run
`cdphone up`, then `cdphone down`, with the phone connected.

## Commands

| Command | What it does |
|---|---|
| `up [--serve <dir>]` | Starts the service. `--no-local` leaves out the browser of the PC, `--no-android` the phones. `--foreground` keeps the service in the terminal. |
| `down` | Stops the service, and gives the phones their settings back. |
| `doctor` | Looks for what prevents cdphone from working. It also runs without the service. |
| `status` | Describes the service: version, process, served directory, targets. |
| `devices` | Lists the phones, even those that cannot be used and why, and the targets with their ports. |
| `open <url or file>` | Opens an address, or a file of the served directory. `--wait` also waits until the page says that it is ready, `--wait-for <expr>` until an expression is true. |
| `eval <expr>` | Runs JavaScript in the page and gives its value. `--file <script.js>` reads it from a file. A promise is awaited, unless you add `--no-await` to start something long and get the answer at once. |
| `shot` | Saves a PNG of the page. `--source screen` captures the whole screen of a phone instead. `--out <file.png>` chooses the file. |
| `console` | Gives the messages and the errors of the page, and tells when it has crashed. `--since <seq>` only gives those that follow this number, which is the `cursor` of the previous answer. `--follow` goes on with the next ones as they come, one line of JSON for each, until you interrupt it or, with `--timeout`, until this time has passed. |
| `info` | Describes the device, the browser, the screen and the WebGL support that the page gets. |
| `touch` | `tap <x> <y>`, `hold <x> <y> --ms <n>`, `swipe <x1> <y1> <x2> <y2> --ms <n>` or `pinch <cx> <cy> <d0> <d1> --ms <n>`, in CSS pixels. A pinch goes from one distance between the fingers to another. |

All commands take these options:

- `--timeout <duration>` limits the time that the command can take: `500` (milliseconds), `30s` or `2m`.
- `--json` prints JSON even in a terminal.

`doctor` and the commands from `open` to `touch` also take `--target <id or alias>`, which chooses the browser.

`cdphone --help` gives the usage of all the commands, `cdphone <command> --help` that of one, and `cdphone --version`
the version.

### Targets

A target is one browser on one device, such as `R5CT1234:chrome` for a phone whose serial number is R5CT1234, or
`local:default` for the PC. On phones, cdphone finds Chrome, Brave, Samsung Internet, Edge, any other browser that
opens a DevTools socket, and the WebViews that their application allows to debug, as
`R5CT1234:webview:com.example.app`.

Without `--target`, a command uses the only target found on the phones. If there are several, it fails and lists them.
It never uses the browser of the PC instead: a script that means to test a phone should not pass somewhere else.

### The page in use

`cdphone open` loads the page in a tab of its own, which the next `open` uses again, and which stays there after
`cdphone down`. The other commands act on this page and on no other: once it has crashed, or its tab was closed, they
fail until the next `open`. `doctor` mentions such a page, but does not count it as a problem.

Before any `open`, they act on the most recent tab of the browser. On a phone, that can be one of your own tabs, so
start with `open`. `doctor` only computes `1+1` there.

A page hidden by another tab draws nothing and takes no touch, so each command brings its page to the front, except
`console` and `shot --source screen`, which shows the screen as it is. If a script of yours works
[through the port](#use-an-existing-devtools-script) at the same time, this hides its tab.

A WebView opens no tab. There, `open` loads the address in the page that the application shows.

### What eval can return

The value has to fit in JSON. On its own, a DOM node, a function, a `Map` or a `Date` is refused with an error that says
so, `NaN` comes as the text `"NaN"`, and a typed array comes as an array. Inside an object or an array, there is no
error, and these values are lost or changed without a word:

| Inside an object or an array | What you get | What to return instead |
|---|---|---|
| `NaN`, `Infinity` | `null` | their text: `Array.from(values, String)` |
| a typed array | `{"0":1,"1":2}` | an array: `Array.from(bytes)` |
| a DOM node, a function, a `Map`, a `Date` | `{}`, or nothing | the properties that you need |

```console
$ cdphone eval "[1, NaN, Infinity]" --target local:default --json
{"ok":true,"target":"local:default","durationMs":2,"data":{"type":"object","value":[1,null,null]}}

$ cdphone eval "Array.from([1, NaN, Infinity], String)" --target local:default --json
{"ok":true,"target":"local:default","durationMs":1,"data":{"type":"object","value":["1","NaN","Infinity"]}}
```

Windows PowerShell removes the double quotes that are inside an argument. Write the strings of your JavaScript with
single quotes, or use `--file`.

## Results and exit codes

The result is on the standard output, and the warnings are on the error output. The JSON is one line of ASCII: an accent
is written as `\u00e9`, which any JSON parser turns back into the character. A result has `ok`, `durationMs`, the
`target` when there is one, and either `data` or `error`:

```console
$ cdphone eval "missing.thing" --target local:default --json
{"ok":false,"target":"local:default","durationMs":2,"error":{"code":"page_exception","message":"Uncaught ReferenceError: missing is not defined","hint":"Fix the script error reported by the page. \"cdphone console\" shows what the page logged.","retryable":false,"details":{"text":"Uncaught ReferenceError: missing is not defined\n    at <anonymous>:1:1","line":1}}}
```

`hint` says what to do. `retryable` is true when the same command may succeed a little later.

| Exit code | Meaning | `error.code` |
|---|---|---|
| 0 | Success | |
| 1 | A check ran to its end and failed. No command does this yet. | `trial_failed` |
| 2 | Wrong command, option or configuration | `bad_usage`, `config_invalid` |
| 3 | The PC is not ready | `adb_not_found`, `chrome_not_found`, `service_not_running`, `port_in_use` |
| 4 | The device or its browser cannot be used | `no_device`, `device_unauthorized`, `device_offline`, `device_locked`, `browser_not_running`, `target_not_found`, `target_ambiguous` |
| 5 | Out of time | `timeout` |
| 6 | Error in the page. No command gives `webgl_context_lost` yet. | `page_exception`, `page_crashed`, `navigation_failed`, `webgl_context_lost` |
| 7 | This target cannot do that | `unsupported_on_target` |
| 70 | Bug in cdphone | `internal` |

`doctor` gives its list of checks in `data.checks` and ends with 3 if the first problem is on the PC, 4 if it is on the
phone or in the page, 0 if there is none. A check has found a problem when its `ok` and its `skipped` are both `false`.

A page that the server answers with an error, such as 404, has loaded all the same: `open` succeeds, gives the number in
`data.status`, and writes a warning.

### What each command returns

With the service of the first try running, the commands that a script reads most answer like this. Before the last two,
the first message of the page had already been read, and the page had then written `low on memory`:

```console
$ cdphone devices --json
{"ok":true,"durationMs":3,"data":{"devices":[{"serial":"local","label":"This PC","driver":"local","state":"ready"}],"targets":[{"id":"local:default","driver":"local","serial":"local","browser":{"slug":"default","name":"Chrome","version":"151.0.7922.34"},"capabilities":{"cdp":true,"eval":true,"screenshot":["page"],"touch":"synthetic","thermal":false},"gatewayPort":9222}]}}

$ cdphone open examples/pages/scene.html --wait --target local:default --json
{"ok":true,"target":"local:default","durationMs":512,"data":{"url":"http://localhost:4780/scene.html","status":200}}

$ cdphone shot --target local:default --json
{"ok":true,"target":"local:default","durationMs":92,"data":{"path":"P:\\cdphone\\cdphone-out\\shot-local-default-20261226-192153.png","width":764,"height":429,"bytes":2100}}

$ cdphone console --since 1 --target local:default --json
{"ok":true,"target":"local:default","durationMs":1,"data":{"entries":[{"seq":2,"ts":1798309314512.253,"kind":"warning","text":"low on memory","line":1}],"cursor":2}}

$ cdphone console --since 2 --target local:default --json
{"ok":true,"target":"local:default","durationMs":0,"data":{"entries":[],"cursor":2}}
```

| Command | Fields of `data` |
|---|---|
| `up`, `status` | `version`, `pid`, `startedAt`, `controlPort`, `serve` (its `dir` and its `port`, or `null` when nothing is served), `drivers` (`local` for the browser of the PC, `android` for the phones, without those left out) and `targets`. `up` adds `alreadyRunning`. |
| `down` | `wasRunning`, and `warnings` if it was: a list of what could not be cleaned up, such as the settings of a phone that is gone. |
| `doctor` | `checks`, each with `id`, `ok`, `skipped`, `detail` and, when it has found a problem, `code`, as in `error.code`, and `hint`. |
| `devices` | `devices`, each with `serial`, `label`, `driver`, `state` and, when there is something to do, `hint`. Also `targets`. |
| `open` | `url`, the address after any redirection, and `status`, the HTTP status, or `null` where there is none, as for `about:blank`. |
| `eval` | `type`, the JavaScript type, and `value`, which is `null` for `undefined`. With `--no-await`, a promise gives the type `promise` and the value `null`. |
| `shot` | `path`, the full path of the image, `width` and `height`, its size in pixels, and `bytes`, the size of the file. |
| `console` | `entries` and `cursor`. |
| `info` | `target`, `device` and `page`. |
| `touch` | Nothing: `{}`. |

- The `state` of a device is `ready`, `locked`, `no_browser`, `unauthorized`, `offline` or `unavailable`. The last one
  comes with an `error`, which looks like that of a command.
- In `targets`, `id` is what `--target` takes, and `gatewayPort` the port for your own scripts, or `null` as long as the
  target has none. `browser` gives the `name` and the `version`, `alias` the short name that you chose, if any, and
  `capabilities.screenshot` what `shot --source` accepts.
- An entry of the console has `seq`, its number, `ts`, its time in milliseconds since 1970, `kind` (`log`, `debug`,
  `info`, `warning`, `error`, `exception` or `browser`), `text` and, when they are known, `url` and `line`. With
  `--follow`, each line is one entry alone.
- The console keeps the last 5000 messages of a target, and fewer when they are very long: 25 million characters in all.
  A message of more than 100,000 characters is cut, and says so.
- Give the `cursor` of the console to the next `--since`. The numbers go on when another page is opened, and start again
  from 1 each time the service starts.
- In `info`, `device` has `manufacturer`, `model`, `androidVersion`, `sdk`, `soc`, `hardware`, `gles`, `density` and
  `size` for a phone, and `os`, `release`, `arch` and `cpu` for the PC. `page` has `userAgent`, `devicePixelRatio`,
  `screen`, `viewport`, `webgl2`, `webgl1` and `diagnostics`, which comes [from the page itself](docs/page-hooks.md).
  `webgl2.supported` tells whether WebGL2 works. If so, `webgl2.unmaskedRenderer` names what draws the page, next to
  its `version`, its `maxTextureSize`, its `extensions` and the `precision` of its shaders.

## Use an existing DevTools script

Each target has a port of the PC that answers like a Chrome started with `--remote-debugging-port`. `cdphone devices`
gives it, as `gatewayPort` in JSON:

```console
$ cdphone devices
DEVICE  NAME     STATE
local   This PC  ready

TARGET         ALIAS  BROWSER               PORT
local:default  -      Chrome 151.0.7922.34  9222
```

A target keeps its port from one start of the service to the next. Give `http://127.0.0.1:<port>` to your script.
[examples/witness-bench.mjs](examples/witness-bench.mjs) is such a script, and needs nothing but Node.js. It opens a
tab, loads the scene, touches it, takes a screenshot and closes the tab:

```console
$ node examples/witness-bench.mjs 9222 http://localhost:4780/scene.html
{"ok":true,"renderer":"ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)","pixel":[102,153,51,255],"screenshotBytes":3265,"consoleLines":1,"touchSeen":true}
```

`renderer` names what draws the page. Here, it is the software renderer of Chrome. It can also be a graphics card.

For a phone, the port makes up for a few differences:

- When the browser does not open a tab for `/json/new`, cdphone asks Android to open the address.
- `Emulation.setDeviceMetricsOverride` succeeds but does nothing, so that the page keeps the size of the real screen.
  Set `gateway.metricsOverride` to change this.
- The phone is woken before a message that follows 10 seconds of silence.
- When the cable is unplugged, the connections are closed. Once the phone is back, connect again to the same port.

## Configuration

cdphone reads `cdphone.config.json` in the directory where you run it. Every key is optional. These are the default
values:

```json
{
  "serve": { "dir": null, "port": 4780 },
  "gateway": { "basePort": 9222, "metricsOverride": "ignore", "raw": false },
  "local": { "enabled": true, "backends": ["default"], "chromePath": null, "headless": true },
  "android": { "enabled": true, "adbPath": null },
  "aliases": {},
  "trials": { "dir": null },
  "timeouts": { "commandMs": 30000, "openMs": 30000, "upMs": 20000, "adbMs": 10000 }
}
```

| Key | Meaning |
|---|---|
| `serve.dir`, `serve.port` | The directory to serve, as with `--serve`, and its port. |
| `gateway.basePort` | Each new target gets the first free port from this one up. |
| `gateway.metricsOverride` | What to do on a phone with a message that sets the size of the page: `ignore`, `pass` or `refuse`. |
| `gateway.raw` | Passes every byte between a script and the browser as it is, without any of the corrections above. |
| `local.backends` | Launches one browser of the PC for each of these values of Chrome's `--use-angle`, such as `["default", "swiftshader"]`. Their targets are `local:default` and `local:swiftshader`. |
| `local.chromePath` | The browser of the PC to use. The environment variable `CDPHONE_CHROME` does the same, when it is set before `cdphone up`. |
| `local.headless` | Set it to `false` to see the window of this browser. |
| `android.adbPath` | The path of `adb`, when it is neither in `PATH` nor in the Android SDK. |
| `aliases` | Short names for targets: `{ "pixel": "R5CT1234:chrome" }` allows `--target pixel`. |
| `trials.dir` | Not used yet. |
| `timeouts` | The time limits, in milliseconds: of `open`, of `up`, of each call to `adb`, and of the other commands. `down` does not follow them: it can take up to 60 seconds, unless `--timeout` says otherwise. |

Relative paths start from this directory. The service reads the file when it starts: after a change, run `cdphone down`,
then `cdphone up`.

cdphone keeps its state, the port of each target and the log of the service in `~/.cdphone`, or in the directory named
by the environment variable `CDPHONE_HOME`. Give it a directory of its own: cdphone makes it readable by you only.

## Security

- Everything listens on `127.0.0.1` only. Other computers cannot connect.
- The service that runs the commands requires a random token, which changes at each start. It is in
  `~/.cdphone/state.json`.
- The service and the ports of the targets refuse the requests of web pages, so a site open on the PC cannot drive the
  phone.
- The file server only answers requests sent to `localhost` or `127.0.0.1`, so that a site cannot read the files through
  a name of its own. It also tells browsers to refuse the files to the pages of another site, which could otherwise load
  a script and read it. It never leaves the directory that it serves, even through a link.

Some things remain open while the service runs:

- The ports of the targets have no password, like those of Chrome itself. Any program that runs on the PC can use them,
  and drive the browser of the phone with the sites where you are signed in.
- Any program of the PC, and any application of the phone, can read the served files. Do not serve a directory that
  holds secrets.
- `cdphone.config.json` can choose the programs that cdphone runs, with `android.adbPath` and `local.chromePath`. Do not
  run `up` or `doctor` in a directory that you do not trust.
- With `gateway.raw`, only the checks of the browser itself apply to web pages.

Run `cdphone down` when you have finished, and disable USB debugging on a phone that you no longer use for this.

## Known limits

- Android has only been tried against a simulated `adb`. See [docs/device-checklist.md](docs/device-checklist.md).
- iPhones are not supported.
- cdphone does not unlock a phone, even when a swipe is enough. Unlock it once: its screen then stays on while it is
  plugged in.
- A target has one page in use at a time. Two commands that open a page on the same target run one after the other.
- `eval` cannot return everything that a page can hold. See [What eval can return](#what-eval-can-return).

## Development

```sh
npm ci
npm run typecheck
npm test
```

`npm test` builds `dist/` first, because some tests run the command line as users do. To run a single file, build once,
then `node --import tsx --test tests/cli.e2e.test.ts`.

The tests that need a browser use the one named by `CDPHONE_CHROME`, or else one installed on the PC, always with a
temporary profile. Without any browser, they are skipped, unless `CDPHONE_REQUIRE_CHROME` is `1`. No test needs a phone
or `adb`.

## License

MIT
