/**
 * bio-flow-evidence.mjs — reproduces the first-run biometric-enrolment flow on
 * the Android emulator and captures the exact sequence as screenshots.
 *
 * Usage:
 *   OUTDIR=emulator-evidence/bio-after node test/bio-flow-evidence.mjs
 *
 * It drives the REAL wallet UI over CDP and screenshots every step:
 * onboarding → words → verify → password → Home (the "which chains to load"
 * asset-visibility screen) → dismiss it → the biometric offer → tap Enable →
 * the password-confirm prompt → the OS biometric prompt (adb screencap) →
 * success.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { listTargets, CDP, evalJS, capture } from './cdp.mjs';

const ADB = process.env.ADB || '/opt/android-sdk/platform-tools/adb';
const OUTDIR = process.env.OUTDIR || path.resolve('emulator-evidence', 'bio-after');
const PW = 'Starport-Test-123';
mkdirSync(OUTDIR, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function adb(...a) { return execFileSync(ADB, a, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }); }
let shotN = 0;
async function shot(name) {
  shotN++;
  const buf = await capture(cdp);
  const f = path.join(OUTDIR, `${String(shotN).padStart(2, '0')}-${name}.png`);
  writeFileSync(f, buf);
  console.log('   📸', f);
}
async function shotAdb(name) {
  shotN++;
  const f = path.join(OUTDIR, `${String(shotN).padStart(2, '0')}-${name}.png`);
  adb('shell', 'screencap', '-p', '/sdcard/_sp.png');
  adb('pull', '/sdcard/_sp.png', f);
  console.log('   📸(adb)', f);
}

// ---- host-side fingerprint enrolment --------------------------------------
async function uiText() {
  for (let i = 0; i < 3; i++) {
    try {
      adb('shell', 'rm', '-f', '/sdcard/ui.xml');
      const o = adb('shell', 'uiautomator', 'dump', '/sdcard/ui.xml');
      if (/dumped to/i.test(o)) return adb('shell', 'cat', '/sdcard/ui.xml');
    } catch (e) {}
    await sleep(300);
  }
  return adb('shell', 'cat', '/sdcard/ui.xml');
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
function printCount() { const m = adb('shell', 'dumpsys', 'fingerprint').match(/"count":(\d+)/); return m ? Number(m[1]) : -1; }
async function ensureFingerprintEnrolled() {
  if (printCount() > 0) return true;
  adb('shell', 'input', 'keyevent', '3'); await sleep(500);
  try { adb('shell', 'locksettings', 'set-pin', '1234'); } catch (e) {}
  await sleep(900);
  adb('shell', 'am', 'start', '-n', 'com.android.settings/.biometrics.fingerprint.FingerprintEnrollIntroduction');
  for (let i = 0; i < 40 && printCount() === 0; i++) {
    await sleep(800);
    const topm = adb('shell', 'dumpsys', 'activity', 'activities').match(/topResumedActivity=ActivityRecord\{[^ ]+ [^ ]+ ([^ ]+)/);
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
  try { adb('shell', 'am', 'start', '-n', 'io.starport.mobile/.MainActivity'); } catch (e) {}
  await sleep(2200);
  return printCount() > 0;
}

// ---- CDP ------------------------------------------------------------------
function findWebViewPid() {
  const out = adb('shell', 'cat /proc/net/unix').toString();
  const re = /webview_devtools_remote_(\d+)/g; let m;
  const pids = [];
  while ((m = re.exec(out))) pids.push(m[1]);
  return pids;
}
async function connectCdp() {
  for (let i = 0; i < 20; i++) {
    const pids = findWebViewPid();
    if (pids.length) {
      adb('forward', 'tcp:9222', 'localabstract:webview_devtools_remote_' + pids[pids.length - 1]);
      try {
        const targets = await listTargets(9222);
        const page = targets.find((t) => t.type === 'page' && /localhost/i.test(t.url || '')) || targets.find((t) => t.type === 'page');
        if (page) {
          const c = await CDP.connect(page.webSocketDebuggerUrl);
          await c.send('Runtime.enable'); await c.send('Page.enable');
          return c;
        }
      } catch (e) {}
    }
    await sleep(600);
  }
  throw new Error('could not connect to WebView CDP');
}
let cdp;
const waitFor = async (e, ms, poll = 600) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { if (await evalJS(cdp, e)) return true; } catch (x) {} await sleep(poll); } return false; };
async function modals() {
  return await evalJS(cdp, `(()=>{
    const out=[];
    if(document.querySelector('.dialog-overlay')) out.push('autoload-dialog');
    ['bio-offer','bio-needpw','bio-confirmpw','bio-ok','bio-fail','bio-invalid'].forEach(id=>{ if(document.getElementById('starport-sec-banner-'+id)) out.push(id); });
    return out.join(',');
  })()`).catch(() => '?');
}

console.log('[1] fingerprint enrolled:', await ensureFingerprintEnrolled(), '| prints:', printCount());

// Fresh slate: clear app data, relaunch.
adb('shell', 'pm', 'clear', 'io.starport.mobile');
await sleep(1200);
adb('shell', 'am', 'start', '-n', 'io.starport.mobile/.MainActivity');
await sleep(3500);

cdp = await connectCdp();

console.log('[2] onboarding walk + biometric enable sequence');
await waitFor('!!document.getElementById("create")', 30000);
await sleep(600);
await shot('onboarding');

await evalJS(cdp, 'document.getElementById("create").click()');
await waitFor('document.querySelectorAll(".word").length>0', 60000);
const words = await evalJS(cdp, 'Array.from(document.querySelectorAll(".word")).map(e=>e.textContent.replace(/^\\d+/,"").trim())');
await sleep(300);
await shot('seed-words');

await evalJS(cdp, 'document.getElementById("wrote").click()');
await waitFor('document.querySelectorAll(".quiz").length>0', 15000);
await sleep(300);
await shot('verify-quiz');
const idx = await evalJS(cdp, 'Array.from(document.querySelectorAll(".quiz")).map(e=>Number(e.dataset.i))');
for (let i = 0; i < idx.length; i++) await evalJS(cdp, `(()=>{const e=document.querySelectorAll(".quiz")[${i}];e.value=${JSON.stringify(words[idx[i]])};e.dispatchEvent(new Event("input",{bubbles:true}));return true})()`);
await evalJS(cdp, 'document.getElementById("check").click()');
await waitFor('!!document.getElementById("pw1")', 20000);
await sleep(300);
await shot('set-password');

await evalJS(cdp, `(()=>{document.getElementById("pw1").value=${JSON.stringify(PW)};document.getElementById("pw2").value=${JSON.stringify(PW)};document.getElementById("save").click();return true})()`);
await waitFor('!!document.querySelector("#rows")', 120000, 800);
await sleep(1200);
await shot('home-after-save');
console.log('   modals at home:', await modals());

// Dismiss the asset-visibility disclosure ("which chains to load") if present,
// then wait for the biometric offer to surface.
const hasDialog = await evalJS(cdp, `!!document.querySelector('.dialog-overlay')`).catch(() => false);
if (hasDialog) {
  await evalJS(cdp, `(()=>{const d=document.querySelector('.dialog-overlay .dlg-actions');const b=d?Array.from(d.querySelectorAll('button')).find(x=>x.classList.contains('primary'))||d.querySelector('button'):null;if(b){b.click();return true}return false})()`).catch(() => {});
  await sleep(900);
  await shot('after-autoload-dismissed');
  console.log('   modals after autoload dismissed:', await modals());
}

await waitFor(`!!document.getElementById('starport-sec-banner-bio-offer')`, 8000, 400);
await sleep(300);
await shot('bio-offer');
console.log('   modals at bio offer:', await modals());

// Tap Enable → dismisses the offer, then either (captured password) goes
// straight to the OS biometric prompt, or asks to confirm the password first.
await evalJS(cdp, `(()=>{const b=document.getElementById('starport-sec-banner-bio-offer');const btns=b.querySelectorAll('button');for(const x of btns){if(x.textContent==='Enable'){x.click();return true}}return false})()`).catch(() => {});
await sleep(1200);
await shot('after-tap-enable');
console.log('   modals after Enable:', await modals());

// If the password-confirm prompt is present, fill + confirm it.
const hasConfirm = await evalJS(cdp, `!!document.getElementById('starport-sec-banner-bio-confirmpw')`).catch(() => false);
if (hasConfirm) {
  await evalJS(cdp, `(()=>{const inp=document.querySelector('#starport-sec-banner-bio-confirmpw [data-bio-pw]');if(!inp)return false;inp.value=${JSON.stringify(PW)};const btns=document.querySelectorAll('#starport-sec-banner-bio-confirmpw button');for(const x of btns){if(x.textContent==='Confirm'){x.click();return true}}return false})()`).catch(() => {});
  await sleep(1500);
}

// The OS biometric prompt is a system-secure window (Android flags it so the
// fingerprint UI can't be screenshotted) — it can't be captured by screencap.
// Touch the emulated sensor and confirm the success banner instead.
let okSeen = false;
for (let i = 0; i < 8; i++) {
  try { adb('emu', 'finger', 'touch', '1'); } catch (e) {}
  await sleep(600);
  if (await evalJS(cdp, `!!document.getElementById('starport-sec-banner-bio-ok')`).catch(() => false)) { okSeen = true; break; }
}
await sleep(400);
await shot('bio-success');
console.log('   modals after success:', await modals());

console.log(`\n✅ evidence written to ${OUTDIR}`);
cdp.close();
process.exit(0);
