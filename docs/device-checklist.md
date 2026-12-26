# Checks on a real phone

The Android side of cdphone was written and tested against a simulated `adb`. None of the checks below has been done on
a real phone yet. Each one gives a command, and what should come out of it.

Tick a box only once the check has been done, and write what was observed, even when it is what was expected. If you do
these checks on a phone of your own, an issue with this page filled in is welcome. Remove the serial number of the phone
first: it appears in many of the outputs.

- Phone and version of Android:
- Browsers and their versions:
- PC, system, and version of adb:
- Version or commit of cdphone:
- Date:

## Before you start

Run the commands from a clone of the repository. Connect the phone with a data cable, with USB debugging enabled, and
read its screen setting before cdphone changes it. The last check of the phone needs this value:

```sh
adb shell settings get global stay_on_while_plugged_in
```

Value before the start:

Then unlock the phone, open a page of your choice in Chrome, leave it in front, and start the service:

```sh
cdphone up --serve examples/pages
```

In what follows, `<serial>` is the serial number of the phone, and `<port>` the port of its Chrome. `cdphone devices`
gives both. If several targets are ready, add `--target <serial>:chrome` to each command. The log of the service is
`~/.cdphone/service.log`.

## The phone

### 1. Nothing prevents cdphone from working

- [ ] `cdphone doctor`

  Expected: every line is `ok`, and the exit code is 0.

  Observed:

### 2. Your own tabs are left alone

- [ ] Look at the tabs of Chrome, after the previous check

  Expected: your page is still in front, and no tab was added. `doctor` opens one to check the served directory, then
  closes it and brings yours back.

  Observed:

- [ ] `cdphone open examples/pages/scene.html --wait`, then look at the tabs again

  Expected: the scene is in a new tab, in front, and yours still shows its page.

  Observed:

### 3. A page that a script blocks is replaced

- [ ] Open `http://localhost:4780/scene.html` by hand in another tab. Then run
  `cdphone eval "setTimeout(() => { for (;;); }), 0"`, wait a few seconds, and run
  `cdphone open examples/pages/scene.html --wait`

  Expected: `open` succeeds, in a new tab. The tab that was blocked is closed, and your own tabs are still there.
  cdphone ends the process of the blocked page, which Chrome can share between the tabs of one site: write whether the
  tab opened by hand still shows the scene.

  Observed:

### 4. The browsers are found

- [ ] `cdphone devices`

  Expected: `<serial>:chrome` is in the list of targets, with a port.

  Observed:

- [ ] `adb shell "grep devtools_remote /proc/net/unix"`, with Brave, then Samsung Internet open, if they are installed

  Expected: a socket for each browser that is open, and a target for each of them in `cdphone devices`. Write the names
  of the sockets.

  Observed:

### 5. A DevTools script works on the port of the phone

- [ ] `node examples/witness-bench.mjs <port> http://localhost:4780/scene.html`, without touching the phone

  Expected: `ok` is true, `renderer` names the graphics chip of the phone, and the exit code is 0.

  Observed:

### 6. The browser opens a tab when asked to

- [ ] Look in the log for the line `the browser did not open a new page`, after the previous check

  Expected: either there is no such line, as the browser opened the tab itself, or the line ends with
  `the device opened it instead`. Write which one.

  Observed:

### 7. The phone still answers after a long silence

- [ ] Leave the phone alone for 10 minutes, then run `cdphone eval "1+1"`

  Expected: 2. Write whether the screen was still on.

  Observed:

### 8. A screenshot keeps the colours of the page

- [ ] `cdphone open examples/pages/scene.html --wait`, then `cdphone info`, then `cdphone shot --source page`

  Expected: `diagnostics.pixel`, in the answer to `info`, is the colour that the page has read at the centre of its
  canvas, `[102, 153, 51, 255]`. The canvas fills the page, so an image editor finds the same colour at the centre of
  the image. If not, write both.

  Observed:

### 9. The page of an application can be used

For an application with a WebView that allows to debug it, such as a debug build of your own. Show a page in it first.

- [ ] `cdphone devices`

  Expected: `<serial>:webview:<package>` is in the list of targets, with a port.

  Observed:

- [ ] `cdphone open http://localhost:4780/scene.html --target <serial>:webview:<package>`, then `cdphone shot` with the
  same target

  Expected: the application shows the scene in place of its page, without going to another screen, and the image shows
  the scene too.

  Observed:

### 10. A cable unplugged and plugged in again

- [ ] `cdphone eval "new Promise(() => {})" --timeout 60s`, and unplug the cable after a few seconds

  Expected: the command fails with `device_offline` well before the 60 seconds, with exit code 4.

  Observed:

- [ ] Plug the cable in again, unlock the phone if needed, then run `cdphone devices`

  Expected: the target is back, on the same port.

  Observed:

### 11. The phone gets its setting back

- [ ] `cdphone down`, then `adb shell settings get global stay_on_while_plugged_in`

  Expected: the value from before the start.

  Observed:

## The graphics backends of the PC

This one needs no phone, but depends on the PC and on its browser.

### 12. Each backend gives the renderer that it names

- [ ] Put `{ "local": { "backends": ["default", "vulkan", "swiftshader"] } }` in `cdphone.config.json`, run
  `cdphone up`, then `cdphone info --target local:default`, and the same with `local:vulkan` and `local:swiftshader`

  Expected: `webgl2.unmaskedRenderer`, in the answer, mentions Vulkan for the second one and SwiftShader for the third
  one. Write the three values: a browser can fall back to another backend without a word.

  Observed:

Remove `cdphone.config.json` and run `cdphone down` afterwards.

## Recording the answers of adb

The files in `tests/fixtures/adb/` were written by hand, from the known formats. Real ones are worth more. With the
phone connected, from a shell that writes the output as it is, such as bash:

```sh
adb devices -l > devices-l.txt
adb shell cat /proc/net/unix > proc-net-unix.txt
adb shell dumpsys SurfaceFlinger > surfaceflinger.txt
adb shell dumpsys window > dumpsys-window-unlocked.txt
```

Lock the phone, then:

```sh
adb shell dumpsys window > dumpsys-window-locked.txt
```

- [ ] The recordings are in `tests/fixtures/adb/`, and `npm test` passes

  Observed:

These files describe the phone: they hold its serial number, and the names of applications and windows. Read them, and
replace what is private, before you commit them. `tests/adb.parse.test.ts` expects the serial numbers and the names of
the current files, so update it along with them. When the code misreads a real answer, first add a test that shows it,
then correct the code.
