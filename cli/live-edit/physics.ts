// Keeps the game's collision shapes in step with what an edit makes of an object. Works with Rapier, the physics
// library most three.js games use. A shape is changed on its own collider, so the body keeps its place and speed.
import * as THREE from "three/webgpu";
import { fitAffine, vertexOf } from "./swap.ts";
import type { Copy } from "./track.ts";

/** `shape`: what it has, as far as this knows. `held`: the object that Rapier keeps for it. */
interface Known { collider: any; shape: any; held: any }
/** A copy, or one instance of it, and where its meshes stand. `was`: the shapes that a collider of it may be made from. `ball`: around it in the world. */
interface Group { copy: Copy; meshes: THREE.Mesh[]; at: THREE.Matrix4[]; was: THREE.BufferGeometry[][]; ball: THREE.Sphere; /** In no scene: a template or a spare. */ away: boolean }
/** How a collider comes from some meshes with the shapes `from`: `at` is where they stand from its place, `pieces` how its
 *  points come from their vertices, in this order. `box`: around them. `local`: its place on its body. `original`: the shape without an edit, and
 *  `half` its size when the two were matched. */
interface Tie { copy: Copy; meshes: THREE.Mesh[]; at: THREE.Matrix4[]; from: THREE.BufferGeometry[]; pieces?: { i: number; map: THREE.Matrix4 }[]; box?: THREE.Box3; original: any; half?: number[]; local: THREE.Matrix4 }

/** How many frames a new collider is looked at. */
const LOOKS = 3;

export class Colliders {
  /** The game uses a physics library this can follow. */
  known = false;
  private rapier: any;
  private all: Known[] = [];
  /** Those that the game has made or given another shape, and how many times meet() still looks at them. */
  private readonly fresh = new Map<Known, number>();
  private readonly of = new WeakMap<object, Known>();
  private busy = false;
  private readonly ties = new Map<object, Tie>();
  private readonly original: (g: THREE.BufferGeometry) => THREE.BufferGeometry;

  /** `original`: the shape the game gave an object, for one that an edit made. */
  constructor(original = (g: THREE.BufferGeometry) => g) { this.original = original; }

  watch(module: any) {
    const rapier = module?.World ? module : module?.default;
    if (!rapier?.World) return;
    this.rapier = rapier;
    this.known = true;
    const own = this, proto = rapier.World.prototype, create = proto.createCollider;
    proto.createCollider = function (this: unknown, desc: any, parent: unknown) {
      const collider = create.call(this, desc, parent), known = { collider, shape: desc.shape, held: collider.shape };
      own.all.push(known);
      own.fresh.set(known, LOOKS);
      own.of.set(collider, known);
      // One for every bullet: those that are gone go from here too.
      if (own.all.length >= 1024 && Math.log2(own.all.length) % 1 === 0) own.clean();
      return collider;
    };
    const shapes = rapier.Collider?.prototype ?? {};
    for (const name of ["setShape", "setHalfExtents", "setRadius", "setHalfHeight"]) {
      const set = shapes[name];
      if (set) shapes[name] = function (this: object, ...values: unknown[]) {
        const known = own.of.get(this);
        if (known && !own.busy) own.fresh.set(known, LOOKS);
        return set.apply(this, values);
      };
    }
  }

  /** Follows the new shape of whole copies. `before` is what each reshaped mesh had until now. Returns how many
   *  colliders changed. */
  follow(copies: Copy[], before: Map<THREE.Mesh, THREE.BufferGeometry>, all: Copy[]): number {
    if (!this.known) return 0;
    const groups = this.groups(all, m => before.get(m) ?? m.geometry), of = new Set(copies);
    let changed = 0;
    this.clean();
    for (const k of this.all) {
      const tie = this.tied(k) ?? this.tie(k, groups);
      if (tie && of.has(tie.copy) && this.adapt(k, tie)) changed++;
    }
    return changed;
  }

  /** Gives the colliders that the game has made or changed since the last time the edited shape of what they belong to. A
   *  game that knows the size of its crates gives every new one that size. */
  meet(edited: () => Copy[]) {
    if (!this.fresh.size) return;
    const groups = this.groups(edited(), m => m.geometry);
    for (const [k, left] of this.fresh) {
      let tie: Tie | undefined, gone = !groups.length;
      if (!gone) try {
        tie = this.tied(k) ?? this.tie(k, groups);
        if (tie && tie.meshes.some((m, i) => m.geometry !== tie!.from[i])) this.adapt(k, tie);
      } catch { gone = true; /* The game has thrown it away again. */ }
      // Its object may not have been drawn yet, and gets its edit then.
      if (tie || gone && groups.length || left === 1) this.fresh.delete(k); else this.fresh.set(k, left - 1);
    }
  }

  private groups(copies: Copy[], before: (m: THREE.Mesh) => THREE.BufferGeometry): Group[] {
    const out: Group[] = [];
    for (const copy of copies) {
      const meshes = [...copy.meshes.values()].map(r => r.deref()).filter(m => !!m) as THREE.Mesh[];
      if (!meshes.length || meshes.some(m => (m as THREE.InstancedMesh).isInstancedMesh && !(m as THREE.InstancedMesh).count)) continue;
      const now = meshes.map(before), home = now.map(g => this.original(g)), was = now.every((g, i) => g === home[i]) ? [home] : [now, home];
      let top: THREE.Object3D = meshes[0], many = 1;
      while (top.parent) top = top.parent;
      for (const m of meshes) { m.updateWorldMatrix(true, false); many = Math.max(many, (m as THREE.InstancedMesh).isInstancedMesh ? (m as THREE.InstancedMesh).count : 1); }
      for (const g of was.flat()) if (!g.boundingSphere) g.computeBoundingSphere();
      for (let n = 0; n < many; n++) {
        const ball = new THREE.Sphere(), at = meshes.map(m => {
          const one = m.matrixWorld.clone();
          if ((m as THREE.InstancedMesh).isInstancedMesh) { (m as THREE.InstancedMesh).getMatrixAt(Math.min(n, (m as THREE.InstancedMesh).count - 1), own); one.multiply(own); }
          return one;
        });
        for (const list of was) for (const [i, g] of list.entries()) { part.copy(g.boundingSphere!).applyMatrix4(at[i]); if (ball.isEmpty()) ball.copy(part); else ball.union(part); }
        out.push({ copy, meshes, at, was, ball, away: !(top as THREE.Scene).isScene });
      }
    }
    return out;
  }

  private clean() {
    this.all = this.all.filter(k => {
      // Asking a collider of a world that the game has freed throws.
      try { if (k.collider.isValid()) return true; } catch { /* gone with its world */ }
      this.ties.delete(k.collider);
      return false;
    });
  }

  /** What a collider belongs to, as far as that is known. */
  private tied(k: Known): Tie | undefined {
    const tie = this.ties.get(k.collider), { shape: ours } = k;
    if (!tie || !this.look(k)) return tie;
    // The game has given it another size since: one of its own, or one that it worked out from the edit's.
    const [was, now, own] = [ours, k.shape, tie.original].map(s => this.half(s)), far = (a: number[], b: number[]) => a.reduce((n, v, i) => n + Math.abs(Math.log(v / b[i])), 0);
    if (!tie.box || !was || !now || !own) { this.ties.delete(k.collider); return; }
    let edited = far(now, was) - far(now, own);
    if (!tie.meshes.some(m => (m as THREE.InstancedMesh).isInstancedMesh)) {
      // Half the size of something twice as large can be either. The one that is on screen now decides.
      const back = this.place(k.collider).invert(), at = tie.meshes.map(m => { m.updateWorldMatrix(true, false); return back.clone().multiply(m.matrixWorld); });
      const [shown, plain] = [tie.meshes.map(m => m.geometry), tie.meshes.map(m => this.original(m.geometry))].map(list => far(now, boxOf(at, list).getSize(new THREE.Vector3()).divideScalar(2).toArray()));
      if (Math.abs(shown - plain) > 0.05) edited = shown - plain;
    }
    tie.original = edited < 0 ? resize(tie.original, now.map((v, i) => v / was[i])) : k.shape;
    return tie;
  }

  /** Whether the game has changed the shape of a collider. Takes note of what it is now. */
  private look(k: Known): boolean {
    const { collider } = k, held = collider.shape, s = held === k.held ? k.shape : held;
    // Sizes that a game sets one by one are not in the object that Rapier keeps.
    const now: Record<string, any> = {}, off = (a: number, b: number) => Math.abs(a - b) > 1e-4 * Math.max(Math.abs(a), 1e-3);
    if (s.halfExtents) { const h = collider.halfExtents?.(); if (h && (off(s.halfExtents.x, h.x) || off(s.halfExtents.y, h.y) || off(s.halfExtents.z, h.z))) now.halfExtents = h; }
    for (const name of ["radius", "halfHeight"]) if (s[name] !== undefined) { const v = collider[name]?.(); if (typeof v === "number" && off(s[name], v)) now[name] = v; }
    const changed = s !== k.shape || Object.keys(now).length > 0;
    if (changed) { k.shape = Object.assign(Object.create(Object.getPrototypeOf(s)), s, now); k.held = held; }
    return changed;
  }

  private adapt(k: Known, tie: Tie): boolean {
    const shape = tie.meshes.every((m, i) => m.geometry === tie.from[i]) ? tie.original : this.shape(tie);
    if (!shape) return false;
    this.busy = true;
    try { k.collider.setShape(shape); } finally { this.busy = false; }
    k.shape = shape;
    k.held = k.collider.shape;
    if (tie.box) this.recentre(k.collider, tie);
    k.collider.parent()?.wakeUp();
    return true;
  }

  /** A box that got flatter has its middle lower down. */
  private recentre(collider: any, tie: Tie) {
    const now = boxOf(tie.at, tie.meshes.map(m => m.geometry)).getCenter(new THREE.Vector3());
    const half = this.half(tie.original)!.map((v, i) => v / tie.half![i]);
    const at = now.sub(tie.box!.getCenter(new THREE.Vector3())).multiply(new THREE.Vector3().fromArray(half)).applyMatrix4(tie.local), t = { x: at.x, y: at.y, z: at.z };
    if (collider.parent()) collider.setTranslationWrtParent(t); else collider.setTranslation(t);
  }

  private place(collider: any): THREE.Matrix4 {
    const t = collider.translation(), r = collider.rotation();
    return new THREE.Matrix4().compose(new THREE.Vector3(t.x, t.y, t.z), new THREE.Quaternion(r.x, r.y, r.z, r.w), new THREE.Vector3(1, 1, 1));
  }

  /** Finds the copy a collider was made for: its points are the mesh's own, at the mesh's place. */
  private tie(k: Known, groups: Group[]): Tie | undefined {
    const world = this.place(k.collider), center = new THREE.Vector3(), fits = new Map<string, THREE.Matrix4 | null>();
    if (k.shape?.vertices) new THREE.Box3().setFromArray(k.shape.vertices).getCenter(center);
    center.applyMatrix4(world);
    // Most colliders are walls and floors far away from any copy.
    const close = groups.filter(g => center.distanceTo(g.ball.center) <= g.ball.radius * 2.5);
    if (!close.length) return;
    this.look(k);
    const { vertices } = k.shape ?? {}, back = world.clone().invert(), half = vertices ? undefined : this.half(k.shape ?? {});
    let best: Tie | undefined, nearest = 0.5;
    for (const { copy, meshes, was, at: places, ball, away } of close) {
      // Two at the same place: the one that is on screen.
      const at = places.map(m => back.clone().multiply(m)), extra = away ? 0.25 : 0;
      const better = (off: number, from: THREE.BufferGeometry[], more: Pick<Tie, "pieces" | "box">, only?: number) => {
        if (off + extra >= nearest) return;
        nearest = off + extra;
        best = { copy, ...(only === undefined ? { meshes, at } : { meshes: [meshes[only]], at: [at[only]] }), from, original: k.shape, half, local: world, ...more };
      };
      if (!vertices) {
        // A bullet next to a rock is not worth measuring the rock.
        if (half && Math.max(...half) > ball.radius * 0.15) for (const from of was) { const fit = boxFit(half, boxOf(at, from)); if (fit) better(fit.off, from, { box: fit.box }); }
        // A level or a kit is one file with many objects, and a box for each.
        if (half && meshes.length > 1) for (const from of was) for (const [i, g] of from.entries()) {
          part.copy(g.boundingSphere!).applyMatrix4(places[i]);
          if (center.distanceTo(part.center) > part.radius || Math.max(...half) > part.radius * 2 || Math.hypot(...half) < part.radius * 0.4) continue;
          const fit = boxFit(half, boxOf([at[i]], [g]));
          if (fit) better(fit.off + 0.02, [g], { box: fit.box }, i);
        }
        continue;
      }
      // The points of one mesh, or of all of them in a row.
      for (const from of was) {
        const sizes = from.map(g => g.attributes.position.count * 3), sum = sizes.reduce((a, b) => a + b, 0);
        const orders = sum === vertices.length ? [meshes.map((_, i) => i)] : meshes.map((_, i) => [i]).filter(([i]) => sizes[i] === vertices.length);
        for (const order of orders) {
          const pieces: { i: number; map: THREE.Matrix4 }[] = [];
          let start = 0, off = 0;
          for (const i of order) {
            // Copies share their geometry, so one look at the points is enough for all of them.
            const key = `${from[i].uuid}/${start}`;
            if (!fits.has(key)) fits.set(key, fitAffine(from[i].attributes.position.array, vertices.subarray(start, start + sizes[i]), 1e-3) ?? null);
            const map = fits.get(key);
            start += sizes[i];
            if (!map) break;
            pieces.push({ i, map });
            // How far the collider stands from the mesh, over the mesh's size, and how much larger or smaller it is.
            const { center: c, radius } = from[i].boundingSphere!, a = c.clone().applyMatrix4(map), b = c.clone().applyMatrix4(at[i]);
            const p = new THREE.Vector3().setFromMatrixScale(map), q = new THREE.Vector3().setFromMatrixScale(at[i]);
            off = Math.max(off, a.distanceTo(b) / (radius * at[i].getMaxScaleOnAxis() || 1) + 0.1 * p.divide(q).toArray().reduce((n, v) => n + Math.min(1, Math.abs(1 - Math.abs(v))), 0));
          }
          if (pieces.length === order.length) better(off, from, { pieces });
        }
      }
    }
    if (!best) return;
    const body = k.collider.parent();
    if (body) best.local = this.place(body).invert().multiply(world);
    this.ties.set(k.collider, best);
    return best;
  }

  /** Half the size of a box around a shape whose sizes somebody typed in. */
  private half(s: any): number[] | undefined {
    const { radius: r, halfHeight: h, halfExtents: e } = s;
    return e ? [e.x, e.y, e.z] : h !== undefined && r !== undefined ? [r, h + (s instanceof this.rapier.Capsule ? r : 0), r] : r !== undefined ? [r, r, r] : undefined;
  }

  private shape(tie: Tie): any {
    const { rapier } = this;
    if (tie.pieces) {
      const points: number[] = [], faces: number[] = [], v = new THREE.Vector3();
      for (const { i: which, map } of tie.pieces) {
        const { geometry } = tie.meshes[which], base = points.length / 3, p = geometry.attributes.position, { index } = geometry;
        for (let i = 0; i < p.count; i++) { vertexOf(geometry, i, v).applyMatrix4(map); points.push(v.x, v.y, v.z); }
        if (index) for (let i = 0; i < index.count; i++) faces.push(base + index.getX(i));
        else for (let i = 0; i < p.count; i++) faces.push(base + i);
      }
      const o = tie.original, vertices = Float32Array.from(points);
      if (o instanceof rapier.TriMesh) return new rapier.TriMesh(vertices, Uint32Array.from(faces));
      if (o.borderRadius !== undefined) return new rapier.RoundConvexPolyhedron(vertices, null, o.borderRadius);
      return new rapier.ConvexPolyhedron(vertices, null);
    }
    // Sizes grow with the object's box. The collider's own place moves along with the middle of the box.
    const now = boxOf(tie.at, tie.meshes.map(m => m.geometry));
    return resize(tie.original, now.getSize(new THREE.Vector3()).divide(tie.box!.getSize(new THREE.Vector3())).toArray());
  }
}

/** A box, ball, capsule, cylinder or cone, larger along each direction. */
function resize(o: any, [x, y, z]: number[]): any {
  const out = Object.assign(Object.create(Object.getPrototypeOf(o)), o);
  if (o.halfExtents) out.halfExtents = { x: o.halfExtents.x * x, y: o.halfExtents.y * y, z: o.halfExtents.z * z };
  if (o.radius !== undefined) out.radius = o.radius * (o.halfHeight === undefined ? (x + y + z) / 3 : (x + z) / 2);
  if (o.halfHeight !== undefined) out.halfHeight = o.halfHeight * y;
  return out;
}

const own = new THREE.Matrix4(), part = new THREE.Sphere();

/** Around some shapes, each at its place. */
function boxOf(at: THREE.Matrix4[], geometries: THREE.BufferGeometry[]): THREE.Box3 {
  const box = new THREE.Box3(), v = new THREE.Vector3();
  for (const [i, g] of geometries.entries()) for (let j = 0; j < g.attributes.position.count; j++) box.expandByPoint(vertexOf(g, j, v).applyMatrix4(at[i]));
  return box;
}

/** Boxes, balls and the like have sizes that somebody typed in. One that is close to the object's box is its own. */
function boxFit(half: number[], box: THREE.Box3) {
  const size = box.getSize(new THREE.Vector3()).toArray(), mid = box.getCenter(new THREE.Vector3());
  const ratio = size.map((v, i) => half[i] * 2 / (v || 1e-9)), large = Math.max(...size);
  if (ratio.some(v => v < 0.5 || v > 1.6) || mid.length() > 0.3 * large) return;
  return { box, off: mid.length() / large + ratio.reduce((n, v) => n + Math.abs(1 - v), 0) * 0.1 };
}
