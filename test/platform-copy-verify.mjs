/**
 * platform-copy-verify.mjs — on-device verification of the host-gated web copy
 * (Android 0.7.8 / versionCode 60).
 *
 * Installs the screenshot-capable (-PnoSecure) release APK, drives the WebView
 * over CDP, and asserts + screenshots every surface whose copy changed in the
 * shared web layer:
 *   1. Settings → About          (native app version, not the web build)
 *   2. Settings → Wallet updates (Play copy + screenshots panel, no TestFlight)
 *   3. Settings → Help           ("uninstalling the app", not "the extension")
 *   4. Settings → API keys       ("this device", not "this browser profile")
 *
 * iOS is NOT device-verified here — it is logic-verified by
 * starport-extension/test/platformCopy.test.mjs (table-driven).
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { listTargets, CDP, evalJS, capture } from './cdp.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const EVID = path.resolve(here, '..', 'emulator-evidence', 'updates-0.7.8');
fs.mkdirSync(EVID, { recursive: true });
const ADB = process.env.ADB || '/opt/android-sdk/platform-tools/adb';
const APK = path.resolve(here, '..', 'android', 'app', 'build', 'outputs', 'apk', 'release', 'app-universal-release.apk');
const PKG = 'io.starport.mobile';
const PW = 'Starport-Test-123';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function adb(...args) { return execFileSync(ADB, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }); }

let failures = 0;
function ok(name, cond, extra = '') {
  console.log(`${cond ? '  ✅' : '  ❌'} ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) failures++;
}

async function shot(cdp, name) {
  const buf = await capture(cdp);
  fs.writeFileSync(path.join(EVID, name), buf);
  console.log(`  📸 ${name} (${buf.length} bytes)`);
}

async function waitFor(cdp, expr, timeout = 30000, poll = 400) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try { if (await evalJS(cdp, expr)) return true; } catch (e) {}
    await sleep(poll);
  }
  return false;
}

async function main() {
  console.log('[0] install screenshot-capable release APK (fresh)');
  try { adb('uninstall', PKG); } catch {}
  adb('install', '-r', APK);
  adb('shell', 'am', 'start', '-n', `${PKG}/.MainActivity`);
  await sleep(4000);

  const pid = adb('shell', 'pidof', PKG).toString().trim();
  console.log('    pid:', pid);
  adb('forward', 'tcp:9222', `localabstract:webview_devtools_remote_${pid}`);
  await sleep(1500);

  const targets = await listTargets(9222);
  const page = targets.find((t) => t.type === 'page');
  if (!page) throw new Error('no CDP page target');
  const cdp = await CDP.connect(page.webSocketDebuggerUrl);
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');

  console.log('\n[1] bootstrap — host is android, native app version bridge present');
  const platform = await evalJS(cdp, 'window.Capacitor && window.Capacitor.getPlatform()');
  ok('Capacitor.getPlatform() === "android"', platform === 'android', String(platform));
  const appVer = await evalJS(cdp, 'window.Capacitor.Plugins.SecureVault.getAppVersion()', { awaitPromise: true });
  ok('SecureVault.getAppVersion() returns 0.7.8', appVer && appVer.version === '0.7.8', JSON.stringify(appVer));

  console.log('\n[2] reach Home (create disposable wallet)');
  const onOnboard = await evalJS(cdp, '!!document.getElementById("create")');
  if (onOnboard) {
    await evalJS(cdp, 'document.getElementById("create").click()');
    await waitFor(cdp, 'document.querySelectorAll(".word").length>0', 60000);
    const words = await evalJS(cdp, 'Array.from(document.querySelectorAll(".word")).map(e=>e.textContent.replace(/^\\d+/,"").trim())');
    await shot(cdp, '00-onboarding-mnemonic.png');
    await evalJS(cdp, 'document.getElementById("wrote").click()');
    await waitFor(cdp, 'document.querySelectorAll(".quiz").length>0', 15000);
    const idx = await evalJS(cdp, 'Array.from(document.querySelectorAll(".quiz")).map(e=>Number(e.dataset.i))');
    for (let i = 0; i < idx.length; i++) {
      await evalJS(cdp, `(()=>{const e=document.querySelectorAll(".quiz")[${i}];e.value=${JSON.stringify(words[idx[i]])};e.dispatchEvent(new Event("input",{bubbles:true}));return true;})()`);
    }
    await evalJS(cdp, 'document.getElementById("check").click()');
    await waitFor(cdp, '!!document.getElementById("pw1")', 20000);
    await evalJS(cdp, `(()=>{document.getElementById("pw1").value=${JSON.stringify(PW)};document.getElementById("pw2").value=${JSON.stringify(PW)};document.getElementById("save").click();return true;})()`);
    await waitFor(cdp, '!!document.querySelector("#rows")', 120000, 700);
  } else if (await evalJS(cdp, '!!document.getElementById("go")')) {
    await evalJS(cdp, `(()=>{document.getElementById("pw").value=${JSON.stringify(PW)};document.getElementById("go").click();return true;})()`);
    await waitFor(cdp, '!!document.querySelector("#rows")', 60000, 700);
  }
  ok('Home rendered', await evalJS(cdp, '!!document.querySelector("#rows")'));
  await shot(cdp, '01-home.png');

  console.log('\n[3] Settings → About (native version line)');
  await evalJS(cdp, 'document.getElementById("settings").click()');
  await waitFor(cdp, '!!document.getElementById("s-updates")', 15000);
  await sleep(600);
  const aboutVer = await evalJS(cdp, '(document.getElementById("about-version")||{}).textContent');
  ok('About shows native app version 0.7.8 (not web build 0.1.0.79)', aboutVer === 'Starport 0.7.8', JSON.stringify(aboutVer));
  await shot(cdp, '02-settings-about.png');

  console.log('\n[4] Settings → Wallet updates (Android Play copy)');
  await evalJS(cdp, 'document.getElementById("s-updates").click()');
  await waitFor(cdp, '!!document.getElementById("check-updates")', 15000);
  await sleep(800);
  const updatesText = await evalJS(cdp, '(document.getElementById("root")||{}).innerText || ""');
  ok('updates card shows Google Play copy', /Google Play installs updates automatically/i.test(updatesText));
  ok('updates card keeps install-from-file caveat', /installed from a file/i.test(updatesText));
  ok('updates card shows native version 0.7.8', /Installed version 0\.7\.8/.test(updatesText));
  ok('updates card has NO TestFlight copy', !/TestFlight/i.test(updatesText));
  ok('updates card shows screenshots panel (Android)', /Screenshots are blocked in this build/i.test(updatesText));
  await shot(cdp, '03-updates-card-android.png');
  await evalJS(cdp, 'document.getElementById("back").click()');
  await waitFor(cdp, '!!document.getElementById("s-help")', 15000);

  console.log('\n[5] Settings → Help (uninstall copy)');
  await evalJS(cdp, 'document.getElementById("s-help").click()');
  await waitFor(cdp, '!!document.querySelector(".settings-group")', 15000);
  await sleep(400);
  // expand the "remove local wallet data" group and read its text
  const helpText = await evalJS(cdp, `
    (() => {
      const groups = Array.from(document.querySelectorAll('details.settings-group'));
      const g = groups.find(x => /remove local wallet data/i.test(x.textContent));
      if (g) g.open = true;
      return (document.getElementById('root')||{}).innerText || '';
    })()`);
  ok('help says "uninstalling the app" (not "removing the extension")', /uninstalling the app deletes its local data/i.test(helpText) && !/removing the extension through your browser/i.test(helpText));
  await shot(cdp, '04-help-remove-data.png');
  await evalJS(cdp, 'document.getElementById("back").click()');
  await waitFor(cdp, '!!document.getElementById("s-api")', 15000);

  console.log('\n[6] Settings → API keys (storage location copy)');
  await evalJS(cdp, 'document.getElementById("s-api").click()');
  await waitFor(cdp, '!!document.getElementById("api-unisat")', 15000);
  await sleep(400);
  const apiText = await evalJS(cdp, '(document.getElementById("root")||{}).innerText || ""');
  ok('API keys note says "this device" (not "this browser profile")', /this device/i.test(apiText) && !/this browser profile/i.test(apiText));
  await shot(cdp, '05-api-keys.png');

  console.log(`\n${failures === 0 ? '✅ ALL CHECKS PASSED' : `❌ ${failures} CHECK(S) FAILED`}`);
  cdp.close();
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error('harness error:', e); process.exit(2); });
