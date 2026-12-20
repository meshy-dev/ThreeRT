import * as THREE from "three/webgpu";

// Only ordinary CPU-backed Three instances can be compared by their arrays.
// A custom getter may synthesize a different pose or color on every call.
function comparable(mesh: THREE.InstancedMesh) {
  const { count, instanceMatrix: m, instanceColor: c } = mesh;
  const plain = (a: THREE.InstancedBufferAttribute, width: number) =>
    a.array instanceof Float32Array && a.array.buffer instanceof ArrayBuffer &&
    a.itemSize === width && a.array.length >= count * width && !a.normalized;
  const p = THREE.BufferAttribute.prototype;
  return Number.isSafeInteger(count) && count > 0 && count <= (1 << 20) &&
    mesh.getMatrixAt === THREE.InstancedMesh.prototype.getMatrixAt && plain(m, 16) &&
    (!c || (plain(c, 3) && c.getX === p.getX && c.getY === p.getY && c.getZ === p.getZ));
}

// -1 means a non-invertible transform. It must stay absent until edited.
// A changed instance takes the normal path, including native slot allocation.
export const CHANGED = -2;

class Batch {
  readonly slots: Int32Array;
  private count = 0;
  private readonly local?: Uint32Array;
  private colors?: Uint32Array;
  private localView?: Uint32Array;
  private colorView?: Uint32Array;
  private readonly world = new THREE.Matrix4();
  private bindings?: {
    mask: number; geometry: THREE.BufferGeometry; sections?: Uint32Array;
    positions: GPUBuffer; position: THREE.BufferAttribute; pv: number; vertices: number;
    indices: GPUBuffer | null; index: THREE.BufferAttribute | null; iv?: number; elements?: number; width?: number;
    material: THREE.Mesh["material"]; version?: number; history?: object;
    matrix?: THREE.InstancedBufferAttribute; color?: THREE.InstancedBufferAttribute | null;
  };
  private groups?: { material: THREE.Material; version: number; track: object }[];
  private surface?: Float32Array;
  frame = -1;

  constructor(count: number, instanced: boolean) {
    this.slots = new Int32Array(count);
    if (instanced) this.local = new Uint32Array(count * 16);
  }

  // A raster upload can consume updateRanges before us. Compare exact words,
  // including unannounced writes, without materializing Matrix4s or hashing.
  private diff(a: THREE.InstancedBufferAttribute, previous: Uint32Array, count: number, reuse: boolean, color: boolean) {
    const width = a.itemSize;
    const len = count * width;
    const src = a.array;
    let now = color ? this.colorView : this.localView;
    if (!now || now.buffer !== src.buffer || now.byteOffset !== src.byteOffset || now.length !== len) {
      now = new Uint32Array(src.buffer, src.byteOffset, len);
      if (color) this.colorView = now;
      else this.localView = now;
    }
    if (!reuse) { previous.set(now); return; }
    const slots = this.slots;
    if (width === 16) {
      for (let i = 0; i < len; i++) {
        const v = now[i];
        if (previous[i] !== v) {
          previous[i] = v;
          slots[i >>> 4] = CHANGED;
        }
      }
    } else {
      for (let inst = 0, off = 0; inst < count; inst++, off += width) {
        let dirty = false;
        for (let k = 0; k < width; k++) {
          const v = now[off + k];
          if (previous[off + k] !== v) {
            previous[off + k] = v;
            dirty = true;
          }
        }
        if (dirty) slots[inst] = CHANGED;
      }
    }
  }

  // Geometry groups share one slot, but each receiving material has its
  // own motion identity. Detect in-place edits to a material array.
  private sameGroups(groups?: ReadonlyMap<THREE.Material, object>) {
    if (!groups?.size && !this.groups?.length) return true;
    const records = this.groups ??= [];
    let i = 0, same = records.length === (groups?.size ?? 0);
    if (groups) for (const [material, track] of groups) {
      const prev = records[i];
      if (!prev || prev.material !== material || prev.version !== material.version || prev.track !== track) {
        records[i] = { material, version: material.version, track };
        same = false;
      }
      i++;
    }
    records.length = i;
    return same;
  }

  begin(mesh: THREE.Mesh, continuous: boolean, geometry: THREE.BufferGeometry, positions: GPUBuffer,
      indices: GPUBuffer | null, mask: number, history?: object, sections?: Uint32Array,
      groups?: ReadonlyMap<THREE.Material,object>) {
    const instances = mesh instanceof THREE.InstancedMesh ? mesh : undefined;
    const p = geometry.getAttribute("position") as THREE.BufferAttribute;
    const idx = geometry.index;
    const material = mesh.material;
    const version = Array.isArray(material) ? undefined : material.version;
    const b = this.bindings;
    // Do not rebuild a dependency list for a moving object. Attribute or
    // buffer replacement must invalidate even at the same revision.
    const bound = !!b && b.mask === mask && b.geometry === geometry && b.sections === sections &&
      b.positions === positions && b.position === p && b.pv === p.version && b.vertices === p.count &&
      b.indices === indices && b.index === idx && b.iv === idx?.version && b.elements === idx?.count &&
      b.width === idx?.array.BYTES_PER_ELEMENT && b.material === material && b.version === version &&
      b.history === history && b.matrix === instances?.instanceMatrix && b.color === instances?.instanceColor;
    if (!bound) this.bindings = {
      mask, geometry, sections, positions, position: p, pv: p.version, vertices: p.count,
      indices, index: idx, iv: idx?.version, elements: idx?.count, width: idx?.array.BYTES_PER_ELEMENT,
      material, version, history, matrix: instances?.instanceMatrix, color: instances?.instanceColor,
    };
    const reuse = this.sameGroups(groups) && continuous && bound && this.world.equals(mesh.matrixWorld);
    if (!reuse) this.world.copy(mesh.matrixWorld);
    if (!instances) {
      if (!reuse) this.slots[0] = CHANGED;
      return;
    }
    // A pool can grow or shrink without touching the surviving prefix. Tail
    // slots may have been freed and assigned to a different mesh in between.
    this.slots.fill(CHANGED, reuse ? this.count : 0, mesh.count);
    this.count = mesh.count;
    this.diff(instances.instanceMatrix, this.local!, mesh.count, reuse, false);
    if (instances.instanceColor) {
      this.colors ??= new Uint32Array(this.slots.length * 3);
      this.diff(instances.instanceColor, this.colors, mesh.count, reuse, true);
    } else this.colors = this.colorView = undefined;
  }

  // Material fields, texture indices, and triangle/UV offsets can all change
  // independently of transforms. The hit row is shared before per-instance tint.
  sameSurface(row: Float32Array) {
    const prev = this.surface;
    const len = row.length;
    if (prev) {
      let i = 0;
      while (i < len && row[i] === prev[i]) i++;
      if (i === len) return true;
    }
    (this.surface ??= new Float32Array(len)).set(row);
    return false;
  }
}

/** Owned by one hybrid pass. Snapshots from an abandoned gather, an invisible
 * batch or a failed submission must never authorize reusing a native slot. */
export class InstanceTracker {
  private batches = new WeakMap<THREE.Mesh, Batch>();
  private committed = -1;

  begin(mesh: THREE.Mesh, frame: number, geometry: THREE.BufferGeometry, positions: GPUBuffer,
      indices: GPUBuffer | null, mask: number, history?: object, sections?: Uint32Array,
      groups?: ReadonlyMap<THREE.Material,object>) {
    const instances = mesh instanceof THREE.InstancedMesh ? mesh : undefined;
    if (instances ? !comparable(instances) : mesh.count !== 1) return;
    const p = geometry.getAttribute("position") as THREE.BufferAttribute;
    const idx = geometry.index;
    if (p.usage === THREE.DynamicDrawUsage || idx?.usage === THREE.DynamicDrawUsage) return;
    let batch = this.batches.get(mesh);
    if (!batch || batch.slots.length < mesh.count) {
      const grown = Math.min(instances?.instanceMatrix.count ?? 1, (batch?.slots.length ?? 0) * 2);
      batch = new Batch(Math.max(mesh.count, grown), !!instances);
      this.batches.set(mesh, batch);
    }
    batch.begin(mesh, this.committed === frame - 1 && batch.frame === frame - 1,
      geometry, positions, indices, mask, history, sections, groups);
    batch.frame = frame;
    return batch;
  }

  commit(frame: number) { this.committed = frame; }
  clear() { this.batches = new WeakMap(); this.committed = -1; }
}
