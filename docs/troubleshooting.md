# Troubleshooting

Start with this command. It checks what is between this computer and the page, in order, and says what to do about the
first thing that is wrong. After a first `cdphone open`, it also tries the browser itself:

```sh
cdphone doctor
```

Add `-t local` if you use the browser of the computer and no phone.

## The phone is missing, or cannot be used

| `cdphone devices` says | What to do |
|---|---|
| `No phone is connected` | Turn on [USB debugging](phone.md) on the phone. Use a data cable: many cables only charge. Unlock the phone, and choose "File transfer" in the USB notification if it asks. On Windows, some phones need the [USB driver of their maker](https://developer.android.com/studio/run/oem-usb). |
| `unauthorized` | Unlock the phone and accept "Allow USB debugging". If you have and nothing changes, plug the phone in again, or run `adb kill-server`. If nothing appears, use "Revoke USB debugging authorizations" in the developer options, then plug the phone in again. |
| `offline` | Unplug the phone, plug it in again. If it goes on, run `adb kill-server`, then try again. |
| `locked` | Unlock the phone. Its screen then stays on while you use it with cdphone, and for 10 minutes after. To keep it on for longer, turn on "Stay awake" in the developer options: cdphone leaves this setting as it is. |
| `no browser` | Run `cdphone open <url>`, which opens the browser of the phone too. If it says that there is none, install Chrome or Brave, or enable it in the settings of Android. |
| `unavailable` | The message gives the reason, such as `adb` that is missing. |

On Linux, `no permissions` in the answer of `cdphone doctor` means that your account cannot use the USB device, and
`cdphone devices` then says `unauthorized`. On Debian and Ubuntu, install `android-sdk-platform-tools-common`, then plug
the phone in again.

## The page does not load on the phone

- **`localhost` on the phone is the phone itself.** cdphone makes the port of the address lead to this computer when you
  open it with `cdphone open`. For another port that the page needs, such as an API, add it to
  [`android.reversePorts`](configuration.md).
- **A certificate that this computer trusts is not trusted by the phone.** Use `http://localhost`, which browsers treat
  as secure.

## A command waits, then ends with `timeout`

- The page may be blocked by a script that never ends. `cdphone open` gets out of it, with a new tab. If the page shows
  one dialog box after the other, run it a second time.
- With `--current-tab`, a dialog box may be open on the phone. Answer it, or add
  [`--dialogs accept`](commands.md#the-dialog-boxes-of-the-page).
- `--wait` waits for the promise that the page gives. See [Page hooks](page-hooks.md).
- Another application may cover the browser of the phone, or ask you something. Look at its screen.

## Several phones are connected

A command then needs `-t`, even if a single phone is ready. An emulator counts too, and so does a phone that is
connected both by USB and over Wi-Fi. To always use the same one, set the environment variable `CDPHONE_TARGET` to a
part of its name, or write it as the `target` of the [configuration](configuration.md).

## The browser stays behind another application

cdphone asks Android to bring the browser to the front, and Android has not done it. Look at the phone: a call, a
question of the system or a pinned application can keep the screen. Bring the browser to the front yourself, then run
the command again.

If the message says that the browser does not show its page, another tab or another screen of the browser, such as its
settings, can cover it. Go back to the page. If you were on it, the page is only slow to draw: run the command again,
with a longer `--timeout` for a script that takes time.

## WebGL does not work on a server or a virtual machine

`cdphone info -t local` then says that WebGL2 is not available. Chrome no longer draws WebGL without a graphics card
unless it is told to. Write this in `cdphone.config.json`, then run `cdphone down`:

```json
{ "local": { "backends": ["swiftshader"] } }
```

## Windows PowerShell changes the quotes and the accents

Windows PowerShell removes the double quotes that are inside an argument. Write the strings of your JavaScript with
single quotes, or put it in a file and use `cdphone eval --file script.js`. For a text, use
`cdphone type --file text.txt`.

Its pipe also replaces the accents by question marks. Before `"Zoë" | cdphone type --file -`, run this once in the same
window: `$OutputEncoding = [Text.UTF8Encoding]::new()`.

## Git Bash changes what starts with a slash

Git Bash takes a slash at the beginning for a path: `cdphone type "/products"` types `C:/Program Files/Git/products`,
and `cdphone eval "/Home/.test(document.title)"` gives `Invalid regular expression flags`. Use `--file`, or write
`MSYS_NO_PATHCONV=1` before the command, as in `MSYS_NO_PATHCONV=1 cdphone type "/products"`.

## The screen of the phone stays on after a crash

The phone [gives its setting back by itself](phone.md#what-cdphone-changes-on-the-phone), even when the service is
killed or the cable pulled out. If it has restarted meanwhile, connect it and run `cdphone down`, even if the service no
longer runs: this gives the setting its previous value back, and names the phones that could not be checked.

## Start again from nothing

Connect the phones that you have used, then run `cdphone down`. If it gave no warning, delete `~/.cdphone`. It holds the
state of the service, its log, the port given to each browser, which tab cdphone has opened there, and the name and the
previous screen setting of the phones that may not have it back. Keep the `cdphone.config.json` that you may have
written there.

If this page did not help, [open an issue](https://github.com/Phobetore/cdphone/issues/new/choose) with the output of
`cdphone doctor` and the end of `~/.cdphone/service.log`. Remove the serial number of your phone and the addresses that
you do not want to share.
