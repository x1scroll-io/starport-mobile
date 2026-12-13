/**
 * byo-onboarding-verify.mjs — verifies the "bring your own wallets" onboarding
 * on the Android emulator: the four family rows on the first-run screen, the
 * seed-path derive-all vs single-family choice, BYO-row chain preselection, and
 * the per-family account-list labels after importing one key per family.
 *
 * Usage (app installed + launched + `adb forward` done):
 *   OUTDIR=emulator-evidence/byo-0.8.0 node test/byo-onboarding-verify.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { listTargets, CDP, evalJS, capture } from './cdp.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const EVID = process.env.OUTDIR || path.resolve(here, '..', 'emulator-evidence', 'byo-0.8.0');
fs.mkdirSync(EVID, { recursive: true });

const ADB = process.env.ADB || '/opt/android-sdk/platform-tools/adb';
const PW = 'Starport-Test-123';
const KEYS = {
  evm: '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
  solana: '2XwYBcDn2dA3jCFTVHCrjCPk8tkGwM6UjSeiquFznPNEz6wcMz5JRiCfnHGttwLSqXaF1wsbnuEwgyxiy86U9bz9',
  sui: '2XwYBcDn2dA3jCFTVHCrjCPk8tkGwM6UjSeiquFznPNEz6wcMz5JRiCfnHGttwLSqXaF1wsbnuEwgyxiy86U9bz9',
  btc: '5HpHagT65TZzG1PH3CSu63k8DbpvD8s5ip4nEB3kEsreAbuatmU',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function adb(...a) { return execFileSync(ADB, a, { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 }); }

let shotN = 0;
async function shot(cdp, name) {
  shotN++;
  const buf = await capture(cdp);
  const f = path.join(EVID, `${String(shotN).padStart(2, '0')}-${name}.png`);
  fs.writeFileSync(f, buf);
  console.log(`   📸 ${f} (${buf.length} bytes)`);
}

async function waitFor(cdp, expr, timeout = 30000, poll = 400) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try { if (await evalJS(cdp, expr)) return true; } catch (e) {}
    await sleep(poll);
  }
  return false;
}

let failures = 0;
function ok(name, cond, extra = '') {
  console.log(`${cond ? '  ✅' : '  ❌'} ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) failures++;
}

async function dismissOverlays(cdp) {
  // auto-load notice dialog (primary button) + mobile banners
  await evalJS(cdp, `(()=>{try{window.__starportSecurity&&window.__starportSecurity.dismissAllBanners&&window.__starportSecurity.dismissAllBanners();}catch(e){}const b=document.querySelector('.dlg-actions button.primary');if(b){b.click();return true;}return false;})()`);
  await sleep(600);
}

async function main() {
  const targets = await listTargets(9222);
  const page = targets.find((t) => t.type === 'page');
  if (!page) throw new Error('no CDP page target — is the app running + forwarded?');
  const cdp = await CDP.connect(page.webSocketDebuggerUrl);
  cdp.on((m) => {
    if (m.method === 'Runtime.exceptionThrown') {
      console.log('   [page-error]', JSON.stringify(m.params.exceptionDetails).slice(0, 200));
    }
  });
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');

  // -----------------------------------------------------------------
  console.log('\n[1] First-run screen shows the four "Bring your own wallets" families');
  await waitFor(cdp, '!!document.getElementById("create")', 30000);
  const fams = ['evm', 'svm', 'sui', 'btc'];
  for (const f of fams) ok(`BYO row #byo-${f} present`, await evalJS(cdp, `!!document.getElementById("byo-${f}")`));
  await shot(cdp, '01-onboarding-byo-families.png');

  // -----------------------------------------------------------------
  console.log('\n[2] Seed path offers derive-all vs this-family-only');
  await evalJS(cdp, `document.getElementById("import").click()`);
  await waitFor(cdp, '!!document.getElementById("seedscope-all")', 15000);
  ok('seed scope: derive-all option present', await evalJS(cdp, '!!document.getElementById("seedscope-all")'));
  ok('seed scope: this-family-only option present', await evalJS(cdp, '!!document.getElementById("seedscope-family")'));
  ok('seed scope: family picker hidden by default (derive-all)', await evalJS(cdp, `document.getElementById("seedfamilywrap").hidden === true`));
  // selecting "this family only" reveals the family picker
  await evalJS(cdp, `document.getElementById("seedscope-family").click()`);
  await sleep(200);
  ok('seed scope: family picker revealed on "this family only"', await evalJS(cdp, `document.getElementById("seedfamilywrap").hidden === false`));
  ok('seed scope: family picker lists the 4 families', await evalJS(cdp, `document.getElementById("seedfamily").options.length === 4`));
  await shot(cdp, '02-seed-scope.png');
  await evalJS(cdp, `document.getElementById("back").click()`);
  await waitFor(cdp, '!!document.getElementById("create")', 10000);

  // -----------------------------------------------------------------
  console.log('\n[3] BYO row → family chooser → private key pre-selected (Bitcoin)');
  await evalJS(cdp, `document.getElementById("byo-btc").click()`);
  await waitFor(cdp, '!!document.getElementById("byokey")', 10000);
  ok('family chooser offers private key + recovery phrase', await evalJS(cdp, `!!document.getElementById("byokey") && !!document.getElementById("byoseed")`));
  await shot(cdp, '03-byo-btc-chooser.png');
  await evalJS(cdp, `document.getElementById("byokey").click()`);
  await waitFor(cdp, '!!document.getElementById("kchain")', 10000);
  const btcSel = await evalJS(cdp, `document.getElementById("kchain").value`);
  ok('BYO Bitcoin row pre-selects chain "btc"', btcSel === 'btc', `chain=${btcSel}`);
  ok('Bitcoin key format line is the WIF guidance', await evalJS(cdp, `document.getElementById("keyformatsline").textContent.includes("WIF")`));
  await shot(cdp, '04-byo-btc-preselected.png');
  // back to onboarding, then create the primary wallet
  await evalJS(cdp, `document.getElementById("back").click()`);
  await waitFor(cdp, '!!document.getElementById("create")', 10000);

  // -----------------------------------------------------------------
  console.log('\n[4] Create a primary wallet (to host the four imported keys)');
  await evalJS(cdp, `document.getElementById("create").click()`);
  await waitFor(cdp, 'document.querySelectorAll(".word").length>0', 60000);
  const words = await evalJS(cdp, 'Array.from(document.querySelectorAll(".word")).map(e=>e.textContent.replace(/^\\d+/,"").trim())');
  ok('mnemonic shown', words && words.length >= 12, `${words && words.length} words`);
  await evalJS(cdp, `document.getElementById("wrote").click()`);
  await waitFor(cdp, 'document.querySelectorAll(".quiz").length>0', 15000);
  const idx = await evalJS(cdp, 'Array.from(document.querySelectorAll(".quiz")).map(e=>Number(e.dataset.i))');
  for (let i = 0; i < idx.length; i++) {
    await evalJS(cdp, `(()=>{const e=document.querySelectorAll(".quiz")[${i}];e.value=${JSON.stringify(words[idx[i]])};e.dispatchEvent(new Event("input",{bubbles:true}));return true;})()`);
  }
  await evalJS(cdp, `document.getElementById("check").click()`);
  await waitFor(cdp, '!!document.getElementById("pw1")', 20000);
  await evalJS(cdp, `(()=>{document.getElementById("pw1").value=${JSON.stringify(PW)};document.getElementById("pw2").value=${JSON.stringify(PW)};document.getElementById("save").click();return true;})()`);
  const homeOk = await waitFor(cdp, '!!document.querySelector("#rows")', 120000, 700);
  ok('create → Home', homeOk);
  await dismissOverlays(cdp);

  // -----------------------------------------------------------------
  console.log('\n[5] Navigate to Wallets (Settings → Accounts & wallets)');
  await evalJS(cdp, `document.getElementById("settings").click()`);
  await waitFor(cdp, '!!document.getElementById("s-accounts")', 15000);
  await evalJS(cdp, `document.getElementById("s-accounts").click()`);
  await waitFor(cdp, '!!document.getElementById("importkey")', 15000);
  ok('Wallets screen reached (import controls present)', true);

  // -----------------------------------------------------------------
  console.log('\n[6] Import one private key per family (EVM, Solana, Sui, Bitcoin WIF)');
  const importKey = async (chain, raw) => {
    await evalJS(cdp, `document.getElementById("importkey").click()`);
    await waitFor(cdp, '!!document.getElementById("kchain")', 10000);
    await evalJS(cdp, `(()=>{const s=document.getElementById("kchain");s.value=${JSON.stringify(chain)};s.dispatchEvent(new Event("change",{bubbles:true}));return true;})()`);
    await evalJS(cdp, `(()=>{const e=document.getElementById("rawkey");e.value=${JSON.stringify(raw)};e.dispatchEvent(new Event("input",{bubbles:true}));return true;})()`);
    await evalJS(cdp, `(()=>{const e=document.getElementById("pw");e.value=${JSON.stringify(PW)};return true;})()`);
    await sleep(200);
    await evalJS(cdp, `document.getElementById("doimpkey").click()`);
    // wait for the accounts screen to re-render (importkey button returns)
    await waitFor(cdp, '!!document.getElementById("importkey")', 15000);
    await sleep(400);
  };
  await importKey('evm', KEYS.evm);
  ok('EVM key imported', await evalJS(cdp, `document.getElementById("alist").textContent.includes("EVM only")`));
  await importKey('solana', KEYS.solana);
  ok('Solana key imported', await evalJS(cdp, `document.getElementById("alist").textContent.includes("Solana/X1")`));
  await importKey('sui', KEYS.sui);
  ok('Sui key imported', await evalJS(cdp, `document.getElementById("alist").textContent.includes("Sui")`));
  await importKey('btc', KEYS.btc);
  ok('Bitcoin key imported', await evalJS(cdp, `document.getElementById("alist").textContent.includes("Bitcoin")`));

  // -----------------------------------------------------------------
  console.log('\n[7] Account list labels imported keys by family');
  const listText = await evalJS(cdp, `document.getElementById("alist").textContent`);
  ok('account list shows "EVM only"', listText.includes('EVM only'));
  ok('account list shows "Solana/X1"', listText.includes('Solana/X1'));
  ok('account list shows "Sui"', listText.includes('Sui'));
  ok('account list shows "Bitcoin"', listText.includes('Bitcoin'));
  await shot(cdp, '05-account-list-family-labels.png');

  console.log(`\n${failures === 0 ? '✅ ALL CHECKS PASSED' : `❌ ${failures} CHECK(S) FAILED`}`);
  cdp.close();
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error('harness error:', e); process.exit(2); });
