/* Starport mobile UX helper (screen pass, Dec 14 2026). Navigation only.
   Android hardware/gesture Back: hide the native browser (tabs kept), else
   close the browser launcher, else cancel an open dialog, else press the screen's Back button,
   else return to Home, else minimise the app (never quits mid-flow). */
(function () {
  'use strict';
  function cap() { return window.Capacitor || null; }
  function appPlugin() { var c = cap(); return c && c.Plugins && c.Plugins.App ? c.Plugins.App : null; }
  function visible(el) { return !!(el && el.offsetParent !== null); }
  function handleBack() {
    // QR scanner, Starport sheets and the WalletConnect sheet close first.
    var scanEl = document.querySelector('.sp-scan');
    if (scanEl && window.__spScanCancel) { window.__spScanCancel(); return true; }
    var spSheet = document.querySelector('.sp-sheet');
    if (spSheet) { spSheet.remove(); return true; }
    var wcSheet = document.getElementById('starport-wc-sheet');
    if (wcSheet && wcSheet.style.display === 'flex' && window.__StarportWalletConnect && window.__StarportWalletConnect.closeUI) { window.__StarportWalletConnect.closeUI(); return true; }
    var br = window.__StarportBrowser;
    // Native browser on screen: hide it (tabs stay open) and return to the wallet.
    var c = cap(), nb = c && c.Plugins && c.Plugins.DappBrowser;
    if (br && br.state && br.state.visible && nb && nb.hide) { nb.hide().catch(function () {}); return true; }
    if (br && typeof br.isOpen === 'function' && br.isOpen()) { br.hideAll ? br.hideAll() : (br.closeSheet && br.closeSheet()); return true; }
    // An approval request is on screen: leave it for the user to approve or reject.
    var host = document.getElementById('starport-window-host');
    if (host && host.style.display !== 'none' && host.childElementCount > 0) return true;
    var dlg = document.querySelector('.dialog-overlay');
    if (visible(dlg)) { var c = dlg.querySelector('[data-cancel],.cancel,button.ghost'); if (c) { c.click(); return true; } }
    var back = document.querySelector('.screen-header #back');
    if (visible(back)) { back.click(); return true; }
    var home = document.querySelector('.bottom-nav button:first-child');
    if (visible(home) && !home.hasAttribute('aria-current')) { home.click(); return true; }
    return false;
  }
  function boot() {
    var App = appPlugin();
    var c = cap();
    if (!App || !c || (c.getPlatform && c.getPlatform() !== 'android')) return;
    try {
      App.addListener('backButton', function () {
        if (!handleBack() && App.minimizeApp) App.minimizeApp();
      });
    } catch (e) { /* plugin missing on this build */ }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
})();
