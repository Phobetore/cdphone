<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/Phobetore/cdphone/main/docs/images/logo-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/Phobetore/cdphone/main/docs/images/logo-light.svg">
  <img src="https://raw.githubusercontent.com/Phobetore/cdphone/main/docs/images/logo.svg" alt="cdphone" width="320">
</picture>

**Drive the browser of a real Android phone from your terminal and your scripts.**

<a href="https://github.com/Phobetore/cdphone/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/Phobetore/cdphone/ci.yml?branch=main&label=tests&style=flat-square&labelColor=24292f" alt="Tests"></a>
<a href="https://www.npmjs.com/package/cdphone"><img src="https://img.shields.io/npm/v/cdphone?style=flat-square&labelColor=24292f&color=1f6feb" alt="Version on npm"></a>
<a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-1f6feb?style=flat-square&labelColor=24292f" alt="MIT license"></a>

<img src="https://raw.githubusercontent.com/Phobetore/cdphone/main/docs/images/terminal.png" width="600" alt="Three commands in a terminal: cdphone open sunset.html opens the page in Brave on a Redmi A5, cdphone eval gives the size of its window, and cdphone shot saves a screenshot, whose preview is drawn in the terminal.">

</div>

Some bugs only show up on a phone. Plug it in, and cdphone opens a page there, runs JavaScript in it, reads its console,
takes screenshots, touches the screen and types. Every command also speaks JSON, for scripts. Nothing to install on the
phone.

To look at a page by hand, `chrome://inspect` in Chrome is enough. cdphone is for what you want to repeat, in a
terminal, a script or a test.

## Install

You need [Node.js](https://nodejs.org) 22 or later, on Windows, macOS or Linux:

```sh
npm install -g cdphone
```

Or write `npx cdphone` in place of `cdphone`, to try it without installing it. To reach a phone, it also needs
[adb](https://developer.android.com/tools/releases/platform-tools), which one of these commands installs:

```sh
winget install Google.PlatformTools     # Windows
brew install android-platform-tools     # macOS
sudo apt install adb                    # Debian and Ubuntu
```

Then open a new terminal, connect a phone with [USB debugging](docs/phone.md) turned on, and run `cdphone doctor`, which
says what is missing.

cdphone drives Chrome, Brave, Samsung Internet, Edge and other browsers made from Chromium, and the WebViews that their
application allows to debug, but neither Firefox nor an iPhone. It sends nothing to anyone: it only talks to your phone
and to the browser of your computer. On the phone, it changes one setting, so that the screen stays on while you use it,
and [puts it back afterwards](docs/phone.md#what-cdphone-changes-on-the-phone).

## Use

```sh
cdphone open https://example.com          # open a page
cdphone eval "document.title"             # run JavaScript in it
cdphone shot --out page.png               # take a screenshot
cdphone touch tap --text "Learn more"     # touch a link or a button by its words, or by its place
cdphone console                           # read the messages and the errors of the page
cdphone info                              # phone, browser, graphics chip, WebGL support
cdphone down                              # stop, and let the screen of the phone turn off again
```

`cdphone open 5173` opens `localhost:5173` of your computer on the phone, and `cdphone type "Ada" --into "#name"` fills
in a field. No phone at hand? Add `-t local` to the commands from `open` to `info`: they then use a browser of your
computer, without adb.

Each browser also gets a port of your computer, for Puppeteer, Playwright and any other tool that speaks the Chrome
DevTools Protocol. Such a script reaches all the tabs of the phone and every site where you are signed in: see
[how to connect one](docs/scripting.md#puppeteer-playwright-and-others), and how to keep them safe.

## Documentation

- [Commands](docs/commands.md): every option, result and exit code
- [Scripts](docs/scripting.md): Node.js, shell, Puppeteer, Playwright
- [Page hooks](docs/page-hooks.md): let a page say when it is ready
- [Prepare a phone](docs/phone.md): USB debugging, and what cdphone changes there
- [Configuration](docs/configuration.md)
- [Troubleshooting](docs/troubleshooting.md)
- [Contributing](CONTRIBUTING.md) and [security](SECURITY.md)

[MIT license](LICENSE)
