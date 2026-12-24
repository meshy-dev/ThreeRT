// Where the game's objects stand: puts one somewhere else for an edit, and works out how far it has to go to a place that
// the player has pointed at.
//
// An object that the game leaves alone gets its new place as the game itself would give it one, so rules that ask the
// object where it is go by it. A value that the game sets anew all the time stays the game's: the way is then added when
// three.js puts the object's matrix together. Undo gives back the very numbers that the game had written.
import * as THREE from "three/webgpu";
import type { Vec3 } from "../asset/model.ts";
import { OBJECT, applies, shapes, wayOf, type Step, type Thing } from "../asset/plan.ts";
import { frames } from "./frames.ts";
import { boxOf, type Colliders, type Stand } from "./physics.ts";
import { vertexOf } from "./swap.ts";
import { partId, type Asset, type Copy, type Tracker } from "./track.ts";

const isMany = (m: THREE.Object3D): m is THREE.InstancedMesh => !!(m as THREE.InstancedMesh).isInstancedMesh;
const isScene = (o: THREE.Object3D | null): boolean => !!(o as THREE.Scene | null)?.isScene;
const UP = new THREE.Vector3(0, 1, 0);

// ------------------------------------------------------------------------------------------------ what moves as one

/** The meshes that can be seen under an object, and where they stand. */
export function standing(object: THREE.Object3D): Stand[] {
  const out: Stand[] = [];
  object.updateWorldMatrix(true, true);
  object.traverseVisible(o => { const m = o as THREE.Mesh; if (m.isMesh && m.geometry?.attributes.position?.count) out.push({ mesh: m, at: m.matrixWorld.clone() }); });
  return out;
}
/** One of many instances, with what the game draws at its place in the same way: the leaves of the tree whose trunk it is. */
function oneOf(mesh: THREE.InstancedMesh, n: number): Stand[] {
  const place = (m: THREE.InstancedMesh) => { const own = new THREE.Matrix4(); m.updateWorldMatrix(true, false); m.getMatrixAt(n, own); return own.premultiply(m.matrixWorld); };
  const at = place(mesh), size = boxOf([at], [mesh.geometry]).getSize(new THREE.Vector3()).length(), here = new THREE.Vector3().setFromMatrixPosition(at), there = new THREE.Vector3();
  const mates = (mesh.parent?.children ?? []).filter(o => o !== mesh && o.visible && isMany(o) && o.count === mesh.count) as THREE.InstancedMesh[];
  return [{ mesh, n, at }, ...mates.map(m => ({ mesh: m, n, at: place(m) })).filter(s => here.distanceTo(there.setFromMatrixPosition(s.at)) < size)];
}

/** Around some meshes, and where they touch the ground: the middle of what is lowest. */
interface Extent { box: THREE.Box3; foot: THREE.Vector3 }
function extentOf(stands: Stand[]): Extent {
  const box = new THREE.Box3(), foot = new THREE.Box3(), v = new THREE.Vector3(), own = new THREE.Matrix4();
  const points = (each: (p: THREE.Vector3) => void) => {
    for (const { mesh, at, n } of stands) {
      const { count } = mesh.geometry.attributes.position, skin = (mesh as THREE.SkinnedMesh).isSkinnedMesh, many = isMany(mesh) && n === undefined ? mesh : undefined;
      const some = Math.max(1, many ? Math.ceil(many.count / 500) : 1), step = Math.max(1, Math.ceil(count * (many ? Math.ceil(many.count / some) : 1) / 6000));
      for (let k = 0; k < (many?.count ?? 1); k += some) {
        const world = many ? (many.getMatrixAt(k, own), own.premultiply(at)) : at;
        for (let i = 0; i < count; i += step) each((skin ? mesh.getVertexPosition(i, v) : vertexOf(mesh.geometry, i, v)).applyMatrix4(world));
      }
    }
  };
  points(p => box.expandByPoint(p));
  const low = box.min.y + 0.06 * (box.max.y - box.min.y);
  points(p => { if (p.y <= low) foot.expandByPoint(p); });
  return { box, foot: foot.getCenter(new THREE.Vector3()).setY(box.min.y) };
}

/** Something that the clicked mesh is, or is in, and that can move as one. */
export interface Rung { name: string; thing: Thing; stands: Stand[]; extent: Extent; object: THREE.Object3D; label: string }

/** From the clicked mesh up to the scene, whatever has more in it than what is below. `nth`: the clicked instance. */
export function ladder(mesh: THREE.Mesh, part: string, nth?: number): Rung[] {
  const steps: { up: number; object: THREE.Object3D; stands: Stand[]; nth?: number }[] = [];
  if (nth !== undefined && isMany(mesh) && mesh.count > 1) steps.push({ up: 0, object: mesh, nth, stands: oneOf(mesh, nth) });
  for (let object: THREE.Object3D | null = mesh, up = 0, last = 0; object && !isScene(object) && up < 12; object = object.parent, up++) {
    const stands = standing(object), { length } = stands, e = object.matrix.elements;
    // A clicked mesh is there even when the game has just hidden it.
    if (!length) stands.push({ mesh, at: mesh.matrixWorld.clone() });
    // Groups with the same in them: the outermost one that somebody has put anywhere is the object that the game knows.
    if (up && length === last) { if (object.position.lengthSq() || !object.matrixAutoUpdate && Math.hypot(e[12], e[13], e[14])) Object.assign(steps.at(-1)!, { up, object }); }
    else steps.push({ up, object, stands });
    last = length;
  }
  const rungs = steps.map(s => ({ ...s, extent: extentOf(s.stands) })), long = (r: { extent: Extent }) => r.extent.box.getSize(new THREE.Vector3()).length();
  let main = 0;
  // Several things are one object when they touch and are not much larger together than what was clicked.
  while (rungs[main].nth === undefined && rungs[main + 1] && rungs[main + 1].stands.length <= 200 && long(rungs[main + 1]) <= 6 * long(rungs[main]) && touching(rungs[main + 1])) main++;
  const count = { piece: 0, group: 0 }, number = (kind: "piece" | "group") => kind + (++count[kind] > 1 ? count[kind] : "");
  return rungs.slice(0, main + 4).map(({ up, object, stands, nth, extent }, i) => {
    const { min, max } = extent.box, about = new THREE.Vector3((min.x + max.x) / 2, min.y, (min.z + max.z) / 2).applyMatrix4((nth === undefined ? object.matrixWorld : stands[0].at).clone().invert());
    return { name: i === main ? OBJECT : number(i < main ? "piece" : "group"), object, stands, extent, label: object.name,
      thing: { part, up, ...(nth === undefined ? {} : { nth }), about: about.toArray().map(v => Math.round(v * 1e5) / 1e5) as Vec3 } };
  });
}

/** Whether the things right under a group hang together, with small gaps. Trees that stand apart are a forest. */
function touching({ object, extent }: { object: THREE.Object3D; extent: Extent }): boolean {
  const gap = 0.03 * extent.box.getSize(new THREE.Vector3()).length(), left = object.children.map(standing).filter(s => s.length).map(s => boxOf(s.map(x => x.at), s.map(x => x.mesh.geometry)).expandByScalar(gap / 2));
  if ((object as THREE.Mesh).isMesh) left.push(boxOf([object.matrixWorld], [(object as THREE.Mesh).geometry]).expandByScalar(gap / 2));
  const reached = left.splice(0, 1);
  for (let i = 0; i < reached.length; i++) for (let k = left.length - 1; k >= 0; k--) if (left[k].intersectsBox(reached[i])) reached.push(...left.splice(k, 1));
  return !left.length;
}

// ------------------------------------------------------------------------------------------------ how far to go

/** How high something is over the ground under it, or how deep in it (below 0), where that is how the game wants it: a
 *  rock sits in the ground, a coin floats. `ground`: the height of the ground there. */
export function clearance({ box }: Extent, ground: number | undefined): number {
  const high = box.max.y - box.min.y, off = ground === undefined ? 0 : box.min.y - ground;
  return Math.abs(off) < Math.max(0.01, 0.02 * high) || off < -0.6 * high || off > 1.5 * high ? 0 : off;
}

/** The way to a point on a surface: standing on it, hanging from it or touching it. */
export function wayTo({ box, foot }: Extent, point: THREE.Vector3, facing: THREE.Vector3, keeps = 0): Vec3 {
  const mid = box.getCenter(new THREE.Vector3()), half = box.getSize(new THREE.Vector3()).multiplyScalar(0.5);
  if (facing.y > 0.5) return [point.x - foot.x, point.y + keeps - box.min.y, point.z - foot.z];
  if (facing.y < -0.5) return [point.x - mid.x, point.y - box.max.y, point.z - mid.z];
  const flat = facing.clone().setY(0).normalize(), out = Math.abs(flat.x) * half.x + Math.abs(flat.z) * half.z;
  return [point.x + flat.x * out - mid.x, point.y - mid.y, point.z + flat.z * out - mid.z];
}

/** The ways to the sides of another object, with a small gap, on the ground that it stands on. */
export function waysBeside({ box }: Extent, other: THREE.Box3, right: THREE.Vector3, away: THREE.Vector3): Record<string, Vec3> {
  const mid = box.getCenter(new THREE.Vector3()), half = box.getSize(new THREE.Vector3()).multiplyScalar(0.5), to = other.getCenter(new THREE.Vector3()), its = other.getSize(new THREE.Vector3()).multiplyScalar(0.5);
  const side = (d: THREE.Vector3): Vec3 => {
    const room = Math.abs(d.x) * (half.x + its.x) + Math.abs(d.z) * (half.z + its.z), gap = 0.05 * Math.max(half.x, half.z);
    return [to.x + d.x * (room + gap) - mid.x, other.min.y - box.min.y, to.z + d.z * (room + gap) - mid.z];
  };
  return { left: side(right.clone().negate()), right: side(right), front: side(away.clone().negate()), behind: side(away), top: [to.x - mid.x, other.max.y - box.min.y, to.z - mid.z] };
}

// ------------------------------------------------------------------------------------------------ putting it there

/** What the game has done to a value that an edit has moved by `size`. `near` and `far`: how far it is now from what the
 *  edit made of it, and from what the game had. "on": it went on from the edit's. "anew": it has set its own again.
 *  "drift" and "jump": nobody can tell, because it moves about as fast as that, or it is somewhere else altogether.
 *  `led`: the game takes it from a body that has moved along. */
export function verdict(near: number, far: number, size: number, led: boolean): "on" | "anew" | "drift" | "jump" {
  return far <= near / 4 ? "anew" : near <= far / 4 || led ? "on" : near > 4 * size ? "jump" : "drift";
}
/** A value that the game sets anew this often, within this many pictures, is one that it sets all the time. */
const OFTEN = 3, WHILE = 120;

/** Something that an edit has put elsewhere. */
abstract class Seat {
  /** The steps of each asset that are about it. */
  readonly by = new Map<Asset, Step[]>();
  /** The lights that shine from inside it, which the game may have put there on their own. */
  mates?: ObjectSeat[];
  /** What went along in the physics library: a body that moves by itself and leads the object, or something that stands. */
  body: "" | "stands" | "leads" = "";
  /** Where the game has it, in the world, and where it is drawn. */
  abstract home(): THREE.Matrix4;
  abstract now(): THREE.Matrix4;
  /** Puts it there, or back. */
  abstract put(world: THREE.Matrix4 | undefined): void;
  /** Runs before every picture: the game may have written its place since. */
  abstract keep(): void;
  abstract stands(): Stand[];
  /** The game sets its place all the time. */
  get driven() { return false; }
}

class ObjectSeat extends Seat {
  readonly object: THREE.Object3D;
  /** What the game has given it, what the edit has made of it, and the difference, for its place and for its turn. */
  private readonly own = { p: new THREE.Vector3(), q: new THREE.Quaternion() };
  private readonly made = { p: new THREE.Vector3(), q: new THREE.Quaternion() };
  /** What it had when the edit was put on. */
  private readonly start = { p: new THREE.Vector3(), q: new THREE.Quaternion() };
  private readonly shift = new THREE.Vector3();
  private readonly spin = new THREE.Quaternion();
  /** Of x, y, z and the turn: those that the game sets all the time, and when it has set them anew. */
  private readonly over = [false, false, false, false];
  private readonly anew: number[][] = [[], [], [], []];
  /** For an object whose matrix the game keeps by itself. */
  private fixed?: { own: THREE.Matrix4; made: THREE.Matrix4 };
  private before?: { own: boolean; run: () => void };

  constructor(object: THREE.Object3D) { super(); this.object = object; this.own.p.copy(object.position); this.own.q.copy(object.quaternion); this.made.p.copy(object.position); this.made.q.copy(object.quaternion); }

  // Its turn is kept out of the object's own numbers anyway, whatever the game does.
  get driven() { return this.over.slice(0, 3).some(Boolean); }
  stands() { return standing(this.object); }
  private parent() { const { parent } = this.object; parent?.updateWorldMatrix(true, false); return parent?.matrixWorld.clone() ?? new THREE.Matrix4(); }
  /** The object as the game has it. A copy of it starts from there. */
  plain(to: THREE.Object3D) { this.keep(); to.position.copy(this.own.p); if (!to.quaternion.equals(this.own.q)) to.quaternion.copy(this.own.q); }

  home() {
    this.keep();
    const { object, own, fixed } = this;
    return this.parent().multiply(!object.matrixAutoUpdate ? fixed?.own ?? object.matrix : new THREE.Matrix4().compose(own.p, own.q, object.scale));
  }
  now() { this.object.updateWorldMatrix(true, false); return this.object.matrixWorld.clone(); }

  put(world: THREE.Matrix4 | undefined) {
    this.keep();
    const { object, own, shift, spin } = this;
    if (world) {
      const from = object.matrixAutoUpdate ? new THREE.Matrix4().compose(own.p, own.q, object.scale) : (this.fixed ??= { own: object.matrix.clone(), made: object.matrix.clone() }).own;
      const a = new THREE.Vector3(), b = new THREE.Vector3(), p = new THREE.Quaternion(), q = new THREE.Quaternion(), s = new THREE.Vector3();
      this.parent().invert().multiply(world).decompose(a, p, s);
      from.decompose(b, q, s);
      shift.subVectors(a, b);
      spin.copy(p).multiply(q.invert());
      if (1 - Math.abs(spin.w) < 1e-12) spin.identity();
      // Written to the object, a turn would come back to a game that adds to rotation.y as other angles than it had. A body
      // that has been turned gives it to the object by itself.
      if (this.body !== "leads") this.over[3] = true;
    } else { shift.set(0, 0, 0); spin.identity(); this.over.fill(false); for (const list of this.anew) list.length = 0; }
    this.start.p.copy(own.p); this.start.q.copy(own.q);
    this.write();
  }

  private write() {
    const { object, own, made, shift, spin, over, fixed } = this;
    for (let i = 0; i < 3; i++) made.p.setComponent(i, own.p.getComponent(i) + (over[i] ? 0 : shift.getComponent(i)));
    // Worked out from what the game has just written, it would be the same but for its last digits.
    const q = over[3] || spin.w === 1 ? own.q : spin.clone().multiply(own.q);
    if (made.q.angleTo(q) > 1e-6 || over[3] || spin.w === 1) made.q.copy(q);
    if (!object.position.equals(made.p)) object.position.copy(made.p);
    if (!object.quaternion.equals(made.q)) object.quaternion.copy(made.q);
    this.lead(over.some(Boolean) && (shift.lengthSq() > 0 || spin.w !== 1));
    if (!object.matrixAutoUpdate) {
      const f = this.fixed = fixed ?? { own: object.matrix.clone(), made: object.matrix.clone() };
      object.matrix.copy(this.moved(f.made.copy(f.own), [true, true, true, true]));
      object.matrixWorldNeedsUpdate = true;
    }
  }

  /** A matrix of the object's with the edit's way and turn in it, as far as `which` says. */
  private moved(matrix: THREE.Matrix4, which: boolean[]): THREE.Matrix4 {
    const { elements: e } = matrix, x = e[12], y = e[13], z = e[14];
    if (which[3] && this.spin.w !== 1) { matrix.setPosition(0, 0, 0).premultiply(new THREE.Matrix4().makeRotationFromQuaternion(this.spin)); }
    e[12] = x + (which[0] ? this.shift.x : 0); e[13] = y + (which[1] ? this.shift.y : 0); e[14] = z + (which[2] ? this.shift.z : 0);
    return matrix;
  }

  /** Has three.js add the edit's part whenever it puts the object's matrix together, or no longer. */
  private lead(on: boolean) {
    const { object } = this;
    if (on === !!this.before) return;
    if (on) {
      const seat = this, before = this.before = { own: Object.hasOwn(object, "updateMatrix"), run: object.updateMatrix };
      object.updateMatrix = function (this: THREE.Object3D) { before.run.call(this); if (this === seat.object && this.matrixAutoUpdate) seat.moved(this.matrix, seat.over); };
    } else {
      if (this.before!.own) object.updateMatrix = this.before!.run; else delete (object as Partial<THREE.Object3D>).updateMatrix;
      this.before = undefined;
    }
  }

  keep() {
    const { object, own, made, start, shift, spin, over, anew, body } = this, led = body === "leads", { position, quaternion } = object, round = frames.count;
    const often = (i: number) => { anew[i] = [...anew[i].filter(n => round - n < WHILE && n !== round), round]; return anew[i].length >= OFTEN; };
    // A game that draws an object back to its place, a little in every picture, has it there again when that comes to rest.
    const home = (step: number, off: number, size: number) => !led && step < 1e-3 * size && off < 0.02 * size;
    let changed = false;
    for (let i = 0; i < 3; i++) {
      const v = position.getComponent(i), by = shift.getComponent(i);
      if (over[i] || !by) { own.p.setComponent(i, v); made.p.setComponent(i, v); continue; }
      if (home(Math.abs(v - made.p.getComponent(i)), Math.abs(v - start.p.getComponent(i)), Math.abs(by))) { own.p.setComponent(i, v); over[i] = changed = true; continue; }
      if (v === made.p.getComponent(i)) continue;
      const was = own.p.getComponent(i), what = verdict(Math.abs(v - was - by), Math.abs(v - was), Math.abs(by), led);
      own.p.setComponent(i, what === "on" || what === "drift" ? v - by : v);
      if (what === "drift" || what === "jump" || what === "anew" && often(i)) over[i] = true;
      changed = true;
    }
    const turned = 2 * Math.acos(Math.min(1, Math.abs(spin.w))), given = spin.clone().multiply(own.q);
    if (over[3] && body && turned > 1e-3 && !quaternion.equals(own.q) && quaternion.angleTo(given) < 1e-3) { over[3] = false; made.q.copy(quaternion); changed = true; }
    if (over[3] || spin.w === 1) { own.q.copy(quaternion); made.q.copy(quaternion); } else if (!quaternion.equals(made.q)) {
      const what = verdict(quaternion.angleTo(made.q), quaternion.angleTo(own.q), turned, led), on = what === "on" || what === "drift";
      own.q.copy(quaternion);
      if (on) own.q.premultiply(spin.clone().invert());
      if (on && what === "on") made.q.copy(quaternion); else if (what !== "anew" || often(3)) over[3] = true;
      changed = true;
    }
    const { fixed } = this;
    if (fixed && !object.matrixAutoUpdate && !same(object.matrix, fixed.made)) {
      // Put together from the values above, which have the edit in them, or written by the game itself.
      const built = new THREE.Matrix4().compose(position, quaternion, object.scale);
      if (same(object.matrix, built)) fixed.own.compose(own.p, own.q, object.scale); else fixed.own.copy(object.matrix);
      changed = true;
    }
    if (changed) this.write();
  }
}

class InstanceSeat extends Seat {
  private readonly mesh: THREE.InstancedMesh;
  private readonly n: number;
  /** The instance and its mates, with the matrix that the game has given each and the one the edit has made of it. */
  private readonly all: { mesh: THREE.InstancedMesh; own: THREE.Matrix4; made: THREE.Matrix4 }[];
  private way?: THREE.Matrix4;

  constructor(mesh: THREE.InstancedMesh, n: number) {
    super();
    this.mesh = mesh; this.n = n;
    this.all = oneOf(mesh, n).map(s => { const own = new THREE.Matrix4(); (s.mesh as THREE.InstancedMesh).getMatrixAt(n, own); return { mesh: s.mesh as THREE.InstancedMesh, own, made: own.clone() }; });
  }

  stands() {
    const own = new THREE.Matrix4();
    return this.all.filter(a => this.n < a.mesh.count).map(({ mesh }) => { mesh.updateWorldMatrix(true, false); mesh.getMatrixAt(this.n, own); return { mesh, n: this.n, at: own.clone().premultiply(mesh.matrixWorld) }; });
  }
  home() { this.keep(); this.mesh.updateWorldMatrix(true, false); return this.all[0].own.clone().premultiply(this.mesh.matrixWorld); }
  now() { this.mesh.updateWorldMatrix(true, false); return this.all[0].made.clone().premultiply(this.mesh.matrixWorld); }

  put(world: THREE.Matrix4 | undefined) {
    this.way = world && world.clone().multiply(this.home().invert());
    for (const a of this.all) this.write(a);
  }

  private write(a: { mesh: THREE.InstancedMesh; own: THREE.Matrix4; made: THREE.Matrix4 }) {
    const { mesh, own, made } = a, { instanceMatrix } = mesh;
    if (this.n >= mesh.count) return;
    mesh.updateWorldMatrix(true, false);
    made.copy(own);
    if (this.way) made.premultiply(mesh.matrixWorld).premultiply(this.way).premultiply(mesh.matrixWorld.clone().invert());
    mesh.setMatrixAt(this.n, made);
    mesh.getMatrixAt(this.n, made);
    // A game that sends only what has changed sends this too.
    if (instanceMatrix.updateRanges?.length) instanceMatrix.addUpdateRange(this.n * 16, 16);
    instanceMatrix.needsUpdate = true;
    mesh.geometry.computeBoundingSphere();
    if (mesh.boundingSphere) mesh.boundingSphere.union(mesh.geometry.boundingSphere!.clone().applyMatrix4(made));
    if (mesh.boundingBox) mesh.boundingBox.union(boxOf([made], [mesh.geometry]));
  }

  keep() {
    if (!this.way) return;
    const v = new THREE.Matrix4(), at = (m: THREE.Matrix4) => new THREE.Vector3().setFromMatrixPosition(m);
    for (const a of this.all) {
      if (this.n >= a.mesh.count) continue;
      a.mesh.getMatrixAt(this.n, v);
      if (v.equals(a.made)) continue;
      const size = at(a.made).distanceTo(at(a.own));
      if (verdict(at(v).distanceTo(at(a.made)), at(v).distanceTo(at(a.own)), size, false) === "on") a.own.multiply(a.made.clone().invert()).multiply(v); else a.own.copy(v);
      this.write(a);
    }
  }
}

const same = (a: THREE.Matrix4, b: THREE.Matrix4) => a.elements.every((v, i) => Math.abs(v - b.elements[i]) <= 1e-6 * Math.max(1, Math.abs(v)));

export class Placer {
  private readonly tracker: Tracker;
  private readonly colliders: Colliders;
  private readonly seats = new Map<THREE.Object3D, Map<number, Seat>>();
  /** Runs `f`, which puts an object somewhere else. A paused picture has to know. */
  onPut: (object: THREE.Object3D, f: () => void) => void = (_, f) => f();

  constructor(tracker: Tracker, colliders: Colliders) {
    this.tracker = tracker; this.colliders = colliders;
    // A copy of an object starts from where the game had that. It gets the edit's way when the edit is for it too.
    tracker.onCopied = (to, from) => { const seat = this.seats.get(from)?.get(-1); if (seat instanceof ObjectSeat) seat.plain(to); };
    colliders.elsewhere = () => [...this.all()].map(s => ({ stands: s.stands(), by: s.now().multiply(s.home().invert()) }));
  }

  private *all(): Generator<Seat> { for (const m of this.seats.values()) yield* m.values(); }

  private seat(object: THREE.Object3D, n = -1): Seat {
    let own = this.seats.get(object);
    if (!own) this.seats.set(object, own = new Map());
    let seat = own.get(n);
    if (!seat) own.set(n, seat = n < 0 ? new ObjectSeat(object) : new InstanceSeat(object as THREE.InstancedMesh, n));
    return seat;
  }

  /** What a step about the scene moves in this copy. */
  private meant(copy: Copy, thing?: Thing): Seat | undefined {
    const mesh = (thing ? copy.meshes.get(thing.part) : copy.meshes.values().next().value)?.deref();
    if (!mesh) return;
    if (thing?.nth !== undefined) return isMany(mesh) && thing.nth < mesh.count ? this.seat(mesh, thing.nth) : undefined;
    let object: THREE.Object3D = mesh;
    if (!thing) object = ladder(mesh, partId(this.tracker.tag(mesh)!)).find(r => r.name === OBJECT)!.object;
    else for (let i = 0; i < thing.up && object.parent && !isScene(object.parent); i++) object = object.parent;
    return this.seat(object);
  }

  /** Puts the objects of an asset where its list says, and those that it says nothing about any more back. `waiting`: the
   *  copies that the game still sets up. Returns what a player should know. */
  show(asset: Asset, steps: Step[], waiting: ReadonlySet<Copy>): string[] {
    const moves = steps.filter(s => !shapes(s)), notes = new Set<string>(), wanted = new Map<Seat, Step[]>();
    if (moves.length) for (const copy of asset.copies) {
      if (waiting.has(copy)) continue;
      for (const s of moves) if (applies(s, copy.id)) {
        const seat = this.meant(copy, s.thing), list = seat && wanted.get(seat) || [];
        if (!seat) { notes.add("What this moves is not in the game now."); continue; }
        // All the trees may be in the one group that moves.
        if (!list.includes(s)) list.push(s);
        wanted.set(seat, list);
      }
    }
    for (const [object, own] of this.seats) for (const [n, seat] of own) {
      const list = wanted.get(seat);
      if (!list && !seat.by.has(asset)) continue;
      if (list) seat.by.set(asset, list); else seat.by.delete(asset);
      this.place(seat);
      if (seat.by.size) { if (seat.driven) notes.add(OWN); continue; }
      own.delete(n);
      if (!own.size) this.seats.delete(object);
    }
    return [...notes];
  }

  private place(seat: Seat) {
    const home = seat.home(), was = seat.now(), to = home.clone(), steps = [...seat.by.values()].flat();
    const about = steps.some(s => s.values.turn && !s.thing) ? middle(seat, was) : undefined;
    for (const s of steps) {
      const c = (s.thing ? new THREE.Vector3(...s.thing.about) : about ?? new THREE.Vector3()).applyMatrix4(to), way = new THREE.Vector3(...wayOf(s));
      to.premultiply(new THREE.Matrix4().makeTranslation(c.clone().negate())).premultiply(new THREE.Matrix4().makeRotationAxis(UP, (s.values.turn as number) * Math.PI / 180)).premultiply(new THREE.Matrix4().makeTranslation(c.add(way)));
    }
    if (same(to, was) && steps.length) return;
    const stands = seat.stands(), by = to.clone().multiply(was.clone().invert());
    seat.mates ??= lights(seat, stands).map(o => new ObjectSeat(o));
    seat.body = this.colliders.carry(stands, by, !steps.length);
    const total = to.clone().multiply(home.clone().invert());
    const put = (s: Seat, to?: THREE.Matrix4) => { if (s instanceof ObjectSeat) this.onPut(s.object, () => s.put(to)); else s.put(to); };
    for (const m of seat.mates) put(m, steps.length ? m.home().premultiply(total) : undefined);
    put(seat, steps.length ? to : undefined);
  }

  /** Before every picture: what the game has written since is as it wants it, and the edit's way comes on top of that. */
  keep() { for (const seat of this.all()) { seat.keep(); for (const m of seat.mates ?? []) m.keep(); } }

  /** What a player should know about the objects of an asset that the game leads by itself. */
  notes(asset: Asset): string[] { return [...this.all()].some(s => s.driven && s.by.has(asset)) ? [OWN] : []; }
}

const OWN = "The game sets its place by itself all the time. It is shown where you put it, but the game's own rules may still go by the old place.";

/** The point that something turns around, in its own space, when no click says it. */
function middle(seat: Seat, was: THREE.Matrix4): THREE.Vector3 {
  const { box } = extentOf(seat.stands());
  return box.getCenter(new THREE.Vector3()).setY(box.min.y).applyMatrix4(was.clone().invert());
}

/** The lights inside something that are not part of it: games often put a lamp's light into the scene by itself. */
function lights(seat: Seat, stands: Stand[]): THREE.Object3D[] {
  const object = stands[0]?.mesh, out: THREE.Object3D[] = [];
  if (!object) return out;
  let top: THREE.Object3D = object;
  while (top.parent) top = top.parent;
  const own = new Set<THREE.Object3D>(), { box } = extentOf(stands), room = box.clone().expandByScalar(0.1 * box.getSize(new THREE.Vector3()).length()), p = new THREE.Vector3();
  if (seat instanceof ObjectSeat) seat.object.traverse(o => { own.add(o); });
  top.traverse(o => {
    const light = o as THREE.SpotLight;
    if (own.has(o) || !((o as unknown as THREE.PointLight).isPointLight || light.isSpotLight || (o as unknown as THREE.RectAreaLight).isRectAreaLight)) return;
    o.updateWorldMatrix(true, false);
    if (!room.containsPoint(p.setFromMatrixPosition(o.matrixWorld))) return;
    out.push(o);
    if (light.isSpotLight && light.target && !own.has(light.target)) out.push(light.target);
  });
  return out;
}
