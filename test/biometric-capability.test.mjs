/**
 * biometric-capability.test.mjs — table-driven test for the honest biometric
 * capability gate in starport-mobile-security.js (scripts/security.js).
 *
 * Verifies that the Settings row's `disabled` attribute and caption text are
 * derived from the REPORTED device/biometry state — never a platform guess —
 * for all four states on both platforms:
 *
 *   1. enrolled        → enabled (disabled=false), caption "On"/"Off"
 *   2. no_enrollment   → disabled, "Set up <Biometry> in iOS Settings." /
 *                        "Add a fingerprint in Android Settings."
 *   3. no_hardware     → disabled, "This device has no <Biometry>." /
 *                        "This device has no fingerprint sensor."
 *   4. unavailable     → disabled, "Biometric unlock isn't available in this build."
 *
 * The shipped script is an IIFE that talks to the DOM + Capacitor, so we run it
 * inside a VM with a minimal fake DOM/plugin and exercise the REAL pure function
 * `resolveBioSetting(isIOS, canAuth, isAvail)` exposed on `__starportSecurity`.
 *
 * Run:  node --test test/biometric-capability.test.mjs
 */
import vm from 'node:vm';
import fs from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SECURITY_JS = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '../scripts/security.js');
const src = fs.readFileSync(SECURITY_JS, 'utf8');

// ---- minimal fake DOM (just enough to load the IIFE) -----------------------
function makeEl(tag) {
  const el = {
    tagName: (tag || 'div').toUpperCase(),
    children: [],
    parentNode: null,
    _listeners: {},
    _attrs: {},
    style: {},
    id: '',
    value: '',
    type: '',
    innerHTML: '',
    textContent: '',
    className: '',
    disabled: false,
    appendChild(c) { c.parentNode = el; el.children.push(c); return c; },
    insertBefore(c, ref) { c.parentNode = el; const i = ref ? el.children.indexOf(ref) : -1; if (i >= 0) el.children.splice(i, 0, c); else el.children.push(c); return c; },
    removeChild(c) { c.parentNode = null; const i = el.children.indexOf(c); if (i >= 0) el.children.splice(i, 1); return c; },
    addEventListener(t, fn) { (el._listeners[t] = el._listeners[t] || []).push(fn); },
    setAttribute(k, v) { el._attrs[k] = String(v); },
    getAttribute(k) { return el._attrs[k]; },
    removeAttribute(k) { delete el._attrs[k]; },
    querySelector() { return null; },
  };
  return el;
}

function loadSecurity() {
  const body = makeEl('body');
  const doc = {
    body,
    documentElement: makeEl('html'),
    head: makeEl('head'),
    getElementById() { return null; },
    createElement(tag) { return makeEl(tag); },
    addEventListener() {},
    removeEventListener() {},
    execCommand: undefined,
    getSelection: () => '',
  };
  const sandbox = {
    document: doc,
    navigator: { clipboard: undefined },
    console,
    setTimeout: () => 0,
    clearTimeout: () => {},
    Promise,
    MutationObserver: class { constructor() {} observe() {} disconnect() {} },
    Event: class { constructor(type) { this.type = type; } },
    chrome: {
      storage: {
        local: {
          get: (key) => Promise.resolve(typeof key === 'string' ? {} : {}),
          set: () => Promise.resolve(),
        },
        session: {
          get: (key) => Promise.resolve({}),
          set: () => Promise.resolve(),
          remove: () => Promise.resolve(),
        },
        onChanged: { addListener: () => {} },
      },
    },
    Capacitor: {
      getPlatform: () => 'android',
      addListener: () => {},
      Plugins: { SecureVault: {} },
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox, { filename: 'security.js' });
  return sandbox.__starportSecurity;
}

const sec = loadSecurity();

// ---- the four canonical states, expressed as raw plugin answers -------------
const CASES = [
  // ----- iOS (isIOS = true) -----
  {
    name: 'iOS · enrolled (Face ID)',
    args: [true, { available: true, enabled: true }, { available: true, biometry: 'face' }],
    expect: { disabled: false, caption: 'On', name: 'Face ID', state: 'enrolled', title: 'Unlock with Face ID' },
  },
  {
    name: 'iOS · not enrolled (Face ID)',
    args: [true, { available: false, statusName: 'NONE_ENROLLED' }, { available: false, biometry: 'face' }],
    expect: { disabled: true, caption: 'Set up Face ID in iOS Settings.', name: 'Face ID', state: 'no_enrollment' },
  },
  {
    name: 'iOS · not enrolled (Touch ID on an SE-class device)',
    args: [true, { available: false, statusName: 'NONE_ENROLLED' }, { available: false, biometry: 'fingerprint' }],
    expect: { disabled: true, caption: 'Set up Touch ID in iOS Settings.', name: 'Touch ID', state: 'no_enrollment' },
  },
  {
    name: 'iOS · no hardware (biometry none)',
    args: [true, { available: false, statusName: 'NO_HARDWARE' }, { available: false, biometry: 'none' }],
    expect: { disabled: true, caption: 'This device has no Face ID.', name: 'Face ID', state: 'no_hardware' },
  },
  {
    name: 'iOS · plugin missing / call failed',
    args: [true, null, null],
    expect: { disabled: true, caption: "Biometric unlock isn't available in this build.", state: 'unavailable' },
  },

  // ----- Android (isIOS = false) -----
  {
    name: 'Android · enrolled (not yet enabled in app)',
    args: [false, { available: true, enabled: false, status: 0, statusName: 'SUCCESS' }, null],
    expect: { disabled: false, caption: 'Off', name: 'fingerprint', state: 'enrolled', title: 'Unlock with fingerprint' },
  },
  {
    name: 'Android · not enrolled',
    args: [false, { available: false, statusName: 'NONE_ENROLLED' }, null],
    expect: { disabled: true, caption: 'Add a fingerprint in Android Settings.', name: 'fingerprint', state: 'no_enrollment' },
  },
  {
    name: 'Android · no hardware',
    args: [false, { available: false, statusName: 'NO_HARDWARE' }, null],
    expect: { disabled: true, caption: 'This device has no fingerprint sensor.', name: 'fingerprint', state: 'no_hardware' },
  },
  {
    name: 'Android · unsupported',
    args: [false, { available: false, statusName: 'UNSUPPORTED' }, null],
    expect: { disabled: true, caption: 'This device has no fingerprint sensor.', name: 'fingerprint', state: 'no_hardware' },
  },
  {
    name: 'Android · plugin missing / call failed',
    args: [false, null, null],
    expect: { disabled: true, caption: "Biometric unlock isn't available in this build.", state: 'unavailable' },
  },
];

for (const c of CASES) {
  test(`capability gate — ${c.name}`, () => {
    const res = sec.resolveBioSetting(c.args[0], c.args[1], c.args[2]);
    assert.equal(res.disabled, c.expect.disabled, 'disabled attribute');
    assert.equal(res.caption, c.expect.caption, 'caption text');
    assert.equal(res.state, c.expect.state, 'state');
    if (c.expect.name) assert.equal(res.name, c.expect.name, 'biometry name');
    if (c.expect.title) assert.equal(res.title, c.expect.title, 'title');
  });
}

test('Android wording always says "fingerprint" (never a guess)', () => {
  // The reported statusName drives the state, but the NAME is fixed to
  // "fingerprint" regardless — Android's BiometricPrompt does not expose face vs
  // print, so the caption must never claim a type it did not observe.
  const enrolled = sec.resolveBioSetting(false, { available: true, enabled: true, statusName: 'SUCCESS' }, null);
  assert.equal(enrolled.name, 'fingerprint');
  assert.equal(enrolled.title, 'Unlock with fingerprint');
});

test('iOS wording follows the reported biometryType (Face ID vs Touch ID)', () => {
  const touch = sec.resolveBioSetting(true, { available: true, enabled: true, statusName: 'SUCCESS' }, { available: true, biometry: 'fingerprint' });
  assert.equal(touch.name, 'Touch ID');
  assert.equal(touch.title, 'Unlock with Touch ID');
  assert.equal(touch.caption, 'On');

  const face = sec.resolveBioSetting(true, { available: true, enabled: false, statusName: 'SUCCESS' }, { available: true, biometry: 'face' });
  assert.equal(face.name, 'Face ID');
  assert.equal(face.caption, 'Off');
});
