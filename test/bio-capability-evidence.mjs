/**
 * bio-capability-evidence.mjs — captures the biometric Settings row in BOTH the
 * device-enrolled and device-not-enrolled states on the Android emulator.
 *
 * Two screenshots are produced:
 *   1. `not-enrolled` — no fingerprint enrolled → row disabled + caption
 *      "Add a fingerprint in Android Settings."
 *   2. `enrolled`     — fingerprint enrolled → row enabled (toggle On/Off).
 *
 * Usage:
 *   OUTDIR=emulator-evidence/bio-capability node test/bio-capability-evidence.mjs
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { listTargets, CDP, evalJS, capture } from './cdp.mjs';

const ADB = process.env.ADB || '/opt/android-sdk/platform-tools/adb';
const OUTDIR = process.env.OUTDIR || path.resolve('emulator-evidence', 'bio-capability');
const PW = 'Starport-Test-123';
mkdirSync(OUTDIR, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function adb(...a) { return execFileSync(ADB, a, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }); }
function adbStr(...a) { try { return adb(...a); } catch (e) { return ''; } }

async function shot(cdp, name) {
  const buf = await capture(cdp);
  const f = path.join(OUTDIR, name + '.png');
  writeFileSync(f, buf);
  console.log('   📸', f, `(${buf.length} bytes)`);
}

// ---- host-side fingerprint helpers ----------------------------------------
function printCount() { const m = adbStr('shell', 'dumpsys', 'fingerprint').match(/"count":(\d+)/); return m ? Number(m[1]) : -1; }
async function uiText() {
  for (let i = 0; i < 3; i++) {
    try {
      adb('shell', 'rm', '-f', '/sdcard/ui.xml');
      const o = adb('shell', 'uiautomator', 'dump', '/sdcard/ui.xml');
      if (/dumped to/i.test(o)) return adb('shell', 'cat', '/sdcard/ui.xml');
    } catch (e) {}
    await sleep(300);
  }
  return adbStr('shell', 'cat', '/sdcard/ui.xml');
}
function center(xml, text) {
  const re = /<node[^>]*>/g; let m;
  while ((m = re.exec(xml))) {
    const n = m[0];
    const t = (n.match(/text="([^"]*)"/) || [])[1] || '';
    if (t.trim() === text) {
      const b = (n.match(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/) || []).map(Number);
      if (b.length === 5) return { x: (b[1] + b[3]) / 2, y: (b[2] + b[4]) / 2 };
    }
  }
  return null;
}
async function tapText(text, tries = 4) {
  for (let i = 0; i < tries; i++) {
    const c = center(await uiText(), text);
    if (c) { adb('shell', 'input', 'tap', String(Math.round(c.x)), String(Math.round(c.y))); return true; }
    adb('shell', 'input', 'swipe', '540', '1900', '540', '900', '200'); await sleep(400);
  }
  return false;
}
async function clearFingerprints() {
  // Remove the device credential + any enrolled prints so we can shoot the
  // "not enrolled" state. Tries the known PIN first, then a bare clear.
  for (const cmd of [
    ['shell', 'locksettings', 'clear', '--old', '1234'],
    ['shell', 'locksettings', 'clear', '--old', '0000'],
    ['shell', 'cmd', 'lock_settings', 'clear'],
    ['shell', 'locksettings', 'clear'],
  ]) {
    try { const o = adb(...cmd); if (!/failed|error|Exception/i.test(o)) { await sleep(600); break; } } catch (e) {}
  }
  await sleep(800);
  return printCount();
}
async function ensureFingerprintEnrolled() {
  if (printCount() > 0) return true;
  adb('shell', 'input', 'keyevent', '3'); await sleep(500);
  try { adb('shell', 'locksettings', 'set-pin', '1234'); } catch (e) {}
  await sleep(900);
  adb('shell', 'am', 'start', '-n', 'com.android.settings/.biometrics.fingerprint.FingerprintEnrollIntroduction');
  for (let i = 0; i < 40 && printCount() === 0; i++) {
    await sleep(800);
    const topm = adbStr('shell', 'dumpsys', 'activity', 'activities').match(/topResumedActivity=ActivityRecord\{[^ ]+ [^ ]+ ([^ ]+)/);
    const top = topm ? topm[1] : '';
    if (/launcher/i.test(top)) {
      adb('shell', 'am', 'start', '-n', 'com.android.settings/.biometrics.fingerprint.FingerprintEnrollIntroduction');
      await sleep(1500); continue;
    }
    const x = await uiText();
    if (/Fingerprint added/.test(x)) break;
    if (/Re-enter your PIN|Enter your device PIN|Enter your PIN/.test(x)) {
      adb('shell', 'input', 'text', '1234'); await sleep(400); adb('shell', 'input', 'keyevent', '66'); await sleep(1200); continue;
    }
    if (/Set up Pixel Imprint|How it works/.test(x)) { await tapText('I AGREE'); await sleep(1200); continue; }
    if (/Can’t complete|Can't complete/.test(x)) { await tapText('TRY AGAIN'); await sleep(900); continue; }
    try { adb('emu', 'finger', 'touch', '1'); } catch (e) {}
  }
  await tapText('DONE'); await sleep(800);
  return printCount() > 0;
}

// ---- CDP ------------------------------------------------------------------
function findWebViewPid() {
  const out = adbStr('shell', 'cat /proc/net/unix').toString();
  const re = /webview_devtools_remote_(\d+)/g; let m; const pids = [];
  while ((m = re.exec(out))) pids.push(m[1]);
  return pids;
}
async function connectCdp() {
  for (let i = 0; i < 25; i++) {
    const pids = findWebViewPid();
    if (pids.length) {
      adb('forward', 'tcp:9222', 'localabstract:webview_devtools_remote_' + pids[pids.length - 1]);
      try {
        const targets = await listTargets(9222);
        const page = targets.find((t) => t.type === 'page' && /localhost/i.test(t.url || '')) || targets.find((t) => t.type === 'page');
        if (page) { const c = await CDP.connect(page.webSocketDebuggerUrl); await c.send('Runtime.enable'); await c.send('Page.enable'); return c; }
      } catch (e) {}
    }
    await sleep(600);
  }
  throw new Error('could not connect to WebView CDP');
}
const waitFor = async (cdp, e, ms, poll = 500) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { if (await evalJS(cdp, e)) return true; } catch (x) {} await sleep(poll); } return false; };

// ---- onboarding (reuse the wallet's own first-run flow) -------------------
async function onboard(cdp) {
  await waitFor(cdp, '!!document.getElementById("create")', 30000);
  await evalJS(cdp, 'document.getElementById("create").click()');
  await waitFor(cdp, 'document.querySelectorAll(".word").length>0', 60000);
  const words = await evalJS(cdp, 'Array.from(document.querySelectorAll(".word")).map(e=>e.textContent.replace(/^\\d+/,"").trim())');
  await evalJS(cdp, 'document.getElementById("wrote").click()');
  await waitFor(cdp, 'document.querySelectorAll(".quiz").length>0', 15000);
  const idx = await evalJS(cdp, 'Array.from(document.querySelectorAll(".quiz")).map(e=>Number(e.dataset.i))');
  for (let i = 0; i < idx.length; i++) await evalJS(cdp, `(()=>{const e=document.querySelectorAll(".quiz")[${i}];e.value=${JSON.stringify(words[idx[i]])};e.dispatchEvent(new Event("input",{bubbles:true}));return true})()`);
  await evalJS(cdp, 'document.getElementById("check").click()');
  await waitFor(cdp, '!!document.getElementById("pw1")', 20000);
  await evalJS(cdp, `(()=>{document.getElementById("pw1").value=${JSON.stringify(PW)};document.getElementById("pw2").value=${JSON.stringify(PW)};document.getElementById("save").click();return true})()`);
  await waitFor(cdp, '!!document.querySelector("#rows")', 120000, 800);
  await sleep(1000);
  // dismiss any asset-visibility / biometric-offer banner so Settings is reachable
  try {
    await evalJS(cdp, `(()=>{const d=document.querySelector('.dialog-overlay .dlg-actions');const b=d?Array.from(d.querySelectorAll('button')).find(x=>x.classList.contains('primary'))||d.querySelector('button'):null;if(b)b.click();return !!b})()`);
    await sleep(800);
  } catch (e) {}
  await evalJS(cdp, `window.__starportSecurity && window.__starportSecurity.dismissAllBanners(); true`);
  await sleep(300);
}

async function goto(cdp, id) {
  await evalJS(cdp, `(()=>{const e=document.getElementById(${JSON.stringify(id)});if(e){e.click();return true}return false})()`);
  await sleep(900);
}

async function readBioRow(cdp) {
  return await evalJS(cdp, `(()=>{
    const row=document.getElementById('starport-bio-setting');
    if(!row) return { present:false };
    const cap=document.getElementById('starport-bio-caption');
    const title=document.getElementById('starport-bio-title');
    return { present:true, disabled: !!row.disabled, caption: cap?cap.textContent:null, title: title?title.textContent:null };
  })()`);
}

// ---- main -----------------------------------------------------------------
(async () => {
  // 0. install the debug build (0.8.1, versionCode 64) — uninstall first so a
  // differently-signed prior install never blocks us.
  adbStr('uninstall', 'io.starport.mobile');
  const apk = path.resolve('android/app/build/outputs/apk/debug/app-universal-debug.apk');
  console.log('install:', adb('install', '-r', apk).trim());

  // 1. NOT-ENROLLED state
  const afterClear = await clearFingerprints();
  console.log('[1] fingerprints after clear:', afterClear);
  adb('shell', 'pm', 'clear', 'io.starport.mobile');
  await sleep(1200);
  adb('shell', 'am', 'start', '-n', 'io.starport.mobile/.MainActivity');
  await sleep(3500);
  let cdp = await connectCdp();
  await onboard(cdp);
  await goto(cdp, 'settings');
  await waitFor(cdp, '!!document.getElementById("starport-bio-setting")', 8000);
  await sleep(500);
  console.log('[1] NOT-ENROLLED row:', JSON.stringify(await readBioRow(cdp)));
  await shot(cdp, '01-not-enrolled');
  cdp.close();

  // 2. ENROLLED state
  console.log('[2] enrolling fingerprint…');
  await ensureFingerprintEnrolled();
  console.log('[2] fingerprints after enroll:', printCount());
  adb('shell', 'am', 'start', '-n', 'io.starport.mobile/.MainActivity');
  await sleep(2500);
  cdp = await connectCdp();
  // force a re-render: Home → Settings
  await goto(cdp, 'back');
  await goto(cdp, 'settings');
  await waitFor(cdp, '!!document.getElementById("starport-bio-setting")', 8000);
  await sleep(700);
  console.log('[2] ENROLLED row:', JSON.stringify(await readBioRow(cdp)));
  await shot(cdp, '02-enrolled');
  cdp.close();

  console.log('\n✅ evidence written to', OUTDIR);
  process.exit(0);
})().catch((e) => { console.error('❌', e); process.exit(1); });
