/*
 * starport-mobile-security.js
 * ---------------------------------------------------------------------------
 * Mobile security layer for the Starport Android wallet (Milestone 3).
 *
 * Loaded as a classic <script> AFTER starport-mobile-shim.js and BEFORE
 * popup.js, so `window.chrome` exists but the wallet UI has not rendered yet.
 * It wires four controls into the UNMODIFIED wallet bundle:
 *
 *   1. Biometric unlock   — offers "Unlock with fingerprint" on the wallet's own
 *                           unlock screen; a successful biometric releases the
 *                           password (Keystore-wrapped, biometric-bound) and
 *                           drives the wallet's normal password unlock. The
 *                           PASSWORD field is always present and always works,
 *                           so a missing/failed biometric never locks anyone out.
 *   2. Auto-lock          — idle timeout (default 5 min) + lock on app
 *                           background after a short grace. Locks by clearing
 *                           chrome.storage.session['starport_session'], which the
 *                           wallet already listens for (it re-renders its unlock
 *                           screen and clears the decrypted passphrase).
 *   3. Clipboard auto-clear — wraps navigator.clipboard.writeText so anything the
 *                           wallet copies is wiped from the OS clipboard after ~45s.
 *   4. Root warning       — native root/emulator detection surfaced as a one-time
 *                           dismissible warning (warn, never block).
 *
 * Native surface used (SecureVault plugin): canAuthenticate, authenticate,
 * enrollBiometric, biometricUnlock, disableBiometric, clearClipboardAfter,
 * getDeviceIntegrity, and the appBackground / appForeground listeners.
 * Every native call is guarded so this file is inert on desktop/dev (no bridge).
 */
(function () {
  'use strict';

  // ---------------------------------------------------------------- config
  var SKEY = 'starport_session';             // wallet's chrome.storage.session key
  // The user's Auto-lock setting (Settings → Auto-lock, stored as
  // starport_lock_minutes) governs this. It used to be a hardcoded 5 minutes,
  // so a wallet set to 15 still locked itself after five. Default stays 15.
  var IDLE_LOCK_MS = 15 * 60 * 1000;
  // Reads Settings > Auto-lock and applies it to the idle timer. Called once
  // at start (below, after resetIdle exists) and again whenever the setting
  // changes. The shim's storage.local.get answers with a Promise only.
  function refreshIdleLock() {
    try {
      var s = storage();
      if (!s || !s.local || !s.local.get) return;
      Promise.resolve(s.local.get('starport_lock_minutes')).then(function (r) {
        var m = r && r['starport_lock_minutes'];
        var ms = (typeof m === 'number' && m >= 1 && m <= 60) ? m * 60 * 1000 : 15 * 60 * 1000;
        if (ms !== IDLE_LOCK_MS) {
          IDLE_LOCK_MS = ms;
          log('auto-lock set to ' + Math.round(ms / 60000) + ' minutes');
          resetIdle();
        }
      }).catch(function () {});
    } catch (e) {}
  }
  var BACKGROUND_GRACE_MS = 1000;            // grace after backgrounding before lock
  var CLIP_CLEAR_MS = 45000;                 // wipe clipboard ~45s after a copy
  var FLAG_INTEGRITY_WARNED = 'starport_integrity_warned';
  var FLAG_BIO_DISMISSED = 'starport_bio_prompt_dismissed';

  function log() {
    try {
      console.info.apply(console, ['[starport-sec]'].concat(Array.prototype.slice.call(arguments)));
    } catch (e) {}
  }

  function cap() { return globalThis.Capacitor || null; }
  function plugin() {
    try { return (cap() && cap().Plugins && cap().Plugins.SecureVault) || null; } catch (e) { return null; }
  }
  function storage() { try { return (globalThis.chrome && globalThis.chrome.storage) || null; } catch (e) { return null; } }
  function hasNative() { return !!plugin(); }

  // Host gating: the SAME web layer drives Android and iOS, but iOS asks for
  // Face ID (LocalAuthentication) while Android presents a fingerprint prompt.
  // The copy is gated by the Capacitor bridge's platform, never user-agent.
  function platform() {
    try { return (cap() && typeof cap().getPlatform === 'function') ? String(cap().getPlatform()) : ''; } catch (e) { return ''; }
  }
  // The biometric display name comes from the REPORTED biometry type, never a
  // platform guess. iOS reports Touch ID on an SE-class device (biometryType ==
  // fingerprint) and Face ID otherwise; Android's BiometricPrompt does not
  // distinguish face vs print, so it always says "fingerprint". `bioNameCache`
  // is filled by bioCapability() once the plugin answers, so the correct name
  // is used everywhere it appears (unlock button, banners, the Settings row).
  // Until then the platform default is only a first paint — every surface that
  // matters is re-rendered once the capability check returns.
  var bioNameCache = null;
  function bioName() {
    if (bioNameCache) return bioNameCache;
    return platform() === 'ios' ? 'Face ID' : 'fingerprint';
  }
  function bioNameCap() {
    var n = bioName();
    return n ? n.charAt(0).toUpperCase() + n.slice(1) : n;
  }
  function bioNameFor(isIOS, isAvail) {
    if (!isIOS) return 'fingerprint';
    var b = isAvail && isAvail.biometry;
    if (b === 'fingerprint') return 'Touch ID';
    if (b === 'face') return 'Face ID';
    return 'Face ID'; // none/unknown -> iOS default (Face ID is the common case)
  }

  function addNativeListener(name, fn) {
    try {
      if (cap() && typeof cap().addListener === 'function') {
        cap().addListener('SecureVault', name, fn);
        return true;
      }
    } catch (e) {}
    try {
      var p = plugin();
      if (p && typeof p.addListener === 'function') { p.addListener(name, fn); return true; }
    } catch (e) {}
    return false;
  }

  function storeGet(key) {
    var s = storage();
    if (!s || !s.local) return Promise.resolve(undefined);
    return Promise.resolve(s.local.get(key)).then(function (r) { return r ? r[key] : undefined; });
  }
  function storeSet(obj) {
    var s = storage();
    if (!s || !s.local) return Promise.resolve();
    return Promise.resolve(s.local.set(obj));
  }

  // ======================================================================
  // 3. AUTO-LOCK  (idle + background-grace)
  // ======================================================================
  var idleTimer = null;
  var lastActivity = Date.now();
  var lockCount = 0;

  function lockVault(reason) {
    var s = storage();
    try {
      if (s && s.session && s.session.remove) {
        // Removing the session key fires chrome.storage.onChanged(session,...),
        // which the wallet already uses to clear its decrypted passphrase and
        // re-render the unlock screen. This is the wallet's own lock path.
        s.session.remove(SKEY);
      }
    } catch (e) { log('lock failed', e); }
    capturedPassword = null;
    lockCount++;
    log('vault locked (' + reason + ')');
  }

  function resetIdle() {
    lastActivity = Date.now();
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(function () { lockVault('idle'); }, IDLE_LOCK_MS);
  }

  // Any user interaction resets the idle clock (throttled to 1s).
  ['pointerdown', 'keydown', 'touchstart', 'wheel'].forEach(function (ev) {
    document.addEventListener(ev, function () {
      if (Date.now() - lastActivity > 1000) resetIdle();
    }, { passive: true, capture: true });
  });
  resetIdle();
  // Apply the user's Auto-lock setting now, and again whenever it changes.
  refreshIdleLock();
  try {
    var lockCh = (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.onChanged);
    if (lockCh) lockCh.addListener(function (changes, area) {
      if (area === 'local' && changes && changes['starport_lock_minutes']) refreshIdleLock();
    });
  } catch (e) {}

  // Background → lock after a short grace. The native side reports how long we
  // were actually away (bgDeadline is not trusted across a frozen WebView).
  addNativeListener('appBackground', function () {
    log('app backgrounded');
  });
  addNativeListener('appForeground', function (data) {
    // Locking the moment you switch apps ignored the Auto-lock setting: a user
    // who chose 60 minutes was being locked after one second in the background.
    // Now the background only counts as idle time — you are locked if the total
    // time away exceeds the configured idle window, nothing shorter.
    var away = (data && typeof data.backgroundedMs === 'number') ? data.backgroundedMs : 0;
    var idleFor = Math.max(away, Date.now() - lastActivity);
    if (idleFor >= IDLE_LOCK_MS) {
      lockVault('idle (background)');
    } else {
      log('foregrounded after ' + Math.round(idleFor / 1000) + 's of a ' + Math.round(IDLE_LOCK_MS / 60000) + '-minute window — no lock');
    }
    resetIdle();
  });

  // Fallback if the native lifecycle bridge is unavailable (desktop/dev): use
  // the document visibility API so backgrounding still locks after the grace.
  if (!hasNative()) {
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'hidden') {
        resetIdle();
      }
    });
  }

  // ======================================================================
  // 4. CLIPBOARD AUTO-CLEAR
  // ======================================================================
  // Keep a pristine reference to the legacy copy path; the Android WebView
  // blocks the async Clipboard API (writeText throws NotAllowedError) while
  // document.execCommand('copy') still works. We therefore (a) fall back to
  // execCommand so the wallet's copy buttons actually work on-device, and
  // (b) arm the native auto-clear from BOTH paths.
  var _origExec = document.execCommand ? document.execCommand.bind(document) : null;

  function armClipboard(text) {
    var p = plugin();
    if (p && typeof p.clearClipboardAfter === 'function') {
      try {
        p.clearClipboardAfter({ ms: CLIP_CLEAR_MS, match: String(text) });
        log('clipboard armed for auto-clear in ' + CLIP_CLEAR_MS + 'ms');
      } catch (e) { log('clearClipboardAfter failed', e); }
    }
  }

  function legacyCopy(text) {
    try {
      if (!_origExec || !document.body) return false;
      var ta = document.createElement('textarea');
      ta.value = String(text);
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '-1000px';
      ta.style.left = '-1000px';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      var ok = false;
      try { ok = _origExec('copy'); } catch (e) {}
      document.body.removeChild(ta);
      return ok;
    } catch (e) { return false; }
  }

  function patchClipboard() {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function'
          && !navigator.clipboard.__starportPatched) {
        var orig = navigator.clipboard.writeText.bind(navigator.clipboard);
        navigator.clipboard.writeText = function (text) {
          return orig(text).then(function (res) {
            armClipboard(text);
            return res;
          }).catch(function (err) {
            // Android WebView: async Clipboard API denied → use the legacy path.
            if (legacyCopy(text)) {
              armClipboard(text);
              log('clipboard: async API denied, used execCommand fallback');
              return;
            }
            throw err;
          });
        };
        navigator.clipboard.__starportPatched = true;
      }
      // Also arm the clear for any copy performed directly via execCommand.
      if (_origExec && !document.__starportExecPatched) {
        document.execCommand = function (cmd) {
          var res = _origExec.apply(document, arguments);
          if (res && String(cmd).toLowerCase() === 'copy') {
            try {
              var s = document.getSelection ? String(document.getSelection()) : '';
              if (s) armClipboard(s);
            } catch (e) {}
          }
          return res;
        };
        document.__starportExecPatched = true;
      }
      log('clipboard auto-clear patch installed');
    } catch (e) { log('clipboard patch failed', e); }
  }
  patchClipboard();

  // ======================================================================
  // 5. ROOT / EMULATOR WARNING (one-time, dismissible, never blocks)
  // ======================================================================
  function checkIntegrity() {
    return new Promise(function (resolve) {
      var p = plugin();
      if (!p || typeof p.getDeviceIntegrity !== 'function') return resolve(null);
      try {
        Promise.resolve(p.getDeviceIntegrity()).then(function (res) {
          if (!res || !res.rooted) return resolve(res);
          storeGet(FLAG_INTEGRITY_WARNED).then(function (warned) {
            if (warned) return resolve(res);
            // Mark it as shown immediately so the warning is genuinely one-time.
            var flag = {}; flag[FLAG_INTEGRITY_WARNED] = true; storeSet(flag);
            showBanner({
              id: 'integrity',
              tone: 'warn',
              title: 'Device integrity warning',
              body: 'This device appears to be rooted or running a non-standard build' +
                (res.reasons && res.reasons.length ? ' (' + res.reasons[0] + ')' : '') +
                '. On a rooted device, apps can read your wallet\u2019s private data. ' +
                'Your funds are at higher risk.',
              actions: [{ label: 'Dismiss', primary: true, onClick: function () { hideBanner('integrity'); } }]
            });
            resolve(res);
          });
        }).catch(function () { resolve(null); });
      } catch (e) { resolve(null); }
    });
  }

  // ======================================================================
  // 1. BIOMETRIC UNLOCK
  // ======================================================================
  var capturedPassword = null;

  // Capture the password at the moment the user submits it (creation `#save` or
  // unlock `#go`), so we can offer to biometric-wrap it afterwards. Read on the
  // capture phase before the wallet's own handler clears/changes the field.
  document.addEventListener('click', function (ev) {
    try {
      var t = ev.target;
      var btn = t && t.closest ? t.closest('#go, #save') : null;
      if (!btn) return;
      var inp = document.getElementById('pw') || document.getElementById('pw1');
      if (inp && inp.value) capturedPassword = inp.value;
    } catch (e) {}
  }, true);

  // ---- biometric capability: the honest four-state model ------------------
  // Normalise the raw platform answers into one of four states:
  //   enrolled      — hardware present AND a biometric is enrolled
  //   no_enrollment — hardware present but nothing enrolled
  //   no_hardware   — no biometric hardware at all
  //   unavailable   — plugin missing / call failed
  // The returned `disabled` and `caption` drive the Settings row's `disabled`
  // attribute and caption text; `name` is the REPORTED biometry type.
  function resolveBioSetting(isIOS, canAuth, isAvail) {
    var name = bioNameFor(isIOS, isAvail);
    var title = 'Unlock with ' + name;
    if (!canAuth) {
      return { state: 'unavailable', name: name, title: title, disabled: true,
               caption: "Biometric unlock isn't available in this build." };
    }
    if (canAuth.available === true) {
      return { state: 'enrolled', name: name, title: title, disabled: false,
               caption: canAuth.enabled ? 'On' : 'Off', enabled: !!canAuth.enabled };
    }
    var st;
    if (isIOS) {
      var b = isAvail && isAvail.biometry;
      if (b === 'none') st = 'no_hardware';
      else if (b === 'face' || b === 'fingerprint') st = 'no_enrollment';
      else st = (canAuth.statusName === 'NO_HARDWARE' || canAuth.statusName === 'UNSUPPORTED') ? 'no_hardware' : 'no_enrollment';
    } else {
      var sn = canAuth.statusName;
      if (sn === 'NO_HARDWARE' || sn === 'UNSUPPORTED') st = 'no_hardware';
      else if (sn === 'NONE_ENROLLED') st = 'no_enrollment';
      else st = 'unavailable';
    }
    var caption;
    if (st === 'no_hardware') caption = isIOS ? ('This device has no ' + name + '.') : 'This device has no fingerprint sensor.';
    else if (st === 'no_enrollment') caption = isIOS ? ('Set up ' + name + ' in iOS Settings.') : 'Add a fingerprint in Android Settings.';
    else caption = "Biometric unlock isn't available in this build.";
    return { state: st, name: name, title: title, disabled: true, caption: caption };
  }

  function safeCall(fn) {
    return new Promise(function (resolve) {
      if (!fn) return resolve(null);
      try { Promise.resolve(fn()).then(resolve).catch(function () { resolve(null); }); }
      catch (e) { resolve(null); }
    });
  }

  // Cached result of the last capability check. It is warmed the first time any
  // biometric surface needs it (unlock button / offer / Settings row) so
  // bioName() is correct before any of them renders.
  var bioCapCache = null;
  function bioCapability() {
    var p = plugin();
    var isIOS = platform() === 'ios';
    if (!p) {
      var res0 = resolveBioSetting(isIOS, null, null);
      bioNameCache = res0.name;
      bioCapCache = res0;
      return Promise.resolve(res0);
    }
    var canP = safeCall(function () { return typeof p.canAuthenticate === 'function' ? p.canAuthenticate() : null; });
    var availP = isIOS ? safeCall(function () { return typeof p.isAvailable === 'function' ? p.isAvailable() : null; }) : Promise.resolve(null);
    return Promise.all([canP, availP]).then(function (r) {
      var res = resolveBioSetting(isIOS, r[0], r[1]);
      bioNameCache = res.name;
      bioCapCache = res;
      return res;
    });
  }

  function bioState() {
    return bioCapability().then(function (res) {
      return {
        available: res.state === 'enrolled',
        enabled: res.state === 'enrolled' && res.enabled,
        state: res.state,
        name: res.name
      };
    });
  }

  function unlockViaBiometric() {
    var p = plugin();
    if (!p || typeof p.biometricUnlock !== 'function') return;
    log('biometric unlock requested');
    Promise.resolve(p.biometricUnlock()).then(function (res) {
      globalThis.__lastBioResult = res;
      if (res && res.ok && typeof res.password === 'string') {
        fillAndUnlock(res.password);
      } else if (res && (res.code === 'KEY_INVALIDATED' || res.code === 'NO_KEY' || res.code === 'NOT_ENROLLED' || res.code === 'BAD_BLOB')) {
        // Enrollment changed / key gone: forget biometrics, tell the user, keep password.
        try { p.disableBiometric(); } catch (e) {}
        removeBiometricButton();
        refreshBioSetting();
        showBanner({
          id: 'bio-invalid',
          tone: 'warn',
          title: bioNameCap() + ' unlock needs to be set up again',
          body: 'Your biometric data changed, so the saved ' + bioName() + ' unlock was reset. ' +
            'Unlock with your password, then re-enable ' + bioName() + '.',
          actions: [{ label: 'OK', primary: true, onClick: function () { hideBanner('bio-invalid'); } }],
          timeoutMs: 15000
        });
      } else {
        log('biometric unlock declined/unavailable', res && res.code, res && res.message);
      }
    }).catch(function (e) { log('biometricUnlock error', e); });
  }

  function fillAndUnlock(password) {
    var inp = document.getElementById('pw');
    if (!inp) return;
    try {
      inp.value = password;
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      var go = document.getElementById('go');
      if (go) go.click();
      log('unlocked via biometric');
    } catch (e) { log('fillAndUnlock failed', e); }
  }

  function enableBiometric() {
    var p = plugin();
    if (!p || typeof p.enrollBiometric !== 'function') return;
    // ONE modal at a time: dismiss the offer before opening anything else, so
    // the password prompt / OS biometric prompt never stack behind it.
    hideBanner('bio-offer');

    function doEnroll(password) {
      if (!password) {
        // The user cancelled the password confirmation — return to the previous
        // screen with the toggle off and nothing orphaned.
        return;
      }
      log('enrolling biometric');
      Promise.resolve(p.enrollBiometric({ password: password })).then(function (res) {
        if (res && res.ok) {
          showBanner({
            id: 'bio-ok',
            tone: 'ok',
            title: bioNameCap() + ' unlock enabled',
            body: 'You can now unlock with ' + bioName() + '. Your password still works.',
            actions: [{ label: 'OK', primary: true, onClick: function () { hideBanner('bio-ok'); } }],
            timeoutMs: 6000
          });
          refreshBioSetting();
        } else {
          var code = res && res.code;
          // The user dismissed the OS prompt (or it timed out): quietly return
          // to the previous screen, toggle stays off, no nag banner.
          if (code === 'USER_CANCELED' || code === 'NEGATIVE_BUTTON' || code === 'CANCELED' || code === 'TIMEOUT') return;
          showBanner({
            id: 'bio-fail',
            tone: 'warn',
            title: 'Could not enable ' + bioName() + ' unlock',
            body: code ? ('Reason: ' + code) : 'Try again later.',
            actions: [{ label: 'OK', primary: true, onClick: function () { hideBanner('bio-fail'); } }],
            timeoutMs: 8000
          });
          var o = {}; o[FLAG_BIO_DISMISSED] = true; storeSet(o);
        }
      }).catch(function (e) {
        log('enrollBiometric error', e);
        showBanner({
          id: 'bio-fail',
          tone: 'warn',
          title: 'Could not enable ' + bioName() + ' unlock',
          body: 'Try again later.',
          actions: [{ label: 'OK', primary: true, onClick: function () { hideBanner('bio-fail'); } }],
          timeoutMs: 8000
        });
      });
    }

    if (capturedPassword) {
      // Password was just confirmed at creation/unlock — proceed straight to the
      // OS biometric prompt (the intended order's "confirm password" step was
      // satisfied the moment it was typed).
      var pw = capturedPassword;
      capturedPassword = null;
      doEnroll(pw);
      return;
    }
    // Confirm the wallet password first: enable → confirm password → OS prompt.
    // Cancel at this step returns cleanly to the previous screen.
    promptForPassword(doEnroll);
  }

  function maybeOfferBiometric() {
    // Only on Home (post-unlock), and only when it isn't already enabled.
    bioState().then(function (st) {
      if (!st || !st.available || st.enabled) return;
      storeGet(FLAG_BIO_DISMISSED).then(function (dismissed) {
        if (dismissed) return;
        showBanner({
          id: 'bio-offer',
          tone: 'info',
          title: 'Enable ' + bioName() + ' unlock?',
          body: 'Unlock Starport with ' + bioName() + ' instead of typing your password. ' +
            'Your password remains a fallback.',
          actions: [
            { label: 'Enable', primary: true, onClick: function () { enableBiometric(); } },
            { label: 'Not now', onClick: function () { var o = {}; o[FLAG_BIO_DISMISSED] = true; storeSet(o); capturedPassword = null; hideBanner('bio-offer'); } }
          ]
        });
      });
    });
  }

  // The wallet's first-run sequencing calls __starportSecurity.offerBiometric()
  // only AFTER the "which chains to load" disclosure resolves, so the offer can
  // never stack on top of it.
  function offerBiometric() { maybeOfferBiometric(); }

  function removeBiometricButton() {
    var b = document.getElementById('starport-bio-unlock');
    if (b && b.parentNode) b.parentNode.removeChild(b);
  }

  var injectingBio = false;
  function injectBiometricButton() {
    if (document.getElementById('starport-bio-unlock')) return;
    if (injectingBio) return;
    var pw = document.getElementById('pw');
    if (!pw) return;
    injectingBio = true;
    bioState().then(function (st) {
      injectingBio = false;
      if (!st || !st.available || !st.enabled) return;
      if (document.getElementById('starport-bio-unlock')) return;
      if (document.getElementById('pw') !== pw) return; // screen re-rendered
      var wrap = pw.parentNode;
      var btn = document.createElement('button');
      btn.id = 'starport-bio-unlock';
      btn.type = 'button';
      btn.setAttribute('style',
        'display:flex;align-items:center;justify-content:center;gap:8px;width:100%;margin-top:12px;' +
        'padding:12px 14px;border-radius:12px;border:1px solid rgba(255,255,255,.25);' +
        'background:rgba(255,255,255,.06);color:inherit;font:inherit;font-weight:600;cursor:pointer;');
      btn.innerHTML = '\uD83D\uDD12 Unlock with ' + bioName();
      btn.addEventListener('click', function (e) { e.preventDefault(); unlockViaBiometric(); });
      if (wrap && wrap.parentNode === pw.parentNode) {
        pw.parentNode.insertBefore(btn, wrap.nextSibling);
      } else {
        pw.parentNode.insertBefore(btn, pw.nextSibling);
      }
      log('biometric unlock button injected');
    });
  }

  // ======================================================================
  // Settings row — "Unlock with fingerprint / Face ID" toggle, honest about
  // device capability. The password fallback stays visible regardless, and the
  // settings screen never blocks on the plugin: the row renders enabled, then
  // is corrected (disabled + reason caption) when the check returns.
  // ======================================================================
  function ensureBioStyle() {
    if (document.getElementById('starport-bio-style')) return;
    var st = document.createElement('style');
    st.id = 'starport-bio-style';
    st.textContent =
      '.starport-bio-toggle{display:inline-block;width:40px;height:22px;border-radius:11px;position:relative;background:#3a3f4a;flex:none;transition:background .15s ease;}' +
      '.starport-bio-toggle.on{background:#3ddc84;}' +
      '.starport-bio-knob{position:absolute;top:2px;left:2px;width:18px;height:18px;border-radius:50%;background:#fff;transition:left .15s ease;}' +
      '.starport-bio-toggle.on .starport-bio-knob{left:20px;}' +
      '#starport-bio-setting[disabled]{opacity:.5;cursor:not-allowed;}';
    (document.head || document.documentElement).appendChild(st);
  }

  function setBioSettingState(row, res) {
    if (!row) return;
    row.disabled = !!res.disabled;
    if (res.disabled) row.setAttribute('aria-disabled', 'true');
    else row.removeAttribute('aria-disabled');
    var t = row.querySelector ? row.querySelector('.starport-bio-toggle') : null;
    if (t && t.classList) t.classList.toggle('on', !res.disabled && res.enabled === true);
  }

  function renderBioSetting(res) {
    var row = document.getElementById('starport-bio-setting');
    if (!row) return;
    var title = document.getElementById('starport-bio-title');
    var cap = document.getElementById('starport-bio-caption');
    if (title) title.textContent = res.title;
    if (cap) cap.textContent = res.caption;
    setBioSettingState(row, res);
  }

  function refreshBioSetting() {
    bioCapability().then(renderBioSetting);
  }

  function removeBioSetting() {
    var b = document.getElementById('starport-bio-setting');
    if (b && b.parentNode) b.parentNode.removeChild(b);
  }

  function onBioSettingToggle() {
    if (bioCapCache && bioCapCache.state !== 'enrolled') return;
    if (bioCapCache && bioCapCache.enabled) {
      var p = plugin();
      if (p && typeof p.disableBiometric === 'function') {
        try {
          Promise.resolve(p.disableBiometric()).then(refreshBioSetting).catch(function () {});
        } catch (e) {}
      }
    } else {
      enableBiometric();
    }
  }

  function injectBioSetting() {
    var lock = document.getElementById('s-lock');
    if (!lock) { removeBioSetting(); return; }
    if (document.getElementById('starport-bio-setting')) return;
    ensureBioStyle();
    var row = document.createElement('button');
    row.id = 'starport-bio-setting';
    row.type = 'button';
    row.className = 'setting-row';
    row.setAttribute('style', 'text-align:left;');
    row.innerHTML =
      '<span><strong id="starport-bio-title">Unlock with ' + bioName() + '</strong>' +
      '<small id="starport-bio-caption">\u2026</small></span>' +
      '<span class="starport-bio-toggle" aria-hidden="true"><span class="starport-bio-knob"></span></span>';
    // Optimistic: render enabled so the settings screen never waits on the
    // plugin; the real state (including disabled + reason caption) lands when
    // the capability check returns.
    row.disabled = false;
    if (lock.nextSibling) lock.parentNode.insertBefore(row, lock.nextSibling);
    else lock.parentNode.appendChild(row);
    row.addEventListener('click', function (e) { e.preventDefault(); onBioSettingToggle(); });
    bioCapability().then(renderBioSetting);
  }

  // ======================================================================
  // Minimal banner UI (appended to <body> so it survives #root re-renders)
  // ======================================================================
  function bannerHost() {
    var host = document.getElementById('starport-sec-banners');
    if (!host) {
      host = document.createElement('div');
      host.id = 'starport-sec-banners';
      host.setAttribute('style',
        'position:fixed;left:0;right:0;top:0;z-index:2147483000;display:flex;flex-direction:column;' +
        'gap:8px;padding:calc(8px + env(safe-area-inset-top)) 10px 0 10px;pointer-events:none;');
      document.body.appendChild(host);
    }
    return host;
  }

  function showBanner(opts) {
    if (!document.body) { document.addEventListener('DOMContentLoaded', function () { showBanner(opts); }, { once: true }); return; }
    hideBanner(opts.id);
    var tone = opts.tone || 'info';
    var bg = tone === 'warn' ? '#3a1d1d' : tone === 'ok' ? '#12281a' : '#141a2a';
    var border = tone === 'warn' ? '#ff6b6b' : tone === 'ok' ? '#3ddc84' : '#6b8cff';
    var box = document.createElement('div');
    box.id = 'starport-sec-banner-' + opts.id;
    box.setAttribute('style',
      'pointer-events:auto;background:' + bg + ';border:1px solid ' + border + ';border-radius:12px;' +
      'padding:12px 14px;color:#f2f2f2;font:14px/1.35 -apple-system,Roboto,system-ui,sans-serif;' +
      'box-shadow:0 6px 20px rgba(0,0,0,.45);max-width:520px;margin:0 auto;width:100%;');
    var html = '';
    if (opts.title) html += '<div style="font-weight:700;margin-bottom:4px;">' + opts.title + '</div>';
    if (opts.body) html += '<div style="opacity:.92;">' + opts.body + '</div>';
    html += '<div style="display:flex;gap:8px;justify-content:flex-end;margin-top:10px;" data-actions></div>';
    box.innerHTML = html;
    var actions = box.querySelector('[data-actions]');
    (opts.actions || []).forEach(function (a) {
      var b = document.createElement('button');
      b.textContent = a.label;
      b.setAttribute('style',
        'padding:7px 12px;border-radius:9px;border:1px solid ' + (a.primary ? border : 'rgba(255,255,255,.3)') + ';' +
        'background:' + (a.primary ? border : 'transparent') + ';color:' + (a.primary ? '#0b0b0b' : '#f2f2f2') + ';' +
        'font:inherit;font-weight:600;cursor:pointer;');
      b.addEventListener('click', function () { a.onClick(); if (opts.onClose) opts.onClose(); });
      actions.appendChild(b);
    });
    bannerHost().appendChild(box);
    if (opts.timeoutMs) setTimeout(function () { hideBanner(opts.id); }, opts.timeoutMs);
  }

  function hideBanner(id) {
    var b = document.getElementById('starport-sec-banner-' + id);
    if (b && b.parentNode) b.parentNode.removeChild(b);
  }

  // A REAL password prompt for the "confirm wallet password" step. Replaces the
  // old passive "unlock with your password first" banner, which had no input and
  // left the user stuck. Resolves via onDone(pw) — null means cancelled.
  function promptForPassword(onDone) {
    if (!document.body) { document.addEventListener('DOMContentLoaded', function () { promptForPassword(onDone); }, { once: true }); return; }
    hideBanner('bio-confirmpw');
    var box = document.createElement('div');
    box.id = 'starport-sec-banner-bio-confirmpw';
    box.setAttribute('style',
      'pointer-events:auto;background:#141a2a;border:1px solid #6b8cff;border-radius:12px;' +
      'padding:12px 14px;color:#f2f2f2;font:14px/1.35 -apple-system,Roboto,system-ui,sans-serif;' +
      'box-shadow:0 6px 20px rgba(0,0,0,.45);max-width:520px;margin:0 auto;width:100%;');
    box.innerHTML =
      '<div style="font-weight:700;margin-bottom:4px;">Confirm your password</div>' +
      '<div style="opacity:.92;margin-bottom:10px;">Enter your wallet password to enable ' + bioName() + ' unlock.</div>' +
      '<input data-bio-pw type="password" placeholder="Wallet password" autocomplete="current-password" style="width:100%;box-sizing:border-box;padding:10px 12px;border-radius:9px;border:1px solid rgba(255,255,255,.3);background:rgba(0,0,0,.35);color:#f2f2f2;font:inherit;margin-bottom:10px;" />' +
      '<div style="display:flex;gap:8px;justify-content:flex-end;" data-actions></div>';
    var actions = box.querySelector('[data-actions]');
    var inp = box.querySelector('[data-bio-pw]');
    function button(label, primary, fn) {
      var b = document.createElement('button');
      b.textContent = label;
      b.setAttribute('style',
        'padding:7px 12px;border-radius:9px;border:1px solid ' + (primary ? '#6b8cff' : 'rgba(255,255,255,.3)') + ';' +
        'background:' + (primary ? '#6b8cff' : 'transparent') + ';color:' + (primary ? '#0b0b0b' : '#f2f2f2') + ';' +
        'font:inherit;font-weight:600;cursor:pointer;');
      b.addEventListener('click', fn);
      actions.appendChild(b);
      return b;
    }
    var settled = false;
    function finish(val) {
      if (settled) return;
      settled = true;
      hideBanner('bio-confirmpw');
      onDone(val);
    }
    button('Cancel', false, function () { finish(null); });
    button('Confirm', true, function () { finish(inp.value); });
    inp.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter') { ev.preventDefault(); finish(inp.value); }
      if (ev.key === 'Escape') { ev.preventDefault(); finish(null); }
    });
    bannerHost().appendChild(box);
    inp.focus();
  }

  // ======================================================================
  // Screen observation — inject the biometric button on the unlock screen,
  // offer enrollment once Home renders. popup.js is untouched.
  // ======================================================================
  function observeRoot() {
    if (!document.body) { document.addEventListener('DOMContentLoaded', observeRoot, { once: true }); return; }
    var root = document.getElementById('root');
    if (!root) { setTimeout(observeRoot, 100); return; }
    var scan = function () {
      var onUnlock = document.getElementById('go') && document.getElementById('pw');
      if (onUnlock) {
        injectBiometricButton();
      } else {
        removeBiometricButton();
      }
      injectBioSetting();
      // The biometric ENROLMENT offer is no longer triggered here. It is driven
      // by the wallet's own first-run sequencing: popup.js calls
      // __starportSecurity.offerBiometric() only AFTER the "which chains to load"
      // disclosure resolves, so the offer can never stack on top of it.
      // capturedPassword is intentionally NOT cleared here — it is kept through
      // the offer window (cleared on lock / enable / dismiss) so first-run
      // enrolment can use the password the user just created.
    };
    try {
      new MutationObserver(scan).observe(root, { childList: true, subtree: true });
    } catch (e) {}
    scan();
  }
  observeRoot();

  // Kick off the (one-time) root warning early, and warm the biometric
  // capability cache so bioName() is correct before any banner/button/row uses
  // it.
  if (document.body) { setTimeout(checkIntegrity, 1200); setTimeout(function () { bioCapability(); }, 800); }
  else { document.addEventListener('DOMContentLoaded', function () { setTimeout(checkIntegrity, 1200); setTimeout(function () { bioCapability(); }, 800); }, { once: true }); }

  // ======================================================================
  // Test/diagnostic hooks (used by the emulator CDP verification harness).
  // ======================================================================
  globalThis.__starportSecurity = {
    lockVault: lockVault,
    resetIdle: resetIdle,
    setBannerDismissedFlags: function () { var o = {}; o[FLAG_INTEGRITY_WARNED] = true; o[FLAG_BIO_DISMISSED] = true; storeSet(o); },
    setPasswordCandidate: function (pw) { capturedPassword = pw; },
    enableBiometric: enableBiometric,
    offerBiometric: offerBiometric,
    unlockViaBiometric: unlockViaBiometric,
    resolveBioSetting: resolveBioSetting,
    bioNameFor: bioNameFor,
    bioCapability: bioCapability,
    injectBioSetting: injectBioSetting,
    renderBioSetting: renderBioSetting,
    refreshBioSetting: refreshBioSetting,
    dismissAllBanners: function () {
      ['integrity', 'bio-offer', 'bio-ok', 'bio-fail', 'bio-invalid', 'bio-confirmpw'].forEach(hideBanner);
    },
    __setClipClearForTest: function (ms) { CLIP_CLEAR_MS = ms; },
    config: function () {
      return {
        idleLockMs: IDLE_LOCK_MS,
        backgroundGraceMs: BACKGROUND_GRACE_MS,
        clipClearMs: CLIP_CLEAR_MS,
        lockCount: lockCount,
        hasNative: hasNative(),
        capturedPasswordSet: !!capturedPassword,
        platform: platform(),
        bioName: bioName()
      };
    },
    __setIdleForTest: function (ms) { IDLE_LOCK_MS = ms; resetIdle(); }
  };

  log('security layer installed (native bridge: ' + hasNative() + ')');
})();
