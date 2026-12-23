package dev.threert.play;

import android.content.Context;
import android.hardware.display.DisplayManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.PerformanceHintManager;
import android.os.PowerManager;
import android.view.Display;
import android.view.Surface;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.atomic.AtomicLong;

/**
 * Optional, page-local Android scheduling hints. Construct anywhere. Serialize
 * attach, target, frame, pause/resume, detach and close on the render owner.
 * attach captures the calling Linux TID. Pass the SurfaceView's Display or null.
 * target(30/60) declares the actual pacing goal, target(0) withdraws it.
 * Call frame once per completed render task with measured CPU-side work in
 * nanoseconds, excluding idle, vsync and surface waits. This class never paces.
 *
 * Snapshot reads are cheap and initially unknown. active() means the OS gave
 * us a live ADPF session, not that it granted a particular clock or frame rate.
 * Pause keeps the requested target for resume. Detach drops the borrowed
 * Surface. Call close when the page is disposed, including on failed startup.
 */
final class GameHints implements AutoCloseable {
    private final Context app;
    // Serialize service calls, observer registration and cleanup away from both
    // the UI and render threads. The executor starts lazily on first attach.
    private final ExecutorService lane=Executors.newSingleThreadExecutor(r->new Thread(r,"ThreeRT-hints"));
    private final AtomicLong pending=new AtomicLong();
    private final Runnable submitSample=this::report;
    private volatile boolean closed;
    private volatile long revision, liveRevision=-1;
    private volatile int thermal=-1;
    private volatile float refresh,mode;
    private final boolean displayVote;
    private volatile boolean timestamps;

    // Render-owner state. A SurfaceHolder may reuse its Java Surface wrapper
    // after replacing the native window, so every attach gets a new binding.
    private Surface wantedSurface;
    private Display wantedDisplay;
    private int requested, tid, binding;
    private long work;
    private boolean paused, started;

    GameHints(Context context,boolean displayVote){
        app=context.getApplicationContext();
        this.displayVote=displayVote;
    }

    int thermalStatus(){return thermal;} // PowerManager.THERMAL_STATUS_* or -1
    float refreshHz(){return refresh;}   // current display refresh or 0
    float modeHz(){return mode>0?mode:refresh;}
    boolean active(){return !closed && liveRevision==revision;}
    void useTimestamps(boolean enabled){timestamps=enabled;}

    void attach(Surface surface,Display display){
        if(closed)return;
        wantedSurface=surface;
        wantedDisplay=surface==null?null:display;
        tid=android.os.Process.myTid();
        binding++;
        configure();
    }
    void target(int fps){target(fps,FrameBudget.workTargetNs(fps));}
    /** workNs: how long the page's part of a frame may take. */
    void target(int fps,long workNs){
        int next=fps==30||fps==60||fps==120?fps:0;
        if(closed||requested==next&&work==workNs)return;
        requested=next;
        work=workNs;
        configure();
    }
    void pause(){
        if(!closed&&!paused){paused=true;configure();}
    }
    void resume(){
        // A service callback queued before pause must not update new state.
        if(!closed&&paused){paused=false;binding++;configure();}
    }
    void detach(){attach(null,null);}

    void frame(long workNs){
        // Never queue an unbounded history behind a slow vendor service. Keep
        // the newest *actual* task duration, never a sum of multiple frames.
        if(workNs>0 && active() && pending.getAndSet(workNs)==0)post(submitSample);
    }

    @Override public void close(){
        if(closed)return;
        closed=true;
        wantedSurface=null;
        wantedDisplay=null;
        pending.set(0);
        if(started)lane.execute(this::release);
        lane.shutdown(); // drains accepted work, never waits for a join
    }

    private void post(Runnable task){
        if(closed)return;
        try{lane.execute(task);}
        catch(RejectedExecutionException ignored){} // late observer racing close
    }

    private void configure(){
        long rev=++revision;
        pending.set(0);
        Surface surface=paused?null:wantedSurface;
        Display display=wantedDisplay;
        int owner=tid, fps=requested, id=binding;
        long budget=work;
        if(surface==null&&!started)return;
        started=true;
        post(()->{
            if(closed)return;
            if(surface==null||bound!=id)release();
            if(surface==null||rev!=revision)return;
            if(window==null){
                bound=id;
                window=surface;
                observe(display);
            }
            goal=fps;
            vote();
            if(fps==0){stopSession();return;}
            if(Build.VERSION.SDK_INT<31||unavailable)return;
            try{
                if(session==null)session=Api31.start(app,owner,budget);
                else session.update(budget);
                if(session==null)unavailable=true;
                else liveRevision=rev;
            }catch(RuntimeException|LinkageError unsupported){
                unavailable=true;
                stopSession();
            }
        });
    }

    // All fields below and all platform resources belong to the helper lane.
    private Surface window;
    private int bound=-1,goal;
    private float voted;
    private boolean unavailable;
    private Api31 session;
    private DisplayManager displays;
    private DisplayManager.DisplayListener displayListener;
    private PowerManager power;
    private PowerManager.OnThermalStatusChangedListener thermalListener;

    private void report(){
        long ns=pending.getAndSet(0);
        if(ns==0||!active()||session==null)return;
        try{session.report(ns);}
        catch(RuntimeException|LinkageError unsupported){
            unavailable=true;
            stopSession();
        }
    }

    private void stopSession(){
        liveRevision=-1;
        if(session!=null){
            try{session.close();}catch(RuntimeException|LinkageError ignored){}
            session=null;
        }
    }

    private void observe(Display display){
        int id=bound;
        try{
            power=app.getSystemService(PowerManager.class);
            if(power!=null){
                thermal=power.getCurrentThermalStatus();
                thermalListener=status->{if(!closed&&bound==id)thermal=status;};
                power.addThermalStatusListener(this::post,thermalListener);
            }
        }catch(RuntimeException|LinkageError ignored){}
        if(display==null)return;
        try{
            displays=app.getSystemService(DisplayManager.class);
            if(displays!=null){
                int watched=display.getDisplayId();
                displayListener=new DisplayManager.DisplayListener(){
                    private void changed(int displayId,boolean removed){
                        if(displayId==watched)post(()->{
                            if(closed||id!=bound)return;
                            if(removed)mode=refresh=0;
                            else readRate(display);
                            vote();
                        });
                    }
                    public void onDisplayAdded(int n){changed(n,false);}
                    public void onDisplayChanged(int n){changed(n,false);}
                    public void onDisplayRemoved(int n){changed(n,true);}
                };
                displays.registerDisplayListener(displayListener,new Handler(Looper.getMainLooper()));
            }
        }catch(RuntimeException|LinkageError ignored){}
        readRate(display);
    }

    // getRefreshRate() can report the app's own divisor after a 30 fps
    // vote. Use the active physical mode to decide whether to try 60 again.
    private void readRate(Display display){
        try{
            float hz=display.isValid()?display.getRefreshRate():0;
            refresh=Float.isFinite(hz)&&hz>0?hz:0;
            float m=refresh>0?display.getMode().getRefreshRate():0;
            mode=Float.isFinite(m)&&m>0?m:0;
        }catch(RuntimeException|LinkageError ignored){mode=refresh=0;}
    }

    // Preserve fractional modes (59.94 -> 29.97). Never vote 60 on a
    // 90 Hz panel, or round an unrelated panel cadence to the nearest goal.
    static float compatibleRate(float hz,int fps){
        if(!Float.isFinite(hz)||hz<=0||(fps!=30&&fps!=60&&fps!=120))return 0;
        int n=Math.round(hz/fps);
        if(n<1)return 0;
        float rate=hz/n;
        return Math.abs(rate-fps)<=fps*.002f?rate:0;
    }

    private void vote(){
        if(!displayVote||window==null||Build.VERSION.SDK_INT<30)return;
        // A 30 Hz vote on a 60 Hz mode can throttle Choreographer itself.
        // Keep full-rate ticks while scheduling exact Vulkan display times.
        float rate=timestamps && goal==30 && FrameBudget.presentationTime(1,modeHz(),4)>0
                ?0:compatibleRate(modeHz(),goal);
        if(rate==voted)return;
        try{
            if(!window.isValid())return;
            // The two-argument API uses seamless transitions. Zero removes
            // our preference, including while a paused frame stays visible.
            window.setFrameRate(rate,Surface.FRAME_RATE_COMPATIBILITY_DEFAULT);
            voted=rate;
        }catch(RuntimeException|LinkageError ignored){}
    }

    private void release(){
        bound=-1;
        goal=0;
        vote();
        voted=0;
        window=null;
        stopSession();
        unavailable=false;
        if(displays!=null && displayListener!=null){
            try{displays.unregisterDisplayListener(displayListener);}catch(RuntimeException|LinkageError ignored){}
        }
        if(power!=null && thermalListener!=null){
            try{power.removeThermalStatusListener(thermalListener);}catch(RuntimeException|LinkageError ignored){}
        }
        displayListener=null;
        thermalListener=null;
        displays=null;
        power=null;
        mode=refresh=0;
        thermal=-1;
    }

    // Keep API 31 types out of the class loaded on Android 10 and 11.
    private static final class Api31 {
        private final PerformanceHintManager.Session handle;
        private Api31(PerformanceHintManager.Session handle){this.handle=handle;}
        static Api31 start(Context app,int tid,long budget){
            PerformanceHintManager manager=app.getSystemService(PerformanceHintManager.class);
            if(manager==null)return null;
            PerformanceHintManager.Session handle=manager.createHintSession(new int[]{tid},budget);
            return handle==null?null:new Api31(handle);
        }
        void update(long ns){handle.updateTargetWorkDuration(ns);}
        void report(long ns){handle.reportActualWorkDuration(ns);}
        void close(){handle.close();}
    }
}
