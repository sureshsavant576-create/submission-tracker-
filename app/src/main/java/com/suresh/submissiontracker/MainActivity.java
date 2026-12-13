package com.suresh.submissiontracker;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.content.res.Configuration;
import android.graphics.Color;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.SslErrorHandler;
import android.webkit.ValueCallback;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.webkit.JavascriptInterface;
import android.widget.TextView;
import android.widget.Toast;

import java.io.ByteArrayInputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;

public class MainActivity extends Activity {
    private static final String APP_URL = "file:///android_asset/index.html";
    private WebView webView;
    private boolean needsLock = false;
    private boolean retriedLoad = false;
    private String pendingReportContent = null;
    private boolean pickerOpen = false;
    private static final int REPORT_SAVE_REQUEST = 4711;
    private static final int MAX_REPORT_CHARS = 2000000;
    private final Handler handler = new Handler(Looper.getMainLooper());

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        // Keep tracker content out of screenshots, screen recording and the
        // recents thumbnail.
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);

        // Never allow WebView remote debugging, even if the build changes.
        WebView.setWebContentsDebuggingEnabled(false);

        if (!createWebView()) {
            // WebView provider missing/disabled on this phone: explain
            // instead of crashing to the home screen. Data is untouched.
            TextView msg = new TextView(this);
            msg.setText("Submission Tracker could not start because Android "
                    + "System WebView is unavailable on this phone.\n\n"
                    + "Please update or enable \"Android System WebView\" "
                    + "(and Chrome, if present) in the Play Store / Settings, "
                    + "then open the app again. Your data and PIN are not changed.");
            msg.setTextColor(Color.parseColor(isNightMode() ? "#f2f3fa" : "#171a26"));
            msg.setBackgroundColor(Color.parseColor(isNightMode() ? "#10131f" : "#f5f6fa"));
            msg.setGravity(Gravity.CENTER);
            int pad = (int) (24 * getResources().getDisplayMetrics().density);
            msg.setPadding(pad, pad, pad, pad);
            setContentView(msg);
            return;
        }
        setContentView(webView);
        applyThemeColors();

        // Always start on the PIN screen. No WebView state is saved or
        // restored, so a recreated activity cannot resurrect unlocked
        // content; data itself lives in the encrypted vault.
        webView.loadUrl(APP_URL);
    }

    /** Creates and configures the WebView. Returns false if the WebView
        provider is unavailable (constructor throws). */
    private boolean createWebView() {
        WebView wv;
        try {
            wv = new WebView(this);
        } catch (Throwable t) {
            return false;
        }
        webView = wv;
        webView.setLayoutParams(new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT));
        webView.setBackgroundColor(
                Color.parseColor(isNightMode() ? "#10131f" : "#f5f6fa"));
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

        // One narrow bridge: save a generated report file through the
        // system file picker. Navigation is locked to the bundled asset,
        // filename/mime/size are validated natively, no path comes from
        // JS, and no storage permission is needed (user picks location).
        webView.addJavascriptInterface(new ReportBridge(), "ReportSaver");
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
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                retriedLoad = false;
                // The page is up (PIN screen): never stay invisible.
                if (view == webView) view.setVisibility(View.VISIBLE);
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request,
                                        WebResourceError error) {
                super.onReceivedError(view, request, error);
                if (!request.isForMainFrame() || view != webView) return;
                // Main page failed to load: retry once, then offer a
                // manual retry instead of a silent blank screen.
                if (!retriedLoad) {
                    retriedLoad = true;
                    handler.postDelayed(() -> {
                        if (webView != null) webView.loadUrl(APP_URL);
                    }, 400);
                } else if (!isFinishing()) {
                    new AlertDialog.Builder(MainActivity.this)
                            .setTitle("Could not open Submission Tracker")
                            .setMessage("The app page did not load. Your data and PIN are not changed.")
                            .setNegativeButton("Exit", (dialog, which) -> finish())
                            .setPositiveButton("Try again", (dialog, which) -> {
                                retriedLoad = false;
                                if (webView != null) webView.loadUrl(APP_URL);
                            })
                            .show();
                }
            }

            @Override
            public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                // Renderer died (memory pressure / WebView update): the
                // old view would stay blank forever. Recreate it and land
                // back on the PIN screen; vault data is unaffected.
                if (view != webView) return true;
                ViewGroup parent = (ViewGroup) view.getParent();
                if (parent != null) parent.removeView(view);
                view.destroy();
                webView = null;
                needsLock = false;
                retriedLoad = false;
                if (createWebView()) {
                    setContentView(webView);
                    webView.loadUrl(APP_URL);
                } else if (!isFinishing()) {
                    new AlertDialog.Builder(MainActivity.this)
                            .setTitle("Could not open Submission Tracker")
                            .setMessage("Android System WebView stopped. Please reopen the app. "
                                    + "Your data and PIN are not changed.")
                            .setPositiveButton("Exit", (dialog, which) -> finish())
                            .show();
                }
                return true; // handled: do not kill the app process
            }

            @Override
            public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
                handler.cancel(); // never proceed past a TLS error
            }
        });
        return true;
    }

    private boolean isNightMode() {
        int mode = getResources().getConfiguration().uiMode
                & Configuration.UI_MODE_NIGHT_MASK;
        return mode == Configuration.UI_MODE_NIGHT_YES;
    }

    /** Match status/navigation bars and the WebView backdrop to the
        page theme (light/dark follows the system setting). */
    private void applyThemeColors() {
        boolean night = isNightMode();
        int bg = Color.parseColor(night ? "#10131f" : "#f5f6fa");
        getWindow().setStatusBarColor(bg);
        getWindow().setNavigationBarColor(
                Color.parseColor(night ? "#16192a" : "#ffffff"));
        int flags = getWindow().getDecorView().getSystemUiVisibility();
        if (night) {
            flags &= ~View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
            flags &= ~View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
        } else {
            flags |= View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
            flags |= View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
        }
        getWindow().getDecorView().setSystemUiVisibility(flags);
        if (webView != null) webView.setBackgroundColor(bg);
    }

    @Override
    public void onConfigurationChanged(Configuration newConfig) {
        super.onConfigurationChanged(newConfig);
        // uiMode is in configChanges: the page re-themes itself via
        // prefers-color-scheme; just recolour the native chrome.
        applyThemeColors();
    }

    @Override
    protected void onStop() {
        super.onStop();
        if (pickerOpen) return; // system save picker round-trip only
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
        if (webView == null) return;
        if (needsLock) {
            needsLock = false;
            // Lock first, then show. Visibility is restored immediately
            // (and again via a posted fallback) so a missing JS callback
            // can never leave the app opening to an invisible screen.
            // Content was already locked + hidden in onStop, and the
            // page itself lands on the PIN screen.
            webView.evaluateJavascript(
                    "window.__lock && window.__lock()",
                    new ValueCallback<String>() {
                        @Override
                        public void onReceiveValue(String value) {
                            if (webView != null) webView.setVisibility(View.VISIBLE);
                        }
                    });
            webView.setVisibility(View.VISIBLE);
            handler.postDelayed(() -> {
                if (webView != null) webView.setVisibility(View.VISIBLE);
            }, 600);
        } else {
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

    /** Validated report-file saving. Only fixed-pattern filenames and
        CSV/HTML report text up to a size cap are accepted; the user
        chooses the destination in the system picker. */
    public class ReportBridge {
        @JavascriptInterface
        public boolean saveReport(String filename, String mime, String content) {
            if (filename == null || mime == null || content == null) return false;
            if (!filename.matches("^[A-Za-z0-9][A-Za-z0-9._-]{0,79}\\.(csv|html)$")) return false;
            if (filename.contains("..")) return false;
            boolean csv = filename.endsWith(".csv");
            if (csv && !"text/csv".equals(mime)) return false;
            if (!csv && !"text/html".equals(mime)) return false;
            if (content.length() == 0 || content.length() > MAX_REPORT_CHARS) return false;
            if (content.indexOf('\0') >= 0) return false;
            pendingReportContent = content;
            pickerOpen = true;
            runOnUiThread(() -> {
                try {
                    Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
                    intent.addCategory(Intent.CATEGORY_OPENABLE);
                    intent.setType(mime);
                    intent.putExtra(Intent.EXTRA_TITLE, filename);
                    startActivityForResult(intent, REPORT_SAVE_REQUEST);
                } catch (Throwable t) {
                    pickerOpen = false;
                    pendingReportContent = null;
                    Toast.makeText(MainActivity.this,
                            "Could not open the save picker", Toast.LENGTH_LONG).show();
                }
            });
            return true;
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != REPORT_SAVE_REQUEST) return;
        pickerOpen = false;
        String content = pendingReportContent;
        pendingReportContent = null;
        if (resultCode != RESULT_OK || data == null || data.getData() == null
                || content == null) {
            if (content != null) Toast.makeText(this,
                    "Report download cancelled", Toast.LENGTH_SHORT).show();
            return;
        }
        try (OutputStream out = getContentResolver().openOutputStream(data.getData())) {
            if (out == null) throw new IllegalStateException("no stream");
            out.write(content.getBytes(StandardCharsets.UTF_8));
            Toast.makeText(this, "Report saved", Toast.LENGTH_LONG).show();
        } catch (Throwable t) {
            Toast.makeText(this, "Could not save the report", Toast.LENGTH_LONG).show();
        }
    }

    @Override
    protected void onDestroy() {
        handler.removeCallbacksAndMessages(null);
        if (webView != null) {
            webView.stopLoading();
            webView.clearHistory();
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }
}
