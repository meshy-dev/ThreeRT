package dev.threert.play;

import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.*;
import javax.net.ssl.*;

/**
 * Happy Eyeballs v2 (RFC 8305) HTTPS/1.1 keep-alive transport for platforms without HttpEngine.
 * Races candidate IPs staggered by 250 ms across both TCP connect and TLS handshake so a
 * blackholed Anycast or IPv6 route falls over in ~250 ms instead of a 7-55 s socket timeout.
 */
final class HappyHttps {
    private static final int STAGGER_MS = 250;
    private static final int MAX_RACERS = 4;
    private static final int MAX_IDLE_PER_ORIGIN = 24;
    private static final long IDLE_TTL_NS = 45_000_000_000L;
    private static final long GOOD_IP_TTL_MS = 10 * 60_000L;

    private record FastAddr(InetAddress addr, long verifiedAtMs) {}
    private record IdleSocket(SSLSocket socket, BufferedInputStream reader, long idleSinceNs) {}
    private record RaceOutcome(SSLSocket socket, InetAddress addr, IOException error) {}

    private static final ConcurrentMap<String, FastAddr> GOOD_IP = new ConcurrentHashMap<>();
    private static final ConcurrentMap<String, ConcurrentLinkedDeque<IdleSocket>> POOL = new ConcurrentHashMap<>();
    private static final ExecutorService RACE_POOL = Executors.newCachedThreadPool(r -> {
        Thread t = new Thread(r, "ThreeRT-eyeballs");
        t.setDaemon(true);
        return t;
    });

    private HappyHttps() {}

    static HttpURLConnection open(URI uri) throws IOException {
        return open(uri, (SSLSocketFactory) SSLSocketFactory.getDefault(), HttpsURLConnection.getDefaultHostnameVerifier());
    }

    static HttpURLConnection open(URI uri, SSLSocketFactory factory, HostnameVerifier verifier) throws IOException {
        return new Connection(uri.toURL(), factory, verifier);
    }

    static void prewarm(URI base, int count) {
        if (base == null || !"https".equalsIgnoreCase(base.getScheme()) || count <= 0) return;
        final String host = base.getHost();
        final int port = base.getPort() > 0 ? base.getPort() : 443;
        if (host == null || host.isEmpty()) return;
        final String origin = host.toLowerCase(Locale.ROOT) + ":" + port;
        ConcurrentLinkedDeque<IdleSocket> existing = POOL.get(origin);
        if (existing != null && existing.size() >= count) return;
        RACE_POOL.execute(() -> {
            SSLSocketFactory factory = (SSLSocketFactory) SSLSocketFactory.getDefault();
            HostnameVerifier verifier = HttpsURLConnection.getDefaultHostnameVerifier();
            try {
                // First socket runs Happy Eyeballs and populates GOOD_IP for the remaining sockets.
                SSLSocket first = raceConnect(host, port, 3500, factory, verifier);
                recycle(origin, first, new BufferedInputStream(first.getInputStream(), 16384));
                int extra = Math.min(count - 1, 7);
                for (int i = 0; i < extra; i++) {
                    RACE_POOL.execute(() -> {
                        try {
                            ConcurrentLinkedDeque<IdleSocket> q = POOL.get(origin);
                            if (q != null && q.size() >= count) return;
                            SSLSocket s = raceConnect(host, port, 3500, factory, verifier);
                            recycle(origin, s, new BufferedInputStream(s.getInputStream(), 16384));
                        } catch (IOException ignored) {}
                    });
                }
            } catch (IOException ignored) {}
        });
    }

    private static IdleSocket takeIdle(String origin) {
        ConcurrentLinkedDeque<IdleSocket> q = POOL.get(origin);
        if (q == null) return null;
        long now = System.nanoTime();
        IdleSocket item;
        while ((item = q.pollFirst()) != null) {
            SSLSocket s = item.socket();
            if (!s.isClosed() && s.isConnected() && !s.isInputShutdown() && !s.isOutputShutdown()
                    && now - item.idleSinceNs() < IDLE_TTL_NS) {
                return item;
            }
            closeQuietly(s);
        }
        return null;
    }

    private static void recycle(String origin, SSLSocket socket, BufferedInputStream reader) {
        if (socket == null || socket.isClosed() || !socket.isConnected()) {
            closeQuietly(socket);
            return;
        }
        ConcurrentLinkedDeque<IdleSocket> q = POOL.computeIfAbsent(origin, k -> new ConcurrentLinkedDeque<>());
        q.addFirst(new IdleSocket(socket, reader, System.nanoTime()));
        while (q.size() > MAX_IDLE_PER_ORIGIN) {
            IdleSocket evicted = q.pollLast();
            if (evicted != null) closeQuietly(evicted.socket());
        }
    }

    private static List<InetAddress> resolveOrdered(String host) throws UnknownHostException {
        InetAddress[] all = InetAddress.getAllByName(host);
        if (all.length == 0) throw new UnknownHostException(host);
        List<InetAddress> v4 = new ArrayList<>(all.length);
        List<InetAddress> v6 = new ArrayList<>(all.length);
        for (InetAddress a : all) {
            if (a instanceof Inet4Address) v4.add(a);
            else v6.add(a);
        }
        List<InetAddress> ordered = new ArrayList<>(all.length);
        String key = host.toLowerCase(Locale.ROOT);
        FastAddr fast = GOOD_IP.get(key);
        InetAddress pinned = null;
        if (fast != null && System.currentTimeMillis() - fast.verifiedAtMs() < GOOD_IP_TTL_MS) {
            for (InetAddress a : all) {
                if (a.equals(fast.addr())) {
                    pinned = a;
                    ordered.add(a);
                    break;
                }
            }
        }
        // Interleave IPv4 and IPv6 so broken routes in either family fall over within STAGGER_MS.
        int i4 = 0, i6 = 0;
        while (i4 < v4.size() || i6 < v6.size()) {
            if (i4 < v4.size()) {
                InetAddress a = v4.get(i4++);
                if (!a.equals(pinned)) ordered.add(a);
            }
            if (i6 < v6.size()) {
                InetAddress a = v6.get(i6++);
                if (!a.equals(pinned)) ordered.add(a);
            }
        }
        return ordered;
    }

    private static SSLSocket openSingleTls(String host, InetAddress addr, int port, int timeoutMs,
                                           SSLSocketFactory factory, HostnameVerifier verifier,
                                           List<Socket> tracker) throws IOException {
        Socket raw = new Socket();
        if (tracker != null) tracker.add(raw);
        try {
            raw.setTcpNoDelay(true);
            raw.connect(new InetSocketAddress(addr, port), timeoutMs);
            SSLSocket ssl = (SSLSocket) factory.createSocket(raw, host, port, true);
            if (tracker != null) tracker.add(ssl);
            ssl.setSoTimeout(timeoutMs);
            SSLParameters params = ssl.getSSLParameters();
            if (!isIpLiteral(host)) {
                params.setServerNames(Collections.singletonList(new SNIHostName(host)));
                params.setEndpointIdentificationAlgorithm("HTTPS");
            }
            ssl.setSSLParameters(params);
            ssl.startHandshake();
            if (verifier != null && !isIpLiteral(host) && !verifier.verify(host, ssl.getSession())) {
                throw new SSLPeerUnverifiedException("Hostname verification failed");
            }
            return ssl;
        } catch (IOException e) {
            closeQuietly(raw);
            throw e;
        }
    }

    private static boolean isIpLiteral(String host) {
        if (host.indexOf(':') >= 0) return true;
        for (int i = 0; i < host.length(); i++) {
            char c = host.charAt(i);
            if (c != '.' && (c < '0' || c > '9')) return false;
        }
        return !host.isEmpty();
    }

    static SSLSocket raceConnect(String host, int port, int timeoutMs,
                                 SSLSocketFactory factory, HostnameVerifier verifier) throws IOException {
        List<InetAddress> addrs = resolveOrdered(host);
        int budget = Math.max(500, timeoutMs);
        String hostKey = host.toLowerCase(Locale.ROOT);
        if (addrs.size() == 1) {
            SSLSocket s = openSingleTls(host, addrs.get(0), port, budget, factory, verifier, null);
            GOOD_IP.put(hostKey, new FastAddr(addrs.get(0), System.currentTimeMillis()));
            return s;
        }
        int racers = Math.min(addrs.size(), MAX_RACERS);
        BlockingQueue<RaceOutcome> queue = new LinkedBlockingQueue<>();
        AtomicBoolean done = new AtomicBoolean(false);
        CountDownLatch[] wakeNext = new CountDownLatch[racers];
        for (int i = 0; i < racers; i++) wakeNext[i] = new CountDownLatch(1);
        List<Socket> opened = Collections.synchronizedList(new ArrayList<>(racers * 2));

        for (int i = 0; i < racers; i++) {
            final int idx = i;
            final InetAddress addr = addrs.get(i);
            RACE_POOL.execute(() -> {
                if (idx > 0) {
                    try {
                        wakeNext[idx - 1].await(STAGGER_MS, TimeUnit.MILLISECONDS);
                    } catch (InterruptedException e) {
                        Thread.currentThread().interrupt();
                        return;
                    }
                }
                if (done.get()) return;
                try {
                    SSLSocket s = openSingleTls(host, addr, port, budget, factory, verifier, opened);
                    if (done.compareAndSet(false, true)) {
                        queue.offer(new RaceOutcome(s, addr, null));
                    } else {
                        closeQuietly(s);
                    }
                } catch (IOException err) {
                    if (idx == 0) GOOD_IP.remove(hostKey, new FastAddr(addr, 0));
                    wakeNext[idx].countDown();
                    queue.offer(new RaceOutcome(null, addr, err));
                }
            });
        }

        long deadlineNs = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(budget + (long) (racers - 1) * STAGGER_MS);
        IOException firstError = null;
        SSLSocket winner = null;
        try {
            for (int finished = 0; finished < racers; ) {
                long remNs = deadlineNs - System.nanoTime();
                if (remNs <= 0) break;
                RaceOutcome out = queue.poll(remNs, TimeUnit.NANOSECONDS);
                if (out == null) break;
                if (out.socket() != null) {
                    winner = out.socket();
                    GOOD_IP.put(hostKey, new FastAddr(out.addr(), System.currentTimeMillis()));
                    return winner;
                }
                finished++;
                if (firstError == null && out.error() != null) firstError = out.error();
            }
        } catch (InterruptedException ie) {
            Thread.currentThread().interrupt();
            InterruptedIOException stop = new InterruptedIOException("Interrupted");
            stop.initCause(ie);
            throw stop;
        } finally {
            done.set(true);
            for (CountDownLatch latch : wakeNext) latch.countDown();
            final SSLSocket keep = winner;
            RACE_POOL.execute(() -> {
                synchronized (opened) {
                    for (Socket s : opened) {
                        if (keep == null || s != keep) {
                            // Never close the raw underlying socket of the winning SSLSocket.
                            if (keep != null && !(s instanceof SSLSocket)
                                    && Objects.equals(s.getRemoteSocketAddress(), keep.getRemoteSocketAddress())
                                    && s.getLocalPort() == keep.getLocalPort()) {
                                continue;
                            }
                            closeQuietly(s);
                        }
                    }
                }
            });
        }
        if (firstError != null) throw firstError;
        throw new SocketTimeoutException("Connect timed out");
    }

    private static void closeQuietly(Closeable c) {
        if (c != null) {
            try { c.close(); } catch (IOException ignored) {}
        }
    }

    private static final class Connection extends HttpURLConnection {
        private final SSLSocketFactory factory;
        private final HostnameVerifier verifier;
        private final Map<String, String> reqHeaders = new LinkedHashMap<>();
        private final Map<String, List<String>> respHeaders = new TreeMap<>(String.CASE_INSENSITIVE_ORDER);
        private volatile SSLSocket activeSocket;
        private volatile boolean aborted;
        private InputStream bodyStream;
        private boolean executed;

        Connection(URL u, SSLSocketFactory factory, HostnameVerifier verifier) {
            super(u);
            this.factory = factory;
            this.verifier = verifier;
        }

        @Override public void setRequestProperty(String key, String value) {
            if (key != null && value != null) reqHeaders.put(key, value);
        }
        @Override public void addRequestProperty(String key, String value) { setRequestProperty(key, value); }
        @Override public String getRequestProperty(String key) { return key == null ? null : reqHeaders.get(key); }
        @Override public boolean usingProxy() { return false; }

        @Override public void disconnect() {
            aborted = true;
            SSLSocket s = activeSocket;
            activeSocket = null;
            closeQuietly(s);
        }

        @Override public void connect() throws IOException {
            executeIfNeeded();
        }

        @Override public int getResponseCode() throws IOException {
            executeIfNeeded();
            return responseCode;
        }

        @Override public String getHeaderField(String name) {
            try { executeIfNeeded(); } catch (IOException e) { return null; }
            if (name == null) return null;
            List<String> list = respHeaders.get(name);
            return list == null || list.isEmpty() ? null : list.get(list.size() - 1);
        }

        @Override public Map<String, List<String>> getHeaderFields() {
            try { executeIfNeeded(); } catch (IOException e) { return Collections.emptyMap(); }
            return Collections.unmodifiableMap(respHeaders);
        }

        @Override public String getContentType() { return getHeaderField("Content-Type"); }
        @Override public String getContentEncoding() { return getHeaderField("Content-Encoding"); }

        @Override public long getContentLengthLong() {
            String raw = getHeaderField("Content-Length");
            if (raw == null) return -1L;
            try { return Long.parseLong(raw.trim()); }
            catch (NumberFormatException e) { return -1L; }
        }

        @Override public InputStream getInputStream() throws IOException {
            executeIfNeeded();
            if (responseCode >= 400) throw new FileNotFoundException(url.toString());
            return bodyStream;
        }

        @Override public InputStream getErrorStream() {
            if (!executed || responseCode < 400) return null;
            return bodyStream;
        }

        private void executeIfNeeded() throws IOException {
            if (executed) return;
            if (aborted) throw new SocketException("Connection aborted");
            String host = url.getHost();
            int port = url.getPort() > 0 ? url.getPort() : 443;
            String origin = host.toLowerCase(Locale.ROOT) + ":" + port;
            int cTimeout = getConnectTimeout() > 0 ? getConnectTimeout() : 3500;
            int rTimeout = getReadTimeout() > 0 ? getReadTimeout() : 5000;

            for (int tryPool = 0; tryPool < 2; tryPool++) {
                if (aborted) throw new SocketException("Connection aborted");
                IdleSocket reused = tryPool == 0 ? takeIdle(origin) : null;
                SSLSocket sock = reused != null ? reused.socket() : raceConnect(host, port, cTimeout, factory, verifier);
                BufferedInputStream in = reused != null ? reused.reader() : new BufferedInputStream(sock.getInputStream(), 16384);
                activeSocket = sock;
                if (aborted) {
                    closeQuietly(sock);
                    throw new SocketException("Connection aborted");
                }
                try {
                    sock.setSoTimeout(rTimeout);
                    writeRequest(sock.getOutputStream(), host, port);
                    readResponseHeaders(in);
                    executed = true;
                    bodyStream = wrapBody(origin, sock, in);
                    return;
                } catch (IOException ioe) {
                    activeSocket = null;
                    closeQuietly(sock);
                    // A server may close an idle keep-alive socket right as we reuse it; retry once cleanly.
                    if (reused != null && !aborted) {
                        respHeaders.clear();
                        continue;
                    }
                    throw ioe;
                }
            }
        }

        private void writeRequest(OutputStream out, String host, int port) throws IOException {
            String path = url.getPath();
            if (path == null || path.isEmpty()) path = "/";
            String query = url.getQuery();
            String target = query == null || query.isEmpty() ? path : path + "?" + query;
            String hostHeader = port == 443 ? host : host + ":" + port;
            StringBuilder sb = new StringBuilder(256);
            sb.append(method).append(' ').append(target).append(" HTTP/1.1\r\n");
            sb.append("Host: ").append(hostHeader).append("\r\n");
            sb.append("Connection: keep-alive\r\n");
            for (Map.Entry<String, String> e : reqHeaders.entrySet()) {
                String k = e.getKey();
                if ("Host".equalsIgnoreCase(k) || "Connection".equalsIgnoreCase(k)) continue;
                sb.append(k).append(": ").append(e.getValue()).append("\r\n");
            }
            sb.append("\r\n");
            out.write(sb.toString().getBytes(StandardCharsets.ISO_8859_1));
            out.flush();
        }

        private void readResponseHeaders(InputStream in) throws IOException {
            String status = readLine(in);
            if (status == null || !status.startsWith("HTTP/1.")) {
                throw new EOFException("Peer closed connection before status line");
            }
            int sp1 = status.indexOf(' ');
            if (sp1 < 0 || status.length() < sp1 + 4) throw new ProtocolException("Malformed status line");
            int sp2 = status.indexOf(' ', sp1 + 1);
            String codeStr = sp2 > 0 ? status.substring(sp1 + 1, sp2) : status.substring(sp1 + 1);
            try {
                responseCode = Integer.parseInt(codeStr.trim());
            } catch (NumberFormatException e) {
                throw new ProtocolException("Invalid HTTP status code");
            }
            responseMessage = sp2 > 0 ? status.substring(sp2 + 1).trim() : "";
            for (int lines = 0; lines < 128; lines++) {
                String line = readLine(in);
                if (line == null) throw new EOFException("Truncated HTTP headers");
                if (line.isEmpty()) return;
                int colon = line.indexOf(':');
                if (colon <= 0) continue;
                String name = line.substring(0, colon).trim();
                String val = line.substring(colon + 1).trim();
                respHeaders.computeIfAbsent(name, k -> new ArrayList<>(1)).add(val);
            }
            throw new ProtocolException("Too many HTTP headers");
        }

        private InputStream wrapBody(String origin, SSLSocket sock, BufferedInputStream in) throws IOException {
            boolean keepAlive = !"close".equalsIgnoreCase(getHeaderField("Connection"));
            if ("HEAD".equalsIgnoreCase(method) || responseCode == 204 || responseCode == 304
                    || (responseCode >= 100 && responseCode < 200)) {
                finishSocket(origin, sock, in, keepAlive);
                return new ByteArrayInputStream(new byte[0]);
            }
            String te = getHeaderField("Transfer-Encoding");
            if (te != null && te.toLowerCase(Locale.ROOT).contains("chunked")) {
                return new ChunkedStream(origin, sock, in, keepAlive);
            }
            long len = getContentLengthLong();
            if (len == 0L) {
                finishSocket(origin, sock, in, keepAlive);
                return new ByteArrayInputStream(new byte[0]);
            }
            if (len > 0L) {
                return new FixedStream(origin, sock, in, len, keepAlive);
            }
            return new UntilEofStream(sock, in);
        }

        private void finishSocket(String origin, SSLSocket sock, BufferedInputStream in, boolean recycleOk) {
            activeSocket = null;
            if (recycleOk && !aborted) recycle(origin, sock, in);
            else closeQuietly(sock);
        }

        private static String readLine(InputStream in) throws IOException {
            ByteArrayOutputStream buf = new ByteArrayOutputStream(64);
            int b;
            boolean gotAny = false;
            while ((b = in.read()) != -1) {
                gotAny = true;
                if (b == '\n') {
                    byte[] raw = buf.toByteArray();
                    int len = raw.length;
                    if (len > 0 && raw[len - 1] == '\r') len--;
                    return new String(raw, 0, len, StandardCharsets.ISO_8859_1);
                }
                if (buf.size() > 16384) throw new ProtocolException("HTTP header line too long");
                buf.write(b);
            }
            return gotAny ? new String(buf.toByteArray(), StandardCharsets.ISO_8859_1) : null;
        }

        private final class FixedStream extends InputStream {
            private final String origin;
            private final SSLSocket sock;
            private final BufferedInputStream in;
            private final boolean keepAlive;
            private long remaining;
            private boolean finished, closed;

            FixedStream(String origin, SSLSocket sock, BufferedInputStream in, long len, boolean keepAlive) {
                this.origin = origin;
                this.sock = sock;
                this.in = in;
                this.remaining = len;
                this.keepAlive = keepAlive;
            }

            @Override public int read() throws IOException {
                byte[] one = new byte[1];
                int n = read(one, 0, 1);
                return n < 0 ? -1 : (one[0] & 0xff);
            }

            @Override public int read(byte[] b, int off, int len) throws IOException {
                if (closed) throw new IOException("Stream closed");
                if (remaining == 0L) return -1;
                if (len == 0) return 0;
                int want = (int) Math.min(len, remaining);
                int n = in.read(b, off, want);
                if (n < 0) {
                    if (!finished) {
                        finished = true;
                        finishSocket(origin, sock, in, false);
                    }
                    throw new EOFException("Truncated fixed-length body");
                }
                remaining -= n;
                if (remaining == 0L && !finished) {
                    finished = true;
                    finishSocket(origin, sock, in, keepAlive);
                }
                return n;
            }

            @Override public void close() {
                closed = true;
                if (!finished) {
                    finished = true;
                    finishSocket(origin, sock, in, remaining == 0L && keepAlive);
                }
            }
        }

        private final class ChunkedStream extends InputStream {
            private final String origin;
            private final SSLSocket sock;
            private final BufferedInputStream in;
            private final boolean keepAlive;
            private long chunkRem = -1L;
            private boolean eof, closed;

            ChunkedStream(String origin, SSLSocket sock, BufferedInputStream in, boolean keepAlive) {
                this.origin = origin;
                this.sock = sock;
                this.in = in;
                this.keepAlive = keepAlive;
            }

            private void nextChunk() throws IOException {
                if (chunkRem == 0L) {
                    // Consume trailing CRLF of previous chunk.
                    String crlf = readLine(in);
                    if (crlf == null) throw new EOFException("Missing chunk delimiter");
                }
                String sizeLine = readLine(in);
                if (sizeLine == null) throw new EOFException("Truncated chunk header");
                int semi = sizeLine.indexOf(';');
                String hex = (semi >= 0 ? sizeLine.substring(0, semi) : sizeLine).trim();
                try {
                    chunkRem = Long.parseLong(hex, 16);
                } catch (NumberFormatException e) {
                    throw new ProtocolException("Invalid chunk size");
                }
                if (chunkRem < 0L) throw new ProtocolException("Negative chunk size");
                if (chunkRem == 0L) {
                    // Drain optional trailer headers up to empty line.
                    while (true) {
                        String trailer = readLine(in);
                        if (trailer == null) throw new EOFException("Truncated chunk trailer");
                        if (trailer.isEmpty()) break;
                    }
                    eof = true;
                    closed = true;
                    finishSocket(origin, sock, in, keepAlive);
                }
            }

            @Override public int read() throws IOException {
                byte[] one = new byte[1];
                int n = read(one, 0, 1);
                return n < 0 ? -1 : (one[0] & 0xff);
            }

            @Override public int read(byte[] b, int off, int len) throws IOException {
                if (eof) return -1;
                if (closed) throw new IOException("Stream closed");
                if (chunkRem <= 0L) {
                    try {
                        nextChunk();
                    } catch (IOException e) {
                        closed = true;
                        finishSocket(origin, sock, in, false);
                        throw e;
                    }
                    if (eof) return -1;
                }
                int want = (int) Math.min(len, chunkRem);
                int n = in.read(b, off, want);
                if (n < 0) {
                    closed = true;
                    finishSocket(origin, sock, in, false);
                    throw new EOFException("Truncated chunk payload");
                }
                chunkRem -= n;
                return n;
            }

            @Override public void close() {
                if (!closed) {
                    closed = true;
                    finishSocket(origin, sock, in, eof && keepAlive);
                }
            }
        }

        private final class UntilEofStream extends InputStream {
            private final SSLSocket sock;
            private final BufferedInputStream in;
            private boolean closed;

            UntilEofStream(SSLSocket sock, BufferedInputStream in) {
                this.sock = sock;
                this.in = in;
            }

            @Override public int read() throws IOException { return in.read(); }
            @Override public int read(byte[] b, int off, int len) throws IOException { return in.read(b, off, len); }
            @Override public void close() {
                if (!closed) {
                    closed = true;
                    activeSocket = null;
                    closeQuietly(sock);
                }
            }
        }
    }
}
