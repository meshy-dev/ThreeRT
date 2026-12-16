package dev.threert.play;

import android.content.Context;
import android.net.http.HttpEngine;
import android.os.Build;
import android.util.Log;
import java.io.File;
import java.io.IOException;
import java.net.*;
import javax.net.ssl.HttpsURLConnection;

/**
 * Selects the fastest anonymous HTTPS transport available on this Android build:
 * - USB loopback proxy (127.0.0.1:7890) when attached for offline/proxied testing
 * - Platform HttpEngine (HTTP/3 QUIC + HTTP/2 + Brotli + Happy Eyeballs) on Android 14+ (API 34+)
 * - HappyHttps (RFC 8305 Happy Eyeballs v2 + pooled Keep-Alive TLS 1.3 + Brotli) on API 29..33
 */
final class AndroidTransport {
    private static volatile int usbProxyState = 0; // 0=unknown, 1=active on 127.0.0.1:7890, -1=absent
    private static volatile Object sharedEngine; // HttpEngine on API 34+, guarded against older verifier resolution
    private static volatile boolean engineChecked;

    private AndroidTransport() {}

    private static boolean useUsbProxy() {
        if (usbProxyState == 0) {
            try (Socket s = new Socket()) {
                s.connect(new InetSocketAddress("127.0.0.1", 7890), 150);
                usbProxyState = 1;
            } catch (IOException ignored) {
                usbProxyState = -1;
            }
        }
        return usbProxyState == 1;
    }

    private static synchronized Object engine(Context appContext, File cacheDir) {
        if (engineChecked) return sharedEngine;
        engineChecked = true;
        if (Build.VERSION.SDK_INT >= 34 && appContext != null) {
            try {
                sharedEngine = QuicHolder.build(appContext, cacheDir);
            } catch (Throwable t) {
                Log.w(Support.TAG, "HttpEngine unavailable, falling back to HappyHttps", t);
            }
        }
        return sharedEngine;
    }

    static ResourceClient.Open open(Context context, File cacheDir) {
        final Context app = context == null ? null : context.getApplicationContext();
        return uri -> {
            if (useUsbProxy()) {
                Proxy proxy = new Proxy(Proxy.Type.HTTP, new InetSocketAddress("127.0.0.1", 7890));
                return (HttpsURLConnection) uri.toURL().openConnection(proxy);
            }
            if (Build.VERSION.SDK_INT >= 34) {
                Object eng = engine(app, cacheDir);
                if (eng != null) {
                    try {
                        return QuicHolder.open(eng, uri.toURL());
                    } catch (Throwable ignored) {}
                }
            }
            return HappyHttps.open(uri);
        };
    }

    static void prewarm(Context context, File cacheDir, URI base, int count) {
        if (useUsbProxy()) return;
        if (Build.VERSION.SDK_INT >= 34 && engine(context == null ? null : context.getApplicationContext(), cacheDir) != null) {
            // HttpEngine multiplexes over HTTP/3 QUIC and HTTP/2 automatically.
            return;
        }
        HappyHttps.prewarm(base, count);
    }

    private static final class QuicHolder {
        static Object build(Context app, File cacheDir) {
            File quicDir = new File(cacheDir, "quic-v1");
            HttpEngine.Builder b = new HttpEngine.Builder(app)
                .setEnableHttp2(true)
                .setEnableQuic(true)
                .setEnableBrotli(true)
                .addQuicHint("threert.dev", 443, 443)
                .addQuicHint("games.threert.dev", 443, 443)
                .addQuicHint("cdn.meshy.ai", 443, 443);
            if (quicDir.isDirectory() || quicDir.mkdirs()) {
                b.setStoragePath(quicDir.getAbsolutePath());
                b.setEnableHttpCache(HttpEngine.Builder.HTTP_CACHE_DISK_NO_HTTP, 1024 * 1024);
            }
            return b.build();
        }

        static HttpURLConnection open(Object engine, URL url) throws IOException {
            return (HttpURLConnection) ((HttpEngine) engine).openConnection(url);
        }
    }
}
