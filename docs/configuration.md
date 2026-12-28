# Configuration

cdphone works without any configuration. To change something, write a `cdphone.config.json` file: cdphone reads it
in the directory where you run it. Every key is optional. These are the default values:

```json
{
  "serve": { "dir": null, "port": 4780 },
  "gateway": { "basePort": 9222, "metricsOverride": "ignore", "raw": false },
  "local": { "enabled": true, "backends": ["default"], "chromePath": null, "headless": true },
  "android": { "enabled": true, "adbPath": null, "reversePorts": [] },
  "aliases": {},
  "timeouts": { "commandMs": 30000, "openMs": 30000, "upMs": 20000, "adbMs": 10000 }
}
```

| Key | Meaning |
|---|---|
| `serve.dir`, `serve.port` | The directory to serve, as with `--serve`, and its port. |
| `gateway.basePort` | Each new browser of a phone gets the first free port from this one up. Those of the computer start 100 higher, and the WebViews of the phones 200 higher. |
| `gateway.metricsOverride` | What to do on a phone with a message that sets the size of the page: `ignore`, `pass` or `refuse`. |
| `gateway.raw` | Passes every byte between a script and the browser as it is, without any of the corrections above. |
| `local.backends` | Launches one browser of the computer for each of these values of Chrome's `--use-angle`, such as `["default", "swiftshader"]`. Their targets are `local:default` and `local:swiftshader`. |
| `local.chromePath` | The browser of the computer to use. The environment variable `CDPHONE_CHROME` does the same, when it is set before the service starts. |
| `local.headless` | Set it to `false` to see the window of this browser. |
| `android.adbPath` | The path of `adb`, when it is neither in `PATH` nor in the Android SDK, which is where `ANDROID_HOME` says or where Android Studio puts it. |
| `android.reversePorts` | Other ports of the computer that the phones can reach at their own `localhost`, such as `[3000]` for an API that your page calls. They open as soon as a phone is ready. `open` takes care of the port of the page. |
| `aliases` | Short names for targets: `{ "pixel": "R5CT1234:chrome" }` allows `-t pixel`. |
| `timeouts` | The time limits, in milliseconds: of `open`, of the start of the service, of each call to `adb`, and of the other commands. `down` does not follow them: it can take up to 60 seconds, unless `--timeout` says otherwise. |

Relative paths start from this directory. The service reads the file when it starts: after a change, run `cdphone down`,
and the next command starts it again.

cdphone keeps its state, the port of each target and the log of the service in `~/.cdphone`, or in the directory named
by the environment variable `CDPHONE_HOME`. Give it a directory of its own. On macOS and Linux, cdphone makes it
readable by you only. On Windows, it has the rights of the directory that holds it: choose one inside your user
directory, as any account that can read it can also send commands to cdphone.

