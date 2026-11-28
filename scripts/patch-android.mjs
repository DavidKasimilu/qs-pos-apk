// Run AFTER `npx cap add android`. Customises the generated native project:
// icons, white splash, permissions, portrait + keyboard resize, version, release signing.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const android = path.join(root, 'android');
const app = path.join(android, 'app');
const res = path.join(app, 'src', 'main', 'res');
const cfg = JSON.parse(fs.readFileSync(path.join(root, 'native.config.json'), 'utf8'));

function die(msg) { console.error(`\n[patch-android] ${msg}\n`); process.exit(1); }
function edit(file, fn) { fs.writeFileSync(file, fn(fs.readFileSync(file, 'utf8'))); }
function must(src, re, what) { if (!re.test(src)) die(`Could not find ${what}. The Capacitor template changed; adjust scripts/patch-android.mjs.`); }

if (!fs.existsSync(android)) die('android/ folder missing. Run `npx cap add android` first.');

// ---- version (versionName from the web app, versionCode always increases) ----
const webCfg = fs.readFileSync(path.join(root, 'web', 'js', 'config.js'), 'utf8');
const versionName = (webCfg.match(/APP_VERSION:\s*'([^']+)'/) || [])[1] || '1.0.0';
const versionCode = parseInt(process.env.QS_VERSION_CODE || String(Math.floor(Date.now() / 60000)), 10);

// ---- target SDK (34 keeps the classic non edge-to-edge layout on Android 15) ----
edit(path.join(android, 'variables.gradle'), (s) => {
  must(s, /targetSdkVersion\s*=\s*\d+/, 'targetSdkVersion in variables.gradle');
  return s.replace(/targetSdkVersion\s*=\s*\d+/, `targetSdkVersion = ${cfg.targetSdk}`);
});

// ---- app/build.gradle: version + signing ----
edit(path.join(app, 'build.gradle'), (s) => {
  must(s, /versionCode\s+\d+/, 'versionCode');
  must(s, /versionName\s+"[^"]*"/, 'versionName');
  must(s, /buildTypes\s*\{\s*release\s*\{/, 'buildTypes { release {');
  s = s.replace(/versionCode\s+\d+/, `versionCode ${versionCode}`)
       .replace(/versionName\s+"[^"]*"/, `versionName "${versionName}"`);
  const signing = `signingConfigs {
        release {
            storeFile file(System.getenv("QS_KEYSTORE_PATH") ?: "../../keystore/qspos-test.jks")
            storePassword System.getenv("QS_KEYSTORE_PASSWORD") ?: "qspos-test-123"
            keyAlias System.getenv("QS_KEY_ALIAS") ?: "qspos"
            keyPassword System.getenv("QS_KEY_PASSWORD") ?: "qspos-test-123"
        }
    }
    `;
  s = s.replace(/buildTypes\s*\{\s*release\s*\{/, (m) => signing + m + '\n            signingConfig signingConfigs.release');
  return s;
});

// ---- AndroidManifest ----
edit(path.join(app, 'src', 'main', 'AndroidManifest.xml'), (s) => {
  must(s, /<activity/, '<activity> in AndroidManifest.xml');
  must(s, /<\/manifest>/, '</manifest> in AndroidManifest.xml');
  s = s.replace('<activity',
    `<activity\n            android:screenOrientation="${cfg.orientation}"\n            android:windowSoftInputMode="adjustResize"`);
  const perms = ['VIBRATE', 'ACCESS_NETWORK_STATE', 'CAMERA']
    .filter((p) => !s.includes(`android.permission.${p}"`))
    .map((p) => `    <uses-permission android:name="android.permission.${p}" />`).join('\n');
  const feat = s.includes('android.hardware.camera"') ? '' :
    '\n    <uses-feature android:name="android.hardware.camera" android:required="false" />';
  return s.replace('</manifest>', `${perms}${feat}\n</manifest>`);
});

// ---- icons: replace adaptive icon with our PNG launcher icons ----
for (const d of fs.readdirSync(res).filter((n) => n.startsWith('mipmap-'))) {
  if (d.startsWith('mipmap-anydpi')) fs.rmSync(path.join(res, d), { recursive: true, force: true });
  else for (const f of ['ic_launcher.png', 'ic_launcher_round.png', 'ic_launcher_foreground.png']) fs.rmSync(path.join(res, d, f), { force: true });
}
fs.cpSync(path.join(root, 'native', 'res'), res, { recursive: true, filter: (p) => !p.includes(`${path.sep}splash`) });

// ---- splash: plain white (the app draws its own splash screen) ----
const whiteSplash = path.join(root, 'native', 'res', 'splash', 'splash.png');
(function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (e.name === 'splash.png') fs.copyFileSync(whiteSplash, p);
  }
})(res);

console.log(`[patch-android] ${cfg.appId}  v${versionName} (code ${versionCode})  targetSdk ${cfg.targetSdk}`);
