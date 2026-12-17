import {active,reducedLighting} from './lighting-state.ts';
import {extractPassExposure} from './exposure.ts';
export {reducedLighting,extractPassExposure};
// Choose the presentation path from the workload, before r187 eagerly compiles
// shadow, velocity and effect variants. A profile may tighten the limits, but
// is never required to recognize a heavy scene.
import {approximateMaterials,displayExposure,reducedAttributes,renderPolicy} from './policy.ts';
import {colorPlan,withColorOutput} from './attachments.ts';
import {installTransforms} from './transforms.ts';
import {highPressure,scenePressure} from './pressure.ts';
import {prepareDraws,prepareHighDraws} from './draw-budget.ts';
import {installLocalLights} from './local-lights.ts';

export interface DrawLimits {
  detailPixels:number;
  instancePixels:number;
  reflectionHz:number;
  probeHz:number;
  localLights:number;
  particleLayers:number;
  skipDenseVolumes?:boolean;
  omitDecorations?:readonly string[];
}
export const defaults:DrawLimits={
  detailPixels:6,instancePixels:10,reflectionHz:1,probeHz:0,localLights:1,particleLayers:2
};

export function singleView(pass:any,renderer:any){
  if(!pass?.isPassNode||pass.scope!=='color'||!pass.scene?.isScene||
     !pass.camera?.isPerspectiveCamera||pass.camera.isArrayCamera||
     pass._layers||pass._viewport||pass._scissor||pass.overrideMaterial||pass.scene.overrideMaterial||
     pass.opaque===false||pass.transparent===false||pass.contextNode||
     renderer.autoClear===false||renderer.xr?.isPresenting||renderer.getOutputRenderTarget?.())return false;
  const outputs=pass._mrt?.outputNodes;
  return !!outputs?.output&&!!outputs.velocity&&Object.keys(outputs).every(
    name=>['output','normal','velocity','depth'].includes(name));
}

// Creation order alone cannot identify the input of a postprocessing graph.
// Follow r187's public node edges, including pass texture references. Opaque
// closures and unusually deep or unrelated graphs keep the publisher path.
export function usesPass(output:any,pass:any){
  const stack=[output],seen=new Set<any>();
  while(stack.length&&seen.size<2048){
    const node=stack.pop();
    if(!node||seen.has(node))continue;
    if(node===pass||node.passNode===pass)return true;
    seen.add(node);
    if(node.isNode&&typeof node.getChildren==='function'){
      for(const child of node.getChildren())stack.push(child);
    }
  }
  return false;
}

export function workload(scene:any){
  let triangles=0,draws=0,lights=0;
  scene.traverse((o:any)=>{
    if(o.isLight)lights++;
    if(!o.isMesh||!o.geometry)return;
    const g=o.geometry;
    const vertices=g.index?.count??g.attributes?.position?.count??0;
    const size=Math.min(vertices,g.drawRange?.count??Infinity);
    triangles+=Math.floor(size/3)*(o.isInstancedMesh?o.count:1);
    draws++;
  });
  return {triangles,draws,lights,heavy:triangles>=500000||triangles>=150000&&draws>=100};
}

// A scene environment is not sampled by the reduced lighting model. Keep
// the first complete probe for explicit users, avoid baking all six faces and
// GGX mip levels again when the app refreshes that exact destination.
const environments=new WeakMap<object,()=>any>();
const frozenProbes=new WeakMap<object,(texture:object)=>boolean>();
const filtered=new WeakMap<object,{source:object;renderer:object}>();
export function installEnvironment(generator:any){
  const capture=generator.fromScene;
  const sources=new WeakMap<object,{scene:object;at:number;sx:number;sy:number;sz:number}>();
  function readSun(scene:any):[number,number,number]{
    let sx=NaN,sy=NaN,sz=NaN;
    const children=scene?.children;
    if(Array.isArray(children)){
      for(let i=0;i<children.length;i++){
        const v=children[i]?.sunPosition?.value;
        if(v&&typeof v.x==='number'){sx=v.x;sy=v.y;sz=v.z;break;}
      }
    }
    return [sx,sy,sz];
  }
  generator.fromScene=function(scene:any,...args:any[]){
    const dest=args[3]?.renderTarget;
    const [sx,sy,sz]=readSun(scene);
    const now=typeof performance==='object'?performance.now():0;
    const prev=dest?sources.get(dest):undefined;
    if(dest?.texture?.isPMREMTexture&&prev&&prev.scene===scene&&
       environments.get(this._renderer)?.()===dest.texture){
      const sameSun=(Number.isNaN(sx)&&Number.isNaN(prev.sx))||
        (Math.abs(sx-prev.sx)+Math.abs(sy-prev.sy)+Math.abs(sz-prev.sz)<0.04);
      if(sameSun&&now-prev.at<4000)return dest;
    }
    const result=capture.call(this,scene,...args);
    if(result?.texture?.isPMREMTexture){
      if(!sources.has(result))result.addEventListener?.('dispose',()=>sources.delete(result));
      sources.set(result,{scene,at:now,sx,sy,sz});
    }
    return result;
  };
  const prefilter=generator.fromCubemap;
  if(!prefilter)return;
  generator.fromCubemap=function(cube:any,dest?:any){
    // CubeCamera can signal a fresh PMREM version even when all its
    // renders were skipped. Check the actual source/destination pair,
    // including when a newly-visible material constructs its own node.
    const prior=filtered.get(dest);
    if(prior&&prior.source===cube&&prior.renderer===this._renderer&&
       frozenProbes.get(this._renderer)?.(cube))return dest;
    const result=prefilter.call(this,cube,dest);
    if(result&&cube?.isRenderTargetTexture&&cube.isCubeTexture){
      if(!filtered.has(result))result.addEventListener?.('dispose',()=>filtered.delete(result));
      filtered.set(result,{source:cube,renderer:this._renderer});
    }else if(result)filtered.delete(result);
    return result;
  };
}

// Only the display pass and its optional environment captures participate.
// A texture used by an arbitrary second camera, a readback, XR or a composite
// of multiple views remains under the control of the source renderer.
export function budgetPipeline(pipeline:any,pass:any,boot:any,log:(data:object)=>void,live:()=>boolean){
  const renderer=pipeline.renderer;
  if(!renderer||!renderer.shadowMap||typeof renderer.compileAsync!=='function')return;
  const policy=renderPolicy(boot);
  const {limits,observe}=scenePressure(policy.drawLimits??defaults,boot.targetFps);
  let selected:any,frame=0,now=0,inside=0,primary=false;
  let checked:any,output:any,skip=0;
  function eligible(){
    if(!live()||!singleView(pass,renderer))return false;
    if(output&&pipeline.outputNode===output)return true;
    if(!usesPass(pipeline.outputNode,pass))return false;
    output=pipeline.outputNode;
    return true;
  }
  let filter:ReturnType<typeof prepareDraws>;
  function select(s:any){
    if(pass.scene!==s||!eligible())return false;
    if(s===selected)return true;
    if(s===checked&&skip>0){skip--;return false;}
    checked=s;
    const load=workload(s);
    if(!load.heavy){skip=29;return false;}
    selected=s;
    environments.set(renderer,()=>pass.scene===selected&&eligible()?selected.environment:undefined);
    frozenProbes.set(renderer,texture=>!limits.probeHz&&frozen.has(texture)&&pass.scene===selected&&eligible());
    installTransforms(Object.getPrototypeOf(s),boot);
    filter??=prepareDraws(renderer,limits,boot);
    log({mode:'single-view',...load,limits});
    return true;
  }
  const compile=renderer.compileAsync;
  renderer.compileAsync=function(scene:any,camera:any,...args:any[]){
    if(scene===pass.scene&&camera===pass.camera&&(!this.getRenderTarget()||this.getRenderTarget()===pass.renderTarget)){
      // A new RenderPipeline starts with a constant output. Skip redundant
      // prewarming of that temporary graph, but never replace its render
      // until the actual output links to the scene pass.
      if(select(scene)||pipeline.outputNode?.type==='ConstNode'&&live()&&singleView(pass,this)&&workload(scene).heavy)
        return Promise.resolve();
    }
    return compile.call(this,scene,camera,...args);
  };
  const probes=new WeakMap<object,Float64Array>();
  const render=renderer.render;
  const before=new WeakMap<object,number>();
  const frozen=new WeakSet<object>();
  let installed=false;
  function limitUpdates(){
    const nodeFrame=renderer._nodes?.nodeFrame;
    if(installed||!nodeFrame?.updateBeforeNode)return;
    installed=true;
    const update=nodeFrame.updateBeforeNode;
    nodeFrame.updateBeforeNode=function(n:any){
      if(inside){
        if(n.type==='ReflectorBaseNode'&&!n.depth&&n.textureNode){
          const last=before.get(n);
          if(last!==undefined&&(!limits.reflectionHz||now-last<1000/limits.reflectionHz))return;
          before.set(n,now);
          const resolution=n.resolutionScale;
          n.resolutionScale=Math.min(resolution,.25);
          try{return update.call(this,n);}finally{n.resolutionScale=resolution;}
        }
      }
      return update.call(this,n);
    };
  }
  renderer.render=function(scene:any,camera:any){
    if(!selected||scene!==selected||pass.scene!==selected||!eligible())return render.call(this,scene,camera);
    const target=this.getRenderTarget();
    const cube=target?.texture?.isCubeTexture&&camera!==pass.camera;
    if(cube){
      const face=this.getActiveCubeFace();
      let times=probes.get(target);
      if(!times){
        times=new Float64Array(6).fill(-Infinity);
        probes.set(target,times);
        const texture=target.texture;
        target.addEventListener?.('dispose',()=>{probes.delete(target);frozen.delete(texture);});
      }
      if(times[face]!==-Infinity&&(!limits.probeHz||now-times[face]<1000/limits.probeHz)){
        if(!limits.probeHz&&!times.includes(-Infinity))frozen.add(target.texture);
        return;
      }
      frozen.delete(target.texture);
      times[face]=now;
    }else if(!inside&&(!primary||camera!==pass.camera||target))return render.call(this,scene,camera);
    const root=!inside;
    const shadow=this.shadowMap,enabled=shadow.enabled,env=scene.environment,exposure=this.toneMappingExposure;
    inside++;
    try{
      if(root){
        active.add(this);
        shadow.enabled=false;
        scene.environment=null;
        const passExp=pipeline.outputColorTransform===false?extractPassExposure(pipeline.outputNode,pass):null;
        const pipeScale=passExp?passExp.scale:1;
        const envLift=passExp?1.0:1.18;
        this.toneMappingExposure=exposure*pipeScale*envLift;
        (this as any).__trtPipelineGrade=passExp?.grade??undefined;
        limitUpdates();
        filter.enter(scene,camera,frame,!!cube);
      }
      return render.call(this,scene,camera);
    }
    finally{
      inside--;
      if(root){
        active.delete(this);
        shadow.enabled=enabled;
        this.toneMappingExposure=exposure;
        (this as any).__trtPipelineGrade=undefined;
        scene.environment=env;
        filter.exit();
      }
    }
  };
  const original=pipeline.render;
  pipeline.render=function(...args:any[]){
    if(this.renderer!==renderer||renderer.getRenderTarget()||!select(pass.scene))
      return original.apply(this,args);
    const plan=colorPlan(pass,renderer);
    if(plan==='pipeline')return original.apply(this,args);
    now=performance.now();
    const step=observe(now);
    if(step!==undefined)log({mode:'detail',step,limits});
    frame++;
    primary=true;
    try{return withColorOutput(renderer,plan,()=>renderer.render(pass.scene,pass.camera));}
    finally{primary=false;}
  };
}

type CubeProgress={initMask:number;nextFace:number;nextCycle?:number};

// Honor an explicit shadow budget for the same scene's cube cameras too.
// The initial six faces can precede the first display frame.
function drawProbe(renderer:any,render:Function,scene:any,camera:any,disable?:boolean){
  const shadow=renderer.shadowMap;
  if(!disable||!shadow?.enabled)return render.call(renderer,scene,camera);
  shadow.enabled=false;
  try{return render.call(renderer,scene,camera);}
  finally{shadow.enabled=true;}
}

// Limit completed updates in Hz, stagger work to at most one face per frame.
// Only a complete six-face cycle invalidates the prefiltered environment.
function advanceProbe(st:CubeProgress,face:number,alreadyUpdated:number,hz:number,now:number){
  if(!(hz>0)||alreadyUpdated||face!==st.nextFace)return false;
  if(st.nextFace===0){
    if(now<(st.nextCycle??-Infinity))return false;
    st.nextCycle=now+1000/hz;
  }
  st.nextFace=(st.nextFace+1)%6;
  return true;
}

// High-capability adaptive path: preserves the publisher's full RenderPipeline
// (post-processing, bloom, GTAO, TRAA, dynamic shadows, IBL, reflections,
// clearcoat and normal maps) while applying lossless cluster/span culling and
// adaptive cadence on auxiliary cubemap, reflector and directional shadow passes.
export function fullPipelineBudget(pipeline:any,pass:any,boot:any,log:(data:object)=>void,live:()=>boolean){
  const renderer=pipeline.renderer;
  if(!renderer||!renderer.shadowMap||typeof renderer.compileAsync!=='function')return;
  const ultra=boot?.preset==='ultra';
  const policy=renderPolicy(boot);
  const {limits,observe}=highPressure(ultra,String(boot?.quality??'auto'),boot?.targetFps??0,policy);
  let selected:any,frame=0,now=0,inside=0,insideReflector=0;
  let checked:any,output:any,skip=0;
  let filter:ReturnType<typeof prepareHighDraws>;
  const dirtyCubes=new Set<object>();
  const frozenCubes=new WeakSet<object>();

  function eligible(){
    if(!live()||!pass?.isPassNode||pass.scope!=='color'||!pass.scene?.isScene||
       !pass.camera?.isPerspectiveCamera||pass.camera.isArrayCamera||
       renderer.xr?.isPresenting||renderer.getOutputRenderTarget?.())return false;
    if(output&&pipeline.outputNode===output)return true;
    if(!usesPass(pipeline.outputNode,pass))return false;
    output=pipeline.outputNode;
    return true;
  }

  function capShadowSize(sh:any){
    if(sh?.mapSize?.width>limits.shadowMaxSize){
      const h=Math.max(1,Math.round(sh.mapSize.height*limits.shadowMaxSize/sh.mapSize.width));
      sh.mapSize.set(limits.shadowMaxSize,h);
    }
  }

  let compiledOnce=false;
  function select(s:any){
    if(pass.scene!==s||!eligible())return false;
    if(s===selected)return true;
    if(s===checked&&skip>0){skip--;return false;}
    checked=s;
    const load=workload(s);
    if(load.triangles<40000&&load.draws<36){skip=29;return false;}
    selected=s;
    compiledOnce=true;
    installTransforms(Object.getPrototypeOf(s),boot);
    environments.set(renderer,()=>pass.scene===selected&&eligible()?selected.environment:undefined);
    frozenProbes.set(renderer,texture=>!dirtyCubes.has(texture)&&frozenCubes.has(texture)&&pass.scene===selected&&eligible());
    s.traverse((obj:any)=>{
      if(obj.isLight&&obj.castShadow&&obj.shadow&&!obj.shadow.map)capShadowSize(obj.shadow);
    });
    filter??=prepareHighDraws(renderer,limits,boot);
    log({mode:ultra?'ultra-pipeline':'high-pipeline',...load,limits});
    return true;
  }

  const compile=renderer.compileAsync;
  renderer.compileAsync=function(scene:any,camera:any,...args:any[]){
    if(scene===pass.scene&&camera===pass.camera&&(!this.getRenderTarget()||this.getRenderTarget()===pass.renderTarget)){
      // A temporary pipeline output cannot warm the actual inline display
      // variant. Its shadows, target formats and lighting graph all differ.
      // Match the same single-view constraints as the unprofiled path.
      if(!args.length&&!this.getRenderTarget()&&pipeline.outputNode?.type==='ConstNode'&&
         policy.directColor&&approximateMaterials(boot)&&live()&&singleView(pass,this)&&workload(scene).heavy)
        return Promise.resolve();
      if(compiledOnce&&selected===scene&&eligible())return Promise.resolve();
      if(pipeline.outputNode?.type!=='ConstNode')compiledOnce=true;
    }
    return compile.call(this,scene,camera,...args);
  };

  let auxHooked=false;
  const reflectorLast=new WeakMap<object,number>();
  const shadowLast=new WeakMap<object,number>();
  function limitAuxiliaryNodes(){
    const nodeFrame=renderer._nodes?.nodeFrame;
    if(auxHooked||!nodeFrame?.updateBeforeNode)return;
    auxHooked=true;
    const update=nodeFrame.updateBeforeNode;
    nodeFrame.updateBeforeNode=function(n:any){
      if(inside){
        if(n.type==='ReflectorBaseNode'&&!n.depth&&n.textureNode){
          const last=reflectorLast.get(n);
          if(last!==undefined&&(!limits.reflectionHz||now-last<1000/limits.reflectionHz))return;
          reflectorLast.set(n,now);
          const orig=n.resolutionScale;
          n.resolutionScale=Math.min(orig,limits.reflectionScale);
          insideReflector++;
          try{return update.call(this,n);}finally{insideReflector--;n.resolutionScale=orig;}
        }
        if(n.shadow&&n.light&&typeof n.updateShadow==='function'){
          // Reuse already-rendered shadow maps inside planar reflector passes instead
          // of re-rendering every cascade shadow map twice in the same frame.
          if(insideReflector>0&&n.shadowMap)return;
          const last=shadowLast.get(n);
          if(last===undefined)capShadowSize(n.shadow);
          else if(limits.shadowHz<60&&(!limits.shadowHz||now-last<1000/limits.shadowHz))return;
          shadowLast.set(n,now);
          return update.call(this,n);
        }
      }
      return update.call(this,n);
    };
  }

  const cubeState=new WeakMap<object,CubeProgress>();
  let facesThisFrame=0;
  const render=renderer.render;
  renderer.render=function(scene:any,camera:any){
    const target=this.getRenderTarget();
    const cube=target?.texture?.isCubeTexture&&camera!==pass.camera;
    if(cube&&scene===pass.scene&&(selected===scene||select(scene))&&eligible()){
      const face=this.getActiveCubeFace();
      const tex=target.texture;
      let st=cubeState.get(target);
      if(!st){
        st={initMask:0,nextFace:0};
        cubeState.set(target,st);
        target.addEventListener?.('dispose',()=>{cubeState.delete(target);dirtyCubes.delete(tex);frozenCubes.delete(tex);});
      }
      // Always complete all 6 faces on initial capture so frame 1 IBL is complete.
      if(st.initMask!==0x3f){
        const result=drawProbe(this,render,scene,camera,policy.shadowsOff);
        st.initMask|=1<<face;
        dirtyCubes.add(tex);
        if(st.initMask===0x3f)frozenCubes.add(tex);
        return result;
      }
      const hz=Math.min(limits.probeHz,policy.current?.probeHz??0);
      if(!advanceProbe(st,face,facesThisFrame,hz,now))return;
      facesThisFrame++;
      // Re-run PMREM prefilter once per completed 6-face cycle.
      if(st.nextFace===0)dirtyCubes.add(tex);
      if(!inside){
        filter.enter(scene,pass.camera);
        try{return drawProbe(this,render,scene,camera,policy.shadowsOff);}
        finally{filter.exit();}
      }
      return drawProbe(this,render,scene,camera,policy.shadowsOff);
    }
    if(!target&&drawingInline(renderer)&&scene===pass.scene){
      try{return render.call(this,scene,camera);}
      finally{facesThisFrame=0;dirtyCubes.clear();}
    }
    return render.call(this,scene,camera);
  };

  const original=pipeline.render;
  pipeline.render=function(...args:any[]){
    if(this.renderer!==renderer||renderer.getRenderTarget()||!select(pass.scene))
      return original.apply(this,args);
    now=performance.now();
    const step=observe(now);
    if(step!==undefined)log({mode:'high-detail',step,limits});
    frame++;
    limitAuxiliaryNodes();
    inside++;
    filter.enter(pass.scene,pass.camera);
    try{
      return original.apply(this,args);
    }finally{
      facesThisFrame=0;
      dirtyCubes.clear();
      filter.exit();
      inside--;
    }
  };
}

const pipelineManaged=new WeakSet<object>();
const inlineDraw=new WeakMap<object,boolean>();
export const drawingInline=(renderer:object)=>inlineDraw.has(renderer);
export function retireImperativeBudget(renderer:object){
  pipelineManaged.add(renderer);
}

// The same RenderPipeline can move between a full pass and inline output.
// Avoid applying both budgets to a draw and always restore nested renders.
export function renderInline(renderer:any,scene:any,camera:any,hasPassExposure=false){
  const nested=inlineDraw.get(renderer);
  inlineDraw.set(renderer,hasPassExposure);
  try{return renderer.render(scene,camera);}
  finally{
    if(nested===undefined)inlineDraw.delete(renderer);
    else inlineDraw.set(renderer,nested);
  }
}

// Generic workload-driven budget for imperative single-pass and multi-pass
// WebGL-migrated scenes that call renderer.render(scene, camera) directly
// (including offscreen EffectComposer / custom HDR post-processing targets)
// rather than constructing a TSL RenderPipeline.
export function installImperativeBudget(renderer:any,boot:any){
  if(!renderer||!boot||boot.tune==='stock'||boot.tune==='bridge')return;
  const high=['high','ultra'].includes(boot.preset);
  const low=['mobile','rapid'].includes(boot.preset);
  if(!high&&!low)return;
  const ultra=boot.preset==='ultra';
  const rapid=boot.preset==='rapid';
  const policy=renderPolicy(boot);
  installLocalLights(renderer,policy);
  const liveDraw=policy.drawLimits;
  const highCtrl=high?highPressure(ultra,String(boot.quality??'auto'),boot.targetFps??0,policy):null;
  const lowBase:DrawLimits=liveDraw?{...liveDraw}:{...defaults,localLights:Math.max(2,defaults.localLights)};
  const canInline=boot.adaptive&&policy.levels?.some(level=>level.post==='inline-tonemap');
  const economy=()=>low||drawingInline(renderer)||!!canInline&&!!policy.directColor&&!pipelineManaged.has(renderer);
  const lowCtrl=low||canInline?scenePressure(lowBase,boot.targetFps??(high?60:30)):null;

  let selected:any,checked:any,skip=0,frame=0,now=0,lastFrameNow=-1,inside=0,heavyScene=false;
  let highFilter:ReturnType<typeof prepareHighDraws>|undefined;
  let lowFilter:ReturnType<typeof prepareDraws>|undefined;
  const cubeState=new WeakMap<object,CubeProgress>();
  const dirtyCubes=new Set<object>();
  const frozenCubes=new WeakSet<object>();
  let facesThisFrame=0,localShadowsThisFrame=0;

  let auxHooked=false;
  const shadowLast=new WeakMap<object,number>();
  const reflectorLast=new WeakMap<object,number>();

  function resizeShadow(sh:any,limit:number){
    if(sh?.mapSize?.width>limit){
      const h=Math.max(1,Math.round(sh.mapSize.height*limit/sh.mapSize.width));
      sh.mapSize.set(limit,h);
    }
  }

  function hookAuxiliaryNodes(){
    const nodeFrame=renderer._nodes?.nodeFrame;
    if(auxHooked||!nodeFrame?.updateBeforeNode)return;
    auxHooked=true;
    const update=nodeFrame.updateBeforeNode;
    nodeFrame.updateBeforeNode=function(n:any){
      if(inside&&(!pipelineManaged.has(renderer)||drawingInline(renderer))){
        if(n.type==='ReflectorBaseNode'&&!n.depth&&n.textureNode){
          const hz=highCtrl&&!economy()?highCtrl.limits.reflectionHz:lowCtrl!.limits.reflectionHz;
          if(!hz)return;
          const scale=highCtrl&&!economy()?highCtrl.limits.reflectionScale:.25;
          const last=reflectorLast.get(n);
          if(last!==undefined&&now-last<1000/hz)return;
          reflectorLast.set(n,now);
          const orig=n.resolutionScale;
          n.resolutionScale=Math.min(orig,scale);
          try{return update.call(this,n);}finally{n.resolutionScale=orig;}
        }
        if(n.shadow&&n.light&&typeof n.updateShadow==='function'){
          const isLocal=!!(n.light.isSpotLight||n.light.isPointLight);
          const maxSz=highCtrl&&!economy()?highCtrl.limits.shadowMaxSize:(rapid||isLocal?512:1024);
          if(n.shadow.mapSize?.width>maxSz){
            resizeShadow(n.shadow,maxSz);
          }
          const hz=highCtrl&&!economy()?highCtrl.limits.shadowHz:(rapid?12:isLocal?15:20);
          const last=shadowLast.get(n);
          if(last!==undefined){
            if(!hz||now-last<1000/hz)return;
            if(economy()&&isLocal&&localShadowsThisFrame>=1)return;
          }
          if(isLocal)localShadowsThisFrame++;
          shadowLast.set(n,now);
          return update.call(this,n);
        }
      }
      return update.call(this,n);
    };
  }

  function select(s:any){
    if(s===selected)return true;
    if(s===checked&&skip>0){skip--;return false;}
    checked=s;
    const load=workload(s);
    const hasDeclarative=!!(liveDraw||policy.shaderFastMath||policy.staticBatching);
    if(!hasDeclarative&&load.triangles<25000&&load.draws<30){skip=29;return false;}
    selected=s;
    heavyScene=load.heavy;
    installTransforms(Object.getPrototypeOf(s),boot);
    if(!pipelineManaged.has(renderer)){
      if(lowCtrl)environments.set(renderer,()=>economy()&&approximateMaterials(boot)?selected?.environment:undefined);
      frozenProbes.set(renderer,tex=>!dirtyCubes.has(tex)&&frozenCubes.has(tex));
    }
    s.traverse((obj:any)=>{
      if(obj.isLight&&obj.castShadow&&obj.shadow){
        const isLocal=!!(obj.isSpotLight||obj.isPointLight);
        const maxSz=highCtrl&&!economy()?highCtrl.limits.shadowMaxSize:(rapid||isLocal?512:1024);
        resizeShadow(obj.shadow,maxSz);
      }
    });
    if(highCtrl&&!economy())highFilter??=prepareHighDraws(renderer,highCtrl.limits,boot);
    if(lowCtrl&&economy())lowFilter??=prepareDraws(renderer,lowCtrl.limits,boot);
    return true;
  }

  const compile=renderer.compileAsync;
  if(typeof compile==='function'&&low){
    renderer.compileAsync=function(scene:any,camera:any,...args:any[]){
      if(!pipelineManaged.has(renderer)&&approximateMaterials(boot)&&
         scene?.isScene&&camera?.isPerspectiveCamera&&select(scene)){
        return Promise.resolve();
      }
      return compile.call(this,scene,camera,...args);
    };
  }

  const render=renderer.render;
  renderer.render=function(scene:any,camera:any){
    if(pipelineManaged.has(renderer)&&!drawingInline(renderer)||!scene?.isScene||!camera?.isCamera||this.xr?.isPresenting)
      return render.call(this,scene,camera);
    const target=this.getRenderTarget();
    const cube=!!target?.texture?.isCubeTexture;
    if(cube&&(scene===selected||select(scene))){
      const face=this.getActiveCubeFace();
      const tex=target.texture;
      let st=cubeState.get(target);
      if(!st){
        st={initMask:0,nextFace:0};
        cubeState.set(target,st);
        target.addEventListener?.('dispose',()=>{cubeState.delete(target);dirtyCubes.delete(tex);frozenCubes.delete(tex);});
      }
      if(st.initMask!==0x3f){
        const result=drawProbe(this,render,scene,camera,policy.shadowsOff);
        st.initMask|=1<<face;
        dirtyCubes.add(tex);
        if(st.initMask===0x3f)frozenCubes.add(tex);
        return result;
      }
      const hz=highCtrl&&!economy()?highCtrl.limits.probeHz:lowCtrl?.limits.probeHz??0;
      if(!advanceProbe(st,face,facesThisFrame,Math.min(hz,policy.current?.probeHz??0),now))return;
      facesThisFrame++;
      if(st.nextFace===0)dirtyCubes.add(tex);
      return drawProbe(this,render,scene,camera,policy.shadowsOff);
    }
    if(inside||scene.overrideMaterial||!camera.isPerspectiveCamera||camera.isArrayCamera||!select(scene))
      return render.call(this,scene,camera);

    const t=performance.now();
    if(t-lastFrameNow>2){
      now=lastFrameNow=t;
      frame++;
      facesThisFrame=0;
      localShadowsThisFrame=0;
      dirtyCubes.clear();
      if(lowCtrl&&liveDraw){
        lowBase.detailPixels=liveDraw.detailPixels;
        lowBase.instancePixels=liveDraw.instancePixels;
        lowBase.reflectionHz=liveDraw.reflectionHz;
        lowBase.probeHz=liveDraw.probeHz;
        lowBase.localLights=liveDraw.localLights;
        lowBase.particleLayers=liveDraw.particleLayers;
        lowCtrl.limits.localLights=liveDraw.localLights;
        lowCtrl.limits.probeHz=liveDraw.probeHz;
        if(liveDraw.omitDecorations!==undefined)lowCtrl.limits.omitDecorations=liveDraw.omitDecorations;
        lowCtrl.syncBase();
      }
      if(highCtrl&&!economy())highCtrl.observe(now);
      else if(lowCtrl)lowCtrl.observe(now);
    }
    const direct=economy();
    if(direct&&lowCtrl)lowFilter??=prepareDraws(renderer,lowCtrl.limits,boot);
    if(!direct&&highCtrl)highFilter??=prepareHighDraws(renderer,highCtrl.limits,boot);
    hookAuxiliaryNodes();
    const shadow=this.shadowMap,shadowEnabled=shadow?.enabled;
    const shadowType=shadow?.type;
    const nearest=low&&policy.current?.shadows!=='full';
    const disableShadows=!!shadow&&(policy.shadowsOff||rapid&&!policy.current?.shadows&&!policy.stableShadows&&heavyScene);
    if(shadow){
      if(nearest)shadow.type=0;
      if(disableShadows)shadow.enabled=false;
    }
    const savedEnv=scene.environment,savedExp=this.toneMappingExposure;
    // The environment may be the only source of indirect light. A request
    // for cheaper surface detail alone must not also remove that light.
    const stripEnv=direct&&!!lowFilter&&reducedAttributes(boot)&&(rapid||!!policy.staticBatching)&&savedEnv!=null;
    if(stripEnv)scene.environment=null;
    const display=!target&&!this.getOutputRenderTarget?.();
    const scale=display&&!drawingInline(renderer)?displayExposure(policy):1;
    const lift=display&&stripEnv&&!inlineDraw.get(renderer)?1.18:1;
    const adjust=scale*lift!==1&&typeof savedExp==='number';
    if(adjust)this.toneMappingExposure=savedExp*scale*lift;
    inside++;
    try{
      if(!direct&&highFilter)highFilter.enter(scene,camera);
      else if(lowFilter){
        if(approximateMaterials(boot))active.add(this);
        lowFilter.enter(scene,camera,frame,false);
      }
      return render.call(this,scene,camera);
    }finally{
      if(stripEnv)scene.environment=savedEnv;
      if(adjust)this.toneMappingExposure=savedExp;
      if(disableShadows&&shadow)shadow.enabled=shadowEnabled;
      if(nearest&&shadow)shadow.type=shadowType;
      if(!direct&&highFilter)highFilter.exit();
      else if(lowFilter){
        active.delete(this);
        lowFilter.exit();
      }
      inside--;
    }
  };
}
