package dev.threert.play;

import org.json.JSONObject;

final class Development {
    static final boolean ENABLED=true;
    /** --es boot '{"gpuPasses":true,"frameLog":true}': any boot field of a development launch, merged last. Those two
     * write what was measured to files/trace.jsonl, one JSON object a line (android/bench/USAGE.md). */
    static void configure(MainActivity a,JSONObject boot){
        String extra=a.getIntent().getStringExtra("boot");
        if(extra==null)return;
        JSONObject o=Support.parse(extra);
        for(java.util.Iterator<String> it=o.keys();it.hasNext();){String k=it.next();Support.put(boot,k,o.opt(k));}
        if(o.optBoolean("gpuPasses")||o.optBoolean("frameLog"))new java.io.File(a.getFilesDir(),"trace.jsonl").delete();
    }
    /** --ez offline true: a project opens the package already on the device (tools/push-package.ts), never the published one. */
    static boolean offline(android.content.Intent intent){return intent!=null&&intent.getBooleanExtra("offline",false);}
    static synchronized void log(android.content.Context c,String line){
        try(java.io.FileWriter w=new java.io.FileWriter(new java.io.File(c.getFilesDir(),"trace.jsonl"),true)){
            w.write(line);w.write('\n');
        }catch(java.io.IOException e){android.util.Log.w(Support.TAG,"Trace "+e);}
    }
    static WebLayer reference(MainActivity a,JSONObject boot){
        Reference layer=new Reference(a,boot);
        layer.start();
        return layer;
    }
}
