package ir.nomreh.app;

import android.os.Bundle;
import android.webkit.WebSettings;
import android.webkit.WebView;

import com.getcapacitor.BridgeActivity;

/**
 * The Nomreh app: one WebView that first asks which server to talk to.
 *
 * Nomreh is a platform a school installs on its own host, so the app cannot know that address in
 * advance and must not pretend to. On first launch it opens a small page shipped inside the APK —
 * no network involved — that asks for the address once and checks it before saving it. After that
 * the app opens straight onto that server.
 *
 * Two settings are specific to this product:
 *
 *   - the address is only accepted over https unless it is a local/private host, because a login
 *     form sent over plain http on the public internet is a password in the clear;
 *   - a photographed A4 sheet is a large upload and the import legitimately runs for minutes, so the
 *     WebView keeps storage on and does not second-guess zoom or text size.
 *
 * Capacitor's bridge already provides the camera/file chooser for `<input type="file">`, which is how
 * the sheet gets attached; nothing here reimplements that.
 */
public class MainActivity extends BridgeActivity {

    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        WebView webView = getBridge().getWebView();
        if (webView == null) return;
        WebSettings settings = webView.getSettings();
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setJavaScriptEnabled(true);
        // The app is a full page, not a document viewer: pinch-zoom would fight the layout the
        // product renders for a phone.
        settings.setSupportZoom(false);
        settings.setBuiltInZoomControls(false);
        webView.setBackgroundColor(0xFF0F172A);
    }
}
