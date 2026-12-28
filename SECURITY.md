# Security

## Report a problem

Please report privately, with [GitHub's advisory form](https://github.com/Phobetore/cdphone/security/advisories/new),
and not in a public issue. Say what you found, how to reproduce it, and what an attacker gets out of it.

cdphone is maintained by one person. Expect an answer within a week. Fixes go in the latest release only.

## What cdphone protects

cdphone drives a browser where you may be signed in to your accounts, on a phone that is yours. While it runs:

- Everything listens on `127.0.0.1` only. Other computers cannot connect.
- The service that runs the commands requires a random token, which changes at each start. It is in
  `~/.cdphone/state.json`.
- The service and the ports of the targets refuse the requests of web pages, so a site open on the computer cannot drive
  the phone.
- On a phone, the commands only use the page opened with `cdphone open`. They leave your own tabs alone, unless you ask
  for the one that is shown with `--current-tab`.
- The file server only answers requests sent to `localhost` or `127.0.0.1`, so that a site cannot read the files through
  a name of its own. It also tells browsers to refuse the files to the pages of another site, which could otherwise load
  a script and read it. It never leaves the directory that it serves, even through a link.

## What it does not

- The ports of the targets have no password, like those of Chrome itself. Any program that runs on the computer can use
  them, and drive the browser of the phone with the sites where you are signed in.
- Any program of the computer, any app of the phone, and any page that you open from there can read the served files. Do
  not serve a directory that holds secrets. When nothing is served yet, `open` with a file serves the whole directory of
  this file, with [a few exceptions](docs/commands.md#files-and-the-served-directory).
- The ports of the phone that lead to the computer only answer the apps of the phone. If the server of `adb` refuses to
  open them that way, or does not answer in time, `adb` opens them on every network of the phone, and
  `~/.cdphone/service.log` says so. The devices of the same Wi-Fi can then reach the served files, and the server whose
  address you have opened, while the service runs.
- `cdphone.config.json` can choose the programs that cdphone runs, with `android.adbPath` and `local.chromePath`. Do not
  run cdphone in a directory that you do not trust.
- With `gateway.raw`, only the checks of the browser itself apply to web pages.

Run `cdphone down` when you have finished, and turn off USB debugging on a phone that you no longer use for this.

A way around one of the protections above is a vulnerability, and so is anything that lets a page, a served file or a
phone run a program on the computer.
