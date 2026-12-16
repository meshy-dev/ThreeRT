package dev.threert.play;

import java.util.Arrays;

/**
 * Owner-thread presentation policy. Times are physical nanoseconds, never a
 * simulated clock. Skipping a callback leaves the next real timestamp intact.
 * A target is a scheduling preference, not an achievement reported as FPS.
 */
final class FrameBudget {
    private static final int[] HEIGHTS={270,288,324,360,414,468,540,594,648,720,810,900,990,1080};
    private static final int NORMAL_MIN=Arrays.binarySearch(HEIGHTS,324);
    private static final long MS=1_000_000L;
    private final int ceiling;
    private final int floor;
    private final int normalMin;
    private final boolean highTier;
    private int level;
    private final long[] gpu=new long[48],cpu=new long[120];
    private int ng,nc,miss,up,fast,gpuUp,cpuUp;
    private long first,last,begin,settle,credit;
    private final int preference;
    private int fps;
    private int lead=5,light;
    private float refresh;
    private int maxGpu,maxCpu,gpuLevel,cpuLevel;
    private boolean bandwidthConstrained,lastWindowClean;
    long cpu75, gpu75;
    int windows;
    String decision="start";

    FrameBudget(int cap,int initial,int preference){
        this(cap,initial,preference,324,false);
    }

    FrameBudget(int cap,int initial,int preference,int minNormalHeight,boolean highTier){
        ceiling=Arrays.binarySearch(HEIGHTS,cap);
        normalMin=Arrays.binarySearch(HEIGHTS,minNormalHeight);
        int baseFloor=Arrays.binarySearch(HEIGHTS,highTier?(preference==30?648:540):(preference==30?288:270));
        floor=highTier?Math.min(normalMin,baseFloor):baseFloor;
        level=Arrays.binarySearch(HEIGHTS,initial);
        if(ceiling<0||normalMin<NORMAL_MIN||level<normalMin||level>ceiling||preference!=0&&preference!=30&&preference!=60)
            throw new IllegalArgumentException("Unsupported frame budget");
        this.preference=preference;
        this.highTier=highTier;
        fps=(highTier||preference==60)?60:30;
    }
    int height(){return HEIGHTS[level];}
    int target(){return fps;}
    int lead(){return lead;}
    int gpuLevel(){return gpuLevel;}
    int cpuLevel(){return cpuLevel;}
    int maxGpuLevel(){return maxGpu;}
    int maxCpuLevel(){return maxCpu;}
    boolean hasProfile(){return maxGpu>0||maxCpu>0;}
    boolean stable(){return windows>=3&&lastWindowClean;}

    void configureProfile(int maxGpuLevel,int maxCpuLevel,int initGpuLevel,int initCpuLevel,boolean tileBandwidthConstrained){
        maxGpu=Math.max(0,maxGpuLevel);
        maxCpu=Math.max(0,maxCpuLevel);
        gpuLevel=Math.max(0,Math.min(maxGpu,initGpuLevel));
        cpuLevel=Math.max(0,Math.min(maxCpu,initCpuLevel));
        bandwidthConstrained=tileBandwidthConstrained;
        gpuUp=cpuUp=0;
    }

    // ADPF measures the render owner alone. Leave the tail of each period
    // for submission, compositor scheduling and frame-to-frame variation.
    static long workTargetNs(int fps){return Math.round(740_000_000d/fps);}
    // A display timestamp is a lower bound, in Choreographer's monotonic
    // clock. Aim halfway between refreshes to tolerate phase jitter.
    static long presentationTime(long stamp,float hz,int ticks){
        if(stamp<=0||ticks<2||ticks>5||!Float.isFinite(hz)||hz<59||hz>241)return 0;
        int ratio=Math.round(hz/60);
        if(Math.abs(hz/ratio-60)>.12f)return 0;
        long delay=Math.round((ticks*ratio-.5)*1e9/hz);
        return stamp<=Long.MAX_VALUE-delay?stamp+delay:0;
    }
    void reset(){
        first=last=begin=settle=credit=0;
        ng=nc=miss=up=fast=gpuUp=cpuUp=light=0;
        lastWindowClean=false;
    }
    // Allow half a refresh of jitter around a target. Choreographer is
    // armed before invoking the guest, so a late frame cannot queue a backlog.
    boolean due(long stamp){
        if(last==0||stamp<last)return true;
        double hz=refresh>=24&&refresh<=360?refresh:60;
        return stamp-last+credit>=1e9/fps-.48e9/hz;
    }
    // Keep the original 30 Hz phase across a single missed display refresh.
    // Leave longer stalls behind. Never queue callbacks or change guest time.
    long displaySlot(long stamp){
        if(last<=0||stamp<=last||fps!=30||!Float.isFinite(refresh)||refresh<59||refresh>241)return stamp;
        int ticks=Math.round(refresh/30);
        if(Math.abs(refresh/ticks-30)>.06f)return stamp;
        long tick=Math.round(1e9/refresh);
        long delay=stamp-last+credit-ticks*tick;
        return delay>tick/2&&delay<tick*3/2?stamp-tick:stamp;
    }
    private static long percentile(long[] a,int count){
        if(count==0)return 0;
        Arrays.sort(a,0,count);
        return a[(count*3-1)/4];
    }
    private boolean change(int next,int rate,String why,long stamp){
        return changeProfile(next,rate,gpuLevel,cpuLevel,why,stamp);
    }
    private boolean changeProfile(int next,int rate,int nextGpu,int nextCpu,String why,long stamp){
        level=next;
        if(fps!=rate)credit=0;
        fps=rate;
        gpuLevel=Math.max(0,Math.min(maxGpu,nextGpu));
        cpuLevel=Math.max(0,Math.min(maxCpu,nextCpu));
        decision=why;
        up=fast=gpuUp=cpuUp=0;
        // Exclude in-flight timings and allocation from the next control window.
        // They stay in the benchmark stream.
        settle=stamp+300*MS;
        return true;
    }

    /** Observe a submitted frame, never an idle menu tick. gpuToken identifies
     * the original frame of an asynchronous timestamp pair. Zero means missing. */
    boolean frame(long stamp,long work,long device,long gpuToken,int thermal,float hz){
        refresh=hz;
        long gap=stamp-last;
        if(last==0||gap<=0||gap>750*MS){
            reset();
            first=begin=last=stamp;
            return false;
        }
        if(first==0)first=stamp;
        credit=stamp-displaySlot(stamp);
        last=stamp;
        if(stamp<settle)return false;
        if(begin==0)begin=stamp;
        long period=1_000_000_000L/fps;
        if(nc<cpu.length)cpu[nc++]=Math.max(0,work);
        if(device>0&&gpuToken>=begin&&gpuToken<=stamp&&ng<gpu.length)gpu[ng++]=device;
        if(gap>period*6/5)miss++;
        long window=stamp-begin;
        if(window<850*MS||nc<14&&window<1550*MS)return false;
        int count=nc,misses=miss;
        long cpuTime=cpu75=percentile(cpu,nc),gpuTime=gpu75=percentile(gpu,ng);
        begin=0;ng=nc=miss=0;
        windows++;
        // STATUS_SEVERE and above ask the app to reduce load. Treat absent
        // sensors (-1) as unknown and never infer GPU work from CPU time.
        boolean hot=thermal>=3,late=misses*8>=count;
        lastWindowClean=!hot&&!late;
        // Four 60 Hz ticks reduce input latency when there is headroom.
        // Retain an extra tick under pressure to absorb varying submission,
        // compositor and driver costs. This never changes the simulated dt.
        if(fps==30){
            if(late||gpuTime==0||cpuTime+gpuTime>=41*MS){lead=5;light=0;}
            else if(cpuTime+gpuTime<=34*MS){
                if(++light>=4){lead=4;light=0;}
            }else light=0;
        }
        boolean supports60=hz==0||hz>=59&&Math.abs(hz/60-Math.round(hz/60))<.03;
        boolean supports120=highTier&&hz>=118&&Math.abs(hz/120-Math.round(hz/120))<.03;
        boolean warmingUp=highTier&&thermal<3&&stamp-first<3000*MS;
        if(fps==120&&(hot||!supports120||!warmingUp&&(late||gpuTime>7_600_000L||cpuTime>7_600_000L)))
            return change(level,60,hot?"thermal":!supports120?"display":"sustain60",stamp);
        boolean demote30=highTier
            ? !warmingUp&&(preference==30&&late&&(level<=normalMin&&gpuLevel==maxGpu||Math.max(cpuTime,gpuTime)>21_500_000L)
                || preference==0&&late&&level<=floor&&gpuLevel==maxGpu&&Math.max(cpuTime,gpuTime)>26_500_000L)
            : preference==0&&late&&(level==floor&&gpuLevel==maxGpu||cpuLevel==maxCpu&&cpuTime>period*96/100);
        if(fps==60&&(hot||!supports60||demote30))
            return change(level,30,hot?"thermal":!supports60?"display":"sustain",stamp);

        long goal=hot?period*67/100:period*84/100;
        boolean cpuReduce=!warmingUp&&cpuLevel<maxCpu&&(cpuTime>goal*11/10 || late&&cpuTime>goal*95/100 || hot&&cpuTime>goal);
        // Avoid chasing a CPU bottleneck by making an already fast raster
        // pass smaller. Without GPU timestamps, use deadline misses only.
        boolean reduce=!warmingUp&&(gpuTime>goal*11/10 || late&&gpuTime>goal*9/10 ||
            gpuTime==0&&late&&cpuTime<goal) || hot&&gpuTime==0;
        // Require real GPU misses at the normal minimum before cutting
        // further. Neither missing timestamps nor CPU stalls can trigger it.
        boolean strained=level<=normalMin&&late&&gpuTime>period;
        int minimum=strained?floor:Math.min(level,normalMin);
        boolean preferGpuProfile=gpuLevel<maxGpu&&(preference==60 || level<=minimum || bandwidthConstrained&&HEIGHTS[level]<=468);
        if(reduce&&preferGpuProfile){
            int nextCpu=cpuReduce?cpuLevel+1:cpuLevel;
            return changeProfile(level,fps,gpuLevel+1,nextCpu,cpuReduce?"cpu+gpuProfile":"gpuProfile",stamp);
        }
        if(reduce&&level>minimum){
            int next=level-1;
            if(gpuTime>0){
                double wanted=height()*Math.sqrt((double)goal/gpuTime);
                while(next>minimum&&level-next<3&&HEIGHTS[next]>wanted)next--;
            }
            int nextCpu=cpuReduce?cpuLevel+1:cpuLevel;
            return changeProfile(next,fps,gpuLevel,nextCpu,hot?"thermal":gpuTime==0?"cadence":"gpu",stamp);
        }
        if(reduce&&gpuLevel<maxGpu){
            int nextCpu=cpuReduce?cpuLevel+1:cpuLevel;
            return changeProfile(level,fps,gpuLevel+1,nextCpu,"gpuProfile",stamp);
        }
        if(cpuReduce){
            return changeProfile(level,fps,gpuLevel,cpuLevel+1,"cpuProfile",stamp);
        }
        // When cpuLevel has already reached maxCpu, shedding scene/draw complexity
        // via gpuLevel (e.g. static batching, object omission, simpler geometry)
        // reduces CPU draw-submission work without sacrificing render resolution.
        boolean cpuDrawReduce=!warmingUp&&gpuLevel<maxGpu&&cpuLevel==maxCpu&&
            (cpuTime>goal*11/10 || late&&cpuTime>goal*95/100 || hot&&cpuTime>goal);
        if(cpuDrawReduce){
            return changeProfile(level,fps,gpuLevel+1,cpuLevel,"cpuDrawProfile",stamp);
        }
        boolean cool=thermal<2&&!late;
        boolean autoProfilePromo=hasProfile()&&fps==30&&preference==0;
        if(autoProfilePromo){
            if(cool&&level>=normalMin&&supports60&&HEIGHTS[level]>=324&&
                gpuTime>0&&Math.max(gpuTime,cpuTime)<13_500_000L){
                if(++fast>=2)return change(level,60,"headroom",stamp);
            }else fast=0;
        }
        // Pixel count predicts the conservative cost of the next step. Grow
        // cleanly and leave a safety margin for changing camera coverage.
        if(cool&&level<ceiling&&cpuTime<goal&&gpuTime>0&&
            gpuTime*Math.pow((double)HEIGHTS[level+1]/height(),2)<goal*.92) {
            if(++up>=2)return change(level+1,fps,"detail",stamp);
        } else up=0;
        if(!autoProfilePromo){
            if(cool&&fps==30&&(preference!=30||highTier&&level>=normalMin)&&supports60&&HEIGHTS[level]>=360&&
                gpuTime>0&&Math.max(gpuTime,cpuTime)<13_500_000L){
                if(++fast>=2)return change(level,60,"headroom",stamp);
            }else if(cool&&fps==60&&preference!=30&&supports120&&
                (preference==60?level>=normalMin:level==ceiling)&&
                gpuTime>0&&Math.max(gpuTime,cpuTime)<6_800_000L){
                if(++fast>=2)return change(level,120,"headroom120",stamp);
            }else fast=0;
        }
        if(cool&&preference!=60&&gpuLevel>0&&level>=normalMin&&gpuTime>0&&gpuTime<goal*52/100&&cpuTime<goal*78/100){
            if(++gpuUp>=3)return changeProfile(level,fps,gpuLevel-1,cpuLevel,"gpuDetail",stamp);
        }else gpuUp=0;
        if(cool&&preference!=60&&cpuLevel>0&&cpuTime>0&&cpuTime<goal*50/100&&(gpuTime==0||gpuTime<goal*80/100)){
            if(++cpuUp>=3)return changeProfile(level,fps,gpuLevel,cpuLevel-1,"cpuDetail",stamp);
        }else cpuUp=0;
        return false;
    }
}
