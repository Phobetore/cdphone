# Prepare a phone

## Turn on USB debugging

1. In the settings of the phone, open "About phone" and tap "Build number" seven times, until it says that you are a
   developer.
2. Open "Developer options", which is now in "System", and turn on "USB debugging".
3. Connect the phone with a data cable, unlock it, and accept "Allow USB debugging".
4. Run `cdphone doctor`, which says what is still missing.

The names change a little from one brand to another. If you do not find them, look for "build" in the search of the
settings, or see [the page of Android](https://developer.android.com/studio/debug/dev-options).

### Samsung

"Build number" is in "About phone", then "Software information".

### Xiaomi, Redmi and POCO, with HyperOS

What to tap seven times is "OS version", in "About phone". "Developer options" is then in "Additional settings".

If `cdphone key back` fails and speaks of `INJECT_EVENTS`, also turn on "USB debugging (Security settings)" in the
developer options, then restart the phone.

Is it elsewhere on your phone? [Say where](https://github.com/Phobetore/cdphone/issues/new?template=device_report.yml),
and it will be written here.

## What cdphone changes on the phone

One setting, "Stay awake" of the developer options, which keeps the screen on while the phone is plugged in. It only
changes while you use the phone: from the first command, or the first connection of a script, until `cdphone down`, or
until nothing has used the phone for 10 minutes. `cdphone devices`, `doctor` and `status` leave it as it is, and a phone
that already stays awake on USB keeps its own setting. If the phone refuses the change, `cdphone devices` says so: turn
on "Stay awake" yourself.

The phone puts the previous value back by itself. It also does when you pull the cable out, when the service is killed
and when the computer stops. A value that you have chosen meanwhile stays.

A phone that restarts meanwhile cannot do it, and one whose USB debugging is turned off may not. It then gets this value
back as soon as the service sees it again. Without the service, plug the phone in and run `cdphone down`, which also
names the phones that it could not check.

cdphone installs nothing there. Only the tab of `cdphone open` stays, until you close it.

When you no longer need the phone for this, or before you give it to somebody else, see
[what to turn off](../SECURITY.md#when-you-give-a-phone-back).
