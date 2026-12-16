import {entry,policy as bind} from './tuning.ts';
import type {Adapter} from '../tuning/profiles.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as T from 'three/webgpu';
import {installStableShadows} from '../../runtime/stable-shadows.ts';

function fixture(trial:Adapter='arena',preset='rapid',tune='handheld') {
  const scene=new T.Scene(), camera=new T.PerspectiveCamera();
  const sun=new T.DirectionalLight();
  sun.castShadow=true;
  scene.add(sun);
  const {shadow}=sun;
  shadow.intensity=.74;
  shadow.autoUpdate=shadow.needsUpdate=true;
  const map=new T.RenderTarget(128,128,{depthTexture:new T.DepthTexture(128,128)});
  shadow.map=map;
  const sources:T.Light[]=[new T.AmbientLight(),sun];
  const lights={getLights:()=>sources};
  const policy={type:0,enabled:true,transmitted:false};
  const values=()=>[policy.enabled,shadow.intensity,shadow.autoUpdate,shadow.needsUpdate];
  let fail=false;
  const draw=()=>{
    if(fail)throw Error('backend error');
    return values();
  };
  const r:any={
    backend:{isWebGPUBackend:true},shadowMap:policy,getRenderTarget:()=>null,
    _handleObjectFunction:draw,_renderObjectDirect:draw,
    _renderObjects(list:any[],c:any,s:any,l:any,p:any){
      const before=values();
      const inside=this._handleObjectFunction(list[0],{},s,c,l,null,null,p);
      const after=values();
      return [before,inside,after];
    },
  };
  const boot={preset,tune,game:entry(trial)};
  const active=bind(boot).stableShadows;
  if(active)installStableShadows(r,boot);
  const once=r._renderObjects;
  if(active)installStableShadows(r,boot);
  assert.equal(r._renderObjects,once);
  return {
    scene,policy,shadow,sun,sources,map,r,values,draw,lights,
    render:()=>r._renderObjects([{}],camera,scene,lights,null),
    fail:()=>{fail=true;},
  };
}

const enabled=[true,.74,true,true];
const off=[false,.74,true,true];
const held=[true,0,false,false];

test('only the warmed direct draw retains its shadow program, then restores the disabled scene',()=>{
  for(const [trial,preset] of [['arena','rapid'],['snowball','mobile']]){
    const f=fixture(trial as Adapter,preset);
    f.policy.enabled=false;
    assert.deepEqual(f.render(),[off,off,off]);
    f.policy.enabled=true;
    assert.deepEqual(f.render(),[enabled,enabled,enabled]);
    f.policy.enabled=false;
    assert.deepEqual(f.render(),[off,held,off]);
    assert.deepEqual(f.values(),off);
    f.policy.enabled=true;
    assert.deepEqual(f.render(),[enabled,enabled,enabled]);
    f.policy.enabled=false;
    f.fail();
    assert.throws(f.render,/backend error/);
    assert.equal(f.r._handleObjectFunction,f.draw);
    assert.deepEqual(f.values(),off);
  }
});

test('different lights, disposed maps, offscreen passes, custom shadows and other profiles stay untouched',()=>{
  for(const change of [
    (f:any)=>{f.sun.castShadow=false;},
    (f:any)=>{f.shadow.map=null;},
    (f:any)=>{f.map.dispose();},
    (f:any)=>{f.map.depthTexture=new T.DepthTexture(128,128);},
    (f:any)=>{f.sources.push(Object.assign(new T.DirectionalLight(),{castShadow:true}));},
    (f:any)=>{f.shadow.filterNode=()=>{};},
    (f:any)=>{f.shadow.shadowNode={};},
    (f:any)=>{f.policy.type=1;},
    (f:any)=>{f.policy.transmitted=true;},
    (f:any)=>{f.r._precompilationState={};},
    (f:any)=>{f.r._handleObjectFunction=f.values;},
    (f:any)=>{f.r.getRenderTarget=()=>f.map;},
  ]){
    const f=fixture();
    f.render();
    f.policy.enabled=false;
    change(f);
    assert.deepEqual(f.render(),[off,off,off]);
  }
  for(const f of [fixture('arena','mobile'),fixture('snowball','rapid','stock'),
                  fixture('snowball','original'),fixture('derby','rapid')]){
    f.render();
    f.policy.enabled=false;
    assert.deepEqual(f.render(),[off,off,off]);
  }
});
