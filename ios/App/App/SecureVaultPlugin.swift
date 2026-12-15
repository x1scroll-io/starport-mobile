import Foundation
import UIKit
import Security
import LocalAuthentication
import Capacitor

/// SecureVault for Starport on iOS: the Keychain-backed twin of the Android
/// SecureVaultPlugin (Keystore-backed EncryptedSharedPreferences).
///
/// The web layer (www/starport-mobile-shim.js and www/starport-mobile-security.js)
/// calls Capacitor.Plugins.SecureVault with these methods:
///
///   Storage, same shape as @capacitor/preferences:
///     get({ key })            -> { value: String | null }
///     set({ key, value })     -> {}          (rejects if the Keychain write fails)
///     remove({ key })         -> {}
///     clear()                 -> {}          (also turns biometric unlock off)
///     keys()                  -> { keys: [String] }
///
///   Biometrics (Face ID / Touch ID):
///     canAuthenticate()       -> { available, enabled, statusName, biometry }
///     isAvailable()           -> { biometry: "face" | "fingerprint" | "none" }
///     authenticate({ reason }) -> { ok } or { ok: false, code, message }
///     enrollBiometric({ password }) -> { ok } or { ok: false, code, message }
///     biometricUnlock()       -> { ok, password } or { ok: false, code, message }
///     disableBiometric()      -> { ok }
///
///   Other:
///     clearClipboardAfter({ ms, match }) -> { ok, armed }
///     getDeviceIntegrity()    -> { rooted, emulator, reasons: [String] }
///     getAppVersion()         -> { version, build }
///     setScreenshotsAllowed({ allow }) -> { ok, supported: false }  (iOS cannot block screenshots)
///
///   Events: "appBackground" {}  and  "appForeground" { backgroundedMs }.
///
/// Storage rules:
/// - Items are generic-password Keychain items under their own service, readable
///   after the first unlock since boot, on this device only. They are not synced
///   to iCloud Keychain and are not restored onto a different device.
/// - The Keychain outlives an uninstall on iOS. Android forgets everything on
///   uninstall, and the app's own text says uninstalling deletes its data, so on
///   the first launch of a fresh install every SecureVault item is deleted.
/// - The biometric copy of the wallet password is a separate item that needs
///   Face ID or Touch ID with the fingerprints/faces enrolled today. Adding or
///   removing a face or finger makes it unusable, and the plugin reports
///   KEY_INVALIDATED so the web layer resets biometric unlock.
@objc(SecureVaultPlugin)
public class SecureVaultPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "SecureVaultPlugin"
    public let jsName = "SecureVault"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "get", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "set", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "remove", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clear", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "keys", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "canAuthenticate", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "isAvailable", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "authenticate", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "enrollBiometric", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "biometricUnlock", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "disableBiometric", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clearClipboardAfter", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getDeviceIntegrity", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getAppVersion", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setScreenshotsAllowed", returnType: CAPPluginReturnPromise)
    ]

    // Keychain services. Data items and the biometric items are kept apart so
    // keys() only ever lists the wallet's own storage keys.
    private let dataService = "io.starport.mobile.securevault"
    private let bioService = "io.starport.mobile.securevault.biometric"
    private let bioPasswordAccount = "wallet-password"
    private let bioDomainAccount = "enrolled-biometry-state"
    private let installedFlag = "io.starport.securevault.installed.v1"

    // Storage calls run in order on one queue, so a set() followed by a get()
    // always sees the write. Biometric prompts wait for the user, so they run
    // on their own queue and never hold up storage.
    private let storageQueue = DispatchQueue(label: "io.starport.securevault.storage")
    private let bioQueue = DispatchQueue(label: "io.starport.securevault.biometric")

    private var backgroundedAt: Date?
    private var privacyCover: UIView?
    private var clipboardWork: DispatchWorkItem?

    // MARK: - Lifecycle

    override public func load() {
        wipeKeychainOnFreshInstall()
        let nc = NotificationCenter.default
        nc.addObserver(self, selector: #selector(onDidEnterBackground),
                       name: UIApplication.didEnterBackgroundNotification, object: nil)
        nc.addObserver(self, selector: #selector(onWillEnterForeground),
                       name: UIApplication.willEnterForegroundNotification, object: nil)
        nc.addObserver(self, selector: #selector(onWillResignActive),
                       name: UIApplication.willResignActiveNotification, object: nil)
        nc.addObserver(self, selector: #selector(onDidBecomeActive),
                       name: UIApplication.didBecomeActiveNotification, object: nil)
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
    }

    private func wipeKeychainOnFreshInstall() {
        let defaults = UserDefaults.standard
        if defaults.bool(forKey: installedFlag) { return }
        for service in [dataService, bioService] {
            let q: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
                                    kSecAttrService as String: service]
            SecItemDelete(q as CFDictionary)
        }
        defaults.set(true, forKey: installedFlag)
    }

    @objc private func onDidEnterBackground() {
        backgroundedAt = Date()
        notifyListeners("appBackground", data: [:])
    }

    @objc private func onWillEnterForeground() {
        var ms = 0
        if let at = backgroundedAt {
            ms = max(0, Int(Date().timeIntervalSince(at) * 1000))
        }
        backgroundedAt = nil
        notifyListeners("appForeground", data: ["backgroundedMs": ms])
    }

    // Hide balances and addresses in the app switcher, the nearest iOS has to
    // Android's secure-window flag.
    @objc private func onWillResignActive() {
        DispatchQueue.main.async { [weak self] in
            guard let self = self, self.privacyCover == nil,
                  let view = self.bridge?.viewController?.view else { return }
            let cover = UIVisualEffectView(effect: UIBlurEffect(style: .systemThickMaterialDark))
            cover.frame = view.bounds
            cover.autoresizingMask = [.flexibleWidth, .flexibleHeight]
            view.addSubview(cover)
            self.privacyCover = cover
        }
    }

    @objc private func onDidBecomeActive() {
        DispatchQueue.main.async { [weak self] in
            self?.privacyCover?.removeFromSuperview()
            self?.privacyCover = nil
        }
    }

    // MARK: - Storage (Preferences-shaped)

    @objc func get(_ call: CAPPluginCall) {
        guard let key = call.getString("key"), !key.isEmpty else {
            call.reject("Must provide a key"); return
        }
        storageQueue.async {
            switch self.readData(service: self.dataService, account: key) {
            case .success(let data):
                if let data = data, let s = String(data: data, encoding: .utf8) {
                    call.resolve(["value": s])
                } else {
                    call.resolve(["value": NSNull()])
                }
            case .failure(let status):
                call.reject("Keychain read failed", String(describing: status))
            }
        }
    }

    @objc func set(_ call: CAPPluginCall) {
        guard let key = call.getString("key"), !key.isEmpty else {
            call.reject("Must provide a key"); return
        }
        guard let value = call.getString("value") else {
            call.reject("Must provide a string value"); return
        }
        storageQueue.async {
            let status = self.writeData(Data(value.utf8), service: self.dataService, account: key,
                                        accessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly)
            if status == errSecSuccess { call.resolve() }
            else { call.reject("Keychain write failed", String(status)) }
        }
    }

    @objc func remove(_ call: CAPPluginCall) {
        guard let key = call.getString("key"), !key.isEmpty else {
            call.reject("Must provide a key"); return
        }
        storageQueue.async {
            let status = self.deleteItem(service: self.dataService, account: key)
            if status == errSecSuccess || status == errSecItemNotFound { call.resolve() }
            else { call.reject("Keychain delete failed", String(status)) }
        }
    }

    @objc func clear(_ call: CAPPluginCall) {
        storageQueue.async {
            let s1 = self.deleteItem(service: self.dataService, account: nil)
            // A wallet reset must not leave a saved password behind.
            let s2 = self.deleteItem(service: self.bioService, account: nil)
            let ok: (OSStatus) -> Bool = { $0 == errSecSuccess || $0 == errSecItemNotFound }
            if ok(s1) && ok(s2) { call.resolve() }
            else { call.reject("Keychain clear failed", String(ok(s1) ? s2 : s1)) }
        }
    }

    @objc func keys(_ call: CAPPluginCall) {
        storageQueue.async {
            let q: [String: Any] = [
                kSecClass as String: kSecClassGenericPassword,
                kSecAttrService as String: self.dataService,
                kSecMatchLimit as String: kSecMatchLimitAll,
                kSecReturnAttributes as String: true
            ]
            var out: CFTypeRef?
            let status = SecItemCopyMatching(q as CFDictionary, &out)
            if status == errSecItemNotFound { call.resolve(["keys": [String]()]); return }
            guard status == errSecSuccess, let items = out as? [[String: Any]] else {
                call.reject("Keychain list failed", String(status)); return
            }
            let names = items.compactMap { $0[kSecAttrAccount as String] as? String }.sorted()
            call.resolve(["keys": names])
        }
    }

    // MARK: - Biometrics

    private func biometryName(_ context: LAContext) -> String {
        switch context.biometryType {
        case .faceID: return "face"
        case .touchID: return "fingerprint"
        case LABiometryType.none: return "none"
        default:
            // Optic ID and anything newer: treat like Face ID for wording.
            return "face"
        }
    }

    private func statusName(_ error: NSError?) -> String {
        guard let error = error else { return "SUCCESS" }
        guard let c = LAError.Code(rawValue: error.code) else { return "UNSUPPORTED" }
        switch c {
        case .biometryNotEnrolled: return "NONE_ENROLLED"
        case .biometryNotAvailable: return "NO_HARDWARE"
        case .biometryLockout: return "LOCKOUT"
        case .passcodeNotSet: return "PASSCODE_NOT_SET"
        default: return "UNSUPPORTED"
        }
    }

    private func code(for error: Error) -> String {
        let ns = error as NSError
        if ns.domain == LAErrorDomain, let c = LAError.Code(rawValue: ns.code) {
            switch c {
            case .userCancel, .appCancel, .systemCancel: return "USER_CANCELED"
            case .userFallback: return "NEGATIVE_BUTTON"
            case .biometryNotEnrolled: return "NOT_ENROLLED"
            case .biometryLockout: return "LOCKOUT"
            case .biometryNotAvailable: return "UNAVAILABLE"
            case .passcodeNotSet: return "PASSCODE_NOT_SET"
            case .authenticationFailed: return "AUTH_FAILED"
            default: return "ERROR"
            }
        }
        return "ERROR"
    }

    private func hasBioPassword() -> Bool {
        let quiet = LAContext()
        quiet.interactionNotAllowed = true
        let q: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: bioService,
            kSecAttrAccount as String: bioPasswordAccount,
            kSecReturnAttributes as String: true,
            kSecUseAuthenticationContext as String: quiet
        ]
        var out: CFTypeRef?
        let status = SecItemCopyMatching(q as CFDictionary, &out)
        // An item that needs Face ID answers "interaction not allowed" when we
        // ask without showing the prompt: it is there.
        return status == errSecSuccess || status == errSecInteractionNotAllowed
    }

    @objc func isAvailable(_ call: CAPPluginCall) {
        let context = LAContext()
        var err: NSError?
        _ = context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &err)
        call.resolve(["biometry": biometryName(context)])
    }

    @objc func canAuthenticate(_ call: CAPPluginCall) {
        let context = LAContext()
        var err: NSError?
        let can = context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &err)
        call.resolve([
            "available": can,
            "enabled": can && hasBioPassword(),
            "statusName": statusName(can ? nil : err),
            "biometry": biometryName(context)
        ])
    }

    @objc func authenticate(_ call: CAPPluginCall) {
        let reason = call.getString("reason") ?? "Confirm it's you"
        let context = LAContext()
        context.localizedCancelTitle = "Cancel"
        context.evaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, localizedReason: reason) { ok, error in
            if ok { call.resolve(["ok": true]) }
            else {
                call.resolve(["ok": false, "code": error.map { self.code(for: $0) } ?? "ERROR",
                              "message": error?.localizedDescription ?? ""])
            }
        }
    }

    @objc func enrollBiometric(_ call: CAPPluginCall) {
        guard let password = call.getString("password"), !password.isEmpty else {
            call.resolve(["ok": false, "code": "NO_PASSWORD", "message": "Password missing"]); return
        }
        let context = LAContext()
        context.localizedCancelTitle = "Cancel"
        var err: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &err) else {
            call.resolve(["ok": false, "code": err.map { self.code(for: $0) } ?? "UNAVAILABLE",
                          "message": err?.localizedDescription ?? ""])
            return
        }
        // Ask for Face ID once now, so turning it on is a deliberate act, as on Android.
        let label = context.biometryType == .touchID ? "Touch ID" : "Face ID"
        context.evaluatePolicy(.deviceOwnerAuthenticationWithBiometrics,
                               localizedReason: "Turn on \(label) unlock for Starport") { ok, error in
            guard ok else {
                call.resolve(["ok": false, "code": error.map { self.code(for: $0) } ?? "ERROR",
                              "message": error?.localizedDescription ?? ""])
                return
            }
            self.bioQueue.async {
                var cfErr: Unmanaged<CFError>?
                guard let access = SecAccessControlCreateWithFlags(
                    nil, kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly, .biometryCurrentSet, &cfErr) else {
                    call.resolve(["ok": false, "code": "ERROR", "message": "Could not create access control"])
                    return
                }
                _ = self.deleteItem(service: self.bioService, account: self.bioPasswordAccount)
                let add: [String: Any] = [
                    kSecClass as String: kSecClassGenericPassword,
                    kSecAttrService as String: self.bioService,
                    kSecAttrAccount as String: self.bioPasswordAccount,
                    kSecAttrAccessControl as String: access,
                    kSecValueData as String: Data(password.utf8)
                ]
                let status = SecItemAdd(add as CFDictionary, nil)
                guard status == errSecSuccess else {
                    call.resolve(["ok": false, "code": "STORE_FAILED", "message": String(status)])
                    return
                }
                // Remember which faces/fingers were enrolled, to spot a change later.
                if let domain = context.evaluatedPolicyDomainState {
                    _ = self.writeData(domain, service: self.bioService, account: self.bioDomainAccount,
                                       accessible: kSecAttrAccessibleWhenUnlockedThisDeviceOnly)
                }
                call.resolve(["ok": true])
            }
        }
    }

    @objc func biometricUnlock(_ call: CAPPluginCall) {
        bioQueue.async {
            let context = LAContext()
            context.localizedCancelTitle = "Use password"
            var err: NSError?
            guard context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &err) else {
                let c = err.map { self.code(for: $0) } ?? "UNAVAILABLE"
                call.resolve(["ok": false, "code": c, "message": err?.localizedDescription ?? ""])
                return
            }
            if !self.hasBioPassword() {
                call.resolve(["ok": false, "code": "NO_KEY", "message": "Biometric unlock is not set up"])
                return
            }
            // A face or finger was added or removed since enrolment.
            if case .success(let saved?) = self.readData(service: self.bioService, account: self.bioDomainAccount),
               let now = context.evaluatedPolicyDomainState, saved != now {
                call.resolve(["ok": false, "code": "KEY_INVALIDATED", "message": "Biometric enrolment changed"])
                return
            }
            context.localizedReason = "Unlock Starport"
            let q: [String: Any] = [
                kSecClass as String: kSecClassGenericPassword,
                kSecAttrService as String: self.bioService,
                kSecAttrAccount as String: self.bioPasswordAccount,
                kSecReturnData as String: true,
                kSecUseAuthenticationContext as String: context
            ]
            var out: CFTypeRef?
            let status = SecItemCopyMatching(q as CFDictionary, &out)
            switch status {
            case errSecSuccess:
                if let data = out as? Data, let pw = String(data: data, encoding: .utf8) {
                    call.resolve(["ok": true, "password": pw])
                } else {
                    call.resolve(["ok": false, "code": "BAD_BLOB", "message": "Saved password unreadable"])
                }
            case errSecUserCanceled:
                call.resolve(["ok": false, "code": "USER_CANCELED", "message": "Cancelled"])
            case errSecItemNotFound:
                // With .biometryCurrentSet the item stops answering once the
                // enrolled faces or fingers change.
                call.resolve(["ok": false, "code": "KEY_INVALIDATED", "message": "Saved password no longer available"])
            case errSecAuthFailed:
                call.resolve(["ok": false, "code": "AUTH_FAILED", "message": "Biometric check did not match"])
            default:
                call.resolve(["ok": false, "code": "ERROR", "message": String(status)])
            }
        }
    }

    @objc func disableBiometric(_ call: CAPPluginCall) {
        bioQueue.async {
            _ = self.deleteItem(service: self.bioService, account: nil)
            call.resolve(["ok": true])
        }
    }

    // MARK: - Clipboard

    @objc func clearClipboardAfter(_ call: CAPPluginCall) {
        let ms = max(1000, min(call.getInt("ms") ?? 45000, 10 * 60 * 1000))
        let match = call.getString("match")
        DispatchQueue.main.async {
            let pb = UIPasteboard.general
            self.clipboardWork?.cancel()
            guard let current = pb.string, match == nil || current == match else {
                call.resolve(["ok": true, "armed": false]); return
            }
            // Put the same text back with an expiry and keep it off other Apple
            // devices (Universal Clipboard). iOS removes it at the expiry even if
            // Starport is suspended by then.
            let expiry = Date().addingTimeInterval(Double(ms) / 1000)
            pb.setItems([["public.utf8-plain-text": current]],
                         options: [.expirationDate: expiry, .localOnly: true])
            let changeCount = pb.changeCount
            let work = DispatchWorkItem {
                // Clear only if nothing else was copied since.
                if UIPasteboard.general.changeCount == changeCount {
                    UIPasteboard.general.items = []
                }
            }
            self.clipboardWork = work
            DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(ms), execute: work)
            call.resolve(["ok": true, "armed": true])
        }
    }

    // MARK: - Device integrity (warn only, never block)

    @objc func getDeviceIntegrity(_ call: CAPPluginCall) {
        var reasons: [String] = []
        var emulator = false
        #if targetEnvironment(simulator)
        emulator = true
        reasons.append("running in the iOS Simulator")
        #else
        let paths = [
            "/Applications/Cydia.app", "/Applications/Sileo.app", "/Applications/Zebra.app",
            "/Library/MobileSubstrate/MobileSubstrate.dylib", "/usr/lib/libhooker.dylib",
            "/usr/lib/libsubstitute.dylib", "/usr/sbin/sshd", "/bin/bash", "/etc/apt",
            "/private/var/lib/apt", "/var/jb", "/private/preboot/jb"
        ]
        if let hit = paths.first(where: { FileManager.default.fileExists(atPath: $0) }) {
            reasons.append("jailbreak file found (\(hit))")
        }
        let probe = "/private/starport_integrity_probe.txt"
        if (try? "x".write(toFile: probe, atomically: true, encoding: .utf8)) != nil {
            try? FileManager.default.removeItem(atPath: probe)
            reasons.append("app can write outside its sandbox")
        }
        if let env = getenv("DYLD_INSERT_LIBRARIES"), !String(cString: env).isEmpty {
            reasons.append("code injection library loaded")
        }
        #endif
        call.resolve(["rooted": !reasons.isEmpty, "emulator": emulator, "reasons": reasons])
    }

    // MARK: - App info

    @objc func getAppVersion(_ call: CAPPluginCall) {
        let info = Bundle.main.infoDictionary ?? [:]
        call.resolve([
            "version": info["CFBundleShortVersionString"] as? String ?? "",
            "build": info["CFBundleVersion"] as? String ?? ""
        ])
    }

    @objc func setScreenshotsAllowed(_ call: CAPPluginCall) {
        // iOS gives apps no way to block screenshots. The app-switcher cover
        // above is always on.
        call.resolve(["ok": true, "supported": false])
    }

    // MARK: - Keychain helpers

    private func baseQuery(service: String, account: String?) -> [String: Any] {
        var q: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
                                kSecAttrService as String: service]
        if let account = account { q[kSecAttrAccount as String] = account }
        return q
    }

    private func readData(service: String, account: String) -> Result<Data?, KeychainStatus> {
        var q = baseQuery(service: service, account: account)
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: CFTypeRef?
        let status = SecItemCopyMatching(q as CFDictionary, &out)
        if status == errSecItemNotFound { return .success(nil) }
        guard status == errSecSuccess else { return .failure(KeychainStatus(status)) }
        return .success(out as? Data)
    }

    private func writeData(_ data: Data, service: String, account: String, accessible: CFString) -> OSStatus {
        let q = baseQuery(service: service, account: account)
        let attrs: [String: Any] = [kSecValueData as String: data,
                                    kSecAttrAccessible as String: accessible]
        var status = SecItemUpdate(q as CFDictionary, attrs as CFDictionary)
        if status == errSecItemNotFound {
            var add = q
            add[kSecValueData as String] = data
            add[kSecAttrAccessible as String] = accessible
            status = SecItemAdd(add as CFDictionary, nil)
        }
        return status
    }

    private func deleteItem(service: String, account: String?) -> OSStatus {
        SecItemDelete(baseQuery(service: service, account: account) as CFDictionary)
    }
}

/// An OSStatus carried as an Error so Result can hold it.
struct KeychainStatus: Error, CustomStringConvertible {
    let status: OSStatus
    init(_ status: OSStatus) { self.status = status }
    var description: String { String(status) }
}
