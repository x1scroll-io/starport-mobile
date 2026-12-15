import Foundation
import UIKit
import WebKit
import Capacitor

/// Native side of the Starport in-app dApp browser on iOS.
///
/// The wallet's web layer (www/dapp-browser.js) already drives this contract on
/// Android. This file gives iOS the same plugin, so tapping the globe opens a
/// full-screen browser instead of failing.
///
/// JS contract (Capacitor.Plugins.DappBrowser):
///   open({url, script}) -> {opened, tabId, bridge}
///   show(), hide(), close(), selectTab({tabId}), closeTab({tabId})
///   respond({rid, payload}), emit({tabId, origin, payload})
///   toast({text}), setConnection({text}), setKnownHosts({hosts}), getState()
///   events: "rpc" {rid, tabId, origin, url, payload}
///           "state" {open, visible, activeId, tabs:[{id,url,origin}]}
///           "launcher" {}
///           "account" {}   (user tapped the address pill: switch account)
///
/// Trust: the origin sent with every request is read from WebKit's own frame
/// info (main frame only, https only), never from the page. Requests from a
/// tab that is not on screen are held until that tab is shown again.
@objc(DappBrowserPlugin)
public class DappBrowserPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "DappBrowserPlugin"
    public let jsName = "DappBrowser"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "open", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "show", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "hide", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "close", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "selectTab", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "closeTab", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "respond", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "emit", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "toast", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setConnection", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setKnownHosts", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getState", returnType: CAPPluginReturnPromise)
    ]

    // MARK: state (main thread only)

    final class Tab {
        let id: Int
        let webView: WKWebView
        var observations: [NSKeyValueObservation] = []
        init(id: Int, webView: WKWebView) { self.id = id; self.webView = webView }
    }

    struct Pending {
        let tabId: Int
        let origin: String
    }

    private var tabs: [Tab] = []
    private var activeId: Int = 0
    private var nextTabId: Int = 1
    private var visible = false
    private var pending: [String: Pending] = [:]          // rid -> request owner
    private var held: [Int: [[String: Any]]] = [:]        // tabId -> rpc events waiting for the tab to be on screen
    private var connectionText = "Not connected"
    private var knownHosts: Set<String> = []
    private lazy var browserVC: DappBrowserViewController = {
        let vc = DappBrowserViewController()
        vc.plugin = self
        return vc
    }()

    private static let bridgeShim = """
    (function(){
      try { if (window.top !== window) return; } catch (e) { return; }
      if (window.StarportNative) return;
      var h = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.starport;
      if (!h) return;
      var n = { onmessage: null, postMessage: function (s) { h.postMessage(String(s)); } };
      try {
        Object.defineProperty(window, 'StarportNative', { value: n });
        Object.defineProperty(window, '__starportDeliver', { value: function (s) {
          if (typeof n.onmessage === 'function') { try { n.onmessage({ data: s }); } catch (e) {} }
        } });
      } catch (e) {}
    })();
    """

    // MARK: plugin methods

    @objc func open(_ call: CAPPluginCall) {
        guard let raw = call.getString("url"), let url = URL(string: raw),
              url.scheme?.lowercased() == "https", url.host != nil else {
            call.reject("Only https:// sites can be opened.")
            return
        }
        let script = call.getString("script") ?? ""
        DispatchQueue.main.async {
            let tab = self.makeTab(script: script)
            self.tabs.append(tab)
            self.activeId = tab.id
            tab.webView.load(URLRequest(url: url))
            self.presentBrowser()
            self.pushState()
            call.resolve(["opened": true, "tabId": tab.id, "bridge": !script.isEmpty])
        }
    }

    @objc func show(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            if !self.tabs.isEmpty { self.presentBrowser() }
            self.pushState()
            call.resolve()
        }
    }

    @objc func hide(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            self.dismissBrowser()
            call.resolve()
        }
    }

    @objc func close(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            self.closeAll()
            call.resolve()
        }
    }

    @objc func selectTab(_ call: CAPPluginCall) {
        let id = call.getInt("tabId") ?? 0
        DispatchQueue.main.async {
            guard self.tabs.contains(where: { $0.id == id }) else { call.reject("No such tab."); return }
            self.activeId = id
            self.browserVC.showTab(self.activeTab)
            self.presentBrowser()
            self.pushState()
            call.resolve()
        }
    }

    @objc func closeTab(_ call: CAPPluginCall) {
        let id = call.getInt("tabId") ?? 0
        DispatchQueue.main.async {
            self.removeTab(id)
            call.resolve()
        }
    }

    @objc func respond(_ call: CAPPluginCall) {
        let rid = call.getString("rid") ?? ""
        let payload = call.getString("payload") ?? "{}"
        DispatchQueue.main.async {
            if let p = self.pending.removeValue(forKey: rid) {
                self.deliver(payload, toTab: p.tabId, expectedOrigin: p.origin)
            }
            call.resolve()
        }
    }

    @objc func emit(_ call: CAPPluginCall) {
        let id = call.getInt("tabId") ?? 0
        let origin = call.getString("origin") ?? ""
        let payload = call.getString("payload") ?? ""
        DispatchQueue.main.async {
            if !payload.isEmpty { self.deliver(payload, toTab: id, expectedOrigin: origin) }
            call.resolve()
        }
    }

    @objc func toast(_ call: CAPPluginCall) {
        let text = call.getString("text") ?? ""
        DispatchQueue.main.async {
            let host: UIViewController? = self.visible ? self.browserVC : self.bridge?.viewController
            if let host = host, !text.isEmpty { DappBrowserViewController.showToast(text, in: host.view) }
            call.resolve()
        }
    }

    @objc func setConnection(_ call: CAPPluginCall) {
        let text = call.getString("text") ?? "Not connected"
        DispatchQueue.main.async {
            self.connectionText = text
            self.browserVC.updateChrome()
            call.resolve()
        }
    }

    @objc func setKnownHosts(_ call: CAPPluginCall) {
        let hosts = call.getArray("hosts", String.self) ?? []
        DispatchQueue.main.async {
            self.knownHosts = Set(hosts.map { $0.lowercased() })
            self.browserVC.updateChrome()
            call.resolve()
        }
    }

    @objc func getState(_ call: CAPPluginCall) {
        DispatchQueue.main.async { call.resolve(self.stateObject()) }
    }

    // MARK: tabs

    var activeTab: Tab? { tabs.first(where: { $0.id == activeId }) ?? tabs.first }
    var tabCount: Int { tabs.count }
    var connectionLabel: String { connectionText }

    func isKnown(host: String) -> Bool { knownHosts.contains(host.lowercased()) }

    private func makeTab(script: String) -> Tab {
        let config = WKWebViewConfiguration()
        let ucc = WKUserContentController()
        if !script.isEmpty {
            let source = DappBrowserPlugin.bridgeShim + "\n" + script
            ucc.addUserScript(WKUserScript(source: source, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        }
        let id = nextTabId
        nextTabId += 1
        ucc.add(MessageProxy(plugin: self, tabId: id), name: "starport")
        config.userContentController = ucc
        config.allowsInlineMediaPlayback = true
        config.websiteDataStore = .default()
        let wv = WKWebView(frame: .zero, configuration: config)
        wv.allowsBackForwardNavigationGestures = true
        wv.backgroundColor = UIColor(red: 0.043, green: 0.063, blue: 0.149, alpha: 1)
        wv.isOpaque = false
        wv.scrollView.contentInsetAdjustmentBehavior = .automatic
        wv.navigationDelegate = browserVC
        wv.uiDelegate = browserVC
        let tab = Tab(id: id, webView: wv)
        tab.observations = [
            wv.observe(\.url, options: [.new]) { [weak self] _, _ in
                DispatchQueue.main.async { self?.pushState(); self?.browserVC.updateChrome() }
            },
            wv.observe(\.estimatedProgress, options: [.new]) { [weak self] _, _ in
                DispatchQueue.main.async { self?.browserVC.updateChrome() }
            },
            wv.observe(\.canGoBack, options: [.new]) { [weak self] _, _ in
                DispatchQueue.main.async { self?.browserVC.updateChrome() }
            },
            wv.observe(\.canGoForward, options: [.new]) { [weak self] _, _ in
                DispatchQueue.main.async { self?.browserVC.updateChrome() }
            }
        ]
        return tab
    }

    private func removeTab(_ id: Int) {
        guard let idx = tabs.firstIndex(where: { $0.id == id }) else { return }
        let tab = tabs.remove(at: idx)
        teardown(tab)
        held.removeValue(forKey: id)
        pending = pending.filter { $0.value.tabId != id }
        if activeId == id { activeId = tabs.last?.id ?? 0 }
        if tabs.isEmpty {
            dismissBrowser()
        } else {
            browserVC.showTab(activeTab)
        }
        pushState()
    }

    private func closeAll() {
        tabs.forEach { teardown($0) }
        tabs.removeAll()
        held.removeAll()
        pending.removeAll()
        activeId = 0
        dismissBrowser()
        pushState()
    }

    private func teardown(_ tab: Tab) {
        tab.observations.forEach { $0.invalidate() }
        tab.observations.removeAll()
        tab.webView.stopLoading()
        tab.webView.configuration.userContentController.removeScriptMessageHandler(forName: "starport")
        tab.webView.removeFromSuperview()
    }

    // MARK: presentation

    private func presentBrowser() {
        guard let host = bridge?.viewController, let tab = activeTab else { return }
        browserVC.showTab(tab)
        if browserVC.presentingViewController == nil {
            browserVC.modalPresentationStyle = .fullScreen
            // Present above whatever the wallet is showing.
            var top = host
            while let next = top.presentedViewController, next !== browserVC { top = next }
            top.present(browserVC, animated: true)
        }
        visible = true
        releaseHeld()
        pushState()
    }

    private func dismissBrowser() {
        if browserVC.presentingViewController != nil {
            browserVC.dismiss(animated: true)
        }
        if visible {
            visible = false
            pushState()
        }
    }

    /// User tapped the close button: back to the wallet, tabs stay open.
    func userClosedBrowser() {
        dismissBrowser()
    }

    /// User tapped the tabs button: back to the wallet's launcher sheet.
    func userOpenedLauncher() {
        dismissBrowser()
        notifyListeners("launcher", data: [:])
    }

    /// User tapped the address pill: the wallet shows its account picker,
    /// then brings the same tab back.
    func userOpenedAccounts() {
        dismissBrowser()
        notifyListeners("account", data: [:])
    }

    // MARK: messaging

    func handleMessage(_ message: WKScriptMessage, tabId: Int) {
        guard message.frameInfo.isMainFrame else { return }
        let so = message.frameInfo.securityOrigin
        guard so.protocol.lowercased() == "https", !so.host.isEmpty else { return }
        let origin = "https://" + so.host + (so.port > 0 && so.port != 443 ? ":\(so.port)" : "")
        guard let body = message.body as? String, body.count <= 1_000_000 else { return }
        if body == "starport:hello" { pushState(); return }
        guard let tab = tabs.first(where: { $0.id == tabId }) else { return }
        let rid = UUID().uuidString
        pending[rid] = Pending(tabId: tabId, origin: origin)
        let event: [String: Any] = [
            "rid": rid,
            "tabId": tabId,
            "origin": origin,
            "url": tab.webView.url?.absoluteString ?? (origin + "/"),
            "payload": body
        ]
        if visible && tabId == activeId {
            notifyListeners("rpc", data: event)
        } else {
            held[tabId, default: []].append(event)
        }
    }

    private func releaseHeld() {
        guard visible, let list = held.removeValue(forKey: activeId) else { return }
        list.forEach { notifyListeners("rpc", data: $0) }
    }

    private func deliver(_ payload: String, toTab id: Int, expectedOrigin: String) {
        guard let tab = tabs.first(where: { $0.id == id }) else { return }
        // Never hand an answer to a page that has since navigated elsewhere.
        guard DappBrowserPlugin.origin(of: tab.webView.url) == expectedOrigin else { return }
        guard let data = try? JSONSerialization.data(withJSONObject: payload, options: [.fragmentsAllowed]),
              let literal = String(data: data, encoding: .utf8) else { return }
        tab.webView.evaluateJavaScript("window.__starportDeliver && window.__starportDeliver(\(literal));", completionHandler: nil)
    }

    static func origin(of url: URL?) -> String {
        guard let url = url, url.scheme?.lowercased() == "https", let host = url.host else { return "" }
        if let port = url.port, port != 443 { return "https://\(host):\(port)" }
        return "https://\(host)"
    }

    func pushState() {
        notifyListeners("state", data: stateObject())
        browserVC.updateChrome()
    }

    private func stateObject() -> [String: Any] {
        let list: [[String: Any]] = tabs.map { t in
            ["id": t.id, "url": t.webView.url?.absoluteString ?? "", "origin": DappBrowserPlugin.origin(of: t.webView.url)]
        }
        return ["open": !tabs.isEmpty, "visible": visible && !tabs.isEmpty, "activeId": activeId, "tabs": list]
    }
}

/// Breaks the retain cycle WKUserContentController -> handler -> plugin.
final class MessageProxy: NSObject, WKScriptMessageHandler {
    weak var plugin: DappBrowserPlugin?
    let tabId: Int
    init(plugin: DappBrowserPlugin, tabId: Int) { self.plugin = plugin; self.tabId = tabId }
    func userContentController(_ ucc: WKUserContentController, didReceive message: WKScriptMessage) {
        plugin?.handleMessage(message, tabId: tabId)
    }
}

/// Full-screen browser page: a top bar (close, site address, reload) and a
/// bottom toolbar (back, forward, share, tabs), the layout people know from
/// Phantom, Rabby and MetaMask.
final class DappBrowserViewController: UIViewController, WKNavigationDelegate, WKUIDelegate {
    weak var plugin: DappBrowserPlugin?

    private let bg = UIColor(red: 0.043, green: 0.063, blue: 0.149, alpha: 1)       // #0B1026
    private let panel = UIColor(red: 0.078, green: 0.106, blue: 0.235, alpha: 1)    // #141B3C
    private let muted = UIColor(red: 0.549, green: 0.620, blue: 1.0, alpha: 1)      // #8C9EFF
    private let ink = UIColor(red: 0.910, green: 0.918, blue: 0.965, alpha: 1)      // #E8EAF6

    private let topBar = UIView()
    private let closeButton = UIButton(type: .system)
    private let reloadButton = UIButton(type: .system)
    private let addressPill = UIView()
    private let lockIcon = UIImageView()
    private let hostLabel = UILabel()
    private let connLabel = UILabel()
    private let progress = UIProgressView(progressViewStyle: .bar)
    private let content = UIView()
    private let toolbar = UIView()
    private let backButton = UIButton(type: .system)
    private let forwardButton = UIButton(type: .system)
    private let shareButton = UIButton(type: .system)
    private let tabsButton = UIButton(type: .system)
    private weak var shownWebView: WKWebView?

    override var preferredStatusBarStyle: UIStatusBarStyle { .lightContent }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = bg
        buildTopBar()
        buildToolbar()
        content.translatesAutoresizingMaskIntoConstraints = false
        content.backgroundColor = bg
        view.addSubview(content)
        NSLayoutConstraint.activate([
            content.topAnchor.constraint(equalTo: topBar.bottomAnchor),
            content.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            content.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            content.bottomAnchor.constraint(equalTo: toolbar.topAnchor)
        ])
        if let tab = plugin?.activeTab { showTab(tab) }
        updateChrome()
    }

    private func icon(_ name: String) -> UIImage? {
        UIImage(systemName: name, withConfiguration: UIImage.SymbolConfiguration(pointSize: 17, weight: .semibold))
    }

    private func buildTopBar() {
        topBar.translatesAutoresizingMaskIntoConstraints = false
        topBar.backgroundColor = bg
        view.addSubview(topBar)

        closeButton.setImage(icon("xmark"), for: .normal)
        closeButton.tintColor = ink
        closeButton.accessibilityLabel = "Back to wallet"
        closeButton.addTarget(self, action: #selector(closeTapped), for: .touchUpInside)

        reloadButton.setImage(icon("arrow.clockwise"), for: .normal)
        reloadButton.tintColor = ink
        reloadButton.accessibilityLabel = "Reload"
        reloadButton.addTarget(self, action: #selector(reloadTapped), for: .touchUpInside)

        addressPill.backgroundColor = panel
        addressPill.layer.cornerRadius = 12
        lockIcon.image = UIImage(systemName: "lock.fill", withConfiguration: UIImage.SymbolConfiguration(pointSize: 11, weight: .semibold))
        lockIcon.tintColor = muted
        lockIcon.setContentHuggingPriority(.required, for: .horizontal)
        hostLabel.font = .systemFont(ofSize: 15, weight: .semibold)
        hostLabel.textColor = ink
        hostLabel.lineBreakMode = .byTruncatingMiddle
        connLabel.font = .systemFont(ofSize: 11, weight: .medium)
        connLabel.textColor = muted
        connLabel.lineBreakMode = .byTruncatingTail

        let hostRow = UIStackView(arrangedSubviews: [lockIcon, hostLabel])
        hostRow.axis = .horizontal
        hostRow.spacing = 5
        hostRow.alignment = .center
        let textStack = UIStackView(arrangedSubviews: [hostRow, connLabel])
        textStack.axis = .vertical
        textStack.spacing = 1
        textStack.alignment = .center
        textStack.translatesAutoresizingMaskIntoConstraints = false
        addressPill.addSubview(textStack)
        addressPill.isUserInteractionEnabled = true
        addressPill.isAccessibilityElement = true
        addressPill.accessibilityTraits = .button
        addressPill.accessibilityHint = "Switch account"
        addressPill.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(accountTapped)))

        progress.progressTintColor = UIColor(red: 0.239, green: 0.353, blue: 0.996, alpha: 1)
        progress.trackTintColor = .clear

        [closeButton, reloadButton, addressPill, progress].forEach {
            $0.translatesAutoresizingMaskIntoConstraints = false
            topBar.addSubview($0)
        }
        NSLayoutConstraint.activate([
            topBar.topAnchor.constraint(equalTo: view.topAnchor),
            topBar.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            topBar.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            topBar.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 56),

            closeButton.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor, constant: 6),
            closeButton.bottomAnchor.constraint(equalTo: topBar.bottomAnchor, constant: -6),
            closeButton.widthAnchor.constraint(equalToConstant: 44),
            closeButton.heightAnchor.constraint(equalToConstant: 44),

            reloadButton.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor, constant: -6),
            reloadButton.centerYAnchor.constraint(equalTo: closeButton.centerYAnchor),
            reloadButton.widthAnchor.constraint(equalToConstant: 44),
            reloadButton.heightAnchor.constraint(equalToConstant: 44),

            addressPill.leadingAnchor.constraint(equalTo: closeButton.trailingAnchor, constant: 4),
            addressPill.trailingAnchor.constraint(equalTo: reloadButton.leadingAnchor, constant: -4),
            addressPill.centerYAnchor.constraint(equalTo: closeButton.centerYAnchor),
            addressPill.heightAnchor.constraint(equalToConstant: 44),

            textStack.leadingAnchor.constraint(greaterThanOrEqualTo: addressPill.leadingAnchor, constant: 12),
            textStack.trailingAnchor.constraint(lessThanOrEqualTo: addressPill.trailingAnchor, constant: -12),
            textStack.centerXAnchor.constraint(equalTo: addressPill.centerXAnchor),
            textStack.centerYAnchor.constraint(equalTo: addressPill.centerYAnchor),

            progress.leadingAnchor.constraint(equalTo: topBar.leadingAnchor),
            progress.trailingAnchor.constraint(equalTo: topBar.trailingAnchor),
            progress.bottomAnchor.constraint(equalTo: topBar.bottomAnchor),
            progress.heightAnchor.constraint(equalToConstant: 2)
        ])
    }

    private func buildToolbar() {
        toolbar.translatesAutoresizingMaskIntoConstraints = false
        toolbar.backgroundColor = bg
        view.addSubview(toolbar)
        let line = UIView()
        line.backgroundColor = UIColor(red: 0.165, green: 0.192, blue: 0.376, alpha: 1)   // #2A3160
        line.translatesAutoresizingMaskIntoConstraints = false
        toolbar.addSubview(line)

        let items: [(UIButton, String, String, Selector)] = [
            (backButton, "chevron.left", "Back", #selector(backTapped)),
            (forwardButton, "chevron.right", "Forward", #selector(forwardTapped)),
            (shareButton, "square.and.arrow.up", "Share", #selector(shareTapped)),
            (tabsButton, "square.on.square", "Tabs", #selector(tabsTapped))
        ]
        let stack = UIStackView()
        stack.axis = .horizontal
        stack.distribution = .fillEqually
        stack.translatesAutoresizingMaskIntoConstraints = false
        for (button, symbol, label, action) in items {
            button.setImage(icon(symbol), for: .normal)
            button.tintColor = ink
            button.accessibilityLabel = label
            button.addTarget(self, action: action, for: .touchUpInside)
            stack.addArrangedSubview(button)
        }
        toolbar.addSubview(stack)
        NSLayoutConstraint.activate([
            toolbar.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            toolbar.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            toolbar.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            toolbar.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor, constant: -50),
            line.topAnchor.constraint(equalTo: toolbar.topAnchor),
            line.leadingAnchor.constraint(equalTo: toolbar.leadingAnchor),
            line.trailingAnchor.constraint(equalTo: toolbar.trailingAnchor),
            line.heightAnchor.constraint(equalToConstant: 1),
            stack.topAnchor.constraint(equalTo: toolbar.topAnchor, constant: 1),
            stack.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor),
            stack.heightAnchor.constraint(equalToConstant: 49)
        ])
    }

    func showTab(_ tab: DappBrowserPlugin.Tab?) {
        guard isViewLoaded, let wv = tab?.webView else { return }
        if shownWebView !== wv {
            shownWebView?.removeFromSuperview()
            wv.translatesAutoresizingMaskIntoConstraints = false
            content.addSubview(wv)
            NSLayoutConstraint.activate([
                wv.topAnchor.constraint(equalTo: content.topAnchor),
                wv.leadingAnchor.constraint(equalTo: content.leadingAnchor),
                wv.trailingAnchor.constraint(equalTo: content.trailingAnchor),
                wv.bottomAnchor.constraint(equalTo: content.bottomAnchor)
            ])
            shownWebView = wv
        }
        updateChrome()
    }

    func updateChrome() {
        guard isViewLoaded else { return }
        let wv = plugin?.activeTab?.webView
        if let wv = wv, shownWebView !== wv { showTab(plugin?.activeTab); return }
        let host = wv?.url?.host ?? ""
        hostLabel.text = host.isEmpty ? "Loading\u{2026}" : host
        let secure = wv?.url?.scheme?.lowercased() == "https"
        lockIcon.isHidden = !secure
        var sub = plugin?.connectionLabel ?? "Not connected"
        if !host.isEmpty, plugin?.isKnown(host: host) == false { sub = "Site not in Starport\u{2019}s list \u{00B7} " + sub }
        connLabel.text = sub
        addressPill.accessibilityLabel = host.isEmpty ? sub : "\(host), \(sub)"
        backButton.isEnabled = wv?.canGoBack ?? false
        forwardButton.isEnabled = wv?.canGoForward ?? false
        shareButton.isEnabled = wv?.url != nil
        let count = plugin?.tabCount ?? 0
        tabsButton.accessibilityLabel = count == 1 ? "1 tab" : "\(count) tabs"
        let p = Float(wv?.estimatedProgress ?? 1)
        progress.isHidden = p >= 1
        progress.setProgress(p, animated: true)
    }

    // MARK: actions

    @objc private func closeTapped() { plugin?.userClosedBrowser() }
    @objc private func reloadTapped() { shownWebView?.reload() }
    @objc private func backTapped() { shownWebView?.goBack() }
    @objc private func forwardTapped() { shownWebView?.goForward() }
    @objc private func tabsTapped() { plugin?.userOpenedLauncher() }
    @objc private func accountTapped() { plugin?.userOpenedAccounts() }
    @objc private func shareTapped() {
        guard let url = shownWebView?.url else { return }
        let sheet = UIActivityViewController(activityItems: [url], applicationActivities: nil)
        sheet.popoverPresentationController?.sourceView = shareButton
        present(sheet, animated: true)
    }

    // MARK: WKNavigationDelegate

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url, let scheme = url.scheme?.lowercased() else {
            decisionHandler(.cancel); return
        }
        switch scheme {
        case "https", "about", "blob", "data":
            decisionHandler(.allow)
        case "http":
            // Upgrade plain http in the main frame; sub-resources follow the site's own rules.
            if action.targetFrame?.isMainFrame ?? true,
               var comps = URLComponents(url: url, resolvingAgainstBaseURL: false) {
                comps.scheme = "https"
                if let secure = comps.url { webView.load(URLRequest(url: secure)) }
                decisionHandler(.cancel)
            } else {
                decisionHandler(.allow)
            }
        default:
            // wc:, mailto:, tel:, app links — hand to iOS, only when the user tapped.
            if action.navigationType == .linkActivated { UIApplication.shared.open(url) }
            decisionHandler(.cancel)
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { updateChrome() }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { updateChrome() }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        updateChrome()
        let ns = error as NSError
        if ns.code != NSURLErrorCancelled { DappBrowserViewController.showToast("This site couldn\u{2019}t be loaded.", in: view) }
    }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { webView.reload() }

    // MARK: WKUIDelegate

    // target=_blank and window.open load in the same tab, like other wallet browsers.
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if action.targetFrame == nil, let url = action.request.url { webView.load(URLRequest(url: url)) }
        return nil
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let a = UIAlertController(title: frame.securityOrigin.host, message: message, preferredStyle: .alert)
        a.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler() })
        presentAlert(a) { completionHandler() }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let a = UIAlertController(title: frame.securityOrigin.host, message: message, preferredStyle: .alert)
        a.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in completionHandler(false) })
        a.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler(true) })
        presentAlert(a) { completionHandler(false) }
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (String?) -> Void) {
        let a = UIAlertController(title: frame.securityOrigin.host, message: prompt, preferredStyle: .alert)
        a.addTextField { $0.text = defaultText }
        a.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in completionHandler(nil) })
        a.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler(a.textFields?.first?.text) })
        presentAlert(a) { completionHandler(nil) }
    }

    /// Alerts only show while the browser is on screen; otherwise answer at once
    /// so the page is never stuck waiting.
    private func presentAlert(_ alert: UIAlertController, otherwise: () -> Void) {
        if view.window != nil && presentedViewController == nil {
            present(alert, animated: true)
        } else {
            otherwise()
        }
    }

    // MARK: toast

    static func showToast(_ text: String, in host: UIView) {
        let label = PaddedLabel()
        label.text = text
        label.numberOfLines = 3
        label.textAlignment = .center
        label.font = .systemFont(ofSize: 13, weight: .medium)
        label.textColor = .white
        label.backgroundColor = UIColor(red: 0.078, green: 0.106, blue: 0.235, alpha: 0.96)
        label.layer.cornerRadius = 12
        label.layer.masksToBounds = true
        label.translatesAutoresizingMaskIntoConstraints = false
        host.addSubview(label)
        NSLayoutConstraint.activate([
            label.centerXAnchor.constraint(equalTo: host.centerXAnchor),
            label.leadingAnchor.constraint(greaterThanOrEqualTo: host.leadingAnchor, constant: 20),
            label.trailingAnchor.constraint(lessThanOrEqualTo: host.trailingAnchor, constant: -20),
            label.bottomAnchor.constraint(equalTo: host.safeAreaLayoutGuide.bottomAnchor, constant: -70)
        ])
        label.alpha = 0
        UIView.animate(withDuration: 0.2) { label.alpha = 1 }
        UIView.animate(withDuration: 0.3, delay: 3.2, options: []) { label.alpha = 0 } completion: { _ in label.removeFromSuperview() }
    }
}

final class PaddedLabel: UILabel {
    override func drawText(in rect: CGRect) { super.drawText(in: rect.inset(by: UIEdgeInsets(top: 10, left: 14, bottom: 10, right: 14))) }
    override var intrinsicContentSize: CGSize {
        let s = super.intrinsicContentSize
        return CGSize(width: s.width + 28, height: s.height + 20)
    }
}
