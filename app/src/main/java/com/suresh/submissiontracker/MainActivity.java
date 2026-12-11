package com.suresh.submissiontracker;

import android.app.Activity;
import android.app.AlertDialog;
import android.graphics.Color;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Build;
import android.os.Bundle;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.webkit.SslErrorHandler;
import android.webkit.ValueCallback;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import java.io.ByteArrayInputStream;
import java.nio.charset.StandardCharsets;

public class MainActivity extends Activity {
    private static final String APP_URL = "file:///android_asset/index.html";
    private WebView webView;
    private boolean needsLock = false;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        // Keep tracker content out of screenshots, screen recording and the
        // recents thumbnail.
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);

        // Never allow WebView remote debugging, even if the build changes.
        WebView.setWebContentsDebuggingEnabled(false);

        webView = new WebView(this);
        webView.setLayoutParams(new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT));
        webView.setBackgroundColor(Color.parseColor("#0f1220"));
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            webView.setImportantForAutofill(
                    View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS);
        }

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);       // the bundled app needs it
        settings.setDomStorageEnabled(true);       // encrypted vault in localStorage
        settings.setDatabaseEnabled(false);        // legacy WebSQL: unused
        // The app is a single bundled asset. It must never read arbitrary
        // files, content providers, or other origins, and never reach the
        // network (the app also holds no INTERNET permission).
        settings.setAllowFileAccess(true);         // required for android_asset
        settings.setAllowFileAccessFromFileURLs(false);
        settings.setAllowUniversalAccessFromFileURLs(false);
        settings.setAllowContentAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setBlockNetworkLoads(true);
        settings.setBlockNetworkImage(true);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        settings.setSupportMultipleWindows(false);
        settings.setGeolocationEnabled(false);
        settings.setMediaPlaybackRequiresUserGesture(true);
        settings.setSaveFormData(false);
        settings.setCacheMode(WebSettings.LOAD_NO_CACHE);
        settings.setLoadWithOverviewMode(true);
        settings.setUseWideViewPort(true);
        settings.setSupportZoom(false);
        settings.setBuiltInZoomControls(false);
        settings.setDisplayZoomControls(false);
        settings.setTextZoom(100);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            settings.setSafeBrowsingEnabled(true);
        }

        // No JavaScript bridge is exposed (no addJavascriptInterface).
        webView.setWebViewClient(new WebViewClient() {
            private boolean isAppUrl(String url) {
                return url != null && (url.equals(APP_URL) || url.startsWith(APP_URL + "#"));
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                // Block every navigation away from the bundled page.
                return !isAppUrl(request.getUrl().toString());
            }

            @SuppressWarnings("deprecation")
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                return !isAppUrl(url);
            }

            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (isAppUrl(uri.toString())) return null; // serve the asset
                // Refuse subresource loads (scripts, images, favicon, ...)
                // from anywhere else.
                return new WebResourceResponse(
                        "text/plain", "utf-8", 404, "Not Found", null,
                        new ByteArrayInputStream("".getBytes(StandardCharsets.UTF_8)));
            }

            @Override
            public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
                handler.cancel(); // never proceed past a TLS error
            }
        });
        setContentView(webView);

        // Always start on the PIN screen. No WebView state is saved or
        // restored, so a recreated activity cannot resurrect unlocked
        // content; data itself lives in the encrypted vault.
        webView.loadUrl(APP_URL);
    }

    @Override
    protected void onStop() {
        super.onStop();
        // App backgrounded: hide content immediately and lock. The hide
        // covers the gap before JS runs; onResume re-locks before showing.
        needsLock = true;
        if (webView != null) {
            webView.setVisibility(View.INVISIBLE);
            webView.evaluateJavascript(
                    "window.__lock && window.__lock()", null);
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (needsLock && webView != null) {
            needsLock = false;
            webView.evaluateJavascript(
                    "window.__lock && window.__lock()",
                    new ValueCallback<String>() {
                        @Override
                        public void onReceiveValue(String value) {
                            webView.setVisibility(View.VISIBLE);
                        }
                    });
        } else if (webView != null) {
            webView.setVisibility(View.VISIBLE);
        }
    }

    @Override
    public void onBackPressed() {
        if (webView == null) {
            super.onBackPressed();
            return;
        }
        // Let the web app handle back (close modal / go up a level) first.
        webView.evaluateJavascript(
                "(window.__back && window.__back()) || 'exit'",
                new ValueCallback<String>() {
                    @Override
                    public void onReceiveValue(String value) {
                        if (value != null && value.contains("handled")) return;
                        if (value != null && value.contains("locked")) {
                            finish();
                            return;
                        }
                        new AlertDialog.Builder(MainActivity.this)
                                .setTitle("Exit Submission Tracker?")
                                .setMessage("Your data is saved on this phone.")
                                .setNegativeButton("Stay", null)
                                .setPositiveButton("Exit", (dialog, which) -> finish())
                                .show();
                    }
                });
    }

    @Override
    protected void onDestroy() {
        if (webView != null) {
            webView.stopLoading();
            webView.clearHistory();
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }
}
