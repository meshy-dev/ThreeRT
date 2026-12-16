import {mobileTone,findUniform} from '../../raster/js/tone.ts';
import {instanceSpans,spriteSpans} from '../../raster/js/spans.ts';
import {clusterIndices} from '../../raster/js/clusters.ts';
import type {DrawLimits} from './budget.ts';
import type {HighLimits} from './pressure.ts';
import {visibleInstances} from '../../raster/js/instances.ts';
import {simplifyBaseLayer,simplifyProceduralPhysical} from './base-layer.ts';
import type {RenderPolicy} from './policy.ts';

// An instance can only change index if its shading cannot observe that index.
function instanceSafe(m:any){
  const seen=new Set<any>();
  function visit(n:any):boolean{
    if(!n?.isNode||seen.has(n))return true;
    seen.add(n);
    if(n.isStorageBufferNode||n.isBufferAttributeNode||n.isIndexNode&&n.scope==='instance'||
       n.type==='IndexNode'&&n.scope==='instance'||n.type==='InstanceNode')return false;
    if(n.getChildren)for(const child of n.getChildren())if(!visit(child))return false;
    return true;
  }
  return !m.isShaderMaterial&&!m.vertexNode&&!m.fragmentNode&&
    Object.keys(m).every(k=>!k.endsWith('Node')||visit(m[k]));
}

function protectedDraw(o:any,g:any,m:any){
  return !o.isMesh||o.isSkinnedMesh||o.isBatchedMesh||o.morphTargetInfluences?.length||
    o.occlusionTest||g.isInstancedBufferGeometry||g.indirect||m.wireframe||m.stencilWrite||
    m.isShaderMaterial||m.vertexNode||m.displacementMap||!m.depthTest||m.alphaHash||
    Object.hasOwn(o,'onBeforeRender')||Object.hasOwn(o,'onAfterRender')||Object.hasOwn(m,'onBeforeRender');
}

// Set the limit before r187 constructs its sampler cache key. The texture
// may also be bound in a full-quality pass on this or another renderer.
export function limitSampling(renderer:any,enabled:()=>boolean){
  const utils=renderer.backend?.textureUtils;
  const update=utils?.updateSampler;
  if(typeof update!=='function')return;
  utils.updateSampler=function(binding:any){
    const t=binding.texture;
    if(!enabled()||!t?.isTexture||t.isDepthTexture||t.isDataTexture||t.isCubeTexture||
       t.magFilter!==1006||t.minFilter!==1008||!(t.anisotropy>1))return update.call(this,binding);
    const saved=t.anisotropy;
    t.anisotropy=renderer.domElement.height<=414?1:Math.min(2,saved);
    try{return update.call(this,binding);}
    finally{t.anisotropy=saved;}
  };
}

function compileOmitMatcher(getPatterns:()=>readonly string[]|undefined){
  let cachedRef:readonly string[]|undefined;
  let exact=new Set<string>();
  let prefixes:string[]=[];
  return (name:string):boolean=>{
    if(!name)return false;
    const patterns=getPatterns();
    if(patterns!==cachedRef){
      cachedRef=patterns;
      exact=new Set<string>();
      prefixes=[];
      if(patterns){
        for(const p of patterns){
          if(p.endsWith('*'))prefixes.push(p.slice(0,-1));
          else exact.add(p);
        }
      }
    }
    if(exact.has(name))return true;
    for(let i=0;i<prefixes.length;i++)if(name.startsWith(prefixes[i]))return true;
    return false;
  };
}

// A pool with no visible instances and small off-camera basic materials
// often become visible together. Compile only their display variant in the
// initial pass. r187's synchronous compile path has no draw or visibility
// changes and uses the same light bindings as the first real frame.
export function primeEffects(renderer:any,scene:any,camera:any,lights:any,rows:any[],omit:(name:string)=>boolean){
  if(!renderer._createObjectPipeline||renderer._compilationPromises!==null||
     !scene.traverseVisible||!rows.length||renderer.localClippingEnabled||
     renderer.getRenderTarget()||renderer._currentRenderBundle)return;
  const ready=new Set(rows.map(row=>row.material));
  const clip=rows[0].clippingContext;
  let remaining=16;
  scene.traverseVisible((o:any)=>{
    const m=o.material,g=o.geometry;
    if(!remaining||!o.isMesh||!m?.visible||ready.has(m)||omit(o.name)||
       !g?.attributes?.position||Array.isArray(m)||protectedDraw(o,g,m)||m.side!==0||
       m.fragmentNode||m.positionNode||m.depthNode||m.alphaTestNode||m.outputNode||
       m.lightsNode||m.contextNode||m.envMap||m.clippingPlanes?.length||m.alphaTest||
       m.isMeshPhysicalNodeMaterial||g.attributes.position.count>2048)return;
    const pool=o.isInstancedMesh&&o.count>=64&&g.attributes.position.count<=96;
    if(pool?!(m.isMeshStandardNodeMaterial||m.isMeshBasicMaterial||m.isMeshBasicNodeMaterial):
       !m.isMeshBasicNodeMaterial||m.transparent||o.isInstancedMesh)return;
    ready.add(m);
    remaining--;
    renderer._createObjectPipeline(o,m,scene,camera,lights,null,clip,null);
  });
}

export function prepareDraws(renderer:any,limits:DrawLimits,material?:RenderPolicy['material']){
  let active:any,primary:any,auxiliary=false,warmup=false,primed=false;
  const known=new WeakMap<any,boolean>();
  const stats={instances:0,culled:0,instanceWrites:0};
  const spans=instanceSpans(renderer);
  const sprites=spriteSpans(spans);
  const omit=compileOmitMatcher(()=>limits.omitDecorations);
  const visible=visibleInstances(renderer,stats,(_o,g,m)=>{
    if(!m.depthWrite||m.transparent||g.attributes.position?.itemSize!==3||
       m.positionNode&&!g.attributes.color||Object.values<any>(g.attributes).some(a=>a.isInstancedBufferAttribute))return false;
    let safe=known.get(m);
    if(safe===undefined){
      safe=instanceSafe(m);
      known.set(m,safe);
    }
    return safe;
  },spans);
  displayMaterials(renderer,()=>!!active,material);
  limitSampling(renderer,()=>!!active&&!auxiliary&&!renderer.getRenderTarget()?.texture?.isCubeTexture);
  (globalThis as any).__threeRTAttributeBudget?.(renderer,(s:any,c:any)=>s===active&&c===primary&&!auxiliary);
  const pipeline=renderer.drawingPipeline;
  const finish=pipeline.finishRenderList;
  const ranked:{light:any;score:number}[]=[];
  const pinnedLocal=new WeakMap<object,Set<any>>();
  const excludedAmbient=new WeakMap<object,WeakSet<any>>();
  pipeline.finishRenderList=function(list:any){
    if(active&&list.scene===active&&list.lightsArray){
      const lights=list.lightsArray;
      let keep=pinnedLocal.get(active);
      let excluded=excludedAmbient.get(active);
      if(keep){
        // Prune any pinned light that was removed or exceeds a tightened localLights cap.
        let present=0;
        for(let i=0;i<lights.length;i++)if(keep.has(lights[i]))present++;
        if((present===0&&keep.size>0)||keep.size>limits.localLights)keep=undefined;
      }
      if(!keep){
        let hasActive=false;
        for(let i=0;i<lights.length;i++)if(lights[i].intensity>0){hasActive=true;break;}
        if(hasActive){
          const camPos=primary?.matrixWorld?.elements;
          const cx=camPos?camPos[12]:0,cy=camPos?camPos[13]:0,cz=camPos?camPos[14]:0;
          ranked.length=0;
          excluded=new WeakSet();
          for(let i=0;i<lights.length;i++){
            const l=lights[i];
            if(!limits.probeHz&&l.isLightProbeGrid){
              excluded.add(l);
            }else if(l.isPointLight||l.isSpotLight){
              if(l.intensity<=0)continue;
              const le=l.matrixWorld?.elements;
              const dx=le?le[12]-cx:0,dy=le?le[13]-cy:0,dz=le?le[14]-cz:0;
              const distSq=dx*dx+dy*dy+dz*dz;
              const score=(l.castShadow?1e6:0)+(l.intensity*100)/(1+distSq*0.05);
              ranked.push({light:l,score});
            }else if(l.intensity<=0){
              excluded.add(l);
            }
          }
          ranked.sort((a,b)=>b.score-a.score);
          keep=new Set();
          for(let i=0;i<ranked.length&&keep.size<limits.localLights;i++)keep.add(ranked[i].light);
          ranked.length=0;
          pinnedLocal.set(active,keep);
          excludedAmbient.set(active,excluded);
        }
      }
      let count=0,local=0;
      for(let i=0;i<lights.length;i++){
        const light=lights[i];
        if(!limits.probeHz&&light.isLightProbeGrid)continue;
        if(light.isPointLight||light.isSpotLight){
          if(keep){
            if(!keep.has(light))continue;
          }else{
            if(light.intensity<=0||local>=limits.localLights)continue;
          }
          local++;
        }else if(excluded?.has(light)){
          if(light.intensity>0)excluded.delete(light);
          else continue;
        }
        lights[count++]=light;
      }
      lights.length=count;
    }
    return finish.call(this,list);
  };
  const clusters=clusterIndices(renderer);
  const draw=renderer._renderObjects;
  const main:any[]=[],other:any[]=[];
  renderer._renderObjects=function(rows:any[],camera:any,scene:any,...args:any[]){
    if(!active||active!==scene||scene.overrideMaterial||!camera.isPerspectiveCamera||
       camera.isArrayCamera||this.getRenderObjectFunction?.()||args[1])
      return draw.call(this,rows,camera,scene,...args);
    const secondary=auxiliary||camera!==primary;
    const list=secondary?other:main;
    if(list.length)return draw.call(this,rows,camera,scene,...args);
    const view=camera.matrixWorldInverse?.elements;
    const projY=camera.projectionMatrix?.elements?.[5]??1;
    const focal=view?(renderer.domElement?.height??720)*projY:0;
    let first=true,sky:any;
    try{
      for(let i=0;i<rows.length;i++){
        const row=rows[i],{object:o,geometry:g,material:m}=row;
        if(o.name&&omit(o.name))continue;
        if(!row.group&&!o.occlusionTest&&!m.stencilWrite&&!Object.hasOwn(o,'onBeforeRender')&&
           !Object.hasOwn(o,'onAfterRender')&&!Object.hasOwn(m,'onBeforeRender')){
          if(m.colorWrite===false&&m.depthWrite===false)continue;
          // Dense, back-facing additive volumes are cosmetic light shafts.
          // Keep the geometry of the light sources and any depth writers.
          if(limits.skipDenseVolumes&&o.isInstancedMesh&&o.count>=32&&m.isMeshBasicNodeMaterial&&
             m.transparent&&m.side===1&&m.blending===2&&!m.depthWrite&&!m.depthNode&&
             !m.fragmentNode&&!m.vertexNode)continue;
          // Warm empty sprite pools once. The first visible particle should
          // not trigger a synchronous pipeline compilation inside gameplay.
          if(o.isSprite&&!warmup&&!sprites(o,m,camera,limits.particleLayers))continue;
        }
        if(!sky&&!m.depthWrite&&!m.transparent&&m.depthTest&&m.side===1&&m.vertexNode){
          sky=row;continue;
        }
        if(row.group||protectedDraw(o,g,m)){list.push(row);continue;}
        const size=g.index?.count??g.attributes.position?.count??0;
        if(secondary&&(o.isInstancedMesh||size>30000||m.transparent||m.positionNode))continue;
        if(o.isInstancedMesh){
          const cutoff=m.transparent?Math.min(1,limits.instancePixels):limits.instancePixels;
          const item=visible(row,camera,first,cutoff,m.positionNode?1.4:1);
          if(item!==row)first=false;
          if(item)list.push(item);
          continue;
        }
        if(!secondary&&clusters&&size>=2400&&!clusters.visible(o,g,m,limits.detailPixels*.8))continue;
        const bound=g.boundingSphere;
        if(bound&&o.frustumCulled&&focal>0){
          const el=o.matrixWorld.elements,b=bound.center;
          const x=el[0]*b.x+el[4]*b.y+el[8]*b.z+el[12];
          const y=el[1]*b.x+el[5]*b.y+el[9]*b.z+el[13];
          const z=el[2]*b.x+el[6]*b.y+el[10]*b.z+el[14];
          const depth=-(view[2]*x+view[6]*y+view[10]*z+view[14]);
          const diameter=bound.radius*o.matrixWorld.getMaxScaleOnAxis()*focal;
          if(diameter*(m.positionNode?1.3:1)<depth*limits.detailPixels)continue;
        }
        list.push(row);
      }
      if(sky)list.push(sky);
      const result=draw.call(this,list,camera,scene,...args);
      if(warmup&&!primed&&!secondary&&list.length&&!list[0].material.transparent){
        primed=true;
        primeEffects(this,scene,camera,args[0],list,omit);
      }
      return result;
    }finally{list.length=0;spans?.clear();}
  };
  return {
    enter(scene:any,camera:any,frame:number,cube:boolean){
      active=scene;primary=camera;auxiliary=cube;warmup=frame===1&&!cube;
      if(!cube)clusters?.begin(camera);
    },
    exit(){clusters?.end();active=null;primary=null;},
    stats
  };
}

// Lossless frustum, cluster and span-based instance culling for high-capability
// devices running the publisher's full RenderPipeline, materials and lights.
export function prepareHighDraws(renderer:any,limits:HighLimits){
  let active:any,primary:any;
  const stats={instances:0,culled:0,instanceWrites:0};
  const omit=compileOmitMatcher(()=>(limits as any).omitDecorations??(globalThis as any).__boot?.renderPolicy?.drawLimits?.omitDecorations);
  const spans=instanceSpans(renderer);
  const visible=visibleInstances(renderer,stats,()=>false,spans);
  const clusters=clusterIndices(renderer);
  const pipeline=renderer.drawingPipeline;
  const finish=pipeline?.finishRenderList;
  const highLightPlan=new WeakMap<object,{excluded:WeakSet<any>;knownLocal:WeakSet<any>;localCount:number}>();
  if(typeof finish==='function'){
    pipeline.finishRenderList=function(list:any){
      if(active&&list.scene===active&&list.lightsArray){
        const lights=list.lightsArray;
        let plan=highLightPlan.get(active);
        if(!plan){
          let hasActive=false;
          for(let i=0;i<lights.length;i++)if(lights[i].intensity>0){hasActive=true;break;}
          if(hasActive){
            const excluded=new WeakSet<any>(),knownLocal=new WeakSet<any>();
            let localCount=0;
            for(let i=0;i<lights.length;i++){
              const l=lights[i];
              const pulseMuzzle=l.isPointLight&&l.distance>0&&l.distance<=2.5;
              if(l.intensity<=0&&!l.castShadow&&!pulseMuzzle){
                excluded.add(l);
              }else if(l.isPointLight||l.isSpotLight){
                knownLocal.add(l);
                localCount++;
              }
            }
            plan={excluded,knownLocal,localCount};
            highLightPlan.set(active,plan);
          }
        }
        if(plan){
          let count=0;
          for(let i=0;i<lights.length;i++){
            const light=lights[i];
            if(plan.excluded.has(light)){
              if(light.intensity>0){
                plan.excluded.delete(light);
                if(light.isPointLight||light.isSpotLight){plan.knownLocal.add(light);plan.localCount++;}
              }else continue;
            }else if((light.isPointLight||light.isSpotLight)&&!plan.knownLocal.has(light)){
              // Skip transient unpooled flash PointLights in already-dense multi-light scenes
              // so LightsNode.customCacheKey() never triggers full-scene WGSL rebuilds mid-combat.
              if(!light.castShadow&&plan.localCount>=6)continue;
              plan.knownLocal.add(light);
              plan.localCount++;
            }
            lights[count++]=light;
          }
          lights.length=count;
        }
      }
      return finish.call(this,list);
    };
  }
  const draw=renderer._renderObjects;
  const main:any[]=[],other:any[]=[],shadowList:any[]=[];
  renderer._renderObjects=function(rows:any[],camera:any,scene:any,...args:any[]){
    if(!active||active!==scene||!camera||camera.isArrayCamera||args[1])
      return draw.call(this,rows,camera,scene,...args);
    const isShadow=camera!==primary&&!!(scene.overrideMaterial||this.getRenderObjectFunction?.());
    if(isShadow){
      if(!camera.isOrthographicCamera&&!camera.isPerspectiveCamera||shadowList.length)
        return draw.call(this,rows,camera,scene,...args);
      const targetH=this.getRenderTarget()?.height??1024;
      const projY=Math.abs(camera.projectionMatrix?.elements?.[5]??0);
      const view=camera.matrixWorldInverse?.elements;
      const focal=view&&projY>0?targetH*projY:0;
      const texelCut=limits.shadowTexelPixels;
      const ortho=!!camera.isOrthographicCamera;
      let first=true;
      try{
        for(let i=0;i<rows.length;i++){
          const row=rows[i],{object:o,geometry:g,material:m}=row;
          if(o.name&&omit(o.name))continue;
          if(row.group||protectedDraw(o,g,m)){shadowList.push(row);continue;}
          if(o.isInstancedMesh){
            const item=visible(row,camera,first,0,1.05);
            first=false;
            if(item)shadowList.push(row);
            continue;
          }
          const bound=g.boundingSphere;
          if(texelCut>0&&bound&&o.frustumCulled&&focal>0){
            const diameter=bound.radius*o.matrixWorld.getMaxScaleOnAxis()*focal;
            if(ortho){
              if(diameter<texelCut)continue;
            }else{
              const el=o.matrixWorld.elements,b=bound.center;
              const x=el[0]*b.x+el[4]*b.y+el[8]*b.z+el[12];
              const y=el[1]*b.x+el[5]*b.y+el[9]*b.z+el[13];
              const z=el[2]*b.x+el[6]*b.y+el[10]*b.z+el[14];
              const depth=-(view[2]*x+view[6]*y+view[10]*z+view[14]);
              if(depth>0&&diameter<depth*texelCut)continue;
            }
          }
          shadowList.push(row);
        }
        return draw.call(this,shadowList,camera,scene,...args);
      }finally{
        shadowList.length=0;
        spans?.clear();
      }
    }
    if(scene.overrideMaterial||!camera.isPerspectiveCamera||this.getRenderObjectFunction?.())
      return draw.call(this,rows,camera,scene,...args);
    const secondary=camera!==primary;
    const list=secondary?other:main;
    if(list.length)return draw.call(this,rows,camera,scene,...args);
    const view=camera.matrixWorldInverse?.elements;
    const projY=camera.projectionMatrix?.elements?.[5]??1;
    const targetH=secondary?(this.getRenderTarget()?.height??renderer.domElement?.height??720):(renderer.domElement?.height??720);
    const focal=view?targetH*projY:0;
    const detailCut=secondary?Math.max(5.5,limits.detailPixels*3.2):limits.detailPixels;
    const instCut=secondary?Math.max(7.0,limits.instancePixels*3.2):limits.instancePixels;
    let first=true;
    if(!secondary)clusters?.begin(camera);
    try{
      for(let i=0;i<rows.length;i++){
        const row=rows[i],{object:o,geometry:g,material:m}=row;
        if(o.name&&omit(o.name))continue;
        if(!row.group&&m.colorWrite===false&&m.depthWrite===false&&!m.stencilWrite&&!o.occlusionTest)continue;
        if(row.group||protectedDraw(o,g,m)){list.push(row);continue;}
        const size=g.index?.count??g.attributes.position?.count??0;
        if(o.isInstancedMesh){
          const cutoff=m.transparent?Math.min(.75,instCut):instCut;
          const item=visible(row,camera,first,cutoff,m.positionNode?1.35:1);
          first=false;
          if(item)list.push(item);
          continue;
        }
        if(!secondary&&clusters&&size>=2400&&!clusters.visible(o,g,m,detailCut*.75))continue;
        const bound=g.boundingSphere;
        if(detailCut>0&&bound&&o.frustumCulled&&focal>0){
          const el=o.matrixWorld.elements,b=bound.center;
          const x=el[0]*b.x+el[4]*b.y+el[8]*b.z+el[12];
          const y=el[1]*b.x+el[5]*b.y+el[9]*b.z+el[13];
          const z=el[2]*b.x+el[6]*b.y+el[10]*b.z+el[14];
          const depth=-(view[2]*x+view[6]*y+view[10]*z+view[14]);
          const diameter=bound.radius*o.matrixWorld.getMaxScaleOnAxis()*focal;
          if(depth>0&&diameter*(m.positionNode?1.3:1)<depth*detailCut)continue;
        }
        list.push(row);
      }
      return draw.call(this,list,camera,scene,...args);
    }finally{
      if(!secondary)clusters?.end();
      list.length=0;
      spans?.clear();
    }
  };
  return {
    enter(scene:any,camera:any){active=scene;primary=camera;},
    exit(){active=null;primary=null;},
    stats
  };
}

// Local node views leave the source material and its callbacks intact. Only
// the final color pass uses the cheaper transfer and single specular lobe.
function displayMaterials(renderer:any,enabled:()=>boolean,material?:RenderPolicy['material']){
  const library=renderer.library;
  const from=library?.fromMaterial;
  if(!from)return;
  let exposure:any,Uniform:any;
  library.fromMaterial=function(m:any){
    const source=from.call(this,m);
    if(!enabled()||!source?.setupOutput||renderer.getRenderTarget()||m.isShadowPassMaterial||
       Object.hasOwn(source,'setupLightingModel')||(globalThis as any).__hasGuestQuality)return source;
    const node=Object.create(source);
    if(source.setup&&source.isMeshStandardNodeMaterial&&source.colorNode){
      node.setup=function(builder:any){
        const fastMath=!!((globalThis as any).__boot?.renderPolicy?.shaderFastMath||(globalThis as any).__boot?.preset==='rapid');
        if(!material?.(this,builder.object)){
          if(!(fastMath&&simplifyProceduralPhysical(this))){
            simplifyBaseLayer(this,builder.object);
          }
        }
        return source.setup.call(this,builder);
      };
    }
    // Avoid evaluating a procedural distance fog for every layer of
    // overdraw in light volumes and already alpha-faded particle pools.
    if(source.transparent&&!source.depthWrite&&
       (source.blending===2||source.isSpriteNodeMaterial&&source.scaleNode))node.fog=false;
    if(source.isMeshStandardNodeMaterial&&!source.isMeshPhysicalNodeMaterial&&source.colorNode&&
       !source.positionNode&&!source.envMap&&!source.transparent&&source.normalNode?.method==='normalize'){
      node.normalNode=null;
    }
    if(source.isMeshPhysicalNodeMaterial&&source.envMap?.isRenderTargetTexture&&
       source.envMap.isCubeTexture&&!source.transmission&&!source.transmissionNode&&
       !source.normalMap&&!source.transparent&&source.colorNode&&source.normalNode){
      node.normalNode=null;
    }
    if(source.isMeshPhysicalNodeMaterial&&!source.transmissionNode&&!source.transmission&&source.useClearcoat){
      node.clearcoat=0;
      node.clearcoatNode=node.clearcoatNormalNode=node.clearcoatRoughnessNode=null;
    }
    node.setupOutput=function(builder:any,color:any){
      const result=source.setupOutput.call(this,builder,color);
      // Additive light volumes can sample screen depth for soft intersections.
      // Each copy resolves the entire tiled framebuffer. Use far depth and
      // attenuate the beam, with no change to hardware depth testing.
      const context=builder.context;
      let volume=false;
      if(m.isMeshBasicNodeMaterial&&m.transparent&&m.blending===2&&m.side===1&&
         !m.depthWrite&&!m.depthNode&&!m.fragmentNode&&
         !context.overrideNodes&&color?.overrideNode&&!renderer.logarithmicDepthBuffer){
        Uniform??=findUniform(source.colorNode)??findUniform(color);
        if(Uniform){
          const far=new Uniform(renderer.reversedDepthBuffer?0:1);
          volume=true;
          const depth=()=>far;
          context.overrideNodes=new class extends Map {
            get(n:any){
              return n?.type==='ViewportDepthTextureNode'&&!n.compareNode?depth:super.get(n);
            }
          }();
        }
      }
      if(!result?.isRenderOutputNode)return result;
      if(!exposure){
        Uniform??=findUniform(source.colorNode)??findUniform(color);
        if(!Uniform)return result;
        exposure=new Uniform(renderer.toneMappingExposure);
        exposure.onRenderUpdate(({renderer}:any)=>renderer.toneMappingExposure);
      }
      const output=mobileTone(result,exposure,!m.transparent&&!m.alphaToCoverage);
      if(volume&&output!==result){
        // This graph is resolved lazily. Use the same material-local scope
        // as the depth replacement.
        return output.rgb.mul(.62).toVec4(output.a);
      }
      return output;
    };
    return node;
  };
}
