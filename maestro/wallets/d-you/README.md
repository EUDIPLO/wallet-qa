# d-you adapter (Sandbox build)

Maestro adapter for d-you, written from the screens of **d-you Sandbox 0.103.3-Sandbox
(`org.sprind.wallet.sandbox`) on a Pixel 9 Pro XL, Android 17, phone in German**, against the
hosted Wallet QA instance (first written from 0.102.0).

| File | Does |
| --- | --- |
| `test.yaml` | The generic loop, unchanged from `example/`. |
| `strings.js` | d-you's screen texts (German), and the build's label in Android's app chooser. |
| `open-in-wallet.yaml` | Picks the d-you build in Android's app chooser, for this link only. |
| `accept-offer.yaml` | Offer → claims sheet (`claims-shown`) → "Hinzufügen"; d-you's issuance errors. Not mapped: PIN, success. |
| `share.yaml` | Mapped: d-you's error dialog on a request. Not mapped: consent, PIN. |
| `refuse.yaml` | Answers `refused` and `no-crash` from the error dialog; not run on a refusal test yet. |
| `studio.example.yaml` | Launcher for Maestro Studio: copy to `studio.yaml` (ignored by git), fill in the login, open it in Studio. |

Screens the adapter does not know fail the flow with a message and a screenshot
(`d-you-unknown-screen`, `d-you-after-add`).

## d-you ignores Maestro's taps

d-you reacts to a finger only. Maestro's `tapOn` (by text or by point), `adb shell input tap`
and `input motionevent` reach the phone, and d-you ignores all of them; Paradym took the same
taps on the same phone. Reading the screen works.

So the flows tap d-you through the **virtual touchscreen** in `maestro/scripts/vtouch`
(see its README): `tap.js` asks the helper `tap-server.mjs` to tap an element by its text,
and the helper taps it on a virtual HID touchscreen that Android treats like the phone's own.
Android's own screens (the app chooser) still take Maestro's `tapOn`.

- `run.sh` starts the helper when `VTOUCH=1` is in `maestro/.env`.
- From Maestro Studio, start it in a terminal first: `node maestro/scripts/vtouch/tap-server.mjs`.

## Which build

Android lists d-you's builds in the chooser as "d-you", "d-you Dev" and "d-you Sandbox", and
all of them handle `openid-credential-offer://` and `openid4vp://`. `WALLET_LABEL` picks the
build (default `d-you Sandbox`); set `WALLET_APP_ID` to the matching package:

| Build | `WALLET_APP_ID` | `WALLET_LABEL` |
| --- | --- | --- |
| Sandbox | `org.sprind.wallet.sandbox` | `d-you Sandbox` (default) |
| Dev | `org.sprind.wallet.dev` | `d-you Dev` |
| Store | `codes.common.dyou.prod` | `d-you` |

Only the Sandbox build has been run.

## Run

```bash
maestro/run.sh d-you I-EAA-NOTX P-EAA-ONE
```

with `WALLET_APP_ID=org.sprind.wallet.sandbox`, `VTOUCH=1` (and `WALLET_NAME`,
`WALLET_VERSION`) in `maestro/.env`.

The Sandbox build logs its OpenID4VCI/OpenID4VP traffic and errors to logcat
(`OpenId4VciManager`, `OpenId4VpManager`); Maestro saves it as `logs/device-logcat.txt` in the
test's debug folder. That is where the reasons below come from.

## Results so far (2026-12-01)

With access certificates from the EUDI Hub Sandbox Access CA on the hosted instance, d-you
now trusts the issuer and the verifier far enough to show their screens:

| Test | Result | Why |
| --- | --- | --- |
| I-EAA-NOTX | failed | d-you shows the offer ("Dieser Nachweis wird hinzugefügt:", FitLife Mitgliedschaft), the claims sheet, and takes "Hinzufügen". Then *"Oops! Es ist ein Fehler aufgetreten / Something went wrong issuing your document(s)"*; logcat: `IllegalArgumentException: Missing issuer info` in `OpenId4VciManager`, after fetching the offer and both metadata documents (all 200) and before any token request. EUDIPLO never sees a credential request, so the step times out. |
| P-EAA-ONE | failed | d-you opens its consent screen (verifier shown as "Relying Party") and lays *"Etwas ist schiefgelaufen"* over it; logcat: `Invalid resolution: MissingRequiredRegistrationCertificate`, which d-you also sends to the response URI as an error. |

Both are on the Wallet QA side: the verifier sends no registration certificate, and the issuer
lacks something d-you needs as "issuer info" (not yet known what). The screens after a
successful issuance (PIN, success) and the consent and PIN screens of a presentation can be
mapped once those are fixed.

Earlier (2026-11-27, Wallet QA test root for access certificates) d-you stopped before the offer
with *"Der Anbieter konnte nicht verifiziert werden"*.
