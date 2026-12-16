// Optional r187 optimization for large static anatomy scenes. Operate on the
// renderer's already culled draw list, never on the scene or raycast geometry.
import { BufferAttribute } from "three/src/core/BufferAttribute.js";
import {vertexRanges,type VertexRanges} from "../../../../raster/js/programs.ts";

type Stats = {
  plans: number; groups: number; objects: number; vertices: number; bytes: number; buildMs: number;
  sourceDraws: number; submitted: number; failures: number; lifted: number; message?: string;
};
const stats = new WeakMap<object,Stats>();
export function batchStats(renderer: any) {
  const s = stats.get(renderer);
  return s && {...s,buildMs:Math.round(s.buildMs)};
}

type Surface = {
  material: any; version: number; color: any; normal: any; rough: any;
  sheen: any; clearcoat: any;
  property?: string; context?: any; parent?: any; refs?: Set<any>;
};

function opaque(m: any) {
  return (m?.isMeshPhysicalNodeMaterial || m?.isMeshStandardNodeMaterial || m?.isMeshStandardMaterial) &&
    m.visible && !m.transparent && !m.transmission && m.opacity === 1 && m.depthTest && m.depthWrite &&
    m.blending === 1 && !m.stencilWrite && !m.wireframe && !m.alphaTest && !m.alphaHash &&
    !m.vertexColors && !m.positionNode && !m.vertexNode && !m.fragmentNode && !m.contextNode &&
    !m.map && !m.normalMap && !m.displacementMap && !m.alphaMap && !m.aoMap &&
    !Object.hasOwn(m,"onBeforeCompile") && !Object.hasOwn(m,"onBeforeRender");
}

// Only the audited world-position path is safe to bake. In particular a
// position attribute outside modelWorldMatrix * vec4(position, 1) is local.
// A per-object vec3 can be carried unchanged at all vertices of each mesh.
// Use a batch-local context override, leaving the original material intact.
function describe(m: any, renderer: any): Surface | undefined {
  if (!opaque(m)) return;
  const surface: Surface = {
    material:m,version:m.version,color:m.colorNode,normal:m.normalNode,rough:m.roughnessNode,
    sheen:m.sheenColorNode,clearcoat:m.clearcoatNode,
  };
  for (const k of Object.keys(m)) {
    if (m[k]?.isTexture || (m[k]?.isNode && !["colorNode","normalNode","roughnessNode",
      "sheenColorNode","clearcoatNode"].includes(k))) return;
  }
  const visited = new Set<any>();
  const refs = new Set<any>();
  let attribute: any;
  let uniformOnly = true;
  function supported(node: any): boolean {
    if (!node || visited.has(node)) return true;
    visited.add(node);
    if (!["UniformNode","UniformGroupNode","ConstNode","OperatorNode","MathNode","ConvertNode",
      "SplitNode","JoinNode"].includes(node.type)) uniformOnly = false;
    if (node.type === "OperatorNode" && node.op === "*" && node.aNode?.type === "ModelNode") {
      const b = node.bNode;
      const p = b?.nodes?.[0];
      if (node.aNode.scope !== "worldMatrix" || b.type !== "JoinNode" || b.nodes.length !== 2 ||
          p?.type !== "AttributeNode" || p.getAttributeName() !== "position" ||
          b.nodes[1]?.type !== "ConstNode" || b.nodes[1].value !== 1) return false;
      attribute = p;
      return true;
    }
    if (node.type === "UserDataNode") {
      if (node.userData || node.uniformType !== "vec3" || !node.property || node.properties?.length !== 1 ||
          (surface.property && surface.property !== node.property)) return false;
      refs.add(node);
      surface.property = node.property;
      return true;
    }
    if (!["Node","OperatorNode","SplitNode","MathNode","ConvertNode","VaryingNode","SubBuild",
      "FunctionOverloadingNode","ConstNode","UniformNode","UniformGroupNode","JoinNode","VarNode"].includes(node.type) ||
        (node.updateType === "object" && node.type !== "UniformGroupNode") || !node.getChildren) return false;
    for (const child of node.getChildren()) if (!supported(child)) return false;
    return true;
  }
  if (![surface.color,surface.normal,surface.rough,surface.sheen,surface.clearcoat].every(supported)) return;
  if (!uniformOnly && !attribute) return;
  if (refs.size) {
    const parent = renderer.contextNode;
    if (!parent?.isContextNode || !attribute?.overrideNode) return;
    const vector = new attribute.constructor("threeRTVector","vec3");
    const overrideNodes = new Map(Array.from(refs,n => [n,() => vector]));
    surface.refs=refs;
    surface.context = new parent.constructor(parent,{overrideNodes});
    surface.parent = parent;
  }
  return surface;
}

// The timeline marks every material dirty when the clipping setup changes.
// A pipeline version is not a geometry version. Re-audit the live graph
// and keep the packed buffers only if their inputs remain identical.
function currentSurface(s:Surface, renderer:any) {
  const m=s.material;
  if (!opaque(m) || m.colorNode!==s.color || m.normalNode!==s.normal || m.roughnessNode!==s.rough ||
      m.sheenColorNode!==s.sheen || m.clearcoatNode!==s.clearcoat ||
      (s.parent && s.parent!==renderer.contextNode)) return false;
  if (m.version===s.version) return true;
  const next=describe(m,renderer);
  if (!next || next.property!==s.property || next.refs?.size!==s.refs?.size) return false;
  if (s.refs) for (const node of s.refs) if (!next.refs?.has(node)) return false;
  s.version=m.version;
  return true;
}

function plain(item: any) {
  const {object:o,geometry:g,material:m} = item;
  if (!o?.isMesh || o.type !== "Mesh" || o.isSkinnedMesh || o.isInstancedMesh || o.isBatchedMesh ||
      o.occlusionTest || !o.visible || o.material !== m || o.geometry !== g || !g || item.group ||
      o.customDepthMaterial || o.customDistanceMaterial || Object.hasOwn(o,"onBeforeRender") ||
      Object.hasOwn(o,"onAfterRender") || Object.hasOwn(o,"onBeforeShadow") || Object.hasOwn(o,"onAfterShadow") ||
      g.type !== "BufferGeometry" || g.isInstancedBufferGeometry || g.indirect || g.__threeRTBatch || g.groups.length ||
      g.drawRange.start !== 0 || g.drawRange.count < (g.index?.count ?? Infinity)) return false;
  for (const key in g.attributes) if (key !== "position" && key !== "normal") return false;
  for (const key in g.morphAttributes) if (g.morphAttributes[key]?.length) return false;
  return true;
}

type Part = {
  object: any; geometry: any; index: any; p: any; n: any; iv: number; pv: number; nv: number;
  matrix: number[]; worldVer?: number; x?: number; y?: number; z?: number; batch?: Batch; frame?: number;
  start: number; count: number; ready: boolean;
};
type Batch = {
  spans?:VertexRanges;
  parts: Part[]; mesh: any; surface: Surface; clip: any; groupOrder: number;
  frame: number; count: number; valid: boolean; sent: boolean; retired: boolean; collapsed?: boolean;
  dispose: () => void;
};

// Browser-only workload accounting. A submitted range can include a subset of
// the merged meshes. Count exactly those meshes' original, pre-LOD indices.
const sources = new WeakMap<object,Part[]>();
export function batchSourceIndices(geometry:object,start:number,count:number) {
  const parts = sources.get(geometry);
  if (!parts) throw Error("Unknown batch geometry");
  let cursor=start,total=0;
  const end=start+count;
  for (const part of parts) {
    if (part.start<start) continue;
    if (part.start>=end) break;
    if (part.start!==cursor) throw Error("Unaligned batch range");
    cursor+=part.count;
    total+=part.index.count;
  }
  if (cursor!==end) throw Error("Incomplete batch range");
  return total;
}

const version = (a:any) => a.data?.version ?? a.version;

function staticAttribute(a:any) {
  return a && !a.isInstancedBufferAttribute && !a.isStorageBufferAttribute &&
    !a.data?.isInstancedInterleavedBuffer && (a.data??a).usage === 35044;
}

function flags(a:any,b:any) {
  return a.renderOrder === b.renderOrder && a.layers.mask === b.layers.mask &&
    a.castShadow === b.castShadow && a.receiveShadow === b.receiveShadow &&
    a.frustumCulled === b.frustumCulled;
}

function mismatch(part: Part, item: any, batch: Batch) {
  const o = part.object, g = part.geometry, m = batch.surface.material;
  if (item.object !== o || item.geometry !== g || item.material !== m) return "replaced";
  if (!o.visible || o.material !== m || o.geometry !== g || o.occlusionTest || item.group ||
      g.groups.length || g.drawRange.start !== 0 || g.drawRange.count < part.index.count ||
      Object.hasOwn(o,"onBeforeRender") || Object.hasOwn(o,"onAfterRender")) return "shape";
  if (!flags(o,batch.mesh) || item.groupOrder !== batch.groupOrder) return "flags";
  if (item.clippingContext !== batch.clip) return "clip";
  const attrs = g.attributes;
  if (attrs.position !== part.p || attrs.normal !== part.n || g.index !== part.index ||
      version(part.p) !== part.pv || version(part.n) !== part.nv || version(part.index) !== part.iv) return "attributes";
  const wv = o.__trtWorldVer;
  if (wv === undefined || wv !== part.worldVer) {
    const e = o.matrixWorld.elements, old = part.matrix;
    for (let i=0;i<16;i++) if (e[i] !== old[i]) return "matrix";
    part.worldVer = wv;
  }
  if (batch.surface.property) {
    const v = o.userData[batch.surface.property];
    if (v?.x !== part.x || v?.y !== part.y || v?.z !== part.z) return "vector";
  }
  return "";
}

function merge(renderer:any, items:any[], surface:Surface, stat:Stats): Batch | undefined {
  const first = items[0];
  const parts:Part[] = [];
  const indices:any[] = [];
  let count = 0, vertices = 0;
  for (const {object,geometry:g,material} of items) {
    const {position:p, normal:n} = g.attributes;
    const index = g.index;
    const v = surface.property ? object.userData[surface.property] : null;
    if (surface.property && (!v?.isVector3 || !Number.isFinite(v.x+v.y+v.z))) return;
    const selected = renderer._geometries.getIndex({object,geometry:g,material});
    if (!selected?.array || !selected.count || selected.count % 3 || selected.itemSize !== 1) return;
    indices.push(selected.array);
    parts.push({object,geometry:g,index,p,n,pv:version(p),nv:version(n),iv:version(index),
      start:count,count:selected.count,ready:false,matrix:object.matrixWorld.elements.slice(),
      worldVer:object.__trtWorldVer,x:v?.x,y:v?.y,z:v?.z});
    count += selected.count;
    vertices += p.count;
  }
  const pos = new Float32Array(vertices*3), normal = new Float32Array(vertices*3);
  const vector = surface.property && new Float32Array(vertices*3);
  const index = vertices <= 65535 ? new Uint16Array(count) : new Uint32Array(count);
  let cursor = 0, used = 0;
  for (let j=0;j<parts.length;j++) {
    const {matrix:e,p,n,x,y,z} = parts[j];
    // Cofactor columns give the inverse transpose up to a positive factor.
    // Normalize the result before interpolation, just like the stock shader.
    const ax=e[5]*e[10]-e[6]*e[9], ay=e[6]*e[8]-e[4]*e[10], az=e[4]*e[9]-e[5]*e[8];
    const bx=e[9]*e[2]-e[10]*e[1], by=e[10]*e[0]-e[8]*e[2], bz=e[8]*e[1]-e[9]*e[0];
    const cx=e[1]*e[6]-e[2]*e[5], cy=e[2]*e[4]-e[0]*e[6], cz=e[0]*e[5]-e[1]*e[4];
    const remap = new Uint32Array(p.count);
    const src = indices[j];
    for (let i=0;i<src.length;i++) {
      const s = src[i];
      if (s>=p.count) return;
      if (!remap[s]) {
        const k = used*3;
        const px=p.getX(s), py=p.getY(s), pz=p.getZ(s);
        pos[k]=e[0]*px+e[4]*py+e[8]*pz+e[12];
        pos[k+1]=e[1]*px+e[5]*py+e[9]*pz+e[13];
        pos[k+2]=e[2]*px+e[6]*py+e[10]*pz+e[14];
        const nx=n.getX(s), ny=n.getY(s), nz=n.getZ(s);
        const u=ax*nx+bx*ny+cx*nz, v=ay*nx+by*ny+cy*nz, w=az*nx+bz*ny+cz*nz;
        const scale=1/Math.sqrt(u*u+v*v+w*w);
        if (!Number.isFinite(scale) || !Number.isFinite(pos[k]+pos[k+1]+pos[k+2])) return;
        normal[k]=u*scale; normal[k+1]=v*scale; normal[k+2]=w*scale;
        if (vector) {vector[k]=x!;vector[k+1]=y!;vector[k+2]=z!;}
        remap[s] = ++used;
      }
      index[cursor++] = remap[s]-1;
    }
  }
  const geometry = new first.geometry.constructor();
  geometry.__threeRTBatch = true;
  sources.set(geometry,parts);
  const packed = (values:Float32Array) => new BufferAttribute(values.slice(0,used*3),3);
  geometry.setAttribute("position",packed(pos));
  geometry.setAttribute("normal",packed(normal));
  if (vector) geometry.setAttribute("threeRTVector",packed(vector));
  const packedIndex = used<=65535 && index.BYTES_PER_ELEMENT>2 ? Uint16Array.from(index) : index;
  geometry.setIndex(new BufferAttribute(packedIndex,1));
  geometry.computeBoundingSphere();
  const original = first.object;
  const mesh = new original.constructor(geometry,surface.material);
  mesh.renderOrder = original.renderOrder;
  mesh.layers.mask = original.layers.mask;
  mesh.castShadow = original.castShadow;
  mesh.receiveShadow = original.receiveShadow;
  mesh.frustumCulled = original.frustumCulled;
  const batch:Batch = {
    mesh,parts,surface,groupOrder:first.groupOrder,clip:first.clippingContext,
    frame:-1,count:0,valid:false,sent:false,retired:false,collapsed:false,dispose:()=>{
      if (batch.retired) return;
      batch.retired = true;
      batch.collapsed = false;
      if (mesh.__trtBatch === batch) mesh.__trtBatch = undefined;
      geometry.dispose();
      for (const part of parts) {
        if (part.object.__trtPart === part) part.object.__trtPart = undefined;
        part.geometry.removeEventListener("dispose",batch.dispose);
      }
      surface.material.removeEventListener("dispose",batch.dispose);
    },
  };
  mesh.__trtBatch = batch;
  for (const part of parts) {
    part.batch = batch;
    part.geometry.addEventListener("dispose",batch.dispose);
  }
  surface.material.addEventListener("dispose",batch.dispose);
  stat.objects += parts.length;
  stat.groups++;
  stat.vertices += used;
  stat.bytes += used*(vector ? 36 : 24)+packedIndex.byteLength;
  if (vector) stat.lifted += parts.length;
  return batch;
}

export function installBatches(renderer:any,boot:any) {
  if (!["high","ultra","mobile","rapid"].includes(boot.preset) ||
      typeof renderer._renderObjects !== "function" || stats.has(renderer)) return;
  const stat:Stats={plans:0,groups:0,objects:0,vertices:0,bytes:0,buildMs:0,
    sourceDraws:0,submitted:0,failures:0,lifted:0};
  stats.set(renderer,stat);
  const parts = new WeakMap<object,Part>();
  const groups:Batch[] = [];
  const original = renderer._renderObjects;
  // r187 compileAsync first queues render items, then builds each pipeline
  // later. Re-enter the same context at each deferred build (and re-entry
  // after yielding) so object-specific vectors use the identical attribute.
  const contexts = new WeakMap<object,any>();
  const resume = new WeakMap<object,any>();
  const beginCompile = renderer._beginPreCompile, endCompile = renderer._finishPreCompile;
  if (beginCompile && endCompile) {
    renderer._beginPreCompile = function(state:any) {
      const result = beginCompile.call(this,state);
      const context = contexts.get(state.item?.object);
      if (context) {
        resume.set(state,this.contextNode);
        this.contextNode=context;
      }
      return result;
    };
    renderer._finishPreCompile = function() {
      const state=this._precompilationState;
      if (resume.has(state)) {
        this.contextNode=resume.get(state);
        resume.delete(state);
      }
      return endCompile.call(this);
    };
  }
  let frame = 0, peak = 0, busy = false, disabled = false, reports = 0;
  const report = () => {
    if (boot.diagnostic) (globalThis as any).__androidPost?.(JSON.stringify({type:"diagnostic",batches:batchStats(renderer)}));
  };
  const fail = (err:unknown) => {
    stat.failures++; stat.message = String(err).slice(0,100); disabled = true;
    report();
  };
  function plan(list:any[]) {
    const begin = performance.now();
    const members = new Map<any,any[][]>();
    const surfaces = new Map<any,Surface|undefined>();
    const seen = new Set<any>();
    for (const item of list) {
      const {object:o,geometry:g,material:m} = item;
      if (!plain(item) || o.__trtPart || parts.has(o) || seen.has(o)) continue;
      seen.add(o);
      const p = g.attributes.position, n = g.attributes.normal;
      if (!staticAttribute(g.index) || !staticAttribute(p) || !staticAttribute(n) ||
          p.itemSize !== 3 || n.itemSize !== 3 || p.count !== n.count ||
          p.count > 32000 || !(o.matrixWorld.determinant()>0) ||
          !Object.hasOwn(o.constructor.prototype,"raycast") || !Object.hasOwn(g.constructor.prototype,"setAttribute")) continue;
      if (!surfaces.has(m)) surfaces.set(m,describe(m,renderer));
      const surface = surfaces.get(m);
      if (!surface) continue;
      let buckets = members.get(m);
      if (!buckets) members.set(m,buckets=[]);
      let bucket = buckets.find(([previous]) => flags(previous.object,o) &&
        previous.groupOrder === item.groupOrder && previous.clippingContext === item.clippingContext);
      if (!bucket) buckets.push(bucket=[]);
      bucket.push(item);
    }
    for (const [m,buckets] of members) for (const items of buckets) {
      if (items.length < 4) continue;
      const surface = surfaces.get(m)!;
      function add(slice:any[]) {
        if (slice.length<3) return;
        const group = merge(renderer,slice,surface,stat);
        if (!group) {
          const mid = slice.length>>1;
          add(slice.slice(0,mid));
          add(slice.slice(mid));
          return;
        }
        groups.push(group);
        if (surface.context) contexts.set(group.mesh,surface.context);
        for (const part of group.parts) {
          part.object.__trtPart = part;
          parts.set(part.object,part);
        }
      }
      for (let i=0;i<items.length;i+=64) add(items.slice(i,i+64));
    }
    stat.plans++;
    stat.buildMs += performance.now()-begin;
  }

  renderer.__trtPrepareProject = function(scene:any,camera:any,rootOrder:number,rootClip:any) {
    if (disabled || busy || !groups.length || !scene?.isScene || scene.overrideMaterial ||
        this._compilationPromises || this._currentRenderBundle || this.getRenderObjectFunction?.() ||
        !this._geometries?.getIndex || !this._currentRenderObjectFunction) {
      for (let i=0;i<groups.length;i++) groups[i].collapsed=false;
      return false;
    }
    const camMask = camera?.layers?.mask ?? -1;
    let anyCollapsed = false;
    for (let gi=0;gi<groups.length;gi++) {
      const group = groups[gi];
      if (group.retired || !currentSurface(group.surface,this)) {
        group.collapsed = false;
        continue;
      }
      const m = group.surface.material, prop = group.surface.property, mesh = group.mesh;
      const gp = group.parts;
      let ok = true, lastParent:any = null, parentOk = false;
      for (let pi=0,pn=gp.length;pi<pn;pi++) {
        const part = gp[pi], o = part.object, g = part.geometry;
        if (o.visible === false || o.children.length !== 0 || (o.layers.mask & camMask) === 0 ||
            o.material !== m || o.geometry !== g || o.occlusionTest ||
            g.groups.length !== 0 || g.drawRange.start !== 0 || g.drawRange.count < part.index.count ||
            Object.hasOwn(o,"onBeforeRender") || Object.hasOwn(o,"onAfterRender") || !flags(o,mesh)) {
          ok = false; break;
        }
        const attrs = g.attributes;
        if (attrs.position !== part.p || attrs.normal !== part.n || g.index !== part.index ||
            version(part.p) !== part.pv || version(part.n) !== part.nv || version(part.index) !== part.iv) {
          ok = false; break;
        }
        const wv = o.__trtWorldVer;
        if (wv === undefined || wv !== part.worldVer) {
          const e = o.matrixWorld.elements, old = part.matrix;
          let same = true;
          for (let k=0;k<16;k++) if (e[k] !== old[k]) { same = false; break; }
          if (!same) { ok = false; break; }
          part.worldVer = wv;
        }
        if (prop) {
          const v = o.userData[prop];
          if (v?.x !== part.x || v?.y !== part.y || v?.z !== part.z) { ok = false; break; }
        }
        const parent = o.parent;
        if (parent !== lastParent) {
          lastParent = parent;
          let cur = parent, pOk = true, lowestGroupOrder:number|undefined;
          while (cur && cur !== scene) {
            if (cur.visible === false || cur.isLOD || (cur.isGroup && cur.isClippingGroup && cur.enabled)) {
              pOk = false; break;
            }
            if (cur.isGroup && lowestGroupOrder === undefined && (cur.layers.mask & camMask) !== 0) {
              lowestGroupOrder = cur.renderOrder;
            }
            cur = cur.parent;
          }
          if (cur !== scene || (lowestGroupOrder ?? rootOrder) !== group.groupOrder) pOk = false;
          parentOk = pOk;
        }
        if (!parentOk) { ok = false; break; }
      }
      group.collapsed = ok;
      if (ok) {
        group.clip = rootClip;
        anyCollapsed = true;
      }
    }
    return anyCollapsed;
  };

  let reported = 0, nextSample = 0, lastSubmitted = 0;
  renderer._renderObjects = function(list:any[],camera:any,scene:any,lights:any,pass:any=null) {
    let effectiveInput = list.length, hasCollapsed = false;
    for (let i=0;i<list.length;i++) {
      const cg = list[i].object?.__trtBatch;
      if (cg) { effectiveInput += cg.parts.length - 1; hasCollapsed = true; }
    }
    const stage = this._compilationPromises ? 1 : (globalThis as any).__trial?.phase==="active" ? 4 : 2;
    const sample = boot.diagnostic && effectiveInput>128 && (!(reported & stage) || frame >= nextSample);
    const rejected:Record<string,number>|undefined = sample ? {} : undefined;
    const reportPass = (submitted:number,skip?:string) => {
      if (!sample) return;
      nextSample=frame+30;
      if ((reported & stage) && Math.abs(lastSubmitted-submitted)<10) return;
      reported|=stage;
      lastSubmitted=submitted;
      (globalThis as any).__androidPost?.(JSON.stringify({type:"diagnostic",batchPass:{
        phase:stage===1?"compile":stage===2?"render":"active",input:effectiveInput,submitted,skip,rejected,
      }}));
    };
    const skip = disabled ? "disabled" : busy ? "nested" : (list.length<4 && !hasCollapsed && !groups.length) ? "small" :
      pass!==null ? "special" : scene.overrideMaterial ? "override" :
      this._compilationPromises && (!beginCompile || !endCompile) ? "compile" :
      this._currentRenderBundle ? "bundle" : this.getRenderObjectFunction?.() ? "callback" :
      !this._geometries?.getIndex || !this._currentRenderObjectFunction ? "unsupported" : "";
    if (skip) {
      reportPass(list.length,skip);
      return original.call(this,list,camera,scene,lights,pass);
    }
    const stamp = ++frame;
    try {
      // Groups remain stable while the camera moves or the timeline hides
      // objects. Only discover new parts on substantial initial scene growth.
      if (peak === 0 || effectiveInput > peak + Math.max(24,peak/2)) {
        peak = effectiveInput;
        plan(list);
      }
      for (let i=0;i<list.length;i++) {
        const item = list[i], obj = item.object;
        if (obj.__trtBatch) continue;
        const part = obj.__trtPart;
        if (!part) {
          if (rejected) rejected.unplanned=(rejected.unplanned??0)+1;
          continue;
        }
        const group = part.batch!;
        if (group.frame !== stamp) {
          const {surface:s} = group;
          group.frame=stamp; group.count=0; group.sent=false;
          // Each render target owns a clipping context. The compile target
          // can differ from the display target. Require agreement within
          // this pass, and always forward its current clipping planes.
          group.clip=item.clippingContext;
          group.valid=!group.retired && currentSurface(s,this);
        }
        if (part.frame===stamp) group.valid=false;
        const reason=group.valid ? mismatch(part,item,group) : group.retired ? "retired" :
          group.surface.material.version!==group.surface.version ? "version" :
          group.surface.parent && group.surface.parent!==this.contextNode ? "context" : "material";
        part.ready=!reason;
        if (reason && rejected) rejected[reason]=(rejected[reason]??0)+1;
        if (part.ready) group.count++;
        part.frame=stamp;
      }
    } catch (e) {
      fail(e);
      return original.call(this,list,camera,scene,lights,pass);
    }

    if (!groups.length) {
      reportPass(list.length,"no groups");
      return original.call(this,list,camera,scene,lights,pass);
    }
    // A hidden or animated member opens a gap. Draw contiguous ranges of the
    // unchanged parts without ever repacking or re-uploading either buffer.
    busy = true;
    let submitted = 0;
    try {
      for (let i=0;i<list.length;i++) {
        const item = list[i], obj = item.object;
        const collapsedGroup:Batch|undefined = obj.__trtBatch;
        if (collapsedGroup) {
          const context = this.contextNode;
          const mesh = collapsedGroup.mesh;
          try {
            if (collapsedGroup.surface.context) this.contextNode = collapsedGroup.surface.context;
            this._currentRenderObjectFunction(mesh,scene,camera,mesh.geometry,mesh.material,null,lights,item.clippingContext,pass);
            submitted++;
          } finally {
            this.contextNode = context;
          }
          continue;
        }
        const part:Part|undefined = obj.__trtPart, group = part?.batch;
        if (group?.valid && part?.ready && group.count>1) {
          if (group.sent) continue;
          group.sent=true;
          const context = this.contextNode;
          const mesh = group.mesh;
          try {
            if (group.surface.context) this.contextNode = group.surface.context;
            if (group.count===group.parts.length) {
              this._currentRenderObjectFunction(mesh,scene,camera,mesh.geometry,mesh.material,null,lights,group.clip,pass);
              submitted++;
            } else {
              const split=this.backend?.[vertexRanges] && !this._compilationPromises;
              const spans=split?(group.spans??={data:new Uint32Array(group.parts.length*2),used:0}):null;
              if(spans)spans.used=0;
              for (let j=0;j<group.parts.length;) {
                const first = group.parts[j++];
                if (first.frame!==stamp || !first.ready) continue;
                let count = first.count;
                while (j<group.parts.length && group.parts[j].frame===stamp && group.parts[j].ready) {
                  count+=group.parts[j++].count;
                }
                if(spans){
                  spans.data[spans.used++]=first.start;
                  spans.data[spans.used++]=count;
                }else{
                  mesh.geometry.setDrawRange(first.start,count);
                  this._currentRenderObjectFunction(mesh,scene,camera,mesh.geometry,mesh.material,null,lights,group.clip,pass);
                }
                submitted++;
              }
              if(spans){
                mesh[vertexRanges]=spans;
                try {
                  this._currentRenderObjectFunction(mesh,scene,camera,mesh.geometry,mesh.material,null,lights,group.clip,pass);
                } finally { mesh[vertexRanges]=undefined; }
              }
            }
          } finally {
            if (group.count!==group.parts.length) mesh.geometry.setDrawRange(0,Infinity);
            this.contextNode=context;
          }
        } else {
          this._currentRenderObjectFunction(item.object,scene,camera,item.geometry,item.material,item.group,lights,item.clippingContext,pass);
          submitted++;
        }
      }
    } finally { busy=false; }
    reportPass(submitted);
    if (effectiveInput>=stat.sourceDraws) {
      stat.sourceDraws=effectiveInput;
      stat.submitted=submitted;
      if (reports !== stat.plans) {reports=stat.plans;report();}
    }
  };
  const dispose=renderer.dispose;
  renderer.dispose=function(...args:any[]) {
    for (const group of groups) group.dispose();
    groups.length=0;
    return dispose?.apply(this,args);
  };
}
