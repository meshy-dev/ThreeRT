// Knows which mesh came from which part of which GLB, without any help from the game.
//
// GLTFLoader is caught as three.js announces it, so a game's own copy of the loader works too. A tag follows an
// object through clone(), and through a geometry that the game puts on a mesh of its own. Copies are numbered per
// asset in the order they come to be, which is the same on every launch of a game that builds its world the same way.
import * as THREE from "three/webgpu";
import { loadModel, type Model } from "../src/edit-model.ts";

export interface Copy { id: string; asset: Asset; root: WeakRef<THREE.Object3D>; meshes: Map<string, WeakRef<THREE.Mesh>> }
export interface Asset {
  /** The file's path in the project, or `code:` and a fingerprint for a mesh the game builds itself. */
  key: string; name: string; bytes: Uint8Array;
  copies: Copy[];
  model(): Model;
  made?: boolean;
}
export interface Tag { asset: Asset; mesh?: number; primitive: number; node?: number; copy?: Copy }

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
  /** Meshes the game built in code, in the order it added them. */
  private readonly handmade: WeakRef<THREE.Mesh>[] = [];
  private readonly met = new WeakSet<THREE.Object3D>();
  private loading?: { asset: Asset };
  private cloning = 0;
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

    const objects = THREE.Object3D.prototype as any, { copy, add } = objects;
    objects.copy = function (this: THREE.Object3D, source: THREE.Object3D, recursive?: boolean) {
      tracker.cloning++;
      try { copy.call(this, source, recursive); } finally { tracker.cloning--; }
      const tag = tracker.tags.get(source);
      // While the file is still loading, the clone belongs to another node than its original.
      if (tag && !tracker.quiet) tracker.tags.set(this, tag.copy ? { ...tag } : { ...tag, node: undefined });
      if (!tracker.cloning && !tracker.quiet) tracker.numberClones(this);
      return this;
    };
    objects.add = function (this: THREE.Object3D, ...children: THREE.Object3D[]) {
      const result = add.apply(this, children);
      if (!tracker.quiet && !tracker.loading) for (const c of children) c?.traverse?.(o => tracker.adopt(o));
      return result;
    };
    const geometry = THREE.BufferGeometry.prototype as any, copyGeometry = geometry.copy;
    geometry.copy = function (this: THREE.BufferGeometry, source: THREE.BufferGeometry) {
      const tag = tracker.geometries.get(source);
      if (tag && !tracker.quiet) tracker.geometries.set(this, tag);
      return copyGeometry.call(this, source);
    };
  }

  private hookLoader(proto: any) {
    const tracker = this, { load, parse } = proto;
    proto.load = function (this: any, url: string, ...rest: unknown[]) {
      // The address travels on a derived loader, so two loads at once can't mix theirs up.
      const own = Object.create(this);
      own.liveEditURL = this.manager.resolveURL((this.path || "") + url);
      return load.call(own, url, ...rest);
    };
    const plugin = (parser: any) => {
      const { asset } = tracker.loading!, get = parser.getDependency, done = new Map<string, Promise<any>>();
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
          tracker.number(asset, roots);
          onLoad(gltf);
        }, onError);
      } finally { tracker.loading = undefined; }
    };
  }

  private asset(url: string | undefined, bytes: Uint8Array): Asset {
    const key = url ? decodeURIComponent(new URL(url, location.href).pathname).slice(1) : "data:" + fingerprint(bytes);
    let asset = this.assets.get(key);
    if (!asset) this.assets.set(key, asset = this.newAsset(key, key.replace(/^.*\//, "").replace(/\.glb$/i, ""), bytes));
    return asset;
  }

  private newAsset(key: string, name: string, bytes: Uint8Array): Asset {
    let model: Model | undefined;
    // The loader's buffer is the game's. Take a copy, in case the game reuses it.
    const own = bytes.slice();
    return { key, name, bytes: own, copies: [], model: () => model ??= loadModel(own) };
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
  private number(asset: Asset, roots: THREE.Object3D[]) {
    const copy: Copy = { id: `${asset.name}#${asset.copies.length + 1}`, asset, root: new WeakRef(roots[0]), meshes: new Map() };
    for (const root of roots) root.traverse(o => {
      const t = this.tags.get(o);
      if (t?.asset !== asset || !isMesh(o)) return;
      this.met.add(o);
      this.tags.set(o, { ...t, copy });
      copy.meshes.set(partId(t), new WeakRef(o));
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
      let copy = fresh.get(t.copy);
      if (!copy) {
        copy = { id: `${t.asset.name}#${t.asset.copies.length + 1}`, asset: t.asset, root: new WeakRef(root), meshes: new Map() };
        t.asset.copies.push(copy);
        fresh.set(t.copy, copy);
      }
      this.met.add(o);
      this.tags.set(o, { ...t, copy });
      copy.meshes.set(partId(t), new WeakRef(o));
    });
    for (const copy of fresh.values()) this.onCopy(copy);
  }

  /** A mesh the game made itself: around a loaded geometry, or from scratch. */
  private adopt(o: THREE.Object3D) {
    if (!isMesh(o) || this.met.has(o)) return;
    this.met.add(o);
    const known = this.geometries.get(o.geometry);
    if (known && !this.tags.has(o)) {
      this.tags.set(o, { ...known });
      this.number(known.asset, [o]);
    } else if (!known) {
      this.handmade.push(new WeakRef(o));
      // Edits of such meshes exist already: see whether this is one of them.
      if (this.wanted.size) this.claim(o);
    }
  }

  // ------------------------------------------------------------------------------------------ meshes made in code

  /** Fingerprints of code-built meshes that have edits, with their saved source files. */
  readonly wanted = new Map<string, Uint8Array>();

  private claim(mesh: THREE.Mesh) {
    const key = madeKey(mesh), bytes = this.wanted.get(key);
    if (bytes) this.register(mesh, key, bytes);
  }

  /** Makes assets of the code-built meshes with edits. Call it when `wanted` has changed. */
  claimAll() {
    for (const ref of this.handmade) { const m = ref.deref(); if (m && !this.tags.has(m)) this.claim(m); }
  }

  private register(mesh: THREE.Mesh, key: string, bytes: Uint8Array) {
    let asset = this.assets.get(key);
    if (!asset) {
      const name = (mesh.name || mesh.geometry.type.replace(/Geometry$/, "") || "Object").replace(/[^\w -]/g, "");
      asset = this.newAsset(key, name, bytes);
      asset.made = true;
      this.assets.set(key, asset);
    }
    this.tags.set(mesh, { asset, mesh: 0, primitive: 0, node: 0 });
    this.number(asset, [mesh]);
  }

  /** Turns a code-built mesh into an asset, with every other mesh that was built the same way as its copies. */
  adoptMade(mesh: THREE.Mesh, save: (mesh: THREE.Mesh) => Uint8Array): Tag | undefined {
    const key = madeKey(mesh), bytes = save(mesh);
    for (const ref of this.handmade) {
      const m = ref.deref();
      if (m && !this.tags.has(m) && (m === mesh || madeKey(m) === key)) this.register(m, key, bytes);
    }
    if (!this.tags.has(mesh)) this.register(mesh, key, bytes);
    this.wanted.set(key, bytes);
    return this.tags.get(mesh);
  }
}

function madeKey(mesh: THREE.Mesh): string {
  const g = mesh.geometry as THREE.BufferGeometry & { parameters?: object };
  const position = g.getAttribute("position");
  const shape = fingerprint(new Uint8Array(position.array.buffer, position.array.byteOffset, position.array.byteLength));
  return `code:${(mesh.name || g.type).replace(/[^\w-]+/g, "_")}-${shape}`;
}

/** 64 bits of FNV-1a, enough to tell the objects of one game apart. */
export function fingerprint(bytes: Uint8Array): string {
  let a = 0x811c9dc5, b = 0xcbf29ce4;
  for (let i = 0; i < bytes.length; i++) { a = Math.imul(a ^ bytes[i], 0x01000193); b = Math.imul(b ^ bytes[i] ^ (a >>> 24), 0x01000193); }
  return (a >>> 0).toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0");
}
