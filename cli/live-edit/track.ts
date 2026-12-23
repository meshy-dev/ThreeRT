// Knows which mesh came from which part of which GLB, without any help from the game.
//
// GLTFLoader is caught as three.js announces it, so a game's own copy of the loader works too. A tag follows an
// object through clone(), and through a geometry that the game puts on a mesh of its own. Copies are numbered per
// asset in the order they come to be, which is the same on every launch of a game that builds its world the same way.
import * as THREE from "three/webgpu";
import { loadModel, type Model } from "../src/edit-model.ts";

export interface Copy {
  /** The asset's name and the copy's number. */
  id: string; n: number; asset: Asset; root: WeakRef<THREE.Object3D>; meshes: Map<string, WeakRef<THREE.Mesh>>;
  /** Meshes that show the shape of one of the others once more, such as a toon outline. */
  echoes: { id: string; ref: WeakRef<THREE.Mesh> }[];
}
export interface Asset {
  /** The file's path in the project, or `code:` and a fingerprint for a mesh the game builds itself. */
  key: string; name: string; bytes: Uint8Array;
  copies: Copy[]; /** The last number a copy got. */ last: number;
  model(): Model;
  /** A mesh the game builds in code. */
  made?: boolean;
  /** A file that the game has inside its own code. The project has no GLB file for it yet. */
  inside?: boolean;
}
/** A mesh the game built in code: how often its geometry had been written when it was first drawn, and which one of the
 *  meshes built the same way it is. */
interface Handmade { ref: WeakRef<THREE.Mesh>; key: string; n: number; version: number }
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
  private handmade: Handmade[] = [];
  private undrawn: WeakRef<THREE.Mesh>[] = [];
  private readonly counts = new Map<string, number>();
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
      const proto = Object.getPrototypeOf(t);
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
      const own = Object.create(this);
      own.liveEditURL = this.manager.resolveURL((this.path || "") + url);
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
      const asset = tracker.asset(this.liveEditURL, bytes);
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

  private asset(url: string | undefined, bytes: Uint8Array): Asset {
    const key = url ? decodeURIComponent(new URL(url, location.href).pathname).slice(1) : "code:Model-" + fingerprint(bytes);
    let asset = this.assets.get(key);
    if (!asset) {
      this.assets.set(key, asset = this.newAsset(key, url ? key.replace(/^.*\//, "").replace(/\.glb$/i, "") : "Model", bytes));
      asset.inside = !url;
    }
    return asset;
  }

  private newAsset(key: string, name: string, bytes: Uint8Array): Asset {
    let model: Model | undefined;
    // The loader's buffer is the game's. Take a copy, in case the game reuses it.
    const own = bytes.slice();
    return { key, name, bytes: own, copies: [], last: 0, model: () => model ??= loadModel(own) };
  }

  /** Whether a mesh moves with the bones of another file, as armour does on its wearer. */
  foreign(mesh: THREE.Mesh): boolean {
    const owner = this.bones.get((mesh as THREE.SkinnedMesh).skeleton?.bones[0]);
    return !!owner && owner !== this.tags.get(mesh)?.asset;
  }

  private newCopy(asset: Asset, root: THREE.Object3D, n = asset.last + 1): Copy {
    asset.last = Math.max(asset.last, n);
    // A game that spawns all the time leaves many behind.
    if (asset.copies.length >= 64 && Math.log2(asset.copies.length) % 1 === 0) asset.copies = asset.copies.filter(c => [...c.meshes.values()].some(r => r.deref()));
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
    if (!copy.meshes.size) return;
    asset.copies.push(copy);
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
        t.asset.copies.push(copy);
        fresh.set(t.copy, copy);
      }
      this.join(o, t, copy);
    });
    for (const copy of fresh.values()) this.onCopy(copy);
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
    if (!this.undrawn.length) return;
    this.undrawn = this.undrawn.filter(ref => {
      const mesh = ref.deref();
      if (mesh && !within(mesh, scene)) return true;
      if (mesh) this.count(mesh);
      return false;
    });
  }

  private count(mesh: THREE.Mesh): Handmade | undefined {
    if (this.tags.has(mesh) || !mesh.geometry.getAttribute("position")?.count) return;
    const key = this.madeKey(mesh), n = (this.counts.get(key) ?? 0) + 1, version = versionOf(this.original(mesh.geometry)), made = { ref: new WeakRef(mesh), key, n, version };
    this.counts.set(key, n);
    this.handmade.push(made);
    if (this.handmade.length > 2048 && Math.log2(this.handmade.length) % 1 === 0) this.handmade = this.handmade.filter(h => h.ref.deref());
    const bytes = this.wanted.get(key);
    if (bytes) this.register(mesh, key, bytes, n);
    return made;
  }

  private entry(mesh: THREE.Mesh) { return this.handmade.find(h => h.ref.deref() === mesh); }

  /** Whether the game has changed the shape of a mesh it built since it first drew it. */
  reshaped(mesh: THREE.Mesh): boolean { const h = this.entry(mesh); return !!h && versionOf(this.original(mesh.geometry)) > h.version; }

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
    const own = this.entry(mesh) ?? this.count(mesh);
    if (own && !this.tags.has(mesh)) {
      const bytes = this.wanted.get(own.key) ?? save(mesh);
      this.wanted.set(own.key, bytes);
      for (const h of this.handmade) {
        const m = h.key === own.key && h.ref.deref();
        if (m && !this.tags.has(m)) this.register(m, h.key, bytes, h.n);
      }
    }
    return this.tags.get(mesh);
  }
}

/** Every write to a vertex buffer raises its version. */
const versionOf = (g: THREE.BufferGeometry) => { const p = g.getAttribute("position") as any; return (p?.data ?? p)?.version ?? 0; };

/** Whether an object is a scene's, however deep. */
export function within(o: THREE.Object3D, scene: THREE.Object3D): boolean {
  for (let at: THREE.Object3D | null = o; at; at = at.parent) if (at === scene) return true;
  return false;
}

/** 64 bits of FNV-1a, enough to tell the objects of one game apart. */
export function fingerprint(bytes: Uint8Array): string {
  let a = 0x811c9dc5, b = 0xcbf29ce4;
  for (let i = 0; i < bytes.length; i++) { a = Math.imul(a ^ bytes[i], 0x01000193); b = Math.imul(b ^ bytes[i] ^ (a >>> 24), 0x01000193); }
  return (a >>> 0).toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0");
}
