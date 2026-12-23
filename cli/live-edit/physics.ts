// Keeps the game's collision shapes in step with what an edit makes of an object. Works with Rapier, the physics
// library most three.js games use. A shape is changed on its own collider, so the body keeps its place and speed.
import * as THREE from "three/webgpu";
import { fitAffine, vertexOf } from "./swap.ts";
import type { Copy } from "./track.ts";

interface Known { collider: any; shape: any; world: any }
/** A copy with the shapes it had until now, and a ball around them in the world. */
interface Group { copy: Copy; meshes: THREE.Mesh[]; was: THREE.BufferGeometry[]; ball: THREE.Sphere }
/** How a collider's points come from the vertices of some meshes, one map each, in this order. */
interface Tie { copy: Copy; pieces: { mesh: THREE.Mesh; map: THREE.Matrix4 }[] | undefined; box?: THREE.Box3; original: any; from: THREE.BufferGeometry[]; local: THREE.Matrix4 }

export class Colliders {
  /** The game uses a physics library this can follow. */
  known = false;
  private rapier: any;
  private all: Known[] = [];
  private readonly ties = new Map<object, Tie>();

  watch(module: any) {
    const rapier = module?.World ? module : module?.default;
    if (!rapier?.World) return;
    this.rapier = rapier;
    this.known = true;
    const own = this, proto = rapier.World.prototype, create = proto.createCollider;
    proto.createCollider = function (this: unknown, desc: any, parent: unknown) {
      const collider = create.call(this, desc, parent);
      own.all.push({ collider, shape: desc.shape, world: this });
      // One for every bullet: those that are gone go from here too.
      if (own.all.length >= 1024 && Math.log2(own.all.length) % 1 === 0) own.clean();
      return collider;
    };
  }

  /** Follows the new shape of whole copies. `before` is what each reshaped mesh had until now. Returns how many
   *  colliders changed. */
  follow(copies: Copy[], before: Map<THREE.Mesh, THREE.BufferGeometry>, all: Copy[]): number {
    if (!this.known) return 0;
    const groups = all.map((copy): Group => {
      const meshes = [...copy.meshes.values()].map(r => r.deref()).filter(m => !!m) as THREE.Mesh[], was = meshes.map(m => before.get(m) ?? m.geometry), ball = new THREE.Sphere();
      for (const [i, m] of meshes.entries()) {
        m.updateWorldMatrix(true, false);
        if (!was[i].boundingSphere) was[i].computeBoundingSphere();
        const own = was[i].boundingSphere!.clone().applyMatrix4(m.matrixWorld);
        if (i) ball.union(own); else ball.copy(own);
      }
      return { copy, meshes, was, ball };
    }).filter(g => g.meshes.length);
    let changed = 0;
    this.clean();
    for (const k of this.all) {
      let tie = this.ties.get(k.collider);
      if (!tie) { tie = this.tie(k, groups); if (tie) this.ties.set(k.collider, tie); }
      if (!tie || !copies.includes(tie.copy)) continue;
      const group = groups.find(g => g.copy === tie.copy)!;
      const shape = group.meshes.every((m, i) => m.geometry === tie.from[i]) ? tie.original : this.shape(k, tie, group);
      if (!shape) continue;
      k.collider.setShape(shape);
      k.shape = shape;
      if (tie.box) this.recentre(k.collider, tie, group.meshes);
      k.collider.parent()?.wakeUp();
      changed++;
    }
    return changed;
  }

  private clean() {
    this.all = this.all.filter(k => {
      // Asking a collider of a world that the game has freed throws.
      try { if (k.collider.isValid()) return true; } catch { /* gone with its world */ }
      this.ties.delete(k.collider);
      return false;
    });
  }

  /** The collider's place on its body, or in the world when it has none. */
  private local(collider: any): THREE.Matrix4 {
    const body = collider.parent(), world = this.place(collider);
    return body ? this.place(body).invert().multiply(world) : world;
  }

  private base(collider: any, tie: Tie): THREE.Matrix4 {
    const body = collider.parent();
    return body ? this.place(body).multiply(tie.local) : tie.local.clone();
  }

  /** A box that got flatter has its middle lower down. */
  private recentre(collider: any, tie: Tie, meshes: THREE.Mesh[]) {
    const now = this.boxOf(this.base(collider, tie), meshes, meshes.map(m => m.geometry)).getCenter(new THREE.Vector3());
    const at = now.sub(tie.box!.getCenter(new THREE.Vector3())).applyMatrix4(tie.local), t = { x: at.x, y: at.y, z: at.z };
    if (collider.parent()) collider.setTranslationWrtParent(t); else collider.setTranslation(t);
  }

  private place(collider: any): THREE.Matrix4 {
    const t = collider.translation(), r = collider.rotation();
    return new THREE.Matrix4().compose(new THREE.Vector3(t.x, t.y, t.z), new THREE.Quaternion(r.x, r.y, r.z, r.w), new THREE.Vector3(1, 1, 1));
  }

  /** Finds the copy a collider was made for: its points are the mesh's own, at the mesh's place. */
  private tie(k: Known, groups: Group[]): Tie | undefined {
    const world = this.place(k.collider), { vertices } = k.shape ?? {}, center = new THREE.Vector3(), fits = new Map<string, THREE.Matrix4 | null>();
    if (vertices) new THREE.Box3().setFromArray(vertices).getCenter(center);
    center.applyMatrix4(world);
    let best: Tie | undefined, nearest = Infinity;
    for (const { copy, meshes, was, ball } of groups) {
      // Most colliders are walls and floors far away from any copy.
      if (center.distanceTo(ball.center) > ball.radius * 2.5) continue;
      if (!vertices) {
        const fit = this.boxTie(k, world, meshes, was);
        if (fit && fit.off < nearest) { nearest = fit.off; best = { copy, pieces: undefined, box: fit.box, original: k.shape, from: was, local: this.local(k.collider) }; }
        continue;
      }
      // The points of one mesh, or of all of them in a row.
      const sizes = was.map(g => g.attributes.position.count * 3), sum = sizes.reduce((a, b) => a + b, 0);
      const orders = sum === vertices.length ? [meshes.map((_, i) => i)] : meshes.map((_, i) => [i]).filter(([i]) => sizes[i] === vertices.length);
      for (const order of orders) {
        const pieces: { mesh: THREE.Mesh; map: THREE.Matrix4 }[] = [];
        let at = 0, off = 0;
        for (const i of order) {
          // Copies share their geometry, so one look at the points is enough for all of them.
          const key = `${was[i].uuid}/${at}`;
          if (!fits.has(key)) fits.set(key, fitAffine(was[i].attributes.position.array, vertices.subarray(at, at + sizes[i]), 1e-3));
          const map = fits.get(key);
          at += sizes[i];
          if (!map) break;
          pieces.push({ mesh: meshes[i], map });
          // How far the collider stands from the mesh, over the mesh's size.
          was[i].computeBoundingSphere();
          const c = was[i].boundingSphere!, a = c.center.clone().applyMatrix4(map).applyMatrix4(world), b = c.center.clone().applyMatrix4(meshes[i].matrixWorld);
          off = Math.max(off, a.distanceTo(b) / (c.radius * meshes[i].matrixWorld.getMaxScaleOnAxis() || 1));
        }
        if (pieces.length === order.length && off < nearest) { nearest = off; best = { copy, pieces, original: k.shape, from: was, local: this.local(k.collider) }; }
      }
    }
    return nearest < 0.5 ? best : undefined;
  }

  private boxOf(world: THREE.Matrix4, meshes: THREE.Mesh[], geometries: THREE.BufferGeometry[]): THREE.Box3 {
    const back = world.clone().invert(), box = new THREE.Box3(), v = new THREE.Vector3();
    for (const [i, mesh] of meshes.entries()) {
      const m = back.clone().multiply(mesh.matrixWorld), p = geometries[i].attributes.position;
      for (let j = 0; j < p.count; j++) box.expandByPoint(vertexOf(geometries[i], j, v).applyMatrix4(m));
    }
    return box;
  }

  /** Boxes, balls and the like have sizes that somebody typed in. One that is close to the object's box is its own. */
  private boxTie(k: Known, world: THREE.Matrix4, meshes: THREE.Mesh[], was: THREE.BufferGeometry[]) {
    const s = k.shape ?? {}, r = s.radius, h = s.halfHeight;
    const half = s.halfExtents ? [s.halfExtents.x, s.halfExtents.y, s.halfExtents.z] : h !== undefined && r !== undefined ? [r, h + (s instanceof this.rapier.Capsule ? r : 0), r] : r !== undefined ? [r, r, r] : undefined;
    if (!half) return;
    const box = this.boxOf(world, meshes, was), size = box.getSize(new THREE.Vector3()).toArray(), mid = box.getCenter(new THREE.Vector3());
    const ratio = size.map((v, i) => half[i] * 2 / (v || 1e-9)), large = Math.max(...size);
    if (ratio.some(v => v < 0.5 || v > 1.6) || mid.length() > 0.3 * large) return;
    return { box, off: mid.length() / large + ratio.reduce((n, v) => n + Math.abs(1 - v), 0) * 0.1 };
  }

  private shape(k: Known, tie: Tie, { meshes }: { meshes: THREE.Mesh[] }): any {
    const { rapier } = this;
    if (tie.pieces) {
      const points: number[] = [], faces: number[] = [], v = new THREE.Vector3();
      for (const { mesh, map } of tie.pieces) {
        const base = points.length / 3, p = mesh.geometry.attributes.position, { index } = mesh.geometry;
        for (let i = 0; i < p.count; i++) { vertexOf(mesh.geometry, i, v).applyMatrix4(map); points.push(v.x, v.y, v.z); }
        if (index) for (let i = 0; i < index.count; i++) faces.push(base + index.getX(i));
        else for (let i = 0; i < p.count; i++) faces.push(base + i);
      }
      const o = tie.original, vertices = Float32Array.from(points);
      if (o instanceof rapier.TriMesh) return new rapier.TriMesh(vertices, Uint32Array.from(faces));
      if (o.borderRadius !== undefined) return new rapier.RoundConvexPolyhedron(vertices, null, o.borderRadius);
      return new rapier.ConvexPolyhedron(vertices, null);
    }
    // Sizes grow with the object's box. The collider's own place moves along with the middle of the box.
    const now = this.boxOf(this.base(k.collider, tie), meshes, meshes.map(m => m.geometry)), a = tie.box!, o = tie.original;
    const [x, y, z] = now.getSize(new THREE.Vector3()).divide(a.getSize(new THREE.Vector3())).toArray(), flat = (x + z) / 2;
    if (o.halfExtents) return Object.assign(Object.create(Object.getPrototypeOf(o)), o, { halfExtents: { x: o.halfExtents.x * x, y: o.halfExtents.y * y, z: o.halfExtents.z * z } });
    const grown = Object.assign(Object.create(Object.getPrototypeOf(o)), o);
    grown.radius = o.radius * (o.halfHeight === undefined ? (x + y + z) / 3 : flat);
    if (o.halfHeight !== undefined) grown.halfHeight = o.halfHeight * y;
    return grown;
  }
}
