// Trace a scene's static meshes as chunks of space instead of one acceleration structure for each mesh. A ray enters
// every structure whose box it crosses. A city exported by material has hundreds of boxes the size of the city, all
// on top of each other; the same triangles in thirty chunks that lie apart are entered three or four at a time.
//
// Only what the rays see changes. The meshes keep their geometry, draws, motion and materials. A chunk's triangle
// leads back to its mesh through a table on the GPU, for passes that need to know what they hit.
import * as THREE from "three/webgpu";
import type { RayScene } from "./three-compat.ts";

/** A build needs scratch memory for all its triangles at once: 512 bytes for each on an Adreno 740. */
const CHUNK_TRIANGLES = 1 << 17;
const TRIANGLE_BITS = 20;
const MAX_TRIANGLES = 1 << TRIANGLE_BITS;
/** Of one group. An origin holds a mesh's number in its group, and the table where the group's numbers start. */
const MAX_MESHES = 1 << (32 - TRIANGLE_BITS);
/** Regrouping a few small meshes is not worth a table. */
const MIN_TRIANGLES = 1 << 12;
/** Away from the keys of scene objects, which are id * 2^20 + instance. */
const FIRST_KEY = 0x10_0000_0000_0000;
/** Frames between two looks at the meshes outside of any group, and how long one has to stay as it is to join. */
const SETTLE = 64;
/** A mesh that keeps leaving its group waits twice as long each time, up to this. */
const MAX_WAIT = SETTLE << 10;

export interface Traced {
  o: THREE.Mesh;
  geometry: THREE.BufferGeometry;
  mask: number;
  /** One opaque material over all of the mesh, in the page's own static buffers. */
  solid?: boolean;
  parts: { hit?: unknown; vertex?: unknown }[];
  deformed?: unknown;
  sections?: unknown;
  owner: object;
}

/** What a chunk was made of. Any change takes the mesh out of it. */
interface Shape {
  mask: number;
  geometry: THREE.BufferGeometry;
  position: THREE.BufferAttribute;
  version: number;
  index: THREE.BufferAttribute | null;
  indexVersion: number;
}

interface Member extends Shape {
  group: Group;
  /** Its number in the group. Others that leave do not change it. */
  local: number;
  frame: number;
}

/** A mesh that no chunk stands for. */
interface Loose {
  shape?: Shape;
  world: THREE.Matrix4;
  /** Its mask and place, once it has settled. Meshes with the same key can share chunks. */
  key?: string;
  /** The frame of its last change. */
  since: number;
  wait: number;
}

interface Chunk {
  key: number;
  buffer?: GPUBuffer;
  vertices: number;
  origins: Uint32Array<ArrayBuffer>;
  slot: number;
  dirty: boolean;
}

interface Group {
  world: THREE.Matrix4;
  mask: number;
  /** By their numbers. A mesh that left keeps its place empty. */
  meshes: (THREE.Mesh | undefined)[];
  chunks: Chunk[];
  first: number;
  /** Members this frame where the group is, and those somewhere else. */
  still: number;
  moved: THREE.Mesh[];
  live: number;
}

export class RayChunks {
  private readonly device: GPUDevice;
  private readonly rays: RayScene;
  private readonly members = new Map<THREE.Object3D, Member>();
  private readonly loose = new WeakMap<THREE.Object3D, Loose>();
  private groups: Group[] = [];
  private key = FIRST_KEY;
  private frame = 0;
  private buffer?: GPUBuffer;
  private stale = false;
  /** The table's buffer changed. */
  version = 0;

  static supported(rays: RayScene) { return !!rays.chunks; }

  constructor(device: GPUDevice, rays: RayScene) {
    this.device = device;
    this.rays = rays;
  }

  /** Decide which of the frame's meshes the chunks stand for. `maskOf` is the instance mask a mesh would have. */
  arrange(visible: readonly Traced[], maskOf: (entry: Traced) => number) {
    const frame = ++this.frame, gather = frame % SETTLE === 0;
    let ready: Map<string, Traced[]> | undefined, arrived: Set<string> | undefined;
    for (const entry of visible) {
      const { o } = entry;
      const m = this.members.get(o);
      if (m) {
        if (!this.same(m, entry, maskOf(entry))) continue;
        m.frame = frame;
        if (m.group.world.equals(o.matrixWorld)) m.group.still++;
        else m.group.moved.push(o);
        continue;
      }
      let l = this.loose.get(o);
      // Meshes that arrive in the same frame join at once, before any of them has a structure of its own.
      const fresh = !l;
      if (!l) this.loose.set(o, l = { world: new THREE.Matrix4(), since: frame, wait: SETTLE });
      else if (!gather) continue;
      let mask = maskOf(entry);
      if (!l.shape || !this.same(l.shape, entry, mask) || !l.world.equals(o.matrixWorld)) {
        if (!this.eligible(entry)) mask = 0;
        l.shape = mask ? this.shape(entry, mask) : undefined;
        l.world.copy(o.matrixWorld);
        l.since = frame;
        l.key = undefined;
      }
      if (!l.shape || (!fresh && frame - l.since < l.wait)) continue;
      // Those that found no company before only try again with somebody new.
      if (!l.key) {
        l.key = mask + " " + o.matrixWorld.elements.join(" ");
        (arrived ??= new Set()).add(l.key);
      }
      ready ??= new Map();
      const list = ready.get(l.key);
      if (list) list.push(entry);
      else ready.set(l.key, [entry]);
    }
    for (const g of this.groups) this.follow(g);
    if (this.groups.some(g => !g.live)) this.groups = this.groups.filter(g => g.live);
    if (arrived) for (const key of arrived) {
      const list = ready!.get(key)!;
      for (let i = 0; i < list.length; i += MAX_MESHES) this.form(list.slice(i, i + MAX_MESHES), maskOf(list[0]));
    }
    if (this.stale) this.upload();
  }

  /** The number of a mesh that the chunks trace, among all members of the scene. */
  member(o: THREE.Object3D) {
    const m = this.members.get(o);
    return m && m.group.first + m.local;
  }

  /** Put the chunks among the frame's instances. */
  submit(place: (slot: number, chunk: number) => void) {
    let number = 0;
    for (const g of this.groups) {
      for (const c of g.chunks) {
        if (c.dirty) {
          c.slot = this.rays.add(c.key, c.buffer!, c.vertices, 0, null, 0, 0, 0, g.mask, g.world.elements);
        } else this.rays.retain!(c.slot);
        place(c.slot, number++);
      }
    }
    return number;
  }

  /** After the scene's build has been encoded. A structure keeps nothing of the positions it was made from. */
  built() {
    for (const g of this.groups) for (const c of g.chunks) c.dirty = false;
    for (const buffer of this.buffers) buffer.destroy();
    this.buffers.length = 0;
  }
  private readonly buffers: GPUBuffer[] = [];

  /** Two words for each chunk, the first origin and the first member. Then the origins. */
  get table() { return this.buffer; }

  private eligible({ o, geometry, mask, solid, parts, deformed, sections, owner }: Traced) {
    if (!mask || !solid || deformed || sections || owner !== o || parts.length !== 1 || parts[0].vertex) return false;
    if ((o as THREE.InstancedMesh).isInstancedMesh || (o as THREE.SkinnedMesh).isSkinnedMesh || geometry !== o.geometry) return false;
    const p = geometry.getAttribute("position") as THREE.BufferAttribute, index = geometry.index;
    const { start, count: limit } = geometry.drawRange, count = index?.count ?? p.count;
    const det = o.matrixWorld.determinant();
    return p.isBufferAttribute && p.itemSize === 3 && p.array instanceof Float32Array && p.array.length >= p.count * 3 &&
      p.usage === THREE.StaticDrawUsage && (!index || index.usage === THREE.StaticDrawUsage) &&
      (!index || index.array instanceof Uint16Array || index.array instanceof Uint32Array) &&
      count % 3 === 0 && count > 0 && count / 3 <= MAX_TRIANGLES && !start && limit >= count && Number.isFinite(det) && det !== 0;
  }

  private shape({ geometry }: Traced, mask: number): Shape {
    const position = geometry.getAttribute("position") as THREE.BufferAttribute, { index } = geometry;
    return { mask, geometry, position, version: position.version, index, indexVersion: index?.version ?? 0 };
  }

  private same(s: Shape, { geometry, solid, deformed }: Traced, mask: number) {
    const { index } = geometry;
    return !!solid && !deformed && s.mask === mask && s.geometry === geometry && s.position === geometry.getAttribute("position") &&
      s.version === s.position.version && s.index === index && s.indexVersion === (index?.version ?? 0);
  }

  // A car's parts move together, and its chunks take the new place. Whatever changed, left or went somewhere else on
  // its own goes back to a structure of its own. The others stay in theirs.
  private follow(g: Group) {
    const { still, moved } = g;
    g.still = 0;
    if (!moved.length && still === g.live) return;
    if (!still && moved.length) {
      const world = moved[0]!.matrixWorld, det = world.determinant();
      if (Number.isFinite(det) && det !== 0) {
        g.world.copy(world);
        for (const c of g.chunks) c.dirty = true;
      }
    }
    moved.length = 0;
    const gone = new Set<number>();
    g.meshes.forEach((o, local) => {
      if (!o) return;
      const m = this.members.get(o)!;
      if (m.frame === this.frame && g.world.equals(o.matrixWorld)) return;
      gone.add(local);
      g.meshes[local] = undefined;
      this.release(o);
    });
    if (!gone.size) return;
    g.live -= gone.size;
    this.stale = true;
    if (g.live > 1) {
      g.chunks = g.chunks.filter(c => this.remove(g, c, gone));
      return;
    }
    // One alone needs no chunk, and could share others.
    for (const o of g.meshes) if (o) this.release(o, false);
    g.live = 0;
  }

  private release(o: THREE.Mesh, left = true) {
    this.members.delete(o);
    const l = this.loose.get(o)!;
    l.shape = undefined;
    if (left) l.wait = Math.min(l.wait * 2, MAX_WAIT);
  }

  /** Make a chunk again without some of the group's meshes. False if nothing is left of it. */
  private remove(g: Group, c: Chunk, gone: Set<number>) {
    const kept = c.origins.filter(origin => !gone.has(origin >>> TRIANGLE_BITS));
    if (kept.length === c.origins.length) return true;
    if (!kept.length) return false;
    this.fill(c, kept, target => {
      const sources = g.meshes.map(o => {
        const m = o && this.members.get(o);
        return m && { position: m.position.array, index: m.index?.array };
      });
      kept.forEach((origin, at) => {
        const { position, index } = sources[origin >>> TRIANGLE_BITS]!;
        const corner = 3 * (origin & (MAX_TRIANGLES - 1));
        for (let k = 0; k < 3; k++) {
          const v = 3 * (index ? index[corner + k]! : corner + k);
          for (let a = 0; a < 3; a++) target[9 * at + 3 * k + a] = position[v + a]!;
        }
      });
    });
    return true;
  }

  /** Give a chunk its triangles. A new key makes a new structure. */
  private fill(c: Chunk, origins: Uint32Array<ArrayBuffer>, write: (positions: Float32Array) => void) {
    const buffer = this.device.createBuffer({
      label: "ThreeRT ray chunk", size: origins.length * 36, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST, mappedAtCreation: true,
    });
    write(new Float32Array(buffer.getMappedRange()));
    buffer.unmap();
    this.buffers.push(buffer);
    Object.assign(c, { key: this.key++, buffer, vertices: origins.length * 3, origins, slot: -1, dirty: true });
  }

  private form(list: Traced[], mask: number) {
    let triangles = 0;
    for (const { geometry: g } of list) triangles += (g.index?.count ?? g.getAttribute("position").count) / 3;
    const { chunks: split } = this.rays;
    if (!split || list.length < 2 || triangles < MIN_TRIANGLES) return;
    const group: Group = { world: list[0]!.o.matrixWorld.clone(), mask, meshes: [], chunks: [], first: 0, still: 0, moved: [], live: 0 };
    try {
      for (const entry of list) {
        const shape = this.shape(entry, mask), { position, index } = shape;
        const used = index && index.array.length !== index.count ? index.array.subarray(0, index.count) : index?.array;
        if (!split.add((position.array as Float32Array).subarray(0, position.count * 3), (used as Uint32Array) ?? null)) continue;
        this.members.set(entry.o, { ...shape, group, local: group.live++, frame: this.frame });
        group.meshes.push(entry.o);
      }
      const n = split.sort(CHUNK_TRIANGLES);
      for (let i = 0; i < n; i++) {
        const origins = new Uint32Array(split.size(i)), chunk = {} as Chunk;
        this.fill(chunk, origins, positions => split.take(i, positions, origins));
        group.chunks.push(chunk);
      }
    } finally {
      split.end();
    }
    if (!group.live) return;
    this.groups.push(group);
    this.stale = true;
  }

  /** A view that cannot use chunks gives every mesh its own structure again. */
  suspend() {
    if (!this.groups.length) return;
    for (const o of this.members.keys()) this.release(o as THREE.Mesh);
    this.groups.length = 0;
    this.stale = true;
  }

  private upload() {
    this.stale = false;
    this.version++;
    this.buffer?.destroy();
    this.buffer = undefined;
    let members = 0;
    for (const g of this.groups) {
      g.first = members;
      members += g.meshes.length;
    }
    const chunks = this.groups.flatMap(g => g.chunks.map(c => ({ first: g.first, origins: c.origins })));
    if (!chunks.length) return;
    let at = chunks.length * 2;
    const words = chunks.reduce((sum, c) => sum + c.origins.length, at);
    const buffer = this.device.createBuffer({
      label: "ThreeRT ray chunk origins", size: Math.max(16, words * 4), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      mappedAtCreation: true,
    });
    const table = new Uint32Array(buffer.getMappedRange());
    chunks.forEach(({ first, origins }, i) => {
      table[2 * i] = at;
      table[2 * i + 1] = first;
      table.set(origins, at);
      at += origins.length;
    });
    buffer.unmap();
    this.buffer = buffer;
  }

  dispose() {
    this.built();
    this.buffer?.destroy();
    this.buffer = undefined;
    this.groups = [];
    this.members.clear();
  }
}
