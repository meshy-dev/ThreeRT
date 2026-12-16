package dev.threert.play;

import android.util.Log;
import android.os.*;
import java.util.*;
import org.json.*;
import java.io.*;
import java.nio.charset.StandardCharsets;
import static dev.threert.play.Support.*;

/** Sample actual submitted frames only. Keep the JS/UI/CPU timings separate from cadence. */
final class Metrics {
    private final MainActivity activity;
    private final JSONObject boot;
    private long previous, activeAt, start, first;
    private final long begin=System.nanoTime();
    private final ArrayList<long[]> frames=new ArrayList<>();
    private volatile boolean done, interrupted;
    private boolean changedSize;
    boolean finished(){return done;}
    synchronized boolean interrupt(){
        if(!boot.optBoolean("benchmark")||done||interrupted)return false;
        interrupted=true;
        return true;
    }
    private int width,height;
    private JSONObject materials;
    private int rounds;
    private int target,thermal=-1;
    private int profileGpu=-1,profileCpu=-1,profileMaxGpu,profileMaxCpu;
    private float hz;
    private boolean adpf;
    void profile(int gpu,int cpu,int maxGpu,int maxCpu){
        if(done||interrupted)return;
        profileGpu=gpu;profileCpu=cpu;profileMaxGpu=maxGpu;profileMaxCpu=maxCpu;
    }
    void environment(int rate,GameHints hints){
        if(done||interrupted)return;
        target=rate;
        thermal=hints.thermalStatus();
        hz=hints.refreshHz();
        adpf=hints.active();
    }
    private String signal="";
    private final JSONArray passSamples=new JSONArray();
    private final JSONArray activitySamples=new JSONArray();
    void activity(JSONObject msg){
        if(start>0&&!done&&!interrupted&&activitySamples.length()<512)
            activitySamples.put(json("frame",frames.size(),"clockMs",msg.optInt("clockMs",-1),"speed",msg.optInt("speed",-1)));
    }
    void passes(JSONObject msg){
        if(start>0&&!done&&passSamples.length()<512)passSamples.put(msg);
    }
    void drew(){if(first==0){first=System.nanoTime();trace("First presentation "+(first-begin)/1000000+" ms");}}
    long startup(){return (first-begin)/1000000L;}
    void materials(JSONObject msg){if(done||interrupted)return;materials=msg;trace("Materials "+msg);}
    void backing(JSONObject msg){
        if(done||interrupted)return;
        int w=msg.optInt("width"),h=msg.optInt("height");
        if(w<=0||h<=0)return;
        if(start!=0&&width>0&&(width!=w||height!=h))changedSize=true;
        if(msg.optBoolean("changedSize"))changedSize=true;
        width=w;height=h;
        trace("Backing "+w+"x"+h);
    }
    Metrics(MainActivity a,JSONObject boot) {activity=a;this.boot=boot;}
    boolean first(){return first==0;}
    void activate(JSONObject info){
        if(done||interrupted)return;
        if(activeAt==0)activeAt=System.nanoTime();
        rounds=Math.max(1,info.optInt("rounds"));
        signal=info.optString("reason");
    }
    void nativeFrame(long vsync,long[] s,boolean active) {
        drew();
        if(!boot.optBoolean("benchmark")||done||interrupted||!active||vsync-activeAt<boot.optInt("warmup",3000)*1000000L)return;
        if(start==0){previous=start=vsync;return;}
        boolean auto=boot.optBoolean("adaptive");
        long[] row=Arrays.copyOf(s,s.length+(auto?6:1));
        if(auto){
            row[s.length]=width;
            row[s.length+1]=height;
            row[s.length+2]=target;
            row[s.length+3]=thermal;
            row[s.length+4]=adpf?1:0;
        }
        row[row.length-1]=vsync;
        row[0]=vsync-previous;previous=vsync;
        frames.add(row);
        if(vsync-start<boot.optInt("duration",12000)*1000000L && frames.size()<10000)return;
        done=true;
        ArrayList<long[]> snapshot=new ArrayList<>(frames);
        new Thread(()->{
            JSONArray raw=new JSONArray();
            for(long[] line:snapshot){
                JSONArray r=new JSONArray();
                for(long v:line)r.put(v);
                raw.put(r);
            }
            finish(raw,startup(), "wgpu/Vulkan");
        },"ThreeRT-results").start();
    }
    void finish(JSONArray rows,long startup,String backend){
        synchronized(this){
            if(interrupted)return;
            done=true;
        }
        try{
            int n=rows.length();
            if(n<2)throw new IOException("Insufficient rendered frames");
            long[] intervals=new long[n];
            long sum=0,slow=0,draws=0;
            for(int i=0;i<n;i++){
                JSONArray row=rows.getJSONArray(i);
                long t=row.getLong(0);
                if(t<=0)throw new IOException("Nonmonotonic frame");
                sum+=t;intervals[i]=t;if(t>34000000L)slow++;
                draws+=row.optLong(5);
            }
            Arrays.sort(intervals);
            JSONObject report=json("game",boot.getJSONObject("game").getString("slug"),"renderer",boot.optString("renderer"),
                "backend",backend,"height",boot.optInt("resolution"),"tune",boot.optString("tune"),"startupMs",startup,
                "preset",boot.optString("preset"),"fixed",boot.optBoolean("fixed"),"passProfile",boot.optBoolean("profile"),
                "backingWidth",width,"backingHeight",height,"changedSize",changedSize,"warmupMs",boot.optInt("warmup"),"seed",boot.optInt("seed"),"device",Build.MODEL,"sdk",Build.VERSION.SDK_INT,"time",System.currentTimeMillis(),
                "fps",n*1e9/sum,"count",n,"ms",sum/1e6,"p50",intervals[(n-1)/2]/1e6,
                "p95",intervals[(int)Math.ceil(n*.95)-1]/1e6,"p99",intervals[(int)Math.ceil(n*.99)-1]/1e6,
                "over34Pct",100.0*slow/n,"meanDraws",draws/(double)n);
            if(materials!=null)put(report,"materials",materials);
            put(report,"durationMs",boot.optInt("duration"));
            put(report,"runId",boot.optString("runId"));
            put(report,"active",true);
            put(report,"adaptive",boot.optBoolean("adaptive"));
            JSONObject devProfile=boot.optJSONObject("deviceProfile");
            if(devProfile!=null)put(report,"deviceTier",devProfile.optString("tier"));
            if(boot.optBoolean("adaptive")) {
                put(report,"initialHeight",boot.optInt("initialHeight"));
                put(report,"targetFps",boot.optInt("targetFps"));
                put(report,"refreshHz",hz);
            }
            if(profileGpu>=0||profileCpu>=0){
                put(report,"profileGpuLevel",profileGpu);
                put(report,"profileCpuLevel",profileCpu);
                put(report,"profileMaxGpuLevel",profileMaxGpu);
                put(report,"profileMaxCpuLevel",profileMaxCpu);
            }
            put(report,"rounds",rounds);
            put(report,"signal",signal);
            put(report,"entryToActiveMs",activeAt>begin?(activeAt-begin)/1000000L:0);
            put(report,"version",boot.getJSONObject("game").optString("version"));
            put(report,"revision",boot.getJSONObject("game").optString("entrySha256"));
            if(Build.VERSION.SDK_INT>=31)put(report,"soc",Build.SOC_MODEL);
            JSONObject full=parse(report.toString());
            put(full,"columns","vsyncDeltaNs,totalHostNs,acquireNs,guestNs,presentNs,draws,writes,writeBytes,submits,bindingNs"+(rows.getJSONArray(0).length()>10?",passes,gpuNs,gpuVsyncNs,blit,pipelines,pipelineNs,cacheBytes,rasterDraws,rasterBatches,rasterStateChanges,rasterStateReused,"+
                (boot.optBoolean("adaptive")?"width,height,targetFps,thermal,adpf,":"")+"vsyncNs":""));
            put(full,"frames",rows);
            if(passSamples.length()>0)put(full,"passSamples",passSamples);
            if(activitySamples.length()>0)put(full,"activitySamples",activitySamples);
            android.util.AtomicFile target=new android.util.AtomicFile(new File(activity.getFilesDir(),"metrics.json"));
            FileOutputStream f=target.startWrite();
            try { f.write(full.toString().getBytes(StandardCharsets.UTF_8)); target.finishWrite(f); }
            catch(IOException e) {target.failWrite(f);throw e;}
            trace("RESULT "+report);
            activity.runOnUiThread(()->activity.result(boot,report));
        }catch(Exception e){
            Log.e(TAG,"Benchmark output",e);
            activity.runOnUiThread(()->activity.interrupted(boot));
        }
    }
}
