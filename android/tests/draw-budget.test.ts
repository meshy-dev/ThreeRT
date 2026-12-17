import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three/src/Three.WebGPU.js';
import * as TSL from 'three/src/Three.TSL.js';
import {clusterIndices} from '../../raster/js/clusters.ts';
import {visibleInstances} from '../../raster/js/instances.ts';
import {unlitColor} from '../../raster/js/unlit.ts';
import {mobileTone} from '../../raster/js/tone.ts';
import {prepareDraws,primeEffects} from '../runtime/draw-budget.ts';
import {simplifyBaseLayer,simplifyProceduralPhysical} from '../runtime/base-layer.ts';

test('physical surface reduction preserves authored colors and only changes the display view',()=>{
  const source=new THREE.MeshPhysicalNodeMaterial();
  source.colorNode=TSL.mix(TSL.color(0x876543),TSL.color(0x002233),TSL.float(.6));
  source.normalNode=TSL.normalView;
  source.roughnessNode=TSL.float(.32);
  const mesh=new THREE.Mesh(new THREE.SphereGeometry(),source);
  const view=Object.create(source);
  assert.equal(simplifyProceduralPhysical(view,mesh),true);
  assert.equal(view.normalNode,null);
  assert.equal(source.normalNode,TSL.normalView);
  assert.equal(view.colorNode,source.colorNode);
  assert.equal(view.roughnessNode,source.roughnessNode);
  for(const change of [{map:{}},{normalMap:{}},{transparent:true},{transmission:1},{maskNode:{}},{depthWrite:false}]){
    assert.equal(simplifyProceduralPhysical(Object.assign(Object.create(source),change),mesh),false);
  }
  assert.equal(simplifyProceduralPhysical(Object.create(source),new THREE.Mesh()),false);
});

test('the display program follows fast math both ways even when lights and materials do not change',()=>{
  const renderer:any={library:{fromMaterial:(m:any)=>m},_nodes:{getCacheKey:()=>17},
    drawingPipeline:{finishRenderList(){}},_renderObjects(){},getRenderTarget:()=>target};
  let target:any=null;
  const levels=[{shaderFastMath:false},{shaderFastMath:true},{shaderFastMath:true}];
  const policy={levels,current:levels[0]};
  const filter=prepareDraws(renderer,{detailPixels:0,instancePixels:0,reflectionHz:0,probeHz:0,localLights:2,particleLayers:1},
    {adaptive:true,preset:'mobile',renderPolicy:policy});
  const scene=new THREE.Scene(),camera=new THREE.PerspectiveCamera();
  const key=()=>renderer._nodes.getCacheKey(scene,null);
  filter.enter(scene,camera,2,false);
  assert.equal(key(),17);
  policy.current=levels[1];
  const fast=key();
  assert.notEqual(fast,17);
  target={};
  assert.equal(key(),17);
  target=null;
  policy.current=levels[2];
  assert.equal(key(),fast);
  policy.current=levels[0];
  assert.equal(key(),17);
  filter.exit();
});

test('heavy procedural base layers retain the authored mask, overlay and emission',()=>{
  const paint=TSL.attribute('color','vec3'),mask=TSL.uniform(.1),top=TSL.vec3(.1,.2,.3);
  const source={isMeshStandardNodeMaterial:true,depthTest:true,depthWrite:true,
    emissiveNode:top.mul(mask),colorNode:TSL.mix(TSL.mix(paint,top,mask),top,mask)};
  const object={isMesh:true,geometry:{attributes:{
    position:{itemSize:3},normal:{itemSize:3},color:{itemSize:3}}}};
  assert.equal(simplifyBaseLayer(Object.create(source),object),false);
  for(let i=0;i<530;i++)source.colorNode=TSL.mix(source.colorNode,top,mask);
  const view=Object.create(source);
  assert.ok(simplifyBaseLayer(view,object));
  assert.equal(view.colorNode.aNode,paint);
  assert.equal(view.colorNode.bNode,top);
  assert.equal(view.colorNode.cNode,mask);
  assert.equal(view.emissiveNode,source.emissiveNode);
  assert.notEqual(view.colorNode,source.colorNode);
  // Emission and the exact shape of the base subtree are independent of its cost.
  const plain={...source,emissiveNode:null,colorNode:TSL.mix(source.colorNode.mul(.5),top,mask)};
  assert.ok(simplifyBaseLayer(plain,object));
  assert.equal((plain.colorNode as any).aNode,paint);
  assert.equal(plain.emissiveNode,null);
  const sampled=TSL.mix(source.colorNode.add(TSL.texture(new THREE.Texture())),top,mask);
  assert.equal(simplifyBaseLayer({...source,colorNode:sampled},object),false);
  for(const change of [{transparent:true},{maskNode:{}},{positionNode:{}},{map:{}}])
    assert.equal(simplifyBaseLayer({...source,...change},object),false);
});

test('mobileTone binds r187 TSL mix weights and split-tone grading in correct operand order',()=>{
  const exposure=TSL.uniform(1.5);
  const grade={
    tint:TSL.uniform(new THREE.Vector3(1.02,1.0,0.97)),
    luma:TSL.uniform(new THREE.Vector3(0.2126,0.7152,0.0722)),
    saturation:TSL.uniform(1.08),
    contrast:TSL.uniform(1.10),
    shadows:TSL.uniform(new THREE.Vector3(-0.035,0.01,0.045)),
    highlights:TSL.uniform(new THREE.Vector3(0.045,0.015,-0.035)),
  };
  const opaqueIn={
    isRenderOutputNode:true,
    outputColorSpace:'srgb',
    premultipliedAlpha:false,
    getToneMapping:()=>4,
    colorNode:TSL.vec4(0.18,0.07,0.16,1.0),
  };
  const opaqueOut=mobileTone(opaqueIn,exposure,true,grade);
  assert.notEqual(opaqueOut,opaqueIn);
  const mixes:any[]=[];
  const seen=new Set<any>();
  const visit=(n:any)=>{
    if(!n||typeof n!=='object'||seen.has(n))return;
    seen.add(n);
    if(n.method==='mix')mixes.push(n);
    if(typeof n.getChildren==='function')for(const c of n.getChildren())visit(c);
  };
  visit(opaqueOut);
  assert.equal(mixes.length,2);
  assert.equal(mixes[0].cNode,grade.saturation);
  assert.equal(mixes[1].aNode,grade.shadows);
  assert.equal(mixes[1].bNode,grade.highlights);

  const straightIn={...opaqueIn,colorNode:TSL.vec4(0.18,0.07,0.16,0.35)};
  const straightOut=mobileTone(straightIn,exposure,false,grade);
  assert.notEqual(straightOut,straightIn);
});

test('declarative omitDecorations supports exact names, prefix wildcards and live gpuLevel updates',()=>{
  const drawn:string[]=[];
  const renderer:any={
    domElement:{height:540},
    getRenderTarget:()=>null,
    library:{fromMaterial:(m:any)=>m},
    drawingPipeline:{_frustum:new THREE.Frustum(),finishRenderList:(l:any)=>l},
    _renderObjects:(rows:any[])=>{drawn.push(...rows.map(r=>r.object.name));},
  };
  const limits:any={
    detailPixels:0,instancePixels:0,reflectionHz:0,probeHz:0,localLights:2,particleLayers:1,
    omitDecorations:['gulls','coat layer 1'],
  };
  const filter=prepareDraws(renderer,limits);
  const scene=new THREE.Scene();
  const camera=new THREE.PerspectiveCamera(60,1.7,.1,100);
  camera.position.set(0,0,10);
  camera.updateMatrixWorld();
  camera.updateProjectionMatrix();
  const make=(name:string,skinned=false)=>{
    const g=new THREE.BoxGeometry(2,2,2);
    g.computeBoundingSphere();
    const m=new THREE.MeshBasicMaterial();
    const o:any=skinned?new THREE.SkinnedMesh(g,m):new THREE.Mesh(g,m);
    o.name=name;
    o.frustumCulled=false;
    return {object:o,geometry:g,material:m};
  };
  const rows=[make('hero'),make('gulls'),make('coat layer 1',true),make('coat layer 4',true)];
  filter.enter(scene,camera,2,false);
  renderer._renderObjects(rows,camera,scene,{});
  filter.exit();
  assert.deepEqual(drawn,['hero','coat layer 4']);

  // Live quality step update: wildcard strips all coat layers without recreating filter.
  drawn.length=0;
  limits.omitDecorations=['gulls','coat layer *'];
  filter.enter(scene,camera,3,false);
  renderer._renderObjects(rows,camera,scene,{});
  filter.exit();
  assert.deepEqual(drawn,['hero']);
});

test('a private cluster stream is view-local and source edits and disposal invalidate it',()=>{
  const host=globalThis as any,prior=host.__native;
  const g=new THREE.BufferGeometry();
  const positions=new Float32Array(4000*3),indices=new Uint16Array(6000);
  g.setAttribute('position',new THREE.BufferAttribute(positions,3));
  g.setIndex(new THREE.BufferAttribute(indices,1));
  const mesh=new THREE.Mesh(g,new THREE.MeshBasicMaterial());
  const camera=new THREE.PerspectiveCamera();
  let updated:any,disposed:any;
  let selected=g.index;
  const manager:any={getIndex:()=>selected,updateAttribute:(a:any)=>{updated=a;},
    attributes:{delete:(a:any)=>{disposed=a;}}};
  const ro={geometry:g,material:mesh.material,object:mesh,camera};
  host.__native={raster:{createClusters:(p:Float32Array,i:Uint16Array)=>{
    assert.equal(p,positions);
    assert.equal(i,indices);
    return (packet:Float32Array,dst:Uint32Array,order:number)=>{
      assert.equal(packet.length,16);
      assert.equal(order,1);
      dst.set([0,2,1]);
      return 3;
    };
  }}};
  try{
    const view=clusterIndices({_geometries:manager,domElement:{height:324}})!;
    view.begin(camera);
    assert.ok(view.visible(mesh,g,mesh.material));
    assert.equal(manager.getIndex(ro),updated);
    assert.equal(updated.count,3);
    assert.equal(manager.getIndex({...ro,camera:{}}),g.index);
    assert.equal(g.index!.array,indices);
    view.end();
    assert.equal(manager.getIndex(ro),g.index);
    selected=new THREE.BufferAttribute(new Uint16Array([0,1,2]),1);
    view.begin(camera);
    assert.ok(view.visible(mesh,g,mesh.material));
    assert.equal(manager.getIndex(ro),selected);
    view.end();
    selected=g.index;
    mesh.frustumCulled=false;
    view.begin(camera);
    assert.ok(view.visible(mesh,g,mesh.material));
    assert.equal(manager.getIndex(ro),selected);
    view.end();
    mesh.frustumCulled=true;
    g.index!.needsUpdate=true;
    view.begin(camera);
    assert.ok(view.visible(mesh,g,mesh.material));
    assert.equal(manager.getIndex(ro),g.index);
    view.end();g.dispose();
    assert.equal(disposed,updated);
  }finally{host.__native=prior;}
});

test('instance culling handles translation, changing scale, rotation and inactive matrices',()=>{
  const camera=new THREE.PerspectiveCamera(65,1.6,.1,200);
  const stats={instances:0,culled:0,instanceWrites:0};
  const renderer={drawingPipeline:{_frustum:new THREE.Frustum()},domElement:{height:324}};
  const visible=visibleInstances(renderer,stats,()=>true);
  const geometry=new THREE.BoxGeometry(1,1,1),material=new THREE.MeshBasicMaterial();
  const object=new THREE.InstancedMesh(geometry,material,3);
  object.matrixWorld.makeTranslation(10,0,0);
  object.setMatrixAt(0,new THREE.Matrix4().makeTranslation(-10,0,-4));
  object.setMatrixAt(1,new THREE.Matrix4().makeTranslation(100,0,-5));
  object.setMatrixAt(2,new THREE.Matrix4().makeScale(0,0,0).setPosition(-10,0,-3));
  const row={object,geometry,material};
  assert.equal(visible(row,camera,true).object.count,1);
  object.setMatrixAt(2,new THREE.Matrix4().makeScale(2,1,1).setPosition(-10,0,-3));
  object.instanceMatrix.needsUpdate=true;
  assert.equal(visible(row,camera,true).object.count,2);
  object.matrixWorld.makeRotationY(Math.PI).setPosition(-10,0,0);
  assert.equal(visible(row,camera,true),null);
  assert.equal(object.count,3);
  object.dispose();geometry.dispose();
});

test('unlit uniforms stay live and unsupported expressions keep the TSL pipeline',()=>{
  const brightness=TSL.uniform(1.5);
  const base=TSL.vec3(.5,.25,1);
  const blend=TSL.mix(TSL.float(1),TSL.float(3),TSL.float(.25));
  const light={isMeshBasicNodeMaterial:true,colorNode:base.mul(brightness).mul(blend)};
  const geometry={attributes:{position:{count:84}}};
  const result=new Float32Array(3);
  assert.ok(unlitColor(light,geometry,result));
  assert.deepEqual([...result],[1.125,.5625,2.25]);
  brightness.value=.5;
  assert.ok(unlitColor(light,geometry,result));
  assert.deepEqual([...result],[.375,.1875,.75]);
  (light.colorNode as any).aNode=base;
  assert.equal(unlitColor(light,geometry,result),false);
  for(const extra of [{vertexColors:true},{map:{}},{transparent:true},{outputNode:{}},
      {colorNode:TSL.attribute('tint','vec3')},{colorNode:base.sin()},
      {colorNode:TSL.uniform(3).onRenderUpdate(()=>1)}]){
    assert.equal(unlitColor({...light,...extra},geometry,result),false);
  }
});

test('prewarms a bounded set of simple effects with no draw or scene mutation',()=>{
  const scene=new THREE.Scene(),g=new THREE.BoxGeometry(),calls:any[]=[];
  const add=(material:any)=>{
    const o=new THREE.Mesh(g,material);scene.add(o);return o;
  };
  const ready=add(new THREE.MeshBasicNodeMaterial());
  const hidden=add(new THREE.MeshBasicNodeMaterial());hidden.visible=false;
  const hook=add(new THREE.MeshBasicNodeMaterial());hook.onBeforeRender=()=>assert.fail();
  const pool=new THREE.InstancedMesh(g,new THREE.MeshStandardNodeMaterial(),420);scene.add(pool);
  for(let i=0;i<20;i++)add(new THREE.MeshBasicNodeMaterial());
  const camera={},lights={},clip={};
  const renderer={getRenderTarget:()=>null,_compilationPromises:null,
    _createObjectPipeline:(...args:any[])=>calls.push(args)};
  const rows=[{material:ready.material,clippingContext:clip}];
  primeEffects(renderer,scene,camera,lights,rows,()=>false);
  assert.equal(calls.length,16);
  assert.deepEqual(calls[0],[pool,pool.material,scene,camera,lights,null,clip,null]);
  assert.ok(calls.every(args=>args[0]!==ready&&args[0]!==hidden&&args[0]!==hook));
  assert.equal(hidden.visible,false);
  assert.equal(scene.children.length,24);
});
