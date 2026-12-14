/**
 * prepare-www.mjs — assembles the Capacitor web layer (www/) from the existing
 * built Starport extension (../starport-extension/dist), injecting the mobile
 * chrome.* shim as index.html.
 *
 * Source of truth for the wallet UI/JS/WASM stays in starport-extension; this
 * script only COPIES it (never modifies the extension source) and adds the
 * mobile bootstrap files.
 */
import { cpSync, mkdirSync, readFileSync, copyFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = import.meta.dirname;
const root = path.resolve(here, '..');
const EXT = path.resolve(root, '..', 'starport-extension');
const DIST = path.join(EXT, 'dist');
const WWW = path.join(root, 'www');

if (!existsSync(DIST)) {
  console.error(`Missing extension build at ${DIST}.`);
  console.error('Build it first:  (cd ../starport-extension && npm run build)');
  process.exit(1);
}

// --- 1. fresh www/, full copy of the extension dist -------------------------
rmSync(WWW, { recursive: true, force: true });
mkdirSync(WWW, { recursive: true });
cpSync(DIST, WWW, { recursive: true });

const manifest = JSON.parse(readFileSync(path.join(DIST, 'manifest.json'), 'utf8'));

// --- 1b. drop the shielded-Zcash engine (mobile product decision) -----------
// Shielded Zcash is back-pocketed for mobile: the threaded webzjs WASM engine
// needs cross-origin isolation / SharedArrayBuffer, which the Android system
// WebView does not provide (crbug 40914606 / 404645676, WontFix), so it can
// never start here. The engine (~58 MB) and its screen are pruned from the
// packaged layer so they are never assembled from the extension dist. The
// Chrome extension keeps Zcash — only this mobile build loses it.
const ZCASH_ARTIFACTS = ['zcash-engine', 'zcash.html', 'zcash.css', 'zcash-page.js'];
for (const a of ZCASH_ARTIFACTS) rmSync(path.join(WWW, a), { recursive: true, force: true });

// --- 2. mobile-only assets: shim + security layer + overrides ---------------
cpSync(path.join(here, 'shim.js'), path.join(WWW, 'starport-mobile-shim.js'));
cpSync(path.join(here, 'security.js'), path.join(WWW, 'starport-mobile-security.js'));

// Dec 14 screen pass: mobile UX helper, upgrade layer, build-time config, and
// the bundled QR decoder (jsQR, Apache-2.0) for in-page camera scanning.
cpSync(path.join(here, 'mobile-ux.js'), path.join(WWW, 'mobile-ux.js'));
cpSync(path.join(here, 'mobile-ux.css'), path.join(WWW, 'mobile-ux.css'));
cpSync(path.join(here, 'starport-upgrades.js'), path.join(WWW, 'starport-upgrades.js'));
cpSync(path.join(here, 'starport-upgrades.css'), path.join(WWW, 'starport-upgrades.css'));
cpSync(path.join(here, 'starport-config.js'), path.join(WWW, 'starport-config.js'));
mkdirSync(path.join(WWW, 'vendor'), { recursive: true });
cpSync(path.join(here, 'vendor', 'jsQR.js'), path.join(WWW, 'vendor', 'jsQR.js'));
cpSync(path.join(here, 'vendor', 'jsQR-LICENSE.txt'), path.join(WWW, 'vendor', 'jsQR-LICENSE.txt'));

const mobileCss = `/* Starport mobile overrides (added by prepare-www.mjs) */
html, body { width: 100% !important; max-width: 100% !important; }
body {
  padding-top: calc(16px + env(safe-area-inset-top)) !important;
  padding-bottom: calc(16px + env(safe-area-inset-bottom)) !important;
  padding-left: calc(16px + env(safe-area-inset-left)) !important;
  padding-right: calc(16px + env(safe-area-inset-right)) !important;
  box-sizing: border-box;
  -webkit-text-size-adjust: 100%;
}
/* the popup was a 360px-wide panel; on a phone we own the full viewport */
img, video, canvas { max-width: 100%; }
`;
writeFileSync(path.join(WWW, 'mobile.css'), mobileCss);

// --- 3. index.html from popup.html ------------------------------------------
let html = readFileSync(path.join(WWW, 'popup.html'), 'utf8');

html = html.replace(
  '<meta name="viewport" content="width=device-width,initial-scale=1" />',
  '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover,maximum-scale=1,user-scalable=no" />',
);
html = html.replace(
  '</head>',
  '<link rel="stylesheet" href="mobile.css" /><link rel="stylesheet" href="mobile-ux.css" /><link rel="stylesheet" href="starport-upgrades.css" /></head>',
);

const manifestScript = `<script>window.__STARPORT_MANIFEST__ = ${JSON.stringify(manifest)};</script>`;
html = html.replace(
  '<script src="popup.js"></script>',
  `${manifestScript}\n  <script src="starport-mobile-shim.js"></script>\n  <script src="starport-mobile-security.js"></script>\n  <script src="popup.js"></script>`,
);

// background.js is the wallet's REAL signer (the MV3 worker). On mobile it runs
// inside the WebView against the chrome.* shim's message bus + window overlay.
// Load it AFTER the popup so a failure there cannot break wallet startup.
// walletconnect.js is the WalletConnect v2 wallet-side module (bundled below).
html = html.replace(
  '</body>',
  `  <script src="background.js"></script>\n  <script src="starport-config.js"></script>\n  <script src="starport-mobile-walletconnect.js"></script>\n  <script src="dapp-browser.js"></script>\n  <script src="mobile-ux.js"></script>\n  <script src="starport-upgrades.js"></script>\n</body>`,
);

// in-app dApp browser: page shim + wallet-side router (see docs/BROWSER-SPEC.md)
copyFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'dapp', 'dapp-browser.js'), path.join(WWW, 'dapp-browser.js'));

// dApp browser brand icons (curated set — nominative use only; the icon just
// identifies the destination). Unknown sites keep a neutral letter tile.
cpSync(path.join(here, 'dapp', 'icons'), path.join(WWW, 'assets', 'dapp-icons'), { recursive: true });

writeFileSync(path.join(WWW, 'index.html'), html);

// --- 3b. approval.html: inject the shim so approval.js can reach the bus ------
let approvalHtml = readFileSync(path.join(WWW, 'approval.html'), 'utf8');
if (!approvalHtml.includes('starport-mobile-shim.js')) {
  approvalHtml = approvalHtml.replace(
    '<script src="approval.js"></script>',
    '<script src="starport-mobile-shim.js"></script>\n<script src="approval.js"></script>',
  );
  writeFileSync(path.join(WWW, 'approval.html'), approvalHtml);
}

// --- 3c. bundle the WalletConnect wallet module ------------------------------
const ESBUILD = path.resolve(root, 'node_modules', '.bin', 'esbuild');
if (!existsSync(ESBUILD)) {
  console.error('prepare-www: esbuild missing. Run `npm install` first.');
  process.exit(1);
}
execFileSync(ESBUILD, [
  path.join(here, 'wc', 'walletconnect.js'),
  '--bundle', '--format=iife', '--platform=browser', '--target=es2020',
  '--define:global=globalThis',
  '--outfile=' + path.join(WWW, 'starport-mobile-walletconnect.js'),
  '--log-level=warning',
], { stdio: 'inherit' });

// --- 4. sanity: the pieces we depend on are present -------------------------
const required = ['index.html', 'popup.js', 'brandMotion.js', 'walletCinema.js', 'background.js', 'approval.html', 'approval.js', 'starport-mobile-shim.js', 'starport-mobile-security.js', 'starport-mobile-walletconnect.js', 'dapp-browser.js', 'wallet-core.wasm', 'cardano_serialization_lib_bg.wasm', 'orbital.css', 'assets/starport-mark.svg', 'mobile-ux.js', 'mobile-ux.css', 'starport-upgrades.js', 'starport-upgrades.css', 'starport-config.js', 'vendor/jsQR.js'];
const missing = required.filter((f) => !existsSync(path.join(WWW, f)));
if (missing.length) {
  console.error('prepare-www: missing required files:', missing.join(', '));
  process.exit(1);
}
// The Zcash engine/screen must NOT be present in the packaged layer.
const forbidden = ZCASH_ARTIFACTS.concat(['starport-mobile-zcash.js']);
const stillThere = forbidden.filter((f) => existsSync(path.join(WWW, f)));
if (stillThere.length) {
  console.error('prepare-www: Zcash artifacts leaked into www/:', stillThere.join(', '));
  process.exit(1);
}
console.log('prepare-www: shielded Zcash engine/screen pruned from www/');

console.log(`prepare-www: www/ assembled from ${DIST}`);
console.log(`  manifest version: ${manifest.version} (${manifest.version_name || 'n/a'})`);
console.log(`  index.html = popup.html + chrome shim + mobile.css`);
