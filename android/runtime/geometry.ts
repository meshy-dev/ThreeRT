import {cachedBounds} from './bounds.ts';

type Stats={samples:number,kept:number,probes:number,batches:number,batchedRays:number,replays:number,oriented:number,rotations:number,bounds:number,edges:number,faces:number,retained:number,fallbacks:number};
let stats:Stats|undefined;
export const geometryStats=()=>stats;

// Generic JSC/native geometry & BVH query bridge for Three.js Raycaster and bounds.
export function installQueries(native:any,original:Function,onHits:(n:number)=>void) {
  const kernels=geometryKernels(native);
  if (!kernels) return;
  const host=globalThis as any;
  host.__threeRTGeometry={...kernels,bounds:cachedBounds(kernels.bounds,host.__native?.raster?.snapshot)};
  const batch=native.batchCount ? segmentBatch(native,original,onHits) : null;
  if (batch) host.__threeRTCount=batch.begin;
  return {batch,stats:geometryStats};
}

function plain(object:any,name:string) {
  if (!object || Object.hasOwn(object,name)) return false;
  let proto=Object.getPrototypeOf(object);
  while (proto && !Object.hasOwn(proto,name)) proto=Object.getPrototypeOf(proto);
  return proto && typeof proto[name]==='function' && !Object.getPrototypeOf(proto)?.[name];
}

function packed(position:any) {
  return position?.isBufferAttribute && !position.isInterleavedBufferAttribute && !position.normalized &&
    position.itemSize===3 && position.array instanceof Float32Array &&
    position.count*3===position.array.length && position.count>0 &&
    plain(position,'getX') && plain(position,'getY') && plain(position,'getZ');
}

function inverseTransform(matrix:any) {
  if (!matrix?.isMatrix4 || !plain(matrix,'invert')) return;
  const m=matrix.elements;
  if (m.length!==16 || m[3]!==0 || m[7]!==0 || m[11]!==0 || m[15]!==1) return;
  const inverse=matrix.clone().invert().elements;
  if (Math.abs(inverse[15]-1)>1e-10) return;
  const stretch=(m:number[])=>Math.max(...[0,1,2,4,5,6,8,9,10].map(i=>Math.abs(m[i])));
  if (!(stretch(m)*stretch(inverse)<1e4)) return;
  return inverse;
}

function targetBounds(targets:any,caster:any,raycast:any,config:Float64Array) {
  const obj=targets?.length===1 ? targets[0] : null;
  const geo=obj?.geometry, matrix=obj?.matrixWorld, box=geo?.boundingBox;
  if (!obj?.isMesh || obj.isInstancedMesh || obj.isSkinnedMesh || obj.isBatchedMesh ||
      !geo?.isBufferGeometry || geo.morphAttributes?.position?.length || geo.boundsTree ||
      !geo.boundingSphere || !box?.isBox3 || !matrix?.isMatrix4 || !plain(matrix,'invert') ||
      typeof raycast!=='function' || obj.raycast!==raycast || !plain(obj,'_computeIntersections') ||
      !plain(obj,'getVertexPosition') || !plain(obj.layers,'test') || !plain(caster,'intersectObjects') || !plain(caster,'set') || caster.near!==0) return false;
  const position=geo.attributes?.position;
  if (!position || position.count>256 || !plain(position,'getX') ||
      !plain(position,'getY') || !plain(position,'getZ') || !plain(box,'containsPoint')) return false;
  const vertex=box.min.clone();
  for (let i=0;i<position.count;++i) {
    if (!box.containsPoint(vertex.fromBufferAttribute(position,i))) return false;
  }
  const inverse=inverseTransform(matrix);
  if (!inverse) return false;
  config.set(inverse);
  config[16]=box.min.x;config[17]=box.min.y;config[18]=box.min.z;
  config[19]=box.max.x;config[20]=box.max.y;config[21]=box.max.z;
  return true;
}

export function geometryKernels(native:any) {
  if (!native?.sphere || !native?.endpointFaces) return;
  const config=new Float64Array(22),target=new Float64Array(22);
  let scratch=new Float64Array(0);
  const counts:Stats={samples:0,kept:0,probes:0,batches:0,batchedRays:0,replays:numberZero(),oriented:0,rotations:0,bounds:0,edges:0,faces:0,retained:0,fallbacks:0};
  function numberZero(){return 0;}
  stats=counts;
  const probes=native.probeFaces && native.probeSegments && native.matches && native.build && native.release
    ? indexedProbes(native,counts) : undefined;
  function fallback(){counts.fallbacks++;return null;}
  return {
    segments:probes?.segments,
    dispose:probes?.dispose,
    rotate(dst:any,dstNormal:any,src:any,normal:any,pivots:any,axes:any,weights:any,scale:number) {
      if (!native.rotateTriples || !(dst instanceof Float32Array) || !(src instanceof Float32Array) ||
          !(pivots instanceof Float32Array) || !Number.isFinite(scale)) return fallback();
      const count=src.length/3;
      const decoded=normal instanceof Float32Array && dstNormal instanceof Float32Array &&
        axes instanceof Float32Array && weights instanceof Float32Array &&
        normal.length===count*3 && weights.length===count;
      const packed=normal instanceof Int16Array && dstNormal instanceof Int16Array &&
        axes instanceof Int16Array && (weights instanceof Float32Array || weights instanceof Uint16Array) &&
        normal.length===count*4 && (weights.length===count || weights.length===count*2);
      if (!decoded && !packed) return fallback();
      if (!Number.isInteger(count) || count<1 || count>65536 || dst.length!==src.length ||
          src.length!==pivots.length || axes.length!==normal.length ||
          dstNormal.length!==normal.length ||
          dst.buffer===dstNormal.buffer) return fallback();
      for (const v of [src,normal,pivots,axes,weights]) {
        if (v.buffer===dst.buffer || v.buffer===dstNormal.buffer) return fallback();
      }
      const length=weights.length*2;
      if (scratch.length<length) scratch=new Float64Array(length);
      let moving=false;
      for(let i=0;i<weights.length;++i) {
        const angle=weights[i]*scale;
        if (angle===0) {
          scratch[2*i]=0;
          scratch[2*i+1]=0;
        } else {
          scratch[2*i]=Math.cos(angle);
          scratch[2*i+1]=Math.sin(angle);
          moving=true;
        }
      }
      if (moving) {
        if (!native.rotateTriples(dst,dstNormal,src,normal,pivots,axes,scratch.subarray(0,length))) return fallback();
      } else {
        dst.set(src);
        dstNormal.set(normal.subarray(0,weights.length*3));
      }
      counts.rotations++;
      return true;
    },
    bounds(geometry:any) {
      const position=geometry?.attributes?.position;
      const sphere=geometry?.boundingSphere;
      if (!sphere?.isSphere || !sphere.center?.isVector3 || !packed(position) ||
          !plain(geometry,'computeBoundingSphere') || !plain(sphere.center,'set') ||
          geometry.morphAttributes?.position?.length) return fallback();
      const result=native.sphere(position.array);
      if (!result) return fallback();
      sphere.center.set(result[0],result[1],result[2]);
      sphere.radius=result[3];
      counts.bounds++;
      return true;
    },
    endpoints(position:any,index:any,matrix:any,box:any,targets?:any,caster?:any,raycast?:any) {
      if (!packed(position) || !index?.isBufferAttribute || index.isInterleavedBufferAttribute ||
          index.normalized || index.itemSize!==1 || index.count!==index.array?.length ||
          !(index.array instanceof Uint16Array || index.array instanceof Uint32Array) || !plain(index,'getX') ||
          !matrix?.isMatrix4 || matrix.elements?.length!==16 || !box?.isBox3 || !plain(box,'containsPoint')) {
        return fallback();
      }
      const {min,max}=box;
      config.set(matrix.elements);
      config[16]=min.x; config[17]=min.y; config[18]=min.z;
      config[19]=max.x; config[20]=max.y; config[21]=max.z;
      const oriented=targetBounds(targets,caster,raycast,target);
      const result=oriented
        ? probes?.faces(position,index,config,target,targets[0]) ?? native.endpointFaces(position.array,index.array,config,target)
        : native.endpointFaces(position.array,index.array,config);
      if (!result) return fallback();
      if (oriented) counts.oriented++;
      counts.edges++;
      counts.faces+=index.count/3;
      counts.retained+=result.length;
      return result;
    }
  };
}

export function segmentBatch(native:any,original:Function,onHits:(n:number)=>void) {
  const slots:any[]=[];
  let active:any=null, owner:any;
  let used=0,busy=false;
  const info=stats!;
  function begin(targets:any[],caster:any,registered:any) {
    if (active || busy || !native.batchCount || typeof registered!=='function' || !Array.isArray(targets) ||
        !targets.length || targets.length>8 || !plain(caster,'intersectObjects') || !plain(caster,'set') ||
        !plain(caster.ray,'intersectTriangle') || !plain(caster.ray.origin,'distanceTo')) return;
    for(const mesh of targets) {
      const geo=mesh?.geometry;
      if(!mesh?.isMesh || mesh.raycast!==registered || mesh.isSkinnedMesh || mesh.isBatchedMesh ||
          mesh.isInstancedMesh || !plain(mesh,'_computeIntersections') || !plain(mesh.layers,'test') ||
          mesh.material?.side!==2 || geo?.boundsTree || geo?.morphAttributes?.position?.length ||
          !geo?.boundingSphere || !packed(geo.attributes?.position) ||
          !plain(mesh,'getVertexPosition') || !(geo.index?.array instanceof Uint16Array) ||
          !plain(geo.index,'getX')) return;
      for (const attr of [geo.attributes.uv,geo.attributes.uv1,geo.attributes.normal]) {
        if (attr && (!plain(attr,'getX') || !plain(attr,'getY') || !plain(attr,'getZ'))) return;
      }
    }
    active=targets;
    owner=caster;
    used=0;
    info.batches++;
    return finish;
  }
  function add(obj:any,caster:any,ray:any,entry:any) {
    if(caster!==owner || active.indexOf(obj)<0)return false;
    let i=0;
    while(i<used&&slots[i].object!==obj)++i;
    const slot=slots[i]??={data:new Float64Array(16+32*11)};
    const a=slot.data;
    if(i===used) {
      used++;
      slot.id=entry.id;
      slot.object=obj;
      slot.end=16;
      a.set(obj.matrixWorld.elements);
    }
    const k=slot.end;
    if(slot.id!==entry.id || k===a.length)return false;
    const o=ray.origin,d=ray.direction,x=caster.ray.origin;
    a[k]=o.x;a[k+1]=o.y;a[k+2]=o.z;
    a[k+3]=d.x;a[k+4]=d.y;a[k+5]=d.z;
    a[k+6]=x.x;a[k+7]=x.y;a[k+8]=x.z;
    a[k+9]=caster.near;a[k+10]=caster.far;
    slot.end+=11;
    info.batchedRays++;
    return true;
  }
  function finish() {
    if (!active) return 0;
    busy=true;
    const caster=owner;
    active=owner=null;
    let total=0;
    try {
      for(let i=0;i<used;++i){
        const {id,object,end,data}=slots[i],geo=object.geometry;
        const result=native.batchCount(id,geo.attributes.position.array,geo.index.array,data.subarray(0,end));
        if(result!=null){total+=result;continue;}
        info.replays++;
        const temp={ray:caster.ray.clone(),near:0,far:0},local=caster.ray.clone(),hits:any[]=[];
        for(let k=16;k<end;k+=11) {
          local.origin.fromArray(data,k); local.direction.fromArray(data,k+3);
          temp.ray.origin.fromArray(data,k+6); temp.near=data[k+9];temp.far=data[k+10];
          original.call(object,temp,hits,local);
        }
        total+=hits.length;
      }
    } finally {
      for(let i=0;i<used;i++)slots[i].object=null;
      busy=false;
    }
    onHits(total);
    return total;
  }
  return {begin,add,get active(){return active!==null;}};
}

function indexedProbes(native:any,counts:Stats) {
  const slots=new WeakMap<object,any>();
  const limit=16;
  const ring:number[]=[];
  const matrices=new Float64Array(17*limit);
  let cursor=0,packet=0;
  let rays=new Float64Array(0);

  function tree(p:any,idx:any,object?:any) {
    if (!p || p.itemSize!==3 || p.isFloat16BufferAttribute ||
        !(p.isBufferAttribute||p.isInterleavedBufferAttribute) ||
        !plain(p,'getX') || !plain(p,'getY') || !plain(p,'getZ') ||
        !idx?.isBufferAttribute || idx.normalized || idx.itemSize!==1 || !plain(idx,'getX') ||
        !(idx.array instanceof Uint16Array || idx.array instanceof Uint32Array)) return 0;
    const stride=p.isInterleavedBufferAttribute?p.data.stride:3;
    const offset=p.isInterleavedBufferAttribute?p.offset:0;
    const raw=p.array;
    if (!(raw instanceof Float32Array || raw instanceof Uint16Array || raw instanceof Int16Array) ||
        !Number.isInteger(stride) || !Number.isInteger(offset) || offset<0 || offset+3>stride || stride>256 ||
        p.count*stride!==raw.length || idx.count!==idx.array.length) return 0;
    const geo=object?.geometry;
    const morphs=geo?.morphAttributes?.position;
    let pose:any,weight=0,relative=0;
    if (morphs?.length) {
      const weights=object.morphTargetInfluences;
      if (morphs.length!==1 || !Number.isFinite(weights?.[0])) return 0;
      weight=weights[0];
      if (weight!==0) {
        if (geo.boundsTree || !packed(morphs[0]) || morphs[0].count!==p.count) return 0;
        pose=morphs[0].array;
        relative=geo.morphTargetsRelative?1:0;
      }
    }
    const old=slots.get(p);
    if (old?.id && old.id===ring[old.at]) {
      if (old.pose===pose && pose && old.weight!==weight && old.relative===relative) {
        if (old.packet===packet) return 0;
        if (native.pose?.(old.id,weight)) old.weight=weight;
      }
      old.packet=packet;
      if (old.indices===idx.array && old.pose===pose && old.weight===weight && old.relative===relative &&
          old.raw===raw && old.stride===stride && old.offset===offset && old.norm===p.normalized &&
          native.matches(old.id,raw,idx.array,pose??null)) return old.id;
      native.release(old.id);
      ring[old.at]=0;
    }
    const at=cursor;
    cursor=(cursor+1)%limit;
    if (ring[at]) native.release(ring[at]);
    const id=pose?native.build(raw,idx.array,stride,offset,p.normalized?1:0,pose,weight,relative)
      :native.build(raw,idx.array,stride,offset,p.normalized?1:0);
    ring[at]=id;
    slots.set(p,{id,at,packet,raw,indices:idx.array,stride,offset,norm:p.normalized,pose,weight,relative});
    return id;
  }

  function faces(p:any,index:any,config:Float64Array,target:Float64Array,mesh:any) {
    const src=tree(p,index),dst=tree(mesh.geometry.attributes.position,mesh.geometry.index);
    if (!src || !dst) return null;
    const result=native.probeFaces(src,dst,config,target);
    if (result) counts.probes++;
    return result;
  }

  function segments(pairs:any[],source:any,targets:any[],caster:any,method:Function,direct=false) {
    const p=source?.geometry?.attributes?.position;
    if (!Array.isArray(pairs) || pairs.length<4 || pairs.length>4096 ||
        !Array.isArray(targets) || !targets.length || targets.length>limit ||
        !plain(caster,'intersectObjects') || caster.near!==0 || !plain(caster,'set') ||
        !plain(caster.ray,'intersectTriangle') || typeof method!=='function' ||
        (!direct && (!plain(p,'getX') || !plain(p,'getY') || !plain(p,'getZ'))) ||
        !source?.matrixWorld?.isMatrix4 || !source.position?.isVector3 ||
        !plain(source.position,direct?'fromArray':'fromBufferAttribute') || !plain(source.position,'applyMatrix4')) return pairs;
    ++packet;
    let n=0;
    for (const obj of targets) {
      const geo=obj?.geometry;
      if (!obj?.isMesh || obj.isSkinnedMesh || obj.isInstancedMesh || obj.isBatchedMesh ||
          obj.raycast!==method || !geo?.isBufferGeometry || !plain(obj,'getVertexPosition') ||
          !plain(obj,'_computeIntersections') || !plain(obj.layers,'test') ||
          geo.boundsTree && (geo.boundsTree.geometry!==geo || Object.hasOwn(geo.boundsTree,'raycastObject3D'))) {
        return pairs;
      }
      const inverse=inverseTransform(obj.matrixWorld);
      if (!inverse) return pairs;
      const id=tree(geo.attributes.position,geo.index,obj);
      if (!id) return pairs;
      matrices[n++]=id;
      matrices.set(inverse,n);
      n+=16;
    }
    if (rays.length<6*pairs.length) rays=new Float64Array(6*pairs.length);
    const v=source.position.clone();
    let k=0;
    for (const pair of pairs) {
      if (!Array.isArray(pair) || pair.length!==2) return pairs;
      for (let j=0;j<2;++j) {
        if (direct) {
          if (!Array.isArray(pair[j]) || pair[j].length!==3) return pairs;
          v.fromArray(pair[j]);
        } else v.fromBufferAttribute(p,pair[j]);
        v.applyMatrix4(source.matrixWorld);
        rays[k++]=v.x;
        rays[k++]=v.y;
        rays[k++]=v.z;
      }
      if (direct) {
        const x=rays[k-6]-v.x,y=rays[k-5]-v.y,z=rays[k-4]-v.z;
        if (Math.sqrt(x*x+y*y+z*z)<1e-7) return pairs;
      }
    }
    const ids=native.probeSegments(rays.subarray(0,k),matrices.subarray(0,n));
    if (!ids) return pairs;
    counts.samples+=pairs.length;
    counts.kept+=ids.length;
    const out=new Array(ids.length);
    for (let i=0;i<ids.length;++i) out[i]=pairs[ids[i]];
    return out;
  }

  function dispose() {
    for (const id of ring) if (id) native.release(id);
    ring.length=cursor=0;
  }
  return {faces,segments,dispose};
}
