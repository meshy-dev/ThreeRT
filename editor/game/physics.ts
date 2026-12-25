// Keeps the game's collision shapes in step with what an edit makes of an object. Works with Rapier, the physics
// library most three.js games use. A shape is changed on its own collider, so the body keeps its place and speed.
import * as THREE from "three/webgpu";
import { nearest } from "../asset/model.ts";
import { sphereOf } from "./measure.ts";
import { fitAffine, vertexOf } from "./swap.ts";
import type { Copy } from "./track.ts";

/** A collider of the game's. `at` and `turn`: its place on its body, or in the world when it has none. `shape`: what it
 *  has, as far as this knows. `held`: the object that Rapier keeps for it. */
interface Known {
  collider: any; at: THREE.Vector3; turn: THREE.Quaternion; shape: any; held: any;
  tie?: Tie;
  /** While it has the shape of an edit. */
  edit?: Edit;
  /** The game has moved it since the last look. */
  moved?: boolean;
  /** What the game has written to an edited one, and what counted before that. */
  typed?: { shape: any; at?: THREE.Vector3; from: Edit };
}
/** `own` and `at`: the shape and place that the game gave it. `shape`: what the edit has made of it. `shift`: how far the
 *  edit has moved its middle, and `mid`: the middle of the unedited object's box, both along its own axes. */
interface Edit { own: any; at: THREE.Vector3; shape: any; shift: THREE.Vector3; mid: THREE.Vector3 }
/** A copy, or one instance of it, and where its meshes stand. `was`: the shapes that a collider of it may be made from, the
 *  game's first, each with a ball around it in the world. */
interface Group { copy: Copy; meshes: THREE.Mesh[]; n?: number; at: THREE.Matrix4[]; was: { list: THREE.BufferGeometry[]; ball: THREE.Sphere }[]; /** In no scene: a template or a spare. */ away: boolean }
/** What a collider was made for. `pieces`: how its points come from the vertices of the meshes, in this order. `how`: how
 *  its size and place compare with the object's box. */
interface Tie { copy: Copy; meshes: THREE.Mesh[]; n?: number; pieces?: { i: number; map: THREE.Matrix4 }[]; how?: number[] }

/** A mesh, or one instance of it, and where it stands in the world. */
export interface Stand { mesh: THREE.Mesh; n?: number; at: THREE.Matrix4 }
/** What went along with an object: a body that moves by itself and leads it, or something that stands. */
export type Led = "" | "stands" | "leads";
/** What an edit has taken along: where the game had it, where the edit has put it, and the way between. */
interface Carried { own: Place; put: Place; by: THREE.Matrix4 }
interface Place { t: { x: number; y: number; z: number }; r: { x: number; y: number; z: number; w: number } }

/** How many frames a new collider, or one that the game has changed, is looked at. */
const LOOKS = 3;
/** A collider smaller than this share of the ball around an object is not the object's: a bullet next to a rock. */
const SMALL = 0.15;

export class Colliders {
  /** The game uses a physics library this can follow. */
  known = false;
  private rapier: any;
  private all: Known[] = [];
  /** Those that the game has made or given another shape, and how many times meet() still looks at them. */
  private readonly fresh = new Map<Known, number>();
  private readonly of = new WeakMap<object, Known>();
  private busy = false;
  /** How the colliders of an asset compare with its box, where they are not as large as that. */
  private readonly ways = new WeakMap<object, number[][]>();
  /** The instances of a copy, until the game moves them. */
  private readonly crowds = new WeakMap<Copy, { key: string; groups: Group[] }>();
  private readonly original: (g: THREE.BufferGeometry) => THREE.BufferGeometry;

  /** What stands somewhere else for an edit, and how far from where the game has it. A collider can come later than that. */
  elsewhere: () => { stands: Stand[]; by: THREE.Matrix4; seat: { body: Led } }[] = () => [];
  private readonly carried = new WeakMap<object, Carried>();

  /** `original`: the shape the game gave an object, for one that an edit made. */
  constructor(original = (g: THREE.BufferGeometry) => g) { this.original = original; }

  watch(module: any) {
    const rapier = module?.World ? module : module?.default;
    if (!rapier?.World) return;
    this.rapier = rapier;
    this.known = true;
    const own = this, proto = rapier.World.prototype, create = proto.createCollider;
    proto.createCollider = function (this: unknown, desc: any, parent: unknown) {
      const collider = create.call(this, desc, parent), { translation: t, rotation: r } = desc;
      const known: Known = { collider, at: new THREE.Vector3(t?.x, t?.y, t?.z), turn: new THREE.Quaternion(r?.x, r?.y, r?.z, r?.w), shape: desc.shape, held: collider.shape };
      own.all.push(known);
      own.fresh.set(known, LOOKS);
      own.of.set(collider, known);
      // One for every bullet: those that are gone go from here too.
      if (own.all.length >= 1024 && Math.log2(own.all.length) % 1 === 0) own.clean();
      return collider;
    };
    const shapes = rapier.Collider?.prototype ?? {};
    const hook = (name: string, note: (k: Known, value: any) => void) => {
      const set = shapes[name];
      if (set) shapes[name] = function (this: object, ...values: unknown[]) {
        const known = own.of.get(this);
        if (known && !own.busy) {
          note(known, values[0]);
          // One that belonged to nothing until now stays the game's, whatever size it gets.
          if (known.edit || own.fresh.has(known)) own.fresh.set(known, LOOKS);
        }
        return set.apply(this, values);
      };
    };
    for (const name of ["setShape", "setHalfExtents", "setRadius", "setHalfHeight"]) hook(name, () => {});
    // Rapier itself tells a collider's new place on its body only after the next step.
    hook("setTranslationWrtParent", (k, t) => { k.at.set(t.x, t.y, t.z); k.moved = true; });
    hook("setRotationWrtParent", (k, r) => { k.turn.set(r.x, r.y, r.z, r.w); });
    hook("setTranslation", k => { k.moved = true; });
  }

  /** Follows the new shape of whole copies. `before` is what each reshaped mesh had until now. Returns how many
   *  colliders changed. */
  follow(copies: Copy[], before: Map<THREE.Mesh, THREE.BufferGeometry>, all: Copy[]): number {
    if (!this.known) return 0;
    this.clean();
    const was = (m: THREE.Mesh) => before.get(m) ?? m.geometry, groups = this.groups(all, was, Infinity), of = new Set(copies), its = new Set(all);
    let changed = 0;
    for (const k of this.all) {
      if (k.edit && this.fresh.has(k)) this.heed(k, was);
      // Things that waited in one place, as in a pool, may each have got the collider of another.
      if (k.tie && its.has(k.tie.copy) && this.apart(k)) this.release(k);
    }
    const mates = this.mates(), here = groups.filter(g => !g.away);
    for (const k of this.all) {
      // The object of a new one may not have been drawn yet, and what the game has just removed lies where it is.
      const had = k.tie;
      if (!had) this.tie(k, this.fresh.has(k) ? here : groups, mates, of);
      // An object that was cloned from an edited one has the edit already.
      if (k.tie && (!had || of.has(k.tie.copy)) && this.adapt(k)) changed++;
    }
    return changed;
  }

  /** Gives the colliders that the game has made or changed since the last time the edited shape of what they belong to. A
   *  game that knows the size of its crates gives every new one that size. */
  meet(edited: () => Copy[]) {
    if (!this.fresh.size) return;
    const young: Known[] = [], moved = this.elsewhere();
    for (const [k, left] of this.fresh) {
      if (valid(k)) for (const { stands, by, seat } of moved) {
        // It was made for the place where the game thinks its object is.
        const back = by.clone().invert(), home = stands.map(s => ({ ...s, at: back.clone().multiply(s.at) }));
        if (!k.tie && !this.carried.has(k.collider.parent() ?? k.collider) && this.belongs(k, home) && !this.belongs(k, stands)) {
          const led = this.move([k], by, false);
          if (seat.body !== "leads") seat.body = led;
        }
      }
      if (left === 1 || !valid(k)) this.fresh.delete(k); else this.fresh.set(k, left - 1);
      if (!valid(k)) continue;
      if (k.edit) { this.heed(k, m => m.geometry); if (k.edit) this.adapt(k); }
      // Its object may not have been drawn yet, and gets its edit then.
      if (!k.tie) young.push(k);
      if (left === 1) k.typed = undefined;
    }
    if (!young.length) return;
    const groups = this.groups(edited(), m => m.geometry, Math.max(...young.map(k => this.sizeOf(k)))).filter(g => !g.away);
    if (!groups.length) return;
    this.clean();
    const mates = this.mates();
    for (const k of young) { this.tie(k, groups, mates); if (k.tie) this.adapt(k); }
  }

  /** Takes the colliders of some meshes along to where an edit puts those: the body that is theirs, or the colliders alone
   *  where they share one with others. `home`: back to where the game had them. Returns whether there was anything, and
   *  whether that moves by itself. */
  carry(stands: Stand[], by: THREE.Matrix4, home: boolean): Led {
    if (!this.known) return "";
    this.clean();
    return this.move(this.all.filter(k => this.belongs(k, stands)), by, home);
  }

  private move(its: Known[], by: THREE.Matrix4, home: boolean): Led {
    const bodies = new Map<any, Known[]>(), old = (o: any): Place => { const { x, y, z } = o.translation(), r = o.rotation(); return { t: { x, y, z }, r: { x: r.x, y: r.y, z: r.z, w: r.w } }; };
    let led = false;
    /** Where the way takes a body or a collider that has none. The very numbers of the game when it goes back. */
    const next = (o: any): Place => {
      const now = old(o), was = this.carried.get(o), still = was && Object.keys(now.t).every(k => was.put.t[k as "x"] === now.t[k as "x"]);
      const own = still ? was.own : now, way = still ? by.clone().multiply(was.by) : by;
      const to = still && home ? own : placeAt(way.clone().multiply(matrixOf(own.t, own.r)));
      this.carried.set(o, { own, put: to, by: way });
      return to;
    };
    this.busy = true;
    try {
      for (const k of its) {
        const body = k.collider.parent();
        if (body) { bodies.set(body, [...bodies.get(body) ?? [], k]); continue; }
        const { t, r } = next(k.collider), { edit } = k;
        if (edit) edit.at.applyMatrix4(by);
        k.collider.setTranslation(t);
        k.collider.setRotation(r);
        this.carried.get(k.collider)!.put = old(k.collider);
        this.place(k);
        if (home) this.carried.delete(k.collider);
      }
      for (const [body, mine] of bodies) {
        // One that is gone still names the body that it had. Another level's world counts its bodies from the start too.
        const others = this.all.filter(k => !mine.includes(k) && k.collider.parent() === body && valid(k));
        if (others.every(k => !k.tie && k.collider.isSensor())) {
          const { t, r } = next(body);
          body.setTranslation(t, true);
          body.setRotation(r, true);
          this.carried.get(body)!.put = old(body);
          if (home) this.carried.delete(body);
          led ||= !body.isFixed();
          continue;
        }
        // One body holds the whole level.
        const at = matrixOf(body.translation(), body.rotation()), way = at.clone().invert().multiply(by).multiply(at);
        for (const k of mine) {
          const { t, r } = placeAt(way.clone().multiply(matrixOf(k.at, k.turn)));
          if (k.edit) k.edit.at.applyMatrix4(way);
          k.at.set(t.x, t.y, t.z);
          k.turn.set(r.x, r.y, r.z, r.w);
          k.collider.setTranslationWrtParent(t);
          k.collider.setRotationWrtParent(r);
        }
      }
    } finally { this.busy = false; }
    return led ? "leads" : its.length ? "stands" : "";
  }

  /** Whether a collider is that of some meshes: tied to one of them, as large as they are where they are, or a rough one
   *  of a thing that stands still, right inside them. */
  private belongs(k: Known, stands: Stand[]): boolean {
    const { tie, collider } = k;
    if (tie) return tie.meshes.some(m => stands.some(s => s.mesh === m && (s.n === undefined || s.n === tie.n)));
    // A height field is the ground, whatever stands in its middle.
    const shape = this.read(k);
    if (!shape.vertices && !this.half(shape)) return false;
    const body = collider.parent(), box = this.around(k), size = box.getSize(new THREE.Vector3()), mid = box.getCenter(new THREE.Vector3());
    const each = stands.map(s => boxOf([s.at], [s.mesh.geometry])), whole = each.reduce((a, b) => a.union(b), new THREE.Box3()), large = whole.getSize(new THREE.Vector3()), center = whole.getCenter(new THREE.Vector3());
    if (!whole.clone().expandByScalar(0.05 * large.length()).containsPoint(mid)) return false;
    // Somebody who stands next to a lamp post is about as large. What moves by itself has its object where its body is.
    if (body && !body.isFixed()) {
      const { x, z } = body.translation(), close = 0.02 + 0.02 * large.length(), off = (at: THREE.Vector3) => Math.hypot(at.x - x, at.z - z) <= close, p = new THREE.Vector3();
      const there = off(center) || stands.some(s => { if (s.n !== undefined) return off(p.setFromMatrixPosition(s.at)); for (let o: THREE.Object3D | null = s.mesh; o && !(o as THREE.Scene).isScene; o = o.parent) if (off(p.setFromMatrixPosition(o.matrixWorld))) return true; return false; });
      return there && size.toArray().every((v, i) => v <= 1.6 * large.getComponent(i) + close);
    }
    if (collider.isSensor()) return size.toArray().every((v, i) => v <= 4 * Math.max(large.getComponent(i), 0.25 * large.length()));
    const fits = (b: THREE.Box3) => { const s = b.getSize(new THREE.Vector3()), most = Math.max(s.x, s.y, s.z); return [0, 1, 2].every(i => { const by = size.getComponent(i) / Math.max(s.getComponent(i), 0.02 * most); return by >= 0.5 && by <= 1.6; }) && mid.distanceTo(b.getCenter(new THREE.Vector3())) <= 0.3 * most; };
    if (fits(whole) || each.some(fits)) return true;
    if (!size.toArray().every((v, i) => v <= 1.05 * large.getComponent(i)) || Math.hypot(mid.x - center.x, mid.z - center.z) > 0.25 * Math.max(large.x, large.z)) return false;
    // A rough one right inside, or that of a rock at the foot of the tree.
    const at = new THREE.Matrix4(), its = (m: THREE.Mesh, n?: number) => stands.some(s => s.mesh === m && (s.n === undefined || s.n === n));
    let top: THREE.Object3D = stands[0].mesh, others = false;
    while (top.parent) top = top.parent;
    top.traverseVisible(o => {
      const m = o as THREE.Mesh, many = (m as THREE.InstancedMesh).isInstancedMesh ? m as THREE.InstancedMesh : undefined;
      if (m.isMesh && m.geometry?.attributes.position?.count) for (let n = 0; !others && n < (many?.count ?? 1); n++) {
        if (many) { many.getMatrixAt(n, at); at.premultiply(m.matrixWorld); } else at.copy(m.matrixWorld);
        others = !its(m, many && n) && fits(boxOf([at], [m.geometry]));
      }
    });
    return !others;
  }

  /** The box in the world around a collider. */
  private around(k: Known): THREE.Box3 {
    const s = this.read(k), at = this.place(k), box = new THREE.Box3(), v = new THREE.Vector3();
    if (s.vertices) { for (let i = 0; i < s.vertices.length; i += 3) box.expandByPoint(v.fromArray(s.vertices, i).applyMatrix4(at)); return box; }
    const [x, y, z] = this.half(s) ?? [0, 0, 0];
    return new THREE.Box3(new THREE.Vector3(-x, -y, -z), new THREE.Vector3(x, y, z)).applyMatrix4(at);
  }

  /** `size`: of the largest collider in question. What is too large for all of them is left out. */
  private groups(copies: Copy[], before: (m: THREE.Mesh) => THREE.BufferGeometry, size: number): Group[] {
    const out: Group[] = [];
    for (const copy of copies) {
      const meshes = [...copy.meshes.values()].map(r => r.deref()).filter(m => !!m) as THREE.Mesh[], crowd = meshes.filter(isMany);
      if (!meshes.length || crowd.some(m => !m.count)) continue;
      const now = meshes.map(before), home = now.map(g => this.original(g)), lists = now.every((g, i) => g === home[i]) ? [home] : [home, now];
      let top: THREE.Object3D = meshes[0];
      while (top.parent) top = top.parent;
      for (const m of meshes) m.updateWorldMatrix(true, false);
      if (Math.min(...home.map((g, i) => sphereOf(g).radius * meshes[i].matrixWorld.getMaxScaleOnAxis() * (isMany(meshes[i]) ? smallest(meshes[i] as THREE.InstancedMesh) : 1))) * SMALL > size) continue;
      const group = (n?: number): Group => {
        const at = placesOf({ meshes, n });
        return { copy, meshes, n, at, was: lists.map(list => ({ list, ball: around(list, at) })), away: !(top as THREE.Scene).isScene };
      };
      if (!crowd.length) { out.push(group()); continue; }
      const key = [...crowd.flatMap(m => [m.instanceMatrix.version, m.count]), ...meshes.flatMap(m => m.matrixWorld.elements), ...lists.flat().map(g => g.uuid)].join();
      let known = this.crowds.get(copy);
      if (known?.key !== key) this.crowds.set(copy, known = { key, groups: Array.from({ length: Math.max(...crowd.map(m => m.count)) }, (_, n) => group(n)) });
      for (const g of known.groups) out.push(g);
    }
    return out;
  }

  private clean() { this.all = this.all.filter(valid); }

  /** How many colliders each copy has, or each instance of it. */
  private mates(): (g: Pick<Tie, "copy" | "n">, more?: number) => number {
    const count = new Map<Copy, Map<number | undefined, number>>(), of = ({ copy, n }: Pick<Tie, "copy" | "n">, more = 0) => {
      const own = count.get(copy) ?? new Map<number | undefined, number>(), now = (own.get(n) ?? 0) + more;
      if (more) count.set(copy, own.set(n, now));
      return now;
    };
    for (const { tie } of this.all) if (tie) of(tie, 1);
    return of;
  }

  /** Whether a collider has left its object. A picture can be some steps behind. */
  private apart(k: Known): boolean {
    const { meshes, n } = k.tie!;
    // A character may walk on its bones, and leave its mesh where it was. A spare has no place.
    if (meshes.some(m => (m as THREE.SkinnedMesh).isSkinnedMesh || !inScene(m))) return false;
    for (const m of meshes) m.updateWorldMatrix(true, false);
    const ball = around(meshes.map(m => this.original(m.geometry)), placesOf({ meshes, n })), v = k.collider.parent()?.linvel();
    return middleOf(k.edit?.own ?? k.shape).applyMatrix4(this.place(k, k.edit?.at)).distanceTo(ball.center) > 0.75 * ball.radius + (v ? Math.hypot(v.x, v.y, v.z) * 0.05 : 0);
  }

  /** Gives a collider back to the game. */
  private release(k: Known) {
    if (k.edit) this.write(k, k.edit.own, k.edit.at);
    k.edit = k.typed = k.tie = undefined;
  }

  /** The shape that a collider has now. Sizes that a game sets one by one are not in the object that Rapier keeps. */
  private read(k: Known): any {
    const { collider } = k, held = collider.shape, s = held === k.held ? k.shape : held, now = sizesOf(s);
    const live: Record<string, unknown> = { ...(s.halfExtents && collider.halfExtents?.()), radius: collider.radius?.(), halfHeight: collider.halfHeight?.() };
    const changed = Object.keys(now).filter(n => typeof live[n] === "number" && differ(now[n], live[n] as number));
    for (const n of changed) now[n] = live[n] as number;
    k.held = held;
    return k.shape = changed.length ? withSizes(s, now) : s;
  }

  /** The boxes around some shapes of its object, from where a collider stands. */
  private boxes(k: Known, at: THREE.Vector3, lists: THREE.BufferGeometry[][]): THREE.Box3[] {
    const back = this.place(k, at).invert(), places = placesOf(k.tie!).map(m => back.clone().multiply(m));
    return lists.map(list => boxOf(places, list));
  }

  /** The game has written to an edited collider: numbers of its own, or some that it has worked out from the edit's. What is
   *  on screen tells which, but may be a frame behind. So this comes to its answer anew at every look. `looks`: the shape on
   *  screen then. */
  private heed(k: Known, looks: (m: THREE.Mesh) => THREE.BufferGeometry) {
    const { edit, tie } = k as Known & { edit: Edit; tie: Tie }, now = this.read(k), old = sizesOf(edit.shape), sized = Object.entries(sizesOf(now)).some(([n, v]) => differ(v, old[n]));
    this.place(k);
    if (now.constructor !== edit.shape.constructor || now.vertices !== edit.shape.vertices) { k.edit = k.typed = k.tie = undefined; return; }
    if (sized || k.moved) k.typed = { shape: now, at: k.moved ? k.at.clone() : undefined, from: edit };
    k.moved = false;
    if (!k.typed) return;
    const { shape, at, from } = k.typed, own = sizesOf(from.own), was = sizesOf(from.shape), set = sizesOf(shape);
    let place = from.at;
    if (!tie.pieces) {
      const meshes = tie.meshes.map(m => { m.updateWorldMatrix(true, false); return looks(m); }), [plain, shown] = this.boxes(k, at ?? k.at, [meshes.map(g => this.original(g)), meshes]);
      const half = this.half(shape)!, fits = (box: THREE.Box3) => box.getSize(new THREE.Vector3()).toArray().every((v, i) => Math.abs(half[i] * 2 / v - 1) < 0.02), derived = fits(shown) && !fits(plain);
      for (const n in set) own[n] = !differ(set[n], was[n]) ? own[n] : derived ? set[n] * own[n] / was[n] : set[n];
      // A game that moves it from where it is takes the edit's part of that along.
      const mid = plain.getCenter(new THREE.Vector3()), carried = mid.clone().add(from.shift).distanceTo(from.mid) < mid.distanceTo(from.mid);
      if (at) place = carried ? at.clone().sub(from.shift.clone().applyQuaternion(k.turn)) : at;
    } else if (at) place = at;
    k.edit = { ...from, own: withSizes(from.own, own), at: place };
  }

  /** Gives a collider the shape that its object has now. */
  private adapt(k: Known): boolean {
    const tie = k.tie!, now = tie.meshes.map(m => m.geometry), home = now.map(g => this.original(g)), { edit } = k;
    if (now.every((g, i) => g === home[i])) {
      if (!edit) return false;
      k.edit = k.typed = undefined;
      return this.write(k, edit.own, edit.at);
    }
    this.place(k);
    const own = edit?.own ?? this.read(k), at = edit?.at ?? k.at.clone(), shift = new THREE.Vector3(), mid = new THREE.Vector3();
    let shape: any;
    if (tie.pieces) shape = this.hull(tie.pieces, now, own);
    else {
      // Sizes grow with the object's box, and the collider's own place moves along: a box that got flatter has its middle
      // lower down.
      const [was, is] = this.boxes(k, at, [home, now]), by = ratio(is, was);
      was.getCenter(mid);
      is.getCenter(shift).sub(mid.clone().multiply(by));
      shape = resize(own, by);
    }
    k.edit = { own, at, shape, shift, mid };
    return this.write(k, shape, at.clone().add(shift.clone().applyQuaternion(k.turn)));
  }

  private write(k: Known, shape: any, at: THREE.Vector3): boolean {
    const { collider } = k, was = this.read(k), old = sizesOf(was), body = collider.parent();
    this.place(k);
    const other = was.vertices !== shape.vertices || Object.entries(sizesOf(shape)).some(([n, v]) => differ(v, old[n])), moved = at.distanceTo(k.at) > 1e-6, t = { x: at.x, y: at.y, z: at.z };
    this.busy = true;
    try {
      if (other) collider.setShape(shape);
      if (moved) if (body) collider.setTranslationWrtParent(t); else collider.setTranslation(t);
    } finally { this.busy = false; }
    k.shape = shape;
    k.held = collider.shape;
    k.at = at.clone();
    if (other || moved) body?.wakeUp();
    return other || moved;
  }

  /** Where a collider is in the world, or would be with another place on its body. */
  private place(k: Known, at = k.at): THREE.Matrix4 {
    const { collider } = k, body = collider.parent();
    if (body) return matrixOf(body.translation(), body.rotation()).multiply(matrixOf(at, k.turn));
    const t = collider.translation(), r = collider.rotation();
    if (at === k.at) at.set(t.x, t.y, t.z);
    k.turn.set(r.x, r.y, r.z, r.w);
    return matrixOf(at, r);
  }

  /** Half the size of a collider, or no limit for one that is made of points. */
  private sizeOf(k: Known): number { const s = this.read(k); return s.vertices ? Infinity : Math.max(0, ...this.half(s) ?? []); }

  /** Finds the copy a collider was made for: its points are the mesh's own, or it is as large as the object, at the
   *  object's place. One that is only about as large is taken for the object's when an edit finds the two together, or
   *  when it is like one of those. `of`: the copies that an edit changes now. */
  private tie(k: Known, groups: Group[], mates: ReturnType<Colliders["mates"]>, of?: Set<Copy>) {
    const size = this.sizeOf(k), world = this.place(k), { vertices } = k.shape, half = vertices ? undefined : this.half(k.shape), center = middleOf(k.shape).applyMatrix4(world);
    // Most colliders are walls and floors far away from any copy.
    const close = size ? groups.filter(({ was }) => was.some(({ ball }) => center.distanceTo(ball.center) <= ball.radius * 1.5)) : [];
    if (!close.length) return;
    const back = world.clone().invert(), fits = new Map<string, THREE.Matrix4 | null>();
    let best: { tie: Tie; from: THREE.BufferGeometry[]; edited: boolean; loose: boolean; mates: number } | undefined, nearest = 0.5;
    for (const { copy, meshes, n, was, at: places, away } of close) {
      // Two at the same place: the one that is on screen, and that has no collider yet.
      const at = places.map(m => back.clone().multiply(m)), extra = away ? 0.25 : 0, others = mates({ copy, n });
      const better = (off: number, from: THREE.BufferGeometry[], edited: boolean, more: Pick<Tie, "pieces" | "how"> & { loose?: boolean }, only?: number) => {
        if (off + extra >= nearest + (best && others < best.mates ? 0.01 : 0)) return;
        nearest = Math.min(nearest, off + extra);
        const { loose = false, ...rest } = more;
        best = { tie: { copy, n, meshes: only === undefined ? meshes : [meshes[only]], ...rest }, from, edited, loose, mates: others };
      };
      let whole = false;
      for (const [l, { list: from, ball }] of was.entries()) if (half) {
        if (size < ball.radius * SMALL) continue;
        const fit = boxFit(half, boxOf(at, from));
        // Somebody always stands in a field of grass, areas for hits are larger than who they are for, and a template
        // that was never on screen lies where the game begins.
        if (!fit || fit.loose && (l || away || n !== undefined || k.collider.isSensor() || !of?.has(copy) && !this.ways.get(copy.asset ?? copy)?.some(w => alike(w, fit.how)))) continue;
        whole = true;
        better(fit.off, from, l > 0, fit);
      }
      // A level or a kit is one file with many objects, and a box for each.
      if (half && !whole && meshes.length > 1) for (const [l, { list: from }] of was.entries()) for (const [i, g] of from.entries()) {
        if (center.distanceTo(part.copy(sphereOf(g)).applyMatrix4(places[i]).center) > size) continue;
        const fit = boxFit(half, boxOf([at[i]], [g]));
        if (fit && !fit.loose) better(fit.off + 0.02, [g], l > 0, fit, i);
      }
      if (!vertices) continue;
      // The points of one mesh, or of all of them in a row.
      for (const [l, { list: from }] of was.entries()) {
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
            const { center: c, radius } = sphereOf(from[i]), a = c.clone().applyMatrix4(map), b = c.clone().applyMatrix4(at[i]);
            const p = new THREE.Vector3().setFromMatrixScale(map), q = new THREE.Vector3().setFromMatrixScale(at[i]);
            off = Math.max(off, a.distanceTo(b) / (radius * at[i].getMaxScaleOnAxis() || 1) + 0.1 * p.divide(q).toArray().reduce((n, v) => n + Math.min(1, Math.abs(1 - Math.abs(v))), 0));
          }
          if (pieces.length === order.length) better(off, from, l > 0, { pieces });
        }
        // The same with its vertices joined, or taken apart, where the mesh is.
        if (!best) for (const [i, g] of from.entries()) if (samePlaces(g, at[i], vertices)) better(0.2, from, l > 0, { pieces: [{ i, map: at[i] }] });
      }
    }
    if (!best) return;
    const { tie, from, edited, loose } = best, key = tie.copy.asset ?? tie.copy;
    k.tie = tie;
    mates(tie, 1);
    if (loose) this.ways.set(key, [...this.ways.get(key) ?? [], tie.how!].slice(-16));
    if (!edited) return;
    // The game has worked it out from the edited picture. This is what it would have made of the unedited one.
    const at = k.at.clone(), shape = k.shape, home = from.map(g => this.original(g)), shift = new THREE.Vector3(), mid = new THREE.Vector3();
    if (tie.pieces) { k.edit = { own: this.hull(tie.pieces, home, shape), at, shape, shift, mid }; return; }
    const [was, is] = this.boxes(k, at, [home, from]), by = ratio(was, is);
    is.getCenter(shift).multiply(by).sub(was.getCenter(mid));
    k.edit = { own: resize(shape, by), at: at.sub(shift.clone().applyQuaternion(k.turn)), shape, shift, mid: mid.add(shift) };
  }

  /** Half the size of a box around a shape whose sizes somebody typed in. */
  private half(s: any): number[] | undefined {
    const { radius: r, halfHeight: h, halfExtents: e } = s;
    return e ? [e.x, e.y, e.z] : h !== undefined && r !== undefined ? [r, h + (s.type === CAPSULE ? r : 0), r] : r !== undefined ? [r, r, r] : undefined;
  }

  /** A shape from the points of some meshes, of the same kind as `like`. */
  private hull(pieces: NonNullable<Tie["pieces"]>, geometries: THREE.BufferGeometry[], like: any): any {
    const { rapier } = this, points: number[] = [], faces: number[] = [], v = new THREE.Vector3();
    for (const { i: which, map } of pieces) {
      const geometry = geometries[which], base = points.length / 3, p = geometry.attributes.position, { index } = geometry;
      for (let i = 0; i < p.count; i++) { vertexOf(geometry, i, v).applyMatrix4(map); points.push(v.x, v.y, v.z); }
      if (index) for (let i = 0; i < index.count; i++) faces.push(base + index.getX(i));
      else for (let i = 0; i < p.count; i++) faces.push(base + i);
    }
    const vertices = Float32Array.from(points);
    if (like instanceof rapier.TriMesh) return new rapier.TriMesh(vertices, Uint32Array.from(faces), like.flags);
    if (like.borderRadius !== undefined) return new rapier.RoundConvexPolyhedron(vertices, null, like.borderRadius);
    return new rapier.ConvexPolyhedron(vertices, null);
  }
}

const matrixOf = (t: any, r: any) => new THREE.Matrix4().compose(new THREE.Vector3(t.x, t.y, t.z), new THREE.Quaternion(r.x, r.y, r.z, r.w), new THREE.Vector3(1, 1, 1));
function placeAt(m: THREE.Matrix4): Place {
  const t = new THREE.Vector3(), r = new THREE.Quaternion();
  m.decompose(t, r, new THREE.Vector3());
  return { t: { x: t.x, y: t.y, z: t.z }, r: { x: r.x, y: r.y, z: r.z, w: r.w } };
}

/** Whether some points are those of a shape in another order, however often each of them comes. */
function samePlaces(g: THREE.BufferGeometry, map: THREE.Matrix4, points: Float32Array): boolean {
  const box = new THREE.Box3().setFromArray(points), own = boxOf([map], [g]), step = box.min.distanceTo(box.max) * 1e-3;
  if (!(box.min.distanceTo(own.min) <= step && box.max.distanceTo(own.max) <= step)) return false;
  const p = g.attributes.position, at = new Float32Array(p.count * 3), v = new THREE.Vector3(), none = new Float32Array(Math.max(at.length, points.length));
  for (let i = 0; i < p.count; i++) vertexOf(g, i, v).applyMatrix4(map).toArray(at, i * 3);
  return nearest(at, { index: Uint32Array.from({ length: p.count }, (_, i) => i), normal: none }, points, none).every((to, i) => Math.hypot(at[to * 3] - points[i * 3], at[to * 3 + 1] - points[i * 3 + 1], at[to * 3 + 2] - points[i * 3 + 2]) <= step);
}

/** Rapier breaks down for good when a collider that is gone is asked for anything else, and throws when its world is. */
function valid({ collider }: Known): boolean { try { return collider.isValid(); } catch { return false; } }

const isMany = (m: THREE.Mesh): m is THREE.InstancedMesh => !!(m as THREE.InstancedMesh).isInstancedMesh;
function inScene(m: THREE.Object3D): boolean { while (m.parent) m = m.parent; return !!(m as THREE.Scene).isScene; }

/** How much the smallest of many instances is scaled. */
const least = new WeakMap<THREE.InstancedMesh, { version: number; count: number; by: number }>();
function smallest(mesh: THREE.InstancedMesh): number {
  const { instanceMatrix: { array: a, version }, count } = mesh;
  let known = least.get(mesh);
  if (known?.version !== version || known.count !== count) {
    least.set(mesh, known = { version, count, by: Infinity });
    for (let i = 0; i < count * 16; i += 16) known.by = Math.min(known.by, Math.max(a[i] ** 2 + a[i + 1] ** 2 + a[i + 2] ** 2, a[i + 4] ** 2 + a[i + 5] ** 2 + a[i + 6] ** 2, a[i + 8] ** 2 + a[i + 9] ** 2 + a[i + 10] ** 2));
    known.by = Math.sqrt(known.by);
  }
  return known.by;
}

/** Where some meshes stand, or one instance of each. */
function placesOf({ meshes, n }: Pick<Tie, "meshes" | "n">): THREE.Matrix4[] {
  return meshes.map(m => {
    const at = m.matrixWorld.clone();
    if (n !== undefined && isMany(m)) { m.getMatrixAt(Math.min(n, m.count - 1), own); at.multiply(own); }
    return at;
  });
}
/** A ball around some shapes, each at its place. */
function around(geometries: THREE.BufferGeometry[], at: THREE.Matrix4[]): THREE.Sphere {
  const ball = new THREE.Sphere();
  for (const [i, g] of geometries.entries()) { part.copy(sphereOf(g)).applyMatrix4(at[i]); if (ball.isEmpty()) ball.copy(part); else ball.union(part); }
  return ball;
}
/** The middle of a shape, from where it stands. */
const middleOf = (s: any) => s.vertices ? new THREE.Box3().setFromArray(s.vertices).getCenter(new THREE.Vector3()) : new THREE.Vector3();

/** The sizes of a box, ball, capsule, cylinder or cone, by name. */
function sizesOf({ halfExtents: e, radius, halfHeight }: any): Record<string, number> {
  return { ...(e && { x: e.x, y: e.y, z: e.z }), ...(radius !== undefined && { radius }), ...(halfHeight !== undefined && { halfHeight }) };
}
function withSizes(s: any, { x, y, z, ...rest }: Record<string, number>): any {
  return Object.assign(Object.create(Object.getPrototypeOf(s)), s, rest, s.halfExtents && { halfExtents: { x, y, z } });
}
const differ = (a: number, b: number) => !(Math.abs(a - b) <= 1e-4 * Math.max(Math.abs(a), 1e-3));
/** Rapier's number for a capsule, which has round ends on top of its height. */
const CAPSULE = 2;

/** Such a shape, larger along each direction. */
function resize(s: any, { x, y, z }: THREE.Vector3): any {
  const out = sizesOf(s);
  if (s.halfExtents) { out.x *= x; out.y *= y; out.z *= z; }
  if (s.radius !== undefined) out.radius *= s.halfHeight === undefined ? Math.cbrt(x * y * z) : Math.sqrt(x * z);
  if (s.type === CAPSULE) {
    // With its ends it is as high as the object, or it would stand in the ground.
    const high = (s.halfHeight + s.radius) * y;
    out.radius = Math.min(out.radius, high);
    out.halfHeight = high - out.radius;
  } else if (s.halfHeight !== undefined) out.halfHeight *= y;
  return withSizes(s, out);
}

/** How much larger one box is than another. A flat one has nothing to grow by, and nothing gets quite as flat as that. */
function ratio(a: THREE.Box3, b: THREE.Box3): THREE.Vector3 {
  const p = a.getSize(new THREE.Vector3()), q = b.getSize(new THREE.Vector3()), by = (u: number, v: number) => v > 1e-9 ? Math.max(u / v, 1e-3) : 1;
  return new THREE.Vector3(by(p.x, q.x), by(p.y, q.y), by(p.z, q.z));
}

const own = new THREE.Matrix4(), part = new THREE.Sphere();

/** Around some shapes, each at its place. What only moves about is measured once. */
const measured = new WeakMap<THREE.BufferGeometry, { turn: number[]; points: unknown; version: number; box: THREE.Box3 }>();
export function boxOf(at: THREE.Matrix4[], geometries: THREE.BufferGeometry[]): THREE.Box3 {
  const out = new THREE.Box3(), v = new THREE.Vector3();
  for (const [i, g] of geometries.entries()) {
    const turn = at[i].elements.slice(0, 11), points = g.attributes.position as THREE.BufferAttribute, { version } = points;
    let known = measured.get(g);
    if (known?.points !== points || known.version !== version || known.turn.some((e, j) => Math.abs(e - turn[j]) > 1e-6)) {
      const box = new THREE.Box3(), still = at[i].clone().setPosition(0, 0, 0);
      for (let j = 0; j < points.count; j++) box.expandByPoint(vertexOf(g, j, v).applyMatrix4(still));
      measured.set(g, known = { turn, points, version, box });
    }
    out.union(known.box.clone().translate(v.setFromMatrixPosition(at[i])));
  }
  return out;
}

/** Boxes, balls and the like have sizes that somebody typed in. One that is close to the object's box may be its own.
 *  `loose`: about, and no more than that. */
function boxFit(half: number[], box: THREE.Box3) {
  const size = box.getSize(new THREE.Vector3()).toArray(), mid = box.getCenter(new THREE.Vector3());
  const by = size.map((v, i) => half[i] * 2 / (v || 1e-9)), large = Math.max(...size), away = mid.length() / large;
  if (by.some(v => v < 0.5 || v > 1.6) || away > 0.3) return;
  return { how: [...by, ...mid.divideScalar(large).toArray()], off: away + by.reduce((n, v) => n + Math.abs(1 - v), 0) * 0.1, loose: away > 0.05 || by.some(v => Math.abs(1 - v) > 0.05) };
}
const alike = (a: number[], b: number[]) => a.every((v, i) => Math.abs(v - b[i]) < 0.05);
