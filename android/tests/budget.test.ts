import {test} from 'node:test';
import assert from 'node:assert/strict';
import {composition} from '../runtime/composition.ts';
import {defaults,extractPassExposure,installEnvironment,installImperativeBudget,reducedLighting,singleView,workload} from '../runtime/budget.ts';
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

test('a live material output suspends the generic single-view shortcut',()=>{
  const {renderer,mesh,scene,environment,pipeline,pass,counts}=mock();
  const graph=composition(boot,()=>{});
  const material={mrtNode:null as object|null};
  Object.assign(mesh,{material});
  graph(pass);graph(pipeline);
  pipeline.render();
  material.mrtNode={isMRTNode:true,outputNodes:{velocity:{isNode:true}}};
  pipeline.render();
  assert.deepEqual(counts(),[1,1,0]);
  assert.equal(scene.environment,environment);
  assert.equal(renderer.shadowMap.enabled,true);
  material.mrtNode=null;
  pipeline.render();
  assert.deepEqual(counts(),[1,2,0]);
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
  const sky:any={children:[{sunPosition:{value:{x:0,y:0.65,z:0.76}}}]};
  const bake=(s:object)=>generator.fromScene(s,0,.1,100,{renderTarget:target});
  bake(sky);pipeline.render();bake(sky);bake(sky);
  assert.equal(captures,1);
  // A significant sun elevation shift (e.g. afternoon boot -> night gameplay) triggers a fresh PMREM bake.
  sky.children[0].sunPosition.value={x:-0.98,y:-0.10,z:0.18};
  bake(sky);bake(sky);
  assert.equal(captures,2);
  scene.environment={isPMREMTexture:true};
  bake(sky);
  scene.environment=environment;
  bake({});
  assert.equal(captures,4);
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
  const high={adaptive:true,preset:'high',quality:'auto',tune:'handheld',game:{quality:{gpu:[{probeHz:1}]}}};
  installProfileBridge({__boot:high},()=>{});
  const graph=composition(high,()=>{});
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
  captureProbe();
  assert.equal(cubeRenders,12,'probeHz limits complete updates even on fast frames');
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

test('declarative post processing follows live budgets in both directions on all tiers',()=>{
  for(const [tier,preset,initial] of [['high','high',0],['low','rapid',1]] as const) {
    const boot:any={adaptive:true,tune:'handheld',preset,deviceProfile:{tier},calibration:{gpuLevel:initial},
      game:{quality:{gpu:[{label:'detail',post:'full'},{label:'economy',post:'inline-tonemap',exposure:.75}]}}};
    const bridge=installProfileBridge({__boot:boot},()=>{});
    const submitted:string[]=[];
    const camera={isCamera:true,isPerspectiveCamera:true};
    const scene={isScene:true};
    const pass:any={isPassNode:true,scope:'color',camera,scene};
    const renderer:any={toneMappingExposure:2,toneMapping:0,getRenderTarget:()=>null,render(s:any,c:any){
      assert.equal(s,scene);assert.equal(c,camera);submitted.push('inline');
      assert.equal(renderer.toneMappingExposure,1.5);
    }};
    const outputNode={passNode:pass};
    const pipeline:any={isRenderPipeline:true,renderer,outputNode,render(){submitted.push('full');}};
    const link=composition(boot,()=>{});
    link(pass);link(pipeline);
    for(const level of [0,1,0,1]){
      bridge.onBudgetEvent({gpuLevel:level});
      pipeline.render();
      assert.equal(renderer.toneMappingExposure,2);
    }
    pipeline.outputNode={type:'ConstNode'};
    pipeline.render();
    pipeline.outputNode=outputNode;
    renderer.xr={isPresenting:true};
    pipeline.render();
    assert.deepEqual(submitted,['full','inline','full','inline','full','full']);
  }
});

test('imperative display exposure follows the active level once, including recovery and thrown draws',()=>{
  for(const preset of ['high','rapid']){
    const {scene,camera,renderer,pass,pipeline}=mock();
    const host:any={__boot:{...boot,preset,deviceProfile:{tier:preset==='high'?'high':'low'},
      game:{quality:{gpu:[{post:'full'},{post:'inline-tonemap',exposure:1.5}]}}}};
    const bridge=installProfileBridge(host,()=>{});
    const seen:number[]=[];
    let target:any=null,output:any=null,fail=false;
    renderer.toneMappingExposure=2;
    renderer.getRenderTarget=()=>target;
    renderer.getOutputRenderTarget=()=>output;
    renderer.render=()=>{
      seen.push(renderer.toneMappingExposure);
      if(fail)throw new Error('draw');
    };
    installImperativeBudget(renderer,host.__boot);
    const draw=()=>{
      renderer.render(scene,camera);
      assert.equal(renderer.toneMappingExposure,2);
    };
    bridge.onBudgetEvent({gpuLevel:1});
    draw();
    target={texture:{}};draw();
    target=null;output={};draw();
    output=null;fail=true;
    assert.throws(draw,/draw/);
    assert.equal(renderer.toneMappingExposure,2);
    fail=false;
    bridge.onBudgetEvent({gpuLevel:0});
    draw();
    bridge.onBudgetEvent({gpuLevel:1});
    const graph=composition(host.__boot,()=>{});
    graph(pass);graph(pipeline);
    pipeline.render();
    assert.equal(renderer.toneMappingExposure,2);
    assert.deepEqual(seen,[3,2,2,3,2,3]);
  }
});

test('automatic mobile rendering retains indirect light and enabled shadows without a manifest',()=>{
  const {renderer,scene,camera,environment}=mock();
  renderer.render=()=>{
    assert.equal(scene.environment,environment);
    assert.equal(renderer.shadowMap.enabled,true);
    assert.equal(renderer.toneMappingExposure,1);
  };
  installImperativeBudget(renderer,boot);
  renderer.render(scene,camera);
});

for (const initial of [0,1]) test(`pre-frame cube captures and PMREM share one budget from initial step ${initial}`,()=>{
  const {scene,pass,renderer,pipeline,counts}=mock();
  const host:any={__boot:{...boot,preset:'high',quality:'auto',deviceProfile:{tier:'high'},
    calibration:{gpuLevel:initial},
    game:{quality:{gpu:[{post:'full',probeHz:0},{post:'inline-tonemap',probeHz:0,shaderFastMath:true,shadows:'off'}]}}}};
  const bridge=installProfileBridge(host,()=>{});
  let face=0,cubes=0,filters=0,direct=0;
  const cube={isCubeTexture:true,isRenderTargetTexture:true},dest={};
  const target={texture:cube};
  let output:any=null;
  renderer.getRenderTarget=()=>output;
  renderer.getActiveCubeFace=()=>face;
  renderer.render=()=>{
    if(output===target){
      assert.equal(renderer.shadowMap.enabled,initial===0);
      cubes++;
    }else direct++;
  };
  const generator:any={_renderer:renderer,fromScene:(x:any)=>x,fromCubemap(_t:any,dest:any){filters++;return dest;}};
  installEnvironment(generator);
  installImperativeBudget(renderer,host.__boot);
  const graph=composition(host.__boot,()=>{});
  graph(pass);graph(pipeline);
  for(const level of [initial,initial,1-initial,1-initial,1-initial,initial]){
    bridge.onBudgetEvent({gpuLevel:level});
    output=target;
    for(face=0;face<6;face++)renderer.render(scene,{isCamera:true});
    assert.equal(renderer.shadowMap.enabled,true);
    output=null;
    generator.fromCubemap(cube,dest);
    pipeline.render();
  }
  assert.equal(cubes,6);
  assert.equal(filters,1);
  assert.equal(direct,3);
  assert.equal(counts()[0],3);
});

test('high detail re-reads the active quality step and releases limits on recovery',()=>{
  const policy:any={current:{detailPixels:12,instancePixels:20,reflectionHz:0,probeHz:0}};
  const {limits,observe}=highPressure(false,'auto',60,policy);
  assert.deepEqual([limits.detailPixels,limits.instancePixels,limits.reflectionHz,limits.probeHz],[12,20,0,0]);
  policy.current={probeHz:8,reflectionHz:15};
  observe(10);
  assert.deepEqual([limits.detailPixels,limits.instancePixels,limits.reflectionHz,limits.probeHz],[1.5,2.2,15,8]);
  policy.current=undefined;
  observe(20);
  assert.deepEqual([limits.reflectionHz,limits.probeHz],[30,0]);
});

test('closure-backed outputs observe one live pass and revalidate graph changes',()=>{
  const {renderer,scene,camera}=mock();
  const ops:string[]=[];
  renderer.render=()=>ops.push('direct');
  const hook=composition({...boot,renderPolicy:{directColor:true}},()=>{});
  const view=(key:string)=>({isPassNode:true,scope:'color',camera,scene,dispose(){},updateBefore(_frame:any){ops.push(key);}});
  const a=view('a'),b=view('b');
  const outputNode={isNode:true,getChildren:()=>[]};
  let list=[a];
  const pipeline={renderer,isRenderPipeline:true,outputNode,needsUpdate:false,render(){
    this.needsUpdate=false;
    for(const p of list)p.updateBefore({renderer});
  }};
  hook(a);hook(b);hook(pipeline);
  pipeline.render();
  pipeline.render();
  assert.deepEqual(ops,['a','direct']);
  list=[a,b];
  pipeline.needsUpdate=true;
  pipeline.render();
  pipeline.render();
  assert.deepEqual(ops.slice(-4),['a','b','a','b']);
  pipeline.outputNode={...outputNode};
  list=[b];
  pipeline.render();
  pipeline.render();
  assert.deepEqual(ops.slice(-2),['b','direct']);
  b.dispose();
  list=[a];
  pipeline.render();
  assert.equal(ops.at(-1),'a');
});

test('a skipped pass in an explicit multi-view graph cannot be inferred away',()=>{
  const {renderer,scene,camera}=mock();
  let count=0;
  renderer.render=()=>assert.fail('a cached view must remain in the composite');
  const graph=composition({...boot,renderPolicy:{directColor:true}},()=>{});
  const a={isPassNode:true,scene,camera,scope:'color',updateBefore(_frame:any){count++;}};
  const b={...a};
  const pipeline={isRenderPipeline:true,renderer,
    outputNode:{isNode:true,getChildren:()=>[{passNode:a},{passNode:b}]},
    render(){a.updateBefore({renderer});}};
  graph(a);graph(b);graph(pipeline);
  pipeline.render();
  pipeline.render();
  assert.equal(count,2);
});

test('pass textures for screen-space effects do not add a second camera',()=>{
  const {renderer,pass,counts}=mock();
  const graph=composition({...boot,renderPolicy:{directColor:true}},()=>{});
  const effect={isNode:true,getChildren:()=>[{passNode:pass},{passNode:pass}]};
  const outputNode={isNode:true,passNode:effect,getChildren:()=>[effect]};
  let draws=0;
  renderer.render=()=>draws++;
  const pipeline={isRenderPipeline:true,renderer,outputNode,render(){assert.fail('expected one inline view');}};
  graph(pass);graph(pipeline);
  pipeline.render();
  assert.equal(draws,1);
  assert.equal(counts()[0],0);
});

test('an adaptive ladder defers only an obsolete direct-view warmup',async()=>{
  for(const reason of ['direct','full','exact','unrelated','alternate','xr','small','layer','offscreen','multi','disposed','resolved']){
    const {scene,camera,renderer,mesh,pass,pipeline,counts}=mock();
    const state={...boot,renderPolicy:{
      levels:[{post:'full'},{post:'inline-tonemap'}],directColor:reason!=='full',
      current:{shaderFastMath:reason!=='exact'},
    }};
    const graph=composition(state,()=>{});
    if(reason!=='resolved')(pipeline as any).outputNode={type:'ConstNode'};
    if(reason==='offscreen')renderer.getRenderTarget=()=>({});
    if(reason==='xr')renderer.xr={isPresenting:true};
    if(reason==='layer')pass._layers={mask:2};
    if(reason==='small')mesh.count=1;
    graph(pass);graph(pipeline);
    if(reason==='disposed')pass.dispose();
    if(reason==='multi')graph({...pass,scope:'depth'});
    await renderer.compileAsync(reason==='unrelated'?{}:scene,camera,...(reason==='alternate'?[{}]:[]));
    assert.deepEqual(counts(),[0,0,reason==='direct'?0:1],reason);
  }
});

test('an imperative low tier preserves the original shadow filter across recovery and failures',()=>{
  const {renderer,scene,camera}=mock();
  const host:any={__boot:{...boot,preset:'rapid',deviceProfile:{tier:'low'},
    game:{quality:{gpu:[{shadows:'full'},{shadows:'stable'},{shadows:'off'}]}}}};
  const bridge=installProfileBridge(host,()=>{});
  const states:any[]=[];
  renderer.shadowMap.type=2;
  renderer.render=()=>{
    const {enabled,type}=renderer.shadowMap;
    states.push([enabled,type]);
    if(!enabled)throw Error('surface lost');
  };
  installImperativeBudget(renderer,host.__boot);
  for(const level of [0,1,2,0]){
    bridge.onBudgetEvent({gpuLevel:level});
    if(level===2)assert.throws(()=>renderer.render(scene,camera),/surface lost/);
    else renderer.render(scene,camera);
    assert.equal(renderer.shadowMap.type,2);
    assert.equal(renderer.shadowMap.enabled,true);
  }
  assert.deepEqual(states,[[true,2],[true,0],[false,0],[true,2]]);
});

test('extractPassExposure handles motion-blur velocity MRT taps and extracts live post-tonemap grade',()=>{
  const {pass}=mock();
  const colorTex={isTextureNode:true,isPassTextureNode:true,passNode:pass};
  const velocityTex={isTextureNode:true,isPassTextureNode:true,passNode:pass};
  pass._textureNodes={output:colorTex,velocity:velocityTex};
  const expUniform={isNode:true,isUniformNode:true,type:'UniformNode',value:1.63};
  const tapWeight={isNode:true,type:'ConstNode',value:0.25};
  const colorBranch={isNode:true,type:'OperatorNode',op:'*',aNode:colorTex,bNode:expUniform,getChildren:()=>[colorTex,expUniform]};
  const velWeight={isNode:true,type:'OperatorNode',op:'+',aNode:velocityTex,bNode:tapWeight,getChildren:()=>[velocityTex,tapWeight]};
  const tapA={isNode:true,type:'OperatorNode',op:'*',aNode:colorBranch,bNode:velWeight,getChildren:()=>[colorBranch,velWeight]};
  const tapB={isNode:true,type:'OperatorNode',op:'*',aNode:colorBranch,bNode:tapWeight,getChildren:()=>[colorBranch,tapWeight]};
  const blurred={isNode:true,type:'OperatorNode',op:'+',aNode:tapA,bNode:tapB,getChildren:()=>[tapA,tapB]};
  const traa={isNode:true,isTRAANode:true,type:'TRAANode',beautyNode:blurred,getChildren:()=>[]};
  const renderOut={isNode:true,isRenderOutputNode:true,colorNode:traa,getToneMapping:()=>4,getChildren:()=>[traa]};

  class MockVec3 {
    x:number;y:number;z:number;
    constructor(x=0,y=0,z=0){this.x=x;this.y=y;this.z=z;}
    set(x:number,y:number,z:number){this.x=x;this.y=y;this.z=z;return this;}
  }
  const tintU={isNode:true,isUniformNode:true,type:'UniformNode',value:new MockVec3(1.02,1,0.97)};
  const satU={isNode:true,isUniformNode:true,type:'UniformNode',value:1.08};
  const conU={isNode:true,isUniformNode:true,type:'UniformNode',value:1.10};
  const shU={isNode:true,isUniformNode:true,type:'UniformNode',value:new MockVec3(-0.035,0.01,0.045)};
  const hiU={isNode:true,isUniformNode:true,type:'UniformNode',value:new MockVec3(0.045,0.015,-0.035)};
  const lumaC={isNode:true,type:'ConstNode',value:new MockVec3(0.2126,0.7152,0.0722)};
  const tinted={isNode:true,type:'OperatorNode',op:'*',aNode:renderOut,bNode:tintU,getChildren:()=>[renderOut,tintU]};
  const lum={isNode:true,type:'MathNode',method:'dot',aNode:tinted,bNode:lumaC,getChildren:()=>[tinted,lumaC]};
  const satMix={isNode:true,type:'MathNode',method:'mix',aNode:lum,bNode:tinted,cNode:satU,getChildren:()=>[lum,tinted,satU]};
  const minusHalf={isNode:true,type:'OperatorNode',op:'-',aNode:satMix,bNode:{isNode:true,type:'ConstNode',value:0.5},getChildren:()=>[satMix]};
  const contrasted={isNode:true,type:'OperatorNode',op:'*',aNode:minusHalf,bNode:conU,getChildren:()=>[minusHalf,conU]};
  const smoothLum={isNode:true,type:'MathNode',method:'smoothstep',getChildren:()=>[lum]};
  const splitMix={isNode:true,type:'MathNode',method:'mix',aNode:shU,bNode:hiU,cNode:smoothLum,getChildren:()=>[shU,hiU,smoothLum]};
  const graded={isNode:true,type:'OperatorNode',op:'+',aNode:contrasted,bNode:splitMix,getChildren:()=>[contrasted,splitMix]};

  const info=extractPassExposure(graded,pass);
  assert.ok(info);
  assert.ok(Math.abs(info.scale-1.63)<1e-6);
  assert.equal(info.toneMapping,4);
  assert.ok(info.grade);
  assert.deepEqual(info.grade.tint,[1.02,1,0.97]);
  assert.equal(info.grade.saturation,1.08);
  assert.equal(info.grade.contrast,1.10);
  assert.deepEqual(info.grade.shadows,[-0.035,0.01,0.045]);
  assert.deepEqual(info.grade.highlights,[0.045,0.015,-0.035]);
  assert.equal(info.grade.vec3Ctor,MockVec3);
});
