package dev.threert.play;

public final class BundledTest {
    private static void same(String want,String got,String what){
        if(want==null?got!=null:!want.equals(got))throw new AssertionError(what+": want "+want+", got "+got);
    }
    public static void main(String[] args){
        same("assets/field.json",Bundled.path("https://app.threert.local/assets/field.json"),"plain file");
        same("game.js",Bundled.path("https://app.threert.local/game.js?v=2#top"),"query and fragment");
        same("assets/a b.png",Bundled.path("https://app.threert.local/assets/a%20b.png"),"escaped space");
        same("assets/x.png",Bundled.path("https://app.threert.local/levels/../assets/x.png"),"normalized inside");
        same(null,Bundled.path("https://app.threert.local/../secret"),"escape");
        same(null,Bundled.path("https://app.threert.local/%2e%2e/secret"),"escaped escape");
        same(null,Bundled.path("https://app.threert.local/assets/"),"folder");
        same(null,Bundled.path("https://app.threert.local/"),"root");
        same(null,Bundled.path("https://app.threert.local/.threert/x"),"hidden");
        same(null,Bundled.path("https://app.threert.local:444/game.js"),"port");
        same(null,Bundled.path("http://app.threert.local/game.js"),"scheme");
        same(null,Bundled.path("https://example.com/game.js"),"other origin");
        same(null,Bundled.path("https://user@app.threert.local/game.js"),"user info");
        same(null,Bundled.path("not a url"),"junk");
        same("http://127.0.0.1:8642/assets/x.png",Bundled.devUrl("http://127.0.0.1:8642","assets/x.png"),"dev base");
        same("http://localhost:8642/game.js",Bundled.devUrl("http://localhost:8642/","game.js"),"dev slash");
        same(null,Bundled.devUrl("http://192.168.1.4:8642","game.js"),"dev off loopback");
        same(null,Bundled.devUrl("https://127.0.0.1:8642","game.js"),"dev https");
        same("model/gltf-binary",Bundled.mime("assets/Ship.GLB"),"mime");
        same("application/octet-stream",Bundled.mime("assets/data"),"unknown mime");
        System.out.println("BundledTest passed");
    }
}
