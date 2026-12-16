import {renderPolicy} from './policy.ts';
import {reducedLighting} from './budget.ts';
// Reuse the guest's own r187 TSL types and uniforms. Mixing classes from
// separate copies of Three breaks their node stacks and light registrations.
// This optional tier trades glossy reflections for diffuse lighting. Keep
// maps, normals, vertex nodes (including skinning), lights, shadows and AO.
const rapidGloss=.55;
const glossyVariants=new WeakMap<Function,(material:any)=>boolean>();
const materialProtos=new WeakSet<object>();
const guardedShadowMaps=new WeakSet<object>();
let suppressNeedsUpdate=false;

export function guardShadowToggle(renderer:any) {
  const sm=renderer?.shadowMap;
  if (!sm || guardedShadowMaps.has(sm)) return;
  guardedShadowMaps.add(sm);
  let enabled=!!sm.enabled;
  let internal=false;
  Object.defineProperty(sm,'__trtSetEnabled',{
    value:(v:boolean)=>{internal=true;enabled=v;internal=false;},
    configurable:true
  });
  Object.defineProperty(sm,'enabled',{
    enumerable:true,
    configurable:true,
    get(){return enabled;},
    set(v:boolean){
      const next=!!v;
      if (next===enabled) return;
      enabled=next;
      if (!internal && !suppressNeedsUpdate) {
        suppressNeedsUpdate=true;
        queueMicrotask(()=>{suppressNeedsUpdate=false;});
      }
    }
  });
}

function guardMaterialVersion(proto:any) {
  let cur=proto;
  while (cur && !Object.hasOwn(cur,'needsUpdate')) cur=Object.getPrototypeOf(cur);
  if (!cur || materialProtos.has(cur)) return;
  const desc=Object.getOwnPropertyDescriptor(cur,'needsUpdate');
  if (!desc?.configurable || typeof desc.set!=='function') return;
  materialProtos.add(cur);
  const set=desc.set;
  Object.defineProperty(cur,'needsUpdate',{
    ...desc,
    set(this:any,v:boolean){
      if (v===true && suppressNeedsUpdate) return;
      set.call(this,v);
    }
  });
}

export function planarRoughness(material:any) {
  if (glossyVariants.get(material?.setupVariants)?.(material)) return rapidGloss;
}

export function installLighting(boot:any) {
  const enabled=boot?.preset==='rapid';
  const adaptive=boot?.adaptive&&boot.preset==='mobile';
  const glossy=renderPolicy(boot).glossy;
  let lambert:any,phong:any,physicalVariants:any;
  return function register(name:string, ctor:any){
    if(ctor?.prototype)guardMaterialVersion(ctor.prototype);
    if(!enabled&&!adaptive)return ctor;
    if(name==='isMeshPhongNodeMaterial')phong=ctor.prototype;
    if(name==='isMeshLambertNodeMaterial')lambert=ctor.prototype;
    if(name==='isMeshStandardNodeMaterial'||name==='isMeshPhysicalNodeMaterial'){
      const p=ctor.prototype;
      const setup=p.setupLightingModel, variants=p.setupVariants;
      if(name==='isMeshStandardNodeMaterial')physicalVariants=variants;
      const hasGuestProfile=()=>Boolean((globalThis as any).threeRT?.getState?.());
      const supported=(mat:any,builder?:any)=>lambert && !hasGuestProfile() && !mat.transmissionNode && !(mat.transmission>0) && !mat.envMap && !builder?.scene?.environment;
      p.setupLightingModel=function(builder:any){
        if(!enabled&&!reducedLighting(builder.renderer)||!supported(this,builder))return setup.call(this,builder);
        const light=(glossy&&phong?phong:lambert).setupLightingModel.call(this,builder);
        const indirect=light.indirect;
        light.indirect=function(b:any){
          const c=b.context;
          if(c.iblIrradiance)c.irradiance.addAssign(c.iblIrradiance);
          if(glossy&&c.radiance)c.reflectedLight.indirectSpecular.addAssign(c.radiance.mul(.15));
          return indirect.call(this,b);
        };
        return light;
      };
      p.setupVariants=function(builder:any){
        if(!enabled&&!reducedLighting(builder.renderer)||!supported(this,builder))return variants.call(this,builder);
        if(glossy&&phong){
          physicalVariants.call({roughnessNode:rapidGloss,metalnessNode:.001,setupSpecular(){}});
          phong.setupVariants.call({shininessNode:12,specularNode:.055},builder);
        }
      };
      if(glossy)glossyVariants.set(p.setupVariants,mat=>!!phong && supported(mat));
    }
    return ctor;
  };
}

export function reduceDynamicMips(renderer:any,boot:any) {
  if(boot.preset!=='rapid')return;
  const previous=renderer.backend.createTexture;
  renderer.backend.createTexture=function(texture:any,opts:any){
    if(texture.isCanvasTexture && (texture.image?.width??0)<=512 && texture.generateMipmaps){
      texture.generateMipmaps=false;
      texture.minFilter=1006; // LinearFilter
    }
    return previous.call(this,texture,opts);
  };
}
