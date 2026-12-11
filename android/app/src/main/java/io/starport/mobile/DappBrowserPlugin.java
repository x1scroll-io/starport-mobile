package io.starport.mobile;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Build;
import android.text.InputType;
import android.text.TextUtils;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import android.webkit.GeolocationPermissions;
import android.webkit.PermissionRequest;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.SslErrorHandler;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.HorizontalScrollView;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

import androidx.activity.OnBackPressedCallback;
import androidx.appcompat.app.AlertDialog;
import androidx.webkit.JavaScriptReplyProxy;
import androidx.webkit.WebMessageCompat;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONObject;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

/**
 * DappBrowser — the in-app dApp browser.
 *
 * Browser tabs (one WebView each) are laid over the wallet inside MainActivity
 * (no extra Activity, no manifest entry). The wallet's own provider script is injected
 * into every https page at document start; page requests cross to the wallet
 * as opaque JSON strings and are decided by the wallet's existing
 * permission / approval / signing pipeline. This class never sees a key.
 *
 * Security properties enforced HERE (not in page-reachable JavaScript):
 *   - the origin attached to a request is the WebView's own main-frame origin
 *     (WebMessageListener sourceOrigin), never a value supplied by the page;
 *   - only the main frame of an https page can talk to the wallet;
 *   - only the tab the user is looking at can reach the wallet: requests from
 *     background tabs wait until that tab is selected, so an approval always
 *     belongs to the site on screen;
 *   - a reply can only reach the document that asked (JavaScriptReplyProxy),
 *     and wallet events only reach the origin they were addressed to;
 *   - top-level navigation is https only: no http, file, content, intent or
 *     other app schemes, no localhost, no user-info URLs;
 *   - no file/content access, no mixed content, no popups, no camera / mic /
 *     location grants, TLS errors are never overridden;
 *   - site data lives in its own WebView profile, apart from the wallet's,
 *     where the installed WebView supports profiles.
 *
 * If the installed WebView lacks WebMessageListener or document-start scripts
 * the browser still opens but the wallet bridge stays OFF (open() returns
 * bridge:false). There is deliberately no addJavascriptInterface fallback: it
 * would expose the bridge to every frame with no origin information.
 */
@CapacitorPlugin(name = "DappBrowser")
public class DappBrowserPlugin extends Plugin {

    private static final String JS_OBJECT = "StarportNative";
    private static final String HELLO = "starport:hello";
    private static final String PROFILE = "starport-dapps";
    private static final int MAX_MESSAGE_CHARS = 200_000;   // background.js caps params at 131072
    private static final int MAX_PENDING = 64;
    private static final int MAX_TABS = 6;                  // one WebView each
    private static final int MAX_QUEUED = 32;               // per background tab

    private static final int BG = Color.rgb(11, 16, 38);        // #0B1026
    private static final int PANEL = Color.rgb(20, 27, 60);     // #141B3C
    private static final int BORDER = Color.rgb(42, 49, 96);    // #2A3160
    private static final int ACCENT = Color.rgb(61, 90, 254);   // #3D5AFE
    private static final int TEXT = Color.rgb(232, 234, 246);   // #E8EAF6
    private static final int MUTED = Color.rgb(140, 158, 255);  // #8C9EFF

    private static final class Pending {
        final JavaScriptReplyProxy proxy;
        final int tabId;
        Pending(JavaScriptReplyProxy proxy, int tabId) { this.proxy = proxy; this.tabId = tabId; }
    }

    /** A request held back because its tab was not the one on screen. */
    private static final class Queued {
        final String data;
        final JavaScriptReplyProxy proxy;
        final String origin;
        Queued(String data, JavaScriptReplyProxy proxy, String origin) { this.data = data; this.proxy = proxy; this.origin = origin; }
    }

    private static final class Tab {
        final int id;
        WebView web;
        String url = "";
        int progress = 100;
        JavaScriptReplyProxy eventProxy;      // latest document in this tab
        String eventOrigin;                   // its origin (from the WebView, not the page)
        final ArrayDeque<Queued> queue = new ArrayDeque<>();
        Tab(int id) { this.id = id; }
    }

    // All fields below are touched on the UI thread only.
    private FrameLayout overlay;
    private FrameLayout stage;                // holds one WebView per tab
    private HorizontalScrollView stripScroll;
    private LinearLayout strip;               // tab chips, shown with 2+ tabs
    private EditText address;
    private ProgressBar progress;
    private TextView connChip;                 // connection-state chip in the toolbar
    private TextView backBtn;
    private TextView forwardBtn;
    private OnBackPressedCallback backCallback;
    private final List<Tab> tabs = new ArrayList<>();
    private Tab active;
    private int tabSeq;
    private String script = "";
    private boolean bridgeReady;
    private boolean visible;
    private long seq;
    private final Map<String, Pending> pending = new LinkedHashMap<>();
    private final Set<String> knownHosts = new HashSet<>();   // curated hosts, pushed by the wallet

    // ------------------------------------------------------------ plugin api

    /** open({ url, script }) -> { opened, bridge, tabId }. Loads url in a NEW tab and shows it. */
    @PluginMethod
    public void open(final PluginCall call) {
        final String url = sanitizeUrl(call.getString("url"));
        final String js = call.getString("script", "");
        if (url == null) {
            call.reject("Only https:// sites can be opened.");
            return;
        }
        ui(() -> {
            if (tabs.size() >= MAX_TABS) {
                call.reject(MAX_TABS + " tabs are open. Close one first.");
                return;
            }
            try {
                if (js != null && !js.isEmpty()) script = js;
                if (overlay == null) buildChrome();
                Tab t = createTab();
                setVisible(true);
                activate(t);
                t.web.loadUrl(url);
                JSObject ret = new JSObject();
                ret.put("opened", true);
                ret.put("bridge", bridgeReady);
                ret.put("tabId", t.id);
                call.resolve(ret);
            } catch (RuntimeException e) {
                if (tabs.isEmpty()) teardown(true);
                call.reject("The browser could not be opened: " + e.getMessage());
            }
        });
    }

    /** selectTab({ tabId }) — switch to an open tab and bring the browser to the front. */
    @PluginMethod
    public void selectTab(final PluginCall call) {
        final Integer id = call.getInt("tabId");
        ui(() -> {
            Tab t = id == null ? null : tabById(id);
            if (t == null) {
                call.reject("That tab is no longer open.");
                return;
            }
            setVisible(true);
            activate(t);
            call.resolve();
        });
    }

    /** closeTab({ tabId }) — close one tab; closing the last one closes the browser. */
    @PluginMethod
    public void closeTab(final PluginCall call) {
        final Integer id = call.getInt("tabId");
        ui(() -> {
            Tab t = id == null ? null : tabById(id);
            if (t != null) closeTab(t);
            call.resolve();
        });
    }

    /** Bring a minimised browser back to the front. */
    @PluginMethod
    public void show(final PluginCall call) {
        ui(() -> { if (overlay != null) setVisible(true); call.resolve(); });
    }

    /** Step the browser aside (tabs stay loaded) so the wallet UI is visible. */
    @PluginMethod
    public void hide(final PluginCall call) {
        ui(() -> { if (overlay != null) setVisible(false); call.resolve(); });
    }

    /** Close every tab and the browser. */
    @PluginMethod
    public void close(final PluginCall call) {
        ui(() -> { teardown(true); call.resolve(); });
    }

    /** respond({ rid, payload }) — deliver the wallet's answer to the document that asked. */
    @PluginMethod
    public void respond(final PluginCall call) {
        final String rid = call.getString("rid");
        final String payload = call.getString("payload");
        ui(() -> {
            Pending p = rid == null ? null : pending.remove(rid);
            if (p != null && payload != null) post(p.proxy, payload);
            call.resolve();
        });
    }

    /** emit({ tabId, origin, payload }) — wallet event (accountsChanged, chainChanged) for one tab's origin. */
    @PluginMethod
    public void emit(final PluginCall call) {
        final Integer id = call.getInt("tabId");
        final String origin = call.getString("origin");
        final String payload = call.getString("payload");
        ui(() -> {
            Tab t = id == null ? null : tabById(id);
            if (t != null && t.eventProxy != null && payload != null && origin != null && origin.equals(t.eventOrigin)) {
                post(t.eventProxy, payload);
            }
            call.resolve();
        });
    }

    @PluginMethod
    public void toast(final PluginCall call) {
        final String text = call.getString("text", "");
        ui(() -> { notice(text); call.resolve(); });
    }

    /** setConnection({ text }) — update the toolbar's connection-state chip. */
    @PluginMethod
    public void setConnection(final PluginCall call) {
        final String text = call.getString("text", "Not connected");
        ui(() -> { setConnChip(text); call.resolve(); });
    }

    /** setKnownHosts({ hosts }) — curated hosts the wallet trusts (address-bar risk check). */
    @PluginMethod
    public void setKnownHosts(final PluginCall call) {
        final JSArray arr = call.getArray("hosts");
        ui(() -> {
            knownHosts.clear();
            if (arr != null) {
                try {
                    for (int i = 0; i < arr.length(); i++) {
                        String h = arr.getString(i);
                        if (h != null && !h.isEmpty()) knownHosts.add(h.trim().toLowerCase(Locale.ROOT));
                    }
                } catch (Exception ignored) { }
            }
            call.resolve();
        });
    }

    /** getState() -> { open, visible, bridge, activeId, tabs: [{ id, url, origin }] } */
    @PluginMethod
    public void getState(final PluginCall call) {
        ui(() -> call.resolve(stateObject()));
    }

    private JSObject stateObject() {
        JSObject st = new JSObject();
        boolean open = overlay != null && !tabs.isEmpty();
        st.put("open", open);
        st.put("visible", open && visible);
        st.put("bridge", bridgeReady);
        st.put("activeId", active == null ? 0 : active.id);
        JSArray list = new JSArray();
        for (Tab t : tabs) {
            JSObject o = new JSObject();
            o.put("id", t.id);
            o.put("url", t.url);
            o.put("origin", t.eventOrigin == null ? "" : t.eventOrigin);
            list.put(o);
        }
        st.put("tabs", list);
        return st;
    }

    private void emitState() {
        notifyListeners("state", stateObject());
    }

    /** Pause any playing media in a page. WebView has no mute API; this is it. */
    private void silence(WebView w) {
        if (w == null) return;
        final String js = "(function(){try{document.querySelectorAll('video,audio').forEach(function(m){try{m.pause();m.muted=true;}catch(e){}});}catch(e){}})();";
        w.post(() -> { try { w.evaluateJavascript(js, null); } catch (Exception ignored) { } });
    }

    private Tab tabById(int id) {
        for (Tab t : tabs) if (t.id == id) return t;
        return null;
    }

    // -------------------------------------------------------------- lifecycle

    @Override
    protected void handleOnPause() {
        for (Tab t : tabs) {
            t.web.onPause();
            silence(t.web);
        }
    }

    @Override
    protected void handleOnResume() {
        // Only the tab on screen resumes; background tabs stay paused until chosen.
        if (active != null && active.web != null) {
            active.web.onResume();
        }
    }

    @Override
    protected void handleOnDestroy() {
        teardown(false);
    }

    // ------------------------------------------------------------ page bridge

    /** Page -> wallet. Runs on the UI thread. */
    private void onPageMessage(Tab tab, WebView view, WebMessageCompat message, Uri sourceOrigin,
                               boolean isMainFrame, JavaScriptReplyProxy replyProxy) {
        if (view != tab.web || !isMainFrame || !tabs.contains(tab)) return;
        final String origin = httpsOrigin(sourceOrigin);
        if (origin == null) return;
        final String data;
        try {
            data = message.getData();
        } catch (RuntimeException e) {
            return;                                     // not a string message
        }
        if (data == null) return;

        if (HELLO.equals(data)) {                       // a new document is ready for events
            tab.eventProxy = replyProxy;
            tab.eventOrigin = origin;
            tab.queue.clear();                          // anything held belonged to the previous document
            emitState();
            return;
        }
        if (data.length() > MAX_MESSAGE_CHARS) {
            refuse(replyProxy, data, -32602, "This request is too large for the wallet.");
            return;
        }
        if (tab != active) {                            // background tab: wait until it is on screen
            if (tab.queue.size() >= MAX_QUEUED) {
                refuse(replyProxy, data, -32005, "Too many wallet requests are waiting. Try again.");
                return;
            }
            tab.queue.add(new Queued(data, replyProxy, origin));
            return;
        }
        dispatch(tab, data, replyProxy, origin);
    }

    private void dispatch(Tab tab, String data, JavaScriptReplyProxy replyProxy, String origin) {
        if (pending.size() >= MAX_PENDING) {
            refuse(replyProxy, data, -32005, "Too many wallet requests are waiting. Try again.");
            return;
        }
        final String rid = "n" + (++seq);
        pending.put(rid, new Pending(replyProxy, tab.id));
        JSObject ev = new JSObject();
        ev.put("rid", rid);
        ev.put("tabId", tab.id);
        ev.put("origin", origin);
        ev.put("url", urlFor(tab, origin));
        ev.put("payload", data);
        // Retained: a request is not lost if the wallet page is between loads.
        notifyListeners("rpc", ev, true);
    }

    private static void post(JavaScriptReplyProxy proxy, String payload) {
        try {
            proxy.postMessage(payload);
        } catch (RuntimeException ignored) {
            // the document that asked is gone
        }
    }

    /** Answer a request natively (without involving the wallet) with a JSON-RPC style error. */
    private static void refuse(JavaScriptReplyProxy proxy, String data, int code, String message) {
        if (data.length() > 8 * MAX_MESSAGE_CHARS) return;   // not worth parsing; the page can retry
        try {
            String id = new JSONObject(data).optString("id", "");
            if (id.isEmpty() || id.length() > 64) return;
            JSONObject err = new JSONObject();
            err.put("code", code);
            err.put("message", message);
            JSONObject out = new JSONObject();
            out.put("id", id);
            out.put("error", err);
            post(proxy, out.toString());
        } catch (Exception ignored) {
            // unparseable request: nothing to answer
        }
    }

    /** "https://host[:port]" for an https origin, else null. */
    private static String httpsOrigin(Uri u) {
        if (u == null) return null;
        String scheme = u.getScheme();
        String host = u.getHost();
        if (scheme == null || host == null || host.isEmpty()) return null;
        if (!"https".equals(scheme.toLowerCase(Locale.ROOT))) return null;
        int port = u.getPort();
        String h = host.toLowerCase(Locale.ROOT);
        if (h.indexOf(':') >= 0 && !h.startsWith("[")) h = "[" + h + "]";   // IPv6 literal
        return "https://" + h + (port == -1 || port == 443 ? "" : ":" + port);
    }

    /** The main-frame URL if it still belongs to origin, else the origin root. */
    private static String urlFor(Tab tab, String origin) {
        String u = tab.web == null ? null : tab.web.getUrl();
        if (u != null && origin.equals(httpsOrigin(Uri.parse(u)))) return u;
        return origin + "/";
    }

    // ------------------------------------------------------------------ urls

    private static boolean isLocalHost(String host) {
        if (host == null) return true;
        String h = host.toLowerCase(Locale.ROOT);
        return h.isEmpty() || h.equals("localhost") || h.endsWith(".localhost")
                || h.startsWith("127.") || h.equals("0.0.0.0") || h.equals("::1") || h.equals("[::1]");
    }

    /** Returns a loadable https URL, or null if the input must not be opened. */
    static String sanitizeUrl(String raw) {
        if (raw == null) return null;
        String s = raw.trim();
        if (s.isEmpty() || s.indexOf(' ') >= 0) return null;
        String lower = s.toLowerCase(Locale.ROOT);
        if (lower.startsWith("http://")) s = "https://" + s.substring(7);
        else if (!lower.contains("://")) s = "https://" + s;
        Uri u = Uri.parse(s);
        if (!"https".equalsIgnoreCase(u.getScheme())) return null;
        String host = u.getHost();
        if (host == null || host.indexOf('.') < 0 || isLocalHost(host)) return null;
        if (u.getUserInfo() != null) return null;        // https://trusted.com@evil.com
        return u.toString();
    }

    // -------------------------------------------------------------------- ui

    private void ui(Runnable r) {
        Activity a = getActivity();
        if (a == null) return;
        a.runOnUiThread(r);
    }

    private int dp(int v) {
        return Math.round(TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v,
                getContext().getResources().getDisplayMetrics()));
    }

    private void notice(String text) {
        if (text == null || text.isEmpty()) return;
        Toast.makeText(getContext(), text, Toast.LENGTH_LONG).show();
    }

    private static GradientDrawable pill(int fill, int stroke, int radiusPx, int strokePx) {
        GradientDrawable d = new GradientDrawable();
        d.setColor(fill);
        d.setCornerRadius(radiusPx);
        if (strokePx > 0) d.setStroke(strokePx, stroke);
        return d;
    }

    private TextView button(String label, String description, View.OnClickListener onClick) {
        TextView b = new TextView(getContext());
        b.setText(label);
        b.setContentDescription(description);
        b.setTextColor(TEXT);
        b.setTextSize(TypedValue.COMPLEX_UNIT_SP, 20);
        b.setGravity(Gravity.CENTER);
        b.setMinWidth(dp(48));
        b.setMinHeight(dp(44));
        b.setClickable(true);
        b.setFocusable(true);
        b.setOnClickListener(onClick);
        return b;
    }

    @SuppressLint("SetJavaScriptEnabled")
    private Tab createTab() {
        final Tab tab = new Tab(++tabSeq);

        // The profile must be chosen before anything else touches the WebView.
        final WebView web = new WebView(getActivity());
        tab.web = web;
        if (WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
            try {
                WebViewCompat.setProfile(web, PROFILE);   // site cookies/storage apart from the wallet's
            } catch (RuntimeException ignored) {
                // stays on the default profile; origin isolation still applies
            }
        }
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setUseWideViewPort(true);
        s.setLoadWithOverviewMode(true);
        s.setBuiltInZoomControls(true);
        s.setDisplayZoomControls(false);
        s.setSupportMultipleWindows(false);               // target=_blank loads in place
        s.setJavaScriptCanOpenWindowsAutomatically(false);
        s.setMediaPlaybackRequiresUserGesture(true);
        s.setGeolocationEnabled(false);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        if (Build.VERSION.SDK_INT >= 26) {
            web.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS);
        }
        web.setBackgroundColor(Color.WHITE);

        bridgeReady = false;
        if (!script.isEmpty()
                && WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)
                && WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            // "*" + checks in onPageMessage (https, main frame). The injected
            // script refuses to run anywhere else as well.
            Set<String> anyOrigin = Collections.singleton("*");
            WebViewCompat.addWebMessageListener(web, JS_OBJECT, anyOrigin,
                    (view, message, sourceOrigin, isMainFrame, replyProxy) ->
                            onPageMessage(tab, view, message, sourceOrigin, isMainFrame, replyProxy));
            WebViewCompat.addDocumentStartJavaScript(web, script, anyOrigin);
            bridgeReady = true;
        }

        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri u = request.getUrl();
                String scheme = u.getScheme() == null ? "" : u.getScheme().toLowerCase(Locale.ROOT);
                boolean main = request.isForMainFrame();
                if ("https".equals(scheme)) {
                    if (main && (isLocalHost(u.getHost()) || u.getUserInfo() != null)) {
                        notice("Blocked: this address is not allowed in the wallet browser.");
                        return true;
                    }
                    return false;
                }
                if (!main && ("about".equals(scheme) || "blob".equals(scheme) || "data".equals(scheme))) {
                    return false;                         // ordinary sub-frame documents
                }
                if (main) {
                    notice("http".equals(scheme)
                            ? "Blocked an insecure (http) page."
                            : "Blocked a link that opens outside the wallet browser.");
                }
                return true;
            }

            @Override
            public void onPageStarted(WebView view, String url, Bitmap favicon) {
                setTabUrl(tab, url);
            }

            @Override
            public void doUpdateVisitedHistory(WebView view, String url, boolean isReload) {
                setTabUrl(tab, url);                      // also covers in-page (SPA) navigation
                if (tab == active) syncNav();
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                if (tab == active) syncNav();
            }

            @Override
            public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
                handler.cancel();                         // never proceed past a certificate error
                notice("Blocked: this site's security certificate is not valid.");
            }

            @Override
            public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                if (tabs.contains(tab)) {                 // keep the wallet alive if a page crashes
                    closeTab(tab);
                    notice("A page stopped working and its tab was closed.");
                }
                return true;
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onProgressChanged(WebView view, int newProgress) {
                tab.progress = newProgress;
                if (tab == active) syncProgress();
            }

            @Override
            public void onPermissionRequest(PermissionRequest request) {
                request.deny();                           // camera / mic / protected media
            }

            @Override
            public void onGeolocationPermissionsShowPrompt(String origin, GeolocationPermissions.Callback callback) {
                callback.invoke(origin, false, false);
            }
        });

        web.setVisibility(View.GONE);
        stage.addView(web, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        tabs.add(tab);
        return tab;
    }

    /** Put one tab on screen. Requests it made while in the background are released now. */
    private void activate(Tab t) {
        if (active != t) {
            if (active != null && active.web != null) {
                // A hidden WebView keeps running: timers, rAF, WebGL and audio.
                // Background tabs must be paused and silenced, or a site with a
                // soundtrack keeps playing after you navigate away.
                active.web.setVisibility(View.GONE);
                active.web.onPause();
                silence(active.web);
            }
            active = t;
            hideKeyboard();
            setConnChip("Not connected");   // reset until the wallet reports this tab's grants
            if (address != null) address.clearFocus();
        }
        t.web.setVisibility(View.VISIBLE);
        // A paused WebView freezes timers, so a page that was mid-operation
        // wakes up believing no time passed and shows stale progress. Tell it
        // it became visible again; well-behaved SPAs re-poll on this event.
        t.web.post(() -> {
            try {
                t.web.evaluateJavascript(
                    "(function(){try{window.dispatchEvent(new Event('focus'));" +
                    "document.dispatchEvent(new Event('visibilitychange'));" +
                    "window.dispatchEvent(new Event('resume'));}catch(e){}})();", null);
            } catch (Exception ignored) { }
        });
        showUrl(t.url);
        syncProgress();
        syncNav();
        rebuildStrip();
        emitState();
        while (active == t && !t.queue.isEmpty()) {
            Queued q = t.queue.poll();
            dispatch(t, q.data, q.proxy, q.origin);
        }
    }

    private void closeTab(Tab t) {
        int index = tabs.indexOf(t);
        if (index < 0) return;
        if (tabs.size() == 1) {
            teardown(true);
            return;
        }
        tabs.remove(index);
        destroyTab(t);
        if (active == t) {
            active = null;
            activate(tabs.get(Math.min(index, tabs.size() - 1)));
        } else {
            rebuildStrip();
            emitState();
        }
    }

    private void destroyTab(Tab t) {
        final int id = t.id;
        pending.values().removeIf(p -> p.tabId == id);
        t.queue.clear();
        t.eventProxy = null;
        t.eventOrigin = null;
        WebView w = t.web;
        t.web = null;
        if (w == null) return;
        try {
            // Navigate away before destroying: destroy() alone can leave a
            // media session alive long enough that audio continues.
            w.stopLoading();
            silence(w);
            w.loadUrl("about:blank");
            w.onPause();
            if (w.getParent() instanceof ViewGroup) ((ViewGroup) w.getParent()).removeView(w);
            w.destroy();
        } catch (RuntimeException ignored) {
            // already gone (renderer crash)
        }
    }

    private void setTabUrl(Tab tab, String url) {
        String next = url == null ? "" : url;
        boolean hostChanged = !hostLabel(next).equals(hostLabel(tab.url));
        tab.url = next;
        if (tab == active) showUrl(next);
        if (hostChanged) {
            rebuildStrip();
            emitState();
        }
    }

    /** One chip per open tab: tap the name to switch, the cross to close. Hidden with a single tab. */
    private void rebuildStrip() {
        if (strip == null) return;
        strip.removeAllViews();
        stripScroll.setVisibility(tabs.size() > 1 ? View.VISIBLE : View.GONE);
        if (tabs.size() < 2) return;
        for (final Tab t : tabs) {
            boolean on = t == active;
            LinearLayout chip = new LinearLayout(getContext());
            chip.setOrientation(LinearLayout.HORIZONTAL);
            chip.setGravity(Gravity.CENTER_VERTICAL);
            chip.setBackground(pill(on ? ACCENT : PANEL, on ? ACCENT : BORDER, dp(16), dp(1)));

            String host = hostLabel(t.url);
            TextView label = new TextView(getContext());
            label.setText(host.isEmpty() ? "New tab" : host);
            label.setContentDescription("Switch to " + (host.isEmpty() ? "new tab" : host));
            label.setTextColor(on ? Color.WHITE : TEXT);
            label.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
            label.setSingleLine(true);
            label.setEllipsize(TextUtils.TruncateAt.END);
            label.setMaxWidth(dp(150));
            label.setGravity(Gravity.CENTER_VERTICAL);
            label.setMinHeight(dp(34));
            label.setPadding(dp(12), 0, dp(4), 0);
            label.setClickable(true);
            label.setOnClickListener(v -> { if (tabs.contains(t)) activate(t); });
            chip.addView(label);

            TextView x = new TextView(getContext());
            x.setText("\u00D7");
            x.setContentDescription("Close " + (host.isEmpty() ? "tab" : host));
            x.setTextColor(on ? Color.WHITE : MUTED);
            x.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16);
            x.setGravity(Gravity.CENTER);
            x.setMinWidth(dp(34));
            x.setMinHeight(dp(34));
            x.setClickable(true);
            x.setOnClickListener(v -> closeTab(t));
            chip.addView(x);

            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            lp.setMargins(0, 0, dp(6), 0);
            strip.addView(chip, lp);
        }
    }

    private void buildChrome() {
        final Activity activity = getActivity();
        final Context ctx = activity;

        overlay = new FrameLayout(ctx);
        overlay.setBackgroundColor(BG);
        overlay.setClickable(true);                       // swallow touches meant for the wallet below

        LinearLayout column = new LinearLayout(ctx);
        column.setOrientation(LinearLayout.VERTICAL);

        LinearLayout top = new LinearLayout(ctx);
        top.setOrientation(LinearLayout.HORIZONTAL);
        top.setGravity(Gravity.CENTER_VERTICAL);
        top.setPadding(dp(4), dp(4), dp(8), dp(4));
        top.addView(button("\u00D7", "Close this tab", v -> { if (active != null) closeTab(active); }));

        address = new EditText(ctx);
        address.setSingleLine(true);
        address.setTextColor(TEXT);
        address.setHintTextColor(MUTED);
        address.setHint("Site address");
        address.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        address.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI
                | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        address.setImeOptions(EditorInfo.IME_ACTION_GO | EditorInfo.IME_FLAG_NO_EXTRACT_UI);
        address.setSelectAllOnFocus(true);
        address.setBackground(pill(PANEL, BORDER, dp(10), dp(1)));
        address.setPadding(dp(12), dp(8), dp(12), dp(8));
        address.setOnEditorActionListener((v, actionId, event) -> {
            boolean enter = event != null && event.getKeyCode() == KeyEvent.KEYCODE_ENTER
                    && event.getAction() == KeyEvent.ACTION_DOWN;
            if (actionId == EditorInfo.IME_ACTION_GO || actionId == EditorInfo.IME_ACTION_DONE || enter) {
                navigateFromBar();
                return true;
            }
            return false;
        });
        // Unfocused: host only (what the user must check before approving).
        // Focused: the full URL, ready to edit.
        address.setOnFocusChangeListener((v, focused) -> {
            String url = active == null ? "" : active.url;
            ((EditText) v).setText(focused ? url : hostLabel(url));
        });
        top.addView(address, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        column.addView(top, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        // Connection-state chip: whether the site on screen can see the wallet.
        LinearLayout connRow = new LinearLayout(ctx);
        connRow.setOrientation(LinearLayout.HORIZONTAL);
        connRow.setPadding(dp(10), dp(2), dp(10), dp(2));
        connChip = new TextView(ctx);
        connChip.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
        connChip.setGravity(Gravity.CENTER_VERTICAL);
        connChip.setPadding(dp(10), dp(3), dp(10), dp(3));
        connChip.setMinHeight(dp(22));
        connRow.addView(connChip);
        setConnChip("Not connected");
        column.addView(connRow, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        stripScroll = new HorizontalScrollView(ctx);
        stripScroll.setHorizontalScrollBarEnabled(false);
        stripScroll.setVisibility(View.GONE);
        strip = new LinearLayout(ctx);
        strip.setOrientation(LinearLayout.HORIZONTAL);
        strip.setPadding(dp(8), 0, dp(2), dp(6));
        stripScroll.addView(strip, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        column.addView(stripScroll, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        progress = new ProgressBar(ctx, null, android.R.attr.progressBarStyleHorizontal);
        progress.setMax(100);
        progress.setVisibility(View.GONE);
        column.addView(progress, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(3)));

        stage = new FrameLayout(ctx);
        column.addView(stage, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        LinearLayout bottom = new LinearLayout(ctx);
        bottom.setOrientation(LinearLayout.HORIZONTAL);
        bottom.setGravity(Gravity.CENTER_VERTICAL);
        bottom.setPadding(dp(4), dp(2), dp(8), dp(2));
        backBtn = button("\u2039", "Back", v -> { if (active != null && active.web.canGoBack()) active.web.goBack(); });
        forwardBtn = button("\u203A", "Forward", v -> { if (active != null && active.web.canGoForward()) active.web.goForward(); });
        TextView reload = button("\u21BB", "Reload", v -> { if (active != null) active.web.reload(); });
        TextView plus = button("+", "New tab", v -> {
            if (tabs.size() >= MAX_TABS) {
                notice(MAX_TABS + " tabs are open. Close one first.");
                return;
            }
            setVisible(false);                            // the wallet's launcher picks the site
            notifyListeners("launcher", new JSObject());
        });
        bottom.addView(backBtn);
        bottom.addView(forwardBtn);
        bottom.addView(reload);
        bottom.addView(plus);
        View spacer = new View(ctx);
        bottom.addView(spacer, new LinearLayout.LayoutParams(0, 1, 1f));
        TextView wallet = button("Wallet", "Show the wallet, keep tabs open", v -> setVisible(false));
        wallet.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        wallet.setTypeface(Typeface.DEFAULT_BOLD);
        wallet.setTextColor(Color.WHITE);
        wallet.setBackground(pill(ACCENT, ACCENT, dp(18), 0));
        wallet.setPadding(dp(16), 0, dp(16), 0);
        wallet.setMinHeight(dp(36));
        bottom.addView(wallet, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(36)));
        column.addView(bottom, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        overlay.addView(column, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        // Keep the bars clear of the status bar, navigation bar, cutout and keyboard
        // whether or not the activity draws edge to edge.
        overlay.setOnApplyWindowInsetsListener((v, insets) -> {
            v.post(this::fitSystemBars);
            return insets;
        });
        overlay.addOnLayoutChangeListener((v, l, t, r, b, ol, ot, or, ob) -> fitSystemBars());

        activity.addContentView(overlay, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        overlay.requestApplyInsets();

        if (backCallback == null) {
            backCallback = new OnBackPressedCallback(false) {
                @Override
                public void handleOnBackPressed() {
                    // Back never closes a tab: step back in the page, else show the wallet.
                    if (active != null && active.web != null && active.web.canGoBack()) active.web.goBack();
                    else setVisible(false);
                }
            };
            getActivity().getOnBackPressedDispatcher().addCallback(getActivity(), backCallback);
        }
    }

    /** Pad the overlay by whatever part of the system bars / keyboard still overlaps it. */
    private void fitSystemBars() {
        if (overlay == null) return;
        WindowInsets wi = overlay.getRootWindowInsets();
        if (wi == null) return;
        int l, t, r, b;
        if (Build.VERSION.SDK_INT >= 30) {
            android.graphics.Insets i = wi.getInsets(WindowInsets.Type.systemBars()
                    | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
            l = i.left; t = i.top; r = i.right; b = i.bottom;
        } else {
            l = wi.getSystemWindowInsetLeft(); t = wi.getSystemWindowInsetTop();
            r = wi.getSystemWindowInsetRight(); b = wi.getSystemWindowInsetBottom();
        }
        View root = overlay.getRootView();
        int[] loc = new int[2];
        overlay.getLocationInWindow(loc);
        int padL = Math.max(0, l - loc[0]);
        int padT = Math.max(0, t - loc[1]);
        int padR = Math.max(0, r - (root.getWidth() - (loc[0] + overlay.getWidth())));
        int padB = Math.max(0, b - (root.getHeight() - (loc[1] + overlay.getHeight())));
        if (padL != overlay.getPaddingLeft() || padT != overlay.getPaddingTop()
                || padR != overlay.getPaddingRight() || padB != overlay.getPaddingBottom()) {
            overlay.setPadding(padL, padT, padR, padB);
        }
    }

    private static String hostLabel(String url) {
        if (url == null || url.isEmpty()) return "";
        String host = Uri.parse(url).getHost();
        return host == null ? url : host;
    }

    private void showUrl(String url) {
        if (address != null && !address.hasFocus()) address.setText(hostLabel(url));
    }

    private void syncProgress() {
        if (progress == null || active == null) return;
        progress.setProgress(active.progress);
        progress.setVisibility(active.progress >= 100 ? View.GONE : View.VISIBLE);
    }

    private void syncNav() {
        if (active == null || active.web == null || backBtn == null) return;
        backBtn.setAlpha(active.web.canGoBack() ? 1f : 0.35f);
        forwardBtn.setAlpha(active.web.canGoForward() ? 1f : 0.35f);
    }

    private void setConnChip(String text) {
        if (connChip == null) return;
        if (text == null) text = "Not connected";
        connChip.setText(text);
        boolean connected = text.startsWith("Connected");
        connChip.setTextColor(connected ? Color.rgb(20, 241, 149) : MUTED);
        connChip.setBackground(pill(connected ? Color.rgb(12, 40, 28) : PANEL,
                connected ? Color.rgb(20, 241, 149) : BORDER, dp(12), dp(1)));
    }

    private void navigateFromBar() {
        String url = sanitizeUrl(address.getText().toString());
        if (url == null || active == null) {
            notice("Enter an https:// site address.");
            return;
        }
        hideKeyboard();
        address.clearFocus();
        final Tab tab = active;
        final String target = url;
        String host = Uri.parse(url).getHost();
        final String fhost = host == null ? "" : host.toLowerCase(Locale.ROOT);
        if (!fhost.isEmpty() && !knownHosts.contains(fhost)) {
            new AlertDialog.Builder(getActivity())
                    .setMessage("You're opening a site Starport doesn't know. Only continue if you trust it.")
                    .setNegativeButton("Cancel", null)
                    .setPositiveButton("Continue", (d, w) -> tab.web.loadUrl(target))
                    .show();
            return;
        }
        tab.web.loadUrl(target);
    }

    private void hideKeyboard() {
        if (address == null) return;
        InputMethodManager imm = (InputMethodManager) getContext().getSystemService(Context.INPUT_METHOD_SERVICE);
        if (imm != null) imm.hideSoftInputFromWindow(address.getWindowToken(), 0);
    }

    private void setVisible(boolean show) {
        if (overlay == null) return;
        boolean changed = visible != show;
        visible = show;
        overlay.setVisibility(show ? View.VISIBLE : View.GONE);
        if (backCallback != null) backCallback.setEnabled(show);
        if (show) {
            overlay.bringToFront();
        } else {
            hideKeyboard();
            address.clearFocus();
        }
        if (changed) emitState();
    }

    private void teardown(boolean notify) {
        boolean was = overlay != null || !tabs.isEmpty();
        if (backCallback != null) backCallback.setEnabled(false);
        hideKeyboard();
        List<Tab> all = new ArrayList<>(tabs);
        tabs.clear();
        active = null;
        for (Tab t : all) destroyTab(t);
        pending.clear();
        bridgeReady = false;
        visible = false;
        if (overlay != null && overlay.getParent() instanceof ViewGroup) {
            ((ViewGroup) overlay.getParent()).removeView(overlay);
        }
        overlay = null;
        stage = null;
        strip = null;
        stripScroll = null;
        address = null;
        progress = null;
        connChip = null;
        backBtn = null;
        forwardBtn = null;
        if (notify && was) emitState();
    }
}
