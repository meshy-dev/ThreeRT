// Knows which mesh came from which part of which GLB, without any help from the game.
//
// GLTFLoader is caught as three.js announces it, so a game's own copy of the loader works too. A tag follows an
// object through clone(), and through a geometry that the game puts on a mesh of its own. Copies are numbered per
// asset in the order they come to be, which is the same on every launch of a game that builds its world the same way.
import * as THREE from "three/webgpu";
import { loadModel, type Model } from "../src/edit-model.ts";
import { frames } from "./stage.ts";

/** Something with a number. */
interface Numbered {
  /** 0: it was in a level that is over, and gets a new one if it comes back. */
  n: number; meshes: Map<string, WeakRef<THREE.Mesh>>;
  /** It was in a scene that the game drew. */
  drawn?: boolean;
}
/** What is numbered together. */
interface Family {
  copies: Numbered[]; /** The last number a copy got. */ last: number;
  /** The numbers of copies that were drawn and are garbage by now. */
  gone: number[];
}
export interface Copy extends Numbered {
  /** The asset's name and the copy's number. */
  id: string; asset: Asset; root: WeakRef<THREE.Object3D>;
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
}
/** A mesh the game built in code, one of those built the same way. `version`: how often its geometry had been written
 *  when it was first drawn. */
interface Handmade extends Numbered { ref: WeakRef<THREE.Mesh>; key: string; version: number }
export interface Tag { asset: Asset; mesh?: number; primitive: number; node?: number; copy?: Copy; echo?: boolean }

export const partId = (t: Tag) => `${t.node}/${t.primitive}`;
const isMesh = (o: THREE.Object3D): o is THREE.Mesh => !!(o as THREE.Mesh).isMesh;

export class Tracker {
  readonly assets = new Map<string, Asset>();
  /** Every new copy, right after the game got it. */
  onCopy: (copy: Copy) => void = () => {};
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
  private undrawn: WeakRef<THREE.Mesh>[] = [];
  /** Copies that no drawn scene has had yet, in the order they were made. `since`: the frame in which one did, while it
   *  is open whether it takes the place of an older one. */
  private readonly arrivals = new Map<Numbered, { family: Family; since?: number }>();
  /** The frame in which a scene was drawn last, and how many frames that was after the time before. */
  private readonly scenes = new WeakMap<THREE.Object3D, { at: number; gap: number }>();
  private readonly prints = new WeakMap<THREE.BufferGeometry, { version: number; print: string }>();
  private readonly met = new WeakSet<THREE.Object3D>();
  /** Everything in `met`, to look through. */
  private everything: WeakRef<THREE.Mesh>[] = [];
  /** Meshes met since somebody last asked. */
  private newcomers: THREE.Mesh[] = [];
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
    const seen = new WeakSet<object>(), tracker = this;
    observe(thing => {
      const t = thing as any;
      if (t.clipAction && t.setTime) this.mixers.add(new WeakRef(t));
      if (typeof t.setMeshoptDecoder !== "function" || typeof t.parse !== "function") return;
      // The class that has the two itself. A game's own class made from it goes through the same hooks.
      let proto = Object.getPrototypeOf(t);
      for (let p = proto; p; p = Object.getPrototypeOf(p)) if (Object.hasOwn(p, "parse") && Object.hasOwn(p, "setMeshoptDecoder")) proto = p;
      if (seen.has(proto)) return;
      seen.add(proto);
      this.hookLoader(proto);
    });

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
    this.newcomers.push(mesh);
    if (this.everything.length > 2048 && Math.log2(this.everything.length) % 1 === 0) this.everything = this.everything.filter(r => r.deref());
  }

  /** Every mesh the game has put anywhere and still holds. */
  *meshes(): Generator<THREE.Mesh> { for (const r of this.everything) { const m = r.deref(); if (m) yield m; } }

  /** The meshes that are new since the last call. */
  fresh(): THREE.Mesh[] { return this.newcomers.splice(0); }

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
      this.register(plugin);
      tracker.loading = { asset };
      try {
        // The plugin runs inside this call. The rest of the loading does not need `loading` any more.
        return parse.call(this, data, path, (gltf: any) => {
          const roots: THREE.Object3D[] = gltf.scenes?.length ? gltf.scenes : [gltf.scene];
          for (const r of roots) r.traverse(o => { if ((o as THREE.Bone).isBone) tracker.bones.set(o, asset); });
          tracker.number(asset, roots);
          onLoad(gltf);
        }, onError);
      } finally { tracker.loading = undefined; }
    };
  }

  /** `asked`: the address before the game's loading manager put another one in its place. */
  private asset(url: string | undefined, bytes: Uint8Array, asked = ""): Asset {
    // A file that the game holds in memory has an address, but no place in the project.
    const path = url && !/^(blob|data):/i.test(url) ? decodeURIComponent(new URL(url, location.href).pathname).slice(1) : "", held = !path || path.startsWith("__threert_blob/");
    const nameOf = (file: string) => file.replace(/^.*\//, "").replace(/\.glb$/i, "");
    const name = held ? /^[\w./ -]+\.glb$/i.test(asked) ? nameOf(asked).replace(/[^\w-]+/g, "_") : "Model" : nameOf(path), key = held ? `code:${name}-${fingerprint(bytes)}` : path;
    let asset = this.assets.get(key);
    if (!asset) {
      this.assets.set(key, asset = this.newAsset(key, name, bytes));
      asset.inside = held;
    }
    return asset;
  }

  private newAsset(key: string, name: string, bytes: Uint8Array): Asset {
    let model: Model | undefined;
    // The loader's buffer is the game's. Take a copy, in case the game reuses it.
    const own = bytes.slice();
    return { key, name, bytes: own, copies: [], last: 0, gone: [], model: () => model ??= loadModel(own) };
  }

  /** Whether a mesh moves with the bones of another file, as armour does on its wearer. */
  foreign(mesh: THREE.Mesh): boolean {
    const owner = this.bones.get((mesh as THREE.SkinnedMesh).skeleton?.bones[0]);
    return !!owner && owner !== this.tags.get(mesh)?.asset;
  }

  private newCopy(asset: Asset, root: THREE.Object3D, n = asset.last + 1): Copy {
    asset.last = Math.max(asset.last, n);
    forget(asset);
    return { id: `${asset.name}#${n}`, n, asset, root: new WeakRef(root), meshes: new Map(), echoes: [] };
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
      this.onLoaded(m);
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
    if (!copy.asset.made) this.arrivals.set(copy, { family: copy.asset });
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
        this.undrawn.push(new WeakRef(o));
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
    } else if (!known) this.undrawn.push(new WeakRef(o));
  }

  // ------------------------------------------------------------------------------------------ meshes made in code

  /** Fingerprints of code-built meshes that have edits, with their saved source files. */
  readonly wanted = new Map<string, Uint8Array>();

  /** Has to run before a scene is drawn. By then the game has shaped and named what it built, so the same mesh gets the
   *  same key and number on every launch, and the edits it has. */
  settle(scene: THREE.Object3D) {
    const { count } = frames, known = this.scenes.get(scene), gap = known ? count - known.at : 1;
    // A scene that comes back after a long time has not been drawn all along.
    if (gap || !known) this.scenes.set(scene, { at: count, gap: gap > 30 ? 1 : gap });
    if (this.undrawn.length) this.undrawn = this.undrawn.filter(ref => {
      const mesh = ref.deref();
      if (mesh && !within(mesh, scene)) return true;
      if (mesh) this.count(mesh);
      return false;
    });
    if (this.arrivals.size) this.arrive(scene);
  }

  /** Numbers what is drawn for the first time. A game that starts its level again builds everything in it anew: when
   *  nothing of the old level is on screen any more, the new copies get the numbers of the old ones, as they would on the
   *  next launch, so that an edit of one copy stays on it. */
  private arrive(scene: THREE.Object3D) {
    const came = new Map<Family, { list: Numbered[]; since: number }>();
    for (const [one, a] of this.arrivals) {
      if (!alive(one)) { this.arrivals.delete(one); continue; }
      if (!inScene(one, scene)) continue;
      const known = came.get(a.family), since = a.since ??= frames.count;
      if (known) { known.list.push(one); known.since = Math.min(known.since, since); } else came.set(a.family, { list: [one], since });
    }
    for (const [family, { list, since }] of came) {
      const old = family.copies.filter(c => c.drawn), here = old.reduce((most, c) => Math.max(most, this.here(c, since)), 0);
      // Another scene had some a frame ago. Whether that one is over shows when its turn comes.
      if (here === 1) continue;
      for (const one of list) { this.arrivals.delete(one); one.drawn = true; }
      const free = here || !old.length && !family.gone.length ? [] : [...family.gone.splice(0), ...old.map(c => c.n)].sort((a, b) => a - b);
      if (free.length) {
        for (const one of old) { one.drawn = false; this.rename(one, 0); this.arrivals.set(one, { family }); }
        // Those that were made after them and wait for their turn come next.
        const first = Math.min(...list.map(c => c.n || Infinity)), waiting = family.copies.filter(c => !c.drawn && c.n > first), all = [...list, ...waiting];
        family.last = family.copies.reduce((most, c) => all.includes(c) ? most : Math.max(most, c.n), 0);
        for (const one of all) { const n = free.shift() ?? family.last + 1; family.last = Math.max(family.last, n); this.rename(one, n); }
      } else for (const one of list) if (!one.n) this.rename(one, ++family.last);
    }
  }

  /** 2: in a scene that the game has drawn since a frame. 1: in one that it may be about to draw again. 0: in none that it
   *  still draws. */
  private here(one: Numbered, since: number): number {
    let out = 0;
    for (const ref of one.meshes.values()) for (let o: THREE.Object3D | null | undefined = ref.deref(); o; o = o.parent) {
      const scene = this.scenes.get(o);
      if (scene && scene.at >= since) return 2;
      if (scene && frames.count - scene.at <= scene.gap) out = 1;
    }
    return out;
  }

  private rename(one: Numbered, n: number) {
    const { ref } = one as Handmade, mesh = ref?.deref(), copy = ref ? mesh && this.tags.get(mesh)?.copy : one as Copy;
    if (one.n === n) return;
    one.n = n;
    if (!copy) return;
    copy.n = n;
    copy.id = `${copy.asset.name}#${n}`;
    if (n) this.onCopy(copy);
  }

  private count(mesh: THREE.Mesh): Handmade | undefined {
    if (this.tags.has(mesh) || !mesh.geometry.getAttribute("position")?.count) return;
    const key = this.madeKey(mesh), family = this.handmade.get(key) ?? { copies: [], last: 0, gone: [] }, ref = new WeakRef(mesh);
    const made: Handmade = { ref, key, n: ++family.last, version: versionOf(this.original(mesh.geometry)), meshes: new Map([["", ref]]) };
    forget(family);
    family.copies.push(made);
    this.handmade.set(key, family);
    this.entries.set(mesh, made);
    this.arrivals.set(made, { family });
    const bytes = this.wanted.get(key);
    if (bytes) this.register(mesh, key, bytes, made.n);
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
    return `code:${(mesh.name || g.type).replace(/[^\w-]+/g, "_")}-${print}`;
  }

  private register(mesh: THREE.Mesh, key: string, bytes: Uint8Array, n: number) {
    let asset = this.assets.get(key);
    if (!asset) {
      const name = (mesh.name || mesh.geometry.type.replace(/Geometry$/, "") || "Object").replace(/[^\w -]/g, "");
      asset = this.newAsset(key, name, bytes);
      asset.made = true;
      this.assets.set(key, asset);
    }
    this.tags.set(mesh, { asset, mesh: 0, primitive: 0, node: 0 });
    this.number(asset, [mesh], n);
  }

  /** Turns a code-built mesh into an asset, with every other mesh that was built the same way as its copies. */
  adoptMade(mesh: THREE.Mesh, save: (mesh: THREE.Mesh) => Uint8Array): Tag | undefined {
    const own = this.entries.get(mesh) ?? this.count(mesh);
    if (own && !this.tags.has(mesh)) {
      const bytes = this.wanted.get(own.key) ?? save(mesh);
      this.wanted.set(own.key, bytes);
      for (const h of this.handmade.get(own.key)!.copies) {
        const m = h.ref.deref();
        if (m && !this.tags.has(m)) this.register(m, h.key, bytes, h.n);
      }
    }
    return this.tags.get(mesh);
  }
}

const alive = (one: Numbered) => { for (const r of one.meshes.values()) if (r.deref()) return true; return false; };

/** Drops the copies that are garbage, now and then: a game that spawns all the time leaves many behind. */
function forget(family: Family) {
  if (family.copies.length < 64 || Math.log2(family.copies.length) % 1) return;
  family.copies = family.copies.filter(c => { const keep = alive(c); if (!keep && c.drawn) family.gone.push(c.n); return keep; });
}

/** Every write to a vertex buffer raises its version. */
const versionOf = (g: THREE.BufferGeometry) => { const p = g.getAttribute("position") as any; return (p?.data ?? p)?.version ?? 0; };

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
