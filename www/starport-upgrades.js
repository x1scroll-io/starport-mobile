/*
 * starport-upgrades.js — Dec 14 2026 "to a 10" pass (mobile web layer, iOS + Android).
 *
 *  1. QR scanner (globalThis.__StarportScan): native StarportScanner plugin on iOS,
 *     camera + BarcodeDetector / vendored jsQR in the web view elsewhere.
 *  2. Send screen: "Scan" button beside Paste. Understands plain addresses, BIP-21
 *     (bitcoin:/litecoin:/dogecoin:), solana: and ethereum: links, and wc: links.
 *  3. WalletConnect: header button on Home when the build has a project ID
 *     (starport-config.js), opening the WalletConnect sheet with Scan.
 *  4. Pull to refresh on Home (presses the existing Refresh balances button).
 *  5. Empty-state buttons (data-sp-click="<id>").
 *  6. Passphrase standard (BIP-39 NFKD) move prompt: shows the current and the
 *     standard addresses, copy buttons, and the switch. No seed or passphrase is
 *     read or stored here: popup.js stores only public addresses in
 *     starport_pp_move after unlock.
 *
 * Nothing here signs, sends or touches keys. Every send still goes through the
 * wallet's own Send screen, unlock and approval.
 */
(function () {
  "use strict";
  if (window.__spUpgradesLoaded) return;
  window.__spUpgradesLoaded = true;

  var STORE = (window.chrome && chrome.storage && chrome.storage.local) || null;
  /* Chrome extension popup: no camera prompt in an action popup, no touch pull,
     and sites connect through the injected provider, so the scanner,
     WalletConnect button and pull-to-refresh stay off there. The passphrase
     move prompt, empty states and Receive button work everywhere. */
  var EXT = !window.Capacitor && location.protocol === "chrome-extension:";
  function sget(keys) { return STORE ? STORE.get(keys).catch(function () { return {}; }) : Promise.resolve({}); }
  function sset(obj) { return STORE ? STORE.set(obj).catch(function () {}) : Promise.resolve(); }
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function plugin(name) { try { return window.Capacitor && Capacitor.Plugins && Capacitor.Plugins[name]; } catch (e) { return null; } }
  function toast(msg) {
    var t = document.createElement("div");
    t.className = "sp-toast"; t.setAttribute("role", "status"); t.textContent = msg;
    document.body.appendChild(t);
    setTimeout(function () { t.classList.add("out"); }, 2200);
    setTimeout(function () { t.remove(); }, 2700);
  }

  /* ---------------------------------------------------------------- 1. QR scanner */
  var jsqrLoading = null;
  function loadJsQR() {
    if (window.jsQR) return Promise.resolve(window.jsQR);
    if (jsqrLoading) return jsqrLoading;
    jsqrLoading = new Promise(function (res, rej) {
      var s = document.createElement("script");
      s.src = "vendor/jsQR.js"; s.async = true;
      s.onload = function () { window.jsQR ? res(window.jsQR) : rej(new Error("QR decoder failed to load")); };
      s.onerror = function () { jsqrLoading = null; rej(new Error("QR decoder failed to load")); };
      document.head.appendChild(s);
    });
    return jsqrLoading;
  }

  function webScan(opts) {
    return new Promise(function (resolve, reject) {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        reject(new Error("This device can't open the camera here. Paste the address instead.")); return;
      }
      var wrap = document.createElement("div");
      wrap.className = "sp-scan"; wrap.setAttribute("role", "dialog"); wrap.setAttribute("aria-modal", "true");
      wrap.setAttribute("aria-label", opts.title || "Scan QR code");
      wrap.innerHTML =
        '<video playsinline muted autoplay></video>' +
        '<div class="sp-scan-title">' + esc(opts.title || "Scan QR code") + "</div>" +
        '<div class="sp-scan-frame" aria-hidden="true"></div>' +
        '<div class="sp-scan-hint">Point the camera at the QR code</div>' +
        '<button type="button" class="sp-scan-cancel">Cancel</button>';
      document.body.appendChild(wrap);
      var video = wrap.querySelector("video"), stream = null, done = false, timer = null;
      var canvas = document.createElement("canvas"), ctx = canvas.getContext("2d", { willReadFrequently: true });
      var detector = null;
      try { if ("BarcodeDetector" in window) detector = new window.BarcodeDetector({ formats: ["qr_code"] }); } catch (e) { detector = null; }
      function finish(val, err) {
        if (done) return; done = true;
        if (timer) clearTimeout(timer);
        try { stream && stream.getTracks().forEach(function (t) { t.stop(); }); } catch (e) {}
        wrap.remove();
        document.removeEventListener("keydown", onKey, true);
        err ? reject(err) : resolve(val);
      }
      function onKey(e) { if (e.key === "Escape") { e.preventDefault(); finish(null); } }
      document.addEventListener("keydown", onKey, true);
      wrap.querySelector(".sp-scan-cancel").onclick = function () { finish(null); };
      window.__spScanCancel = function () { finish(null); return true; };
      function tick() {
        if (done) return;
        if (video.readyState >= 2 && video.videoWidth) {
          if (detector) {
            detector.detect(video).then(function (codes) {
              if (codes && codes[0] && codes[0].rawValue) finish(codes[0].rawValue); else timer = setTimeout(tick, 180);
            }).catch(function () { detector = null; timer = setTimeout(tick, 60); });
            return;
          }
          var w = Math.min(video.videoWidth, 720), h = Math.round(video.videoHeight * (w / video.videoWidth));
          canvas.width = w; canvas.height = h;
          ctx.drawImage(video, 0, 0, w, h);
          try {
            var img = ctx.getImageData(0, 0, w, h);
            var code = window.jsQR && window.jsQR(img.data, w, h, { inversionAttempts: "dontInvert" });
            if (code && code.data) { finish(code.data); return; }
          } catch (e) {}
        }
        timer = setTimeout(tick, 200);
      }
      var decoderReady = detector ? Promise.resolve() : loadJsQR();
      decoderReady.then(function () {
        return navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" } }, audio: false });
      }).then(function (s) {
        if (done) { s.getTracks().forEach(function (t) { t.stop(); }); return; }
        stream = s; video.srcObject = s;
        var p = video.play(); p && p.catch && p.catch(function () {});
        tick();
      }).catch(function (e) {
        var denied = e && (e.name === "NotAllowedError" || e.name === "SecurityError");
        finish(null, new Error(denied
          ? "Camera access is off for Starport. Turn it on in your phone's settings, or paste the address."
          : "The camera couldn't start. Paste the address instead."));
      });
    });
  }

  function scan(opts) {
    opts = opts || {};
    var nat = plugin("StarportScanner");
    if (nat && typeof nat.scan === "function") {
      return nat.scan({ title: opts.title || "Scan QR code" }).then(function (r) { return (r && r.value) || null; }, function (e) {
        var m = String((e && (e.message || e.code)) || e);
        if (/cancel/i.test(m)) return null;
        if (/denied/i.test(m)) throw new Error("Camera access is off for Starport. Turn it on in Settings > Starport, or paste the address.");
        if (/unavailable|not implemented|UNIMPLEMENTED/i.test(m)) return webScan(opts);
        throw new Error("The scanner couldn't start. Paste the address instead.");
      });
    }
    return webScan(opts);
  }
  globalThis.__StarportScan = scan;

  /* ------------------------------------------------- 2. Send screen: parse + Scan */
  function parsePayment(raw) {
    var t = String(raw || "").trim();
    if (/^wc:/i.test(t)) return { kind: "wc", uri: t };
    var m = t.match(/^(bitcoin|litecoin|dogecoin|solana|ethereum|xrp|ripple|tron|sui|aptos|cardano|x1):(.*)$/i);
    if (!m) return { kind: "address", address: t };
    var scheme = m[1].toLowerCase(), rest = m[2], q = "", qi = rest.indexOf("?");
    if (qi >= 0) { q = rest.slice(qi + 1); rest = rest.slice(0, qi); }
    rest = rest.replace(/^\/\//, "");
    if (scheme === "solana" && /^https?:/i.test(rest)) return { kind: "unsupported", reason: "This is a Solana Pay checkout link. Open it in the dApp browser instead." };
    var params = {};
    q.split("&").forEach(function (kv) { if (!kv) return; var p = kv.split("="); try { params[decodeURIComponent(p[0]).toLowerCase()] = decodeURIComponent((p[1] || "").replace(/\+/g, " ")); } catch (e) {} });
    var address = rest, amount = null;
    if (scheme === "ethereum") {
      address = rest.replace(/^pay-/, "").split("@")[0].split("/")[0];
      if (/\/transfer$/.test(rest.split("?")[0]) || params.address) {
        return { kind: "unsupported", reason: "This QR asks for a token transfer. Pick the token in Send, then scan or paste the address." };
      }
    } else if (params.amount && /^\d+(\.\d+)?$/.test(params.amount) && scheme !== "xrp" && scheme !== "ripple") {
      amount = params.amount; // BIP-21 and Solana Pay: amount in whole coins
    }
    if (scheme === "solana" && params["spl-token"]) amount = null; // token amount, not SOL
    return { kind: "address", address: address, amount: amount, scheme: scheme, label: params.label || params.message || "" };
  }
  globalThis.__spParsePayment = parsePayment;

  function setField(el, v) {
    var proto = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
    proto && proto.set ? proto.set.call(el, v) : (el.value = v);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function enhanceSend() {
    var paste = document.getElementById("topaste"), to = document.getElementById("to");
    if (!paste || !to || document.getElementById("sp-toscan")) return;
    var b = document.createElement("button");
    b.type = "button"; b.id = "sp-toscan"; b.className = "mini paste sp-scanbtn";
    b.setAttribute("aria-label", "Scan a QR code"); b.textContent = "Scan";
    paste.parentNode.insertBefore(b, paste.nextSibling);
    b.onclick = function () {
      scan({ title: "Scan address" }).then(function (val) {
        if (!val) return;
        var r = parsePayment(val);
        if (r.kind === "wc") { openWalletConnect(r.uri); return; }
        if (r.kind === "unsupported") { toast(r.reason); return; }
        setField(to, r.address);
        var amt = document.getElementById("amt");
        if (r.amount && amt && !amt.value) setField(amt, r.amount);
        toast(r.amount ? "Address and amount filled in. Check both before sending." : "Address filled in. Check it before sending.");
        to.focus({ preventScroll: true });
      }, function (e) { toast(e.message || String(e)); });
    };
  }

  /* ---------------------------------------------------------- 3. WalletConnect */
  function wcConfigured() {
    var WC = globalThis.__StarportWalletConnect;
    if (!WC) return Promise.resolve(false);
    if (WC.client) return Promise.resolve(true);
    if ((globalThis.__STARPORT_WC_PROJECT_ID__ || "").trim()) return Promise.resolve(true);
    return sget("starport_wc_project_id").then(function (r) { return !!(r && r.starport_wc_project_id); });
  }
  function openWalletConnect(uri) {
    var WC = globalThis.__StarportWalletConnect;
    if (!WC) { toast("WalletConnect isn't available in this build."); return; }
    WC.openUI();
    if (uri) {
      Promise.resolve(WC.client ? null : WC.init && (globalThis.__STARPORT_WC_PROJECT_ID__ || "").trim() ? WC.init(globalThis.__STARPORT_WC_PROJECT_ID__.trim()) : null)
        .then(function () { return WC.pair(uri); })
        .then(function () { toast("Paired. Waiting for the dApp's connection request."); }, function (e) { toast(e.message || String(e)); });
    }
  }
  globalThis.__spOpenWalletConnect = openWalletConnect;
  var WC_ICON = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5.5 9.5c3.6-3.5 9.4-3.5 13 0"/><path d="M8 12.2c2.2-2.1 5.8-2.1 8 0"/><path d="M3 12.5l3 3 3-3M15 12.5l3 3 3-3"/></svg>';
  function enhanceHomeHeader() {
    var browserBtn = document.getElementById("open-browser");
    if (!browserBtn || document.getElementById("sp-wc")) return;
    wcConfigured().then(function (ok) {
      if (!ok || document.getElementById("sp-wc") || !browserBtn.isConnected) return;
      var b = document.createElement("button");
      b.id = "sp-wc"; b.type = "button"; b.className = "acctpill icon-button";
      b.setAttribute("aria-label", "Connect a dApp with WalletConnect"); b.title = "WalletConnect";
      b.innerHTML = WC_ICON;
      b.onclick = function () { openWalletConnect(); };
      browserBtn.parentNode.insertBefore(b, browserBtn.nextSibling);
    });
  }

  /* --------------------------------------------------------- 4. Pull to refresh */
  var ptr = null;
  function scrollParent(el) {
    for (var n = el; n && n !== document.body; n = n.parentElement) {
      var cs = getComputedStyle(n);
      if (/(auto|scroll)/.test(cs.overflowY) && n.scrollHeight > n.clientHeight) return n;
    }
    return document.scrollingElement || document.documentElement;
  }
  function blockingOverlay() {
    return document.querySelector(".sp-scan, #starport-wc-sheet[style*='flex'], dialog[open], .sp-sheet, [aria-modal='true']");
  }
  function initPullToRefresh() {
    var ind = document.createElement("div");
    ind.className = "sp-ptr"; ind.setAttribute("aria-hidden", "true");
    ind.innerHTML = '<span class="sp-ptr-spin"></span><span class="sp-ptr-txt">Pull to refresh</span>';
    document.body.appendChild(ind);
    var startY = 0, dist = 0, active = false, sc = null, TH = 72;
    document.addEventListener("touchstart", function (e) {
      var rows = document.getElementById("rows"), btn = document.getElementById("refresh");
      if (!rows || !btn || btn.disabled || blockingOverlay() || e.touches.length !== 1) { active = false; return; }
      sc = scrollParent(rows);
      if ((sc.scrollTop || 0) > 0 || window.scrollY > 0) { active = false; return; }
      startY = e.touches[0].clientY; dist = 0; active = true;
    }, { passive: true });
    document.addEventListener("touchmove", function (e) {
      if (!active) return;
      dist = e.touches[0].clientY - startY;
      if (dist <= 0) { ind.style.transform = ""; ind.classList.remove("show"); return; }
      var d = Math.min(dist * 0.5, 90);
      ind.classList.add("show");
      ind.style.transform = "translate(-50%," + (d - 40) + "px)";
      ind.querySelector(".sp-ptr-txt").textContent = dist > TH * 2 ? "Release to refresh" : "Pull to refresh";
    }, { passive: true });
    document.addEventListener("touchend", function () {
      if (!active) return; active = false;
      var btn = document.getElementById("refresh");
      if (dist > TH * 2 && btn && !btn.disabled) {
        ind.classList.add("busy"); ind.querySelector(".sp-ptr-txt").textContent = "Refreshing…";
        ind.style.transform = "translate(-50%,20px)";
        try { navigator.vibrate && navigator.vibrate(8); } catch (e) {}
        btn.click();
        var t0 = Date.now(), poll = setInterval(function () {
          var b = document.getElementById("refresh");
          if (!b || (!b.disabled && Date.now() - t0 > 600) || Date.now() - t0 > 20000) {
            clearInterval(poll); ind.classList.remove("busy", "show"); ind.style.transform = "";
          }
        }, 200);
      } else { ind.classList.remove("show"); ind.style.transform = ""; }
    }, { passive: true });
  }

  /* --------------------------------------------------- 5. Empty-state buttons */
  document.addEventListener("click", function (e) {
    var t = e.target && e.target.closest && e.target.closest("[data-sp-click]");
    if (!t) return;
    var target = document.getElementById(t.getAttribute("data-sp-click"));
    if (target) { e.preventDefault(); target.click(); }
  });

  /* ----------------------------------------- 6. Passphrase standard move prompt */
  var CHAIN_LABEL = { x1: "X1", solana: "Solana", evm: "Ethereum & EVM networks", bitcoin: "Bitcoin", bitcoinTaproot: "Bitcoin (taproot, ordinals)",
    litecoin: "Litecoin", dogecoin: "Dogecoin", xrp: "XRP", sui: "Sui", tron: "Tron", aptos: "Aptos", cardano: "Cardano" };
  function short(a) { a = String(a || ""); return a.length > 22 ? a.slice(0, 10) + "…" + a.slice(-8) : a; }
  function copy(text) {
    var done = function () { toast("Copied"); };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, function () { fallbackCopy(text); done(); });
    else { fallbackCopy(text); done(); }
  }
  function fallbackCopy(text) { var ta = document.createElement("textarea"); ta.value = text; document.body.appendChild(ta); ta.select(); try { document.execCommand("copy"); } catch (e) {} ta.remove(); }

  function lockAndReload() {
    try { chrome.runtime.sendMessage({ type: "LOCK" }, function () { location.reload(); }); } catch (e) { location.reload(); }
    setTimeout(function () { location.reload(); }, 1500);
  }

  function openMoveSheet(mv) {
    var old = document.querySelector(".sp-sheet"); old && old.remove();
    var keys = Object.keys(CHAIN_LABEL).filter(function (k) { return mv.standard && mv.standard[k]; });
    var rows = keys.map(function (k) {
      var cur = (mv.legacy || {})[k] || "", std = mv.standard[k];
      return '<div class="sp-mv-row"><div class="sp-mv-chain">' + esc(CHAIN_LABEL[k]) + "</div>" +
        '<div class="sp-mv-line"><span class="sp-mv-tag">Now</span><code>' + esc(short(cur)) + "</code></div>" +
        '<div class="sp-mv-line"><span class="sp-mv-tag std">Standard</span><code>' + esc(short(std)) + '</code><button type="button" class="sp-mv-copy" data-addr="' + esc(std) + '" aria-label="Copy standard ' + esc(CHAIN_LABEL[k]) + ' address">Copy</button></div></div>';
    }).join("");
    var sheet = document.createElement("div");
    sheet.className = "sp-sheet"; sheet.setAttribute("role", "dialog"); sheet.setAttribute("aria-modal", "true"); sheet.setAttribute("aria-labelledby", "sp-mv-title");
    sheet.innerHTML =
      '<div class="sp-sheet-card">' +
      '<h2 id="sp-mv-title">Move to the standard wallet</h2>' +
      '<p>Your passphrase has accented or non-Latin characters. Older Starport versions turned it into a wallet that other BIP-39 wallets (Ledger, Trezor, MetaMask, Phantom) don’t open from the same words and passphrase.</p>' +
      '<p>Starport keeps opening your current wallet, so nothing is missing. To make your recovery phrase work everywhere, send your funds from each network to its standard address below, then switch.</p>' +
      '<div class="sp-mv-list">' + rows + "</div>" +
      '<p class="sp-mv-note">Send a small amount first and check it arrives. Leave enough on each network for its fee. Ordinals and NFTs need their own transfer.</p>' +
      '<div class="sp-sheet-actions">' +
      '<button type="button" class="sp-btn ghost" id="sp-mv-later">Remind me later</button>' +
      '<button type="button" class="sp-btn primary" id="sp-mv-switch">I’ve moved my funds</button>' +
      "</div></div>";
    document.body.appendChild(sheet);
    sheet.querySelectorAll(".sp-mv-copy").forEach(function (b) { b.onclick = function () { copy(b.getAttribute("data-addr")); }; });
    sheet.querySelector("#sp-mv-later").onclick = function () {
      mv.snoozeUntil = Date.now() + 3 * 864e5; sset({ starport_pp_move: mv }); sheet.remove(); renderMoveBanner();
    };
    sheet.querySelector("#sp-mv-switch").onclick = function () {
      var c = sheet.querySelector(".sp-sheet-card");
      c.innerHTML = '<h2 id="sp-mv-title">Switch to the standard wallet?</h2>' +
        "<p>Starport will lock. When you unlock with the same password, it opens the standard wallet, the same one Ledger, Trezor and other BIP-39 wallets open from your words and passphrase.</p>" +
        "<p>Anything still in the old wallet stays there. Come back here to open it again.</p>" +
        '<div class="sp-sheet-actions"><button type="button" class="sp-btn ghost" id="sp-mv-no">Not yet</button><button type="button" class="sp-btn primary" id="sp-mv-yes">Switch and lock</button></div>';
      c.querySelector("#sp-mv-no").onclick = function () { sheet.remove(); };
      c.querySelector("#sp-mv-yes").onclick = function () {
        mv.needed = false; mv.switched = true; mv.switchedAt = Date.now();
        sset({ starport_pp_norm: "nfkd", starport_pp_move: mv }).then(lockAndReload);
      };
    };
    var first = sheet.querySelector("button"); first && first.focus({ preventScroll: true });
  }

  function openSwitchBackSheet(mv) {
    var sheet = document.createElement("div");
    sheet.className = "sp-sheet"; sheet.setAttribute("role", "dialog"); sheet.setAttribute("aria-modal", "true");
    sheet.innerHTML = '<div class="sp-sheet-card"><h2>Open the old wallet again?</h2>' +
      "<p>Starport will lock. When you unlock, it opens the wallet older versions made from your accented passphrase, so you can move anything left there.</p>" +
      '<div class="sp-sheet-actions"><button type="button" class="sp-btn ghost" id="sp-sb-no">Cancel</button><button type="button" class="sp-btn primary" id="sp-sb-yes">Open old wallet</button></div></div>';
    document.body.appendChild(sheet);
    sheet.querySelector("#sp-sb-no").onclick = function () { sheet.remove(); };
    sheet.querySelector("#sp-sb-yes").onclick = function () {
      mv.switched = false; mv.snoozeUntil = 0;
      sset({ starport_pp_norm: "legacy", starport_pp_move: mv }).then(lockAndReload);
    };
  }

  function renderMoveBanner() {
    var home = document.querySelector(".acctbar");
    var existing = document.getElementById("sp-mv-banner");
    if (!home) { existing && existing.remove(); return; }
    sget(["starport_pp_move", "starport_pp_norm"]).then(function (g) {
      var mv = g.starport_pp_move;
      var show = mv && mv.needed && g.starport_pp_norm !== "nfkd" && !(mv.snoozeUntil > Date.now());
      var b = document.getElementById("sp-mv-banner");
      if (!show) { b && b.remove(); return; }
      if (b) return;
      b = document.createElement("button");
      b.type = "button"; b.id = "sp-mv-banner"; b.className = "sp-banner warn";
      b.innerHTML = "<strong>Action needed on your passphrase</strong><span>Other wallets open a different wallet from it. Tap to move your funds.</span>";
      b.onclick = function () { openMoveSheet(mv); };
      var bar = document.querySelector(".acctbar");
      bar && bar.parentNode && bar.parentNode.insertBefore(b, bar.nextSibling);
    });
  }
  // Settings has no slot for this yet: expose for a future Settings row and for support.
  globalThis.__spPassphraseStandard = {
    open: function () { sget("starport_pp_move").then(function (g) { g.starport_pp_move && openMoveSheet(g.starport_pp_move); }); },
    openOld: function () { sget("starport_pp_move").then(function (g) { g.starport_pp_move && openSwitchBackSheet(g.starport_pp_move); }); }
  };
  function renderSwitchedNote() {
    var bar = document.querySelector(".acctbar");
    if (!bar || document.getElementById("sp-mv-done")) return;
    sget(["starport_pp_move", "starport_pp_norm"]).then(function (g) {
      var mv = g.starport_pp_move;
      if (!mv || !mv.switched || g.starport_pp_norm !== "nfkd" || document.getElementById("sp-mv-done")) return;
      if (Date.now() - (mv.switchedAt || 0) > 30 * 864e5) return;
      var n = document.createElement("div");
      n.id = "sp-mv-done"; n.className = "sp-banner ok";
      n.innerHTML = '<strong>You’re on the standard wallet</strong><span>Left something behind? <a href="#" id="sp-mv-old">Open the old wallet</a></span>';
      n.querySelector("#sp-mv-old").onclick = function (e) { e.preventDefault(); openSwitchBackSheet(mv); };
      var b = document.querySelector(".acctbar"); b && b.parentNode.insertBefore(n, b.nextSibling);
    });
  }

  /* ------------------------------------------------------------------ wiring */
  var scheduled = false;
  function onDom() {
    if (scheduled) return; scheduled = true;
    requestAnimationFrame(function () {
      scheduled = false;
      if (!EXT) { enhanceSend(); enhanceHomeHeader(); }
      if (document.querySelector(".acctbar") && !document.getElementById("sp-mv-banner")) renderMoveBanner();
      renderSwitchedNote();
    });
  }
  function boot() {
    new MutationObserver(onDom).observe(document.body, { childList: true, subtree: true });
    if (!EXT) initPullToRefresh();
    onDom();
    window.addEventListener("starport:pp-move", function () { var b = document.getElementById("sp-mv-banner"); b && b.remove(); renderMoveBanner(); });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot); else boot();
})();
