// Knows which mesh came from which part of which GLB, without any help from the game.
//
// GLTFLoader is caught as three.js announces it, so a game's own copy of the loader works too. A tag follows an
// object through clone(), and through a geometry that the game puts on a mesh of its own. Copies are numbered per
// asset in the order they come to be, which is the same on every launch of a game that builds its world the same way. One
// that takes the place of an earlier one gets its number.
import * as THREE from "three/webgpu";
import { loadModel, type Model } from "../asset/model.ts";
import { frames } from "./frames.ts";
import { kindOf, nthOf, saveMesh, titleOf } from "./made.ts";
import { extentOf, versionOf } from "./measure.ts";

/** Something with a number. `born`: when it was made, in steps of a count of its own. */
interface Numbered { n: number; born: number; meshes: Map<string, WeakRef<THREE.Mesh>>; spot?: Spot }
/** Where a copy stood when it was first drawn, and half its size along each axis. `who`: the one that has the number
 *  now. `since`: when that one came. `shared`: others started from there while it was on screen, as from a gate, so that
 *  the place doesn't tell who is who. */
interface Spot { n: number; at: THREE.Vector3; half: THREE.Vector3; who: Numbered; since: number; shared?: boolean }
/** What is numbered together. `grid`: the spots by their place, in squares as wide as `cell`. */
interface Family { copies: Numbered[]; /** The last number a copy got. */ last: number; spots: Spot[]; grid: Map<string, Spot[]>; cell: number }
export interface Copy extends Numbered {
  /** The asset's name and the copy's number. */
  id: string; asset: Asset; root: WeakRef<THREE.Object3D>;
  /** The player has clicked it, so it keeps its number whatever comes. */
  claimed?: boolean;
  /** Meshes that show the shape of one of the others once more, such as a toon outline. */
  echoes: { id: string; ref: WeakRef<THREE.Mesh> }[];
}
export interface Asset extends Family {
  /** The file's path in the project, or `code:` and a fingerprint for a mesh the game builds itself. */
  key: string; name: string; bytes: Uint8Array;
  copies: Copy[];
  model(): Model;
  /** A mesh the game builds in code. */
  made?: boolean;
  /** A file that the game has inside its own code. The project has no GLB file for it yet. */
  inside?: boolean;
  /** Not one of `only`. It is known just so that its meshes don't pass for some that the game builds. */
  idle?: boolean;
}
/** A mesh the game built in code, one of those built the same way. `version`: how often its geometry had been written
 *  when it was first drawn. */
interface Handmade extends Numbered { ref: WeakRef<THREE.Mesh>; key: string; version: number; /** For a shape by chance: which one of its kind. */ nth?: number }
export interface Tag { asset: Asset; mesh?: number; primitive: number; node?: number; copy?: Copy; echo?: boolean }

export const partId = (t: Tag) => `${t.node}/${t.primitive}`;
const isMesh = (o: THREE.Object3D): o is THREE.Mesh => !!(o as THREE.Mesh).isMesh;

export class Tracker {
  readonly assets = new Map<string, Asset>();
  /** The keys of the assets that matter. A build knows which ones have edits; the editor doesn't know what comes, so for
   *  it all of them do. Copies get the same numbers either way. */
  only?: { has(key: string): boolean };
  /** The place in the project of the file with this address, for a page whose addresses don't say it. */
  pathOf?: (url: string) => string | undefined;
  /** Every new copy, right after the game got it. */
  onCopy: (copy: Copy) => void = () => {};
  /** The game has copied one object's place and all to another. */
  onCopied: (to: THREE.Object3D, from: THREE.Object3D) => void = () => {};
  /** A file has been read. The game gets it after what this returns. */
  onFile: (asset: Asset) => Promise<unknown> | undefined = () => undefined;
  /** A mesh of a GLB, as loaded and before anyone draws it. */
  onLoaded: (mesh: THREE.Mesh) => void = () => {};
  readonly mixers = new Set<WeakRef<THREE.AnimationMixer>>();
  private readonly tags = new WeakMap<THREE.Object3D, Tag>();
  private readonly geometries = new WeakMap<THREE.BufferGeometry, Tag>();
  /** Which file a bone came with. */
  private readonly bones = new WeakMap<THREE.Object3D, Asset>();
  /** The geometry as the game made it, for one that an edit made. */
  original: (g: THREE.BufferGeometry) => THREE.BufferGeometry = g => g;
  /** The meshes the game built in code, in the order they came on screen, and those not drawn yet. */
  private readonly handmade = new Map<string, Family & { copies: Handmade[] }>();
  private readonly entries = new WeakMap<THREE.Mesh, Handmade>();
  private undrawn: { ref: WeakRef<THREE.Mesh>; born: number; chance?: boolean }[] = [];
  /** How many random numbers the game has asked for, if somebody counts them, and how many there were at the last mesh. */
  chances = () => 0;
  private had = 0;
  /** The shapes of each kind in the order they came on screen: which one a key is. */
  private readonly kinds = new Map<string, Map<string, number>>();
  /** A shape by chance -> the key that it was saved under on an earlier launch, when it came out differently. */
  private readonly known = new Map<string, string>();
  /** Copies that no drawn scene has had yet, in the order they were made. */
  private readonly arrivals = new Map<Numbered, Family>();
  /** Copies that have the number of an earlier one, for as long as that one can still come back. */
  private heirs: { old: Numbered; heir: Numbered; spot: Spot; family: Family }[] = [];
  /** The frame in which a scene was drawn last, and what `added` was then. */
  private readonly scenes = new WeakMap<THREE.Object3D, { at: number; added: number }>();
  /** How many times something was put into something else. Without that, nobody comes into a scene. */
  private added = 0;
  /** Meshes in a drawn scene that have no shape yet. */
  private hollow = false;
  private time = 0;
  private readonly prints = new WeakMap<THREE.BufferGeometry, { version: number; print: string }>();
  private readonly met = new WeakSet<THREE.Object3D>();
  /** Everything in `met`, to look through. */
  private everything: WeakRef<THREE.Mesh>[] = [];
  private loading?: { asset: Asset };
  private cloning = 0;
  /** Results of a bare copy(), which get their number once the game puts them somewhere. */
  private readonly unnumbered = new WeakSet<THREE.Object3D>();
  private quiet = 0;

  tag(o: THREE.Object3D) { return this.tags.get(o); }

  /** The tool's own objects must not be mistaken for the game's. */
  silently<T>(run: () => T): T {
    this.quiet++;
    try { return run(); } finally { this.quiet--; }
  }

  /** Has to run before three.js is evaluated: its constructors look for this object. */
  static listen(): (type: (thing: object) => void) => void {
    const early: object[] = [];
    let report = (thing: object) => { early.push(thing); };
    const bus = (globalThis as any).__THREE_DEVTOOLS__ ??= new EventTarget();
    bus.addEventListener("observe", (e: CustomEvent) => report(e.detail));
    return listener => { report = listener; early.splice(0).forEach(listener); };
  }

  install(observe: ReturnType<typeof Tracker.listen>) {
    const seen = new WeakSet<object>(), tracker = this, meet = (thing: object) => {
      const t = thing as any;
      if (t.clipAction && t.setTime) this.mixers.add(new WeakRef(t));
      if (typeof t.setMeshoptDecoder !== "function" || typeof t.parse !== "function") return;
      // The class that has the two itself. A game's own class made from it goes through the same hooks.
      let proto = Object.getPrototypeOf(t);
      for (let p = proto; p; p = Object.getPrototypeOf(p)) if (Object.hasOwn(p, "parse") && Object.hasOwn(p, "setMeshoptDecoder")) proto = p;
      if (seen.has(proto)) return;
      seen.add(proto);
      this.hookLoader(proto);
    };
    observe(meet);
    // An older three.js doesn't announce its loaders. This is the last thing that the constructor of each of them sets.
    if (THREE.Loader) Object.defineProperty(THREE.Loader.prototype, "requestHeader", { configurable: true, get: () => undefined, set(this: object, value: unknown) {
      Object.defineProperty(this, "requestHeader", { value, writable: true, enumerable: true, configurable: true });
      meet(this);
    } });

    const objects = THREE.Object3D.prototype as any, { clone, copy, add } = objects;
    // A mesh gets its geometry after Object3D.copy(), so a clone is only complete, and numbered, when clone() is over.
    objects.clone = function (this: THREE.Object3D, recursive?: boolean) {
      tracker.cloning++;
      let made: THREE.Object3D;
      try { made = clone.call(this, recursive); } finally { tracker.cloning--; }
      if (!tracker.cloning && !tracker.quiet) tracker.numberClones(made);
      return made;
    };
    objects.copy = function (this: THREE.Object3D, source: THREE.Object3D, recursive?: boolean) {
      tracker.cloning++;
      try { copy.call(this, source, recursive); } finally { tracker.cloning--; }
      if (!tracker.quiet) tracker.onCopied(this, source);
      const tag = tracker.tags.get(source);
      // While the file is still loading, the clone belongs to another node than its original.
      if (tag && !tracker.quiet) tracker.tags.set(this, tag.copy ? { ...tag } : { ...tag, node: undefined });
      const owner = tracker.bones.get(source);
      if (owner) tracker.bones.set(this, owner);
      if (!tracker.cloning && !tracker.quiet) tracker.unnumbered.add(this);
      return this;
    };
    objects.add = function (this: THREE.Object3D, ...children: THREE.Object3D[]) {
      const result = add.apply(this, children);
      tracker.added++;
      if (!tracker.quiet && !tracker.loading && !tracker.cloning) for (const c of children) c?.traverse?.(o => tracker.adopt(o));
      return result;
    };
    const geometry = THREE.BufferGeometry.prototype as any, copyGeometry = geometry.copy;
    geometry.copy = function (this: THREE.BufferGeometry, source: THREE.BufferGeometry) {
      const tag = tracker.geometries.get(source);
      if (tag && !tracker.quiet) tracker.geometries.set(this, tag);
      // The copy of an edited shape starts from the unedited one, and gets the edit when it is drawn.
      return copyGeometry.call(this, tracker.quiet ? source : tracker.original(source));
    };
  }

  /** An edited geometry stands for the one it was made from: a mesh the game puts it on is a copy too. */
  follow(edited: THREE.BufferGeometry, from: THREE.BufferGeometry) {
    const tag = this.geometries.get(from);
    if (tag) this.geometries.set(edited, tag);
  }

  private meet(mesh: THREE.Mesh) {
    if (this.met.has(mesh)) return;
    this.met.add(mesh);
    this.everything.push(new WeakRef(mesh));
    if (this.everything.length > 2048 && Math.log2(this.everything.length) % 1 === 0) this.everything = this.everything.filter(r => r.deref());
  }

  /** Every mesh the game has put anywhere and still holds. */
  *meshes(): Generator<THREE.Mesh> { for (const r of this.everything) { const m = r.deref(); if (m) yield m; } }

  private hookLoader(proto: any) {
    const tracker = this, { load, parse } = proto;
    proto.load = function (this: any, url: string, ...rest: unknown[]) {
      // The address travels on a derived loader, so two loads at once can't mix theirs up.
      const own = Object.create(this), asked = (this.path || "") + url;
      own.liveEditURL = this.manager.resolveURL(asked);
      own.liveEditName = asked;
      return load.call(own, url, ...rest);
    };
    const plugin = (parser: any) => {
      // The plugin stays on a loader that goes on to load something else.
      if (!tracker.loading) return { name: "THREERT_live_edit" };
      const { asset } = tracker.loading, get = parser.getDependency, done = new Map<string, Promise<any>>();
      parser.getDependency = function (type: string, index: number) {
        const result = get.call(this, type, index);
        if (type !== "mesh" && type !== "node") return result;
        const key = type + index;
        if (!done.has(key)) done.set(key, result.then((o: THREE.Object3D | null) => {
          if (o) type === "mesh" ? tracker.tagMesh(o, asset, index) : tracker.tagNode(o, index);
          return o;
        }));
        return done.get(key);
      };
      return { name: "THREERT_live_edit" };
    };
    proto.parse = function (this: any, data: ArrayBuffer | string, path: string, onLoad: (gltf: any) => void, onError?: (e: unknown) => void) {
      const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : undefined;
      if (!bytes || new DataView(bytes.buffer, bytes.byteOffset).getUint32(0, true) !== 0x46546c67) return parse.call(this, data, path, onLoad, onError);
      const asset = tracker.asset(this.liveEditURL, bytes, this.liveEditName);
      if (!asset) return parse.call(this, data, path, onLoad, onError);
      this.register(plugin);
      tracker.loading = { asset };
      try {
        // The plugin runs inside this call. The rest of the loading does not need `loading` any more.
        return parse.call(this, data, path, (gltf: any) => {
          const roots: THREE.Object3D[] = gltf.scenes?.length ? gltf.scenes : [gltf.scene];
          for (const r of roots) r.traverse(o => { if ((o as THREE.Bone).isBone) tracker.bones.set(o, asset); });
          tracker.number(asset, roots);
          const ready = tracker.onFile(asset);
          if (ready) ready.then(() => onLoad(gltf)).catch(onError); else onLoad(gltf);
        }, onError);
      } finally { tracker.loading = undefined; }
    };
  }

  /** `asked`: the address before the game's loading manager put another one in its place. Nothing for a file that
   *  doesn't matter. */
  private asset(url: string | undefined, bytes: Uint8Array, asked = ""): Asset | undefined {
    // A file that the game holds in memory has an address, but no place in the project.
    const path = url && (this.pathOf?.(url) ?? (/^(blob|data):/i.test(url) ? "" : pathIn(url))) || "", held = !path || path.startsWith("__threert_blob/");
    const plain = asked.replace(/^https?:\/\/[^/]*/i, "").replace(/[?#].*$/, ""), nameOf = (file: string) => file.replace(/^.*\//, "").replace(/\.glb$/i, "");
    const name = held ? /^[\w./ -]+\.glb$/i.test(plain) ? nameOf(plain).replace(/[^\w-]+/g, "_") : "Model" : nameOf(path), key = held ? `code:${name}-${fingerprint(bytes)}` : path.normalize("NFC");
    const idle = !!this.only && !this.only.has(key);
    if (idle && !this.wanted.size) return;
    let asset = this.assets.get(key);
    if (!asset) {
      this.assets.set(key, asset = this.newAsset(key, name, idle ? new Uint8Array(0) : bytes));
      asset.inside = held;
      asset.idle = idle;
    }
    return asset;
  }

  private newAsset(key: string, name: string, bytes: Uint8Array): Asset {
    let model: Model | undefined;
    // The loader's buffer is the game's. Take a copy, in case the game reuses it.
    const own = bytes.slice();
    // The game's loader knows nothing of paint in a file, so what an earlier export has painted only tints its picture here.
    const load = (): Model => { const { parts, skipped } = loadModel(own); return { parts: parts.map(p => ({ ...p, paint: undefined })), skipped }; };
    // The saved edits know one spelling of each file and copy (spelled() in store.ts), and a game may ask with another one.
    return { key, name: name.normalize("NFC"), bytes: own, copies: [], last: 0, spots: [], grid: new Map(), cell: 0, model: () => model ??= load() };
  }

  /** Whether a mesh moves with the bones of another file, as armour does on its wearer. */
  foreign(mesh: THREE.Mesh): boolean {
    const owner = this.bones.get((mesh as THREE.SkinnedMesh).skeleton?.bones[0]);
    return !!owner && owner !== this.tags.get(mesh)?.asset;
  }

  /** Whether a mesh hangs on a bone that did not come with it: the game has put it into a hand. A bone that nobody knows was
   *  built in code. */
  holds(bone: THREE.Object3D, mesh: THREE.Mesh): boolean {
    const asset = this.tags.get(mesh)?.asset;
    return !!asset && this.bones.get(bone) !== (asset.made ? undefined : asset);
  }

  private newCopy(asset: Asset, root: THREE.Object3D, n = asset.last + 1): Copy {
    asset.last = Math.max(asset.last, n);
    forget(asset);
    return { id: `${asset.name}#${n}`, n, born: ++this.time, asset, root: new WeakRef(root), meshes: new Map(), echoes: [] };
  }

  private join(o: THREE.Mesh, t: Tag, copy: Copy) {
    this.meet(o);
    this.tags.set(o, { ...t, copy });
    if (t.echo) copy.echoes.push({ id: partId(t), ref: new WeakRef(o) }); else copy.meshes.set(partId(t), new WeakRef(o));
  }

  private tagMesh(o: THREE.Object3D, asset: Asset, mesh: number) {
    const meshes = isMesh(o) ? [o] : o.children;
    for (const [primitive, m] of meshes.entries()) if (isMesh(m) && !this.tags.has(m)) {
      this.tags.set(m, { asset, mesh, primitive });
      if (!this.geometries.has(m.geometry)) this.geometries.set(m.geometry, { asset, mesh, primitive });
      if (!asset.idle) this.onLoaded(m);
    }
  }

  private tagNode(o: THREE.Object3D, node: number) {
    o.traverse(m => { const t = this.tags.get(m); if (t && t.node === undefined) this.tags.set(m, { ...t, node }); });
  }

  /** Makes one copy of everything under the roots that came from this asset and has no number yet. */
  private number(asset: Asset, roots: THREE.Object3D[], n?: number) {
    const copy = this.newCopy(asset, roots[0], n);
    for (const root of roots) root.traverse(o => {
      const t = this.tags.get(o);
      if (t?.asset !== asset || !isMesh(o)) return;
      this.join(o, t, copy);
      const known = this.geometries.get(o.geometry);
      if (known && known.node === undefined) this.geometries.set(o.geometry, { ...known, node: t.node });
    });
    if (copy.meshes.size) this.welcome(copy);
  }

  private welcome(copy: Copy) {
    copy.asset.copies.push(copy);
    // A mesh the game builds has its number from the others that are built the same way.
    if (!copy.asset.made) this.arrivals.set(copy, copy.asset);
    this.onCopy(copy);
  }

  /** A clone of something with several copies in it gets a new copy for each. */
  private numberClones(root: THREE.Object3D) {
    const fresh = new Map<Copy, Copy>();
    root.traverse(o => {
      const t = this.tags.get(o);
      if (!t?.copy || !isMesh(o)) return;
      if (t.asset.made) {
        // Counted when it is drawn, like every other mesh the game builds.
        this.tags.delete(o);
        this.meet(o);
        this.undrawn.push({ ref: new WeakRef(o), born: ++this.time });
        return;
      }
      let copy = fresh.get(t.copy);
      if (!copy) {
        copy = this.newCopy(t.asset, root);
        fresh.set(t.copy, copy);
      }
      this.join(o, t, copy);
    });
    for (const copy of fresh.values()) this.welcome(copy);
  }

  /** A mesh the game made itself: around a loaded geometry, or from scratch. */
  private adopt(o: THREE.Object3D) {
    if (this.unnumbered.delete(o)) this.numberClones(o);
    if (!isMesh(o) || this.met.has(o)) return;
    this.meet(o);
    const known = this.geometries.get(o.geometry), on = o.parent && this.tags.get(o.parent);
    if (known && on?.copy && on.asset === known.asset && on.mesh === known.mesh && on.primitive === known.primitive) this.join(o, { ...on, echo: true }, on.copy);
    else if (known && !this.tags.has(o)) {
      this.tags.set(o, { ...known });
      this.number(known.asset, [o]);
    } else if (!known && (!this.only || this.wanted.size)) {
      const had = this.chances();
      this.undrawn.push({ ref: new WeakRef(o), born: ++this.time, chance: had > this.had });
      this.had = had;
    }
  }

  // ------------------------------------------------------------------------------------------ meshes made in code

  /** Fingerprints of code-built meshes that have edits, with their saved source files. */
  readonly wanted = new Map<string, Uint8Array>();

  /** Has to run before a scene is drawn. By then the game has shaped and named what it built, so the same mesh gets the
   *  same key and number on every launch, and the edits it has. */
  settle(scene: THREE.Object3D) {
    const known = this.scenes.get(scene), { count } = frames, { added } = this;
    this.scenes.set(scene, { at: count, added });
    // Nobody has come or gone since the last picture. Games keep thousands of spare objects.
    if (known && known.added === added && count - known.at <= 1 && !this.hollow) return;
    if (this.heirs.length) this.back(scene);
    const came = new Map<Family, Numbered[]>(), come = (one: Numbered, family: Family) => { const list = came.get(family); if (list) list.push(one); else came.set(family, [one]); };
    this.hollow = false;
    // The very shape that was saved goes before one that only takes its place.
    const lost = this.undrawn.length ? [...this.wanted].filter(([key, bytes]) => !this.handmade.has(key) && nthOf(bytes)) : [], exact = new Set<string>();
    if (lost.length) for (const { ref } of this.undrawn) { const m = ref.deref(); if (m?.geometry.getAttribute("position")?.count && within(m, scene)) exact.add(this.madeKey(m)); }
    this.lost = new Map(lost.filter(([key]) => !exact.has(key)));
    if (this.undrawn.length) this.undrawn = this.undrawn.filter(({ ref, born, chance }) => {
      const mesh = ref.deref();
      if (mesh && !within(mesh, scene)) return true;
      if (!mesh || this.tags.has(mesh)) return false;
      // Ground that is still being worked out.
      if (!mesh.geometry.getAttribute("position")?.count) return this.hollow = true;
      const made = this.count(mesh, born, chance);
      come(made, this.handmade.get(made.key)!);
      return false;
    });
    for (const [one, family] of this.arrivals) {
      const there = whereabouts(one, scene);
      if (there === "elsewhere") continue;
      this.arrivals.delete(one);
      if (there === "here") come(one, family);
    }
    for (const [family, list] of came) this.enter(list, family, scene);
  }

  /** Numbers copies that are about to be drawn for the first time. A game that starts its level again builds everything in
   *  it anew. So one that stands where an earlier one stood at first is that one again, when that has left the screen. It
   *  gets its number, as it would on the next launch, and an edit of one copy stays on it. One that was there before the
   *  earlier one came on screen can't be it: that is another room, loaded together with the first. */
  private enter(list: Numbered[], family: Family, scene?: THREE.Object3D) {
    const over = !family.spots.some(s => this.here(s.who)), others: Numbered[] = [];
    let first = Infinity;
    for (const one of list) {
      const stands = this.stands(one), { at, half } = stands, most = Math.max(half.x, half.y, half.z);
      let found: Spot | undefined, nearest = Infinity, shared = false;
      for (const spot of this.near(family, at, half)) {
        const within = (axis: "x" | "y" | "z", room = 0) => Math.abs(at[axis] - spot.at[axis]) <= Math.max(0.5 * Math.min(half[axis], spot.half[axis]), 0.05 * most, room);
        // A coin that hovers up and down starts from another height every time.
        if (!within("x") || !within("z") || !within("y", over ? 1.7 * most : 0)) continue;
        if (scene && whereabouts(spot.who, scene) === "here") { if (within("y")) spot.shared = shared = true; continue; }
        const off = spot.at.distanceTo(at);
        if (spot.since > one.born || spot.shared && !over || off >= nearest || this.here(spot.who)) continue;
        nearest = off; found = spot;
      }
      const since = ++this.time;
      if (!found) {
        others.push(one);
        if (!one.n) this.rename(one, ++family.last);
        this.settled(family, one.spot = { n: one.n, at, half, who: one, since, shared });
        continue;
      }
      if (whereabouts(found.who) !== "nowhere") this.heirs.push({ old: found.who, heir: one, spot: found, family });
      if (one.n) first = Math.min(first, one.n);
      Object.assign(found, { who: one, since });
      one.spot = found;
      this.rename(one, found.n);
    }
    if (first < Infinity) {
      // The numbers that those were made with are free again. After a restart nobody would have had them, so whoever was
      // made after them moves up.
      const after = new Set([...others, ...[...this.arrivals].filter(([, f]) => f === family).map(([one]) => one)].filter(o => o.n > first)), taken = (l: { n: number }[]) => l.reduce((most, { n }) => Math.max(most, n), 0);
      family.last = Math.max(taken(family.spots.filter(s => !after.has(s.who))), taken(family.copies.filter(c => !after.has(c))));
      for (const one of [...after].sort((a, b) => a.n - b.n)) { this.rename(one, ++family.last); if (one.spot) one.spot.n = one.n; }
    }
    for (const one of list) {
      const { key, ref } = one as Handmade, bytes = key ? this.wanted.get(key) : undefined, mesh = bytes && ref.deref();
      if (mesh && !this.tags.has(mesh)) this.register(mesh, key, bytes, one.n);
    }
  }

  /** The spots around a place. A level can have thousands. */
  private near(family: Family, at: THREE.Vector3, half: THREE.Vector3): Iterable<Spot> {
    const { grid, spots, cell } = family, room = 0.5 * Math.max(half.x, half.y, half.z), [x0, x1, z0, z1] = [at.x - room, at.x + room, at.z - room, at.z + room].map(v => Math.floor(v / cell));
    if (!((x1 - x0 + 1) * (z1 - z0 + 1) < spots.length)) return spots;
    const out: Spot[] = [];
    for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) { const some = grid.get(`${x},${z}`); if (some) out.push(...some); }
    return out;
  }

  private settled(family: Family, spot: Spot) {
    const place = (s: Spot) => {
      const key = `${Math.floor(s.at.x / family.cell)},${Math.floor(s.at.z / family.cell)}`, some = family.grid.get(key);
      if (some) some.push(s); else family.grid.set(key, [s]);
    };
    // The first one may only start to grow, and has no size yet.
    family.cell ||= Math.max(spot.half.x, spot.half.y, spot.half.z, 0.25);
    family.spots.push(spot);
    place(spot);
    // A game that spawns all the time leaves many behind.
    if (family.spots.length >= 4096 && Math.log2(family.spots.length) % 1 === 0) {
      let many = family.spots.length - 2048;
      family.spots = family.spots.filter(s => whereabouts(s.who) !== "nowhere" || many-- <= 0);
      family.grid.clear();
      family.spots.forEach(place);
    }
  }

  /** A copy whose number another one has got is in the picture again, as in a room that the player comes back to. The
   *  other one was somebody else after all. */
  private back(scene: THREE.Object3D) {
    const is = this.heirs.filter(h => whereabouts(h.old) !== "nowhere" && whereabouts(h.heir) !== "nowhere"), returned = new Map<Spot, Numbered>(), own: (typeof is) = [];
    for (const h of is) if (!returned.has(h.spot) && whereabouts(h.old, scene) === "here") returned.set(h.spot, h.old);
    if (returned.size) for (const h of is) {
      const { spot, heir, family } = h, old = returned.get(spot);
      // Whose number the one that is back had itself is still open.
      if (!old || heir === old) { own.push(h); continue; }
      if (this.copyOf(heir)?.claimed) continue;
      this.rename(heir, ++family.last);
      this.settled(family, heir.spot = { n: heir.n, ...this.stands(heir), who: heir, since: ++this.time });
    }
    for (const [spot, old] of returned) spot.who = old;
    this.heirs = returned.size ? own : is;
  }

  /** Whether something is in a scene that has been drawn in this frame. */
  private here(one: Numbered): boolean {
    for (const ref of one.meshes.values()) for (let o: THREE.Object3D | null | undefined = ref.deref(); o; o = o.parent) if (this.scenes.get(o)?.at === frames.count) return true;
    return false;
  }

  /** The middle of a copy in the world, and half its size along each axis. */
  private stands(one: Numbered): { at: THREE.Vector3; half: THREE.Vector3 } {
    for (const ref of one.meshes.values()) {
      const mesh = ref.deref() as THREE.InstancedMesh | undefined;
      if (!mesh) continue;
      const shape = extentOf(this.original(mesh.geometry)), box = new THREE.Box3(), part = new THREE.Box3(), at = new THREE.Matrix4();
      // A piece of a forest: its trees tell where it is, and not the mesh.
      if (mesh.isInstancedMesh) for (let i = 0; i < mesh.count; i += Math.ceil(mesh.count / 1000)) { mesh.getMatrixAt(i, at); box.union(part.copy(shape).applyMatrix4(at)); } else box.copy(shape);
      mesh.updateWorldMatrix(true, false);
      if (!box.isEmpty()) return { at: box.applyMatrix4(mesh.matrixWorld).getCenter(new THREE.Vector3()), half: box.getSize(new THREE.Vector3()).divideScalar(2) };
    }
    return { at: new THREE.Vector3(), half: new THREE.Vector3(1, 1, 1) };
  }

  private copyOf(one: Numbered): Copy | undefined {
    const { ref } = one as Handmade, mesh = ref?.deref();
    return ref ? mesh && this.tags.get(mesh)?.copy : one as Copy;
  }

  private rename(one: Numbered, n: number) {
    if (one.n === n) return;
    const copy = this.copyOf(one);
    one.n = n;
    if (!copy) return;
    copy.n = n;
    copy.id = `${copy.asset.name}#${n}`;
    this.onCopy(copy);
  }

  /** Saved shapes by chance that have not turned up. */
  private lost = new Map<string, Uint8Array>();

  /** Which one of its kind a shape is, and the key that it goes by. A game that jitters a rock with random numbers builds
   *  another one on every launch, so there the same one in the order of its kind takes the place of the saved one. */
  private place(mesh: THREE.Mesh): { key: string; nth: number } {
    const own = this.madeKey(mesh), g = this.original(mesh.geometry), corners = g.getAttribute("position").count, kind = `${kindIn(own)} ${corners} ${g.index?.count ?? 0}`, all = this.kinds.get(kind) ?? new Map<string, number>();
    this.kinds.set(kind, all);
    if (!all.has(own)) all.set(own, all.size + 1);
    const nth = all.get(own)!;
    if (!this.wanted.has(own) && !this.known.has(own)) for (const [key, bytes] of this.lost) {
      const was = nthOf(bytes)!, size = extentOf(g).getSize(new THREE.Vector3()), most = Math.max(size.x, size.y, size.z) / Math.max(...was.size);
      if (kindIn(key) !== kindIn(own) || was.nth !== nth || was.corners !== corners || was.index !== (g.index?.count ?? 0) || !(most > 0.25 && most < 4)) continue;
      this.lost.delete(key);
      this.known.set(own, key);
      // The edits work on the shape that is here.
      this.wanted.set(key, saveMesh(mesh, nth));
      break;
    }
    return { key: this.known.get(own) ?? own, nth };
  }

  private count(mesh: THREE.Mesh, born = ++this.time, chance = false): Handmade {
    const { key, nth } = this.place(mesh), family: Family & { copies: Handmade[] } = this.handmade.get(key) ?? { copies: [], last: 0, spots: [], grid: new Map(), cell: 0 }, ref = new WeakRef(mesh);
    const made: Handmade = { ref, key, n: 0, born, version: versionOf(this.original(mesh.geometry)), meshes: new Map([["", ref]]), nth: chance ? nth : undefined };
    forget(family);
    family.copies.push(made);
    this.handmade.set(key, family);
    this.entries.set(mesh, made);
    return made;
  }

  /** Whether the game has changed the shape of a mesh it built since it first drew it. */
  reshaped(mesh: THREE.Mesh): boolean { const h = this.entries.get(mesh); return !!h && versionOf(this.original(mesh.geometry)) > h.version; }

  /** The code-built meshes with edits that have not turned up. */
  missing(): string[] { return [...this.wanted.keys()].filter(k => !this.assets.has(k)); }

  private madeKey(mesh: THREE.Mesh): string {
    const g = this.original(mesh.geometry), version = versionOf(g), known = this.prints.get(g), position = g.getAttribute("position");
    let print = known && known.version === version ? known.print : "";
    if (!print) {
      const { array } = position as THREE.BufferAttribute & { array: Float32Array };
      print = array ? fingerprint(new Uint8Array(array.buffer, array.byteOffset, array.byteLength)) : g.type;
      this.prints.set(g, { version, print });
    }
    return `code:${(kindOf(mesh.name) || g.type).replace(/[^\w-]+/g, "_")}-${print}`;
  }

  private register(mesh: THREE.Mesh, key: string, bytes: Uint8Array, n: number) {
    let asset = this.assets.get(key);
    if (!asset) {
      const name = titleOf(mesh).replace(/[^\p{L}\p{N} _-]/gu, "") || "Object";
      asset = this.newAsset(key, name, bytes);
      asset.made = true;
      this.assets.set(key, asset);
    }
    this.tags.set(mesh, { asset, mesh: 0, primitive: 0, node: 0 });
    this.number(asset, [mesh], n);
  }

  /** Turns a code-built mesh into an asset, with every other mesh that was built the same way as its copies. */
  adoptMade(mesh: THREE.Mesh, save: (mesh: THREE.Mesh, nth?: number) => Uint8Array): Tag | undefined {
    let own = this.entries.get(mesh);
    if (!own && !this.tags.has(mesh) && mesh.geometry.getAttribute("position")?.count) { own = this.count(mesh); this.enter([own], this.handmade.get(own.key)!); }
    if (own && !this.tags.has(mesh)) {
      const bytes = this.wanted.get(own.key) ?? save(mesh, (this.handmade.get(own.key)!.copies as Handmade[]).find(h => h.nth)?.nth);
      this.wanted.set(own.key, bytes);
      for (const h of this.handmade.get(own.key)!.copies) {
        const m = h.ref.deref();
        if (m && !this.tags.has(m)) this.register(m, h.key, bytes, h.n);
      }
    }
    return this.tags.get(mesh);
  }
}

/** The part of a key that a name gave. */
const kindIn = (key: string) => key.replace(/-[0-9a-f]+$/, "");

/** Whether something is in a scene, somewhere else or garbage. This runs for thousands of spare copies in every frame. */
function whereabouts(one: Numbered, scene?: THREE.Object3D): "here" | "elsewhere" | "nowhere" {
  let out: "elsewhere" | "nowhere" = "nowhere";
  for (const ref of one.meshes.values()) {
    const mesh = ref.deref();
    if (!mesh) continue;
    if (!scene) return "elsewhere";
    if (within(mesh, scene)) return "here";
    out = "elsewhere";
  }
  return out;
}

/** Drops the copies that are garbage, now and then: a game that spawns all the time leaves many behind. */
function forget(family: Family) {
  if (family.copies.length >= 64 && Math.log2(family.copies.length) % 1 === 0) family.copies = family.copies.filter(c => whereabouts(c) !== "nowhere");
}

/** Where a built site has the files of its project. `files`: those with another path than in the project. `root`: the
 *  folder of the project that the site starts from. `page`: the page's place in the site, which can be put anywhere on a
 *  server. */
export interface Site { files?: Record<string, string>; root?: string; page?: string }
/** From the address that a game asks for to the file of its project. Empty for a file of somebody else's. */
export const fileIn = ({ files = {}, root, page = "" }: Site) => {
  // From the address at the start: a game can show another one later. A desktop game has all of its origin to itself.
  const { origin } = new URL(location.href), top = "__native" in globalThis ? [] : pathIn(location.href).split("/").slice(0, -page.split("/").length), base = top.map(d => d + "/").join("");
  const named = new Map(Object.entries(files).map(([to, from]) => [to.normalize("NFC"), from]));
  return (url: string): string => {
    const at = new URL(url, location.href), whole = pathIn(url);
    if (/^(blob|data):$/.test(at.protocol) || at.origin !== origin || !whole.startsWith(base)) return "";
    const path = whole.slice(base.length);
    return named.get(path.normalize("NFC")) ?? (root ? `${root}/${path}` : path);
  };
};

export function pathIn(url: string): string {
  const { pathname } = new URL(url, location.href);
  // A file can have a bare % in its name.
  try { return decodeURIComponent(pathname).slice(1); } catch { return pathname.slice(1); }
}

/** Whether an object is a scene's, however deep. */
export function within(o: THREE.Object3D, scene: THREE.Object3D): boolean {
  for (let at: THREE.Object3D | null = o; at; at = at.parent) if (at === scene) return true;
  return false;
}

export function inScene(copy: Pick<Copy, "meshes">, scene: THREE.Object3D): boolean {
  for (const ref of copy.meshes.values()) { const m = ref.deref(); if (m && within(m, scene)) return true; }
  return false;
}

/** 64 bits of FNV-1a, enough to tell the objects of one game apart. */
export function fingerprint(bytes: Uint8Array): string {
  let a = 0x811c9dc5, b = 0xcbf29ce4;
  for (let i = 0; i < bytes.length; i++) { a = Math.imul(a ^ bytes[i], 0x01000193); b = Math.imul(b ^ bytes[i] ^ (a >>> 24), 0x01000193); }
  return (a >>> 0).toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0");
}
