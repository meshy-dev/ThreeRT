package dev.threert.play;

/** Pure JVM tests. Run with assertions enabled. */
public final class FrameBudgetTest {
    static final long MS=1_000_000L;
    FrameBudget budget;
    long clock=80_000*MS;
    int calls=0;
    FrameBudgetTest(int cap,int initial,int preference){
        budget=new FrameBudget(cap,initial,preference);
    }
    int simulate(int refresh,int renderHz,int seconds,int cpuMs,int gpuMs,int thermal){
        int presented=0;
        for(int i=0;i<renderHz*seconds;i++){
            clock+=Math.round(1e9/renderHz);
            if(!budget.due(clock))continue;
            presented++;
            boolean sample=++calls%8==0;
            budget.frame(clock,cpuMs*MS,sample?gpuMs*MS:-1,sample?clock-2*MS:0,thermal,refresh);
        }
        return presented;
    }
    void validHeight(){
        int h=budget.height();
        assert h>=270 && h%18==0 : "exact even backing size";
    }
    static FrameBudgetTest fixture(){return new FrameBudgetTest(720,720,0);}
    public static void main(String[] args){
        assert FrameBudget.workTargetNs(30)==24_666_667L;
        assert FrameBudget.workTargetNs(60)==12_333_333L;
        assert FrameBudget.presentationTime(20*MS,60,4)==78_333_333L;
        assert FrameBudget.presentationTime(20*MS,120,4)==82_500_000L;
        assert FrameBudget.presentationTime(20*MS,59.94f,4)>78_333_333L;
        assert FrameBudget.presentationTime(20*MS,90,4)==0;
        assert FrameBudget.presentationTime(20*MS,Float.NaN,4)==0;
        assert FrameBudget.presentationTime(Long.MAX_VALUE,60,3)==0;
        FrameBudget phase=new FrameBudget(720,540,30);
        long tick=16_666_667L;
        phase.frame(10*tick,22*MS,15*MS,10*tick,0,60);
        assert !phase.due(11*tick);
        assert phase.displaySlot(13*tick)==12*tick;
        phase.frame(13*tick,22*MS,15*MS,13*tick,0,60);
        assert phase.due(14*tick);
        phase.frame(14*tick,22*MS,15*MS,14*tick,0,60);
        assert !phase.due(15*tick);
        assert phase.displaySlot(24*tick)==24*tick;
        phase.frame(24*tick,40*MS,15*MS,24*tick,0,60);
        assert !phase.due(25*tick);
        FrameBudgetTest steady=fixture();
        assert steady.budget.lead()==5;
        // 14 + 15 ms keeps 30 Hz (under 13.5 ms both ways is headroom for 60 Hz)
        // while leaving room to tighten the presentation lead.
        FrameBudgetTest latency=fixture();
        latency.simulate(60,60,2,14,15,0);
        assert latency.budget.lead()==5;
        latency.simulate(60,60,4,14,15,0);
        assert latency.budget.lead()==4;
        latency.simulate(60,60,2,19,20,0);
        assert latency.budget.lead()==4;
        latency.simulate(60,60,2,23,25,0);
        assert latency.budget.lead()==5;
        assert steady.simulate(60,60,3,21,22,0)==90;
        assert steady.budget.height()==720 && steady.budget.target()==30;
        assert steady.simulate(120,120,2,19,23,0)==60;
        assert steady.simulate(90,90,2,18,22,0)==60;
        int windows=steady.budget.windows;
        steady.clock+=1000*MS;
        steady.simulate(60,60,1,20,22,0);
        assert steady.budget.windows<=windows+1 && steady.budget.height()==720;
        FrameBudgetTest slow=fixture();
        slow.simulate(60,20,1,18,58,-1);
        assert slow.budget.height()>=540 && slow.budget.height()<720;
        slow.simulate(60,20,8,17,61,-1);
        slow.validHeight();
        assert slow.budget.height()==270;
        // One good window is not yet a trend; resolution grows after two.
        slow.simulate(60,60,1,10,9,0);
        assert slow.budget.height()==270;
        slow.simulate(60,60,48,10,10,0);
        assert slow.budget.height()==720 && slow.budget.target()==60;
        assert slow.simulate(60,60,1,10,10,0)==60;
        slow.simulate(60,60,2,11,11,3);
        assert slow.budget.target()==30;
        slow.simulate(60,60,4,11,27,3);
        assert slow.budget.height()<720;
        FrameBudgetTest cpu=fixture();
        cpu.simulate(60,20,5,43,12,0);
        assert cpu.budget.height()==720 : "CPU pressure must not throw away resolution";
        cpu.budget.reset();
        cpu.simulate(60,20,4,14,0,0);
        assert cpu.budget.height()<720 : "missing GPU timer uses actual misses";
        FrameBudgetTest light=new FrameBudgetTest(540,540,30);
        assert light.simulate(60,60,15,5,5,-1)==450;
        assert light.budget.target()==30 : "manual target must not be promoted";
        FrameBudgetTest fast=new FrameBudgetTest(720,540,60);
        assert fast.simulate(60,60,3,8,21,0)==180;
        assert fast.budget.height()<540;
        fast.simulate(90,90,3,12,10,0);
        assert fast.budget.target()==30;
        FrameBudgetTest gpu=new FrameBudgetTest(720,324,60);
        gpu.simulate(60,30,5,11,27,0);
        assert gpu.budget.height()==270;
        FrameBudgetTest balanced=new FrameBudgetTest(720,324,30);
        balanced.simulate(60,15,5,29,65,0);
        assert balanced.budget.height()==288;
        FrameBudgetTest missing=new FrameBudgetTest(720,324,0);
        missing.simulate(60,15,4,13,0,0);
        assert missing.budget.height()==324;
        FrameBudgetTest logic=new FrameBudgetTest(720,324,60);
        logic.simulate(60,30,5,31,9,0);
        assert logic.budget.height()==324;
        for(int hz:new int[]{30,60,90,120,144}){
            for(int cap:new int[]{540,720,900,1080}){
                FrameBudgetTest t=new FrameBudgetTest(cap,540,0);
                for(int i=0;i<90;i++){
                    t.simulate(hz,hz,1,3+i%41,(i*17)%52,i%6-1);
                    t.validHeight();
                    assert t.budget.height()<=cap;
                }
            }
        }
        try { new FrameBudget(540,720,30);throw new AssertionError("bad height"); }
        catch (IllegalArgumentException expected){}

        // Dual-axis declarative profile tests:
        // 1. CPU overload steps cpuLevel up without sacrificing render resolution.
        FrameBudgetTest cpuProf=new FrameBudgetTest(720,414,0);
        cpuProf.budget.configureProfile(3,2,1,0,true);
        cpuProf.simulate(60,25,2,36,11,0);
        assert cpuProf.budget.height()==414 : "CPU profile step must preserve resolution";
        assert cpuProf.budget.cpuLevel()>0 && cpuProf.budget.gpuLevel()==1;

        // 2. Bandwidth-constrained low-tier GPU sheds heavy GPU profile before dropping below 414p.
        FrameBudgetTest bwProf=new FrameBudgetTest(720,414,0);
        bwProf.budget.configureProfile(3,2,1,1,true);
        bwProf.simulate(60,25,2,12,34,0);
        assert bwProf.budget.gpuLevel()==2 && bwProf.budget.height()==414 : "shed GPU passes before 324p";

        // 3. Low-tier device with profile unlocks 60 Hz promotion even at 324p once CPU+GPU < 13.5 ms.
        FrameBudgetTest low60=new FrameBudgetTest(720,324,0);
        low60.budget.configureProfile(3,2,3,2,true);
        low60.simulate(60,60,4,9,8,0);
        assert low60.budget.target()==60 : "profile headroom unlocks 60 Hz on low tier";

        // 4. Sustained >50% headroom promotes gpuLevel/cpuLevel back toward higher fidelity.
        FrameBudgetTest recover=new FrameBudgetTest(720,414,30);
        recover.budget.configureProfile(3,2,2,2,true);
        recover.simulate(60,60,12,8,7,0);
        assert recover.budget.gpuLevel()<2 || recover.budget.height()>414 : "headroom recovers detail";

        // 5. When cpuLevel is already at maxCpu and CPU still misses budget with fast GPU,
        // step gpuLevel to shed draw-call complexity while preserving resolution.
        FrameBudgetTest cpuDraw=new FrameBudgetTest(720,414,0);
        cpuDraw.budget.configureProfile(3,2,2,2,true);
        cpuDraw.simulate(60,22,2,34,11,0);
        assert cpuDraw.budget.gpuLevel()==3 && cpuDraw.budget.height()==414 : "CPU draw overload steps gpuLevel at maxCpu";

        System.out.println("Frame budget cadence, thermal pressure, fallback and bounds passed");
    }
}
