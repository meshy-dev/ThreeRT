package dev.threert.play;

import java.net.URI;
import java.util.Locale;

/** A packaged game's files (`threert build`, cli/README.md). The game sees its
 * folder at {@link #ORIGIN}, so relative URLs work as on a web server. The APK
 * keeps the folder under assets/app/; a development build may read it from the
 * CLI's dev server instead. Pure Java: android/tests/BundledTest.java. */
final class Bundled {
    static final String ORIGIN="https://app.threert.local";
    static final String PAGE=ORIGIN+"/index.html";
    /** One file a game reads through fetch. The script itself is limited to 16 MiB. */
    static final int MAX_FILE=96<<20;

    private Bundled(){}

    /** The file a request names, relative to the game's folder, or null when it
     * leaves the folder: another origin, an escape, a hidden file or the folder itself. */
    static String path(String url) {
        URI uri;
        try { uri=URI.create(url).normalize(); }
        catch (IllegalArgumentException e) { return null; }
        if(!"https".equals(uri.getScheme())||!"app.threert.local".equals(uri.getHost())||uri.getPort()!=-1||uri.getRawUserInfo()!=null)return null;
        String path=uri.getPath();
        if(path==null||!path.startsWith("/")||path.length()<2||path.endsWith("/"))return null;
        path=path.substring(1);
        for(String part:path.split("/",-1)){
            if(part.isEmpty()||part.equals(".")||part.equals("..")||part.startsWith(".")||part.indexOf('\\')>=0||part.indexOf('\0')>=0)return null;
        }
        return path;
    }

    /** The development server's URL for a file, or null when the base is not a loopback http URL. */
    static String devUrl(String base,String path) {
        URI uri;
        try { uri=URI.create(base); }
        catch (IllegalArgumentException e) { return null; }
        String host=uri.getHost();
        if(!"http".equals(uri.getScheme())||host==null||!(host.equals("127.0.0.1")||host.equals("localhost")))return null;
        String root=base.endsWith("/")?base:base+"/";
        return root+path;
    }

    static String mime(String path) {
        String name=path.toLowerCase(Locale.ROOT);
        String ext=name.substring(name.lastIndexOf('.')+1);
        return switch(ext){
            case "js","mjs" -> "text/javascript";
            case "json" -> "application/json";
            case "html" -> "text/html";
            case "txt" -> "text/plain";
            case "css" -> "text/css";
            case "png" -> "image/png";
            case "jpg","jpeg" -> "image/jpeg";
            case "webp" -> "image/webp";
            case "avif" -> "image/avif";
            case "ktx2" -> "image/ktx2";
            case "svg" -> "image/svg+xml";
            case "glb" -> "model/gltf-binary";
            case "gltf" -> "model/gltf+json";
            case "mp3" -> "audio/mpeg";
            case "ogg" -> "audio/ogg";
            case "wav" -> "audio/wav";
            case "m4a" -> "audio/mp4";
            case "wasm" -> "application/wasm";
            case "woff2" -> "font/woff2";
            case "ttf" -> "font/ttf";
            default -> "application/octet-stream";
        };
    }
}
