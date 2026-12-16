import type {DrawLimits} from './budget.ts';

// Resolution alone cannot fix a vertex or CPU bottleneck. Adjust the
// projected sizes of small details in discrete steps, without recompilation,
// clock scaling, skipping input or dropping simulation updates.
export interface HighLimits {
  detailPixels:number;
  instancePixels:number;
  reflectionHz:number;
  reflectionScale:number;
  probeFaces:number;
  shadowHz:number;
  shadowMaxSize:number;
  shadowTexelPixels:number;
}

export function highPressure(ultra:boolean,quality:string,target:number,initialProbeFaces=0) {
  const perf=!ultra&&quality==='performance';
  const base:HighLimits=ultra
    ? {detailPixels:.5,instancePixels:.9,reflectionHz:45,reflectionScale:.6,probeFaces:initialProbeFaces,shadowHz:30,shadowMaxSize:3072,shadowTexelPixels:1.4}
    : perf
      ? {detailPixels:2.4,instancePixels:3.5,reflectionHz:30,reflectionScale:.4,probeFaces:initialProbeFaces,shadowHz:20,shadowMaxSize:1536,shadowTexelPixels:3.2}
      : {detailPixels:1.5,instancePixels:2.2,reflectionHz:30,reflectionScale:.5,probeFaces:initialProbeFaces,shadowHz:30,shadowMaxSize:2048,shadowTexelPixels:2.2};
  const limits:HighLimits={...base};
  let last=0,total=0,frames=0,slow=0,good=0,step=0;
  const period=1000/(target===30?30:60);
  const minStep=ultra?0:-1;
  const maxStep=2;
  function apply(s:number){
    if(s<0){
      limits.detailPixels=Math.min(base.detailPixels,.7);
      limits.instancePixels=Math.min(base.instancePixels,1.1);
      limits.reflectionHz=60;
      limits.reflectionScale=Math.max(base.reflectionScale,.6);
      limits.probeFaces=initialProbeFaces;
      limits.shadowHz=60;
      limits.shadowTexelPixels=Math.min(base.shadowTexelPixels,1.5);
      return;
    }
    if(s===0){
      Object.assign(limits,base);
      return;
    }
    limits.detailPixels=Math.min(7,base.detailPixels+s*1.4);
    limits.instancePixels=Math.min(11,base.instancePixels+s*2.0);
    limits.reflectionHz=s===1?Math.min(30,base.reflectionHz):20;
    limits.reflectionScale=s===1?Math.min(.4,base.reflectionScale):.35;
    limits.probeFaces=0;
    limits.shadowHz=s===1?24:15;
    limits.shadowTexelPixels=base.shadowTexelPixels+s*1.2;
  }
  function observe(now:number){
    const gap=now-last;
    last=now;
    if(gap<=0||gap>1000){
      total=frames=good=slow=0;
      return;
    }
    total+=gap;
    frames++;
    if(gap>period*1.3)slow++;
    if(total<650||frames<6&&total<1250)return;
    const mean=total/frames;
    const strained=mean>period*1.22||slow*4>=frames;
    const easy=mean<=period*1.04&&slow<=1;
    good=easy?good+1:0;
    let next=step;
    if(strained&&step<maxStep){
      next=Math.min(maxStep,step+1);
    }else if(good>=4&&step>minStep){
      next=step-1;
    }
    total=frames=slow=0;
    if(step===next)return;
    step=next;
    good=0;
    apply(step);
    return step;
  }
  return {limits,observe};
}

export function scenePressure(base:DrawLimits,target:number) {
  const limits={...base};
  let last=0,total=0,frames=0,slow=0,good=0,step=0;
  const period=1000/(target===60?60:30);
  function syncBase(){
    limits.detailPixels=Math.min(20,base.detailPixels+step*4);
    limits.instancePixels=Math.min(27,base.instancePixels+step*5);
    limits.reflectionHz=step>=2?0:base.reflectionHz/(step+1);
    limits.particleLayers=Math.max(.65,base.particleLayers/(1+.65*step));
    if(step>=2||base.skipDenseVolumes)limits.skipDenseVolumes=true;
    else delete limits.skipDenseVolumes;
  }
  function observe(now:number){
    const gap=now-last;
    last=now;
    if(gap<=0||gap>1000){
      total=frames=good=slow=0;
      return;
    }
    total+=gap;
    frames++;
    if(gap>period*1.3)slow++;
    if(total<650||frames<6&&total<1250)return;
    const strained=total>frames*period*1.18||slow*4>=frames;
    const easy=total<=frames*period*1.045&&slow<=1;
    good=easy?good+1:0;
    const next=strained?Math.min(3,step+(total>frames*50?2:1)):good>=5?Math.max(0,step-1):step;
    total=frames=slow=0;
    if(step===next)return;
    step=next;
    good=0;
    syncBase();
    return step;
  }
  return {limits,observe,syncBase};
}
