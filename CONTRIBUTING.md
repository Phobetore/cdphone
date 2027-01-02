# Contributing

Thanks for having a look. cdphone is maintained by one person, so expect answers in days rather than hours.

## Without writing code

[Say how cdphone works on your phone](https://github.com/Phobetore/cdphone/issues/new?template=device_report.yml), even
when everything goes well. For a bug, the output of `cdphone doctor` answers most of the first questions.

## Before you write code

A small fix needs no ceremony: open the pull request. For anything larger, open an issue first and describe what you
want to do.

## Get set up

You need Node.js 22 or later, and Chrome, Edge, Brave or Chromium. You need neither a phone nor `adb`.
cdphone supports every version of Node.js that [still gets fixes](https://nodejs.org/en/about/previous-releases).

```sh
git clone https://github.com/Phobetore/cdphone.git
cd cdphone
npm ci
npm test
```

`npm ci` also builds `dist/`. To use your copy as the `cdphone` command, run `npm link`. After a change, run
`npm run build`, then `cdphone down` if a service is running.

| | |
|---|---|
| `npm run typecheck` | checks the types of the sources and of the tests |
| `npm test` | builds, then runs all the tests, which takes several minutes |
| `node --import tsx --test tests/gateway.test.ts` | runs one file, after a build |

The tests launch the browser named by `CDPHONE_CHROME`, or else one that is installed, always with a temporary profile.
Without any browser, those that need one are skipped, unless `CDPHONE_REQUIRE_CHROME` is `1`. Phones are simulated by a
fake `adb`, in `tests/helpers/fake-adb.ts`.

## Find your way

| Directory | What it holds |
|---|---|
| `src/cli` | the commands, their options and what they print |
| `src/service` | the process in the background, which knows the devices and runs the commands |
| `src/drivers` | the phones, and the browser of the computer |
| `src/adb` | the program `adb` and its server, and what the phones answer |
| `src/gateway` | the port given to each browser, for other tools |
| `src/pages`, `src/cdp` | the session with a page, and the DevTools Protocol under it |
| `src/trial` | what runs a script of cdphone in the page, as `cdphone info` does |
| `src/serve` | the file server |
| `src/doctor` | the checks of `cdphone doctor` |
| `src/core` | errors, configuration, state on the disk |

A few habits keep the tool usable by scripts:

- Every error has a code, an exit code, and a hint that says what to do. See `src/core/errors.ts`.
- Every wait has a limit.
- The standard output only holds the result. Anything else goes to the error output.
- cdphone gives the phone back as it found it.
- One dependency at run time, [`ws`](https://github.com/websockets/ws). Another one needs a good reason.

A change comes with a test that fails without it. The tests of `src/pages/typing.ts` are in
`tests/pages.typing.test.ts`, and so on. What a user will notice also goes in [CHANGELOG.md](CHANGELOG.md), under
`## Unreleased`: add this title above the last version if it is not there.

The title of the pull request becomes the message of the commit. It follows
[Conventional Commits](https://www.conventionalcommits.org): `fix: …`, `feat: …`, `docs: …`.

There is no formatter: keep the style of the code around yours, and turn off the one of your editor.

By contributing, you agree that your work is published under the [MIT license](LICENSE).
