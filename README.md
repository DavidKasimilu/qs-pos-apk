# QuickSell POS – Android app

Android wrapper (Capacitor) around the existing QuickSell POS Mobile web app.
Your web code lives untouched in `web/`; GitHub Actions turns it into an installable APK.

## Get a test APK

1. Create a GitHub repo (or a branch) and push everything in this folder.
2. Open the **Actions** tab → **Build Android APK** (runs on every push; or press **Run workflow**).
3. When it turns green (about 5–8 min) the APK is published under the repo's **Releases** page. Download it from there, or open the phone browser at
   `https://github.com/<you>/<repo>/releases/latest/download/QuickSellPOS-latest.apk` (always the newest build).
4. Install it on the phone (allow "install unknown apps" once).

If the repo is private, only people signed in with access can download. If the workflow can't create releases, enable Settings → Actions → General → Workflow permissions → **Read and write**.

## Updating the app later (install over the old one)

Android only accepts an update when three things match, and this project handles all three:

| Needs to stay the same / increase | How it is handled |
|---|---|
| Package name | `com.quicksell.pos` (set in `native.config.json` and `capacitor.config.json`). **Never change it** after you have installed. |
| Signing key | A fixed key. Out of the box the bundled **test key** in `keystore/` is used, so every build is signed identically. |
| versionCode | Auto-generated from the build time, so each new build is always higher. |

To release an update: change anything (usually just replace the files in `web/`), push, download the new APK, install over the old one. Login, offline data and settings are kept.

## Use your own signing key (recommended before real users)

The bundled test key is public in the repo, so use it for testing only.
1. Run `scripts/make-keystore.sh` (needs Java) once.
2. Add the 4 secrets it prints to GitHub → Settings → Secrets and variables → Actions.
3. Back up `release.jks`. Switching key later means testers must uninstall once.

## Updating the web app

Replace the contents of `web/` with the latest PWA files (index.html, js/, css/, assets/ ...) and push.
`scripts/prepare-web.mjs` re-applies five small native patches and **fails the build with a clear message** if the web code changed in a place it patches.

What the patches do:
- Supabase and Lucide icons are bundled locally instead of loaded from CDNs (works offline, no `@latest` surprises).
- Service worker is disabled inside the app (files already ship in the APK, and a cache-first worker would keep serving old files after an update).
- Share / PDF receipt uses the Android share sheet; external links open in an in-app browser.
- Receipt links use `receiptBaseUrl` from `native.config.json`, not `https://localhost`.

## Settings you may want to change (`native.config.json`)

- `receiptBaseUrl`: public URL where `receipt.html` is hosted (default is a guess: `https://davidkasimilu.github.io/qs-pos-mobile/`).
- `orientation`: `portrait` (same as the PWA manifest). Use `unspecified` to allow rotation.
- `targetSdk`: 34 keeps the same layout as the PWA on Android 15. Move to 35+ (and add edge-to-edge insets) before a Play Store release.

## Notes

- The app runs from `https://localhost` inside the app, so it has its own storage: sign in once on first launch (data from the browser/PWA version is not shared).
- Password-reset email links open in the phone browser, not the app.
- Build locally: `npm install && npm run prepare:web && npx cap add android && npm run android:patch && npx cap sync android && cd android && ./gradlew assembleRelease` (JDK 21 + Android SDK).
