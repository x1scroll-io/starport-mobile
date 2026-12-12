package io.starport.mobile;

import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import androidx.biometric.BiometricManager;
import androidx.biometric.BiometricPrompt;
import androidx.core.content.ContextCompat;
import androidx.core.content.pm.PackageInfoCompat;
import androidx.security.crypto.EncryptedSharedPreferences;
import androidx.security.crypto.MasterKey;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.BufferedReader;
import java.io.File;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Set;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * SecureVault — Android Keystore-backed key/value store + mobile security controls
 * for the Starport wallet.
 *
 * AT-REST ENCRYPTION (Milestone 2, unchanged)
 * -------------------------------------------
 * This is the SECOND layer of encryption at rest. The wallet vault is ALREADY
 * encrypted at the application layer with the user's password (PBKDF2-SHA256 600k
 * + AES-GCM, see vault.ts). This plugin additionally wraps the sensitive keys in
 * EncryptedSharedPreferences backed by an Android-Keystore MasterKey, so an
 * app-private-storage dump yields only Keystore-wrapped ciphertext.
 *
 *   EncryptedSharedPreferences
 *     + MasterKey (AES-256-GCM) whose key material lives in the Android Keystore
 *       (hardware-backed / StrongBox when the device provides it; TEE otherwise).
 *
 * MILESTONE 3 — SECURITY CONTROLS ADDED HERE
 * ------------------------------------------
 *   1. Biometric unlock (fingerprint/face) — see enrollBiometric()/biometricUnlock()
 *      canAuthenticate()/authenticate(). The unlock is a *convenience* wrapper:
 *      the user's vault password is stored AES-GCM-wrapped under a Keystore key
 *      that REQUIRES biometric auth to use. The PASSWORD always still works, so a
 *      missing/failed biometric can never lock the user out.
 *   2. FLAG_SECURE is set in MainActivity (blocks screenshots / screen recording).
 *   3. Auto-lock: lifecycle events (appBackground/appForeground) are pushed to JS
 *      from MainActivity; JS locks the vault (clears chrome.storage.session) and
 *      the wallet re-renders its own unlock screen.
 *   4. Clipboard auto-clear: clearClipboardAfter().
 *   5. Root / emulator detection (warn only): getDeviceIntegrity().
 */
@CapacitorPlugin(name = "SecureVault")
public class SecureVaultPlugin extends Plugin {

    /** Separate file from @capacitor/preferences' "CapacitorStorage" — never mixed. */
    private static final String FILE_NAME = "starport_secure_vault";

    // --- biometric wrapping --------------------------------------------------
    // Alias of the Keystore AES key that wraps the vault password. Requires
    // BIOMETRIC_STRONG auth for EVERY use (validity 0). Invalidated when the
    // user changes biometric enrollment — handled gracefully (re-wrap, never
    // lock out: password is the ultimate fallback).
    private static final String BIO_KEY_ALIAS = "starport_bio_wrap_key";
    private static final String PREF_BIO_WRAPPED = "starport_bio_wrapped";   // JSON {iv,ct} (base64)
    private static final String PREF_BIO_ENABLED = "starport_bio_enabled";   // "1"
    private static final String GCM_TRANSFORM = "AES/GCM/NoPadding";
    private static final int GCM_TAG_BITS = 128;

    // --- lifecycle -----------------------------------------------------------
    private static volatile SecureVaultPlugin sInstance;
    private static volatile long sBackgroundedAt = 0L;

    private SharedPreferences prefs;

    @Override
    public void load() {
        sInstance = this;
    }

    /**
     * Lazy, synchronized init. Plugin methods run on Capacitor's dedicated
     * "CapacitorPlugins" HandlerThread (not the UI thread), and the lock guards
     * against a second concurrent first-call creating the Keystore key twice.
     */
    private synchronized SharedPreferences store() throws Exception {
        if (prefs == null) {
            MasterKey masterKey = new MasterKey.Builder(getContext(), MasterKey.DEFAULT_MASTER_KEY_ALIAS)
                    .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
                    .build();

            prefs = EncryptedSharedPreferences.create(
                    getContext(),
                    FILE_NAME,
                    masterKey,
                    EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                    EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM);
        }
        return prefs;
    }

    // =====================================================================
    // key/value store (unchanged surface, mirrors @capacitor/preferences)
    // =====================================================================

    /**
     * Report the NATIVE app version to the web layer. The wallet's web layer
     * (chrome.runtime.getManifest().version) carries the WEB-LAYER build number,
     * not the store build — the updates screen must show the real app version
     * (versionName) instead. iOS exposes the equivalent (CFBundleShortVersionString)
     * via its own bridge; the shared web layer reads whichever is present.
     */
    @PluginMethod
    public void getAppVersion(PluginCall call) {
        JSObject ret = new JSObject();
        try {
            android.content.pm.PackageInfo info = getContext().getPackageManager()
                    .getPackageInfo(getContext().getPackageName(), 0);
            ret.put("version", info.versionName == null ? "" : info.versionName);
            ret.put("build", PackageInfoCompat.getLongVersionCode(info));
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("getAppVersion failed: " + e.getMessage(), e);
        }
    }

    /**
     * Screenshot escape hatch for testers and support. Production keeps
     * FLAG_SECURE; this clears it (or restores it) for the current session so a
     * tester can capture a screen from a Play-installed build, which cannot be
     * replaced by a no-secure APK without uninstalling and losing the wallet.
     */
    @PluginMethod
    public void setScreenshotsAllowed(PluginCall call) {
        Boolean allow = call.getBoolean("allow", false);
        final boolean on = allow != null && allow;
        getActivity().runOnUiThread(() -> {
            if (on) getActivity().getWindow().clearFlags(android.view.WindowManager.LayoutParams.FLAG_SECURE);
            else getActivity().getWindow().setFlags(
                    android.view.WindowManager.LayoutParams.FLAG_SECURE,
                    android.view.WindowManager.LayoutParams.FLAG_SECURE);
        });
        com.getcapacitor.JSObject r = new com.getcapacitor.JSObject();
        r.put("allowed", on);
        call.resolve(r);
    }

    @PluginMethod
    public void get(PluginCall call) {
        String key = call.getString("key");
        if (key == null) {
            call.reject("Must provide key");
            return;
        }
        try {
            String value = store().getString(key, null);
            JSObject ret = new JSObject();
            ret.put("value", value == null ? JSObject.NULL : value);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("SecureVault get failed: " + e.getMessage(), e);
        }
    }

    @PluginMethod
    public void set(PluginCall call) {
        String key = call.getString("key");
        if (key == null) {
            call.reject("Must provide key");
            return;
        }
        String value = call.getString("value");
        if (value == null) {
            call.reject("Must provide value");
            return;
        }
        try {
            store().edit().putString(key, value).apply();
            call.resolve();
        } catch (Exception e) {
            call.reject("SecureVault set failed: " + e.getMessage(), e);
        }
    }

    @PluginMethod
    public void remove(PluginCall call) {
        String key = call.getString("key");
        if (key == null) {
            call.reject("Must provide key");
            return;
        }
        try {
            store().edit().remove(key).apply();
            call.resolve();
        } catch (Exception e) {
            call.reject("SecureVault remove failed: " + e.getMessage(), e);
        }
    }

    @PluginMethod
    public void keys(PluginCall call) {
        try {
            Set<String> keySet = store().getAll().keySet();
            String[] keys = keySet.toArray(new String[0]);
            JSObject ret = new JSObject();
            ret.put("keys", new JSArray(keys));
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("SecureVault keys failed: " + e.getMessage(), e);
        }
    }

    @PluginMethod
    public void clear(PluginCall call) {
        try {
            Map<String, ?> all = store().getAll();
            SharedPreferences.Editor editor = store().edit();
            for (String k : all.keySet()) {
                editor.remove(k);
            }
            editor.apply();
            call.resolve();
        } catch (Exception e) {
            call.reject("SecureVault clear failed: " + e.getMessage(), e);
        }
    }

    /** Small helper for the JS side / diagnostics: is the backend initialised? */
    @PluginMethod
    public void isAvailable(PluginCall call) {
        try {
            store();
            JSObject ret = new JSObject();
            ret.put("available", true);
            call.resolve(ret);
        } catch (Exception e) {
            JSObject ret = new JSObject();
            ret.put("available", false);
            ret.put("error", String.valueOf(e.getMessage()));
            call.resolve(ret);
        }
    }

    // =====================================================================
    // 1. BIOMETRIC UNLOCK
    // =====================================================================

    /**
     * Report biometric availability WITHOUT prompting. The JS unlock flow uses
     * this to decide whether to offer "Unlock with fingerprint". A device with
     * no enrolled biometric simply returns available=false — the password path
     * is always still shown.
     */
    @PluginMethod
    public void canAuthenticate(PluginCall call) {
        try {
            BiometricManager bm = BiometricManager.from(getContext());
            int strong = bm.canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_STRONG);
            int strongOrCredential = bm.canAuthenticate(
                    BiometricManager.Authenticators.BIOMETRIC_STRONG
                            | BiometricManager.Authenticators.DEVICE_CREDENTIAL);

            JSObject ret = new JSObject();
            ret.put("available", strong == BiometricManager.BIOMETRIC_SUCCESS);
            ret.put("status", strong);
            ret.put("statusName", statusName(strong));
            ret.put("deviceCredentialAvailable", strongOrCredential == BiometricManager.BIOMETRIC_SUCCESS);
            ret.put("enabled", bioEnabled());
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("canAuthenticate failed: " + e.getMessage(), e);
        }
    }

    /**
     * Generic biometric gate (no crypto bound). Resolves {authenticated:true} on
     * success, or {authenticated:false, code, message} on cancel/error — it does
     * NOT reject on user cancel, so callers can fall back to the password.
     */
    @PluginMethod
    public void authenticate(PluginCall call) {
        runBiometricPrompt(call, null, "Unlock Starport", "Confirm it's you", new PromptResult() {
            @Override
            public void onOk(Cipher authorizedCipher) {
                JSObject ret = new JSObject();
                ret.put("authenticated", true);
                call.resolve(ret);
            }

            @Override
            public void onFail(int code, CharSequence message) {
                JSObject ret = new JSObject();
                ret.put("authenticated", false);
                ret.put("code", code);
                ret.put("reason", codeName(code));
                ret.put("message", message == null ? "" : message.toString());
                call.resolve(ret);
            }
        });
    }

    /**
     * Enroll biometric unlock: wrap the supplied vault password under a fresh
     * Keystore key that requires BIOMETRIC_STRONG for every use. The user must
     * pass a biometric prompt to authorise the wrap. If the device has no
     * enrolled biometric this resolves {ok:false, code:'NO_BIOMETRIC'} and JS
     * simply does not enable the feature (password unaffected).
     */
    @PluginMethod
    public void enrollBiometric(PluginCall call) {
        final String password = call.getString("password");
        if (password == null || password.isEmpty()) {
            call.reject("Must provide password");
            return;
        }
        BiometricManager bm = BiometricManager.from(getContext());
        if (bm.canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_STRONG)
                != BiometricManager.BIOMETRIC_SUCCESS) {
            JSObject ret = new JSObject();
            ret.put("ok", false);
            ret.put("code", "NO_BIOMETRIC");
            call.resolve(ret);
            return;
        }

        try {
            // Delete any prior wrapping key so a re-enroll always re-binds cleanly.
            deleteBioKey();
            SecretKey key = getOrCreateBioKey();
            Cipher cipher = newCipher();
            initCipherQuietly(cipher, Cipher.ENCRYPT_MODE, key);

            runBiometricPrompt(call, cipher, "Enable fingerprint unlock",
                    "Confirm to protect your wallet password", new PromptResult() {
                        @Override
                        public void onOk(Cipher authorizedCipher) {
                            try {
                                byte[] ct = authorizedCipher.doFinal(
                                        password.getBytes(StandardCharsets.UTF_8));
                                byte[] iv = authorizedCipher.getIV();
                                String blob = "{\"iv\":\"" + Base64.encodeToString(iv, Base64.NO_WRAP)
                                        + "\",\"ct\":\"" + Base64.encodeToString(ct, Base64.NO_WRAP) + "\"}";
                                store().edit()
                                        .putString(PREF_BIO_WRAPPED, blob)
                                        .putString(PREF_BIO_ENABLED, "1")
                                        .apply();
                                JSObject ret = new JSObject();
                                ret.put("ok", true);
                                call.resolve(ret);
                            } catch (Exception e) {
                                JSObject ret = new JSObject();
                                ret.put("ok", false);
                                ret.put("code", "WRAP_FAILED");
                                ret.put("message", String.valueOf(e.getMessage()));
                                call.resolve(ret);
                            }
                        }

                        @Override
                        public void onFail(int code, CharSequence message) {
                            JSObject ret = new JSObject();
                            ret.put("ok", false);
                            ret.put("code", codeName(code));
                            ret.put("message", message == null ? "" : message.toString());
                            call.resolve(ret);
                        }
                    });
        } catch (Exception e) {
            JSObject ret = new JSObject();
            ret.put("ok", false);
            ret.put("code", "ERROR");
            ret.put("message", String.valueOf(e.getMessage()));
            call.resolve(ret);
        }
    }

    /**
     * Unlock using biometrics: prompt, then decrypt the wrapped vault password
     * with the biometric-bound Keystore key and hand it back to JS (which drives
     * the wallet's ordinary password unlock). Never throws on cancel.
     *
     * Key-invalidation handling (enrollment changed / device restored):
     *   KeyPermanentlyInvalidatedException => delete the wrapped password and
     *   resolve {ok:false, code:'KEY_INVALIDATED'}. JS tells the user to unlock
     *   with the password and (optionally) re-enable biometrics. The vault itself
     *   is NEVER affected, so the user is never locked out.
     */
    @PluginMethod
    public void biometricUnlock(PluginCall call) {
        String blob;
        try {
            blob = store().getString(PREF_BIO_WRAPPED, null);
        } catch (Exception e) {
            blob = null;
        }
        if (blob == null) {
            JSObject ret = new JSObject();
            ret.put("ok", false);
            ret.put("code", "NOT_ENROLLED");
            call.resolve(ret);
            return;
        }

        final String blobFinal = blob;
        try {
            SecretKey key = loadBioKey();
            if (key == null) {
                JSObject ret = new JSObject();
                ret.put("ok", false);
                ret.put("code", "NO_KEY");
                call.resolve(ret);
                return;
            }
            String ivB64 = extractJson(blobFinal, "iv");
            String ctB64 = extractJson(blobFinal, "ct");
            if (ivB64 == null || ctB64 == null) {
                JSObject ret = new JSObject();
                ret.put("ok", false);
                ret.put("code", "BAD_BLOB");
                call.resolve(ret);
                return;
            }
            byte[] iv = Base64.decode(ivB64, Base64.NO_WRAP);
            byte[] ct = Base64.decode(ctB64, Base64.NO_WRAP);

            Cipher cipher = newCipher();
            initCipherQuietly(cipher, Cipher.DECRYPT_MODE, key,
                    new GCMParameterSpec(GCM_TAG_BITS, iv));

            runBiometricPrompt(call, cipher, "Unlock Starport", "Use your fingerprint", new PromptResult() {
                @Override
                public void onOk(Cipher authorizedCipher) {
                    try {
                        byte[] pt = authorizedCipher.doFinal(ct);
                        JSObject ret = new JSObject();
                        ret.put("ok", true);
                        ret.put("password", new String(pt, StandardCharsets.UTF_8));
                        call.resolve(ret);
                    } catch (Exception e) {
                        // The fingerprint auth succeeded but the stored password could
                        // not be unwrapped: the Keystore key is no longer usable (it was
                        // invalidated by an enrollment / device-credential change) or the
                        // wrapped blob is corrupt. Either way the biometric envelope is
                        // dead — forget it so the user is cleanly routed to the password
                        // and can re-enable. This is the "never lock the user out" path.
                        String cls = e.getClass().getName();
                        android.util.Log.i("StarportSec", "biometric unwrap failed: " + cls + ": " + e.getMessage());
                        wipeBiometric();
                        JSObject ret = new JSObject();
                        ret.put("ok", false);
                        ret.put("code", "KEY_INVALIDATED");
                        ret.put("message", cls + ": " + e.getMessage());
                        call.resolve(ret);
                    }
                }

                @Override
                public void onFail(int code, CharSequence message) {
                    JSObject ret = new JSObject();
                    ret.put("ok", false);
                    ret.put("code", codeName(code));
                    ret.put("message", message == null ? "" : message.toString());
                    call.resolve(ret);
                }
            });
        } catch (Exception e) {
            // init() throwing (e.g. KeyPermanentlyInvalidatedException) means the key
            // is unusable — forget the wrap and route the user to the password.
            String cls = e.getClass().getName();
            android.util.Log.i("StarportSec", "biometricUnlock init failed: " + cls + ": " + e.getMessage());
            wipeBiometric();
            JSObject ret = new JSObject();
            ret.put("ok", false);
            ret.put("code", "KEY_INVALIDATED");
            ret.put("message", cls + ": " + e.getMessage());
            call.resolve(ret);
        }
    }

    /** Disable biometric unlock: forget the wrapped password and the Keystore key. */
    @PluginMethod
    public void disableBiometric(PluginCall call) {
        try {
            wipeBiometric();
            call.resolve();
        } catch (Exception e) {
            call.reject("disableBiometric failed: " + e.getMessage(), e);
        }
    }

    // ---- biometric internals ------------------------------------------------

    private interface PromptResult {
        void onOk(Cipher authorizedCipher);
        void onFail(int code, CharSequence message);
    }

    private void runBiometricPrompt(final PluginCall call, final Cipher cipher,
                                    final String title, final String subtitle,
                                    final PromptResult cb) {
        final android.app.Activity activity = getActivity();
        if (activity == null) {
            cb.onFail(0, "no activity");
            return;
        }
        getBridge().executeOnMainThread(() -> {
            try {
                BiometricPrompt.PromptInfo.Builder info = new BiometricPrompt.PromptInfo.Builder()
                        .setTitle(title)
                        .setSubtitle(subtitle)
                        // Biometric-strong only: the wrapped key is BIOMETRIC_STRONG.
                        .setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_STRONG)
                        .setNegativeButtonText("Use password");
                BiometricPrompt prompt = new BiometricPrompt(
                        (androidx.fragment.app.FragmentActivity) activity,
                        ContextCompat.getMainExecutor(getContext()),
                        new BiometricPrompt.AuthenticationCallback() {
                            @Override
                            public void onAuthenticationSucceeded(BiometricPrompt.AuthenticationResult result) {
                                Cipher authorized = cipher;
                                if (result != null && result.getCryptoObject() != null
                                        && result.getCryptoObject().getCipher() != null) {
                                    authorized = result.getCryptoObject().getCipher();
                                }
                                cb.onOk(authorized);
                            }

                            @Override
                            public void onAuthenticationError(int errorCode, CharSequence errString) {
                                cb.onFail(errorCode, errString);
                            }

                            @Override
                            public void onAuthenticationFailed() {
                                // A single bad read — keep the prompt open, do nothing.
                            }
                        });
                if (cipher != null) {
                    prompt.authenticate(info.build(), new BiometricPrompt.CryptoObject(cipher));
                } else {
                    prompt.authenticate(info.build());
                }
            } catch (Exception e) {
                cb.onFail(0, "prompt failed: " + e.getMessage());
            }
        });
    }

    private static String statusName(int status) {
        switch (status) {
            case BiometricManager.BIOMETRIC_SUCCESS: return "SUCCESS";
            case BiometricManager.BIOMETRIC_ERROR_NO_HARDWARE: return "NO_HARDWARE";
            case BiometricManager.BIOMETRIC_ERROR_HW_UNAVAILABLE: return "HW_UNAVAILABLE";
            case BiometricManager.BIOMETRIC_ERROR_NONE_ENROLLED: return "NONE_ENROLLED";
            case BiometricManager.BIOMETRIC_ERROR_SECURITY_UPDATE_REQUIRED: return "SECURITY_UPDATE_REQUIRED";
            case BiometricManager.BIOMETRIC_ERROR_UNSUPPORTED: return "UNSUPPORTED";
            case BiometricManager.BIOMETRIC_STATUS_UNKNOWN: return "UNKNOWN";
            default: return "STATUS_" + status;
        }
    }

    private static String codeName(int code) {
        switch (code) {
            case BiometricPrompt.ERROR_USER_CANCELED: return "USER_CANCELED";
            case BiometricPrompt.ERROR_NEGATIVE_BUTTON: return "NEGATIVE_BUTTON";
            case BiometricPrompt.ERROR_CANCELED: return "CANCELED";
            case BiometricPrompt.ERROR_LOCKOUT: return "LOCKOUT";
            case BiometricPrompt.ERROR_LOCKOUT_PERMANENT: return "LOCKOUT_PERMANENT";
            case BiometricPrompt.ERROR_NO_BIOMETRICS: return "NO_BIOMETRICS";
            case BiometricPrompt.ERROR_HW_UNAVAILABLE: return "HW_UNAVAILABLE";
            case BiometricPrompt.ERROR_NO_DEVICE_CREDENTIAL: return "NO_DEVICE_CREDENTIAL";
            case BiometricPrompt.ERROR_NO_SPACE: return "NO_SPACE";
            case BiometricPrompt.ERROR_TIMEOUT: return "TIMEOUT";
            case BiometricPrompt.ERROR_UNABLE_TO_PROCESS: return "UNABLE_TO_PROCESS";
            case BiometricPrompt.ERROR_VENDOR: return "VENDOR";
            default: return "ERROR_" + code;
        }
    }

    private static Cipher newCipher() throws Exception {
        return Cipher.getInstance(GCM_TRANSFORM);
    }

    /** init() throws UserNotAuthenticatedException for per-use keys — expected. */
    private static void initCipherQuietly(Cipher cipher, int mode, SecretKey key) throws Exception {
        initCipherQuietly(cipher, mode, key, null);
    }

    private static void initCipherQuietly(Cipher cipher, int mode, SecretKey key, GCMParameterSpec spec)
            throws Exception {
        try {
            if (spec != null) {
                cipher.init(mode, key, spec);
            } else {
                cipher.init(mode, key);
            }
        } catch (android.security.keystore.UserNotAuthenticatedException expected) {
            // The key requires a fresh auth; the prompt below authorises this op.
        }
    }

    private SecretKey getOrCreateBioKey() throws Exception {
        KeyStore ks = KeyStore.getInstance("AndroidKeyStore");
        ks.load(null);
        KeyStore.Entry entry = ks.getEntry(BIO_KEY_ALIAS, null);
        if (entry instanceof KeyStore.SecretKeyEntry) {
            return ((KeyStore.SecretKeyEntry) entry).getSecretKey();
        }
        KeyGenerator kg = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        KeyGenParameterSpec spec = new KeyGenParameterSpec.Builder(
                BIO_KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .setUserAuthenticationRequired(true)
                // Per-use auth (validity 0): every wrap/unwrap needs a fresh prompt.
                .setUserAuthenticationParameters(0, KeyProperties.AUTH_BIOMETRIC_STRONG)
                // If the user adds/removes a fingerprint, invalidate the key so the
                // old wrap can't be silently reused. We handle invalidation by
                // re-wrapping after a password unlock; never by locking out.
                .setInvalidatedByBiometricEnrollment(true)
                .build();
        kg.init(spec);
        return kg.generateKey();
    }

    private SecretKey loadBioKey() throws Exception {
        KeyStore ks = KeyStore.getInstance("AndroidKeyStore");
        ks.load(null);
        KeyStore.Entry entry = ks.getEntry(BIO_KEY_ALIAS, null);
        if (entry instanceof KeyStore.SecretKeyEntry) {
            return ((KeyStore.SecretKeyEntry) entry).getSecretKey();
        }
        return null;
    }

    private void deleteBioKey() {
        try {
            KeyStore ks = KeyStore.getInstance("AndroidKeyStore");
            ks.load(null);
            if (ks.containsAlias(BIO_KEY_ALIAS)) {
                ks.deleteEntry(BIO_KEY_ALIAS);
            }
        } catch (Exception ignored) {
        }
    }

    private void wipeBiometric() {
        try {
            store().edit().remove(PREF_BIO_WRAPPED).remove(PREF_BIO_ENABLED).apply();
        } catch (Exception ignored) {
        }
        deleteBioKey();
    }

    private boolean bioEnabled() {
        try {
            return "1".equals(store().getString(PREF_BIO_ENABLED, null));
        } catch (Exception e) {
            return false;
        }
    }

    /** Tiny tolerant JSON field reader (avoids pulling in a JSON dep here). */
    private static String extractJson(String json, String field) {
        if (json == null) return null;
        String needle = "\"" + field + "\"";
        int i = json.indexOf(needle);
        if (i < 0) return null;
        int colon = json.indexOf(':', i + needle.length());
        if (colon < 0) return null;
        int q1 = json.indexOf('"', colon + 1);
        if (q1 < 0) return null;
        int q2 = json.indexOf('"', q1 + 1);
        if (q2 < 0) return null;
        return json.substring(q1 + 1, q2);
    }

    // =====================================================================
    // 4. CLIPBOARD AUTO-CLEAR
    // =====================================================================

    /**
     * Schedule the OS clipboard to be wiped after {ms}. If {match} is provided
     * the clear only happens when the current clipboard text still equals it, so
     * we never destroy something the user copied afterwards.
     */
    @PluginMethod
    public void clearClipboardAfter(PluginCall call) {
        // NB: Capacitor delivers JSON integer numbers as Integer, and getLong()
        // returns the default for an Integer — read as Double then round.
        final Double msD = call.getDouble("ms", 45000d);
        final long ms = msD == null ? 45000L : Math.round(msD);
        final String match = call.getString("match");
        final Context ctx = getContext();
        android.util.Log.i("StarportSec", "clearClipboardAfter scheduling ms=" + ms + " match=" + match);
        getBridge().executeOnMainThread(() -> {
            new Handler(Looper.getMainLooper()).postDelayed(() -> {
                android.util.Log.i("StarportSec", "clearClipboardAfter FIRED");
                boolean matched = false;
                boolean cleared = false;
                String error = null;
                try {
                    ClipboardManager cm =
                            (ClipboardManager) ctx.getSystemService(Context.CLIPBOARD_SERVICE);
                    if (cm != null) {
                        ClipData cd = cm.getPrimaryClip();
                        if (cd != null && cd.getItemCount() > 0) {
                            CharSequence cur = cd.getItemAt(0).coerceToText(ctx);
                            String curS = cur == null ? "" : cur.toString();
                            matched = (match == null || curS.equals(match));
                            if (matched) {
                                wipeClipboard(cm);
                                cleared = true;
                            }
                        }
                    }
                } catch (Exception e) {
                    error = String.valueOf(e.getMessage());
                }
                // Emit evidence so the UI (and the verification harness) can
                // confirm the wipe ran without ever reading the clipboard back.
                try {
                    JSObject ev = new JSObject();
                    ev.put("matched", matched);
                    ev.put("cleared", cleared);
                    if (error != null) ev.put("error", error);
                    android.util.Log.i("StarportSec", "clearClipboardAfter notifying matched=" + matched + " cleared=" + cleared + " err=" + error);
                    notifyListeners("clipboardCleared", ev, true);
                } catch (Exception e) {
                    android.util.Log.i("StarportSec", "notify failed: " + e);
                }
            }, ms);
            call.resolve();
        });
    }

    private void wipeClipboard(ClipboardManager cm) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                cm.clearPrimaryClip();
            } else {
                cm.setPrimaryClip(ClipData.newPlainText("", ""));
            }
        } catch (Exception ignored) {
        }
    }

    // =====================================================================
    // 5. ROOT / EMULATOR DETECTION (warn only — never block)
    // =====================================================================

    @PluginMethod
    public void getDeviceIntegrity(PluginCall call) {
        List<String> reasons = new ArrayList<>();
        boolean rooted = detectRoot(reasons);
        List<String> emu = new ArrayList<>();
        boolean emulator = detectEmulator(emu);

        JSObject ret = new JSObject();
        ret.put("rooted", rooted);
        ret.put("emulator", emulator);
        JSArray arr = new JSArray();
        for (String r : reasons) arr.put(r);
        ret.put("reasons", arr);
        JSArray earr = new JSArray();
        for (String r : emu) earr.put(r);
        ret.put("emulatorReasons", earr);
        call.resolve(ret);
    }

    private boolean detectRoot(List<String> reasons) {
        String[] paths = {
                "/system/app/Superuser.apk", "/sbin/su", "/system/bin/su", "/system/xbin/su",
                "/data/local/xbin/su", "/data/local/bin/su", "/system/sd/xbin/su",
                "/system/bin/failsafe/su", "/data/local/su", "/su/bin/su",
                "/magisk/.core/bin/su", "/sbin/.magisk", "/data/adb/magisk"
        };
        for (String p : paths) {
            try {
                if (new File(p).exists()) {
                    reasons.add("su/magisk path present: " + p);
                }
            } catch (Exception ignored) {
            }
        }
        String[] pkgs = {
                "com.topjohnwu.magisk", "com.koushikdutta.superuser", "eu.chainfire.supersu",
                "com.noshufou.android.su", "com.thirdparty.superuser"
        };
        PackageManager pm = getContext().getPackageManager();
        for (String pkg : pkgs) {
            try {
                pm.getPackageInfo(pkg, 0);
                reasons.add("root manager package installed: " + pkg);
            } catch (Exception ignored) {
            }
        }
        try {
            String tags = Build.TAGS == null ? "" : Build.TAGS;
            if (tags.contains("test-keys")) reasons.add("build signed with test-keys");
            String type = Build.TYPE == null ? "" : Build.TYPE;
            if (type.contains("userdebug") || type.contains("eng")) {
                reasons.add("build type is " + type);
            }
        } catch (Exception ignored) {
        }
        String debuggable = getProp("ro.debuggable");
        if ("1".equals(debuggable)) reasons.add("ro.debuggable=1");
        String secure = getProp("ro.secure");
        if ("0".equals(secure)) reasons.add("ro.secure=0");
        try {
            if (whichSu()) reasons.add("`which su` resolved a su binary");
        } catch (Exception ignored) {
        }
        return !reasons.isEmpty();
    }

    private boolean detectEmulator(List<String> reasons) {
        try {
            if (Build.FINGERPRINT != null
                    && (Build.FINGERPRINT.startsWith("generic")
                        || Build.FINGERPRINT.toLowerCase().contains("emulator"))) {
                reasons.add("fingerprint=" + Build.FINGERPRINT);
            }
            if (Build.MODEL != null
                    && (Build.MODEL.contains("sdk") || Build.MODEL.toLowerCase().contains("emulator")
                        || Build.MODEL.contains("Android SDK built for"))) {
                reasons.add("model=" + Build.MODEL);
            }
            if (Build.HARDWARE != null
                    && (Build.HARDWARE.contains("goldfish") || Build.HARDWARE.contains("ranchu"))) {
                reasons.add("hardware=" + Build.HARDWARE);
            }
            if (Build.PRODUCT != null && Build.PRODUCT.contains("sdk")) {
                reasons.add("product=" + Build.PRODUCT);
            }
        } catch (Exception ignored) {
        }
        return !reasons.isEmpty();
    }

    private boolean whichSu() {
        try {
            Process p = Runtime.getRuntime().exec(new String[]{"which", "su"});
            BufferedReader r = new BufferedReader(new InputStreamReader(p.getInputStream()));
            String line = r.readLine();
            return line != null && !line.trim().isEmpty();
        } catch (Exception e) {
            return false;
        }
    }

    private String getProp(String key) {
        BufferedReader r = null;
        try {
            Process p = Runtime.getRuntime().exec(new String[]{"/system/bin/getprop", key});
            r = new BufferedReader(new InputStreamReader(p.getInputStream()));
            String line = r.readLine();
            return line == null ? "" : line.trim();
        } catch (Exception e) {
            return "";
        } finally {
            if (r != null) try { r.close(); } catch (Exception ignored) {}
        }
    }

    // =====================================================================
    // 3. AUTO-LOCK — lifecycle events pushed to JS from MainActivity
    // =====================================================================

    public static void notifyAppBackground() {
        sBackgroundedAt = System.currentTimeMillis();
        SecureVaultPlugin p = sInstance;
        if (p != null) {
            try {
                JSObject data = new JSObject();
                p.notifyListeners("appBackground", data, true);
            } catch (Exception ignored) {
            }
        }
    }

    public static void notifyAppForeground() {
        long away = sBackgroundedAt > 0 ? (System.currentTimeMillis() - sBackgroundedAt) : 0L;
        sBackgroundedAt = 0L;
        SecureVaultPlugin p = sInstance;
        if (p != null) {
            try {
                JSObject data = new JSObject();
                data.put("backgroundedMs", away);
                p.notifyListeners("appForeground", data, true);
            } catch (Exception ignored) {
            }
        }
    }
}
