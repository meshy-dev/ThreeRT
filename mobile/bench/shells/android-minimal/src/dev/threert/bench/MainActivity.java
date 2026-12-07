package dev.threert.bench;

import android.app.Activity;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.os.Process;
import android.os.SystemClock;
import android.util.Log;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.HashMap;
import java.util.Map;

/**
 * The smallest reasonable Android WebView shell: one Activity, one android.webkit.WebView, the
 * app's files served from the APK's assets/web/ on https://appassets.androidplatform.net/ through
 * shouldInterceptRequest (what androidx WebViewAssetLoader does, without androidx). An https origin
 * makes the page a secure context, so fetch() and WebGPU are allowed.
 *
 * <p>Benchmark bridge: a JavaBridge object (__benchNative) plus a two-line shim, injected at the
 * top of index.html's head, that defines globalThis.__bench before any page script runs. Each mark
 * logs one line, {@code [bench] <name> <ms since process start> <json extra or {}>}, to logcat
 * (tag "bench"). Process start is Process.getStartElapsedRealtime().
 */
public final class MainActivity extends Activity {
  private static final String HOST = "appassets.androidplatform.net";
  private static final String START_URL = "https://" + HOST + "/index.html";
  private static final String SHIM =
      "<script>globalThis.__bench={mark(n,e){__benchNative.mark(String(n),"
          + "JSON.stringify(e===undefined?{}:e))}};</script>";
  private static final Map<String, String> TYPES = new HashMap<>();

  static {
    TYPES.put("html", "text/html");
    TYPES.put("js", "text/javascript");
    TYPES.put("mjs", "text/javascript");
    TYPES.put("css", "text/css");
    TYPES.put("json", "application/json");
    TYPES.put("wasm", "application/wasm");
    TYPES.put("glb", "model/gltf-binary");
    TYPES.put("gltf", "model/gltf+json");
    TYPES.put("png", "image/png");
    TYPES.put("jpg", "image/jpeg");
    TYPES.put("jpeg", "image/jpeg");
    TYPES.put("webp", "image/webp");
    TYPES.put("ktx2", "image/ktx2");
    TYPES.put("svg", "image/svg+xml");
    TYPES.put("mp3", "audio/mpeg");
    TYPES.put("ogg", "audio/ogg");
    TYPES.put("wav", "audio/wav");
  }

  @Override
  protected void onCreate(Bundle state) {
    super.onCreate(state);
    WebView webView = new WebView(this);
    webView.setBackgroundColor(Color.BLACK);
    WebSettings settings = webView.getSettings();
    settings.setJavaScriptEnabled(true);
    settings.setDomStorageEnabled(true);
    settings.setMediaPlaybackRequiresUserGesture(false);
    settings.setAllowFileAccess(false);
    settings.setAllowContentAccess(false);
    webView.addJavascriptInterface(new Marks(), "__benchNative");
    webView.setWebViewClient(new AssetClient());
    setContentView(webView);
    webView.loadUrl(START_URL);
  }

  /** Receives __bench.mark() calls from the page (on a WebView binder thread). */
  static final class Marks {
    @JavascriptInterface
    public void mark(String name, String extra) {
      double ms = SystemClock.elapsedRealtimeNanos() / 1e6 - Process.getStartElapsedRealtime();
      Log.i("bench", String.format(java.util.Locale.ROOT, "[bench] %s %.1f %s", name, ms, extra == null ? "{}" : extra));
    }
  }

  final class AssetClient extends WebViewClient {
    @Override
    public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
      Uri url = request.getUrl();
      if (!"https".equals(url.getScheme()) || !HOST.equals(url.getHost())) {
        // Offline app: nothing leaves the device.
        return response(404, "text/plain", new ByteArrayInputStream(new byte[0]));
      }
      String path = url.getPath();
      if (path == null || path.equals("/") || path.isEmpty()) path = "/index.html";
      if (path.contains("..")) return response(404, "text/plain", new ByteArrayInputStream(new byte[0]));
      String ext = path.substring(path.lastIndexOf('.') + 1).toLowerCase(java.util.Locale.ROOT);
      String type = TYPES.containsKey(ext) ? TYPES.get(ext) : "application/octet-stream";
      try {
        InputStream in = getAssets().open("web" + path);
        if (path.equals("/index.html")) in = injectShim(in);
        return response(200, type, in);
      } catch (IOException e) {
        return response(404, "text/plain", new ByteArrayInputStream(new byte[0]));
      }
    }

    private WebResourceResponse response(int status, String type, InputStream body) {
      boolean text = type.startsWith("text/") || type.equals("application/json");
      return new WebResourceResponse(
          type,
          text ? "utf-8" : null,
          status,
          status == 200 ? "OK" : "Not Found",
          Collections.singletonMap("Cache-Control", "no-cache"),
          body);
    }
  }

  /** Puts the __bench shim first in <head>, so it runs before any of the page's scripts. */
  private static InputStream injectShim(InputStream in) throws IOException {
    ByteArrayOutputStream bytes = new ByteArrayOutputStream();
    byte[] buffer = new byte[16384];
    for (int n; (n = in.read(buffer)) > 0; ) bytes.write(buffer, 0, n);
    in.close();
    String html = new String(bytes.toByteArray(), StandardCharsets.UTF_8);
    int head = html.indexOf("<head>");
    html = head >= 0 ? html.substring(0, head + 6) + SHIM + html.substring(head + 6) : SHIM + html;
    return new ByteArrayInputStream(html.getBytes(StandardCharsets.UTF_8));
  }
}
