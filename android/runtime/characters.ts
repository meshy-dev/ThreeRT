import * as THREE from 'three/webgpu';
import {unpackTriples} from './geometry.ts';

// A character's acceleration structure is rebuilt or refitted every frame, for every one of its triangles. A scanned
// or generated person easily has a few hundred thousand: four of them took a third of a frame on an Adreno 740. Give a
// dense skin a simplified index once, for rays and raster alike, whose error is about a millimetre: well below a
// pixel at the distance a game's camera keeps. Its vertices, bones and picking stay the page's own.
const MINIMUM=6000;
/** Of the character's largest extent: 1.3 mm for a person. */
const ERROR=0.0025;

export function simplifyCharacters(renderer:any){
  const simplify=(globalThis as any).__native?.simplify;
  if(typeof simplify!=='function')return;
  const seen=new WeakSet<object>();
  let frame=0;
  const render=renderer.render;
  renderer.render=function(scene:any,camera:any){
    // People can walk in later, one at a time.
    if(scene.isScene&&(frame<600||frame%30===0))scene.traverse(visit);
    frame++;
    return render.call(this,scene,camera);
  };
  function visit(mesh:any){
    if(!mesh.isSkinnedMesh||seen.has(mesh.geometry))return;
    const g:THREE.BufferGeometry=mesh.geometry;
    seen.add(g);
    const {position,normal,uv,skinIndex,skinWeight}=g.attributes as any;
    const count=g.index?.count??0;
    if(!position||!normal||!skinIndex||!skinWeight||count<MINIMUM*3||Array.isArray(mesh.material)||g.groups.length||
       g.morphAttributes.position?.length||g.index!.usage!==THREE.StaticDrawUsage||g.drawRange.start||g.drawRange.count<count)return;
    const start=performance.now(), n=position.count, width=3+(uv?2:0)+8;
    const points=unpackTriples(position)??Float32Array.from({length:n*3},(_,i)=>position.getComponent(i/3|0,i%3));
    const data=new Float32Array(n*width);
    for(let i=0,k=0;i<n;i++){
      data[k++]=normal.getX(i);data[k++]=normal.getY(i);data[k++]=normal.getZ(i);
      if(uv){data[k++]=uv.getX(i);data[k++]=uv.getY(i);}
      // Weights gathered into eight buckets, so that a change of bone counts too.
      for(let j=0;j<4;j++)data[k+(skinIndex.getComponent(i,j)&7)]+=skinWeight.getComponent(i,j);
      k+=8;
    }
    const weights=new Float32Array([.004,.004,.004,...(uv?[.05,.05]:[]),...Array(8).fill(.01)]);
    const out=new Uint32Array(count);
    // Borders stay where they are (17: LockBorder | Regularize), so separate parts keep meeting.
    const level=simplify(points,g.index!.array,data,weights,Math.floor(count/3*.08)*3,ERROR,17,out);
    if(!level||level.count>count*.85)return;
    g.setIndex(new THREE.BufferAttribute(n<65535?new Uint16Array(out.subarray(0,level.count)):out.slice(0,level.count),1));
    console.log(`${mesh.name||'Character'}: ${count/3} triangles, now ${level.count/3} (${Math.round(performance.now()-start)} ms)`);
  }
}
