package dev.threert.play;

import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.KeyStore;
import java.util.concurrent.atomic.AtomicInteger;
import javax.net.ssl.*;

public final class HappyHttpsTest {
    private static void check(boolean cond, String msg) {
        if (!cond) throw new AssertionError(msg);
    }

    private static SSLContext loopbackTls() throws Exception {
        File ksFile = Files.createTempFile("threert-happy-tls", ".p12").toFile();
        ksFile.delete();
        ksFile.deleteOnExit();
        String keytool = new File(System.getProperty("java.home"), "bin/keytool").getAbsolutePath();
        Process p = new ProcessBuilder(
            keytool, "-genkeypair", "-alias", "loop", "-keyalg", "EC", "-groupname", "secp256r1",
            "-sigalg", "SHA256withECDSA", "-dname", "CN=127.0.0.1",
            "-ext", "SAN=ip:127.0.0.1", "-validity", "1",
            "-keystore", ksFile.getAbsolutePath(), "-storetype", "PKCS12",
            "-storepass", "changeit", "-keypass", "changeit"
        ).redirectErrorStream(true).start();
        if (p.waitFor() != 0) {
            throw new IllegalStateException("keytool failed: " + new String(p.getInputStream().readAllBytes(), StandardCharsets.UTF_8));
        }
        KeyStore ks = KeyStore.getInstance("PKCS12");
        try (InputStream in = new FileInputStream(ksFile)) {
            ks.load(in, "changeit".toCharArray());
        }
        KeyManagerFactory kmf = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm());
        kmf.init(ks, "changeit".toCharArray());
        TrustManagerFactory tmf = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
        tmf.init(ks);
        SSLContext ctx = SSLContext.getInstance("TLS");
        ctx.init(kmf.getKeyManagers(), tmf.getTrustManagers(), null);
        return ctx;
    }

    public static void main(String[] args) throws Exception {
        SSLContext tls = loopbackTls();
        AtomicInteger accepted = new AtomicInteger();
        try (SSLServerSocket server = (SSLServerSocket) tls.getServerSocketFactory().createServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))) {
            int port = server.getLocalPort();
            Thread worker = new Thread(() -> {
                try {
                    // Socket 1 serves 4 keep-alive requests (fixed, chunked, 304, HEAD) then closes so request 5 tests stale-pool recovery.
                    try (SSLSocket s1 = (SSLSocket) server.accept()) {
                        accepted.incrementAndGet();
                        BufferedReader r = new BufferedReader(new InputStreamReader(s1.getInputStream(), StandardCharsets.ISO_8859_1));
                        OutputStream out = s1.getOutputStream();
                        readReq(r);
                        out.write("HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 5\r\n\r\nhello".getBytes(StandardCharsets.ISO_8859_1));
                        out.flush();

                        readReq(r);
                        out.write("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n4;ext=1\r\ndefg\r\n0\r\n\r\n".getBytes(StandardCharsets.ISO_8859_1));
                        out.flush();

                        readReq(r);
                        out.write("HTTP/1.1 304 Not Modified\r\nETag: \"v1\"\r\n\r\n".getBytes(StandardCharsets.ISO_8859_1));
                        out.flush();

                        readReq(r);
                        out.write("HTTP/1.1 200 OK\r\nContent-Length: 99\r\n\r\n".getBytes(StandardCharsets.ISO_8859_1));
                        out.flush();
                    }
                    try (SSLSocket s2 = (SSLSocket) server.accept()) {
                        accepted.incrementAndGet();
                        BufferedReader r = new BufferedReader(new InputStreamReader(s2.getInputStream(), StandardCharsets.ISO_8859_1));
                        OutputStream out = s2.getOutputStream();
                        readReq(r);
                        out.write("HTTP/1.1 200 OK\r\nContent-Length: 9\r\n\r\nrecovered".getBytes(StandardCharsets.ISO_8859_1));
                        out.flush();
                    }
                } catch (IOException ignored) {}
            }, "happy-https-test-server");
            worker.setDaemon(true);
            worker.start();

            SSLSocketFactory sf = tls.getSocketFactory();
            HostnameVerifier hv = (h, sess) -> "127.0.0.1".equals(h);
            URI base = URI.create("https://127.0.0.1:" + port + "/");

            HttpURLConnection c1 = HappyHttps.open(base.resolve("one.txt"), sf, hv);
            check(c1.getResponseCode() == 200, "fixed status");
            check("hello".equals(new String(c1.getInputStream().readAllBytes(), StandardCharsets.UTF_8)), "fixed body");

            HttpURLConnection c2 = HappyHttps.open(base.resolve("two.txt"), sf, hv);
            check(c2.getResponseCode() == 200, "chunked status");
            check("abcdefg".equals(new String(c2.getInputStream().readAllBytes(), StandardCharsets.UTF_8)), "chunked body");

            HttpURLConnection c3 = HappyHttps.open(base.resolve("three.txt"), sf, hv);
            check(c3.getResponseCode() == 304, "304 status");
            check("\"v1\"".equals(c3.getHeaderField("etag")), "case-insensitive header");
            check(c3.getInputStream().readAllBytes().length == 0, "304 empty body");

            HttpURLConnection c4 = HappyHttps.open(base.resolve("four.txt"), sf, hv);
            c4.setRequestMethod("HEAD");
            check(c4.getResponseCode() == 200 && c4.getContentLengthLong() == 99L, "HEAD length");
            check(c4.getInputStream().readAllBytes().length == 0, "HEAD empty body");
            check(accepted.get() == 1, "all 4 keep-alive requests reused 1 TLS socket");

            // Server closed s1 after request 4; request 5 must transparently reconnect on s2.
            Thread.sleep(30);
            HttpURLConnection c5 = HappyHttps.open(base.resolve("five.txt"), sf, hv);
            check(c5.getResponseCode() == 200, "stale pool reconnect status");
            check("recovered".equals(new String(c5.getInputStream().readAllBytes(), StandardCharsets.UTF_8)), "stale pool reconnect body");
            check(accepted.get() == 2, "reconnected cleanly once");
        }
        System.out.println("HappyHttpsTest passed");
    }

    private static void readReq(BufferedReader r) throws IOException {
        String line;
        while ((line = r.readLine()) != null && !line.isEmpty()) {}
    }
}
