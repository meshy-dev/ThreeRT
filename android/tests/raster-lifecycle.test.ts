import assert from 'node:assert/strict';
import {test} from 'node:test';
import * as THREE from 'three/src/Three.WebGPU.js';
import {geometryCache} from '../../raster/js/forward.ts';
import {directOutput} from '../../raster/js/output.ts';
import {guardShadowToggle} from '../runtime/lighting.ts';

test('retire immutable meshes only after submission, clear listeners on renderer disposal',()=>{
  const cache=geometryCache();
  const removed:number[]=[];
  const kernel=(op:number,id:number)=>{assert.equal(op,5);return removed.push(id);};
  const entry=(id:number)=>({id,p:null,n:null,c:null,index:null,pv:0,nv:0,cv:0,iv:0,count:3});
  const g=new THREE.BoxGeometry();
  cache.set(g,entry(1));
  assert.equal(cache.get(g)?.id,1);
  g.dispose();g.dispose();
  assert.equal(cache.get(g),undefined);
  cache.set(g,entry(2));
  cache.set(g,null);
  assert.equal(cache.get(g),null);
  assert.deepEqual(removed,[]);
  cache.collect(kernel);
  cache.collect(kernel);
  assert.deepEqual(removed,[1,2]);
  cache.set(g,entry(3));
  cache.clear();
  g.dispose();
  cache.collect(kernel);
  assert.equal(cache.get(g),undefined);
  assert.deepEqual(removed,[1,2]);
  assert.equal((g as any)._listeners?.dispose?.length??0,0);
});

test('inline transfer leaves material keys stable and other renderers untouched',()=>{
  const node=new THREE.MeshStandardNodeMaterial() as any;
  class Local extends THREE.MeshBasicNodeMaterial{}
  const proto=Local.prototype as any;
  proto.setupOutput=(_b:any,c:any)=>c;
  const custom=new Local() as any;
  const own=(x:any)=>Object.keys(x).slice();
  const before=[own(node),own(custom)];
  function fixture(){
    let target:any=null;
    return {library:{fromMaterial:(m:any)=>m},toneMapping:4,outputColorSpace:'srgb',
      getRenderTarget:()=>target,offscreen:()=>{target={};}};
  }
  const a=fixture(),b=fixture(),c=fixture();
  directOutput(a);directOutput(b);
  for(const renderer of [a,b,a]){
    renderer.library.fromMaterial(node);
    renderer.library.fromMaterial(custom);
  }
  assert.deepEqual(before,[own(node),own(custom)]);
  const transfer={renderOutput:(exposure:number,space:string)=>[exposure,space]};
  for(const renderer of [a,b])assert.deepEqual(custom.setupOutput({renderer},transfer),[4,'srgb']);
  assert.equal(custom.setupOutput({renderer:c},transfer),transfer);
  a.offscreen();
  assert.equal(custom.setupOutput({renderer:a},transfer),transfer);
  assert.deepEqual(custom.setupOutput({renderer:b},transfer),[4,'srgb']);
});

test('guardShadowToggle preserves stable node cache keys across shadow toggles',()=>{
  const policy={enabled:true};
  const info={calls:0};
  const nodes={getCacheKey(_scene:any,_lights:any){return policy.enabled;}};
  const r={backend:{isWebGPUBackend:true},info,shadowMap:policy,_nodes:nodes};
  guardShadowToggle(r);
  assert.equal(nodes.getCacheKey({},{}),true);
});
