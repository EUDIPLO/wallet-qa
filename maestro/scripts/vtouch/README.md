# Virtual touchscreen (taps for wallets that ignore Maestro)

Some wallets ignore every tap that does not come from a finger: d-you ignores Maestro's
`tapOn` as well as `adb shell input tap`. This folder taps for them through a virtual HID
touchscreen, which Android treats like the phone's own touchscreen.

| File | Does |
| --- | --- |
| `tap-server.mjs` | Runs on the Mac while the flows run. Creates the touchscreen on the phone, reads the screen from Maestro's driver, taps elements by text. |
| `vtouch.sh` | Runs on the phone (`adb shell`): creates the device through `/dev/uhid` and taps where its input says. The device goes away when the helper stops. |
| `tap.js` | For the flows: `runScript` with `TEXT` (a regex, like `tapOn`), optional `INDEX`, `TIMEOUT`, `VTOUCH_URL`. |

```yaml
- runScript:
    file: ../../scripts/vtouch/tap.js
    env:
      TEXT: ${output.t.add}
```

## Running it

- `run.sh` starts and stops the helper when `VTOUCH=1` is in `maestro/.env` (log:
  `maestro/vtouch.log`).
- Otherwise start it yourself and leave it running: `node maestro/scripts/vtouch/tap-server.mjs`
  (Ctrl-C stops it and removes the device).
- `VTOUCH_PORT` (default 8790) and `ANDROID_SERIAL` (when several devices are connected).

Needs Node 20+ and `adb`; no packages, no root. Android only. The helper runs `adb` by its
full path: `ADB` if set, else the Android SDK's `platform-tools` (`ANDROID_HOME`), else the
first `adb` on `PATH`. It prints the one it uses.

## How it finds the element

The helper asks Maestro's own driver on the phone for the screen (the `viewHierarchy` call of
`maestro_android.proto`, gRPC). That driver runs only while a flow or Maestro Studio is
connected, so taps work only then. Maestro Studio uses device port 7001, `maestro test` a random
port; the helper looks up the port each time. It matches the element's text or
content-desc against the whole regex, ignoring case, and with several matches taps the last
one in the hierarchy (the topmost: a sheet or dialog over the screen) unless `INDEX` says
otherwise. It waits up to `TIMEOUT` ms (default 10000) for the element.

This relies on Maestro's internal driver interface, not a published API. Written against
Maestro CLI 2.12.1; when a Maestro update breaks it, the helper answers "Unexpected answer from
Maestro's driver".

## Why a HID device

Taps from `input tap`, `input motionevent` and Maestro's UiAutomation reach the phone and are
delivered, yet d-you ignores them. Writing to the real touchscreen (`/dev/input/event*`)
is refused for `adb` on a normal phone build. `/dev/uhid` is open to `adb`'s shell user, and a
HID multitouch digitizer created there becomes an input device like any touchscreen. It must
be a multitouch descriptor (with a contact id): the kernel's `hid-multitouch` driver then
marks it as a direct-touch device; a plain digitizer shows up in Android as a mouse.
