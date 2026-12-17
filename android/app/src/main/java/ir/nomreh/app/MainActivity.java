package ir.nomreh.app;

import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.webkit.JavascriptInterface;
import android.webkit.WebSettings;
import android.webkit.WebView;

import com.getcapacitor.BridgeActivity;

import org.json.JSONObject;

/**
 * The phone launches the full Nomreh platform bundled inside this APK.
 *
 * Capacitor first shows the small, offline startup page from the APK. In parallel, LocalNodeRuntime
 * extracts the production app into Android's private files directory and starts the embedded Node.js
 * server on 127.0.0.1. Once its own /health route answers, the same WebView opens the local product.
 * No school-host address, remote Nomreh server, shell or computer is needed.
 */
public class MainActivity extends BridgeActivity {
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private WebView productWebView;
    private final LocalNodeRuntime.StartupCallback startupCallback = new LocalNodeRuntime.StartupCallback() {
        @Override
        public void onProgress(String message) {
            runOnUiThread(() -> updateStartupStatus(message));
        }

        @Override
        public void onReady(String url) {
            runOnUiThread(() -> openProductWhenBootScreenIsReady(url, System.currentTimeMillis() + 15_000L));
        }

        @Override
        public void onFailure(String message) {
            runOnUiThread(() -> showStartupFailure(message, System.currentTimeMillis() + 15_000L));
        }
    };

    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        productWebView = getBridge() == null ? null : getBridge().getWebView();
        if (productWebView == null) return;

        WebSettings settings = productWebView.getSettings();
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setJavaScriptEnabled(true);
        settings.setSupportZoom(false);
        settings.setBuiltInZoomControls(false);
        productWebView.setBackgroundColor(0xFF0F172A);
        productWebView.addJavascriptInterface(new StartupBridge(), "NomrehAndroid");
        LocalNodeRuntime.start(getApplicationContext(), startupCallback);
    }

    private final class StartupBridge {
        @JavascriptInterface
        public void retryPlatform() {
            mainHandler.post(() -> {
                if (!isFinishing()) LocalNodeRuntime.start(getApplicationContext(), startupCallback);
            });
        }
    }

    private void updateStartupStatus(String message) {
        if (productWebView == null) return;
        String quoted = JSONObject.quote(message == null ? "در حال راه‌اندازی سامانه…" : message);
        productWebView.evaluateJavascript(
            "if (window.nomrehSetStatus) window.nomrehSetStatus(" + quoted + ");",
            null
        );
    }

    private void openProductWhenBootScreenIsReady(String url, long deadline) {
        if (productWebView == null || isFinishing()) return;
        productWebView.evaluateJavascript("window.nomrehBootPageLoaded === true", value -> {
            if (productWebView == null || isFinishing()) return;
            if ("true".equals(value) || System.currentTimeMillis() >= deadline) {
                productWebView.loadUrl(url);
            } else {
                mainHandler.postDelayed(() -> openProductWhenBootScreenIsReady(url, deadline), 200L);
            }
        });
    }

    private void showStartupFailure(String message, long deadline) {
        if (productWebView == null || isFinishing()) return;
        productWebView.evaluateJavascript("window.nomrehBootPageLoaded === true", value -> {
            if (productWebView == null || isFinishing()) return;
            if ("true".equals(value) || System.currentTimeMillis() >= deadline) {
                String quoted = JSONObject.quote(message == null ? "راه‌اندازی برنامه روی گوشی ناموفق بود." : message);
                productWebView.evaluateJavascript(
                    "if (window.nomrehStartupFailed) window.nomrehStartupFailed(" + quoted + ");",
                    null
                );
            } else {
                mainHandler.postDelayed(() -> showStartupFailure(message, deadline), 200L);
            }
        });
    }
}
