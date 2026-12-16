package dev.threert.play;

import java.io.*;
import java.net.HttpURLConnection;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.security.*;
import java.time.*;
import java.time.format.DateTimeFormatter;
import java.util.*;

/**
 * Anonymous GET representation cache. A single atomic file contains a small
 * whitelist of metadata and the decoded, SHA-256 checked body. Never persist
 * request URLs, arbitrary response headers, credentials or cookies.
 */
final class ResourceCache {
    static final long DAY = 86_400_000L;
    private static final int FORMAT = 0x54525401, MAX_ITEM = 48 << 20, MAX_ENTRIES = 8192;
    private static final Object COMMIT = new Object();
    private final File dir;
    private final long budget;
    private long trackedBytes = -1;
    private int trackedEntries = -1;

    ResourceCache(File root) { this(root, 384L << 20); }
    ResourceCache(File root, long budget) {
        this.dir = root == null ? null : new File(root, "public-resources-v1");
        this.budget = budget;
    }

    static final class Entry {
        final byte[] body;
        final String hash, mime, tag, modified;
        final long stored, expires, lifetime;
        Entry(byte[] body, String hash, String mime, String tag, String modified,
              long stored, long expires, long lifetime) {
            this.body=body; this.hash=hash; this.mime=mime; this.tag=tag; this.modified=modified;
            this.stored=stored; this.expires=expires; this.lifetime=lifetime;
        }
        boolean fresh(long now) { return now>=stored && now<expires; }
        boolean hasValidator() { return !tag.isEmpty() || !modified.isEmpty(); }
        void validate(HttpURLConnection http) {
            if (!tag.isEmpty()) http.setRequestProperty("If-None-Match",tag);
            else if (!modified.isEmpty()) http.setRequestProperty("If-Modified-Since",modified);
        }
        boolean matches(HttpURLConnection http) {
            String value=http.getHeaderField("ETag");
            if (!tag.isEmpty() && value!=null) return weak(tag).equals(weak(value));
            String changed=http.getHeaderField("Last-Modified");
            return !tag.isEmpty() || changed==null || changed.equals(modified);
        }
        private static String weak(String tag) { return tag.startsWith("W/")?tag.substring(2):tag; }
    }

    static String digest(byte[] data) {
        try {
            byte[] hash=MessageDigest.getInstance("SHA-256").digest(data);
            StringBuilder result=new StringBuilder(64);
            for (byte b:hash) result.append(Character.forDigit((b&255)>>>4,16)).append(Character.forDigit(b&15,16));
            return result.toString();
        } catch (NoSuchAlgorithmException impossible) { throw new AssertionError(impossible); }
    }

    String key(String url,String pin) {
        if (dir==null || url.contains("#")) return null;
        int query=url.indexOf('?');
        if (query>=0) {
            String path=url.substring(0,query), value=url.substring(query+1);
            // Only seven reviewed metadata files share an identity across
            // wall-clock queries. Require their exact SHA on read and write.
            if (path.endsWith(".json") && pin!=null && pin.matches("[0-9a-f]{64}") &&
                value.matches("v=[0-9]{13}")) url=path+"?v=verified";
            else if (pin!=null || !path.endsWith(".glb") ||
                !value.matches("v=[0-9a-fA-F]{12}")) return null;
        }
        // The variant is fixed by ResourceClient's anonymous request headers.
        return digest((url+"\n"+(pin==null?"":pin)+"\n"+ResourceClient.AGENT+"\ngzip").getBytes(StandardCharsets.UTF_8));
    }

    static long date(String value) {
        if (value!=null) try {
            return ZonedDateTime.parse(value,DateTimeFormatter.RFC_1123_DATE_TIME).toInstant().toEpochMilli();
        } catch (DateTimeException | ArithmeticException ignored) {}
        return -1;
    }
    static long seconds(String value) {
        if (value==null || !value.matches("[0-9]+")) return -1;
        try { return Math.min(2_147_483_648L,Long.parseLong(value))*1000L; }
        catch (NumberFormatException ignored) { return -1; }
    }
    private static String fields(HttpURLConnection c,String key) {
        StringJoiner joined=new StringJoiner(",");
        for (Map.Entry<String,List<String>> pair:c.getHeaderFields().entrySet())
            if (key.equalsIgnoreCase(pair.getKey())) for (String value:pair.getValue()) joined.add(value);
        return joined.toString().toLowerCase(Locale.ROOT);
    }
    private static String tag(String value) {
        return value!=null && value.length()<=512 && value.matches("(?:W/)?\"[!#-~]*\"") ? value : "";
    }

    // RFC 9111 freshness with a local cap. Never serve a stale response on error.
    // On 304, validators and freshness metadata not sent again are inherited.
    static Entry policy(HttpURLConnection c,Entry prior,byte[] data,String digest,String mime,long sent,long now) {
        if (data.length>MAX_ITEM || mime.length()>512 || c.getHeaderField("Authorization")!=null ||
            c.getHeaderField("WWW-Authenticate")!=null || c.getHeaderField("Content-Range")!=null) return null;
        for (String token:fields(c,"Vary").split(",")) {
            switch (token.trim()) {
                case "": case "origin": case "accept": case "accept-encoding": case "user-agent": break;
                default: return null;
            }
        }
        String control=fields(c,"Cache-Control");
        boolean publicAsset=false, immutable=false, revalidate=fields(c,"Pragma").contains("no-cache");
        long life=-1;
        for (String piece:control.split(",")) {
            String[] pair=piece.trim().split("=",2);
            switch (pair[0].trim()) {
                case "no-store": case "private": return null;
                case "public": publicAsset=true; break;
                case "immutable": immutable=pair.length==1; break;
                case "no-cache": revalidate=true; break;
                case "max-age":
                    if (life>=0 || pair.length!=2) return null;
                    String value=pair[1].trim();
                    if (value.length()>=2 && value.startsWith("\"") && value.endsWith("\""))
                        value=value.substring(1,value.length()-1);
                    life=seconds(value);
                    if (life<0) return null;
            }
        }
        // A verified JSON cache key spans multiple timestamps. Do not
        // persist an ambiguous or revalidation-only response for this case.
        if (c.getURL().getPath().endsWith(".json") && c.getURL().getQuery()!=null &&
            (!publicAsset || !immutable || revalidate))return null;
        // The public CDN sets response cookies even on immutable versioned
        // assets. Only save such bodies when explicitly marked public.
        if ((c.getURL().getQuery()!=null || c.getHeaderField("Set-Cookie")!=null) &&
            !publicAsset && !(prior!=null && control.isEmpty())) return null;
        long date=date(c.getHeaderField("Date"));
        if (date<0) date=now;
        if (life<0) {
            String expires=c.getHeaderField("Expires");
            if (expires!=null) life=Math.max(0,date(expires)-date);
            else if (prior!=null && control.isEmpty()) life=prior.lifetime;
        }
        if (revalidate) life=0;
        if (life<0) return null;
        String ageHeader=c.getHeaderField("Age");
        long age=ageHeader==null?0:seconds(ageHeader);
        if (age<0) return null;
        age=Math.max(now-date,age+Math.max(0,now-sent));
        long fresh=Math.max(0,Math.min(14*DAY,life-age));
        String etag=c.getHeaderField("ETag"), modified=c.getHeaderField("Last-Modified");
        String validator=etag==null && prior!=null ? prior.tag : tag(etag);
        String stamp=modified==null && prior!=null ? prior.modified : date(modified)>=0 ? modified : "";
        Entry entry=new Entry(data,digest,mime,validator,stamp,now,now+fresh,life);
        return fresh>0 || entry.hasValidator() ? entry : null;
    }

    Entry get(String key,String pin,long now) {
        if (key==null) return null;
        File file=new File(dir,key+".entry");
        if (!file.isFile()) return null;
        try (DataInputStream in=new DataInputStream(new BufferedInputStream(new FileInputStream(file)))) {
            if (in.readInt()!=FORMAT || !key.equals(in.readUTF())) return null;
            long stored=in.readLong(), expires=in.readLong(), lifetime=in.readLong();
            if (stored<0 || stored>now || now-stored>30*DAY || expires<stored ||
                expires-stored>14*DAY || lifetime<0) return null;
            String mime=in.readUTF(), hash=in.readUTF(), etag=in.readUTF(), modified=in.readUTF();
            if (mime.length()>512 || !tag(etag).equals(etag) || (!modified.isEmpty() && date(modified)<0)) return null;
            int size=in.readInt();
            if (size<0 || size>MAX_ITEM || size>file.length()) return null;
            byte[] body=new byte[size];
            in.readFully(body);
            if (in.read()!=-1 || !digest(body).equals(hash) || (pin!=null && !pin.equals(hash))) return null;
            if (now - file.lastModified() > 60_000L) file.setLastModified(now);
            return new Entry(body,hash,mime,etag,modified,stored,expires,lifetime);
        } catch (IOException | SecurityException ignored) { return null; }
    }

    boolean put(String key,Entry e) {
        if (key==null) return false;
        File target=new File(dir,key+".entry"), tmp=null;
        try {
            if (e==null || e.body.length>Math.min(MAX_ITEM,budget)) {
                synchronized (COMMIT) {
                    long oldSize=target.isFile()?target.length():0;
                    if (target.delete() && oldSize>0 && trackedBytes>=0) {
                        trackedBytes=Math.max(0,trackedBytes-oldSize);
                        trackedEntries=Math.max(0,trackedEntries-1);
                    }
                }
                return false;
            }
            if (!dir.isDirectory() && !dir.mkdirs() && !dir.isDirectory()) return false;
            tmp=File.createTempFile("incoming-",".part",dir);
            try (DataOutputStream out=new DataOutputStream(new BufferedOutputStream(new FileOutputStream(tmp)))) {
                out.writeInt(FORMAT); out.writeUTF(key);
                out.writeLong(e.stored); out.writeLong(e.expires); out.writeLong(e.lifetime);
                out.writeUTF(e.mime); out.writeUTF(e.hash); out.writeUTF(e.tag); out.writeUTF(e.modified);
                out.writeInt(e.body.length); out.write(e.body);
            }
            long incomingSize=tmp.length();
            synchronized (COMMIT) {
                long oldSize=target.isFile()?target.length():0;
                Files.move(tmp.toPath(),target.toPath(),StandardCopyOption.REPLACE_EXISTING,StandardCopyOption.ATOMIC_MOVE);
                tmp=null;
                if (trackedBytes>=0) {
                    trackedBytes+=incomingSize-oldSize;
                    if (oldSize==0) trackedEntries++;
                }
                if (trackedBytes<0 || trackedBytes>budget || trackedEntries>MAX_ENTRIES) trim();
                return target.isFile();
            }
        } catch (IOException | SecurityException | UnsupportedOperationException ignored) {
            // A full or evicted cache must never fail a valid download.
            return false;
        } finally { if (tmp!=null) tmp.delete(); }
    }

    private void trim() {
        File[] files=dir.listFiles();
        if (files==null) return;
        long bytes=0,now=System.currentTimeMillis();
        record Item(File file,long modified,long size){}
        List<Item> entries=new ArrayList<>();
        for (File f:files) {
            if (f.getName().endsWith(".entry")) {
                long size=f.length();
                entries.add(new Item(f,f.lastModified(),size));
                bytes+=size;
            } else if (f.getName().endsWith(".part") && now-f.lastModified()>DAY) f.delete();
        }
        if (bytes<=budget && entries.size()<=MAX_ENTRIES) {
            trackedBytes=bytes;
            trackedEntries=entries.size();
            return;
        }
        entries.sort(Comparator.comparingLong(Item::modified));
        int count=entries.size();
        for (Item item:entries) {
            if (bytes<=budget && count<=MAX_ENTRIES) break;
            if (item.file().delete()) { bytes-=item.size(); count--; }
        }
        trackedBytes=bytes;
        trackedEntries=count;
    }
}
