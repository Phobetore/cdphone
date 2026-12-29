<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/Phobetore/cdphone/main/docs/images/logo-dark.svg">
  <img src="https://raw.githubusercontent.com/Phobetore/cdphone/main/docs/images/logo-light.svg" alt="cdphone" width="320">
</picture>

**Drive the browser of a real Android phone from your terminal and your scripts.**

<a href="https://github.com/Phobetore/cdphone/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/Phobetore/cdphone/ci.yml?branch=main&label=tests&style=flat-square&labelColor=24292f" alt="Tests"></a>
<a href="https://github.com/Phobetore/cdphone/releases/latest"><img src="https://img.shields.io/github/v/release/Phobetore/cdphone?style=flat-square&labelColor=24292f&color=1f6feb" alt="Latest release"></a>
<a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-1f6feb?style=flat-square&labelColor=24292f" alt="MIT license"></a>

<img src="https://raw.githubusercontent.com/Phobetore/cdphone/main/docs/images/terminal.png" width="600" alt="Three commands in a terminal: cdphone open sunset.html opens the page in Brave on a Redmi A5, cdphone eval gives the size of its window, and cdphone shot saves a screenshot, whose preview is drawn in the terminal.">

</div>

Some bugs only show up on a phone. Plug it in, and cdphone opens a page there, runs JavaScript in it, reads its console,
takes screenshots, touches the screen and types. Every command also speaks JSON, for scripts. Nothing to install on the
phone.

## Install

You need [Node.js](https://nodejs.org) 22 or later, and
[adb](https://developer.android.com/tools/releases/platform-tools), on Windows, macOS or Linux:

```sh
npm install -g cdphone
```

Then connect a phone with [USB debugging](https://developer.android.com/studio/debug/dev-options) turned on, and run
`cdphone doctor`, which says what is missing. cdphone drives Chrome, Brave, Samsung Internet, Edge and other browsers
made from Chromium, and the WebViews that their application allows to debug.

No phone at hand? `cdphone open https://example.com -t local` uses a browser of your computer, without adb. The other
commands about a page take `-t local` too.

## Use

```sh
cdphone open 5173                         # localhost:5173 of your computer, or any address
cdphone eval "innerWidth"                 # run JavaScript in the page
cdphone shot --out page.png               # take a screenshot
cdphone console --follow                  # follow the console and the errors
cdphone touch tap --text "Sign in"        # touch a button by its words, or by its place
cdphone type "Ada" --into "#name"         # fill in a field
cdphone info                              # phone, browser, graphics chip, WebGL support
cdphone down                              # stop, and let the screen of the phone turn off again
```

Each browser also gets a port of your computer, for any tool that speaks the Chrome DevTools Protocol. The ports are
open while cdphone runs, so run `cdphone up` first. `cdphone devices` shows which one is that of your phone, usually
9222:

```js
const browser = await puppeteer.connect({ browserURL: 'http://127.0.0.1:9222', defaultViewport: null });
const browser = await chromium.connectOverCDP('http://127.0.0.1:9222'); // Playwright
```

> [!WARNING]
> On a phone, such a script reaches every tab and every site where you are signed in, not only its own page. Read
> [how to keep them safe](docs/scripting.md#keep-your-own-tabs-and-sessions-safe) first.

## Documentation

- [Commands](docs/commands.md): every option, result and exit code
- [Scripts](docs/scripting.md): Node.js, shell, Puppeteer, Playwright
- [Configuration](docs/configuration.md)
- [Troubleshooting](docs/troubleshooting.md)
- [Contributing](CONTRIBUTING.md) and [security](SECURITY.md)

[MIT license](LICENSE)
