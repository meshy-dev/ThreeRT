import {renderPolicy} from './policy.ts';
import {directOutput} from '../../raster/js/output.ts';
import {installStableShadows} from './stable-shadows.ts';
import {installLOD} from './lod.ts';
import {installViewport} from './scaler.ts';
import {installImperativeBudget} from './budget.ts';
import {installStaticBatching} from './static-batch.ts';

// Fold imperative `setRenderTarget(rt); clear(); render(...)` sequences when
// autoClear is false into the upcoming render pass's loadOp='clear', avoiding
// an extra empty clear-only render pass and tiled GMEM store/reload cycle.
function coalesceTargetClears(renderer:any){
  const origClear=renderer.clear,origRender=renderer.render,origSetRT=renderer.setRenderTarget;
  if(typeof origClear!=='function'||typeof origRender!=='function'||typeof origSetRT!=='function')return;
  const hasColor=typeof renderer.getClearColor==='function'&&typeof renderer.setClearColor==='function';
  let pending:{target:any;face:number;mip:number;c:boolean;d:boolean;s:boolean;cr:number;cg:number;cb:number;ca:number}|null=null;
  const makeColor=()=>({r:0,g:0,b:0,isColor:true,copy(c:any){this.r=c.r;this.g=c.g;this.b=c.b;return this;}});
  const tmpColor=makeColor(),prevColor=makeColor();
  function withClearColor<T>(self:any,p:NonNullable<typeof pending>,fn:()=>T):T{
    if(!hasColor||!p.c)return fn();
    const prev=self.getClearColor(prevColor),pa=self.getClearAlpha?.()??1;
    if(prev.r===p.cr&&prev.g===p.cg&&prev.b===p.cb&&pa===p.ca)return fn();
    const pr=prev.r,pg=prev.g,pb=prev.b;
    tmpColor.r=p.cr;tmpColor.g=p.cg;tmpColor.b=p.cb;
    self.setClearColor(tmpColor,p.ca);
    try{return fn();}finally{prevColor.r=pr;prevColor.g=pg;prevColor.b=pb;self.setClearColor(prevColor,pa);}
  }
  function flush(self:any){
    if(!pending)return;
    const p=pending;pending=null;
    const cur=self.getRenderTarget(),cf=self.getActiveCubeFace?.()??0,cm=self.getActiveMipmapLevel?.()??0;
    if(cur!==p.target||cf!==p.face||cm!==p.mip)origSetRT.call(self,p.target,p.face,p.mip);
    withClearColor(self,p,()=>origClear.call(self,p.c,p.d,p.s));
    if(cur!==p.target||cf!==p.face||cm!==p.mip)origSetRT.call(self,cur,cf,cm);
  }
  renderer.clear=function(color=true,depth=true,stencil=true){
    const rt=this.getRenderTarget();
    if(!rt||this.autoClear||this._scissorTest){
      flush(this);
      return origClear.call(this,color,depth,stencil);
    }
    const face=this.getActiveCubeFace?.()??0,mip=this.getActiveMipmapLevel?.()??0;
    if(pending&&(pending.target!==rt||pending.face!==face||pending.mip!==mip))flush(this);
    const col=hasColor?this.getClearColor(tmpColor):tmpColor;
    const ca=hasColor?(this.getClearAlpha?.()??1):1;
    if(pending){
      if(color){pending.c=true;pending.cr=col.r;pending.cg=col.g;pending.cb=col.b;pending.ca=ca;}
      pending.d||=!!depth;pending.s||=!!stencil;
    }else pending={target:rt,face,mip,c:!!color,d:!!depth,s:!!stencil,cr:col.r,cg:col.g,cb:col.b,ca};
  };
  renderer.setRenderTarget=function(target:any,face?:number,mip?:number){
    if(pending&&(pending.target!==target||(face??0)!==pending.face||(mip??0)!==pending.mip))flush(this);
    return origSetRT.call(this,target,face,mip);
  };
  renderer.render=function(scene:any,camera:any){
    if(pending){
      const rt=this.getRenderTarget(),face=this.getActiveCubeFace?.()??0,mip=this.getActiveMipmapLevel?.()??0;
      if(pending.target===rt&&pending.face===face&&pending.mip===mip&&!this._scissorTest){
        const p=pending;pending=null;
        const ac=this.autoClear,acc=this.autoClearColor,acd=this.autoClearDepth,acs=this.autoClearStencil;
        this.autoClear=true;this.autoClearColor=p.c;this.autoClearDepth=p.d;this.autoClearStencil=p.s;
        try{return withClearColor(this,p,()=>origRender.call(this,scene,camera));}
        finally{this.autoClear=ac;this.autoClearColor=acc;this.autoClearDepth=acd;this.autoClearStencil=acs;}
      }
      flush(this);
    }
    return origRender.call(this,scene,camera);
  };
  for(const fn of ['readRenderTargetPixels','readRenderTargetPixelsAsync','copyFramebufferToTexture','copyTextureToTexture']){
    const orig=renderer[fn];
    if(typeof orig==='function')renderer[fn]=function(...args:any[]){flush(this);return orig.apply(this,args);};
  }
}

function disableOffscreenMsaa(renderer:any){
  const origSetRT=renderer.setRenderTarget;
  if(typeof origSetRT!=='function')return;
  renderer.setRenderTarget=function(target:any,...args:any[]){
    if(target&&target.samples>0)target.samples=0;
    return origSetRT.call(this,target,...args);
  };
}

// Only for titles which redraw their whole output every frame. A resolve texture
// holds the result. No subsequent pass needs to reload the multisample storage.
function discardResolvedSamples(renderer:any){
  const target=renderer._getFrameBufferTarget;
  if(typeof target!=='function'||renderer.samples<2)return;
  renderer._getFrameBufferTarget=function(){
    const t=target.call(this);
    if(t?.isPostProcessingRenderTarget&&this.autoClear&&!this.getOutputRenderTarget()){
      if(this.autoClearColor)t.storeMultisampledColorBuffer=false;
      if(this.autoClearDepth)t.storeMultisampledDepthBuffer=false;
      if(this.autoClearStencil)t.storeMultisampledStencilBuffer=false;
    }
    return t;
  };
}

// In the pinned mobile revisions the display pass always clears depth and
// is the last user of that texture. Adreno can leave it in tile memory.
// Leave offscreen targets, viewport/scissor composites and loads unchanged.
export function discardDisplayDepth(renderer:any){
  const backend=renderer.backend;
  const get=backend._getDefaultRenderPassDescriptor;
  if(!get||!renderer.depth||renderer.stencil)return;
  const begin=backend.beginRender;
  const installed=new WeakSet();
  let eligible=false;
  backend.beginRender=function(ctx:any){
    eligible=ctx.textures===null && ctx.clearDepth && !ctx.scissor && !ctx.viewport &&
      !ctx.renderTarget && !ctx.occlusionQueryCount && !ctx.camera?.isArrayCamera;
    try{return begin.call(this,ctx);}
    finally{eligible=false;}
  };
  backend._getDefaultRenderPassDescriptor=function(){
    const descriptor=get.call(this);
    const ds=descriptor.depthStencilAttachment;
    if(ds && !installed.has(ds)){
      installed.add(ds);
      let op=ds.depthStoreOp;
      Object.defineProperty(ds,'depthStoreOp',{
        enumerable:true,configurable:true,
        get:()=>eligible && ds.depthLoadOp==='clear' && !ds.depthReadOnly?'discard':op,
        set:value=>{op=value;}
      });
    }
    return descriptor;
  };
}

// R187 uses 5 rotated, hardware-filtered depth comparisons in its standard PCF.
// The mobile TSL graph uses a single nearest depth test and caps the
// shadow atlas. Apply once to each new scene, before shadow textures are built.
function mobileShadows(renderer:any,small:boolean){
  const seen=new WeakSet<any>();
  const sun=new WeakMap<any,{map:any,tick:number}>();
  const dir=new WeakMap<any,{maps:any[],frame:number}>();
  for(const fn of ['compileAsync','render']){
    const next=renderer[fn];
    renderer[fn]=function(scene:any,...args:any[]){
      if(scene?.isScene&&!seen.has(scene)) {
        seen.add(scene);
        this.shadowMap.type=0;
        const directional:any[]=[];
        const camera=args[0];
        const trimSun=small&&camera?.isPerspectiveCamera&&camera.far>=300;
        scene.traverse((obj:any)=>{
          if(small&&obj.isSkyMesh&&obj.cloudCoverage?.isUniformNode&&obj.cloudCoverage.value>0){
            obj.cloudCoverage.value=0;
          }
          const s=obj.isLight&&obj.shadow;
          if(!s||s.map)return;
          if(trimSun&&obj.isSunLight&&obj.castShadow&&s.isSunLightShadow&&s._viewportCount===2&&s.getViewportCount?.()===2){
            const tiles=s.getFrameExtents?.();
            if(tiles?.x===2&&tiles.y===1){s._viewportCount=1;tiles.x=1;}
          }
          const limit=small&&(obj.isSunLight||obj.isDirectionalLight)?512:1024;
          if(s.mapSize.width>limit)s.mapSize.set(limit,Math.max(1,Math.round(s.mapSize.height*limit/s.mapSize.width)));
          if(small&&obj.isSunLight&&s.autoUpdate){
            sun.set(scene,{map:s,tick:-Infinity});
            s.autoUpdate=false;
            s.needsUpdate=true;
          }else if(small&&obj.isDirectionalLight&&obj.castShadow&&s.autoUpdate){
            directional.push(s);
            s.autoUpdate=false;
            s.needsUpdate=true;
          }
        });
        if(directional.length)dir.set(scene,{maps:directional,frame:0});
      }
      if(fn==='render'){
        const light=sun.get(scene);
        if(light){
          const t=performance.now();
          if(t-light.tick>=84){light.tick=t;light.map.needsUpdate=true;}
        }
        const d=dir.get(scene);
        if(d&&((d.frame++&1)===0)){
          for(let i=0;i<d.maps.length;i++)d.maps[i].needsUpdate=true;
        }
      }
      return next.call(this,scene,...args);
    };
  }
}

export function configureDisplay(renderer:any) {
  const boot=(globalThis as any).__boot;
  if(!boot)return;
  installViewport(renderer,boot);
  installLOD(renderer,boot);
  const policy=renderPolicy(boot);
  policy.beforeDisplay?.(renderer,boot);
  if(policy.stableShadows)installStableShadows(renderer,boot);
  if(boot.preset==='mobile'||boot.preset==='rapid'){
    if(boot.tune!=='stock'){
      discardDisplayDepth(renderer);
      disableOffscreenMsaa(renderer);
      installStaticBatching(renderer,boot);
    }
    renderer._samples=0;
    directOutput(renderer);
    mobileShadows(renderer,boot.preset==='rapid');
    policy.afterDisplay?.(renderer,boot);
  }
  if(boot.tune!=='stock'&&boot.tune!=='bridge'){
    coalesceTargetClears(renderer);
    installImperativeBudget(renderer,boot);
  }
  if(boot.tune!=='stock' && policy.discardSamples){
    discardResolvedSamples(renderer);
  }
  if(boot.diagnostic){
    const report=(message:any)=>(globalThis as any).__androidPost(JSON.stringify({type:'diagnostic',...message}));
    report({msaa:renderer.samples,output:renderer._outputBufferType,preset:boot.preset,fixed:boot.fixed});
    const init=renderer.init.bind(renderer);
    let listening=false;
    renderer.init=function(){
      const job=init();
      if(!listening){
        listening=true;
        job.then(()=>{
          let left=5;
          renderer.backend.device?.addEventListener('uncapturederror',(e:any)=>{
            if(left-->0)report({gpuError:String(e.error?.message??e.error).slice(0,350)});
          });
        }).catch((error:unknown)=>report({initError:String(error)}));
      }
      return job;
    };
  }
}
