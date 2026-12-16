import {test} from 'node:test';
import assert from 'node:assert/strict';
import {composition} from '../runtime/composition.ts';
import {defaults,extractPassExposure,installEnvironment,reducedLighting,singleView,workload} from '../runtime/budget.ts';
import {scenePressure,highPressure} from '../runtime/pressure.ts';
import {limitSampling} from '../runtime/draw-budget.ts';
import {installProfileBridge} from '../runtime/profile.ts';
import {readSources} from '../catalog/sources.ts';

function mock(){
  let original=0,direct=0,compiled=0;
  const camera={isCamera:true,isPerspectiveCamera:true};
  const environment={isPMREMTexture:true};
  const mesh={isMesh:true,isInstancedMesh:true,count:40,geometry:{index:{count:45000}}};
  const scene={isScene:true,environment,traverse:(visit:(o:any)=>void)=>visit(mesh)};
  const pass:any={isPassNode:true,scope:'color',scene,camera,
    _mrt:{outputNodes:{output:{},normal:{},velocity:{}}},dispose(){}};
  const renderer:any={getRenderTarget:()=>null,shadowMap:{enabled:true},toneMappingExposure:1,
    async compileAsync(){compiled++;},
    drawingPipeline:{finishRenderList(){}},_renderObjects(){},
    render(s:any,c:any){
      assert.equal(s,scene);assert.equal(c,camera);assert.equal(scene.environment,null);
      assert.equal(reducedLighting(renderer),true);
      assert.equal(renderer.shadowMap.enabled,false);
      direct++;
    }};
  const pipeline={renderer,isRenderPipeline:true,outputNode:{passNode:pass},render(){original++;}};
  return {camera,scene,environment,mesh,pass,renderer,pipeline,counts:()=>[original,direct,compiled]};
}
const boot={adaptive:true,preset:'mobile',tune:'handheld'};

test('a heavy, single MRT view needs no title, manifest, or external profile',async()=>{
  const {renderer,scene,camera,pipeline,pass,counts,environment}=mock();
  const graph=composition(boot,()=>{});
  graph(pass);graph(pipeline);
  await renderer.compileAsync(scene,camera);
  pipeline.render();
  assert.deepEqual(counts(),[0,1,0]);
  assert.equal(reducedLighting(renderer),false);
  assert.equal(renderer.shadowMap.enabled,true);
  assert.equal(scene.environment,environment);
  assert.equal(renderer.toneMappingExposure,1);
  pass.dispose();
  pipeline.render();
  await renderer.compileAsync(scene,camera);
  assert.deepEqual(counts(),[1,1,1]);
});

test('retains original passes for small scenes, offscreen targets, XR and multi-view effects',()=>{
  for(const reason of ['small','xr','depth','multi','layers','custom','fixed','stock','offscreen','detail',
    'unrelated','scissor','viewport','overlay']){
    const {scene,renderer,mesh,pass,pipeline,counts}=mock();
    const graph=composition({...boot,adaptive:reason!=='fixed',preset:reason==='detail'?'original':'mobile',
      tune:reason==='stock'?'stock':'handheld'},()=>{});
    if(reason==='small')mesh.count=1;
    if(reason==='xr')renderer.xr={isPresenting:true};
    if(reason==='unrelated')pipeline.outputNode={passNode:{}};
    if(reason==='scissor')pass._scissor={};
    if(reason==='viewport')pass._viewport={};
    if(reason==='overlay')renderer.autoClear=false;
    if(reason==='multi')graph({...pass,scope:'depth'});
    if(reason==='depth')pass.scope='depth';
    if(reason==='layers')pass._layers={mask:5};
    if(reason==='custom')pass._mrt.outputNodes.selection={};
    if(reason==='offscreen')renderer.getRenderTarget=()=>({});
    graph(pass);graph(pipeline);
    pipeline.render();
    assert.deepEqual(counts(),[1,0,0],reason);
    if(reason==='small')assert.equal(workload(scene).heavy,false);
    if(reason==='custom')assert.equal(singleView(pass,renderer),false);
  }
});

test('restores renderer and scene state after a draw throws',()=>{
  const {scene,environment,pass,renderer,pipeline}=mock();
  renderer.render=()=>{throw Error('bad surface');};
  const graph=composition(boot,()=>{});
  graph(pass);graph(pipeline);
  assert.throws(()=>pipeline.render(),/bad surface/);
  assert.equal(renderer.shadowMap.enabled,true);
  assert.equal(reducedLighting(renderer),false);
  assert.equal(scene.environment,environment);
  assert.equal(renderer.toneMappingExposure,1);
});

test('a temporary output skips heavy warmup but needs a linked graph to draw directly',async()=>{
  const {scene,camera,renderer,pass,pipeline,counts}=mock();
  const graph=composition(boot,()=>{});
  graph(pass);graph(pipeline);
  const cycle:any={isNode:true,getChildren:()=>[cycle]};
  (pipeline as any).outputNode={type:'ConstNode'};
  await renderer.compileAsync(scene,camera);
  pipeline.render();
  assert.deepEqual(counts(),[1,0,0]);
  (pipeline as any).outputNode=cycle;
  pipeline.render();
  await renderer.compileAsync(scene,camera);
  assert.deepEqual(counts(),[2,0,1]);
  (pipeline as any).outputNode={isNode:true,getChildren:()=>[cycle,{passNode:pass}]};
  pipeline.render();
  assert.deepEqual(counts(),[2,1,1]);
});

test('reuses only the active, previously generated environment target',()=>{
  const {scene,environment,pass,renderer,pipeline}=mock();
  const graph=composition(boot,()=>{});
  graph(pass);graph(pipeline);
  const target={texture:environment};
  let captures=0;
  const generator:any={_renderer:renderer,fromScene(){captures++;return target;}};
  installEnvironment(generator);
  const sky={};
  const bake=(s:object)=>generator.fromScene(s,0,.1,100,{renderTarget:target});
  bake(sky);pipeline.render();bake(sky);bake(sky);
  assert.equal(captures,1);
  scene.environment={isPMREMTexture:true};
  bake(sky);
  scene.environment=environment;
  bake({});
  assert.equal(captures,3);
});

test('only a fully captured probe reuses its own prefilter, through material changes',()=>{
  const {scene,pass,renderer,pipeline}=mock();
  const graph=composition(boot,()=>{});
  let face=0,renders=0,filters=0;
  const cube={isCubeTexture:true,isRenderTargetTexture:true},target={texture:cube};
  let output:any=null;
  renderer.render=()=>{renders++;};
  renderer.getRenderTarget=()=>output;
  renderer.getActiveCubeFace=()=>face;
  graph(pass);graph(pipeline);
  pipeline.render();
  const prefilter=(texture:object,dest:object)=>{
    const generator:any={_renderer:renderer,fromCubemap(){filters++;return dest;}};
    installEnvironment(generator);
    return generator.fromCubemap(texture,dest);
  };
  const filtered={};
  output=target;
  for(face=0;face<6;face++)renderer.render(scene,{});
  prefilter(cube,filtered);
  face=0;
  renderer.render(scene,{});
  assert.equal(renders,7);
  assert.equal(prefilter(cube,filtered),filtered);
  assert.equal(filters,1);
  prefilter(cube,{});
  prefilter({...cube},filtered);
  assert.equal(filters,3);
  pass.dispose();
  prefilter(cube,filtered);
  assert.equal(filters,4);
});

test('trilinear sampling is limited only inside a reduced view and restores the texture on errors',()=>{
  const utils={updateSampler({texture:t}:any){if(t.fail)throw Error('sampler');return t.anisotropy;}};
  const renderer={backend:{textureUtils:utils},domElement:{height:324}};
  let active=false;
  limitSampling(renderer,()=>active);
  const texture={isTexture:true,minFilter:1008,magFilter:1006,anisotropy:8,fail:false};
  assert.equal(utils.updateSampler({texture}),8);
  active=true;
  assert.equal(utils.updateSampler({texture}),1);
  renderer.domElement.height=540;
  assert.equal(utils.updateSampler({texture}),2);
  for(const extra of [{isCubeTexture:true},{isDepthTexture:true},{isDataTexture:true},{minFilter:1006}]){
    assert.equal(utils.updateSampler({texture:{...texture,...extra}}),8);
  }
  texture.fail=true;
  assert.throws(()=>utils.updateSampler({texture}),/sampler/);
  assert.equal(texture.anisotropy,8);
});

test('automatic geometry limits respond to missed frames, recover slowly and ignore a pause',()=>{
  const base={...defaults};
  const policy=scenePressure(base,0);
  let time=10000;
  const observe=(n:number,ms:number)=>{for(let i=0;i<n;i++)policy.observe(time+=ms);};
  observe(25,58);
  const coarse=policy.limits.instancePixels;
  assert.ok(coarse>defaults.instancePixels);
  assert.equal(policy.limits.skipDenseVolumes,true);
  observe(1,5000);observe(50,33);
  assert.equal(policy.limits.instancePixels,coarse);
  observe(360,33);
  assert.deepEqual(policy.limits,defaults);
  assert.deepEqual(base,defaults);
});

test('Auto uses declarative threert.json quality limits and skips them when generic=true',()=>{
  const coast=readSources().hosted.find(g=>g.aliases?.includes('coast'))!;
  const runPolicy=(overrides:Record<string,unknown>)=>{
    const host:any={__boot:{...boot,deviceProfile:{tier:'low',tileBandwidthConstrained:true},game:coast,quality:'auto',...overrides}};
    installProfileBridge(host,()=>{});
    return host.__boot.renderPolicy;
  };
  const normal=runPolicy({quality:'auto'}).drawLimits!;
  assert.deepEqual(normal,runPolicy({quality:'quality'}).drawLimits);
  assert.ok(normal.detailPixels<runPolicy({quality:'performance'}).drawLimits!.detailPixels);
  assert.equal(runPolicy({generic:true}),undefined);
});

test('high and ultra presets preserve full RenderPipeline, shadows, IBL and stagger dynamic CubeCamera updates',()=>{
  const {scene,environment,pass,renderer,pipeline,counts}=mock();
  let face=0,cubeRenders=0,filters=0;
  const cube={isCubeTexture:true,isRenderTargetTexture:true},target={texture:cube};
  let output:any=null;
  renderer.getRenderTarget=()=>output;
  renderer.getActiveCubeFace=()=>face;
  renderer.render=(s:any,c:any)=>{
    if(output===target&&c!==pass.camera){cubeRenders++;return;}
    assert.fail('fullPipelineBudget must not bypass pipeline.render into direct renderer.render');
  };
  const generator:any={_renderer:renderer,fromScene:(x:any)=>x,fromCubemap(_t:any,dest:any){filters++;return dest;}};
  installEnvironment(generator);
  const graph=composition({adaptive:true,preset:'high',quality:'auto',tune:'handheld',probeFaces:1},()=>{});
  graph(pass);graph(pipeline);
  const filtered={};
  const captureProbe=()=>{
    output=target;
    for(face=0;face<6;face++)renderer.render(scene,{});
    output=null;
    return generator.fromCubemap(cube,filtered);
  };
  // Frame 1: initial 6-face capture completes full IBL + 1 PMREM prefilter, then full pipeline.render() runs.
  captureProbe();
  pipeline.render();
  assert.equal(cubeRenders,6);
  assert.equal(filters,1);
  assert.deepEqual(counts(),[1,0,0]);
  assert.equal(renderer.shadowMap.enabled,true);
  assert.equal(scene.environment,environment);
  // Frames 2..6: 1 staggered face per frame, reusing cached PMREM until face 5 completes the 6-face cycle.
  for(let f=0;f<5;f++){
    captureProbe();
    pipeline.render();
  }
  assert.equal(cubeRenders,11);
  assert.equal(filters,1);
  // Frame 7: face 5 completes the 6-face cycle and triggers exactly one fresh PMREM prefilter.
  captureProbe();
  pipeline.render();
  assert.equal(cubeRenders,12);
  assert.equal(filters,2);
  assert.deepEqual(counts(),[7,0,0]);
});

test('highPressure promotes under sustained 60Hz headroom and tightens auxiliary cadence without pipeline drop',()=>{
  const auto=highPressure(false,'auto',60);
  const qual=highPressure(true,'quality',60);
  let t=1000;
  const step=(p:ReturnType<typeof highPressure>,n:number,ms:number)=>{
    let last:number|undefined;
    for(let i=0;i<n;i++)last=p.observe(t+=ms)??last;
    return last;
  };
  // Sustained 16ms frames promote Auto to step -1 (60Hz shadows & reflections).
  assert.equal(step(auto,200,16),-1);
  assert.equal(auto.limits.reflectionHz,60);
  assert.equal(auto.limits.shadowHz,60);
  // Strain tightens auxiliary cadence and detail thresholds cleanly without dropping RenderPipeline.
  step(auto,50,24);
  step(auto,50,24);
  step(auto,50,24);
  assert.equal(auto.limits.shadowHz,15);
  assert.equal(auto.limits.reflectionHz,20);
  step(qual,120,55);
  assert.equal(qual.limits.shadowMaxSize,3072);
});

test('extractPassExposure recovers live pre-tonemap exposure uniforms for inline-tonemap bypass',async()=>{
  const {pass,renderer}=mock();
  const colorTex={isTextureNode:true,passNode:pass};
  pass._textureNodes={output:colorTex};
  let passCompiled=0;
  pass.compileAsync=async()=>{passCompiled++;};
  const expUniform={isNode:true,type:'UniformNode',value:0.371};
  const aoNode={isNode:true,type:'MathNode',getChildren:()=>[]};
  const rgbSplit={isNode:true,type:'SplitNode',components:'rgb',node:colorTex,getChildren:()=>[colorTex]};
  const alphaSplit={isNode:true,type:'SplitNode',components:'a',node:colorTex,getChildren:()=>[colorTex]};
  const mulExp={isNode:true,type:'OperatorNode',op:'*',aNode:rgbSplit,bNode:expUniform,getChildren:()=>[rgbSplit,expUniform]};
  const mulAo={isNode:true,type:'OperatorNode',op:'*',aNode:mulExp,bNode:aoNode,getChildren:()=>[mulExp,aoNode]};
  const joined={isNode:true,type:'JoinNode',nodes:[mulAo,alphaSplit],getChildren:()=>[mulAo,alphaSplit]};
  const bloomBranch={isNode:true,type:'BloomNode',getChildren:()=>[joined]};
  const plusBloom={isNode:true,type:'OperatorNode',op:'+',aNode:joined,bNode:bloomBranch,getChildren:()=>[joined,bloomBranch]};
  const traaNode={isNode:true,isTRAANode:true,type:'TRAANode',beautyNode:plusBloom,getChildren:()=>[plusBloom]};
  const renderOut={isNode:true,isRenderOutputNode:true,colorNode:traaNode,getToneMapping:()=>4,getChildren:()=>[traaNode]};
  const postGrade={isNode:true,type:'OperatorNode',op:'*',aNode:renderOut,bNode:{isNode:true,type:'ConstNode',value:0.85},getChildren:()=>[renderOut]};

  assert.deepEqual(extractPassExposure(postGrade,pass),{scale:0.371,toneMapping:4});
  expUniform.value=2.17;
  assert.deepEqual(extractPassExposure(postGrade,pass),{scale:2.17,toneMapping:4});

  let seenExposure=0,seenTone=0;
  renderer.toneMapping=0;
  renderer.toneMappingExposure=1;
  renderer.render=()=>{seenExposure=renderer.toneMappingExposure;seenTone=renderer.toneMapping;};
  const directBoot={adaptive:true,preset:'rapid',tune:'handheld',renderPolicy:{directColor:true}};
  const graph=composition(directBoot,()=>{});
  const pipeline:any={renderer,isRenderPipeline:true,outputColorTransform:false,outputNode:postGrade,render(){}};
  graph(pass);
  graph(pipeline);
  await pass.compileAsync();
  assert.equal(passCompiled,0);
  pipeline.render();
  assert.ok(Math.abs(seenExposure-2.17)<1e-6);
  assert.equal(seenTone,4);
  assert.equal(renderer.toneMappingExposure,1);
  assert.equal(renderer.toneMapping,0);
});
