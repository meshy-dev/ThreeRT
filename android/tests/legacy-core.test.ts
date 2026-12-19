import test from 'node:test';
import assert from 'node:assert/strict';
import {planModule} from '../tools/plan.ts';
import {applyPlan} from '../runtime/modules.ts';

const migrate=(source:string)=>{
  const {plan}=planModule(new TextEncoder().encode(source),'auto');
  return applyPlan(source,plan);
};
const texture='class Tex { constructor(){this.isTexture=true;this.generateMipmaps=true} }';
const core=[
  'class Mat { constructor(){this.isMaterial=true} }',
  'class Target { constructor(){this.isRenderTarget=true} }',
  'class Attr { constructor(){this.isBufferAttribute=true} }',
  'class Shadow { constructor(){this.isDirectionalLightShadow=true} }',
  'class GL { constructor(){this.isWebGLRenderer=true} }',
].join('\n');

test('legacy GL core supplies depth passes, texture ranges, mip updates and WebGPU light matrices',()=>{
  class Attr {}
  class Target {}
  class Depth { updateMatrices(){} _updateMatrix(){} }
  const host={THREE:{BufferAttribute:Attr,RenderTarget:Target,LightShadow:Depth,UnsignedByteType:1009}};
  const src=migrate(texture+'\n'+core);
  const [t,m,s,a,r]=new Function('globalThis',src+';return [new Tex(),new Mat(),new Shadow(),Attr,Target]')(host);
  assert.equal(a,Attr);
  assert.equal(r,Target);
  assert.equal(m.allowOverride,true);
  assert.equal(t.mipmapsAutoUpdate,true);
  assert.equal(t.renderTarget,null);
  t.addUpdateRange(7,21);
  assert.deepEqual(t.updateRanges,[{start:7,count:21}]);
  t.clearUpdateRanges();
  assert.deepEqual(t.updateRanges,[]);
  assert.equal(s.mapType,1009);
  assert.equal(s.updateMatrices,Depth.prototype.updateMatrices);
  assert.equal(s._updateMatrix,Depth.prototype._updateMatrix);
});

test('partial, unrecognized and recent cores keep their original texture and material behavior',()=>{
  for(const source of [texture, core, texture+core.replace('isRenderTarget','isMyTarget'),
      texture.replace(/}$/, 'clearUpdateRanges(){} }')+core]){
    assert.doesNotMatch(migrate(source),/mipmapsAutoUpdate|allowOverride|UnsignedByteType|\.THREE\.BufferAttribute/);
  }
});
