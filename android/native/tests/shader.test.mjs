import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three/webgpu';
import * as TSL from 'three/tsl';
import {entry,policy} from '../../catalog/test/tuning.ts';
import {materialStats, prepareMaterials} from '../../runtime/materials.ts';

function host(tune, compactPolicy = false) {
  const boot = {
    tune,
    game: {trial: 'fixture', revision: {modules: {fixture: {sha256: 'a'.repeat(64)}}}, entry: 'fixture'},
  };
  policy(boot);
  if (compactPolicy) {
    boot.renderPolicy = {
      compactChoices: (material, fragment) => !!material.isMeshPhysicalMaterial &&
        /\bfor\s*\(/.test(fragment) && /\btexture(?:2D)?\s*\(/.test(fragment),
    };
  }
  Object.assign(globalThis, {THREE, TSL, __boot: boot});
  const renderer = new THREE.WebGPURenderer({
    canvas:{width:64,height:64,style:{},addEventListener(){},removeEventListener(){}}
  });
  prepareMaterials(renderer,null);
  return renderer;
}

test('catalog revisions report translation errors instead of substituting a different material', () => {
  for (const mode of ['stock', 'handheld']) {
    const renderer = host(mode);
    const shader = new THREE.ShaderMaterial({
      vertexShader:'void main(){gl_Position=vec4(position,1.);}',
      fragmentShader:'void main(){gl_FragColor=unknownOperation(0.);}'
    });
    assert.throws(()=>renderer.library.fromMaterial(shader),/cannot translate ShaderMaterial.*unknownOperation/);
    const lit = new THREE.MeshStandardMaterial();
    lit.onBeforeCompile = source => {
      source.fragmentShader = 'void main(){diffuseColor=unknownOperation(0.);}';
    };
    assert.throws(()=>renderer.library.fromMaterial(lit),/cannot translate MeshStandardMaterial.*unknownOperation/);
    assert.equal(materialStats(renderer).fallbacks,0);
    assert.deepEqual(materialStats(renderer).reasons,['call unknownOperation']);
  }
  delete globalThis.__boot;
});

test('only the tuned coating material stores shared scalar and vector decisions', () => {
  const create = () => {
    const lit = new THREE.MeshPhysicalMaterial();
    lit.onBeforeCompile = source => {
      source.uniforms.paint = {value:new THREE.Texture()};
      source.uniforms.gate = {value:.35};
      source.fragmentShader = 'uniform sampler2D paint; uniform float gate;\n' +
        source.fragmentShader.replace('#include <color_fragment>', [
          'vec4 layer=texture2D(paint,vUv);',
          'for(int j=0;j<4;j++){',
          '  if(layer.r<gate){layer.rgb*=.75;}',
          '  else{layer.rgb*=.5;}',
          '}',
          'if(layer.a<gate)discard;',
          'diffuseColor=layer;'
        ].join('\n'));
    };
    return lit;
  };
  for (const [mode,useCompact,compact] of [['handheld',true,true],['stock',true,false],['handheld',false,false]]) {
    const renderer = host(mode,useCompact);
    const material = renderer.library.fromMaterial(create());
    assert.ok(material.isMeshPhysicalNodeMaterial && material.colorNode && material.maskNode);
    assert.equal(materialStats(renderer).patches,1);
    const seen = new Set();
    let choices = 0, variables = 0;
    function visit(node) {
      if (!node || seen.has(node)) return;
      seen.add(node);
      if (node.type === 'ConditionalNode') choices++;
      if (node.isVarNode && node.node?.isContextNode && node.node.value?.uniformFlow) variables++;
      for (const child of node.getChildren()) visit(child);
    }
    visit(material.colorNode);
    visit(material.maskNode);
    assert.ok(choices >= 5);
    assert.equal(variables, compact ? choices : 0);
  }
  delete globalThis.__boot;
});
