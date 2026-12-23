package com.ambient.canvas.overlay;

import android.annotation.SuppressLint;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.net.Uri;
import android.service.dreams.DreamService;
import android.view.ViewGroup;
import android.view.ViewParent;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import androidx.webkit.WebViewAssetLoader;

import org.json.JSONObject;

public class AmbientDreamService extends DreamService
    implements SharedPreferences.OnSharedPreferenceChangeListener {

    /*
     * H7: the dream used to load file:///android_asset/public/index.html. Vite
     * emits <script type="module" crossorigin>, and Chromium loads module
     * scripts in CORS mode, which a file:// page cannot satisfy — so only the
     * black background ever rendered. WebViewAssetLoader serves the same
     * bundled files from a real https origin that never touches the network
     * (appassets.androidplatform.net is intercepted in shouldInterceptRequest
     * and answered from the APK), so the module scripts load normally.
     */
    private static final String ASSET_HOST = WebViewAssetLoader.DEFAULT_DOMAIN;
    private static final String DREAM_URL = "https://" + ASSET_HOST + "/assets/public/index.html?dream=1";

    private WebView dreamWebView;
    private WebViewAssetLoader assetLoader;
    private boolean pageReady = false;

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    public void onAttachedToWindow() {
        super.onAttachedToWindow();
        setInteractive(false);
        setFullscreen(true);
        /*
         * L46: setScreenBright(false) asked the system to dim the backlight on
         * top of the app's own dimming, which already caps the screensaver at
         * 45%. The picture came out far darker than the app intended. The
         * app's own dimming now decides alone.
         */
        setScreenBright(true);

        assetLoader = new WebViewAssetLoader.Builder()
            .setDomain(ASSET_HOST)
            .addPathHandler("/assets/", new WebViewAssetLoader.AssetsPathHandler(this))
            .build();

        dreamWebView = new WebView(this);
        dreamWebView.setBackgroundColor(Color.BLACK);

        WebSettings settings = dreamWebView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setLoadWithOverviewMode(true);
        settings.setUseWideViewPort(true);
        /*
         * L45: the comments said "bundled assets only", but file and content
         * access were switched on and the cache mode preferred the network.
         * With the asset loader neither kind of access is needed, so both are
         * off, and the default cache mode is used.
         */
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);

        dreamWebView.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                return assetLoader.shouldInterceptRequest(request.getUrl());
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                // The screensaver never navigates anywhere.
                Uri url = request.getUrl();
                return url == null || !ASSET_HOST.equals(url.getHost());
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                pageReady = true;
                injectDreamState(view);
            }
        });

        setContentView(dreamWebView);
    }

    /**
     * Hands the last snapshot to the page.
     *
     * L44: the stored JSON used to be pasted straight into a script, so the
     * snapshot ran as code. It is now passed as a quoted string and parsed,
     * so whatever it contains can only ever be data.
     */
    private void injectDreamState(WebView view) {
        if (view == null) return;
        SharedPreferences prefs = getSharedPreferences(MainActivity.DREAM_PREFS, MODE_PRIVATE);
        String json = prefs.getString(MainActivity.DREAM_STATE_KEY, null);
        long updatedAt = prefs.getLong(MainActivity.DREAM_STATE_UPDATED_AT, 0L);
        if (json == null || json.isEmpty()) return;

        String script =
            "(function(){try{" +
            "window.__AMBIENT_DREAM_STATE__=JSON.parse(" + JSONObject.quote(json) + ");" +
            "window.__AMBIENT_DREAM_STATE_AT__=" + updatedAt + ";" +
            "window.dispatchEvent(new Event('ambient-dream-state'));" +
            "}catch(e){}})();";
        view.evaluateJavascript(script, null);
    }

    /**
     * M9: the snapshot used to be injected once, so room-light matching froze
     * at the moment the screensaver started. The main app keeps publishing
     * (only when something actually changes, E7), and every new snapshot is
     * handed to the running screensaver here.
     */
    @Override
    public void onSharedPreferenceChanged(SharedPreferences prefs, String key) {
        if (!MainActivity.DREAM_STATE_KEY.equals(key)) return;
        if (dreamWebView != null && pageReady) injectDreamState(dreamWebView);
    }

    @Override
    public void onDreamingStarted() {
        super.onDreamingStarted();
        getSharedPreferences(MainActivity.DREAM_PREFS, MODE_PRIVATE)
            .registerOnSharedPreferenceChangeListener(this);
        if (dreamWebView != null) {
            pageReady = false;
            dreamWebView.onResume();
            dreamWebView.loadUrl(DREAM_URL);
        }
    }

    @Override
    public void onDreamingStopped() {
        /*
         * AND-16: this used to call pauseTimers(), which is global to every
         * WebView in the process and froze the main app. onPause() is
         * per-WebView and is all that is needed, because onDetachedFromWindow
         * follows and destroys the WebView outright.
         */
        getSharedPreferences(MainActivity.DREAM_PREFS, MODE_PRIVATE)
            .unregisterOnSharedPreferenceChangeListener(this);
        if (dreamWebView != null) {
            dreamWebView.stopLoading();
            dreamWebView.onPause();
        }
        super.onDreamingStopped();
    }

    @Override
    public void onDetachedFromWindow() {
        getSharedPreferences(MainActivity.DREAM_PREFS, MODE_PRIVATE)
            .unregisterOnSharedPreferenceChangeListener(this);
        if (dreamWebView != null) {
            /*
             * AND-16: detach from the real parent before destroy(). E28: this
             * no longer loads about:blank first; destroy() releases the page,
             * and loading a new document just before that was wasted work.
             */
            ViewParent parent = dreamWebView.getParent();
            if (parent instanceof ViewGroup) {
                ((ViewGroup) parent).removeView(dreamWebView);
            }
            dreamWebView.destroy();
            dreamWebView = null;
        }
        super.onDetachedFromWindow();
    }
}
