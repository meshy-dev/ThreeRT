package dev.threert.play;

import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.util.*;

/** The copies the library keeps of what publishers change, against a server in memory: the cases of macos/tests/content.swift. */
public final class ListingTest {
    static final class Reply extends HttpURLConnection {
        final int code; final byte[] body; final Map<String, String> headers;
        Reply(int code, String body, String... headers) throws Exception {
            super(new URI("https://example.test/").toURL());
            this.code = code; this.body = body.getBytes(StandardCharsets.UTF_8);
            this.headers = headers.length == 0 ? Map.of() : Map.of(headers[0], headers[1]);
        }
        @Override public int getResponseCode() { return code; }
        @Override public String getHeaderField(String name) { return headers.get(name); }
        @Override public InputStream getInputStream() { return new ByteArrayInputStream(body); }
        @Override public void disconnect() {}
        @Override public boolean usingProxy() { return false; }
        @Override public void connect() {}
    }
    static Reply next;
    static Reply asked;
    static final URI URL = URI.create("https://example.test/HEAD/poster.webp");
    static String at(Listing l) { byte[] b = l.kept(URL); return b == null ? null : new String(b, StandardCharsets.UTF_8); }
    static Listing.Answer check(Listing l) throws IOException { return l.check(URL, 64, 1000, d -> new String(d, StandardCharsets.UTF_8).startsWith("picture")); }
    static boolean fails(Listing l) { try { check(l); return false; } catch (IOException e) { return true; } }

    public static void main(String[] args) throws Exception {
        Path dir = Files.createTempDirectory("listing-test");
        try {
            Listing.Open open = uri -> { if (next == null) throw new IOException("offline"); return asked = next; };
            Listing store = new Listing(dir.toFile(), open);
            assert at(store) == null;
            next = new Reply(200, "picture 1", "ETag", "\"1\"");
            assert check(store).changed() && asked.getRequestProperty("If-None-Match") == null;
            Listing later = new Listing(dir.toFile(), open);
            assert at(later).equals("picture 1");
            next = new Reply(304, "");
            Listing.Answer same = check(later);
            assert !same.changed() && new String(same.data()).equals("picture 1") && asked.getRequestProperty("If-None-Match").equals("\"1\"");
            // Replaced at the same address.
            next = new Reply(200, "picture 2", "ETag", "\"2\"");
            assert check(later).changed() && at(later).equals("picture 2");
            for (Reply reply : new Reply[]{null, new Reply(500, ""), new Reply(404, ""), new Reply(200, "<html>", "ETag", "\"x\""), new Reply(200, "picture" + "x".repeat(100))}) {
                next = reply;
                assert fails(later) && at(later).equals("picture 2");
            }
            assert asked.getRequestProperty("If-None-Match").equals("\"2\"");
            // A stop between the two writes.
            Files.writeString(later.file(URL).toPath(), "picture 1");
            assert at(later) == null;
            next = new Reply(200, "picture 2", "Last-Modified", "Tue, 22 Dec 2026 00:00:00 GMT");
            check(later);
            assert asked.getRequestProperty("If-None-Match") == null && at(later).equals("picture 2");
            next = new Reply(304, "");
            check(later);
            assert asked.getRequestProperty("If-Modified-Since").equals("Tue, 22 Dec 2026 00:00:00 GMT");

            var clock = new Listing.Clock();
            assert clock.start(0) && !clock.start(0);
            clock.finished(true, 0);
            assert !clock.start(299_999) && clock.start(300_000);
            clock.finished(false, 0);
            assert !clock.start(29_999) && clock.start(30_000);

            String a = "a".repeat(64), b = "b".repeat(64), c = "c".repeat(64), d = "d".repeat(64);
            byte[] plan = ("{\"format\":9,\"files\":{\"x\":{\"sha256\":\"" + a + "\"}},\"later\":[{\"deep\":\"" + b + "\"}],\"name\":\"" + a.toUpperCase(Locale.ROOT) + "\"}").getBytes();
            assert Listing.digests(plan).equals(Set.of(a, b));
            long now = 100 * ResourceCache.DAY, old = now - Listing.GRACE - 1;
            assert !Listing.removable(a, old, Set.of(a), Set.of(a, b), now) : "named";
            assert Listing.removable(b, now, Set.of(a), Set.of(a, b), now) : "released";
            assert !Listing.removable(c, now, Set.of(a), Set.of(a, b), now) : "interrupted download";
            assert Listing.removable(d, old, Set.of(a), Set.of(a, b), now) : "left over";
            System.out.println("Published content tests passed");
        } finally {
            try (var all = Files.walk(dir)) { for (Path p : all.sorted(Comparator.reverseOrder()).toList()) Files.delete(p); }
        }
    }
}
