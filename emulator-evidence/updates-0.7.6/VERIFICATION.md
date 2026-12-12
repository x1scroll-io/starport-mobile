# Wallet updates card — Android 0.7.6 (versionCode 58)

## What was verified (on-device, emulator)

The "Wallet updates" screen now renders the **Android** copy and reports the
**native app version**, not the web-layer build.

On-device bridge values (via CDP into the WebView):

- `Capacitor.getPlatform()` → `android`
- `Capacitor.Plugins.SecureVault.getAppVersion()` → `{ "version": "0.7.6", "build": 58 }`
- `Capacitor.Plugins.App.getInfo()` → `{ "version": "0.7.6", "build": "58", ... }`

Rendered card (innerText):

```
Wallet updates
Installed version 0.7.6
Google Play installs updates automatically for apps installed from Play. ...
If this build was installed from a file, Play cannot update it — ...
Open Play listing   Back
Screenshots are blocked in this build. A tester can allow them for this session ...
Allow screenshots   Block again
```

## Screenshots

- `00-launch.png` — fresh-install onboarding screen (before navigation).
- `01-updates-card-android.png` — Settings → Wallet updates, showing
  `Installed version 0.7.6`, the Play auto-update + install-from-file copy, and
  the screenshots panel.

## iOS (logic-verified, not device-verified)

The shared web layer (src/updatesPlatform.ts) maps the host via
`Capacitor.getPlatform()`:

- `ios` → TestFlight copy ("Updates come through TestFlight. Open TestFlight
  to install the newest build."), **no** screenshots panel, **no** Play /
  install-from-file text.
- The version comes from `App.getInfo().version` (CFBundleShortVersionString)
  once `@capacitor/app` (added in this change set) is synced by the iOS owner's
  `cap sync ios`. Until that sync, iOS falls back to the manifest version.

Unit tests (`../starport-extension/test/updatesPlatform.test.mjs`) cover the
platform→copy mapping and version-source selection.
