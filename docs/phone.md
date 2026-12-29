# Prepare a phone

## Turn on USB debugging

1. In the settings of the phone, open "About phone" and tap "Build number" seven times, until it says that you are a
   developer.
2. Open "Developer options", which is now in "System", and turn on "USB debugging".
3. Connect the phone with a data cable, unlock it, and accept "Allow USB debugging".
4. Run `cdphone doctor`, which says what is still missing.

The names change a little from one brand to another. If you do not find them, look for "build" in the search of the
settings, or see [the page of Android](https://developer.android.com/studio/debug/dev-options).

### Xiaomi, Redmi and POCO, with HyperOS

What to tap seven times is "OS version", in "About phone". "Developer options" is then in "Additional settings".

Is it elsewhere on your phone? [Say where](https://github.com/Phobetore/cdphone/issues/new?template=device_report.yml),
and it will be written here.

## What cdphone changes on the phone

One setting, "Stay awake" of the developer options, which keeps the screen on while the phone is plugged in.
`cdphone down` gives it its previous value back. If the phone was unplugged by then, plug it in and run `cdphone down`
again, even if the service no longer runs: it names the phones that are still changed.

cdphone installs nothing there. Only the tab of `cdphone open` stays, until you close it.

When you no longer need the phone for this, or before you give it to somebody else, see
[what to turn off](../SECURITY.md#when-you-give-a-phone-back).
