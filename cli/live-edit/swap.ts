// Puts an edited asset into the running game. The game keeps its own Mesh objects, so its references, animations and
// parents stay as they are; only the geometry and a few material values change under them.
//
// A new geometry has the same attributes in the same formats as the old one. The renderer then reuses its compiled
// shaders and the new shape shows in the next frame, in shadows and reflections too.
import * as THREE from "three/webgpu";
import type { Look, Model, Part } from "../src/edit-model.ts";
import { applies, evaluate, variant, type Result, type Step, type StepCache } from "../src/edit-plan.ts";
import { partId, type Asset, type Copy, type Tracker } from "./track.ts";

type Numbers = Float32Array | Uint8Array | Uint16Array | Uint32Array | Int8Array | Int16Array | Int32Array;
type AnyMaterial = THREE.Material & Record<string, any>;
/** What the game gave a mesh, before any edit. `fit` takes the file's vertices to the game's, if it moved them. */
interface Home { geometry: THREE.BufferGeometry; material: AnyMaterial; fit?: THREE.Matrix4 }
interface Built extends Result { key: string; geometries: Map<string, THREE.BufferGeometry>; used: number }
/** An edit that is ready to show. */
export interface Change { asset: Asset; steps: Step[]; warnings: Result["warnings"]; show(): void; models: Map<Copy, Model> }

const WHITE = "liveEditWhite";

export class Swapper {
  /** The list each asset shows now. */
  readonly shown = new Map<Asset, Step[]>();
  /** Runs after the shape of these meshes has changed. */
  onShape: (meshes: { mesh: THREE.Mesh; before: THREE.BufferGeometry }[]) => void = () => {};
  private readonly tracker: Tracker;
  private readonly homes = new WeakMap<THREE.Mesh, Home>();
  private readonly madeFrom = new WeakMap<object, object>();
  private readonly built = new Map<string, Built>();
  private readonly models = new WeakMap<THREE.BufferGeometry | Asset, { look: string; model: Model }>();
  private readonly caches = new Map<string, StepCache>();
  private readonly clones = new Map<string, AnyMaterial>();
  /** The game's own values of the material fields an edit has overwritten. */
  private readonly own = new WeakMap<AnyMaterial, Record<string, unknown>>();
  private readonly ids = new WeakMap<object, number>();
  private nextId = 1;
  private uses = 0;

  constructor(tracker: Tracker) { this.tracker = tracker; }

  private id(o: object) { let n = this.ids.get(o); if (!n) this.ids.set(o, n = this.nextId++); return n; }

  /** Gives a freshly loaded mesh plain vertex buffers and white vertex colours, so a later edit that paints it needs no
   *  new shader. Runs before the game sees the mesh. */
  prepare(mesh: THREE.Mesh) {
    const { geometry } = mesh, material = mesh.material as AnyMaterial;
    for (const [name, a] of Object.entries(geometry.attributes) as [string, any][]) {
      if (!a.isInterleavedBufferAttribute && (name !== "position" || a.array instanceof Float32Array)) continue;
      const out = new Float32Array(a.count * a.itemSize), Kind = a.isInterleavedBufferAttribute ? a.data.array.constructor : a.array.constructor;
      const integer = name === "skinIndex" && Kind !== Float32Array;
      for (let i = 0; i < a.count; i++) for (let k = 0; k < a.itemSize; k++) out[i * a.itemSize + k] = a.getComponent(i, k);
      geometry.setAttribute(name, new THREE.BufferAttribute(integer ? Kind.from(out) : out, a.itemSize));
    }
    if (geometry.hasAttribute("color") || Array.isArray(mesh.material) || !(material as AnyMaterial).isMeshStandardMaterial) return;
    geometry.setAttribute("color", new THREE.BufferAttribute(new Float32Array(geometry.attributes.position.count * 4).fill(1), 4));
    geometry.userData[WHITE] = true;
    if (!material.vertexColors) { material.vertexColors = true; material.needsUpdate = true; }
  }

  /** The state of a mesh as the game made it. A clone of an edited mesh finds the way back to the original's. */
  home(mesh: THREE.Mesh): Home {
    let home = this.homes.get(mesh);
    const geometry = (this.madeFrom.get(mesh.geometry) ?? mesh.geometry) as THREE.BufferGeometry;
    const material = (this.madeFrom.get(mesh.material as object) ?? mesh.material) as AnyMaterial;
    // The game has put something else on the mesh since: that is the new original.
    if (!home || home.geometry !== geometry || home.material !== material) this.homes.set(mesh, home = { geometry, material });
    return home;
  }

  /** Why this mesh can't be edited, in words for the player. */
  refusal(mesh: THREE.Mesh, part: Part | undefined): string | undefined {
    const { geometry, material } = this.home(mesh), position = geometry.getAttribute("position");
    if (Array.isArray(material)) return "it has several materials on one mesh, which can't be edited yet";
    if (!position || position.itemSize !== 3) return "it has no ordinary surface";
    if (!part) return "this part of the file is stored in a way that can't be edited yet";
    if ((position as THREE.BufferAttribute).usage === THREE.DynamicDrawUsage) return "the game reshapes it all the time";
    if (part.position.length !== position.count * 3 || !this.fit(mesh, part)) return "the game has reshaped it since loading it";
  }

  /** The affine map from the file's vertices to the game's. Games centre or turn a geometry after loading it. */
  fit(mesh: THREE.Mesh, part: Part): THREE.Matrix4 | undefined {
    const home = this.home(mesh);
    if (home.fit) return home.fit;
    const now = home.geometry.getAttribute("position").array as Float32Array, was = part.position;
    let same = now.length === was.length;
    for (let i = 0; same && i < was.length; i++) same = now[i] === was[i];
    return home.fit = same ? new THREE.Matrix4() : fitAffine(was, now) ?? undefined;
  }

  /** The asset as the engine should see it in this copy: the file's shape with the materials the game shows. */
  private model(copy: Copy): { model: Model; key: string } {
    const { asset } = copy, source = asset.model();
    const looks = new Map<string, Look>(), extra = new Map<string, Part["rest"]>();
    for (const [id, ref] of copy.meshes) {
      const mesh = ref.deref(), part = source.parts.find(p => p.id === id);
      if (!mesh || !part || Array.isArray(mesh.material)) continue;
      const { geometry, material } = this.home(mesh), look = this.lookOf(material, part.look);
      if (look !== part.look) looks.set(id, look);
      const more = Object.entries(geometry.attributes).filter(([name]) => !BUILTIN.has(name) && !restOf(part, name));
      if (more.length && geometry.attributes.position.count * 3 === part.position.length) {
        extra.set(id, more.map(([name, a]) => ({ name: "game:" + name, array: floats(a as THREE.BufferAttribute), size: a.itemSize })));
      }
    }
    if (!looks.size && !extra.size) return { model: source, key: asset.key };
    const look = JSON.stringify([[...looks], [...extra.keys()]]), first = [...copy.meshes.values()][0]?.deref();
    const at = first ? this.home(first).geometry : asset, known = this.models.get(at);
    if (known?.look === look) return { model: known.model, key: asset.key + this.id(known.model) };
    const model: Model = { ...source, parts: source.parts.map(p => looks.has(p.id) || extra.has(p.id)
      ? { ...p, look: looks.get(p.id) ?? p.look, rest: [...p.rest, ...extra.get(p.id) ?? []] } : p) };
    this.models.set(at, { look, model });
    return { model, key: asset.key + this.id(model) };
  }

  /** What a material looks like without this tool's edits. */
  private lookOf(material: AnyMaterial, file: Look): Look {
    const own = this.own.get(material), get = (name: string) => own && name in own ? own[name] : material[name];
    const color = get("color") as THREE.Color | undefined, emissive = get("emissive") as THREE.Color | undefined;
    const near = (a: number, b: number) => Math.abs(a - b) < 1e-4;
    const look: Look = { ...file };
    if (color?.isColor && ![color.r, color.g, color.b].every((v, i) => near(v, file.color[i]))) look.color = [color.r, color.g, color.b];
    if (typeof material.roughness === "number" && !near(get("roughness") as number, file.roughness)) look.roughness = get("roughness") as number;
    if (typeof material.metalness === "number" && !near(get("metalness") as number, file.metalness)) look.metalness = get("metalness") as number;
    if (emissive?.isColor && ![emissive.r, emissive.g, emissive.b].every((v, i) => near(v, file.emissive[i]))) look.emissive = [emissive.r, emissive.g, emissive.b];
    if (typeof material.emissiveIntensity === "number" && !near(get("emissiveIntensity") as number, file.glow)) look.glow = get("emissiveIntensity") as number;
    return Object.keys(look).every(k => look[k as keyof Look] === file[k as keyof Look]) ? file : look;
  }

  /** The asset as this copy shows it without edits. */
  original(copy: Copy): Model { return this.model(copy).model; }

  private build(copy: Copy, steps: Step[]): Built | undefined {
    const { model, key: source } = this.model(copy), mine = steps.filter(s => applies(s, copy.id));
    if (!mine.length) return;
    const version = variant(mine, copy.id), key = source + version;
    let built = this.built.get(key);
    if (!built) {
      const slot = source + variant(mine.map((s, i) => i === mine.length - 1 ? { ...s, values: {} } : s), copy.id);
      let cache = this.caches.get(slot);
      if (!cache) {
        this.caches.set(slot, cache = {});
        if (this.caches.size > 8) this.caches.delete(this.caches.keys().next().value!);
      }
      built = { ...evaluate(model, mine, copy.id, cache), key, geometries: new Map(), used: 0 };
      for (const p of built.model.parts) for (const array of [p.position, p.normal]) {
        for (let i = 0; i < array.length; i++) if (!Number.isFinite(array[i])) throw new Error(`The edit gave ${p.name} a broken surface`);
      }
      this.built.set(key, built);
    }
    built.used = ++this.uses;
    return built;
  }

  /** Works out a list for every copy without touching the game. Throws when any of it fails. */
  prepareChange(asset: Asset, steps: Step[], copies = asset.copies): Change {
    const source = asset.model(), warnings: Result["warnings"] = [], models = new Map<Copy, Model>();
    const plan: { mesh: THREE.Mesh; home: Home; geometry: THREE.BufferGeometry; part: Part; was: Part }[] = [];
    for (const copy of copies) {
      const built = this.build(copy, steps), original = this.model(copy).model;
      models.set(copy, built?.model ?? original);
      for (const w of built?.warnings ?? []) if (!warnings.some(o => o.step === w.step && o.message === w.message)) warnings.push(w);
      for (const [id, ref] of copy.meshes) {
        const mesh = ref.deref(), i = source.parts.findIndex(p => p.id === id);
        if (!mesh || i < 0) continue;
        const home = this.home(mesh), was = original.parts[i], part = built?.model.parts[i] ?? was;
        let { geometry } = home;
        if (part !== was) {
          const why = this.refusal(mesh, source.parts[i]);
          if (why) throw new Error(`${was.name} can't be edited: ${why}.`);
          const key = id + "/" + this.id(home.geometry);
          geometry = built!.geometries.get(key) ?? this.geometry(home, part, was);
          built!.geometries.set(key, geometry);
        }
        plan.push({ mesh, home, geometry, part, was });
      }
    }
    return { asset, steps, warnings, models, show: () => this.show(asset, steps, plan) };
  }

  private show(asset: Asset, steps: Step[], plan: { mesh: THREE.Mesh; home: Home; geometry: THREE.BufferGeometry; part: Part; was: Part }[]) {
    const reshaped: { mesh: THREE.Mesh; before: THREE.BufferGeometry }[] = [];
    // One look for everything that shares a material: change the material itself, which keeps the game's references
    // to it good. Several looks: the edited meshes get a material of their own.
    const looks = new Map<AnyMaterial, Set<string>>(), key = (p: { part: Part; was: Part }) => dressKey(p.part, p.was);
    for (const p of plan) (looks.get(p.home.material) ?? looks.set(p.home.material, new Set()).get(p.home.material)!).add(key(p));
    const others = this.otherUsers(plan.map(p => p.mesh));
    for (const p of plan) {
      const { mesh, home, geometry, part, was } = p, { material } = home;
      if (mesh.geometry !== geometry) {
        const before = mesh.geometry;
        mesh.geometry = geometry;
        const own = mesh as THREE.Mesh & { boundingBox?: unknown; boundingSphere?: unknown };
        if ("boundingBox" in own) own.boundingBox = null;
        if ("boundingSphere" in own) own.boundingSphere = null;
        if (before.attributes.position !== geometry.attributes.position) reshaped.push({ mesh, before });
      }
      const wanted = key(p), shared = looks.get(material)!.size > 1 || others.has(material);
      if (!shared || !wanted) {
        if (!shared) this.dress(material, part, was);
        else this.dress(material, was, was);
        mesh.material = material;
      } else {
        const name = this.id(material) + wanted;
        let clone = this.clones.get(name);
        if (!clone) {
          this.dress(material, was, was);
          clone = this.tracker.silently(() => material.clone()) as AnyMaterial;
          this.dress(clone, part, was);
          this.madeFrom.set(clone, material);
          this.clones.set(name, clone);
        }
        mesh.material = clone;
      }
    }
    this.shown.set(asset, steps);
    if (reshaped.length) this.onShape(reshaped);
  }

  /** Materials that meshes outside this set use too. */
  private otherUsers(mine: THREE.Mesh[]): Set<THREE.Material> {
    const out = new Set<THREE.Material>(), own = new Set<THREE.Object3D>(mine);
    const roots = new Set<THREE.Object3D>();
    for (const m of mine) { let top: THREE.Object3D = m; while (top.parent) top = top.parent; roots.add(top); }
    for (const root of roots) root.traverse(o => {
      if (own.has(o)) return;
      for (const m of [(o as THREE.Mesh).material ?? []].flat()) out.add((this.madeFrom.get(m) ?? m) as THREE.Material);
    });
    return out;
  }

  /** Writes the look of an edited part on a material, and gives back every field the edit does not change. */
  private dress(material: AnyMaterial, part: Part, was: Part) {
    const own = this.own.get(material) ?? {}, want: Record<string, unknown> = {};
    const { look } = part, old = was.look, differ = (a: number[], b: number[]) => a.some((v, i) => v !== b[i]);
    if (differ(look.color, old.color)) want.color = new THREE.Color().setRGB(...look.color, THREE.LinearSRGBColorSpace);
    if (look.roughness !== old.roughness) want.roughness = look.roughness;
    if (look.metalness !== old.metalness) want.metalness = look.metalness;
    if (differ(look.emissive, old.emissive)) want.emissive = new THREE.Color().setRGB(...look.emissive, THREE.LinearSRGBColorSpace);
    if (look.glow !== old.glow) want.emissiveIntensity = look.glow;
    if (part.color && !material.vertexColors) want.vertexColors = true;
    if (own.vertexColors === false && part.color) want.vertexColors = true;
    for (const name of new Set([...Object.keys(own), ...Object.keys(want)])) {
      const value = name in want ? want[name] : own[name];
      if (material[name] === undefined) continue;
      if (name in want && !(name in own)) own[name] = material[name]?.isColor ? material[name].clone() : material[name];
      if (material[name]?.isColor) material[name].copy(value); else material[name] = value;
      if (name === "vertexColors") material.needsUpdate = true;
      if (!(name in want)) delete own[name];
    }
    this.own.set(material, own);
  }

  /** The edited part in the vertex formats the mesh already has. */
  private geometry(home: Home, part: Part, was: Part): THREE.BufferGeometry {
    const old = home.geometry, fit = home.fit!, moved = !isIdentity(fit);
    return this.tracker.silently(() => {
      const out = new THREE.BufferGeometry(), attribute = (name: string, array: Numbers, size: number, normalized = false) => {
        const like = old.getAttribute(name) as THREE.BufferAttribute | undefined;
        const a = new THREE.BufferAttribute(array as Float32Array, size, normalized);
        if (like) a.gpuType = like.gpuType;
        out.setAttribute(name, a);
      };
      for (const [name, a] of Object.entries(old.attributes) as [string, THREE.BufferAttribute][]) {
        const same = part.position.length === was.position.length;
        if (name === "position") {
          if (part.position === was.position) { out.setAttribute(name, a); continue; }
          attribute(name, moved ? transform(part.position, fit, 3) : part.position, 3);
        } else if (name === "normal") {
          if (part.normal === was.normal) { out.setAttribute(name, a); continue; }
          attribute(name, moved ? directions(part.normal, new THREE.Matrix3().getNormalMatrix(fit), 3) : part.normal, 3);
        } else if (name === "tangent" && part.tangent) {
          if (part.tangent === was.tangent) { out.setAttribute(name, a); continue; }
          attribute(name, moved ? directions(part.tangent, new THREE.Matrix3().setFromMatrix4(fit), 4) : part.tangent, 4);
        } else if (name === "color") {
          const rgba = part.color ?? new Float32Array(part.position.length / 3 * 4).fill(1);
          attribute(name, a.itemSize === 4 ? as(a, rgba) : as(a, rgba.filter((_, i) => i % 4 !== 3)), a.itemSize, a.normalized);
        } else {
          const rest = restOf(part, name) ?? part.rest.find(r => r.name === "game:" + name);
          if (rest) attribute(name, as(a, rest.array), a.itemSize, a.normalized);
          else if (same) out.setAttribute(name, a);
        }
      }
      if (part.color && !out.hasAttribute("color")) attribute("color", part.color, 4);
      const Index = old.index?.array instanceof Uint16Array && part.position.length / 3 < 65535 ? Uint16Array : Uint32Array;
      out.setIndex(part.index === was.index && old.index ? old.index : new THREE.BufferAttribute(Index.from(part.index), 1));
      for (const [name, key] of [["position", "POSITION"], ["normal", "NORMAL"], ["tangent", "TANGENT"]] as const) {
        const from = old.morphAttributes as Record<string, THREE.BufferAttribute[] | undefined>, targets = from[name];
        if (targets) (out.morphAttributes as typeof from)[name] = targets.map((t, i) => part.targets[i]?.[key] ? new THREE.BufferAttribute(part.targets[i][key], 3) : t);
      }
      out.morphTargetsRelative = old.morphTargetsRelative;
      out.name = old.name;
      out.userData = old.userData;
      // Whole-mesh groups survive with their new length. Others would need a material each, which is refused earlier.
      if (old.groups.length) out.addGroup(0, Infinity, old.groups[0].materialIndex);
      if (old.boundingBox) out.computeBoundingBox();
      if (old.boundingSphere) out.computeBoundingSphere();
      this.madeFrom.set(out, old);
      return out;
    });
  }

  /** Frees versions nobody shows any more. Call it once a good frame is out. */
  tidy(keep = 12) {
    if (this.built.size <= keep) return;
    const live = new Set<THREE.BufferGeometry>();
    for (const asset of this.shown.keys()) for (const c of asset.copies) for (const m of c.meshes.values()) { const g = m.deref()?.geometry; if (g) live.add(g); }
    for (const [key, b] of [...this.built].sort((a, b) => a[1].used - b[1].used)) {
      if (this.built.size <= keep) return;
      if ([...b.geometries.values()].some(g => live.has(g))) continue;
      // Attributes shared with the original stay: dispose() would take their buffers along.
      for (const g of b.geometries.values()) {
        const home = this.madeFrom.get(g) as THREE.BufferGeometry;
        for (const [name, a] of Object.entries(g.attributes)) if (home.attributes[name] === a) g.deleteAttribute(name);
        if (g.index === home.index) g.setIndex(null);
        g.dispose();
      }
      this.built.delete(key);
    }
  }
}

const BUILTIN = new Set(["position", "normal", "tangent", "color"]);
/** glTF's names for the attributes three.js has other names for. */
const NAMES: Record<string, string> = { uv: "TEXCOORD_0", uv1: "TEXCOORD_1", uv2: "TEXCOORD_2", uv3: "TEXCOORD_3", skinIndex: "JOINTS_0", skinWeight: "WEIGHTS_0" };
const restOf = (part: Part, name: string) => part.rest.find(r => r.name === NAMES[name] || r.name.toLowerCase() === name);
const isIdentity = (m: THREE.Matrix4) => m.elements.every((v, i) => v === (i % 5 === 0 ? 1 : 0));

/** Which material values an edit changes, as a name. Empty: none. */
function dressKey(part: Part, was: Part): string {
  const a = part.look, b = was.look, painted = !!part.color && part.color !== was.color;
  const changed = [a.color.some((v, i) => v !== b.color[i]) && a.color, a.roughness !== b.roughness && a.roughness, a.metalness !== b.metalness && a.metalness,
    a.emissive.some((v, i) => v !== b.emissive[i]) && a.emissive, a.glow !== b.glow && a.glow, painted];
  return changed.some(v => v !== false) ? JSON.stringify(changed) : "";
}

function floats(a: THREE.BufferAttribute): Float32Array {
  const out = new Float32Array(a.count * a.itemSize);
  for (let i = 0; i < a.count; i++) for (let k = 0; k < a.itemSize; k++) out[i * a.itemSize + k] = a.getComponent(i, k);
  return out;
}

/** Values in the number format of an existing attribute. */
function as(like: THREE.BufferAttribute, values: Float32Array): Numbers {
  const Kind = like.array.constructor as { new(n: number): Numbers };
  if (Kind as unknown === Float32Array) return values;
  const out = new Kind(values.length), top = out instanceof Uint8Array ? 255 : out instanceof Uint16Array ? 65535 : out instanceof Int8Array ? 127 : out instanceof Int16Array ? 32767 : 1;
  for (let i = 0; i < values.length; i++) out[i] = Math.round(like.normalized ? values[i] * top : values[i]);
  return out;
}

function transform(p: Float32Array, m: THREE.Matrix4, size: number): Float32Array {
  const e = m.elements, out = new Float32Array(p.length);
  for (let i = 0; i < p.length; i += size) for (let k = 0; k < 3; k++) out[i + k] = e[k] * p[i] + e[4 + k] * p[i + 1] + e[8 + k] * p[i + 2] + e[12 + k];
  return out;
}

function directions(n: Float32Array, m: THREE.Matrix3, size: number): Float32Array {
  const e = m.elements, out = n.slice();
  for (let i = 0; i < n.length; i += size) {
    const v = [0, 1, 2].map(k => e[k] * n[i] + e[3 + k] * n[i + 1] + e[6 + k] * n[i + 2]), l = Math.hypot(...v) || 1;
    for (let k = 0; k < 3; k++) out[i + k] = v[k] / l;
  }
  return out;
}

/** The affine map that takes one list of points to another, or undefined when no such map fits all of them. */
export function fitAffine(from: ArrayLike<number>, to: ArrayLike<number>, tolerance = 1e-4): THREE.Matrix4 | null {
  const n = from.length / 3;
  if (n < 4 || from.length !== to.length) return null;
  // Normal equations around the middle, so far-away coordinates don't eat the precision.
  const mid = [0, 0, 0], goal = [0, 0, 0];
  for (let i = 0; i < from.length; i++) { mid[i % 3] += from[i] / n; goal[i % 3] += to[i] / n; }
  const A = new THREE.Matrix3(), a = A.elements.fill(0), b = Array<number>(9).fill(0);
  let size = 0;
  for (let i = 0; i < from.length; i += 3) for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) {
    const x = from[i + c] - mid[c];
    a[c * 3 + r] += (from[i + r] - mid[r]) * x;
    b[c * 3 + r] += (to[i + r] - goal[r]) * x;
  }
  for (let i = 0; i < to.length; i++) size = Math.max(size, Math.abs(to[i] - goal[i % 3]));
  const trace = a[0] + a[4] + a[8];
  if (!(trace > 0)) return null;
  // A flat shape leaves one direction open. Any answer there is as good as another.
  for (const i of [0, 4, 8]) a[i] += trace * 1e-12;
  const inverse = A.invert().elements, m = Array<number>(9).fill(0);
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) for (let k = 0; k < 3; k++) m[c * 3 + r] += b[k * 3 + r] * inverse[c * 3 + k];
  if (!m.every(Number.isFinite)) return null;
  const t = [0, 1, 2].map(r => goal[r] - m[r] * mid[0] - m[3 + r] * mid[1] - m[6 + r] * mid[2]);
  for (let i = 0; i < from.length; i += 3) for (let r = 0; r < 3; r++) {
    if (Math.abs(m[r] * from[i] + m[3 + r] * from[i + 1] + m[6 + r] * from[i + 2] + t[r] - to[i + r]) > tolerance * size) return null;
  }
  return new THREE.Matrix4().set(m[0], m[3], m[6], t[0], m[1], m[4], m[7], t[1], m[2], m[5], m[8], t[2], 0, 0, 0, 1);
}
