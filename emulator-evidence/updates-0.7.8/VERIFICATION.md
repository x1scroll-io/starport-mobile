# Platform-gated web copy — Android 0.7.8 (versionCode 60)

## What changed (shared web layer, starport-extension 0.1.0.79)

Host-sensitive copy that used to leak extension-only wording onto the mobile
builds is now gated by `Capacitor.getPlatform()` (the single `detectHost()`
detector in `src/updatesPlatform.ts`). Every phrase lives in
`src/platformCopy.ts` as a pure function of the host; the Android/iOS shells and
the Chrome extension now each get their own words.

Surfaces fixed:

| Surface | Extension | Android / iOS |
| --- | --- | --- |
| dApp lock error | "Open the extension and unlock first." | "Open the app and unlock first." |
| Settings session line | "reloading the extension always clears it" | "reloading the app always clears it" |
| Help — remove data | "removing the extension through your browser deletes its local profile data" | "uninstalling the app deletes its local data" |
| API key / RPC notes | "this browser profile" | "this device" |
| Auto-load disclosure | "watch for an extension … (Norton, McAfee, Windows Defender)" | "may flag an app …" (no desktop AV names) |
| Passphrase error | "Restore the extension data" | "Restore the app data" |
| About version line | manifest version | **native app version** via `resolveAppVersion()` |

## On-device verification (Android 0.7.8, emulator `starport_test`)

Bridge values read over CDP:

- `Capacitor.getPlatform()` → `android`
- `Capacitor.Plugins.SecureVault.getAppVersion()` → `{ "version": "0.7.8", "build": 60 }`

Asserted on-device (all ✅):

- About version line = `Starport 0.7.8` (not the web build `0.1.0.79`)
- Wallet updates card = Google Play copy + install-from-file caveat + screenshots panel, **no** TestFlight text
- Help = "uninstalling the app deletes its local data", **no** "removing the extension"
- API keys = "this device", **no** "this browser profile"

Screenshots: `00-onboarding-mnemonic.png`, `01-home.png`, `02-settings-about.png`,
`03-updates-card-android.png`, `04-help-remove-data.png`, `05-api-keys.png`.
Driven by `test/platform-copy-verify.mjs`.

## iOS (logic-verified, not device-verified)

iOS is NOT device-verified here. It is logic-verified by the table-driven test
`starport-extension/test/platformCopy.test.mjs` (and the existing
`updatesPlatform.test.mjs`), which assert per-host that mobile copy never
contains "Open the extension", "browser profile", "removing the extension",
"Windows Defender" — and that the extension never contains "Open the app",
"uninstalling the app", or "this device".

For the iOS shell to actually show the native version (not fall back to the
manifest), the iOS owner must run `cap sync ios` once `@capacitor/app` is
present and its `SecureVault` plugin gains `getAppVersion()` (see
`updatesPlatform.ts` — Android ships it; iOS gains it on sync).
