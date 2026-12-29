# Changelog

The versions follow [Semantic Versioning](https://semver.org). Before 1.0, a minor version can change how a command
behaves: it is then written here.

## Unreleased

- `type` puts a text in a field, which `--into` touches first so that the keyboard of the phone opens.
- `key` presses a key of the page, such as `enter` or `ctrl+a`, or one of Android: `back`, `home-screen`, `recents`.
- `touch tap` and `touch hold` find an element by its selector or its words, with `--selector` and `--text`: they scroll
  to it, wait until it stops moving, and say what covers it.
- `open 5173` and `open :5173` open `http://localhost:5173`.
- `touch` tells what was under the finger, in `data.hit`, which was `{}` until now.
- `eval --background` runs a script in a page that was left behind another application, and leaves it there.
- `eval --file` also reads a script in UTF-16, as Windows PowerShell writes it.
- After an update, what the service that still runs does not know is refused, with the command that stops it.
- Commands that follow one another on a phone are faster: it is only woken when nothing has used it for 10 seconds.
- Brave, Edge and Chromium on the computer are no longer called Chrome, and `doctor` gives the names of the browsers of
  a phone instead of those of their sockets.
- A command that hides the tab of a script connected to the port says so on the error output.
- The `devtoolsFrontendUrl` that a port gives for a page opens its DevTools, from the address bar of Chrome.
- `devices` and `doctor` say when Firefox is on a phone, as cdphone does not drive it yet.
- A `cdphone.config.json` in `~/.cdphone` holds your own settings, for every project, and the environment variable
  `CDPHONE_ADB` gives the path of `adb`.

What changes for those who come from 0.1.1:

- The `cdphone.config.json` of a project no longer chooses a program to run, so that a project that you have cloned
  cannot start one of its own: `android.adbPath` and `local.chromePath` are ignored there, with a warning. So are
  `gateway.raw` and a `serve.dir` outside of the project. Write them in
  [your own file](docs/configuration.md#your-own-settings), with full paths, or use `cdphone up --serve <dir>`.
- `CDPHONE_CHROME` goes before `local.chromePath`.

## 0.1.1

cdphone is in the npm registry: `npm install -g cdphone`.

## 0.1.0

First version.

- Commands to open a page, run JavaScript in it, take a screenshot, read its console, describe the device and touch the
  screen: `open`, `eval`, `shot`, `console`, `info`, `touch`.
- Chrome, Brave, Samsung Internet, Edge and debuggable web views on Android phones, through `adb`. `open` starts the
  browser of the phone if none is running.
- Chrome, Edge, Brave and Chromium on the computer, with `-t local`.
- The service starts with the first command that needs it.
- `localhost` addresses opened on a phone reach the server of the computer, through the cable.
- A stable port for each browser, for Puppeteer, Playwright and any other DevTools Protocol client.
- The tabs that you had open on the phone are left alone.
- `doctor`, which looks for what is wrong and says what to do.
