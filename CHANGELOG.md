# Changelog

The versions follow [Semantic Versioning](https://semver.org). Before 1.0, a minor version can change how a command
behaves: it is then written here.

## Unreleased

- The phone gives its screen setting back by itself: also when the cable is pulled out, when the service is killed and
  when the computer stops. A value that you have chosen meanwhile stays.
- This setting only changes while you use the phone: from the first command, or the first connection of a script, until
  nothing has used it for 10 minutes. `devices`, `doctor` and `status` change nothing, and a phone that already stays
  awake on USB keeps its own setting.
- The service ends by itself once cdphone was removed from the computer, as with `npm uninstall -g cdphone`, and nothing
  uses it any more.
- `shot --out` no longer replaces a file that is not a PNG, unless it is empty.
- `touch tap` and `touch hold` ask the page whether it got the touch. They fail if it did not, and say so if no click
  has followed a tap, or if the page cannot tell, as for a frame. A tap on an element that nothing has got is done once
  more.
- `touch` says so when the place is out of the page, as when it comes from an image of the phone, which has more pixels.
- cdphone needs version 8.23.4 or later of `ws`, its only dependency: the earlier ones have two known vulnerabilities.

## 0.2.0

- `type` puts a text in a field, which `--into` touches first so that the keyboard of the phone opens.
- `key` presses a key of the page, such as `enter` or `ctrl+a`, or one of Android: `back`, `home-screen`, `recents`.
- `touch tap` and `touch hold` find an element by its selector or its words, with `--selector` and `--text`: they scroll
  to it, wait until it stops moving, and say what covers it.
- `open 5173` and `open :5173` open `http://localhost:5173`.
- `touch` tells what was under the finger, in `data.hit`. Its `data` was empty until now.
- `eval --background` runs a script in a page that was left behind another application, and leaves it there.
- The script of `eval --file` and `cdphone.config.json` can also be in UTF-16, as Windows PowerShell writes them.
- After an update, the service of the other version is replaced, with its options. If a program is connected to one of
  its ports, it is left as it is, and a warning says so.
- `--dialogs accept` or `dismiss` answers yes or no to the questions of the page, even those that come a moment after a
  touch or a key.
- A `target` in the configuration, or the environment variable `CDPHONE_TARGET`, says what the commands use without
  `-t`.
- `open -t local` says in a terminal that this browser has no window, and how to see the page.
- `cdphone down` gives the phones their screen setting back even when the service was killed, and names those that it
  could not reach.
- The name and the password of an address are left out of the answer of `open`, the errors and the console.
- Commands that follow one another on a phone are faster: it is only woken when nothing has used it for 10 seconds.
- Brave, Edge and Chromium on the computer are no longer called Chrome, and `doctor` gives the names of the browsers of
  a phone instead of those of their sockets.
- A command that hides the tab of a script connected to the port says so on the error output.
- The `devtoolsFrontendUrl` that a port gives for a page opens its DevTools, from the address bar of Chrome.
- `devices` and `doctor` say when Firefox is on a phone, as cdphone does not drive it yet, and when a phone has no
  browser that `open` can open.
- A `cdphone.config.json` in `~/.cdphone` holds your own settings, for every project, and the environment variable
  `CDPHONE_ADB` gives the path of `adb`.

Repairs for the scripts that connect to a port:

- Playwright connects again to a browser that keeps silent pages of its own, such as Brave 159. These pages are no
  longer shown.
- A tab of yours that opens a window no longer freezes while a script is paused, once it was killed, or when it follows
  the new tabs without waiting for them.
- The files that you download while Playwright is connected arrive in the usual directory of the phone. So do those of
  the script.
- A port accepts `Host: localhost` without a port, as VS Code sends it.

What changes for those who come from 0.1.1:

- When several phones are connected, a command without `-t` is refused, even if only one of them is ready. See `target`
  above.
- The dialog boxes of a page are only answered while a command works on it, and `confirm` and `prompt` by no. They were
  always accepted. In the browser of the computer, which nobody sees, they are also answered between two commands.
- `open` loads the page again when it is given the address that is shown already. With a `#` in this address, the old
  page stayed there.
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
