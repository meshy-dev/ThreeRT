import {installEnvironment} from './budget.ts';
import {installLighting,reduceDynamicMips} from './lighting.ts';
import {composition} from './composition.ts';
import {installRaycast} from './raycast.ts';
import {installTransforms} from './transforms.ts';
import {renderPolicy} from './policy.ts';
import {prepareMaterials,materialStats} from './materials.ts';
import {installUniformUploads} from './uniforms.ts';
import {configureDisplay} from './display.ts';
import {observeCompilation,observeWork} from './compile-profile.ts';
declare const __DEVELOPMENT__:boolean;
const host=globalThis as any;

type Notify=(msg:Record<string,unknown>)=>void;

let readingPixels=0;

// The migration plan awaits this method only in already asynchronous contexts.
// Read the GPU's tightly packed top-down rows into a GL-style bottom-up buffer.
export async function readTargetPixels(
  this:any, target:any, x:number, y:number, width:number, height:number,
  output:any, face=0, textureIndex=0,
) {
  if (!width || !height) return;
  if (width < 0 || height < 0 || x < 0 || y < 0 ||
      x + width > target.width || y + height > target.height) throw Error("Readback outside render target");
  const selected = this.getRenderTarget() === target;
  const currentFace = this.getActiveCubeFace();
  const level = this.getActiveMipmapLevel();
  // Avoid leaving a thumbnail target selected during asynchronous GPU mapping.
  if (selected) this.setRenderTarget(null);
  readingPixels++;
  try {
    if (!this.hasInitialized()) await this.init();
    const data = await this.readRenderTargetPixelsAsync(target, x, target.height - y - height,
      width, height, textureIndex, face);
    const stride = data.length / height;
    if (!Number.isInteger(stride) || output.length < data.length) throw Error("Invalid readback size");
    for (let row = 0; row < height; row++) {
      const src = (height - 1 - row) * stride;
      output.set(data.subarray(src, src + stride), row * stride);
    }
  } finally {
    readingPixels--;
    if (selected && this.getRenderTarget() === null) this.setRenderTarget(target, currentFace, level);
  }
}

function installAsyncLivePipelines(renderer:any){
  if(host.__boot?.tune==='stock')return;
  const backend=renderer?.backend;
  const origCreate=backend?.createRenderPipeline;
  const origDraw=backend?.draw;
  if(typeof origCreate!=='function'||typeof origDraw!=='function')return;
  let screenFrame=0,lastScreenAt=-100,renderDepth=0;
  const targetStats=new WeakMap<object,{frames:number;lastScreen:number}>();
  const origRender=renderer.render;
  if(typeof origRender==='function'){
    renderer.render=function(scene:any,camera:any){
      const rt=this.getRenderTarget?.()??null;
      const topScreen=renderDepth===0&&rt===null;
      if(rt&&typeof rt==='object'&&!scene?.isQuadMesh){
        let st=targetStats.get(rt);
        if(!st)targetStats.set(rt,st={frames:0,lastScreen:-1});
        if(st.lastScreen!==screenFrame){
          st.lastScreen=screenFrame;
          if(st.frames<16)st.frames++;
        }
      }
      renderDepth++;
      try{
        return origRender.call(this,scene,camera);
      }finally{
        renderDepth--;
        if(topScreen){
          const now=performance.now();
          if(now-lastScreenAt>=4){
            lastScreenAt=now;
            if(screenFrame<16)screenFrame++;
          }
        }
      }
    };
  }
  backend.createRenderPipeline=function(renderObject:any,promises:any){
    if(promises===null&&screenFrame>=3&&readingPixels===0){
      const ctx=renderObject?.context;
      const rt=ctx?.renderTarget;
      const isFullscreen=ctx?.fullscreenPass===true||renderObject?.object?.isQuadMesh===true;
      const isArrayCam=renderObject?.camera?.isArrayCamera===true;
      const isCube=rt?.isCubeRenderTarget===true||renderObject?.camera?.isCubeCamera===true;
      const isLiveTarget=!rt||rt.isPostProcessingRenderTarget===true||(targetStats.get(rt)?.frames??0)>=3;
      const isLiveShadow=renderObject?.material?.isShadowPassMaterial===true&&renderer.shadowMap?.autoUpdate!==false;
      if(!isFullscreen&&!isArrayCam&&!isCube&&(isLiveTarget||isLiveShadow)){
        return origCreate.call(this,renderObject,[]);
      }
    }
    return origCreate.call(this,renderObject,promises);
  };
  backend.draw=function(renderObject:any,info:any){
    const pipe=renderObject?.pipeline;
    if(pipe&&!this.get?.(pipe)?.pipeline)return;
    return origDraw.call(this,renderObject,info);
  };
}

function adaptUnfilterableFloatTextures(renderer:any){
  const backend=renderer?.backend;
  const create=backend?.createTexture;
  if(typeof create==='function'){
    const toHalf=host.THREE?.DataUtils?.toHalfFloat;
    if(typeof toHalf==='function'){
      backend.createTexture=function(texture:any,opts:any){
        if(texture?.isDataTexture&&texture.type===1015&&!this.hasFeature?.('float32-filterable')&&
           texture.image?.data instanceof Float32Array){
          const src=texture.image.data;
          const dst=new Uint16Array(src.length);
          for(let i=0;i<src.length;i++)dst[i]=toHalf(src[i]);
          texture.image.data=dst;
          if(opts?.image&&opts.image!==texture.image)opts.image.data=dst;
          texture.type=1016;
        }
        return create.call(this,texture,opts);
      };
    }
  }
  const liveGroups=new WeakMap<object,Set<any>>();
  const trackGroup=(tex:any,bg:any)=>{
    if(!tex||typeof tex!=='object')return;
    let set=liveGroups.get(tex);
    if(!set)liveGroups.set(tex,set=new Set());
    set.add(bg);
  };
  let postInitDone=false;
  const installPostInit=()=>{
    if(postInitDone||!renderer?._textures||!renderer?._bindings)return;
    postInitDone=true;
    const textures=renderer._textures;
    const origUpdateRT=textures.updateRenderTarget;
    if(typeof origUpdateRT==='function'){
      textures.updateRenderTarget=function(rt:any,...args:any[]){
        if(rt?.depthTexture&&!rt.depthTexture.renderTarget)rt.depthTexture.renderTarget=rt;
        return origUpdateRT.call(this,rt,...args);
      };
    }
    const bindingsMgr=renderer._bindings;
    const nodesMgr=renderer._nodes;
    const fullRefresh=host.THREE?.RenderObjectRefreshType?.FULL??2;
    const origNeedsRefresh=nodesMgr?.needsRefresh;
    if(typeof origNeedsRefresh==='function'){
      nodesMgr.needsRefresh=function(renderObject:any){
        const t=origNeedsRefresh.call(this,renderObject);
        if(t===fullRefresh)return t;
        if(bindingsMgr?.get?.(renderObject)?.initialized){
          for(const bg of renderObject.getBindings?.()??[]){
            if(!backend?.get?.(bg)?.group)return fullRefresh;
          }
        }
        return t;
      };
    }
    const origUpdateForRender=bindingsMgr.updateForRender;
    if(typeof origUpdateForRender==='function'){
      bindingsMgr.updateForRender=function(renderObject:any){
        const list=this.getForRender(renderObject);
        for(const bg of list){
          for(const b of bg.bindings??[]){
            if(b?.isSampledTexture){
              if(b.texture)trackGroup(b.texture,bg);
              if(b.textureNode?.value)trackGroup(b.textureNode.value,bg);
            }
          }
        }
        origUpdateForRender.call(this,renderObject);
        for(const bg of list){
          const bd=this.backend?.get?.(bg);
          if(bd&&!bd.group){
            for(const b of bg.bindings??[]){
              if(b?.isSampledTexture){
                const tex=b.textureNode?.value??b.texture;
                if(tex){
                  b.texture=tex;
                  b.generation=this.textures.updateTexture(tex);
                  trackGroup(tex,bg);
                }
              }
            }
            this.backend.updateBindings(bg,list,'',0);
          }
        }
      };
    }
  };
  installPostInit();
  if(typeof renderer?.init==='function'){
    const origInit=renderer.init.bind(renderer);
    renderer.init=function(...args:any[]){
      const p=origInit(...args);
      return p?.then?p.then((res:any)=>{installPostInit();return res;}):p;
    };
  }
  const origDestroyTex=backend?.destroyTexture;
  if(typeof origDestroyTex==='function'){
    backend.destroyTexture=function(texture:any,isDefaultTexture?:boolean){
      const sets=[renderer?._textures?.get?.(texture)?.bindGroups,texture?liveGroups.get(texture):undefined];
      for(const set of sets){
        if(!set)continue;
        for(const bg of set){
          const bd=this.get?.(bg);
          if(bd){bd.groups=undefined;bd.versions=undefined;bd.group=undefined;}
          for(const b of bg?.bindings??[]){
            if(b?.groupNode&&typeof b.groupNode.version==='number')b.groupNode.version++;
            if(b?.isSampler&&(b.texture===texture||b.textureNode?.value===texture))b.reset?.();
          }
        }
      }
      return origDestroyTex.call(this,texture,isDefaultTexture);
    };
  }
  const makeBuilder=backend?.createNodeBuilder;
  if(typeof makeBuilder==='function'){
    backend.createNodeBuilder=function(...args:any[]){
      const builder=makeBuilder.apply(this,args);
      const proto=builder&&Object.getPrototypeOf(builder);
      if(proto?.generateTextureLoad&&!proto.__trtSignedSample){
        proto.__trtSignedSample=true;
        const origLoad=proto.generateTextureLoad;
        proto.generateTextureLoad=function(texture:any,...rest:any[]){
          const s=origLoad.call(this,texture,...rest);
          return typeof s==='string'?s.replace(/,\s*u32\(\s*([^)]+)\s*\)\s*\)/,', i32( $1 ) )'):s;
        };
      }
      return builder;
    };
  }
}

export function installRenderer(post:Notify=(m)=>host.__androidPost?.(JSON.stringify(m))) {
  const configured=new WeakSet<object>();
  let primaryRenderer:any;
  function configure(renderer:any,isPrimary=!primaryRenderer){
    if(configured.has(renderer))return renderer;
    if(!renderer.backend?.isWebGPUBackend)throw Error('ThreeRT requires a WebGPU backend');
    if(isPrimary)primaryRenderer=renderer;
    if(renderer.domElement)(renderer.domElement as any).__trtStage=isPrimary;
    renderer._getFallback=null;
    if(isPrimary){
      host.__threeRTRaster?.(renderer);
      configureDisplay(renderer);
      installAsyncLivePipelines(renderer);
      if(typeof __DEVELOPMENT__!=='undefined'&&__DEVELOPMENT__){
        observeCompilation(renderer,host.__boot);
        observeWork(renderer,host.__boot);
      }
    }
    installUniformUploads(renderer,host.__boot);
    adaptUnfilterableFloatTextures(renderer);
    if(host.__boot)reduceDynamicMips(renderer,host.__boot);
    configured.add(renderer);
    let w=0,h=0;
    // A full-screen pass can use the base Camera with an identity projection.
    // Both compileAsync and render call _updateCamera in r187.
    const updateCamera=renderer._updateCamera;
    renderer._updateCamera=function(camera:any,useXR:boolean){
      if(camera?.isCamera&&!camera.updateProjectionMatrix)camera.coordinateSystem=this.coordinateSystem;
      return updateCamera.call(this,camera,useXR);
    };
    if(isPrimary){
      const render=renderer.render;
      renderer.render=function(scene:any,camera:any){
        const canvas=this.domElement;
        if(w!==canvas.width||h!==canvas.height){
          w=canvas.width; h=canvas.height;
          post({type:'backing',width:w,height:h});
        }
        return render.call(this,scene,camera);
      };
    }
    return renderer;
  }

  const pmremPatched=new WeakSet<object>();
  function allowPreInitPmrem(proto:any){
    if(!proto||pmremPatched.has(proto))return;
    pmremPatched.add(proto);
    const eq=proto.fromEquirectangular,cube=proto.fromCubemap,sc=proto.fromScene;
    if(typeof eq==='function')proto.fromEquirectangular=function(tex:any,rt:any=null){
      if(this._renderer?.hasInitialized?.()!==false)return eq.call(this,tex,rt);
      this._setSize((tex?.image?.width??1024)/4);
      const out=rt||this._allocateTarget();
      (this._renderer.__trtPreInitPmrem??=[]).push(()=>eq.call(this,tex,out));
      return out;
    };
    if(typeof cube==='function')proto.fromCubemap=function(tex:any,rt:any=null){
      if(this._renderer?.hasInitialized?.()!==false)return cube.call(this,tex,rt);
      const w=tex?.image?.length?(tex.image[0]?.width||tex.image[0]?.image?.width||256):256;
      this._setSize(w);
      const out=rt||this._allocateTarget();
      (this._renderer.__trtPreInitPmrem??=[]).push(()=>cube.call(this,tex,out));
      return out;
    };
    if(typeof sc==='function')proto.fromScene=function(scene:any,sigma=0,near=0.1,far=100,options:any={}){
      if(this._renderer?.hasInitialized?.()!==false)return sc.call(this,scene,sigma,near,far,options);
      this._setSize(options?.size??256);
      const out=options?.renderTarget||this._allocateTarget();
      (this._renderer.__trtPreInitPmrem??=[]).push(()=>sc.call(this,scene,sigma,near,far,{...options,renderTarget:out}));
      return out;
    };
  }

  // Imported r187 scenes can still be synchronous. Initialize once at construction,
  // preserve pre-init passes and their targets, then use the ordinary synchronous renderer.
  function create(options:any={}){
    const T=host.THREE;
    installTransforms(T?.Object3D?.prototype,host.__boot);
    allowPreInitPmrem(T?.PMREMGenerator?.prototype);
    const {context,forceWebGL,getFallback,...rest}=options;
    const isPrimary=!primaryRenderer;
    const canvas=rest.canvas??document.createElement('canvas');
    (canvas as any).__trtStage=isPrimary;
    const sharedDevice=!isPrimary&&primaryRenderer?._initialized?primaryRenderer.backend?.device:undefined;
    const r=configure(new T.WebGPURenderer({...rest,...(sharedDevice&&!rest.device?{device:sharedDevice}:{}),canvas}),isPrimary);
    prepareMaterials(r,null);
    r.readRenderTargetPixels=readTargetPixels;
    r.capabilities={
      getMaxAnisotropy:()=>r._initialized?r.getMaxAnisotropy():1,
      getMaxPrecision:()=> 'highp',
      precision:'highp',maxTextureSize:8192,maxTextures:16
    };
    const draw=r.render;
    const startup:Array<[any,any,any,number,number]>=[];
    let ready=false;
    r.render=function(scene:any,camera:any){
      if(!ready){
        if(startup.length>64)throw Error('Too many pre-init passes');
        startup.push([scene,camera,r.getRenderTarget(),r.getActiveCubeFace(),r.getActiveMipmapLevel()]);
        return;
      }
      return draw.call(r,scene,camera);
    };
    r.init().then(()=>{
      preserveBackground(r);
      ready=true;r.render=draw;
      const pmremJobs:Array<()=>void>|undefined=r.__trtPreInitPmrem;
      if(pmremJobs?.length){
        r.__trtPreInitPmrem=undefined;
        const saved=r.getRenderTarget(),face=r.getActiveCubeFace(),level=r.getActiveMipmapLevel();
        for(const job of pmremJobs)job();
        r.setRenderTarget(saved,face,level);
      }
      if(!startup.length)return;
      const saved=r.getRenderTarget(),face=r.getActiveCubeFace(),level=r.getActiveMipmapLevel();
      for(const [scene,camera,target,f,l] of startup){
        r.setRenderTarget(target,f,l);
        draw.call(r,scene,camera);
      }
      r.setRenderTarget(saved,face,level);
      startup.length=0;
    }).catch((e:any)=>{console.error(String(e),e?.stack);post({type:'error',message:String(e)});});
    if(isPrimary&&host.__boot?.benchmark){
      let last='';
      const timer=setInterval(()=>{
        const stat=materialStats(r);
        const key=JSON.stringify(stat);
        if(stat&&key!==last){last=key;post({type:'materials',...stat});}
      },1000);
      const dispose=r.dispose.bind(r);
      r.dispose=()=>{clearInterval(timer);dispose();};
    }
    return r;
  }
  renderPolicy(host.__boot).initialize?.(host.__boot,post);
  const shade=installLighting(host.__boot);
  host.__threeRTShade=shade;
  if(host.THREE){
    for(const [marker,key] of [
      ['isMeshLambertNodeMaterial','MeshLambertNodeMaterial'],
      ['isMeshPhongNodeMaterial','MeshPhongNodeMaterial'],
      ['isMeshStandardNodeMaterial','MeshStandardNodeMaterial'],
      ['isMeshPhysicalNodeMaterial','MeshPhysicalNodeMaterial'],
    ] as const)if(host.THREE[key])shade(marker,host.THREE[key]);
  }
  host.__threeRTGraph=composition(host.__boot,post);
  if(host.__boot?.adaptive)host.__threeRTEnvironment=installEnvironment;
  // Unpack padded normalized InterleavedBufferAttributes when a glTF geometry
  // carries custom CPU-animation channels (`_*`) that read `.array` directly.
  function unpackNormalizedChannels(geometry:any){
    const attrs=geometry?.attributes;
    const pos=attrs?.position;
    if(!geometry?.isBufferGeometry||!pos?.isBufferAttribute||pos.isInterleavedBufferAttribute||
       !(pos.array instanceof Float32Array)||pos.count<1||pos.count>65536)return;
    const names=Object.keys(attrs);
    if(!names.some(k=>k.startsWith('_')))return;
    for(const name of names){
      const a=attrs[name];
      if(a?.isInterleavedBufferAttribute&&a.normalized&&a.offset===0&&
         a.count===pos.count&&a.data?.stride===a.itemSize+1&&
         (a.itemSize===1||a.itemSize===3)&&
         (a.array instanceof Int16Array||a.array instanceof Uint16Array)){
        const values=new Float32Array(pos.count*a.itemSize);
        for(let i=0,k=0;i<pos.count;i++){
          values[k++]=a.getX(i);
          if(a.itemSize===3){values[k++]=a.getY(i);values[k++]=a.getZ(i);}
        }
        const unpacked=new pos.constructor(values,a.itemSize,false);
        unpacked.name=a.name;
        if(a.data?.usage)unpacked.setUsage(a.data.usage);
        geometry.setAttribute(name,unpacked);
      }
    }
  }
  host.__threeRTMesh=(Mesh:any)=>{
    class AdaptedMesh extends Mesh {
      constructor(geometry?:any,material?:any){
        unpackNormalizedChannels(geometry);
        super(geometry,material);
      }
    }
    installRaycast({Mesh:AdaptedMesh},host.__boot);
    return AdaptedMesh;
  };
  host.__threeRTConfigure=configure;
  host.__threeRTCreateRenderer=create;
}

// r187 GL excluded display-referred sRGB skies from tone mapping. WebGPU applies
// ACES to the composed image. Undo that curve in the existing background shader
// only, without another texture, pass, canvas readback or mutation of scene data.
function preserveBackground(renderer: any) {
  const { THREE, TSL: T } = host;
  const manager = renderer._nodes;
  if (!manager?.getBackgroundNode) return;
  const original = manager.getBackgroundNode;
  const cache = new WeakMap<object, any>();
  manager.getBackgroundNode = function (scene: any) {
    const sky = original.call(this, scene);
    if (!sky || scene.backgroundNode || scene.background?.colorSpace !== THREE.SRGBColorSpace ||
        scene.backgroundIntensity !== 1 || renderer.toneMapping !== THREE.ACESFilmicToneMapping ||
        !renderer.getRenderTarget()?.isPostProcessingRenderTarget) return sky;
    const previous = cache.get(sky);
    if (previous) return previous;
    // Inverse of Three's ACES input/output transforms and the positive root
    // of the RRT/ODT rational fit (three/src/nodes/display/ToneMappingFunctions.js).
    const fromOutput = T.mat3(new THREE.Matrix3().set(
      1.60475, -.53108, -.07367, -.10208, 1.10813, -.00605, -.00327, -.07276, 1.07602
    ).invert());
    const toInput = T.mat3(new THREE.Matrix3().set(
      .59719, .35458, .04823, .076, .90834, .01566, .0284, .13383, .83777
    ).invert());
    const y = fromOutput.mul(sky.rgb).saturate();
    const a = y.mul(.983729).oneMinus();
    const b = y.mul(.432951).sub(.0245786);
    const c = y.mul(.238081).add(.000090537);
    const x = b.add(b.mul(b).add(a.mul(c).mul(4)).sqrt()).div(a.mul(2));
    const result = T.vec4(toInput.mul(x).mul(T.float(.6).div(T.toneMappingExposure.max(.0001))), sky.a);
    cache.set(sky, result);
    return result;
  };
}
