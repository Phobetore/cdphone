# Commands

`cdphone <command>` does one thing in the page of a phone, or of this computer, and gives its result: as text in a
terminal, as one line of JSON in a script. `cdphone --help` gives the usage of all the commands, and
`cdphone <command> --help` that of one.

- [List of commands](#list-of-commands)
- [Targets](#targets)
- [Files and the served directory](#files-and-the-served-directory)
- [The page in use](#the-page-in-use)
  - [The dialog boxes of the page](#the-dialog-boxes-of-the-page)
- [Touch an element](#touch-an-element)
- [Type a text](#type-a-text)
- [What eval can return](#what-eval-can-return)
- [In a terminal](#in-a-terminal)
- [Results and exit codes](#results-and-exit-codes)
- [What each command returns](#what-each-command-returns)

## List of commands" up to, and not including, the line "## Targets" by the text below. The rest of the page does not change.

## List of commands

| Command | What it does |
|---|---|
| [`open`](#open) | opens an address, a port of the computer or a file |
| [`eval`](#eval) | runs JavaScript in the page and gives its value |
| [`shot`](#shot) | saves an image of the page, or of the whole screen |
| [`console`](#console) | gives the messages and the errors of the page |
| [`touch`](#touch) | touches an element or a place: tap, hold, swipe, pinch |
| [`type`](#type) | puts a text in a field |
| [`key`](#key) | presses a key of the page, or of Android |
| [`info`](#info) | describes the device, the browser, the screen and the WebGL support |
| [`devices`](#devices) | lists the phones and their browsers |
| [`doctor`](#doctor) | looks for what prevents cdphone from working |
| [`up`](#up), [`down`](#down), [`status`](#status) | start, stop and describe the service |

All of them take these options:

- `--timeout <duration>` limits the time that the command can take, with the start of the service if there is one:
  `500` (milliseconds), `30s` or `2m`.
- `--json` prints JSON even in a terminal.

Some options are for the commands that use a browser:

| Option | Commands | |
|---|---|---|
| `-t`, `--target` | `doctor`, and all those that act on a page | chooses [the browser](#targets), by its id, its alias, or the serial number or the name of its device |
| `--current-tab` | those that act on a page, except `open` | uses [the tab that the browser shows](#the-page-in-use) |
| `--dialogs accept` or `dismiss` | those that act on a page, except `console` | answers yes or no to [the questions of the page](#the-dialog-boxes-of-the-page) |

The commands that act on a page are `open`, `eval`, `shot`, `console`, `touch`, `type`, `key` and `info`.

### open

    cdphone open <url, port or file> [--wait] [--wait-for <expr>]

Opens an address, or [a file](#files-and-the-served-directory). On a phone where no browser is open, it opens
[one](#targets) first. An address that is shown already is loaded again.

- `5173` opens `http://localhost:5173`, unless a file has this name. With a colon, as in `:5173/admin`, it is always the
  port. `http://` can also be left out before `localhost:<port>`.
- On a phone, `localhost` leads to the server that uses this port of the computer, through the cable.
- A file can have an ending, as in `page.html?debug=1#top`.
- `--wait` also waits until the page [says that it is ready](page-hooks.md), `--wait-for <expr>` until an expression is
  true.

### eval

    cdphone eval <expr> [--no-await] [--background]
    cdphone eval --file <script.js> [--no-await] [--background]

Runs JavaScript in the page and gives [its value](#what-eval-can-return).

- `--file <script.js>` reads the code from a file.
- A promise is awaited, so leave out `await`. `--no-await` starts something long and gives the answer at once.
- `--background` leaves the page [where it is](#the-page-in-use), even behind another application.

### shot

    cdphone shot [--out <file.png>] [--source screen] [--no-preview]

Saves a PNG of the page.

- `--out <file.png>` chooses the file, which can only take the place of a PNG or of an empty file. Without it, the image
  goes in the directory `cdphone-out`, which you may want git to ignore.
- `--source screen` captures the whole screen of a phone instead.
- `--no-preview` leaves out the small preview that follows in a terminal with 24-bit colour.

### console

    cdphone console [--since <seq>] [--follow]

Gives the messages and the errors of the page, and tells when it has crashed.

- `--since <seq>` only gives those that follow this number, which is the `cursor` of the previous answer.
- `--follow` goes on with the next ones as they come, one line of JSON for each, until you interrupt it or, with
  `--timeout`, until this time has passed. Use `--timeout` when another program reads them: if it stops, cdphone only
  notices it with the next message.

### touch

    cdphone touch tap <x> <y>
    cdphone touch tap --selector <css> | --text <words>
    cdphone touch hold <x> <y> --ms <n>
    cdphone touch hold --selector <css> | --text <words> --ms <n>
    cdphone touch swipe <x1> <y1> <x2> <y2> --ms <n>
    cdphone touch pinch <cx> <cy> <d0> <d1> --ms <n>

Touches [an element](#touch-an-element), found by a selector or by its words, or a place of the page.

- The places are in CSS pixels. The image that `shot` takes on a phone has more: divide a place in it by
  `devicePixelRatio`.
- A pinch goes from one distance between the fingers, `d0`, to another, `d1`.
- Two gestures asked for at once are done one after the other.

### type

    cdphone type <text> [--into <css>] [--clear]
    cdphone type --file <path> [--into <css>] [--clear]

Puts [a text](#type-a-text) in the field that has the focus.

- `--into <css>` touches a field first.
- `--clear` replaces what the field holds, or only empties it when there is no text.
- `--file <path>` reads the text from a file, or from the standard input with `-`.

### key

    cdphone key <name> [--times <n>]

Presses a key of the page: `enter`, `tab`, `escape`, `backspace`, `delete`, `space`, `up`, `down`, `left`, `right`,
`home`, `end`, `pageup`, `pagedown` or any character, alone or after `ctrl+`, `shift+`, `alt+` and `meta+`, as in
`ctrl+a`. `--times <n>` repeats it.

On a phone, `back`, `home-screen` and `recents` are the keys of Android, 100 times at most. One `back` closes the
keyboard, or [a dialog box](#the-dialog-boxes-of-the-page) of the page, if one is open. Otherwise, it goes back in the
browser. It is never sent to another application, even when the one before has closed the browser: the command then
fails.

### info

    cdphone info

Describes the device, the browser, the screen and the WebGL support that the page gets.

### devices

    cdphone devices

Lists the phones, even those that cannot be used and why, and the targets with their ports.

### doctor

    cdphone doctor

Looks for what prevents cdphone from working. A service or a browser that is not started yet is no problem, as `open`
starts them. While the service runs, `doctor` also tries the browser, in an empty tab of its own that it closes
afterwards.

### up

    cdphone up [--serve <dir>] [--no-local] [--no-android] [--foreground]

Starts the service. `devices` and the commands that act on a page do it too when it is not running. It leaves the phones
as they are until [you use one](phone.md#what-cdphone-changes-on-the-phone).

- `--serve <dir>` chooses [the directory](#files-and-the-served-directory) that it serves.
- `--no-local` leaves out the browser of the computer, `--no-android` the phones.
- `--foreground` keeps the service in the terminal.

After an update of cdphone, the next command stops the service of the other version, starts its own with the same
options, and says so on the error output. The page in use then has to be opened again. When a program is connected to a
port, the service is left as it is, with a warning that names this port, and refuses the commands that it does not know.
Once cdphone is removed from the computer, its service ends by itself within a minute, or as soon as no program is
connected to a port any more.

### down

    cdphone down

Stops the service, and gives each phone its own screen setting back. It also does so when the service no longer runs,
for a phone that [could not do it by itself](phone.md#what-cdphone-changes-on-the-phone), and names those that it could
not check.

### status

    cdphone status

Describes the service: version, process, served directory, targets.

## Targets

A target is one browser on one device, such as `R5CT1234:chrome` for a phone whose serial number is R5CT1234, or
`local:default` for the computer. On phones, cdphone finds Chrome, Brave, Samsung Internet, Edge, any other browser that
opens a DevTools socket, and the WebViews that their application allows to debug, as
`R5CT1234:webview:com.example.app`.

Without `--target`, a command uses the only browser of the only phone. If there are several, it fails and lists them.
This is so even if a single phone is ready, as the same command would go to another one once you have unlocked it. To
always use the same one, name it in the environment variable `CDPHONE_TARGET`, or in the `target` of the
[configuration](configuration.md). `-t` goes before both.

A command never uses the browser of the computer instead: a script that means to test a phone should not pass somewhere
else.

When no browser is open on the phone, `open` opens the one that the phone uses for its links if cdphone can drive it, or
else the first one installed among Chrome, Brave, Samsung Internet, Edge and a few others, and says which one on the
error output. `open -t R5CT1234:brave` opens this one, even next to another. The other commands fail with
`browser_not_running`.

The serial number of a device is enough when it has only one browser: `-t R5CT1234`, or `-t local` for the computer. If
it has several, the command fails and lists them. A WebView is only used when you give its id.

For a phone, a part of its name does too, or the beginning of its serial number, as long as no other phone has the same:
`-t pixel`, or `-t pixel:brave` for one of its browsers. The names of the browsers, which also go after a serial number,
are `chrome`, `brave`, `samsung` and `edge`, or the package of another one.

## Files and the served directory

A phone cannot read the disk of the computer, so the service serves one directory, until `cdphone down`. It is the one
given to `up --serve`, or the `serve.dir` of the [configuration](configuration.md). Without them, it is the directory of
the first file that you open, and a line on the error output names it. A file that is somewhere else is then refused,
with the commands to type to serve its directory instead.

If you did not choose the directory yourself:

- What is hidden in it, such as `.env` or `.git`, is refused, except a file that you open by its name.
- It cannot be your home directory, a directory above it, or the root of a drive. `open` then fails, and gives the
  `up --serve` to type if this is what you want.

## The page in use

`cdphone open` loads the page in a tab of its own, which the next `open` uses again. The tab stays there after
`cdphone down`, and a later `open` takes it back, unless you have gone to another page in it since. The other commands
act on this page and on no other: once it has crashed, or its tab was closed, they fail until the next `open`.

On a phone, the other tabs are yours. Before any `open`, the commands fail with `bad_usage` rather than use one of them.
The browser of the computer has a profile of its own, so they use its most recent tab.

`doctor` does not use them either. Some versions of Chrome for Android show its own tab for a moment, then the one that
you were reading. If you have just opened another one in the background, they can come back to this one instead.

`--current-tab` makes a command act on the tab that the browser shows, whatever `open` has done. A tab that you have
opened in the background is not used, and the command fails when no tab is shown. cdphone leaves the tab when the
command ends, two seconds after the last touch, key or text, or 10 seconds after the last look at its console, and keeps
nothing of what it said. If you hide the page during a touch, cdphone stays until you come back to it, as the page would
otherwise never see the finger go up. `--since` and `--follow` stay with the tab where they have begun, even when you
show another one.

A page hidden by another tab, or by another application of the phone, draws nothing and takes no touch. So each command
brings its page to the front, except `console`, `eval --background` and `shot --source screen`, which shows the screen
as it is. If a script of yours works [through the port](scripting.md#puppeteer-playwright-and-others) at the same time,
this hides its tab, and a line on the error output says so: call `page.bringToFront()` in the script before it goes on.

`eval --background` does not wake the phone either. A page that is hidden still runs its scripts and uses the network,
but its timers go off once per second at most, and `requestAnimationFrame` never does. After a while, Android can freeze
the browser: nothing answers any more, and the command ends with `timeout`.

On a phone, `open`, `touch`, `type`, `key` and a `shot` of the page only succeed with the page on the screen. If the
browser does not come to the front, or leaves it before the end, they
[fail within a few seconds](troubleshooting.md#the-browser-stays-behind-another-application). `eval` and `info` wait for
it for about two seconds, then go on without it.

A WebView opens no tab: the commands use the page that the application shows, and `open` loads its address there.

### The dialog boxes of the page

A dialog box, such as that of `confirm()`, blocks its page until somebody answers it. cdphone does while a command works
on the page: it closes an `alert`, lets a page be left, and answers no to `confirm` and `prompt`. A line on the error
output gives the question. With `--dialogs accept`, it answers yes, and leaves the text that a `prompt` proposes.
`--dialogs dismiss` answers no, as by default. It is of use with `--current-tab` on a phone, where nothing is answered
otherwise. The console keeps them all.

Many pages ask a moment after the click, once a request has ended. So with `--dialogs`, `touch`, `type` and `key` wait
for a question for two seconds at most, and for another one for 0.4 seconds after each answer. A question that comes
later is for the next command, which needs `--dialogs accept` too.

On a phone, a dialog box that opens between two commands is for you. If you leave it open, the next command answers it.
With `--current-tab`, it is always for you: a line on the error output gives the question, and the page does nothing
else before your answer. With `--dialogs`, cdphone answers there too, even what an earlier command has left open, or
what the page has asked within two seconds of a touch, a key or a text. `key back` closes these boxes as well. cdphone
does not see one that opens later: until you answer it on the phone, the commands end with `timeout`.

The browser of the computer has no window by default, so nobody would see its dialog boxes. Between two commands, they
get the same answer as during the last one, which is no without `--dialogs accept`. When it was no, the next command
gives the question. In a tab that only `--current-tab` uses, such as one that the page has opened, this ends two seconds
after the last touch, key or text. A box that opens later blocks this tab: `open` its address instead.

## Touch an element

`touch tap` and `touch hold` find an element by a CSS selector, or by the words that it shows:

```console
$ cdphone touch tap --selector "#send" -t local
✓ Tapped button "Send"   Chrome on this computer

$ cdphone touch tap --text "sign in" -t local
✓ Tapped a "Sign in"   Chrome on this computer
```

cdphone scrolls to the element if needed, waits until it no longer moves, then touches its centre. This also works while
the keyboard of the phone is open. What is missing, hidden or covered has one second to change, as a menu takes a moment
to open. The command then fails, and touches nothing:

- `--selector` takes the first match that is shown. For a box or a switch that the page hides to draw its own, cdphone
  touches its label.
- `--text` looks for whole words, whatever their capitals: `OK` is not found in "Cookies". The label of an icon and the
  hint of a field count too. An element that shows these words and no others is preferred, and waited for during this
  second. When there are several, the only button or link among them is touched, rather than a title. Otherwise, the
  error lists them with a selector for each.
- When something covers the centre of the element, such as a banner, the error names it.

Both also look inside the open shadow roots, but not inside the frames, which only take coordinates.

A place inside an element, as in a game, needs coordinates. They start from the part of the page that can be seen, which
the keyboard of a phone makes smaller and moves, while `getBoundingClientRect()` counts from the whole window. So take
`visualViewport` away from it, as this script does for the centre of a canvas, once it is in view:

```js
(() => {
  const canvas = document.querySelector('canvas');
  canvas.scrollIntoView({ block: 'center', behavior: 'instant' });
  const { x, y, width, height } = canvas.getBoundingClientRect();
  return [x + width / 2 - visualViewport.offsetLeft, y + height / 2 - visualViewport.offsetTop];
})()
```

Run it with `cdphone eval --file place.js`, then give the two numbers to `touch`. `--selector` needs none of this.

Every touch tells what was under the first finger: the button, the link or the field if there was one, or else the
element itself. If it is disabled, a line on the error output says so, as the page may then ignore the touch.

The page also tells cdphone what it has got of a tap or a hold:

- If it got nothing, the command fails with `page_exception`. A tap on an element is first tried a second time, as the
  page can have moved when the keyboard of the phone closes. A touch that the page has got is never repeated, nor one
  that a frame may have got, even if this frame has closed since.
- The command also fails when something else than the element got the touch, because the page has just moved, and when
  the browser has cancelled the tap, as it does for a scroll.
- If the page got the touch without the click that usually follows, or if the click went elsewhere, a line on the error
  output says so. It also does when a menu of the phone has ended a hold, and when the page cannot tell: a frame keeps
  for itself what it gets, and a page can be too busy to answer.

A place out of what can be seen of the page is the exception: the command succeeds, `hit` is `null`, and a line on the
error output gives the size of the part that can be seen.

On a page that is wider than the screen of the phone, Android waits for a second tap, which would zoom in. The page
only gets the click after that, so `touch tap` takes 0.3 seconds more there.

## Type a text

```console
$ cdphone type "me@example.com" --into "#email" -t local
✓ Typed 14 characters   input "Email"   Chrome on this computer

$ cdphone key enter -t local
✓ Pressed enter   Chrome on this computer
```

`--into` touches the field as `touch` does, which opens the keyboard of the phone, and writes after what the field
holds. Without it, the text goes where the cursor is, even inside a frame or a shadow root.

The page gets the text in one piece, with the events `beforeinput` and `input`, as when a keyboard suggests a word. If
it waits for the event `keydown`, use `key`.

No text is lost without a word. The command fails when no field has the focus, when the field is read-only or disabled,
and when it takes nothing of the text. When only you can tell whether all is well, the command succeeds, and a line on
the error output says what to check:

- The field only holds a part of the text, because of its `maxlength`, or of a script that removes the letters.
- The page has got the text, but the field does not hold it: the page has refused it, or used it at once, as some chats
  do.
- With `--clear`, the field holds the same as before, and more than the text: the page may have put the old one back.
- The field is in the frame of another site, where cdphone cannot look.

The text is not written in the log of the service, but your shell keeps the commands that you type. Give a password with
`--file <path>`, or through a pipe with `--file -`. The end of the last line is left out.

A text that starts with a dash goes last, after `--`, as in `cdphone type --into "#degrees" -- "-5"`. A shell can also
change the text. Put it in a file, in UTF-8, if it has double quotes or goes through a pipe in
[Windows PowerShell](troubleshooting.md#windows-powershell-changes-the-quotes-and-the-accents), or if it starts with a
slash in [Git Bash](troubleshooting.md#git-bash-changes-what-starts-with-a-slash).

## What eval can return

The value has to fit in JSON. On its own, a DOM node, a function, a `Map` or a `Date` is refused with an error that says
so, `NaN` comes as the text `"NaN"`, and a typed array comes as an array. Inside an object or an array, there is no
error, and these values are lost or changed without a word:

| Inside an object or an array | What you get | What to return instead |
|---|---|---|
| `NaN`, `Infinity` | `null` | their text: `Array.from(values, String)` |
| a typed array | `{"0":1,"1":2}` | an array: `Array.from(bytes)` |
| a DOM node, a function, a `Map`, a `Date` | `{}`, or nothing | the properties that you need |

```console
$ cdphone eval "[1, NaN, Infinity]" -t local --json
{"ok":true,"target":"local:default","durationMs":2,"data":{"type":"object","value":[1,null,null]}}

$ cdphone eval "Array.from([1, NaN, Infinity], String)" -t local --json
{"ok":true,"target":"local:default","durationMs":1,"data":{"type":"object","value":["1","NaN","Infinity"]}}
```

A shell can change the code before cdphone gets it. Write its strings with single quotes, or use `--file`. See what
[Windows PowerShell](troubleshooting.md#windows-powershell-changes-the-quotes-and-the-accents) and
[Git Bash](troubleshooting.md#git-bash-changes-what-starts-with-a-slash) do.

## In a terminal

Results are laid out for reading, with colours if the terminal has them, and a line tells what a long command is doing.
A mistyped command or option gets a suggestion. `NO_COLOR=1` removes the colours, `FORCE_COLOR=3` asks for all of them
if cdphone finds too few, and `--json` gives what a script gets.

As soon as the output goes to a file, a pipe or a script, it is one line of JSON, without any colour.

## Results and exit codes

The result is on the standard output, and the warnings are on the error output. The JSON is one line of ASCII: an accent
is written as `\u00e9`, which any JSON parser turns back into the character. A result has `ok`, `durationMs`, the
`target` when there is one, or the serial number of the phone that has a problem, and either `data` or `error`:

```console
$ cdphone eval "missing.thing" -t local --json
{"ok":false,"target":"local:default","durationMs":2,"error":{"code":"page_exception","message":"Uncaught ReferenceError: missing is not defined","hint":"Check the expression, and what it uses in the page. A shell can change the quotes, the slashes and the dollar signs: write the strings with single quotes, or put the code in a file and use --file.","retryable":false,"details":{"text":"Uncaught ReferenceError: missing is not defined\n    at <anonymous>:1:1","line":1}}}
```

`hint` says what to do. `retryable` is true when the same command may succeed a little later.

| Exit code | Meaning | `error.code` |
|---|---|---|
| 0 | Success | |
| 2 | Wrong command, option or configuration | `bad_usage`, `config_invalid` |
| 3 | The computer is not ready, or the result could not be written | `adb_not_found`, `chrome_not_found`, `service_not_running`, `port_in_use` |
| 4 | The device or its browser cannot be used | `no_device`, `device_unauthorized`, `device_offline`, `device_locked`, `device_port_unavailable`, `browser_not_running`, `target_not_found`, `target_ambiguous` |
| 5 | Out of time | `timeout` |
| 6 | Error in the page | `page_exception`, `page_crashed`, `navigation_failed` |
| 7 | This target cannot do that | `unsupported_on_target` |
| 70 | Bug in cdphone | `internal` |

`doctor` gives its list of checks in `data.checks` and ends with 3 if the first problem is on the computer, 4 if it is
on the phone or in the page, 0 if there is none. A check has found a problem when its `ok` and its `skipped` are both
`false`.

A page that the server answers with an error, such as 404, has loaded all the same: `open` succeeds, gives the number in
`data.status`, and writes a warning.

## What each command returns

The commands that a script reads most answer like this. In the last two, `--since` leaves out what was read before: the
page has written `low on memory` after its first message.

```console
$ cdphone devices --json
{"ok":true,"durationMs":3,"data":{"devices":[{"serial":"local","label":"This computer","driver":"local","state":"ready"}],"targets":[{"id":"local:default","driver":"local","serial":"local","browser":{"slug":"default","name":"Chrome","version":"151.0.7922.34"},"headless":true,"capabilities":{"cdp":true,"eval":true,"screenshot":["page"],"touch":"synthetic"},"gatewayPort":9322}]}}

$ cdphone open examples/pages/scene.html --wait -t local --json
{"ok":true,"target":"local:default","durationMs":512,"data":{"url":"http://localhost:4780/scene.html","status":200}}

$ cdphone shot -t local --json
{"ok":true,"target":"local:default","durationMs":92,"data":{"path":"P:\\cdphone\\cdphone-out\\shot-local-default-20261226-192153.png","width":764,"height":429,"bytes":2100}}

$ cdphone console --since 1 -t local --json
{"ok":true,"target":"local:default","durationMs":1,"data":{"entries":[{"seq":2,"ts":1798309314512.253,"kind":"warning","text":"low on memory","line":1}],"cursor":2}}

$ cdphone console --since 2 -t local --json
{"ok":true,"target":"local:default","durationMs":0,"data":{"entries":[],"cursor":2}}
```

| Command | Fields of `data` |
|---|---|
| `up`, `status` | `version`, `pid`, `startedAt`, `controlPort`, `serve` (its `dir` and its `port`, with `isImplicit` when [you did not choose this directory](#files-and-the-served-directory), or `null` when nothing is served), `drivers` (`local` for the browser of the computer, `android` for the phones, without those left out) and `targets`. `up` adds `alreadyRunning`. |
| `down` | `wasRunning`, and `warnings`, a list of what could not be cleaned up, such as the settings of a phone that is gone. When a service that was killed may have left phones changed, also `restored`, the names of those that only got their setting back now. When nothing was running and no phone was changed, there is neither. |
| `doctor` | `checks`, each with `id`, `ok`, `skipped`, `detail` and, when it has found a problem, `code`, as in `error.code`, and `hint`. |
| `devices` | `devices`, each with `serial`, `label`, `driver`, `state` and, when there is something to do, `hint`. Some have `otherBrowsers`. Also `targets`. |
| `open` | `url`, the address after any redirection, without the name and the password that it can hold, and `status`, the HTTP status, or `null` where there is none, as for `about:blank`. |
| `eval` | `type`, the JavaScript type, and `value`, which is `null` for `undefined`. With `--no-await`, a promise gives the type `promise` and the value `null`. |
| `shot` | `path`, the full path of the image, `width` and `height`, its size in pixels, and `bytes`, the size of the file. |
| `console` | `entries` and `cursor`. |
| `info` | `target`, `device` and `page`. |
| `type` | `field`, what has taken the text, described like `hit` below, and `length`, how many characters of the text it holds. An emoji counts for one. |
| `key` | Nothing: `{}`. |
| `touch` | `hit`, what was under the first finger: its `tag`, its `text`, cut after 80 characters, and a `selector` that finds it again, or `null` if there is none. It is `null` when there was nothing, as out of the page, and left out when the page was too busy to tell. What is typed in a field is never given. |

- `otherBrowsers` lists the browsers of a phone that cdphone sees and does not drive yet: `["Firefox"]`.
- The `label` of a device is the name that a phone is sold under, or else its model. Its `state` is `ready`, `locked`,
  `no_browser`, `unauthorized`, `offline` or `unavailable`. The last one comes with an `error`, which looks like that of
  a command, and so does `no_browser` when `open` would find no browser to open there, unless `-t` names one.
- In `targets`, `id` is what `--target` takes, and `gatewayPort` the port for your own scripts, or `null` as long as the
  target has none. `browser` gives the `name` and the `version`, `alias` the short name that you chose, if any, and
  `capabilities.screenshot` what `shot --source` accepts. `headless` is `true` when the browser has no window.
- An entry of the console has `seq`, its number, `ts`, its time in milliseconds since 1970, `kind` (`log`, `debug`,
  `info`, `warning`, `error`, `exception` or `browser`), `text` and, when they are known, `url` and `line`. With
  `--follow`, each line is one entry alone.
- The console starts empty with each page that `open` loads. It keeps the last 5000 messages, and fewer when they are
  very long: 25 million characters in all. A message of more than 100,000 characters is cut, and says so.
- Give the `cursor` of the console to the next `--since`. The numbers go on when another page is opened, and start again
  from 1 each time the service starts. With `--current-tab`, each tab has numbers of its own, which are far from those
  of the others, and a number that no tab has given is refused.
- In `info`, `device` has `name`, `manufacturer`, `model`, `androidVersion`, `sdk`, `soc`, `hardware`, `gles`, `density`
  and `size` for a phone, and `os`, `release`, `arch` and `cpu` for the computer. The name is the model when the phone
  has no other. `page` has `userAgent`, `devicePixelRatio`, `screen`, `viewport`, `webgl2`, `webgl1` and `diagnostics`,
  which comes [from the page itself](page-hooks.md). `webgl2.supported` tells whether WebGL2 works. If so,
  `webgl2.unmaskedRenderer` names what draws the page, next to its `version`, its `maxTextureSize`, its `extensions` and
  the `precision` of its shaders.

