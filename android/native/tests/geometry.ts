// Exercise the same JSC/native bridge as the catalog, using synthetic data.
import {Box3, BoxGeometry, BufferAttribute, BufferGeometry, Matrix4, Mesh, PlaneGeometry, Raycaster, Vector3} from 'three';
import {geometryKernels,geometryStats} from '../../runtime/geometry.ts';

function check(value:unknown,message:string):asserts value {
  if (!value) throw Error(message);
}
const native=(globalThis as any).__native.mesh;
const api=geometryKernels(native);
check(api,'geometry bridge');
check(!geometryKernels({}),'older library');

const geo=new PlaneGeometry(8,9,22,21);
const positions=geo.attributes.position as BufferAttribute;
const indices=geo.index!;
for (let i=0;i<positions.count;i++) positions.setZ(i,Math.sin(i)*.5);
geo.computeBoundingSphere();
const sphere=geo.boundingSphere!;
for (let i=0;i<6;i++) {
  positions.array[i*3]=8.23456789-i*3;
  check(api.bounds(geo),'packed bounds');
  const actual=[...sphere.center.toArray(),sphere.radius];
  geo.computeBoundingSphere();
  check(sphere===geo.boundingSphere && [...sphere.center.toArray(),sphere.radius].every((v,j)=>Object.is(v,actual[j])),
    'bounds identity or component mismatch');
}
const z=new BufferGeometry().setAttribute('position',new BufferAttribute(new Float32Array([-0,0,0,-0,-0,0]),3));
z.computeBoundingSphere();
check(api.bounds(z)&&Object.is(z.boundingSphere!.center.x,-0)&&Object.is(z.boundingSphere!.center.y,0),'signed zero');
geo.morphAttributes.position=[positions];
check(!api.bounds(geo),'morph');
delete geo.morphAttributes.position;

const m=new Matrix4().makeRotationY(-.79).multiply(new Matrix4().makeScale(-1.2,2.1,0.8)).setPosition(3,4,5);
for (const ids of [indices,new BufferAttribute(Uint32Array.from(indices.array),1)]) {
  for (const radius of [0,.18,2,17]) {
    const v=new Vector3();
    const box=new Box3().setFromCenterAndSize(v.fromBufferAttribute(positions,6).applyMatrix4(m),
      new Vector3(radius,radius,radius));
    const actual=api.endpoints(positions,ids,m,box);
    const expected=[];
    for (let i=0;i<ids.count;i+=3) {
      if (i===ids.count-3||[0,1,2].some(j=>box.containsPoint(v.fromBufferAttribute(positions,ids.getX(i+j)).applyMatrix4(m)))) {
        expected.push(i);
      }
    }
    check(actual instanceof Uint32Array && actual.join()===expected.join(),'edge candidate order');
    positions.setZ(6,-positions.getZ(6));
  }
}
const box=new Box3(new Vector3(-3,-2,-1),new Vector3(1,2,3));
indices.setX(2,65535);
check(!api.endpoints(positions,indices,m,box),'out-of-range index');
indices.setX(2,0);
indices.getX=indices.getX.bind(indices);
check(!api.endpoints(positions,indices,m,box),'custom index accessor');
positions.getZ=positions.getZ.bind(positions);
check(!api.bounds(geo),'custom position accessor');
check(!native.sphere(new Float32Array(4))&&!native.sphere(new Float32Array([0,NaN,0])),'invalid bounds');
check(!native.endpointFaces(positions.array,indices.array,new Float64Array(21)),'short box');

// Keep every real intersection, plus the last ray and scratch endpoint
// updates. A long, rotated box has a deliberately loose world-space box.
const field=new PlaneGeometry(12,12,25,25);
const point=field.attributes.position;
const index=field.index!;
const target=new Mesh(new BoxGeometry(.25,8,.6));
target.rotation.z=.78;
target.updateMatrixWorld();
target.geometry.computeBoundingSphere();
target.geometry.computeBoundingBox();
const worldBox=new Box3().setFromObject(target).expandByScalar(.002);
const ray=new Raycaster();
const world=new Matrix4();
const choose=()=>api!.endpoints(point,index,world,worldBox,[target],ray,Mesh.prototype.raycast);
const wide=api.endpoints(point,index,world,worldBox);
const narrow=choose();
check(narrow.length<wide.length/2,'oriented guard did not narrow');
const replay=new Set<number>(narrow);
let last=-1,confirmed=0;
for (let i=0;i<index.count;i+=3) {
  for (const k of [i,i+1]) {
    const a=new Vector3().fromBufferAttribute(point,index.getX(k));
    const b=new Vector3().fromBufferAttribute(point,index.getX(k+1));
    if (!worldBox.containsPoint(a)&&!worldBox.containsPoint(b)) continue;
    last=i;
    ray.far=b.distanceTo(a);
    ray.set(a,b.sub(a).divideScalar(ray.far));
    if (ray.intersectObjects([target],false).length) {
      confirmed++;
      check(replay.has(i),'oriented box removed a hit');
    }
  }
}
check(confirmed>0&&replay.has(last)&&narrow[narrow.length-1]===index.count-3,'missing final scratch state');
check(geometryStats()?.probes===1,'indexed endpoint query was bypassed');
target.raycast=target.raycast.bind(target);
check(choose().join()===wide.join(),'custom raycast');
delete (target as any).raycast;
target.geometry.boundingBox!.makeEmpty();
check(choose().join()===wide.join(),'stale local box');
target.geometry.computeBoundingBox();
ray.near=.01;
check(choose().join()===wide.join(),'changed ray range');
ray.near=0;
target.scale.y=0;
target.updateMatrixWorld();
check(choose().join()===wide.join(),'singular target');

// Sparse segment tests against a reflected, moving target. Include a
// final zero-length edge after a miss to check both guest scratch writes.
const mesh=new PlaneGeometry(2,2,10,10);
const deltas=new Float32Array(mesh.attributes.position.count*3);
for (let i=2;i<deltas.length;i+=3) deltas[i]=.75;
mesh.morphTargetsRelative=true;
mesh.morphAttributes.position=[new BufferAttribute(deltas,3)];
const moving=new Mesh(mesh);
moving.scale.x=-1;
moving.updateMatrixWorld();
const lineCoords:number[]=[],pairs:number[][]=[];
for (let i=0;i<42;i++) {
  const x=i%2?i/21-1:10;
  lineCoords.push(x,0,.5,x,0,-1);
  pairs.push([2*i,2*i+1]);
}
pairs.push([0,1],[0,0]);
const samples=new Mesh(new BufferGeometry().setAttribute('position',new BufferAttribute(new Float32Array(lineCoords),3)));
const cast=()=>api!.segments!(pairs,samples,[moving],ray,Mesh.prototype.raycast);
const exact=()=>{
  const out=cast();
  check(out!==pairs && out.length<pairs.length && out.at(-2)===pairs.at(-2) && out.at(-1)===pairs.at(-1),
    'segment traversal or scratch order');
  let hits=0;
  for (const pair of pairs) {
    const a=new Vector3().fromArray(lineCoords,3*pair[0]),b=new Vector3().fromArray(lineCoords,3*pair[1]);
    ray.far=b.distanceTo(a);
    if (!ray.far) continue;
    ray.set(a,b.sub(a).divideScalar(ray.far));
    if (ray.intersectObject(moving,false).length) {
      check(out.includes(pair),'segment removed a hit');
      hits++;
    }
  }
  return hits;
};
check(exact()>0,'expected static contact');
const coords=pairs.slice(0,-1).map(pair=>pair.map(i=>lineCoords.slice(i*3,i*3+3)));
const direct=(list:number[][][],targets:Mesh[]=[moving])=>
  api!.segments!(list,samples,targets,ray,Mesh.prototype.raycast,true);
const hits=direct(coords);
check(hits!==coords && hits.length<coords.length && hits.at(-1)===coords.at(-1),'coordinate filter');
const degenerate=[...coords,[coords[0][0],coords[0][0]]];
check(direct(degenerate)===degenerate,'zero-length segment must replay the direct source loop');
moving.morphTargetInfluences![0]=1;
check(exact()===0 && cast().length===2,'missed morph');
const shared=new Mesh(mesh);
shared.morphTargetInfluences![0]=.25;
check(direct(coords,[moving,shared])===coords,'different poses in one packet');
const builds=native.stats().builds;
const contacts=direct(coords,[shared]);
check(contacts.length>1 && native.stats().builds===builds,'moving segment query rebuilt its tree');
deltas.fill(0); // No version bump. A stale snapshot would still discard all real contacts.
check(exact()>0,'unversioned morph');
moving.raycast=moving.raycast.bind(moving);
check(cast()===pairs,'custom segment callback');
delete (moving as any).raycast;
moving.scale.y=0;
moving.updateMatrixWorld();
check(cast()===pairs,'singular segment target');
check(!native.probeSegments(new Float64Array(6),new Float64Array(17)),'stale handle');
api.dispose!();
check(native.stats().active===0,'probe snapshot leak');

function rotation(length:number,integer:boolean,scale:number,decoded=false) {
  const count=length*3;
  const src=Float32Array.from({length:count},(_,i)=>Math.cos(i)*.07);
  const normal=decoded?Float32Array.from(src,(_,i)=>Math.sin(i*.7)):
    Int16Array.from({length:4*length},(_,i)=>i%3?i*7919-47:-32768);
  const origin=Float32Array.from(src,v=>v+.214);
  const axis=decoded?Float32Array.from(src,(_,i)=>Math.cos(i*.8)):
    Int16Array.from(normal,(_,i)=>i%3?i*8191:32767);
  const weights=integer?new Uint16Array(2*length):new Float32Array(length);
  for (let i=0;i<weights.length;++i) weights[i]=i%4?integer?i*137:Math.sin(i):0;
  const out=new Float32Array(count+9).subarray(2,count+2);
  const Normal=decoded?Float32Array:Int16Array;
  const outN=new Normal(normal.length+4).fill(-19).subarray(1,normal.length+1);
  const expected=out.slice(),expectedN=outN.slice();
  for (let i=0;i<weights.length;i++) {
    const theta=scale*weights[i],cos=Math.cos(theta),sin=Math.sin(theta);
    const k=3*i,dir=new Vector3().fromArray(axis,k);
    for (const vector of [false,true]) {
      const target=vector?expectedN:expected;
      const v=new Vector3().fromArray(vector?normal:src,k);
      if (!theta) {
        v.toArray(target,k);
        continue;
      }
      const pivot=vector?null:new Vector3().fromArray(origin,k);
      if (pivot) v.sub(pivot);
      const cross=new Vector3().crossVectors(dir,v).multiplyScalar(sin);
      const axial=dir.clone().multiplyScalar(dir.dot(v)).multiplyScalar(1-cos);
      v.multiplyScalar(cos);
      if (pivot) v.add(pivot);
      v.add(cross).add(axial).toArray(target,k);
    }
  }
  check(api!.rotate(out,outN,src,normal,origin,axis,weights,scale),'valid rotation rejected');
  check(out.every((v,i)=>Object.is(v,expected[i]))&&outN.every((v,i)=>Object.is(v,expectedN[i])),'rotation mismatch');
  check(!api!.rotate(src,outN,src,normal,origin,axis,weights,scale),'overlap');
  check(!api!.rotate(out,outN,src,normal,origin,axis,weights.subarray(1),scale),'wrong count');
  const invalid=new Float64Array(length*2).fill(1);
  invalid[invalid.length-1]=NaN;
  check(!native.rotateTriples(out,outN,src,normal,origin,axis,invalid),'invalid trig');
  check(out.every((v,i)=>Object.is(v,expected[i]))&&outN.every((v,i)=>Object.is(v,expectedN[i])),'partial write');
}
for (const n of [23,24,25,113]) for (const integer of [false,true]) {
  for (const factor of [0,.35,-.723]) {
    rotation(n,integer,factor);
    if(!integer) rotation(n,false,factor,true);
  }
}
