/* dapp-browser.js — wallet side of the Starport in-app dApp browser (0.3.0).
 *
 * The browser is a set of native WebView tabs laid over the wallet. This file
 * runs in the WALLET WebView (index.html) and does four jobs:
 *
 *   1. Builds the script the native side injects into every site at document
 *      start: a small relay (below) + the wallet's own inpage.js provider, the
 *      same provider the Chrome extension injects (EVM, Solana, X1, XRP,
 *      Cardano, EIP-6963, Wallet Standard).
 *   2. Routes each site request into background.js through
 *      chrome.__starport.sendProviderRequest — the same path WalletConnect uses,
 *      so the existing permission, approval and signing pipeline decides
 *      everything. Nothing here holds, derives or touches a key.
 *   3. Hides the browser while the wallet's approval sheet is open and brings
 *      it back afterwards, so approvals are the wallet's own audited UI.
 *   4. Mounts the "Browser" button, the launcher sheet, and the row of
 *      open-tab chips that takes the user back to any tab in one tap.
 *
 * Trust: the `origin` attached to a request comes from the native layer
 * (WebView main-frame origin), never from the page. Only the tab on screen can
 * reach the wallet; the native side holds background tabs' requests.
 */
(function () {
  'use strict';

  if (globalThis.__StarportBrowser) return;
  try { if (globalThis.top && globalThis.top !== globalThis) return; } catch (e) { return; }

  var TAB_BASE = 7000;                     // background.js tab id = TAB_BASE + native tab id
  var PORT_NAME = 'starport-provider';     // must match background.js
  var RECENTS_KEY = 'starport_browser_recents';   // base key; per-wallet suffix appended
  var MAX_RECENTS = 6;
  var GRANTS_KEY = 'starport_origin_grants';
  var CHAIN_STATE_KEY = 'starport_chain_state';
  var ACTIVE_ACCOUNT_KEY = 'starport_active_account';
  var ACCOUNTS_KEY = 'starport_accounts';
  var CHAINS = ['evm', 'solana', 'cardano', 'xrp'];
  // Curated sites, organised into intent sections. Hosts only — every entry
  // opens https://. `chain` is the tag shown on the card and matched by search.
  var SECTIONS = [
    { title: 'Swap', items: [
      { name: 'Uniswap', host: 'app.uniswap.org', chain: 'EVM' },
      { name: 'Jupiter', host: 'jup.ag', chain: 'Solana' },
      { name: 'Raydium', host: 'raydium.io', chain: 'Solana' }
    ]},
    { title: 'More DeFi', items: [
      { name: 'Aerodrome', host: 'aerodrome.finance', chain: 'Base' },
      { name: 'xDEX', host: 'app.xdex.xyz', chain: 'X1' }
    ]},
    { title: 'NFTs', items: [
      { name: 'OpenSea', host: 'opensea.io', chain: 'EVM' },
      { name: 'Magic Eden', host: 'magiceden.io', chain: 'Solana' }
    ]},
    { title: 'Bridge', items: [
      { name: 'Portal Bridge', host: 'portalbridge.com', chain: 'Solana' },
      { name: 'Jumper', host: 'jumper.exchange', chain: 'EVM' }
    ]},
    { title: 'X1', items: [
      { name: 'SCR1B', host: 'scr1b.xyz', chain: 'X1' },
      { name: 'X1 Explorer', host: 'explorer.x1.xyz', chain: 'X1' }
    ]}
  ];
  var KNOWN_HOSTS = {};   // host -> chain tag (quick lookup + recents tagging)
  SECTIONS.forEach(function (sec) {
    sec.items.forEach(function (it) { KNOWN_HOSTS[it.host] = it.chain; });
  });
  function isKnownHost(host) { return Object.prototype.hasOwnProperty.call(KNOWN_HOSTS, host); }
  function chainTagFor(host) { return KNOWN_HOSTS[host] || ''; }
  // Local brand marks for the curated set (nominative use — the icon only
  // identifies the destination). Unknown sites keep a neutral letter tile.
  var ICONS = {
    'app.uniswap.org': 'assets/dapp-icons/uniswap.png',
    'jup.ag': 'assets/dapp-icons/jupiter.png',
    'raydium.io': 'assets/dapp-icons/raydium.png',
    'aerodrome.finance': 'assets/dapp-icons/aerodrome.png',
    'opensea.io': 'assets/dapp-icons/opensea.png',
    'magiceden.io': 'assets/dapp-icons/magiceden.png',
    'app.xdex.xyz': 'assets/dapp-icons/xdex.png',
    'scr1b.xyz': 'assets/dapp-icons/scr1b.svg',
    'explorer.x1.xyz': 'assets/dapp-icons/x1explorer.png',
    'portalbridge.com': 'assets/dapp-icons/portal.png',
    'jumper.exchange': 'assets/dapp-icons/jumper.png'
  };
  function iconFor(host) { return ICONS[host] || ''; }
  // Inline globe glyph for the address field (stroke inherits text colour).
  var GLOBE_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3c2.6 2.7 2.6 15.3 0 18M12 3c-2.6 2.7-2.6 15.3 0 18"/></svg>';

  // tabs: [{ id, url, origin }] exactly as the native side reports them.
  var state = { open: false, visible: false, activeId: 0, tabs: [], hiddenForApproval: false };

  var registeredPlugin = null;
  function plugin() {
    try {
      var C = globalThis.Capacitor;
      if (!C) return null;
      if (C.Plugins && C.Plugins.DappBrowser) return C.Plugins.DappBrowser;
      // iOS registers the browser as an app-local plugin; reach it through
      // registerPlugin when it is not pre-listed in Capacitor.Plugins.
      if (!registeredPlugin && typeof C.isPluginAvailable === 'function' && C.isPluginAvailable('DappBrowser') &&
          typeof C.registerPlugin === 'function') {
        registeredPlugin = C.registerPlugin('DappBrowser');
      }
      return registeredPlugin;
    } catch (e) { return null; }
  }
  function isIOS() {
    try {
      var C = globalThis.Capacitor;
      if (C && typeof C.getPlatform === 'function') return C.getPlatform() === 'ios';
    } catch (e) {}
    return /iPhone|iPad|iPod/.test(navigator.userAgent || '');
  }

  // ------------------------------------------------------------ page relay
  // Runs INSIDE each site (serialised with toString — keep it self-contained,
  // ES5, no closures over this file). It is the mobile stand-in for the
  // extension's content script: inpage.js <-> window.postMessage <-> native.
  function relay() {
    if (window.__starportRelay) return;
    try { if (window.top !== window) return; } catch (e) { return; }   // main frame only
    if (location.protocol !== 'https:') return;
    var native = window.StarportNative;                                 // addWebMessageListener object
    if (!native || typeof native.postMessage !== 'function') return;
    try { Object.defineProperty(window, '__starportRelay', { value: true }); } catch (e) { return; }
    var origin = location.origin;

    native.onmessage = function (ev) {
      var m;
      try { m = JSON.parse(ev.data); } catch (e) { return; }
      if (!m || typeof m !== 'object') return;
      m.target = 'starport-inpage';
      window.postMessage(m, origin);
    };

    window.addEventListener('message', function (ev) {
      if (ev.source !== window) return;
      var d = ev.data;
      if (!d || d.target !== 'starport-content' || typeof d.id !== 'string') return;
      var out;
      try {
        out = JSON.stringify({ id: d.id, chain: d.chain, method: d.method, params: d.params });
      } catch (e) {
        window.postMessage({ target: 'starport-inpage', id: d.id,
          error: { code: -32602, message: 'This request could not be sent to the wallet.' } }, origin);
        return;
      }
      native.postMessage(out);
    });

    native.postMessage('starport:hello');
  }

  var scriptPromise = null;
  function providerScript() {
    if (!scriptPromise) {
      scriptPromise = fetch(chrome.runtime.getURL('inpage.js'))
        .then(function (r) { if (!r.ok) throw new Error('inpage.js missing from the app bundle'); return r.text(); })
        .then(function (src) {
          // The provider is only installed where the relay is live (top frame,
          // https, bridge present) — never in sub-frames.
          return '(' + relay.toString() + ')();\n' +
                 ';(function(){ if (!window.__starportRelay) return;\n' + src + '\n})();';
        })
        .catch(function (e) { scriptPromise = null; throw e; });
    }
    return scriptPromise;
  }

  // ------------------------------------------------------------------ urls
  function normalizeUrl(input) {
    var s = String(input == null ? '' : input).trim();
    if (!s) throw new Error('Enter a site address.');
    if (/\s/.test(s)) throw new Error('That is not a site address.');
    if (/^http:\/\//i.test(s)) s = 'https://' + s.slice(7);
    else if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = 'https://' + s;
    var u;
    try { u = new URL(s); } catch (e) { throw new Error('That is not a site address.'); }
    if (u.protocol !== 'https:') throw new Error('Only https:// sites can be opened.');
    if (u.username || u.password) throw new Error('Addresses with a user name in them are blocked.');
    if (!u.hostname || u.hostname.indexOf('.') < 0) throw new Error('That is not a site address.');
    return u.href;
  }
  function hostOf(url) { try { return new URL(url).host; } catch (e) { return ''; } }

  // ----------------------------------------------------------- wallet state
  // background.js is the authority on whether the wallet is locked; when it
  // refuses for that reason, say so where the user is looking (the browser).
  var lastLockedNotice = 0;
  function noticeIfLocked(resp) {
    var err = resp && resp.error;
    if (!err || !/\b(locked|unlock)\b/i.test(String(err.message || ''))) return;
    if (Date.now() - lastLockedNotice < 4000) return;
    lastLockedNotice = Date.now();
    toast('Starport is locked. Tap Wallet, unlock, then try again on the site.');
  }
  function toast(text) {
    var p = plugin();
    if (p && p.toast) { try { p.toast({ text: String(text) }); } catch (e) {} }
  }

  // ------------------------------------------------------ connection chip
  // Whether the site on screen can see the wallet, and on which network.
  // Name of the account that sites see (the wallet's active account).
  async function activeAccountName() {
    try {
      var got = await chrome.storage.local.get([ACTIVE_ACCOUNT_KEY, ACCOUNTS_KEY]);
      var list = got[ACCOUNTS_KEY] || [];
      var id = got[ACTIVE_ACCOUNT_KEY];
      var a = list.filter(function (x) { return x && x.id === id; })[0] || list[0];
      return a && a.name ? String(a.name) : 'Main';
    } catch (e) { return ''; }
  }
  async function connectionLabel() {
    var name = await activeAccountName();
    var base = await siteConnectionLabel();
    if (!name) return base;
    return name + (isIOS() ? ' \u25BE' : '') + ' \u00B7 ' + base;
  }
  async function siteConnectionLabel() {
    var t = activeTab();
    var origin = t && t.origin;
    if (!origin) return 'Not connected';
    try {
      var grants = (await chrome.storage.local.get(GRANTS_KEY))[GRANTS_KEY] || {};
      var g = grants[origin];
      if (!g) return 'Not connected';
      var chains = [];
      if (g.solana) {
        var cs = (await chrome.storage.local.get(CHAIN_STATE_KEY))[CHAIN_STATE_KEY] || {};
        chains.push(cs.solanaNetwork === 'x1' ? 'X1' : 'Solana');
      }
      if (g.evm) chains.push('EVM');
      if (!chains.length) return 'Not connected';
      return 'Connected \u00B7 ' + chains.join(' \u00B7 ');
    } catch (e) { return 'Not connected'; }
  }
  function pushConnection() {
    connectionLabel().then(function (label) {
      var p = plugin();
      if (p && p.setConnection) { try { p.setConnection({ text: label }); } catch (e) {} }
    });
  }
  // Tell the native toolbar which hosts are curated, so the address bar can
  // apply the same unknown-site warning the launcher does.
  function pushKnownHosts() {
    var p = plugin();
    if (!p || !p.setKnownHosts) return;
    try { p.setKnownHosts({ hosts: Object.keys(KNOWN_HOSTS) }); } catch (e) {}
  }

  // ------------------------------------------------------- provider events
  // background.js pushes accountsChanged / chainChanged over a runtime Port
  // that content scripts open. The mobile shim has no Ports, so hand
  // background a minimal one for the browser tab and forward what it posts.
  function evt() {
    var fns = [];
    return {
      addListener: function (fn) { if (fn && fns.indexOf(fn) < 0) fns.push(fn); },
      removeListener: function (fn) { var i = fns.indexOf(fn); if (i >= 0) fns.splice(i, 1); },
      hasListener: function (fn) { return fns.indexOf(fn) >= 0; },
      fire: function (a) { fns.slice().forEach(function (fn) { try { fn(a); } catch (e) { console.error('[starport-browser] port listener', e); } }); }
    };
  }
  var ports = {};                          // native tab id -> { port, origin }
  function makePort(tabId) {
    var onConnect = chrome.runtime && chrome.runtime.onConnect;
    if (!onConnect || typeof onConnect._fire !== 'function') return null;
    var entry = { port: null, origin: '' };
    entry.port = {
      name: PORT_NAME,
      sender: { id: chrome.runtime.id, tab: { id: TAB_BASE + tabId, windowId: 1 }, frameId: 0 },
      onMessage: evt(),
      onDisconnect: evt(),
      postMessage: function (m) {
        if (!m || m.type !== 'PROVIDER_EVENT' || !entry.origin || ports[tabId] !== entry) return;
        var payload;
        try { payload = JSON.stringify({ chain: m.chain, event: m.event, data: m.data }); } catch (e) { return; }
        var pl = plugin();
        if (pl && pl.emit) { try { pl.emit({ tabId: tabId, origin: entry.origin, payload: payload }); } catch (e) {} }
      },
      disconnect: function () {}
    };
    ports[tabId] = entry;
    onConnect._fire(entry.port);
    return entry;
  }
  // Keep one Port per open tab, registered to that tab's current origin.
  function syncPorts() {
    var seen = {};
    state.tabs.forEach(function (t) {
      seen[t.id] = true;
      if (!t.origin) return;
      var entry = ports[t.id] || makePort(t.id);
      if (!entry || entry.origin === t.origin) return;
      entry.origin = t.origin;
      entry.port.onMessage.fire({ type: 'register', origin: t.origin });
      rememberRecent(t.origin);
    });
    Object.keys(ports).forEach(function (id) {
      if (seen[id]) return;
      var entry = ports[id];
      delete ports[id];
      entry.port.onDisconnect.fire(entry.port);
    });
  }

  // --------------------------------------------------------------- requests
  function rpcError(code, message) { var e = new Error(message); e.code = code; return e; }

  async function onRpc(e) {
    var rid = String((e && e.rid) || '');
    var id = null;
    var out;
    try {
      var origin = String((e && e.origin) || '');
      var tabId = Number(e && e.tabId);
      if (!(tabId > 0) || tabId !== Math.floor(tabId)) throw rpcError(4100, 'unauthorized');
      var req = JSON.parse(String(e.payload));
      if (req && typeof req.id === 'string' && req.id.length <= 64) id = req.id;
      if (id === null) throw rpcError(-32600, 'Invalid wallet request.');
      if (!/^https:\/\/[^/]+$/.test(origin)) throw rpcError(4100, 'unauthorized');
      if (CHAINS.indexOf(req.chain) < 0 || typeof req.method !== 'string' || !req.method || req.method.length > 128) {
        throw rpcError(-32602, 'Invalid wallet request.');
      }
      var send = chrome.__starport && chrome.__starport.sendProviderRequest;
      if (typeof send !== 'function') throw rpcError(-32603, 'The wallet bridge is unavailable.');
      var resp = await send({
        url: String((e && e.url) || '') || origin + '/',
        origin: origin,
        tabId: TAB_BASE + tabId,
        chain: req.chain,
        method: req.method,
        params: req.params
      });
      out = (resp && typeof resp === 'object') ? resp
        : { error: { code: -32603, message: 'The wallet did not answer this request.' } };
      noticeIfLocked(out);
    } catch (err) {
      out = { error: { code: typeof err.code === 'number' ? err.code : -32603, message: String((err && err.message) || err) } };
    }
    var payload = '{}';
    if (id !== null) {
      try {
        payload = JSON.stringify(out.error ? { id: id, error: out.error } : { id: id, result: out.result });
      } catch (e2) {
        payload = JSON.stringify({ id: id, error: { code: -32603, message: 'The wallet response could not be delivered.' } });
      }
    }
    // Always answer natively, even with '{}', so the pending slot is released.
    var p = plugin();
    if (p && rid) { try { await p.respond({ rid: rid, payload: payload }); } catch (e3) {} }
  }

  function onState(e) {
    var tabs = [];
    (Array.isArray(e && e.tabs) ? e.tabs : []).forEach(function (t) {
      var id = Number(t && t.id);
      if (id > 0) tabs.push({ id: id, url: String(t.url || ''), origin: String(t.origin || '') });
    });
    state.tabs = tabs;
    state.open = !!(e && e.open) && tabs.length > 0;
    state.visible = state.open && !!e.visible;
    state.activeId = state.open ? Number(e.activeId) || 0 : 0;
    if (state.visible || !state.open) state.hiddenForApproval = false;
    syncPorts();
    refreshUi();
    pushConnection();
  }
  function activeTab() {
    for (var i = 0; i < state.tabs.length; i++) if (state.tabs[i].id === state.activeId) return state.tabs[i];
    return state.tabs[0] || null;
  }
  function tabLabel(t) { return hostOf(t.url || t.origin) || 'New tab'; }

  // ------------------------------------------------- approval sheet handoff
  // background.js opens approval.html through chrome.windows.create, which the
  // shim mounts as an overlay in THIS WebView — underneath the native browser.
  // Step the browser aside while an approval is up, then restore it.
  function hookApprovalWindows() {
    var w = globalThis.chrome && chrome.windows;
    if (!w || typeof w.create !== 'function' || w.__starportBrowserHooked) return;
    w.__starportBrowserHooked = true;
    var create = w.create;
    w.create = function () {
      if (state.open && state.visible) {
        state.hiddenForApproval = true;
        var p = plugin();
        if (p) { try { p.hide(); } catch (e) {} }
      }
      return create.apply(this, arguments);
    };
    if (w.onRemoved && w.onRemoved.addListener) {
      w.onRemoved.addListener(function () {
        if (!state.hiddenForApproval) return;
        Promise.resolve(w.getAll ? w.getAll() : []).then(function (all) {
          if (all && all.length) return;          // another approval is still up
          if (!state.hiddenForApproval || !state.open) return;
          state.hiddenForApproval = false;
          var p = plugin();
          if (p) { try { p.show(); } catch (e) {} }
        });
      });
    }
  }

  // ------------------------------------------------------------- public api
  // Opens the site in a new tab and shows the browser.
  async function open(input) {
    var url = normalizeUrl(input);
    var host = hostOf(url);
    var p = plugin();
    if (!p) return openExternally(url, host);
    // Unknown domains get one plain, calm line before they load — nothing
    // scary for the sites Starport already knows.
    if (!isKnownHost(host)) {
      var proceed = await confirmUnknownHost(host);
      if (!proceed) return { opened: false, cancelled: true };
    }
    var script = await providerScript();
    var res = await p.open({ url: url, script: script });
    var typed = sheet && sheet.querySelector('#sbr-url');
    if (typed) typed.value = '';
    closeSheet();
    if (res && res.bridge === false && !isIOS()) {
      toast('Update "Android System WebView" in the Play Store to connect Starport to sites.');
    }
    return res;
  }
  // Fallback for a build without the native browser: the site opens in the
  // phone's own browser rather than dead-ending with an error.
  function openExternally(url, host) {
    var where = isIOS() ? 'Safari' : 'your phone\u2019s browser';
    return confirmPlain(host + ' will open in ' + where + '. This build has no in-app browser, so Starport can\u2019t connect to the site there.', 'Open')
      .then(function (ok) {
        if (!ok) return { opened: false, cancelled: true };
        var w = null;
        try { w = globalThis.open(url, '_blank', 'noopener'); } catch (e) {}
        if (!w) { try { globalThis.location.assign(url); } catch (e2) {} }
        closeSheet();
        return { opened: true, external: true };
      });
  }
  // Back to an open tab (the active one when no id is given).
  async function resume(tabId) {
    var p = plugin();
    if (!p || !state.open) return;
    closeSheet();
    if (tabId) await p.selectTab({ tabId: tabId });
    else await p.show();
  }
  async function closeTab(tabId) {
    var p = plugin();
    if (p && tabId) { try { await p.closeTab({ tabId: tabId }); } catch (e) {} }
  }
  async function close() {
    var p = plugin();
    if (p) { try { await p.close(); } catch (e) {} }
    onState({ open: false, visible: false, tabs: [] });
  }

  // ---------------------------------------------------------------- recents
  // Per-wallet recents, keyed by the active account so switching accounts keeps
  // each wallet's history separate. Stored directly in localStorage.
  async function recentsKey() {
    try {
      var id = (await chrome.storage.local.get('starport_active_account'))['starport_active_account'];
      if (id) return RECENTS_KEY + ':' + id;
    } catch (e) {}
    return RECENTS_KEY;
  }
  async function getRecents() {
    try {
      var list = JSON.parse(localStorage.getItem(await recentsKey()) || '[]');
      return Array.isArray(list) ? list.filter(function (x) { return typeof x === 'string' && /^https:\/\/[^/]+$/.test(x); }) : [];
    } catch (e) { return []; }
  }
  async function rememberRecent(origin) {
    try {
      var key = await recentsKey();
      var list = (await getRecents()).filter(function (x) { return x !== origin; });
      list.unshift(origin);
      localStorage.setItem(key, JSON.stringify(list.slice(0, MAX_RECENTS)));
    } catch (e) {}
  }
  async function removeRecent(origin) {
    try {
      var key = await recentsKey();
      var list = (await getRecents()).filter(function (x) { return x !== origin; });
      localStorage.setItem(key, JSON.stringify(list));
    } catch (e) {}
  }
  async function clearRecents() {
    try { localStorage.removeItem(await recentsKey()); } catch (e) {}
  }

  // --------------------------------------------------------------------- ui
  var fab = null, dock = null, sheet = null;
  function el(tag, attrs, text) {
    var n = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) { n.setAttribute(k, attrs[k]); });
    if (text != null) n.textContent = text;
    return n;
  }
  function elHtml(tag, attrs, html) {
    var n = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) { n.setAttribute(k, attrs[k]); });
    if (html != null) n.innerHTML = html;
    return n;
  }
  function mountUi() {
    // No floating pill: the wallet's top bar has a Browser action. This keeps
    // the launcher sheet + tab plumbing, but skips the overlay that used to sit
    // on top of the balance list. NOTE: the stylesheet below MUST still run —
    // returning early here left the sheet unstyled, and an unstyled fixed sheet
    // became a block at the bottom of the document, which is why pressing
    // Browser scrolled the page to the bottom instead of opening a screen.
    const NO_FAB = true;
    if (fab || !document.body) return;
    injectStyles();
    mountedUi = true;
    mountUiParts(NO_FAB);
  }
  var mountedUi = false, stylesIn = false;
  function injectStyles() {
    if (stylesIn || !document.head) return;
    stylesIn = true;
    var style = document.createElement('style');
    style.id = 'starport-br-style';
    style.textContent = [
      '#starport-br-fab{position:fixed;right:10px;top:calc(92px + env(safe-area-inset-top));z-index:2147483000;',
      'background:rgba(20,27,60,.92);color:#E8EAF6;border:1px solid rgba(140,158,255,.45);border-radius:999px;',
      'padding:8px 12px;font:600 11.5px system-ui;letter-spacing:.02em;opacity:.82;width:auto;margin:0;',
      'box-shadow:0 4px 14px rgba(0,0,0,.35);cursor:pointer;transition:opacity .2s}',
      '#starport-br-dock{position:fixed;left:10px;right:110px;top:calc(92px + env(safe-area-inset-top));z-index:2147483000;',
      'display:none;gap:6px;overflow-x:auto;scrollbar-width:none;-webkit-overflow-scrolling:touch}',
      '#starport-br-dock button:first-child{margin-left:auto}',   // right-aligned, still scrollable when it overflows
      '#starport-br-dock::-webkit-scrollbar{display:none}',
      '#starport-br-dock button{flex:none;width:auto;margin:0;max-width:170px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;',
      'background:rgba(20,27,60,.94);color:#E8EAF6;border:1px solid rgba(140,158,255,.45);border-radius:999px;',
      'padding:8px 12px;font:600 11.5px system-ui;box-shadow:0 4px 14px rgba(0,0,0,.35);cursor:pointer}',
      '#starport-br-dock button.on{background:rgba(61,90,254,.94);border-color:transparent;color:#fff}',
      '#starport-br-dock button:active{transform:scale(.97)}',
      '#starport-br-fab:active{opacity:1;transform:scale(.97)}',
      '#starport-br-sheet{position:fixed;inset:0;z-index:2147483001;background:#0B1026;color:#E8EAF6;display:none;',
      'flex-direction:column;overflow-y:auto;box-sizing:border-box;-webkit-overflow-scrolling:touch;',
      'padding:calc(12px + env(safe-area-inset-top)) 16px calc(16px + env(safe-area-inset-bottom))}',
      '#starport-br-sheet *{box-sizing:border-box}',
      '#starport-br-sheet button{font-family:system-ui;cursor:pointer;border:none;margin:0;padding:0;background:none;color:inherit;width:auto;min-height:0;min-width:0;box-shadow:none}',
      '#starport-br-sheet img{display:block}',
      // header — one compact title row
      '#starport-br-sheet .head{display:flex;align-items:center;justify-content:space-between;min-height:44px;margin-bottom:12px}',
      '#starport-br-sheet .head h2{font:700 20px/1.2 system-ui;margin:0;letter-spacing:-.01em}',
      '#starport-br-sheet .close{flex:none;width:44px;height:44px;margin-right:-12px;border-radius:10px;color:#8C9EFF;',
      'font-size:26px;line-height:1;display:flex;align-items:center;justify-content:center}',
      '#starport-br-sheet .close:active{background:#141B3C}',
      // address field — first-class
      '#starport-br-sheet form.addrwrap{display:block;margin:0;padding:0;background:none}',
      '#starport-br-sheet .addr-box{display:flex;align-items:center;gap:8px;height:48px;background:#141B3C;',
      'border:1px solid #2A3160;border-radius:12px;padding:0 0 0 12px}',
      '#starport-br-sheet .addr-box:focus-within{border-color:#3D5AFE}',
      '#starport-br-sheet .globe{flex:none;width:18px;height:18px;color:#8C9EFF;display:flex;align-items:center;justify-content:center}',
      '#starport-br-sheet .addr-box input{flex:1;min-width:0;height:100%;background:none;border:none;outline:none;color:#E8EAF6;',
      'font:500 15px/1 system-ui;margin:0;padding:0}',
      '#starport-br-sheet .addr-box input::placeholder{color:#5A6592}',
      '#starport-br-sheet .go{flex:none;height:48px;min-width:64px;padding:0 18px;background:#3D5AFE;color:#fff;',
      'border-radius:0 11px 11px 0;font:600 14px/1 system-ui}',
      '#starport-br-sheet .go:active{opacity:.85}',
      '#starport-br-sheet .caption{font-size:11px;line-height:1.4;color:#8C9EFF;margin:8px 2px 0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '#starport-br-sheet .err{color:#FFAB91;font-size:12px;margin:8px 2px 0;word-break:break-word}',
      '#starport-br-sheet .err:empty{display:none}',
      // recents — horizontal chips
      '#starport-br-sheet .recents{display:flex;gap:8px;overflow-x:auto;margin:12px -16px 4px;padding:0 16px;scrollbar-width:none;-webkit-overflow-scrolling:touch}',
      '#starport-br-sheet .recents::-webkit-scrollbar{display:none}',
      '#starport-br-sheet .rchip{flex:none;display:flex;align-items:center;gap:7px;height:44px;padding:0 14px;margin:0;min-width:0;',
      'background:#141B3C;border:1px solid #2A3160;border-radius:999px;color:#E8EAF6;font:500 13px/1 system-ui}',
      '#starport-br-sheet .rchip .chip-dot{width:6px;height:6px;border-radius:50%;background:#3D5AFE;flex:none}',
      '#starport-br-sheet .rchip .chip-host{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:200px}',
      '#starport-br-sheet .rchip:active{background:#1A2350}',
      // sections — compact rows
      '#starport-br-sheet .section{margin-top:16px}',
      '#starport-br-sheet .sbr-acct{margin-top:4px}',
      '#starport-br-sheet .sbr-acct-switch{flex:none;font:600 13px/1 system-ui;color:#8C9EFF;padding:8px 10px;border:1px solid #2A3566;border-radius:999px}',
      '#starport-br-sheet .section-label{font-size:11px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;',
      'color:#8C9EFF;margin:0 2px 8px}',
      '#starport-br-sheet .row{display:flex;align-items:center;gap:12px;width:100%;height:56px;padding:0 2px;',
      'text-align:left;border-radius:10px}',
      '#starport-br-sheet .row:active{background:#141B3C}',
      '#starport-br-sheet .logo{width:32px;height:32px;border-radius:8px;flex:none;object-fit:contain}',
      '#starport-br-sheet .mark{flex:none;width:32px;height:32px;border-radius:8px;background:#141B3C;',
      'border:1px solid #2A3160;color:#C7D0FF;display:flex;align-items:center;justify-content:center;',
      'font:700 14px/1 system-ui;letter-spacing:.02em}',
      '#starport-br-sheet .row-body{flex:1;min-width:0;display:flex;flex-direction:column;gap:3px}',
      '#starport-br-sheet .row-name{font:600 14.5px/1.2 system-ui;color:#E8EAF6;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '#starport-br-sheet .row-meta{display:flex;align-items:center;gap:6px;min-width:0}',
      '#starport-br-sheet .row-host{flex:1;min-width:0;font:400 12px/1.2 ui-monospace,SFMono-Regular,Menlo,monospace;color:#8C9EFF;',
      'overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '#starport-br-sheet .chain{flex:none;font-size:9.5px;font-weight:700;letter-spacing:.05em;color:#8C9EFF;margin:0;',
      'background:rgba(61,90,254,.16);border:1px solid rgba(140,158,255,.35);border-radius:5px;padding:2px 6px;line-height:1.1}',
      // open tabs
      '#starport-br-sheet .tabrow{display:flex;align-items:center;gap:8px}',
      '#starport-br-sheet .tabrow .row{flex:1;min-width:0;background:#141B3C;border:1px solid #2A3160;padding:0 12px;height:56px}',
      '#starport-br-sheet .tabrow .row.on{border-color:#3D5AFE;background:#1A2350}',
      '#starport-br-sheet .tabx{flex:none;width:44px;height:44px;border-radius:10px;background:#141B3C;border:1px solid #2A3160;',
      'color:#8C9EFF;font-size:20px;line-height:1;display:flex;align-items:center;justify-content:center}',
      '#starport-br-sheet .link{background:none;color:#8C9EFF;font:500 13px/1.2 system-ui;padding:12px 2px 0;text-align:left}',
      // go-to row + note
      '#starport-br-sheet .goto{display:flex;align-items:center;gap:10px;width:100%;height:52px;margin-top:12px;padding:0 12px;',
      'background:#1A2350;border:1px solid #3D5AFE;border-radius:12px;text-align:left}',
      '#starport-br-sheet .goto .goto-label{flex:none;font:600 11px/1 system-ui;color:#8C9EFF;text-transform:uppercase;letter-spacing:.06em}',
      '#starport-br-sheet .goto .goto-host{flex:1;min-width:0;font:600 14px/1 ui-monospace,monospace;color:#E8EAF6;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '#starport-br-sheet .note{font-size:12px;line-height:1.5;color:#8C9EFF;margin:16px 2px 0}',
      '#starport-br-risk{position:fixed;inset:0;z-index:2147483002;background:rgba(4,7,18,.7);display:flex;align-items:center;justify-content:center;',
      'padding:24px;box-sizing:border-box}',
      '#starport-br-risk .risk-box{width:100%;max-width:320px;background:#0B1026;border:1px solid #2A3160;border-radius:12px;padding:18px;color:#E8EAF6;box-sizing:border-box}',
      '#starport-br-risk .risk-msg{font:600 14px/1.5 system-ui;margin:0 0 12px}',
      '#starport-br-risk .risk-host{font:500 12px ui-monospace,monospace;color:#8C9EFF;margin:0 0 16px;word-break:break-all}',
      '#starport-br-risk .risk-actions{display:flex;gap:8px}',
      '#starport-br-risk .risk-actions button{flex:1;font:600 13px system-ui;border:none;border-radius:8px;padding:11px;cursor:pointer}',
      '#starport-br-risk .primary{background:#3D5AFE;color:#fff}',
      '#starport-br-risk .ghost{background:#141B3C;color:#E8EAF6;border:1px solid #2A3160}',
      // full-screen page: own top bar, background never scrolls behind it
      'html.sbr-lock,html.sbr-lock body{overflow:hidden!important;overscroll-behavior:none}',
      '#starport-br-sheet{overscroll-behavior:contain;padding-top:0!important}',
      '#starport-br-sheet .head{position:sticky;top:0;z-index:2;display:grid;grid-template-columns:44px 1fr 44px;align-items:center;',
      'min-height:calc(52px + env(safe-area-inset-top));padding-top:env(safe-area-inset-top);margin:0 -16px 12px;padding-left:6px;padding-right:6px;',
      'background:#0B1026;border-bottom:1px solid #1C2350}',
      '#starport-br-sheet .head h2{text-align:center;font:700 17px/1.2 system-ui;margin:0}',
      '#starport-br-sheet .head .back{width:44px;height:44px;border-radius:10px;color:#E8EAF6;display:flex;align-items:center;justify-content:center}',
      '#starport-br-sheet .head .back:active{background:#141B3C}',
      '#starport-br-sheet .head .back svg{width:22px;height:22px}',
      '#starport-br-sheet .head .close{margin-right:0}',
      '#starport-br-sheet .addr-box input{font-size:16px}',   // 16px stops iOS zooming the page on focus
      '#starport-br-sheet .row,#starport-br-sheet .goto,#starport-br-sheet .rchip{-webkit-tap-highlight-color:transparent}',
      '#starport-br-sheet .tabs-count{display:inline-flex;align-items:center;justify-content:center;min-width:18px;height:18px;padding:0 5px;margin-left:6px;',
      'border-radius:9px;background:#3D5AFE;color:#fff;font:700 11px/1 system-ui;vertical-align:2px}',
      '#starport-br-risk .risk-box{max-width:360px}',
      '#starport-br-risk .risk-actions button{min-height:46px}'
    ].join('');
    document.head.appendChild(style);
  }
  function mountUiParts(NO_FAB) {

    if (!NO_FAB) {
      fab = el('button', { id: 'starport-br-fab', type: 'button' });
      fab.onclick = function () {
        if (state.open && state.tabs.length) resume(state.activeId || state.tabs[0].id);
        else openSheet();
      };
      document.body.appendChild(fab);
    }
    dock = el('div', { id: 'starport-br-dock', role: 'navigation', 'aria-label': 'Open browser tabs' });
    document.body.appendChild(dock);
    new MutationObserver(function () {
      if (!NO_FAB && !document.getElementById('starport-br-fab')) document.body.appendChild(fab);
      if (!document.getElementById('starport-br-dock')) document.body.appendChild(dock);
    }).observe(document.body, { childList: true });
    if (!NO_FAB) {
      placeFab();
      [300, 1200, 3000].forEach(function (t) { setTimeout(placeFab, t); });
      globalThis.addEventListener('resize', placeFab);
    }
    refreshUi();
  }
  // Sit to the left of the WalletConnect button when it exists, else below the header.
  function placeFab() {
    if (!fab) return;
    var wc = document.getElementById('starport-wc-fab');
    var r = wc && wc.getBoundingClientRect();
    if (r && r.width > 0 && r.left > 120) {
      fab.style.top = Math.round(r.top) + 'px';
      fab.style.right = Math.round(globalThis.innerWidth - r.left + 8) + 'px';
    } else {
      fab.style.top = ''; fab.style.right = '';
    }
    // The tab chips share the Browser button's row, to its left.
    if (dock) {
      var f = fab.getBoundingClientRect();
      if (f.width > 0) {
        dock.style.top = Math.round(f.top) + 'px';
        dock.style.right = Math.round(globalThis.innerWidth - f.left + 6) + 'px';
      }
    }
  }
  // While the user is in the wallet with tabs still open, show one chip per
  // tab: a single tap goes straight back to that tab.
  function renderDock() {
    // Tabs belong inside the browser, not spread across the wallet home.
    // The Browser button already carries a count; one tap returns to the tab
    // that was last on screen.
    if (dock) { dock.style.display = 'none'; dock.textContent = ''; }
    return;
    /* legacy per-tab chips — kept for reference, unreachable
    var show = state.open && !state.visible && !state.hiddenForApproval && state.tabs.length > 0;
    dock.textContent = '';
    dock.style.display = show ? 'flex' : 'none';
    if (!show) return;
    state.tabs.forEach(function (t) {
      var b = el('button', { type: 'button', title: 'Back to ' + tabLabel(t) }, '\u21A9 ' + tabLabel(t));
      if (t.id === state.activeId) b.className = 'on';
      b.onclick = function () { resume(t.id); };
      dock.appendChild(b);
    });
    */
  }
  function refreshUi() {
    if (fab) {
      fab.textContent = '\uD83C\uDF10 Browser' + (state.open && state.tabs.length ? ' \u00B7 ' + state.tabs.length : '');
      placeFab();
    }
    renderDock();
    if (sheet && sheet.style.display !== 'none') renderSheet();
  }
  /** Create the launcher sheet without any floating button. */
  function mountSheetOnly() {
    if (!sheet && document.body) {
      sheet = el('div', { id: 'starport-br-sheet' });
      document.body.appendChild(sheet);
    }
  }

  // ------------------------------------------------------ account switcher
  // Sites only see the wallet's active account. Switching here runs the
  // wallet's own switch (same password prompt as Settings > Wallets); the
  // background then tells connected sites through accountsChanged.
  var acctOpen = false;
  function acctApi() { return globalThis.__starportAccounts || null; }
  function openAccounts() { acctOpen = true; openSheet(); }
  async function switchAccount(id, name) {
    var api = acctApi();
    if (!api) { toast('Open the wallet once, then try again.'); return; }
    var back = state.open && state.tabs.length ? (state.activeId || state.tabs[0].id) : 0;
    acctOpen = false;
    closeSheet();
    var ok = false;
    try { ok = await api.switchTo(id); } catch (e) { ok = false; }
    pushConnection();
    if (ok && back) {
      try { await resume(back); } catch (e) {}
      toast('Sites now see ' + name);
    } else if (!ok) {
      openSheet();
    }
  }
  async function accountSection() {
    var sec = el('div', { 'class': 'section sbr-acct' });
    sec.appendChild(el('div', { 'class': 'section-label' }, 'Account sites see'));
    var api = acctApi();
    var info = null;
    try { info = api ? await api.list() : null; } catch (e) { info = null; }
    var accounts = info && info.accounts ? info.accounts : [];
    var active = accounts.filter(function (a) { return a.id === info.active; })[0] || accounts[0];
    if (!active) {
      sec.appendChild(el('div', { 'class': 'row-meta' }, 'Unlock the wallet to switch accounts.'));
      return sec;
    }
    if (!acctOpen) {
      var cur = el('button', { 'class': 'row on', type: 'button', 'aria-expanded': 'false' });
      cur.appendChild(el('span', { 'class': 'mark' }, (active.name.charAt(0) || '?').toUpperCase()));
      var cb = el('span', { 'class': 'row-body' });
      cb.appendChild(el('span', { 'class': 'row-name' }, active.name));
      var cm = el('span', { 'class': 'row-meta' });
      cm.appendChild(el('span', { 'class': 'chain' }, 'Active'));
      cb.appendChild(cm);
      cur.appendChild(cb);
      if (accounts.length > 1) cur.appendChild(el('span', { 'class': 'sbr-acct-switch' }, 'Switch'));
      cur.onclick = function () { if (accounts.length > 1) { acctOpen = true; renderSheet(); } };
      sec.appendChild(cur);
      return sec;
    }
    accounts.forEach(function (a) {
      var isOn = a.id === active.id;
      var r = el('button', { 'class': 'row' + (isOn ? ' on' : ''), type: 'button', 'aria-pressed': isOn ? 'true' : 'false' });
      r.appendChild(el('span', { 'class': 'mark' }, (a.name.charAt(0) || '?').toUpperCase()));
      var b = el('span', { 'class': 'row-body' });
      b.appendChild(el('span', { 'class': 'row-name' }, a.name));
      var m = el('span', { 'class': 'row-meta' });
      m.appendChild(el('span', { 'class': 'chain' }, isOn ? 'Active' : (a.kind === 'watch' || a.viewOnly ? 'Read-only' : 'Tap to switch')));
      b.appendChild(m);
      r.appendChild(b);
      r.onclick = function () {
        if (isOn) { acctOpen = false; if (state.open && state.tabs.length) resume(state.activeId || state.tabs[0].id); else renderSheet(); return; }
        switchAccount(a.id, a.name);
      };
      sec.appendChild(r);
    });
    return sec;
  }

  function openSheet() {
    injectStyles();
    if (!sheet) {
      sheet = el('div', { id: 'starport-br-sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Browser' });
      document.body.appendChild(sheet);
    }
    sheet.style.display = 'flex';
    sheet.scrollTop = 0;
    document.documentElement.classList.add('sbr-lock');
    renderSheet();
  }
  function closeSheet() {
    acctOpen = false;
    if (sheet) sheet.style.display = 'none';
    document.documentElement.classList.remove('sbr-lock');
  }
  function sheetOpen() { return !!(sheet && sheet.style.display !== 'none'); }
  // Wallet's globe button: straight back to the open tab, like other wallets;
  // the launcher when nothing is open.
  function openUI() {
    if (state.open && state.tabs.length && plugin()) return resume(state.activeId || state.tabs[0].id);
    openSheet();
  }
  document.addEventListener('keydown', function (ev) {
    if (ev.key !== 'Escape') return;
    if (document.getElementById('starport-br-risk')) return;      // the risk dialog handles itself
    if (!sheetOpen()) return;
    ev.preventDefault(); ev.stopImmediatePropagation();
    closeSheet();
  }, true);

  var renderSeq = 0;
  function matchItem(it, q) {
    if (!q) return true;
    return it.name.toLowerCase().indexOf(q) >= 0 ||
           it.host.toLowerCase().indexOf(q) >= 0 ||
           it.chain.toLowerCase().indexOf(q) >= 0;
  }
  // Host to open when the typed text reads as a URL or a bare domain.
  function goHostFor(input) {
    var s = String(input || '').trim();
    if (!s || /\s/.test(s)) return '';
    try { return hostOf(normalizeUrl(s)); } catch (e) { return ''; }
  }

  // One curated site → a 56px row: 32px logo (or neutral letter tile), name on
  // line one, domain + chain chip on line two.
  function siteRow(s, err) {
    var t = el('button', { 'class': 'row', type: 'button' });
    var ic = iconFor(s.host);
    if (ic) t.appendChild(el('img', { 'class': 'logo', src: ic, alt: '' }));
    else t.appendChild(el('span', { 'class': 'mark' }, (s.name.charAt(0) || '?').toUpperCase()));
    var body = el('span', { 'class': 'row-body' });
    body.appendChild(el('span', { 'class': 'row-name' }, s.name));
    var meta = el('span', { 'class': 'row-meta' });
    meta.appendChild(el('span', { 'class': 'row-host' }, s.host));
    meta.appendChild(el('span', { 'class': 'chain' }, s.chain));
    body.appendChild(meta);
    t.appendChild(body);
    t.onclick = function () { launch('https://' + s.host, err); };
    return t;
  }

  async function renderSheet() {
    if (!sheet) return;
    var seq = ++renderSeq;
    var recents = await getRecents();
    if (seq !== renderSeq || sheet.style.display === 'none') return;
    var keep = sheet.querySelector('#sbr-url');
    var typed = keep ? keep.value : '';
    sheet.textContent = '';

    // Header — one compact title row.
    var head = el('div', { 'class': 'head' });
    var back = elHtml('button', { 'class': 'back', type: 'button', 'aria-label': 'Back to wallet' },
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>');
    back.onclick = closeSheet;
    head.appendChild(back);
    var title = el('h2', null, 'Browser');
    if (state.open && state.tabs.length) title.appendChild(el('span', { 'class': 'tabs-count', 'aria-label': state.tabs.length + ' open tabs' }, String(state.tabs.length)));
    head.appendChild(title);
    head.appendChild(el('span', { 'aria-hidden': 'true' }));
    sheet.appendChild(head);

    // Which account connected sites see, with a one-tap switch.
    var acctSec = await accountSection();
    if (seq !== renderSeq || sheet.style.display === 'none') return;
    sheet.appendChild(acctSec);
    if (acctOpen) { try { acctSec.scrollIntoView({ block: 'start' }); } catch (e) {} }

    // Open tabs (only while the browser has tabs).
    if (state.open && state.tabs.length) {
      var tsec = el('div', { 'class': 'section' });
      tsec.appendChild(el('div', { 'class': 'section-label' }, 'Tabs'));
      state.tabs.forEach(function (t) {
        var tr = el('div', { 'class': 'tabrow' });
        var go = el('button', { 'class': 'row' + (t.id === state.activeId ? ' on' : ''), type: 'button' });
        go.appendChild(el('span', { 'class': 'mark' }, (tabLabel(t).charAt(0) || '?').toUpperCase()));
        var body = el('span', { 'class': 'row-body' });
        body.appendChild(el('span', { 'class': 'row-name' }, tabLabel(t)));
        var meta = el('span', { 'class': 'row-meta' });
        meta.appendChild(el('span', { 'class': 'chain' }, t.id === state.activeId ? 'Active' : 'Open'));
        body.appendChild(meta);
        go.appendChild(body);
        go.onclick = function () { resume(t.id); };
        var x = el('button', { 'class': 'tabx', type: 'button', 'aria-label': 'Close ' + tabLabel(t) }, '\u00D7');
        x.onclick = function () { closeTab(t.id); };
        tr.appendChild(go); tr.appendChild(x);
        tsec.appendChild(tr);
      });
      var all = el('button', { 'class': 'link', type: 'button' }, 'Close all tabs');
      all.onclick = function () { close(); };
      tsec.appendChild(all);
      sheet.appendChild(tsec);
    }

    // Address field — first-class.
    var form = el('form', { 'class': 'addrwrap', autocomplete: 'off', novalidate: '' });
    var box = el('div', { 'class': 'addr-box' });
    box.appendChild(elHtml('span', { 'class': 'globe', 'aria-hidden': 'true' }, GLOBE_SVG));
    var input = el('input', { id: 'sbr-url', type: 'text', enterkeyhint: 'go', autocapitalize: 'off', autocorrect: 'off',
      spellcheck: 'false', placeholder: 'Search or enter address' });
    input.value = typed;
    var goBtn = el('button', { 'class': 'go', type: 'submit' }, 'Go');
    box.appendChild(input);
    box.appendChild(goBtn);
    form.appendChild(box);
    sheet.appendChild(form);

    // Single caption line, truncated.
    sheet.appendChild(el('div', { 'class': 'caption' }, plugin()
      ? 'Open a crypto site with Starport connected.'
      : 'Sites open in ' + (isIOS() ? 'Safari' : 'your browser') + ' on this build.'));

    var err = el('div', { 'class': 'err', id: 'sbr-err' });
    sheet.appendChild(err);

    var results = el('div', { id: 'sbr-results' });
    sheet.appendChild(results);

    input.oninput = function () { renderResults(input, results, err, recents); };
    form.onsubmit = function (ev) {
      ev.preventDefault();
      var v = input.value;
      var gh = goHostFor(v);
      launch(gh ? ('https://' + gh) : v, err);
    };
    renderResults(input, results, err, recents);
  }

  function renderResults(input, results, err, recents) {
    results.textContent = '';
    var typed = input.value;
    var q = typed.trim().toLowerCase();
    var goHost = q ? goHostFor(typed) : '';

    // A typed value that parses as a URL / bare domain → a "Go to" row.
    if (goHost) {
      var g = el('button', { 'class': 'goto', type: 'button' });
      g.appendChild(el('span', { 'class': 'goto-label' }, 'Go to'));
      g.appendChild(el('span', { 'class': 'goto-host' }, goHost));
      g.onclick = function () { launch('https://' + goHost, err); };
      results.appendChild(g);
    }

    // Recents — horizontal chips under the field (hidden while searching).
    if (!q && recents.length) {
      var chips = el('div', { 'class': 'recents' });
      recents.forEach(function (o) {
        var h = hostOf(o);
        var c = el('button', { 'class': 'rchip', type: 'button' });
        c.appendChild(el('span', { 'class': 'chip-dot' }));
        c.appendChild(el('span', { 'class': 'chip-host' }, h));
        c.onclick = function () { launch(o, err); };
        chips.appendChild(c);
      });
      results.appendChild(chips);
    }

    // Curated sections, filtered to what matches the query.
    var any = false;
    SECTIONS.forEach(function (sec) {
      var items = q ? sec.items.filter(function (it) { return matchItem(it, q); }) : sec.items;
      if (!items.length) return;
      any = true;
      var section = el('div', { 'class': 'section' });
      section.appendChild(el('div', { 'class': 'section-label' }, sec.title));
      items.forEach(function (s) { section.appendChild(siteRow(s, err)); });
      results.appendChild(section);
    });

    if (q && !any && !goHost) {
      results.appendChild(el('div', { 'class': 'note' }, 'No matching sites. Type a full address to open it.'));
    }
  }

  function confirmPlain(text, okLabel) {
    injectStyles();
    return new Promise(function (resolve) {
      var ov = el('div', { id: 'starport-br-risk', role: 'dialog', 'aria-modal': 'true' });
      var box = el('div', { 'class': 'risk-box' });
      box.appendChild(el('p', { 'class': 'risk-msg' }, text));
      var actions = el('div', { 'class': 'risk-actions' });
      var cancel = el('button', { 'class': 'ghost', type: 'button' }, 'Cancel');
      var cont = el('button', { 'class': 'primary', type: 'button' }, okLabel || 'Continue');
      var done = false;
      function finish(v) { if (done) return; done = true; if (ov.parentNode) ov.parentNode.removeChild(ov); resolve(v); }
      cancel.onclick = function () { finish(false); };
      cont.onclick = function () { finish(true); };
      ov.onclick = function (e) { if (e.target === ov) finish(false); };
      actions.appendChild(cancel); actions.appendChild(cont);
      box.appendChild(actions);
      ov.appendChild(box);
      document.body.appendChild(ov);
    });
  }
  // One calm line before an unknown domain loads. Known sites skip this.
  function confirmUnknownHost(host) {
    return new Promise(function (resolve) {
      var ov = el('div', { id: 'starport-br-risk' });
      var box = el('div', { 'class': 'risk-box' });
      box.appendChild(el('p', { 'class': 'risk-msg' },
        "You're opening a site Starport doesn't know. Only continue if you trust it."));
      box.appendChild(el('div', { 'class': 'risk-host' }, host));
      var actions = el('div', { 'class': 'risk-actions' });
      var cancel = el('button', { 'class': 'ghost', type: 'button' }, 'Cancel');
      var cont = el('button', { 'class': 'primary', type: 'button' }, 'Continue');
      var done = false;
      function cleanup() { if (ov.parentNode) ov.parentNode.removeChild(ov); }
      cancel.onclick = function () { if (done) return; done = true; cleanup(); resolve(false); };
      cont.onclick = function () { if (done) return; done = true; cleanup(); resolve(true); };
      actions.appendChild(cancel); actions.appendChild(cont);
      box.appendChild(actions);
      ov.appendChild(box);
      document.body.appendChild(ov);
    });
  }

  function launch(value, errEl) {
    if (errEl) errEl.textContent = '';
    open(value).catch(function (e) {
      if (errEl) errEl.textContent = String((e && e.message) || e);
    });
  }

  // ------------------------------------------------------------------- boot
  var booted = false;
  function boot() {
    if (booted) return;
    injectStyles();
    var p = plugin();
    if (!p || typeof p.addListener !== 'function') return;   // no native browser in this build
    booted = true;
    p.addListener('rpc', onRpc);
    p.addListener('state', onState);
    p.addListener('launcher', function () { openSheet(); });   // "+" in the browser
    p.addListener('account', function () { openAccounts(); }); // address pill (iOS)
    hookApprovalWindows();
    mountUi();
    pushKnownHosts();
    // Re-paint the connection chip whenever a site is granted/revoked or the
    // active SVM network changes.
    if (chrome.storage && chrome.storage.onChanged && chrome.storage.onChanged.addListener) {
      chrome.storage.onChanged.addListener(function (changes, area) {
        if (area === 'local' && (changes[GRANTS_KEY] || changes[CHAIN_STATE_KEY] || changes[ACTIVE_ACCOUNT_KEY] || changes[ACCOUNTS_KEY])) {
          pushConnection();
          if (sheetOpen()) renderSheet();
        }
      });
    }
    // Re-sync after a WebView reload while a native session is still open.
    if (p.getState) {
      Promise.resolve(p.getState()).then(function (s) { if (s && s.open) onState(s); }).catch(function () {});
    }
  }

  /** Hide every browser surface — used when the wallet locks so tabs cannot
   *  float over the unlock screen. */
  function hideAll() {
    try { if (dock) dock.style.display = 'none'; } catch (e) {}
    try { if (fab) fab.style.display = 'none'; } catch (e) {}
    try { closeSheet(); } catch (e) {}
    try {
      var p = plugin();
      if (p && p.close) p.close().catch(function () {});
    } catch (e) {}
  }

  globalThis.__StarportBrowser = {
    open: open, resume: resume, closeTab: closeTab, close: close, openUI: openUI, openLauncher: openSheet, openAccounts: openAccounts, closeUI: closeSheet, isOpen: sheetOpen, hideAll: hideAll,
    normalizeUrl: normalizeUrl, providerScript: providerScript, state: state, _onRpc: onRpc
  };
  // Name used by the 0.1.0 handoff.
  globalThis.StarPortBrowser = globalThis.__StarportBrowser;

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
