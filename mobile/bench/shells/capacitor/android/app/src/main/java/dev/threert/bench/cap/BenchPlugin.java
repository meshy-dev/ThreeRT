package dev.threert.bench.cap;

import android.os.Process;
import android.os.SystemClock;
import android.util.Log;
import android.webkit.JavascriptInterface;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import com.getcapacitor.Plugin;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.util.Collections;
import java.util.Locale;

/**
 * Benchmark bridge for the Capacitor shell. Capacitor loads plugins before it loads the page, so
 * load() installs, ahead of any page script, the same globalThis.__bench the other shells provide:
 * a JavaBridge object plus a document-start shim (the mechanism Capacitor uses for its own bridge).
 * Each mark logs one line, {@code [bench] <name> <ms since process start> <json extra or {}>}, to
 * logcat (tag "bench").
 */
@CapacitorPlugin(name = "Bench")
public class BenchPlugin extends Plugin {
    private static final String SHIM =
        "globalThis.__bench={mark(n,e){__benchNative.mark(String(n),JSON.stringify(e===undefined?{}:e))}};";

    @Override
    public void load() {
        getBridge().getWebView().addJavascriptInterface(new Marks(), "__benchNative");
        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            WebViewCompat.addDocumentStartJavaScript(getBridge().getWebView(), SHIM, Collections.singleton("*"));
        } else {
            Log.w("bench", "WebView lacks DOCUMENT_START_SCRIPT; no marks");
        }
    }

    static final class Marks {
        @JavascriptInterface
        public void mark(String name, String extra) {
            double ms = SystemClock.elapsedRealtimeNanos() / 1e6 - Process.getStartElapsedRealtime();
            Log.i("bench", String.format(Locale.ROOT, "[bench] %s %.1f %s", name, ms, extra == null ? "{}" : extra));
        }
    }
}
