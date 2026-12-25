import assert from "node:assert/strict";
import test from "node:test";
import { planRayGrid } from "../src/hybrid/settings/options.ts";
import * as T from "three/webgpu";
import { uniform, vec3 } from "three/tsl";
import { NormalMaterials } from "../src/hybrid/raster/prepass.ts";
import { KeepLookup } from "../src/hybrid/raster/overrides.ts";
import { PaneReflections } from "../src/hybrid/raster/panes.ts";
import { SkyTint } from "../src/hybrid/raster/sky-tint.ts";
import type { Builder } from "../src/three-compat.ts";
import { cameraShader } from "./camera-shader.ts";
import { shadersOf } from "./view-program.ts";

test("the rays of the receivers trace panes too and share one material program with them",()=>{
  const base={paths:()=>"// test",motion:true,grid:planRayGrid({rayScale:0.5}),guide:true};
  for(const code of Object.values(shadersOf(base))) assert.ok(!code.includes("thinGuide"));
  const {"receiver rays":rays,"pane filter":filter,...others}=shadersOf({...base,thinReflections:true});
  const main=rays.slice(rays.indexOf("fn indirectLight("));
  assert.equal(main.split("indirect(").length-1,1);
  assert.equal(main.split("textureStore(thinOutput").length-1,1);
  assert.ok(main.includes("paneZ>=z") && main.includes("query = EyeRay("));
  assert.ok(main.includes("query.specular,layer==0u)"));
  assert.ok(filter.includes("fn thinHorizontal(") && filter.includes("fn thinVertical("));
  for(const code of Object.values(others)) assert.ok(!code.includes("thinGuide"));
  const repair=shadersOf({...base,thinReflections:true,coverageRepair:true})["receiver rays"];
  assert.ok(repair.includes("query.specular,layer==0u && !repair)"));
});

test("a pane reflects the rays in place of the sky, with its own BRDF",()=>{
  const panes=new PaneReflections(()=>true), sky=new SkyTint();
  for (const clearcoat of [0,1]) {
    const pane=new T.MeshPhysicalNodeMaterial({transparent:true,opacity:0.4,clearcoat});
    pane.envNode=vec3(0.2,0.3,0.4);
    const code=cameraShader(pane,[new T.AmbientLight()],lights=>new Map([[lights,(b:Builder)=>{
      panes.light(b,true,uniform(1));
      sky.apply(b);
      return new KeepLookup(lights,entries=>entries);
    }]])).split("fn main(")[1]!;
    // Every lobe exchanges what it has gathered once, and only its BRDF reads the result.
    const lobes=["radiance",...(clearcoat?["clearcoatRadiance"]:[])];
    for (const lobe of lobes) {
      const all=(pattern:string)=>[...code.matchAll(new RegExp(pattern,"g"))];
      const gathered=all(`\\b${lobe} = \\( ${lobe} \\+.*`), tinted=all(`\\b${lobe} = mix\\( (nodeVar\\d+), ${lobe}, nodeVar\\d+ \\)`);
      const exchanged=all(`\\b${lobe} = \\( mix\\( ${lobe}, `);
      const shaded=code.search(new RegExp(lobe==="radiance"?"\\bindirectSpecular = \\( indirectSpecular \\+":"\\bclearcoatSpecularIndirect = \\( clearcoatSpecularIndirect \\+"));
      // The color of the sky is for the environment, not for the ambient light beside it.
      assert.deepEqual([gathered.length,tinted.length,exchanged.length],[2,1,1],code);
      const from=code.indexOf(`${tinted[0]![1]} = ${lobe};`), inside=gathered.filter(({index})=>index>from && index<tinted[0]!.index);
      assert.ok(from>0 && inside.length===1 && inside[0]![0].includes("0.2, 0.3, 0.4"),code);
      assert.ok(Math.max(...gathered.concat(tinted).map(({index})=>index))<exchanged[0]!.index && exchanged[0]!.index<shaded,code);
    }
    assert.equal(code.match(/textureLoad\(/g)?.length,4,"one bilinear fetch for all lobes");
  }
  panes.dispose();
});

test("a thin guide writes independent depth and preserves the source alpha blend",()=>{
  const pane=new T.MeshStandardMaterial({transparent:true,depthWrite:false,opacity:0.43,side:T.DoubleSide});
  const geometry=new T.PlaneGeometry();
  const materials=new NormalMaterials(true);
  materials.begin();
  const guide=materials.get(pane,geometry,false);
  assert.ok(guide.depthWrite && guide.depthTest && !guide.transparent);
  assert.ok(pane.transparent && !pane.depthWrite);
  assert.equal(pane.opacity,0.43);
  assert.equal(guide.side,T.DoubleSide);
  materials.end();
  materials.dispose();
  pane.dispose();
  geometry.dispose();
});
