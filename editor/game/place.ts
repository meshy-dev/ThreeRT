// Where the game's objects stand: puts one somewhere else for an edit, and works out how far it has to go to a place that
// the player has pointed at.
//
// An object that the game leaves alone gets its new place as the game itself would give it one, so rules that ask the
// object where it is go by it. A value that the game sets anew all the time stays the game's: the way is then added when
// three.js puts the object's matrix together. Undo gives back the very numbers that the game had written.
import * as THREE from "three/webgpu";
import type { Vec3 } from "../asset/model.ts";
import { OBJECT, applies, shapes, wayOf, type Step, type Thing, type Turn } from "../asset/plan.ts";
import { frames } from "./frames.ts";
import { sphereOf } from "./measure.ts";
import { pointOf } from "./older.ts";
import { boxOf, type Colliders, type Led, type Stand } from "./physics.ts";
import { vertexOf } from "./swap.ts";
import { partId, type Asset, type Copy, type Tracker } from "./track.ts";

const isMany = (m: THREE.Object3D): m is THREE.InstancedMesh => !!(m as THREE.InstancedMesh).isInstancedMesh;
const isScene = (o: THREE.Object3D | null): boolean => !!(o as THREE.Scene | null)?.isScene;
const UP = new THREE.Vector3(0, 1, 0);
/** How something is turned in the world. */
const turnOf = (world: THREE.Matrix4) => { const q = new THREE.Quaternion(); world.decompose(new THREE.Vector3(), q, new THREE.Vector3()); return q; };

// ------------------------------------------------------------------------------------------------ what moves as one

/** The meshes that can be seen under an object, and where they stand. */
export function standing(object: THREE.Object3D, hidden = false): Stand[] {
  const out: Stand[] = [], add = (o: THREE.Object3D) => { const m = o as THREE.Mesh; if (m.isMesh && m.geometry?.attributes.position?.count) out.push({ mesh: m, at: m.matrixWorld.clone() }); };
  // updateWorldMatrix() alone leaves the points of a mesh on bones as if it still stood where it was loaded.
  object.updateWorldMatrix(true, false);
  object.updateMatrixWorld(true);
  if (hidden) object.traverse(add); else object.traverseVisible(add);
  return out;
}
/** The same for what the game may hide for now, such as a pickup or a room: it has its size and its light all the same. */
const allOf = (object: THREE.Object3D): Stand[] => { const seen = standing(object); return seen.length ? seen : standing(object, true); };
/** One of many instances, with what the game draws at its place in the same way: the leaves of the tree whose trunk it is. */
function oneOf(mesh: THREE.InstancedMesh, n: number): Stand[] {
  const place = (m: THREE.InstancedMesh) => { const own = new THREE.Matrix4(); m.updateWorldMatrix(true, false); m.getMatrixAt(n, own); return own.premultiply(m.matrixWorld); };
  const out: Stand[] = [{ mesh, n, at: place(mesh) }], around = (s: Stand) => boxOf([s.at], [s.mesh.geometry]), size = around(out[0]).getSize(new THREE.Vector3()).length();
  const here = new THREE.Vector3().setFromMatrixPosition(out[0].at), there = new THREE.Vector3(), left = ((mesh.parent?.children ?? []).filter(o => o !== mesh && o.visible && isMany(o) && o.count === mesh.count) as THREE.InstancedMesh[]).map(m => ({ mesh: m, n, at: place(m) }));
  // A short trunk is further from the middle of its crown than it is long, and touches it. The next cone touches that.
  for (let i = 0; i < out.length; i++) {
    const near = around(out[i]).expandByScalar(0.05 * size);
    for (let k = left.length - 1; k >= 0; k--) if (near.intersectsBox(around(left[k])) || !i && here.distanceTo(there.setFromMatrixPosition(left[k].at)) < size) out.push(...left.splice(k, 1));
  }
  return out;
}

/** The first of an instance and what moves with it, whichever of them was clicked. */
function firstOf(mesh: THREE.InstancedMesh, n: number): THREE.InstancedMesh {
  const all = new Set<THREE.Object3D>(oneOf(mesh, n).map(s => s.mesh));
  return (mesh.parent?.children.find(o => all.has(o)) ?? mesh) as THREE.InstancedMesh;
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
        for (let i = 0; i < count; i += step) each((skin ? pointOf(mesh, i, v) : vertexOf(mesh.geometry, i, v)).applyMatrix4(world));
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
export function ladder(mesh: THREE.Mesh, part: string, nth?: number, tracker?: Tracker): Rung[] {
  const steps: { up: number; object: THREE.Object3D; stands: Stand[]; nth?: number }[] = [];
  if (nth !== undefined && isMany(mesh) && mesh.count > 1) steps.push({ up: 0, object: mesh, nth, stands: oneOf(mesh, nth) });
  let held = false, placed = false, most = Infinity;
  // What hangs on the camera is a thing of its own, and the camera is the player.
  for (let object: THREE.Object3D | null = mesh, up = 0, last = 0; object && !isScene(object) && !(object as THREE.Camera).isCamera && up < 12; object = object.parent, up++) {
    // A bone is where the animation has it. A sword in a hand is not the knight, however little else there is of him.
    if (up && (object as THREE.Bone).isBone) { if (tracker?.holds(object, mesh)) most = Math.min(most, steps.length - 1); held = true; continue; }
    const stands = allOf(object), { length } = stands, e = object.matrix.elements;
    // Groups with the same in them: the outermost one that somebody has put anywhere is the object that the game knows. One
    // that is still at 0 is it too when what it has stands right there, as a player does at the start, and has no other place.
    if (up && length === last) {
      held ||= seesFrom(object, stands);
      const put = object.position.lengthSq() > 0 || !object.matrixAutoUpdate && Math.hypot(e[12], e[13], e[14]) > 0;
      if (!held && (put || !placed && over(object, stands))) { Object.assign(steps.at(-1)!, { up, object }); placed ||= put; }
    } else { steps.push({ up, object, stands }); held = placed = false; }
    last = length;
  }
  const rungs = steps.map(s => ({ ...s, extent: extentOf(s.stands) })), long = (r: { extent: Extent }) => r.extent.box.getSize(new THREE.Vector3()).length();
  let main = 0;
  // Several things are one object when they touch and are not much larger together than what was clicked.
  while (main < most && rungs[main].nth === undefined && rungs[main + 1] && rungs[main + 1].stands.length <= 200 && long(rungs[main + 1]) <= 6 * long(rungs[main]) && touching(rungs[main + 1], rungs[main])) main++;
  const count = { piece: 0, group: 0 }, number = (kind: "piece" | "group") => kind + (++count[kind] > 1 ? count[kind] : "");
  return rungs.slice(0, main + 4).map(({ up, object, stands, nth, extent }, i) => {
    const { min, max } = extent.box, about = new THREE.Vector3((min.x + max.x) / 2, min.y, (min.z + max.z) / 2).applyMatrix4((nth === undefined ? object.matrixWorld : stands[0].at).clone().invert());
    const frame = turnOf(within(object, nth !== undefined)), round = (list: number[], by: number) => list.map(v => Math.round(v * by) / by);
    return { name: i === main ? OBJECT : number(i < main ? "piece" : "group"), object, stands, extent, label: object.name,
      thing: { part, up, ...(nth === undefined ? {} : { nth }), about: round(about.toArray(), 1e5) as Vec3, ...(Math.abs(frame.w) < 1 - 1e-9 ? { frame: round(frame.toArray(), 1e6) as Turn } : {}) } };
  });
}

/** Whether a camera in a group is right behind what the group has, as behind a weapon in the player's hands. The camera that
 *  follows a figure is further away. */
function seesFrom(group: THREE.Object3D, stands: Stand[]): boolean {
  const cameras: THREE.Object3D[] = [], p = new THREE.Vector3();
  group.traverse(o => { if ((o as THREE.Camera).isCamera) cameras.push(o); });
  if (!cameras.length) return false;
  const { box } = extentOf(stands), size = box.getSize(new THREE.Vector3()).length();
  return cameras.some(c => !box.containsPoint(p.setFromMatrixPosition(c.matrixWorld)) && box.distanceToPoint(p) < 2 * size);
}

/** Where what an object hangs in is in the world. An instance hangs in its mesh, and the scene itself does not count. */
function within(object: THREE.Object3D, one: boolean): THREE.Matrix4 {
  const o = one ? object : object.parent;
  if (!o || isScene(o)) return new THREE.Matrix4();
  o.updateWorldMatrix(true, false);
  return o.matrixWorld;
}

/** Whether something stands over the origin of a group, as a figure does in its own. A planet is beside its pivot. */
function over(group: THREE.Object3D, stands: Stand[]): boolean {
  const p = new THREE.Vector3().setFromMatrixPosition(group.matrixWorld);
  return stands.some(s => { const { min, max } = extentOf([s]).box; return p.x >= min.x && p.x <= max.x && p.z >= min.z && p.z <= max.z; });
}

/** Whether the things right under a group hang together, with small gaps. Trees that stand apart are a forest. `one`: what
 *  was clicked, as far as it is one thing. */
function touching({ object, extent }: { object: THREE.Object3D; extent: Extent }, one: { extent: Extent }): boolean {
  const gap = 0.03 * extent.box.getSize(new THREE.Vector3()).length(), left = object.children.map(o => standing(o)).filter(s => s.length).map(s => boxOf(s.map(x => x.at), s.map(x => x.mesh.geometry)).expandByScalar(gap / 2));
  if ((object as THREE.Mesh).isMesh) left.push(boxOf([object.matrixWorld], [(object as THREE.Mesh).geometry]).expandByScalar(gap / 2));
  // What stands on a floor hangs together without it, or this is a room or a world. A floor is flat and right at the bottom:
  // a boat's hull and a truck's chassis are none.
  const { min, max } = extent.box, wide = Math.min(max.x - min.x, max.z - min.z), high = max.y - min.y, { min: a, max: b } = one.extent.box;
  /** How much of the group something takes up from side to side, and from front to back. */
  const share = (o: THREE.Box3) => [(o.max.x - o.min.x) / (max.x - min.x), (o.max.z - o.min.z) / (max.z - min.z)] as const, most = Math.max(...share(one.extent.box));
  const wall = (o: THREE.Box3) => Math.max(...share(o)) >= 0.8 && o.max.y - o.min.y >= 0.6 * high, roof = (o: THREE.Box3) => Math.min(...share(o)) >= 0.8 && o.min.y >= min.y + 0.5 * high;
  const at = left.length > 2 ? left.findIndex(b => Math.min(...share(b)) >= 0.8 && b.max.y - b.min.y - gap <= 0.06 * wide && b.min.y + gap / 2 <= min.y + 0.1 * high) : -1;
  const ground = most >= 0.8 && at >= 0 && b.y <= left[at].max.y, walls = left.some(wall);
  // Who clicks the board itself means the chess set.
  if (at >= 0 && (walls || !ground)) {
    const [floor] = left.splice(at, 1);
    // A lantern is no room. In one, only the walls and the floor stand for it: a sofa does not, nor does a picture on the wall.
    // The door of a house that is seen from outside does.
    if (wide >= 1.2 * high) {
      if (walls && !left.some(roof) && !ground && !wall(one.extent.box)) return false;
      if (most <= 0.5 && a.y <= floor.max.y + 0.02 * wide && a.x > min.x && a.z > min.z && b.x < max.x && b.z < max.z) return false;
    }
  }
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

/** Something without a size has no place to go by, as one that the game lets grow from nothing or has put away that way. */
const flat = (m: THREE.Matrix4) => !(Math.abs(m.determinant()) > 1e-18);

/** Something that an edit has put elsewhere. */
abstract class Seat {
  /** The steps of each asset that are about it. */
  readonly by = new Map<Asset, Step[]>();
  /** The lights that shine from inside it, which the game may have put there on their own. */
  mates?: ObjectSeat[];
  /** How large it is. */
  size = 0;
  body: Led = "";
  /** Where the game has it, in the world, and where it is drawn. */
  abstract home(): THREE.Matrix4;
  abstract now(): THREE.Matrix4;
  /** Puts it there, or back. */
  abstract put(world: THREE.Matrix4 | undefined): void;
  /** Runs before every picture: the game may have written its place since. */
  abstract keep(): void;
  abstract stands(): Stand[];
  /** Where what it hangs in is. */
  abstract within(): THREE.Matrix4;
  /** The game has put the body that leads it back where that was. */
  back = false;
  /** The moves that the game has made its own, by taking the object somewhere else, as they were then. */
  readonly past = new Map<Asset, Map<string, Step>>();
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
  /** How far each of x, y and z went on by itself the last time, and in which picture that was. */
  private readonly pace = [0, 0, 0];
  private readonly went = [0, 0, 0];
  /** Where the game had it before any edit. A new round begins there. */
  private readonly origin: THREE.Vector3;
  /** How high a body was in the world then. */
  private high?: number;
  /** What it hangs in. */
  private parentWas: THREE.Object3D | null;
  /** For an object whose matrix the game keeps by itself. */
  private fixed?: { own: THREE.Matrix4; made: THREE.Matrix4 };
  private before?: { own: boolean; run: () => void };

  constructor(object: THREE.Object3D) { super(); this.object = object; this.parentWas = object.parent; this.origin = object.position.clone(); this.own.p.copy(object.position); this.own.q.copy(object.quaternion); this.made.p.copy(object.position); this.made.q.copy(object.quaternion); }

  // Its turn is kept out of the object's own numbers anyway, whatever the game does.
  get driven() { return this.over.slice(0, 3).some(Boolean); }
  stands() { return allOf(this.object); }
  within() { return within(this.object, false); }
  private parent() { const { parent } = this.object; parent?.updateWorldMatrix(true, false); return parent?.matrixWorld.clone() ?? new THREE.Matrix4(); }
  /** The object as the game has it. A copy of it starts from there. */
  plain(to: THREE.Object3D) { this.keep(); to.position.copy(this.own.p); if (!to.quaternion.equals(this.own.q)) to.quaternion.copy(this.own.q); if (this.fixed && !to.matrixAutoUpdate) to.matrix.copy(this.fixed.own); }

  home() {
    this.keep();
    const { object, own, fixed } = this;
    return this.parent().multiply(!object.matrixAutoUpdate ? fixed?.own ?? object.matrix : new THREE.Matrix4().compose(own.p, own.q, object.scale));
  }
  now() { this.object.updateWorldMatrix(true, false); return this.object.matrixWorld.clone(); }
  /** How far the game itself has taken it since. */
  get away() { return this.own.p.distanceTo(this.origin); }

  /** A body that was lifted may have fallen back onto the ground since. The game would not have it in the ground then, where
   *  it would fall out of the world. Returns whether that was so. */
  fallen(): boolean {
    const { own } = this, y = this.now().elements[13], parent = this.parent(), p = own.p.clone().applyMatrix4(parent), up = Math.min(this.high ??= y, y) - p.y;
    if (this.body !== "leads" || up <= 1e-6) return false;
    own.p.copy(p.setY(p.y + up).applyMatrix4(parent.invert()));
    this.fixed?.own.setPosition(own.p);
    return true;
  }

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

  /** The game has hung it on something else, such as a sword in a hand: it goes on from where that is. */
  private taken(): boolean {
    const { object: { parent }, parentWas } = this;
    // One that is in nothing for a while comes back.
    if (!parent || parent === parentWas) return false;
    this.parentWas = parent;
    return !!parentWas;
  }

  keep() {
    if (this.taken()) { for (const [asset, steps] of this.by) this.past.set(asset, new Map([...this.past.get(asset) ?? [], ...steps.map(s => [s.id, s] as const)])); this.fixed = undefined; this.shift.set(0, 0, 0); this.spin.identity(); this.over.fill(false); this.own.p.copy(this.object.position); this.own.q.copy(this.object.quaternion); this.write(); }
    const { object, own, made, start, shift, spin, over, anew, pace, went, body } = this, led = body === "leads", { position, quaternion } = object, round = frames.count;
    const often = (i: number) => { anew[i] = [...anew[i].filter(n => round - n < WHILE && n !== round), round]; return anew[i].length >= OFTEN; };
    // A game that draws an object back to its place, a little in every picture, has it there again when that comes to rest.
    const home = (step: number, off: number, size: number) => !led && step < 1e-5 * size && off < 0.02 * size;
    let changed = false;
    for (let i = 0; i < 3; i++) {
      const v = position.getComponent(i), by = shift.getComponent(i);
      if (over[i] || !by) { own.p.setComponent(i, v); made.p.setComponent(i, v); continue; }
      // The game may take a step in every second picture only, or draw several scenes in each.
      if (v === made.p.getComponent(i)) { if (round - went[i] > 4) pace[i] = 0; continue; }
      if (home(Math.abs(v - made.p.getComponent(i)), Math.abs(v - start.p.getComponent(i)), Math.abs(by))) { own.p.setComponent(i, v); over[i] = changed = true; continue; }
      const was = own.p.getComponent(i), near = Math.abs(v - was - by), far = Math.abs(v - was), sudden = near > 4 * pace[i], first = this.origin.getComponent(i);
      let what = verdict(near, far, Math.abs(by), led);
      // It is fast only when it was so in the picture before. Otherwise the game has put it somewhere, once.
      if ((what === "jump" || what === "drift") && sudden) what = near < far ? "on" : "anew";
      // A body that is kicked passes by its old place. One that the game sets back is right there, all at once.
      if (led && what === "anew" && !(sudden && far <= 0.02 * Math.abs(by))) what = "on";
      // A new round: it is back at the very place where it began, up to the digits that a body keeps.
      if (sudden && near > Math.abs(by) / 4 && Math.abs(v - first) <= 1e-6 * Math.max(1, Math.abs(v))) what = "anew";
      pace[i] = near; went[i] = round;
      if (led && what === "anew") this.back = true;
      own.p.setComponent(i, what === "on" || what === "drift" ? v - by : v);
      if (what === "drift" || what === "jump" || what === "anew" && !led && often(i)) over[i] = true;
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
  private readonly all: { mesh: THREE.InstancedMesh; own: THREE.Matrix4; made: THREE.Matrix4; /** The way in the mesh's own space. */ by?: THREE.Matrix4 }[];
  /** Whether the game goes on from the matrix that it finds, or sets its own, as far as that was clear. */
  private how?: "on" | "anew";

  constructor(mesh: THREE.InstancedMesh, n: number) {
    super();
    this.mesh = mesh; this.n = n;
    this.all = oneOf(mesh, n).map(s => { const own = new THREE.Matrix4(); (s.mesh as THREE.InstancedMesh).getMatrixAt(n, own); return { mesh: s.mesh as THREE.InstancedMesh, own, made: own.clone() }; });
  }

  stands() {
    const own = new THREE.Matrix4();
    return this.all.filter(a => this.n < a.mesh.count).map(({ mesh }) => { mesh.updateWorldMatrix(true, false); mesh.getMatrixAt(this.n, own); return { mesh, n: this.n, at: own.clone().premultiply(mesh.matrixWorld) }; });
  }
  within() { return within(this.mesh, true); }
  /** From the space of one of its meshes to that of the first. */
  from(which: (mesh: THREE.InstancedMesh) => boolean): THREE.Matrix4 {
    const at = (a: InstanceSeat["all"][number]) => { a.mesh.updateWorldMatrix(true, false); return a.own.clone().premultiply(a.mesh.matrixWorld); };
    return at(this.all[0]).invert().multiply(at(this.all.find(a => which(a.mesh)) ?? this.all[0]));
  }
  home() { this.keep(); this.mesh.updateWorldMatrix(true, false); return this.all[0].own.clone().premultiply(this.mesh.matrixWorld); }
  now() { this.mesh.updateWorldMatrix(true, false); return this.all[0].made.clone().premultiply(this.mesh.matrixWorld); }

  put(world: THREE.Matrix4 | undefined) {
    const home = this.home();
    // While it is hidden with scale 0 there is no way to work out. It keeps the one that it has.
    if (world && flat(home)) return;
    const way = world?.clone().multiply(home.invert());
    for (const a of this.all) { a.mesh.updateWorldMatrix(true, false); a.by = way && a.mesh.matrixWorld.clone().invert().multiply(way).multiply(a.mesh.matrixWorld); this.write(a); }
  }

  private write(a: InstanceSeat["all"][number]) {
    const { mesh, own, made, by } = a, { instanceMatrix } = mesh;
    // Also one that the game does not draw at the moment.
    if (this.n >= instanceMatrix.count) return;
    made.copy(own);
    if (by) made.premultiply(by);
    mesh.setMatrixAt(this.n, made);
    mesh.getMatrixAt(this.n, made);
    // A game that sends only what has changed sends this too.
    if (instanceMatrix.updateRanges?.length) instanceMatrix.addUpdateRange(this.n * 16, 16);
    instanceMatrix.needsUpdate = true;
    // The shape's own bounds are the game's: grass that bends in a shader has some without an end.
    if (mesh.boundingSphere) mesh.boundingSphere.union((mesh.geometry.boundingSphere ?? sphereOf(mesh.geometry)).clone().applyMatrix4(made));
    if (mesh.boundingBox) mesh.boundingBox.union(boxOf([made], [mesh.geometry]));
  }

  keep() {
    const v = new THREE.Matrix4(), place = [12, 13, 14], axes = [0, 1, 2, 4, 5, 6, 8, 9, 10], off = (a: THREE.Matrix4, b: THREE.Matrix4, which: number[]) => Math.hypot(...which.map(i => a.elements[i] - b.elements[i]));
    for (const a of this.all) {
      if (!a.by || this.n >= a.mesh.count) continue;
      a.mesh.getMatrixAt(this.n, v);
      if (v.equals(a.made)) continue;
      // Nothing goes on from one that was hidden with scale 0.
      if (flat(a.made)) { a.own.copy(v); this.write(a); continue; }
      // A turn on the spot shows in the axes alone.
      const which = off(a.made, a.own, place) < 1e-4 ? axes : place, near = off(v, a.made, which), far = off(v, a.own, which), what = verdict(near, far, off(a.made, a.own, which), false);
      if (what === "on" || what === "anew") this.how = what;
      if ((what === "on" || what === "anew" ? what : this.how ?? (near < far ? "on" : "anew")) === "on") a.own.multiply(a.made.clone().invert()).multiply(v); else a.own.copy(v);
      this.write(a);
    }
  }
}

/** The values of a move. */
const WAYS = ["right", "away", "up", "turn"];
const same = (a: THREE.Matrix4, b: THREE.Matrix4) => a.elements.every((v, i) => Math.abs(v - b.elements[i]) <= 1e-6 * Math.max(1, Math.abs(v)));

export class Placer {
  private readonly tracker: Tracker;
  private readonly colliders: Colliders;
  /** Objects that the game has let go of can go. */
  private readonly seats = new WeakMap<THREE.Object3D, Map<number, Seat>>();
  private readonly seated = new Set<WeakRef<THREE.Object3D>>();
  /** Runs `f`, which puts an object somewhere else. A paused picture has to know. */
  onPut: (object: THREE.Object3D, f: () => void) => void = (_, f) => f();

  constructor(tracker: Tracker, colliders: Colliders) {
    this.tracker = tracker; this.colliders = colliders;
    // A copy of an object starts from where the game had that. It gets the edit's way when the edit is for it too.
    tracker.onCopied = (to, from) => { const seat = this.seats.get(from)?.get(-1); if (seat instanceof ObjectSeat) seat.plain(to); };
    // What the game has set back goes along first, or a new collider would be looked for where its object no longer is.
    colliders.elsewhere = () => { this.keep(); return [...this.all()].filter(s => s.stands().some(({ mesh }) => { let o: THREE.Object3D = mesh; while (o.parent) o = o.parent; return isScene(o); })).map(s => ({ stands: s.stands(), by: s.now().multiply(s.home().invert()), seat: s })); };
  }

  private *all(): Generator<Seat> { for (const [, own] of this.places()) yield* own.values(); }
  private *places(): Generator<[THREE.Object3D, Map<number, Seat>, WeakRef<THREE.Object3D>]> {
    for (const ref of this.seated) { const object = ref.deref(), own = object && this.seats.get(object); if (own) yield [object, own, ref]; else this.seated.delete(ref); }
  }

  /** The moves of something that the lists of other assets have. */
  others(object: THREE.Object3D, n = -1, asset: Asset): { by: string; steps: Step[] }[] {
    if (n >= 0) object = firstOf(object as THREE.InstancedMesh, n);
    return [...this.seats.get(object)?.get(n)?.by ?? []].filter(([a]) => a !== asset).map(([a, steps]) => ({ by: a.name, steps }));
  }

  private seat(object: THREE.Object3D, n = -1): Seat {
    if (n >= 0) object = firstOf(object as THREE.InstancedMesh, n);
    let own = this.seats.get(object);
    if (!own) { this.seats.set(object, own = new Map()); this.seated.add(new WeakRef(object)); }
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
    if (!thing) object = ladder(mesh, partId(this.tracker.tag(mesh)!), undefined, this.tracker).find(r => r.name === OBJECT)!.object;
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
    for (const [object, own, ref] of this.places()) for (const [n, seat] of own) {
      const list = wanted.get(seat);
      if (!list && !seat.by.has(asset)) continue;
      if (list) seat.by.set(asset, list); else seat.by.delete(asset);
      this.place(seat);
      if (seat.by.size) { if (seat.driven) notes.add(OWN); continue; }
      // What the game has made its own is still known when the move is done again.
      if (seat.past.size) continue;
      own.delete(n);
      if (!own.size) { this.seats.delete(object); this.seated.delete(ref); }
    }
    return [...notes];
  }

  private place(seat: Seat) {
    // Of a move that the game has made its own, only what has changed since is still to do.
    const steps = [...seat.by].flatMap(([asset, list]) => list.map(s => { const then = seat.past.get(asset)?.get(s.id); return { ...s, asset, values: then ? { ...s.values, ...Object.fromEntries(WAYS.map(k => [k, (s.values[k] as number) - (then.values[k] as number)])) } : s.values }; })).filter(s => WAYS.some(k => s.values[k]));
    const was = seat.now(), turn = turnOf(seat.within()), about = steps.some(s => s.values.turn && !s.thing) ? middle(seat, was) : undefined;
    let home = seat.home();
    const aim = () => {
      const to = home.clone();
      for (const s of steps) {
        // What it hangs in may stand another way now than at the note, such as a carousel, and takes the way along.
        const c = (s.thing ? this.pivot(seat, s.asset, s.thing) : about?.clone() ?? new THREE.Vector3()).applyMatrix4(to), since = turn.clone().multiply(new THREE.Quaternion(...s.thing?.frame ?? [0, 0, 0, 1]).invert());
        const [way, up] = [new THREE.Vector3(...wayOf(s)), UP.clone()].map(v => since.angleTo(new THREE.Quaternion()) > 1e-5 ? v.applyQuaternion(since) : v);
        to.premultiply(new THREE.Matrix4().setPosition(c.clone().negate())).premultiply(new THREE.Matrix4().makeRotationAxis(up, (s.values.turn as number) * Math.PI / 180)).premultiply(new THREE.Matrix4().setPosition(c.add(way)));
      }
      return to;
    };
    let to = aim();
    const moved = steps.length > 0 || seat.past.size > 0;
    if (same(to, was) && moved) return;
    if (seat instanceof ObjectSeat && seat.fallen()) { home = seat.home(); to = aim(); }
    const stands = seat.stands(), by = to.clone().multiply(was.clone().invert());
    if (!seat.mates) { seat.mates = lights(seat, stands).map(o => new ObjectSeat(o)); seat.size = extentOf(stands).box.getSize(new THREE.Vector3()).length(); }
    seat.body = this.colliders.carry(stands, by, !moved);
    const total = to.clone().multiply(home.clone().invert());
    const put = (s: Seat, to?: THREE.Matrix4) => { if (s instanceof ObjectSeat) this.onPut(s.object, () => s.put(to)); else s.put(to); };
    for (const m of seat.mates) put(m, steps.length ? m.home().premultiply(total) : undefined);
    put(seat, steps.length ? to : undefined);
  }

  /** The point that a step turns around, in the space of what moves. The clicked instance may be the crown, and the seat goes
   *  by the trunk. */
  private pivot(seat: Seat, asset: Asset, thing: Thing): THREE.Vector3 {
    const about = new THREE.Vector3(...thing.about);
    return seat instanceof InstanceSeat ? about.applyMatrix4(seat.from(mesh => { const tag = this.tracker.tag(mesh); return tag?.asset === asset && partId(tag) === thing.part; })) : about;
  }

  /** Before every picture: what the game has written since is as it wants it, and the edit's way comes on top of that. */
  keep() {
    for (const seat of this.all()) {
      seat.keep();
      if (seat.back) {
        // The body goes to the edit's place again, from where the game has just put it.
        seat.back = false;
        const by = seat.now().multiply(seat.home().invert()), before = by.clone().invert();
        this.colliders.carry(seat.stands().map(s => ({ ...s, at: before.clone().multiply(s.at) })), by, false);
      }
      for (const m of seat.mates ?? []) {
        m.keep();
        // The light of somebody who stood in the tent, and has walked away since. A campfire's only flickers.
        if (m.driven && m.away > seat.size / 2) { m.put(undefined); seat.mates = seat.mates!.filter(o => o !== m); }
      }
    }
  }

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
  const around = new Set<THREE.Object3D | null>();
  for (let o = (seat instanceof ObjectSeat ? seat.object : object).parent; o; o = o.parent) around.add(o);
  top.traverse(o => {
    const light = o as THREE.SpotLight;
    // One that hangs in something else is that thing's, such as the lantern of a player who stands there.
    if (own.has(o) || !around.has(o.parent) || !((o as unknown as THREE.PointLight).isPointLight || light.isSpotLight || (o as unknown as THREE.RectAreaLight).isRectAreaLight)) return;
    o.updateWorldMatrix(true, false);
    if (!room.containsPoint(p.setFromMatrixPosition(o.matrixWorld))) return;
    out.push(o);
    if (light.isSpotLight && light.target && !own.has(light.target)) out.push(light.target);
  });
  return out;
}
