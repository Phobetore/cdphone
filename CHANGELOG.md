# Changelog

The versions follow [Semantic Versioning](https://semver.org). Before 1.0, a minor version can change how a command
behaves: it is then written here.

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
