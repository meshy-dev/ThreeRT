// Run with Node 22+ and three r188 installed. Exercise the actual game entry
// using real Three cameras and geometry and a recording renderer.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
const req=createRequire(import.meta.url);
const T=await import(pathToFileURL(req.resolve('three/webgpu')));
const calls=[];
class Recorder {
  init(){return Promise.resolve()}
  setSize(w,h){assert.deepEqual([w,h],[2400,1200])}
  setClearColor(){} setScissorTest(){} setViewport(...v){this.viewport=v}
  setScissor(...v){assert.deepEqual(v,this.viewport)}
  clear(){calls.push('clear')}
  render(scene,camera){
    assert.equal(scene.background,null);
    assert.equal(camera.coordinateSystem,T.WebGPUCoordinateSystem);
    assert.ok(camera.projectionMatrix.elements.every(Number.isFinite));
    calls.push([this.viewport,camera.position.x,camera.projectionMatrix.elements[8]]);
  }
}
const read=path=>readFileSync(new URL(path,import.meta.url),'utf8');
const nodes=await import(pathToFileURL(req.resolve('three/tsl')));
const sky=read('./horizon.js').replace('export function horizon','function horizon');
const arena=read('./arena.js').replace(/^import .*$/gm,'').replace('export function arena','function arena');
const source=read('./main.js').replace(/^import .*$/gm,'');
const start=new Function('T','innerWidth','innerHeight','nodes',sky+'\n'+arena+'\n'+source+'\nreturn game');
globalThis.__orbitSky=new ArrayBuffer(2048*1024*4);
const game=start({...T,WebGPURenderer:Recorder},2400,1200,nodes);
await Promise.resolve();
const views=[-1,1].map(i=>[i*.032,0,0,0,0,0,1,-.8+i*.04,.8+i*.04,.85,-.85]);
let steps=0;
const tick=game.step;
game.step=t=>{steps++;return tick(t)};
for(let i=0;i<80;i++){
  calls.length=0;
  const hands=i<10?[null,null]:[[-.25,0,0,0,0,-1,1],[.25,0,0,0,0,-1,1]];
  assert.equal(globalThis.__threertXRFrame(i*13,views,hands),true);
  assert.equal(calls.length,3);
  assert.equal(calls[0],'clear');
  assert.deepEqual(calls[1].slice(0,2),[[0,0,1200,1200],-.032]);
  assert.deepEqual(calls[2].slice(0,2),[[1200,0,1200,1200],.032]);
  assert.ok(calls[1][2]*calls[2][2]<0);
  assert.equal(steps,i+1);
}
calls.length=0;
globalThis.__threertXRFrame(1200,views,[null,null],false);
assert.equal(steps,80);
assert.equal(calls.length,3);
console.log('PASS: unfocused stereo rendering without simulation or gaze fire');
assert.ok(game.pulse());
assert.equal(game.pulse(),false);
console.log('PASS: single simulation tick, stereo viewports, asymmetric projection, input paths and pulse cooldown');

// Verify game events once per simulation tick, regardless of stereo draw count.
const sfx=[];
globalThis.__orbitSound=id=>sfx.push(id);
game.fire=()=>true;
game.pulse=()=>true;
let state={playing:true,lives:5,cool:0};
game.step=()=>state;
const trigger=[[-.05,0,0,0,0,-1,1],[.05,0,0,0,0,-1,1]];
globalThis.__threertXRFrame(2000,views,trigger);
assert.deepEqual(sfx.splice(0),[0,2,1,2,3]);
state.cool=6;
globalThis.__threertXRFrame(2030,views,trigger);
assert.deepEqual(sfx.splice(0),[]);
state.cool=0;
state.lives=4;
globalThis.__threertXRFrame(2050,views,trigger);
assert.deepEqual(sfx.splice(0),[4,5]);
const frame=globalThis.__threertXRFrame;
const aimOnly=[[-.25,0,0,0,0,-1,0],null];
frame(2250,views,aimOnly,true,[null,null],[true,false]);
assert.deepEqual(sfx.splice(0),[0,2]);
frame(2450,views,trigger,false,[null,null],[true,true]);
frame(2650,views,trigger,true,[null,null],[false,false]);
assert.deepEqual(sfx.splice(0),[]);
console.log('PASS: explicit select without a skeleton, focus loss and stale ray flags');
state.playing=false;
state.lives=0;
globalThis.__threertXRFrame(2670,views,trigger);
globalThis.__threertXRFrame(2690,views,trigger);
assert.deepEqual(sfx,[6]);
console.log('PASS: stereo shots, hit, pulse, recharge, damage and one-shot shield collapse');

// Generate WGSL without a device. Only the shared bind-group cache needs
// a stand-in because the renderer has not initialized its GPU backend.
const renderer=new T.WebGPURenderer({canvas:{width:2400,height:1200,style:{}}});
renderer._bindings={getSharedBindGroup:group=>group};
const variants=new Set();
game.scene.traverse(mesh=>{
  if(!mesh.material?.isNodeMaterial)return;
  const key=mesh.material.uuid+!!mesh.isInstancedMesh;
  if(variants.has(key))return;
  variants.add(key);
  const builder=new T.WGSLNodeBuilder(mesh,renderer);
  builder.scene=game.scene;
  builder.camera=game.camera;
  builder.material=mesh.material;
  builder.build();
  assert.match(builder.vertexShader,/@vertex/);
  assert.match(builder.fragmentShader,/@fragment/);
});
assert.ok(variants.size>=6);
console.log('PASS: generated WGSL for',variants.size,'material variants');
