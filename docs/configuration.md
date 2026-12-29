# Configuration

cdphone works without any configuration. To change something, write a `cdphone.config.json` file: cdphone reads it
in the directory where you run it, and in [your own directory](#your-own-settings). Every key is optional. These are the
default values:

```json
{
  "serve": { "dir": null, "port": 4780 },
  "gateway": { "basePort": 9222, "metricsOverride": "ignore", "raw": false },
  "local": { "enabled": true, "backends": ["default"], "chromePath": null, "headless": true },
  "android": { "enabled": true, "adbPath": null, "reversePorts": [] },
  "aliases": {},
  "target": null,
  "timeouts": { "commandMs": 30000, "openMs": 30000, "upMs": 20000, "adbMs": 10000 }
}
```

| Key | Meaning |
|---|---|
| `serve.dir`, `serve.port` | The directory to serve, as with `--serve`, and its port. The file of a project can only name a directory of this project. |
| `gateway.basePort` | Each new browser of a phone gets the first free port from this one up. Those of the computer start 100 higher, and the WebViews of the phones 200 higher. |
| `gateway.metricsOverride` | What to do on a phone with a message that sets the size of the page: `ignore`, `pass` or `refuse`. |
| `gateway.raw` | Passes every byte between a script and the browser as it is, without [what cdphone changes for a phone](scripting.md#what-differs-on-a-phone) and without its checks of the requests: only those of the browser itself then keep web pages out. Only in [your own file](#your-own-settings). |
| `local.enabled`, `android.enabled` | `false` leaves out the browser of the computer, or the phones, as `--no-local` and `--no-android` do. |
| `local.backends` | Launches one browser of the computer for each of these values of Chrome's `--use-angle`, such as `["default", "swiftshader"]`. Their targets are `local:default` and `local:swiftshader`. |
| `local.chromePath` | The browser of the computer to use. Only in [your own file](#your-own-settings). |
| `local.headless` | Set it to `false` to see the window of this browser. |
| `android.adbPath` | The path of `adb`, when it is neither in `PATH` nor in the Android SDK, which is where `ANDROID_HOME` says or where Android Studio puts it. Only in [your own file](#your-own-settings). |
| `android.reversePorts` | Other ports of the computer that the phones can reach at their own `localhost`, such as `[3000]` for an API that your page calls. They open as soon as a phone is ready. `open` takes care of the port of the page. |
| `aliases` | Short names for targets: `{ "pixel": "R5CT1234:chrome" }` allows `-t pixel`. |
| `target` | What the commands use without `-t`: anything that `-t` takes, such as an alias, `"pixel"` or `"local"`. |
| `timeouts` | The time limits, in milliseconds: `openMs` for `open`, `upMs` for the start of the service, `adbMs` for each call to `adb`, and `commandMs` for the other commands. `down` does not follow them: it can take up to 60 seconds, unless `--timeout` says otherwise. |

Relative paths start from the directory of the file. The service reads it when it starts: after a change, run
`cdphone down`, and the next command starts it again. Only `target` counts at once, unless it names a new alias.

## Your own settings

The same file in `~/.cdphone` holds your own settings, for every project. When a project has a file too, the settings of
the project go before yours.

A project can come from somebody else, and to run cdphone there must not start a program that it brings. So
`android.adbPath`, `local.chromePath`, `gateway.raw` and a `serve.dir` outside of the project only count in your own
file. In that of a project, they are ignored, and a warning gives what to write in yours: with the full path, as a
relative one would start from there. A `serve.dir` in your file is that of every project, so prefer
`cdphone up --serve <dir>`.

Three environment variables go before both files. Set the first two before the service starts:

| Variable | Meaning |
|---|---|
| `CDPHONE_ADB` | The path of `adb`, as `android.adbPath`. |
| `CDPHONE_CHROME` | The browser of the computer to use, as `local.chromePath`. |
| `CDPHONE_TARGET` | What the commands use without `-t`, as `target`. |

## Where cdphone keeps its files

cdphone keeps its state, the port of each target and the log of the service in `~/.cdphone`, or in the directory named
by the environment variable `CDPHONE_HOME`. Give it a directory of its own. On macOS and Linux, cdphone makes it
readable by you only. On Windows, it has the rights of the directory that holds it: choose one inside your user
directory, as any account that can read it can also send commands to cdphone.

