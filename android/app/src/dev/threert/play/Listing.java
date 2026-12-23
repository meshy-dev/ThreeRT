package dev.threert.play;

import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.util.*;
import java.util.regex.*;

/**
 * What publishers change without asking the app: a repository's threert.json, its poster, a package's files.json. Each
 * lives at an address that keeps its name while its bytes change. This class has the rules for the copies the app keeps
 * of them (docs/CONTENT-UPDATES.md): show the last good copy at once, ask the server whether it changed, replace it only
 * with bytes that work. No Android classes, so tests/ListingTest runs it. macos/ThreeRT/Published.swift is the same.
 */
final class Listing {
    interface Open { HttpURLConnection connect(URI uri) throws IOException; }
    interface Works { boolean test(byte[] data) throws Exception; }
    record Answer(byte[] data, boolean changed) {}
    static final class Status extends IOException {
        final int code;
        Status(int code) { super("HTTP " + code); this.code = code; }
    }

    private final File dir;
    private final Open open;
    Listing(File dir, Open open) { this.dir = dir; this.open = open; }

    /** Where the copy of `uri` is, when there is one. */
    File file(URI uri) { return new File(dir, ResourceCache.digest(uri.toString().getBytes(StandardCharsets.UTF_8)).substring(0, 40)); }
    private File note(URI uri) { return new File(file(uri).getPath() + ".note"); }

    private record Copy(byte[] data, Properties note) {}
    private Copy load(URI uri) {
        try (InputStream in = new FileInputStream(note(uri))) {
            Properties note = new Properties();
            note.load(in);
            byte[] data = Files.readAllBytes(file(uri).toPath());
            // A stop between the two writes leaves a body its note does not describe. Its validators would then keep the
            // wrong bytes for good.
            return ResourceCache.digest(data).equals(note.getProperty("sha256")) ? new Copy(data, note) : null;
        } catch (IOException | IllegalArgumentException e) { return null; }
    }

    /** The copy on disk, or null. No network. */
    byte[] kept(URI uri) { Copy c = load(uri); return c == null ? null : c.data; }

    /**
     * The bytes `uri` has now. An unchanged file costs one request without a body (304). Bytes `works` refuses, such as a
     * hotel's sign-in page or half a picture, throw and leave the kept copy as it is.
     */
    Answer check(URI uri, int limit, int timeout, Works works) throws IOException {
        Copy before = load(uri);
        HttpURLConnection c = open.connect(uri);
        try {
            c.setInstanceFollowRedirects(true);
            c.setConnectTimeout(timeout);
            c.setReadTimeout(timeout);
            c.setUseCaches(false);
            c.setRequestProperty("Accept", "*/*");
            c.setRequestProperty("Cache-Control", "no-cache");
            if (before != null) {
                String tag = before.note.getProperty("etag"), modified = before.note.getProperty("modified");
                if (tag != null) c.setRequestProperty("If-None-Match", tag);
                else if (modified != null) c.setRequestProperty("If-Modified-Since", modified);
            }
            int status = c.getResponseCode();
            if (status == 304 && before != null) return new Answer(before.data, false);
            if (status != 200) throw new Status(status);
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            try (InputStream in = c.getInputStream()) {
                byte[] buffer = new byte[1 << 16];
                for (int n; (n = in.read(buffer)) != -1; ) {
                    out.write(buffer, 0, n);
                    if (out.size() > limit) throw new IOException("Too large: " + uri.getPath());
                }
            }
            byte[] data = out.toByteArray();
            boolean good;
            try { good = works.test(data); } catch (Exception e) { good = false; }
            if (!good) throw new IOException(uri.getPath() + " is not what it should be");
            Properties note = new Properties();
            note.setProperty("sha256", ResourceCache.digest(data));
            if (c.getHeaderField("ETag") != null) note.setProperty("etag", c.getHeaderField("ETag"));
            if (c.getHeaderField("Last-Modified") != null) note.setProperty("modified", c.getHeaderField("Last-Modified"));
            boolean changed = before == null || !before.note.getProperty("sha256").equals(note.getProperty("sha256"));
            try {
                dir.mkdirs();
                if (changed) write(file(uri), data);
                ByteArrayOutputStream text = new ByteArrayOutputStream();
                note.store(text, null);
                write(note(uri), text.toByteArray());
            } catch (IOException full) { /* A full disk: the answer is still good for this session. */ }
            return new Answer(data, changed);
        } finally { c.disconnect(); }
    }

    /** All of it or none of it. */
    static void write(File to, byte[] data) throws IOException {
        Path temp = Files.createTempFile(to.getParentFile().toPath(), "listing-", ".tmp");
        try {
            Files.write(temp, data);
            Files.move(temp, to.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
        } finally { Files.deleteIfExists(temp); }
    }

    /** When the library asks again. Not on every glance at the app, and soon after a failure. */
    static final class Clock {
        static final long INTERVAL = 5 * 60_000, RETRY = 30_000;
        private long next = Long.MIN_VALUE;
        private boolean busy;
        /** True when a refresh is due; it then runs until {@link #finished}. */
        synchronized boolean start(long now) {
            if (busy || now < next) return false;
            return busy = true;
        }
        /** `reached`: at least one publisher answered. */
        synchronized void finished(boolean reached, long now) { busy = false; next = now + (reached ? INTERVAL : RETRY); }
    }

    // ---- Which downloaded files may go: a file stays while any installed package names it ----------------

    /** An interrupted download keeps what it has for this long, so the next try continues it. */
    static final long GRACE = 7 * ResourceCache.DAY;
    private static final Pattern DIGEST = Pattern.compile("\"([0-9a-f]{64})\"");

    /** Every SHA-256 a plan names, wherever a later format puts it. */
    static Set<String> digests(byte[] plan) {
        Set<String> found = new HashSet<>();
        for (Matcher m = DIGEST.matcher(new String(plan, StandardCharsets.UTF_8)); m.find(); ) found.add(m.group(1));
        return found;
    }

    /** `released`: what a replaced package named. Those go at once, other unnamed files after {@link #GRACE}. */
    static boolean removable(String sha, long added, Set<String> named, Set<String> released, long now) {
        return !named.contains(sha) && (released.contains(sha) || now - added > GRACE);
    }
}
