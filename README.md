<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/logo-dark.svg">
  <img src="docs/images/logo-light.svg" alt="cdphone" width="320">
</picture>

**Drive the browser of a real Android phone from your terminal and your scripts.**

</div>

```console
$ cdphone open https://example.com
https://example.com/ (200)

$ cdphone eval "document.title"
Example Domain
```

Some bugs only show up on a phone. Plug it in, and cdphone opens a page there, runs JavaScript in it, reads its console,
takes screenshots and touches the screen. Every command also speaks JSON, for scripts. Nothing to install on the phone.

## Install

With [Node.js](https://nodejs.org) 22 or later:

```sh
git clone https://github.com/Phobetore/cdphone.git
cd cdphone
npm ci
npm link
```

Then connect a phone with [USB debugging](https://developer.android.com/studio/debug/dev-options) turned on, and run
`cdphone doctor`. It checks everything, and says what is missing.

No phone at hand? Add `--target local:default` to any command to use a browser of your computer.

## Use

```sh
cdphone up                                # start
cdphone open https://example.com          # open a page
cdphone eval "innerWidth"                 # run JavaScript in the page
cdphone shot --out page.png               # take a screenshot
cdphone console --follow                  # follow the console and the errors
cdphone touch swipe 200 600 200 100 --ms 250
cdphone info                              # phone, browser, graphics chip, WebGL support
cdphone down                              # stop, and give the phone its settings back
```

Each browser also gets a port of your computer, for any tool that speaks the Chrome DevTools Protocol:

```js
const browser = await puppeteer.connect({ browserURL: 'http://127.0.0.1:9222', defaultViewport: null });
const browser = await chromium.connectOverCDP('http://127.0.0.1:9222'); // Playwright
```

## Documentation

- [Commands](docs/commands.md): every option, result and exit code
- [Scripts](docs/scripting.md): Node.js, shell, Puppeteer, Playwright
- [Configuration](docs/configuration.md)
- [Troubleshooting](docs/troubleshooting.md)
- [Contributing](CONTRIBUTING.md) and [security](SECURITY.md)

[MIT license](LICENSE)
