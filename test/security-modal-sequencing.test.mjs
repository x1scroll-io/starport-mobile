/**
 * security-modal-sequencing.test.mjs — unit test for the biometric-enrolment
 * modal sequencing in starport-mobile-security.js (scripts/security.js).
 *
 * Verifies the fix for the first-run race/stacking bug:
 *   1. Only ONE modal is open at a time — the offer is dismissed before the
 *      password prompt or the OS biometric prompt opens.
 *   2. Cancel at any step returns to the previous state with no orphan prompts.
 *   3. A captured password (creation/unlock) is consumed for enrolment; a
 *      missing password prompts for confirmation instead of dead-ending on a
 *      passive "unlock with your password first" banner.
 *   4. Host gating: iOS copy says "Face ID", Android says "fingerprint".
 *
 * The shipped script is an IIFE that talks to the DOM + Capacitor + chrome, so
 * we run it inside a VM with a minimal fake DOM/plugin and exercise the REAL
 * code (not a re-implementation).
 *
 * Run:  node --test test/security-modal-sequencing.test.mjs
 */
import vm from 'node:vm';
import fs from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SECURITY_JS = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '../scripts/security.js');
const src = fs.readFileSync(SECURITY_JS, 'utf8');

// ---- minimal fake DOM ----------------------------------------------------
let REGISTRY;
function makeEl(tag) {
  const el = {
    tagName: (tag || 'div').toUpperCase(),
    children: [],
    parentNode: null,
    _listeners: {},
    _attrs: {},
    _qs: {},
    dataset: {},
    style: {},
    id: '',
    value: '',
    type: '',
    innerHTML: '',
    textContent: '',
    className: '',
    disabled: false,
    focused: false,
    appendChild(c) { c.parentNode = el; el.children.push(c); if (c.id) REGISTRY[c.id] = c; return c; },
    insertBefore(c, ref) { c.parentNode = el; const i = ref ? el.children.indexOf(ref) : -1; if (i >= 0) el.children.splice(i, 0, c); else el.children.push(c); if (c.id) REGISTRY[c.id] = c; return c; },
    removeChild(c) { c.parentNode = null; const i = el.children.indexOf(c); if (i >= 0) el.children.splice(i, 1); if (c.id && REGISTRY[c.id] === c) delete REGISTRY[c.id]; return c; },
    addEventListener(t, fn) { (el._listeners[t] = el._listeners[t] || []).push(fn); },
    setAttribute(k, v) { el._attrs[k] = String(v); },
    getAttribute(k) { return el._attrs[k]; },
    focus() { el.focused = true; },
    click() { (el._listeners.click || []).forEach(fn => fn({ preventDefault() {}, target: el })); },
    querySelector(sel) {
      if (sel === '[data-actions]') { if (!el._qs.actions) el._qs.actions = makeEl('div'); return el._qs.actions; }
      if (sel === '[data-bio-pw]') { if (!el._qs.bioPw) { el._qs.bioPw = makeEl('input'); el._qs.bioPw.type = 'password'; } return el._qs.bioPw; }
      return null;
    },
  };
  return el;
}

function makeDoc() {
  REGISTRY = {};
  const body = makeEl('body');
  return {
    body,
    getElementById(id) { return REGISTRY[id] || null; },
    createElement(tag) { return makeEl(tag); },
    addEventListener() {},
    removeEventListener() {},
    execCommand: undefined,   // skip the clipboard auto-clear patch path
    getSelection: () => '',
  };
}

function loadSecurity({ platform = 'android' } = {}) {
  const doc = makeDoc();
  const storageData = {};
  const enrollCalls = [];
  let enrollResult = { ok: true };

  const sandbox = {
    document: doc,
    navigator: { clipboard: undefined },
    console,
    // Stub timers so idle-lock / root-observe / auto-dismiss never schedule
    // real work (the vm would otherwise keep the event loop alive).
    setTimeout: () => 0,
    clearTimeout: () => {},
    Promise,
    MutationObserver: class { constructor() {} observe() {} disconnect() {} },
    Event: class { constructor(type) { this.type = type; } },
    chrome: {
      storage: {
        local: {
          get: (key) => Promise.resolve(typeof key === 'string' ? { [key]: storageData[key] } : { ...storageData }),
          set: (obj) => { Object.assign(storageData, obj); return Promise.resolve(); },
        },
        session: {
          get: (key) => Promise.resolve({ [key]: storageData[key] }),
          set: (obj) => { Object.assign(storageData, obj); return Promise.resolve(); },
          remove: (key) => { delete storageData[key]; return Promise.resolve(); },
        },
        onChanged: { addListener: () => {} },
      },
    },
    Capacitor: {
      getPlatform: () => platform,
      addListener: () => {},
      Plugins: {
        SecureVault: {
          canAuthenticate: async () => ({ available: true, enabled: false, status: 0, statusName: 'SUCCESS', deviceCredentialAvailable: true }),
          enrollBiometric: async (opts) => { enrollCalls.push(opts); return enrollResult; },
          biometricUnlock: async () => ({ ok: false, code: 'NOT_ENROLLED' }),
          disableBiometric: async () => {},
          clearClipboardAfter: async () => {},
          getDeviceIntegrity: async () => ({ rooted: false, emulator: false }),
          getAppVersion: async () => ({ version: '0.7.9', build: 62 }),
          addListener: () => {},
        },
      },
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox, { filename: 'security.js' });

  return {
    doc,
    storageData,
    enrollCalls,
    setEnrollResult: (r) => { enrollResult = r; },
    sec: sandbox.__starportSecurity,
  };
}

const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
function banner(doc, id) { return doc.getElementById('starport-sec-banner-' + id); }
function bannerButtons(doc, id) {
  const b = banner(doc, id);
  if (!b) return [];
  const actions = b.querySelector('[data-actions]');
  return (actions && actions.children ? actions.children : []).filter(c => c.tagName === 'BUTTON');
}
function clickButton(doc, id, label) {
  const b = bannerButtons(doc, id).find(x => x.textContent === label);
  assert.ok(b, `button "${label}" not found in banner "${id}"`);
  b.click();
}

test('offer → Enable (no captured password) opens the password prompt and dismisses the offer', async () => {
  const h = loadSecurity();
  h.sec.offerBiometric();
  await flush();
  assert.ok(banner(h.doc, 'bio-offer'), 'offer banner shown');
  assert.ok(!banner(h.doc, 'bio-confirmpw'), 'no password prompt yet');

  clickButton(h.doc, 'bio-offer', 'Enable');
  await flush();

  assert.ok(!banner(h.doc, 'bio-offer'), 'offer dismissed BEFORE the password prompt (no stacking)');
  assert.ok(banner(h.doc, 'bio-confirmpw'), 'password prompt opened');
  assert.equal(h.enrollCalls.length, 0, 'enrol not called until the password is confirmed');
});

test('cancel at the password prompt returns to the previous state with no orphan prompts', async () => {
  const h = loadSecurity();
  h.sec.offerBiometric();
  await flush();
  clickButton(h.doc, 'bio-offer', 'Enable');
  await flush();
  assert.ok(banner(h.doc, 'bio-confirmpw'), 'password prompt open');

  clickButton(h.doc, 'bio-confirmpw', 'Cancel');
  await flush();

  assert.ok(!banner(h.doc, 'bio-confirmpw'), 'password prompt closed');
  assert.ok(!banner(h.doc, 'bio-offer'), 'offer stays closed');
  assert.ok(!banner(h.doc, 'bio-ok') && !banner(h.doc, 'bio-fail'), 'no other banner');
  assert.equal(h.enrollCalls.length, 0, 'enrol never called on cancel');
});

test('a captured password enrols directly without a re-prompt', async () => {
  const h = loadSecurity();
  h.sec.setPasswordCandidate('Starport-Test-123');
  h.sec.offerBiometric();
  await flush();
  clickButton(h.doc, 'bio-offer', 'Enable');
  await flush();

  assert.ok(!banner(h.doc, 'bio-offer'), 'offer dismissed');
  assert.ok(!banner(h.doc, 'bio-confirmpw'), 'no password prompt (password already confirmed)');
  assert.equal(h.enrollCalls.length, 1, 'enrol called exactly once');
  assert.equal(h.enrollCalls[0].password, 'Starport-Test-123', 'enrol called with the captured password');
});

test('enrol success shows exactly one success banner', async () => {
  const h = loadSecurity();
  h.setEnrollResult({ ok: true });
  h.sec.setPasswordCandidate('pw');
  h.sec.offerBiometric();
  await flush();
  clickButton(h.doc, 'bio-offer', 'Enable');
  await flush();

  assert.ok(banner(h.doc, 'bio-ok'), 'success banner shown');
  assert.ok(!banner(h.doc, 'bio-offer') && !banner(h.doc, 'bio-confirmpw') && !banner(h.doc, 'bio-fail'), 'exactly one modal');
});

test('OS-prompt cancel quietly returns (no nag, no orphan)', async () => {
  const h = loadSecurity();
  h.setEnrollResult({ ok: false, code: 'USER_CANCELED' });
  h.sec.setPasswordCandidate('pw');
  h.sec.offerBiometric();
  await flush();
  clickButton(h.doc, 'bio-offer', 'Enable');
  await flush();

  assert.ok(!banner(h.doc, 'bio-ok'), 'no success banner');
  assert.ok(!banner(h.doc, 'bio-fail'), 'no failure nag on user cancel');
  assert.ok(!banner(h.doc, 'bio-offer') && !banner(h.doc, 'bio-confirmpw'), 'no orphan modal');
});

test('iOS host gates the copy to "Face ID"', async () => {
  const h = loadSecurity({ platform: 'ios' });
  assert.equal(h.sec.config().platform, 'ios');
  assert.equal(h.sec.config().bioName, 'Face ID');
  h.sec.offerBiometric();
  await flush();
  const offer = banner(h.doc, 'bio-offer');
  assert.ok(offer, 'offer shown on iOS');
  assert.ok(offer.innerHTML.includes('Face ID'), 'offer copy says Face ID on iOS');
  assert.ok(!offer.innerHTML.includes('fingerprint'), 'offer copy does not say fingerprint on iOS');
});

test('Android host keeps the "fingerprint" copy', async () => {
  const h = loadSecurity({ platform: 'android' });
  assert.equal(h.sec.config().platform, 'android');
  assert.equal(h.sec.config().bioName, 'fingerprint');
  h.sec.offerBiometric();
  await flush();
  const offer = banner(h.doc, 'bio-offer');
  assert.ok(offer, 'offer shown on Android');
  assert.ok(offer.innerHTML.includes('fingerprint'), 'offer copy says fingerprint on Android');
});
