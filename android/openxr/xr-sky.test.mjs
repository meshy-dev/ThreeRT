import {strict as assert} from 'node:assert';
import {scheduleFarBackground as schedule} from './xr-sky.mjs';
const ctx={depth:true,clearDepth:true,clearDepthValue:1};
const sky=()=>({object:{name:'Background.mesh'},material:{
  name:'Background.material',depthTest:false,depthWrite:false,depthFunc:3
}});
const item=(opts={})=>({material:{depthWrite:true,depthTest:true,colorWrite:true,blending:1,...opts}});
for(const opts of [{transparent:true},{depthWrite:false},{depthTest:false},{colorWrite:false},
                    {blending:2},{stencilWrite:true},{alphaToCoverage:true}]){
  const s=sky(), a=item(), b=item(), c=item(opts), d=item(), list={opaque:[s,a,b,c,d]};
  assert.equal(schedule({},list,ctx),2);
  assert.deepEqual(list.opaque,[a,b,s,c,d]);
  assert.equal(s.material.depthTest,true);
  assert.equal(s.material.depthWrite,false);
  assert.equal(schedule({},list,ctx),0);
}
for(const opts of [{depth:false},{clearDepth:false},{clearDepthValue:0},{stencil:true}]){
  const s=sky(), list={opaque:[s,item()]};
  assert.equal(schedule({},list,{...ctx,...opts}),0);
  assert.equal(list.opaque[0],s);
  assert.equal(s.material.depthTest,false);
}
assert.equal(schedule({reversedDepthBuffer:true},{opaque:[sky(),item()]},ctx),0);
assert.equal(schedule({},{opaque:[]},ctx),0);
assert.equal(schedule({},{opaque:[item(),item()]},ctx),0);
assert.equal(schedule({},{opaque:[sky(),item()]},ctx,false),0);
console.log('Sky ordering checks passed');
