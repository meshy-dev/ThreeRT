// Puts an edited asset into the running game. The game keeps its own Mesh objects, so its references, animations and
// parents stay as they are; only the geometry changes under them. No edit is written to its materials: an edited look
// is worn while a picture is drawn and taken off again, so whatever the game does to a material goes on working.
//
// A new geometry has the same attributes in the same formats as the old one. The renderer then reuses its compiled
// shaders and the new shape shows in the next frame, in shadows and reflections too. Only paint on an object that had no
// vertex colours needs a new one.
import * as THREE from "three/webgpu";
import { aboveBones, covering, unstretched, type Look, type Model, type Part, type Vec3 } from "../asset/model.ts";
import { partsIn } from "../asset/parts.ts";
import { SLOTS, type Pictures, type Slot } from "../asset/pictures.ts";
import { applies, evaluate, variant, type Result, type Step, type StepCache } from "../asset/plan.ts";
import { INSTANCES, NODES, PAINT, PICTURE, coded, fadeIn, follow, hues, instanceGain, meet, patched, pictureGain } from "./fade.ts";
import { sphereOf } from "./measure.ts";
import { numberAt } from "./older.ts";
import { FIELDS, Textures, type Read } from "./textures.ts";
import { partId, type Asset, type Copy, type Tracker } from "./track.ts";

type Numbers = Float32Array | Uint8Array | Uint16Array | Uint32Array | Int8Array | Int16Array | Int32Array;
type AnyMaterial = THREE.Material & Record<string, any>;
/** What the game gave a mesh, before any edit. `fit` takes the file's vertices to the game's, if it moved them. */
interface Home { geometry: THREE.BufferGeometry; material: AnyMaterial; fit?: THREE.Matrix4 }
/** The material values an edit changes: what they were when it was worked out, and what they are to be. Meshes that
 *  look the same share one. `fade`: whose hue gives way to paint. `clones`: the game's materials with these values. */
interface Outfit { base: AnyMaterial; was: Record<string, unknown>; values: Record<string, unknown>; fade: number; clones: Map<AnyMaterial, Twin> }
/** A second material like one of the game's. `colors`: the edit's, in objects of its own. `ours`: fields that are not the
 *  game's. `seen`: the last picture it was in. `tints`: the instances' colours that it reads. */
interface Twin { clone: AnyMaterial; version: number; colors: Record<string, THREE.Color>; ours: Set<string>; seen: number; tints?: THREE.InstancedBufferAttribute }
/** A value that the game has changed since the edit was worked out: to what, from when on (never, once the edit has been
 *  worked out for it), and how many times. `last`: what it was in the last frame, to the last digit. */
interface Move { value: unknown; since: number; times: number; last: unknown }
/** What an edit has put on a mesh: a shape in place of the game's `from`, and a look. */
interface Put {
  from?: THREE.BufferGeometry; geometry?: THREE.BufferGeometry; outfit?: Outfit; built?: Built;
  /** A shape that the game has put there since and that can't be edited, how many there were in a row, and when. */
  left?: THREE.BufferGeometry; again: number; when: number;
  /** What is not as it was, by the value's name. */
  moves: Map<string, Move>;
  /** Fresh paint: whose hue the mesh had that has to give way to it. */
  hues?: number;
  /** Put on in the middle of a picture, for which the game may have dressed its objects up. */
  early?: boolean;
  /** three.js records what is in here once and plays it again until it hears of a change. */
  bundle?: THREE.Object3D & { needsUpdate: boolean }; drawn?: AnyMaterial;
}
interface Built extends Result { key: string; /** The version without its colours. */ shape: string; geometries: Map<string, THREE.BufferGeometry>; used: number }
/** What one mesh is to look like. */
interface Dress { mesh: THREE.Mesh; home: Home; built?: Built; geometry: THREE.BufferGeometry; part: Part; was: Part; /** It shows the shape only, like an outline. */ plain?: boolean; /** Its bones are another asset's. */ foreign?: boolean; /** It has the places on its picture that the game knows. */ stays: boolean }
/** An edit that is ready to show. `notes`: what this game keeps from showing, in words for the player. `late`: how many
 *  copies there was no time for. */
export interface Change { asset: Asset; steps: Step[]; warnings: Result["warnings"]; notes: string[]; late: number; show(drawing?: boolean): void; models: Map<Copy, Model> }

/** How long the game has to leave another look on, in its own milliseconds, before the edit goes onto that one. A hit
 *  flash is over by then. */
const STAYS = 500;
/** The name under which `moves` has the material itself. */
const MATERIAL = "its material";
/** How many versions and models are kept that nobody shows, and for how many pictures a material that nobody wears. */
const VERSIONS = 12, MODELS = 512, PICTURES = 600;

/** Geometries whose object is shown larger or smaller through its bones: what takes their vertices to the size on
 *  screen, and the scale in the asset's space. */
export const stretches = new WeakMap<THREE.BufferGeometry, { vertices: THREE.Matrix4; asset: number[] }>();
/** A vertex at rest, at the size on screen. */
export function vertexOf(g: THREE.BufferGeometry, i: number, out: THREE.Vector3): THREE.Vector3 {
  const s = stretches.get(g);
  out.fromBufferAttribute(g.attributes.position, i);
  return s ? out.applyMatrix4(s.vertices) : out;
}

/** Scales bones, and all that hangs on them, by a matrix right above them. Whatever the game's animation writes on a
 *  bone goes on working, because the matrix is added when three.js puts the bone's own together. */
const grown = new WeakMap<THREE.Object3D, THREE.Matrix4>();
function growBones(mesh: THREE.SkinnedMesh, matrix: THREE.Matrix4 | undefined) {
  // Only bones of this skeleton: it can hang on a bone of something else, as a rider does on a horse.
  const bones = new Set<THREE.Object3D>(mesh.skeleton?.bones ?? []), tops = new Set<THREE.Object3D>();
  for (const bone of bones) {
    let top: THREE.Object3D = bone;
    for (let at = bone.parent; at; at = at.parent) if (bones.has(at)) top = at;
    tops.add(top);
  }
  for (const top of tops) {
    const was = grown.get(top);
    if (matrix ? was?.equals(matrix) : !was) continue;
    if (matrix) {
      grown.set(top, matrix);
      top.updateMatrix = function () { Object.getPrototypeOf(this).updateMatrix.call(this); this.matrix.premultiply(grown.get(this)!); };
    } else { grown.delete(top); delete (top as Partial<THREE.Object3D>).updateMatrix; }
    top.updateMatrix();
    top.matrixWorldNeedsUpdate = true;
  }
}

export class Swapper {
  /** The list each asset shows now. */
  readonly shown = new Map<Asset, Step[]>();
  /** Runs after the shape of these meshes has changed. */
  onShape: (meshes: { mesh: THREE.Mesh; before: THREE.BufferGeometry }[]) => void = () => {};
  private readonly tracker: Tracker;
  private readonly homes = new WeakMap<THREE.Mesh, Home>();
  private readonly madeFrom = new WeakMap<THREE.BufferGeometry, THREE.BufferGeometry>();
  private readonly built = new Map<string, Built>();
  /** What gives a version of a shape other colours, by the shape's name. */
  private readonly shapes = new Map<string, Result["recoat"]>();
  /** The buffers made for each of the game's geometries, by the numbers they were made from. Versions in other colours
   *  share them, as the game's meshes do theirs. Two geometries never do: the game may write into one of them. */
  private readonly buffers = new WeakMap<THREE.BufferGeometry, WeakMap<object, THREE.BufferAttribute>>();
  /** How many geometries use one of them. */
  private readonly users = new WeakMap<THREE.BufferAttribute, number>();
  /** `round`: the last prepareChange() that needed it. */
  private readonly models = new WeakMap<THREE.BufferGeometry | Asset, Map<string, { model: Model; round: number }>>();
  private readonly reads = new WeakMap<object, { version: number; array: Float32Array }>();
  private readonly caches = new Map<string, StepCache>();
  /** Pictures that were not there yet when they or their light were asked for. */
  private readonly late = new Map<THREE.Texture | Read, Set<Asset>>();
  /** All pictures of the copies that wait for some of theirs, or that the game has not drawn yet. Nobody wears them, and
   *  without this they would be freed and read again on every frame. */
  private readonly held = new Map<Asset, Read[]>();
  private readonly textures = new Textures();
  private readonly ids = new WeakMap<object, number>();
  /** What the last show() left on each mesh. */
  private readonly put = new WeakMap<THREE.Mesh, Put>();
  /** Lines and points: what the game gave them, and what they have now. */
  private readonly drawn = new WeakMap<THREE.Object3D, { own: THREE.BufferGeometry; now: THREE.BufferGeometry }>();
  /** The meshes that wear an edited look right now, with the game's own material. */
  private worn: { mesh: THREE.Mesh; own: AnyMaterial; clone: AnyMaterial; tints?: THREE.InstancedBufferAttribute }[] = [];
  /** Which of the game's materials one of ours stands for. */
  private readonly owners = new WeakMap<THREE.Material, AnyMaterial>();
  /** Materials nobody wears any more. */
  private old: AnyMaterial[] = [];
  /** There may be something to free. */
  untidy = false;
  private round = 0;
  private changes = 0;
  private pictures = 0;
  /** Assets whose edit no copy can show, with the shapes that the game had on them then. */
  readonly unfit = new Map<Asset, { shapes: { ref: WeakRef<THREE.Mesh>; geometry: THREE.BufferGeometry }[]; tries: number }>();
  /** Copies the game is still setting up. They keep their own look until they are drawn. */
  readonly waiting = new Set<Copy>();
  private nextId = 1;
  private uses = 0;
  /** The list that an earlier session has left for an asset, by its key. */
  saved: (key: string) => Step[] | undefined = () => undefined;

  constructor(tracker: Tracker) {
    this.tracker = tracker;
    tracker.original = g => this.madeFrom.get(g) ?? g;
    tracker.onFile = asset => this.ahead(asset);
  }

  /** Has the new pictures of a saved edit read. The game gets the file once they are there: a page that draws only when
   *  something changes would show the object as it was, for as long as nothing does. Nothing when none is on its way. */
  private ahead(asset: Asset): Promise<unknown> | undefined {
    const pictures = this.reading(this.saved(asset.key) ?? []);
    if (!pictures.length) return;
    this.held.set(asset, pictures);
    if (pictures.some(p => p.state === "coming")) return Promise.all(pictures.map(p => p.ready));
  }

  /** Has the pictures that a list brings along read. The last one for a place is the one that shows there. */
  private reading(steps: Step[]): Read[] {
    const last = new Map<string, Pictures>();
    try {
      for (const { file, on, except } of steps) for (const { part, primitive, look } of file ? partsIn(file) : []) for (const [slot, from] of Object.entries(look?.pictures ?? {})) last.set([part, primitive, slot, on, except].join("/"), { [slot]: from });
    } catch { return []; /* Showing the edit says what is wrong with the file. */ }
    return [...last.values()].flatMap(p => this.textures.read(p));
  }

  private id(o: object) { let n = this.ids.get(o); if (!n) this.ids.set(o, n = this.nextId++); return n; }

  /** Gives a freshly loaded mesh plain vertex buffers. Runs before the game sees the mesh. */
  prepare({ geometry }: THREE.Mesh) {
    for (const [name, a] of Object.entries(geometry.attributes) as [string, any][]) {
      // Before r159 three.js takes shares of bones that are whole numbers for more than they are when it looks for a hit.
      const whole = name === "position" ? !(a.array instanceof Float32Array) : name === "skinWeight" && a.normalized && !a.getComponent;
      if (!a.isInterleavedBufferAttribute && !whole) continue;
      const out = new Float32Array(a.count * a.itemSize), Kind = a.isInterleavedBufferAttribute ? a.data.array.constructor : a.array.constructor;
      const integer = name === "skinIndex" && Kind !== Float32Array;
      for (let i = 0; i < a.count; i++) for (let k = 0; k < a.itemSize; k++) out[i * a.itemSize + k] = numberAt(a, i, k);
      geometry.setAttribute(name, new THREE.BufferAttribute(integer ? Kind.from(out) : out, a.itemSize));
    }
  }

  /** The state of a mesh as the game made it. A clone of an edited mesh finds the way back to the original's. */
  home(mesh: THREE.Mesh): Home {
    let home = this.homes.get(mesh);
    this.disown(mesh);
    const geometry = this.madeFrom.get(mesh.geometry) ?? mesh.geometry, material = mesh.material as AnyMaterial;
    // The game has put something else on the mesh since: that is the new original.
    if (!home || home.geometry !== geometry || home.material !== material) this.homes.set(mesh, home = { geometry, material });
    return home;
  }

  /** Game code that runs while a picture is drawn sees our material, and may put it back on later. */
  private disown(mesh: THREE.Mesh) {
    const own = !this.worn.length && !Array.isArray(mesh.material) && this.owners.get(mesh.material);
    if (own) mesh.material = own;
  }

  /** The look that an edit starts from. What the game has changed for a moment, for a hit flash, is as it was before. */
  private rest(mesh: THREE.Mesh): { base: AnyMaterial; look: AnyMaterial } {
    const own = mesh.material as AnyMaterial, { outfit, moves } = this.put.get(mesh) ?? {}, stays = (name: string) => moves!.get(name)?.since === Infinity;
    if (!outfit) return { base: own, look: own };
    const base = stays(MATERIAL) ? own : outfit.base, kept = Object.entries(outfit.was).filter(([n, v]) => !stays(n) && !same(base[n], v));
    return { base, look: kept.length ? Object.assign(Object.create(base), Object.fromEntries(kept)) : base };
  }

  /** Why this mesh can't be edited, in words for the player. */
  refusal(mesh: THREE.Mesh, part: Part | undefined): string | undefined {
    const { geometry, material } = this.home(mesh), position = geometry.getAttribute("position");
    if (Array.isArray(material)) return "it has several materials on one mesh, which can't be edited yet";
    if ((mesh as unknown as THREE.BatchedMesh).isBatchedMesh) return "the game draws many shapes as one, which can't be edited yet";
    if (!position || position.itemSize !== 3) return "it has no ordinary surface";
    if (!part) return "this part of the file is stored in a way that can't be edited yet";
    if ((position as THREE.BufferAttribute).usage === THREE.DynamicDrawUsage) return "the game reshapes it while it runs";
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

  /** The asset as the engine should see it in this copy: the file's shape with what the game shows on it. */
  private model(copy: Copy): { model: Model; key: string; shape: string } {
    const { asset } = copy, source = asset.model(), parts = new Map<Part, Part>(), what: unknown[] = [], more: unknown[] = [];
    let first: THREE.Mesh | undefined;
    for (const [id, ref] of copy.meshes) {
      const mesh = ref.deref(), part = source.parts.find(p => p.id === id);
      if (mesh) first ??= mesh;
      if (!mesh || !part || Array.isArray(mesh.material)) continue;
      const { geometry } = this.home(mesh), material = this.rest(mesh).look, look = lookOf(material, part.look), count = part.position.length / 3;
      const paint = geometry.attributes.color as THREE.BufferAttribute | undefined, rest = [...part.rest];
      let { color } = part;
      if (geometry.attributes.position?.count === count) color = paint && perVertex(paint, count) && material.vertexColors ? this.read(paint, color, 4) : undefined;
      for (const [name, a] of Object.entries(geometry.attributes) as [string, THREE.BufferAttribute][]) {
        // Colours and tangents that only the game's own shader reads are numbers like any others.
        if (BUILTIN.has(name) && !(name === "color" ? !material.vertexColors : name === "tangent" && !part.tangent) || !perVertex(a, count)) continue;
        const at = rest.findIndex(r => named(r, name)), array = this.read(a, rest[at]?.array);
        // A game can move an object's place on a texture, or give each point a value of its own.
        if (at < 0) rest.push({ name: "game:" + name, array, size: a.itemSize });
        else if (array !== rest[at].array && !/^(JOINTS|WEIGHTS)/.test(rest[at].name)) rest[at] = { ...rest[at], array, game: shiftOf(rest[at].array, array, a.itemSize) };
      }
      // So are the shape keys that it has made itself.
      for (const [name, list] of Object.entries(geometry.morphAttributes) as [string, THREE.BufferAttribute[]][]) for (const [i, a] of list.entries()) if (a.count === count && !part.targets[i]?.[name.toUpperCase()]) rest.push({ name: `game:key ${name} ${i}`, array: this.read(a), size: a.itemSize });
      const changed = rest.filter((r, i) => r.array !== part.rest[i]?.array);
      if (look === part.look && color === part.color && !changed.length) continue;
      parts.set(part, { ...part, look, color, rest });
      const others = changed.map(r => [r.name, this.id(r.array)]);
      what.push([id, look, color && this.id(color), others]);
      if (others.length) more.push([id, others]);
    }
    const shape = asset.key + (more.length ? JSON.stringify(more) : "");
    if (!parts.size) return { model: source, key: asset.key, shape };
    // Copies that look the same share one, however many looks there are.
    const at = first ? this.home(first).geometry : asset, look = JSON.stringify(what), known = this.models.get(at) ?? new Map<string, { model: Model; round: number }>();
    const model = known.get(look)?.model ?? { ...source, parts: source.parts.map(p => parts.get(p) ?? p) };
    known.delete(look);
    known.set(look, { model, round: this.changes });
    // What the change at hand needs stays, or it would never come to an end.
    if (known.size > MODELS) { const [oldest, { round }] = known.entries().next().value!; if (round < this.changes) known.delete(oldest); }
    this.models.set(at, known);
    return { model, key: asset.key + this.id(model), shape };
  }

  /** The numbers in one of the game's buffers, filled up with ones to `size`. The file's own when they are the same. */
  private read(a: THREE.BufferAttribute, file?: Float32Array, size = a.itemSize): Float32Array {
    const known = this.reads.get(a), version = a.version ?? (a as any).data?.version ?? 0;
    if (known?.version === version) return known.array;
    const own = new Float32Array(a.count * size).fill(1);
    for (let i = 0; i < a.count; i++) for (let k = 0; k < a.itemSize; k++) own[i * size + k] = numberAt(a, i, k);
    const by = size > a.itemSize || a.normalized ? 1 / 200 : 1e-5, array = file?.length === own.length && file.every((v, i) => Math.abs(v - own[i]) <= by * Math.max(1, Math.abs(v))) ? file : own;
    this.reads.set(a, { version, array });
    return array;
  }

  /** The asset as this copy shows it without edits. */
  original(copy: Copy): Model { return this.model(copy).model; }

  /** Works out a list for every copy without touching the game. Throws when no copy can show it. `first`: the copy to
   *  begin with. `enough`: whether there is no time for another one that has a look of its own. */
  prepareChange(asset: Asset, steps: Step[], first?: Copy, enough = () => false): Change {
    const source = asset.model(), warnings: Result["warnings"] = [], models = new Map<Copy, Model>(), notes = new Set<string>();
    const plan: Dress[] = [], left = new Map<Copy, string>(), alone: THREE.Mesh[] = [], held: Read[] = [];
    let edited = 0, late = 0, fresh = 0;
    this.changes++;
    for (const copy of first?.asset === asset ? [first, ...asset.copies.filter(c => c !== first)] : asset.copies) {
      // A page may draw it only once, so its pictures have to be there by then.
      if (this.waiting.has(copy)) { held.push(...this.reading(steps.filter(s => applies(s, copy.id)))); continue; }
      const { model: original, key, shape } = this.model(copy), mine = steps.filter(s => applies(s, copy.id)), version = key + variant(mine, copy.id);
      let built = mine.length ? this.built.get(version) : undefined;
      if (mine.length && !built) {
        // At least one every time, however long it takes to look at the others.
        if (fresh && enough()) { late++; continue; }
        fresh++;
        built = this.build(original, mine, copy.id, version, shape + variant(mine, copy.id), key + variant(mine.map((s, i) => i === mine.length - 1 ? { ...s, values: {} } : s), copy.id));
      }
      if (built) built.used = ++this.uses;
      // The new shape has other places on the picture, so the two go on together.
      const pictures = built?.model.parts.flatMap(p => this.textures.read(p.look.pictures)) ?? [], coming = pictures.filter(p => p.state === "coming");
      for (const p of coming) this.late.set(p, (this.late.get(p) ?? new Set()).add(asset));
      if (coming.length) { late++; held.push(...pictures); continue; }
      models.set(copy, built?.model ?? original);
      const news = relaid(mine);
      for (const w of built?.warnings ?? []) if (!warnings.some(o => o.step === w.step && o.message === w.message)) warnings.push(w);
      for (const { id, ref, plain } of [...[...copy.meshes].map(([id, ref]) => ({ id, ref, plain: false })), ...copy.echoes.map(e => ({ ...e, plain: true }))]) {
        const mesh = ref.deref(), i = source.parts.findIndex(p => p.id === id);
        if (!mesh || i < 0) continue;
        const home = this.home(mesh), was = original.parts[i], part = built?.model.parts[i] ?? was, foreign = this.tracker.foreign(mesh), stays = ![was.primitive, was.look.name].some(n => news.has(`${was.name}/${n}`));
        let { geometry } = home;
        if (part !== was) {
          const why = this.refusal(mesh, source.parts[i]) ?? (part.color && part.color !== was.color && part.rest.some(r => r.name === "game:color") && coded(home.material) ? "the game's own shader keeps other numbers where the colours of single places would go" : undefined);
          if (why) { if (!plain) left.set(copy, `${was.name} can't be edited: ${why}.`); alone.push(mesh); continue; }
          const gain = plain ? undefined : this.gain(asset, mesh, part, was, stays);
          const key = `${id}/${this.id(home.geometry)}${foreign ? "/foreign" : ""}${gain ?? ""}`;
          geometry = built!.geometries.get(key) ?? this.geometry(home, part, was, foreign, gain);
          if (geometry !== home.geometry) {
            const { geometries } = built!;
            geometries.set(key, geometry);
            // A game can make every bullet a geometry of its own, or load its level again and again.
            if (geometries.size >= 8 && Math.log2(geometries.size) % 1 === 0) this.prune(geometries, plan);
          }
          if (!plain) for (const n of unseen(home.material, part, was)) notes.add(n);
          const broken = this.textures.broken(part.look.pictures);
          if (broken.length) notes.add(`The picture for ${part.name}'s ${broken.join(" and ")} can't be read here, so it does not show.`);
          edited++;
        }
        plan.push({ mesh, home, built, geometry, part, was, plain, foreign, stays });
      }
    }
    this.held.set(asset, held);
    // The game may break one crate of ten. The others can still change.
    if (left.size && !edited) {
      // It is tried again when the game has put another shape there, as on a plant that grows.
      this.unfit.set(asset, { shapes: alone.map(mesh => ({ ref: new WeakRef(mesh), geometry: mesh.geometry })), tries: (this.unfit.get(asset)?.tries ?? 0) + 1 });
      throw new Error([...left.values()][0]);
    }
    if (left.size) notes.add(`${left.size === 1 ? "One copy stays as it is" : `${left.size} copies stay as they are`}, because the game has reshaped ${left.size === 1 ? "it" : "them"}.`);
    return { asset, steps, warnings, notes: [...notes], late, models, show: drawing => this.show(asset, steps, plan, alone, !!drawing) };
  }

  /** `slot`: the version's name without the values of its last step, which is the one that a slider moves. */
  private build(model: Model, steps: Step[], copy: string, key: string, shape: string, slot: string): Built {
    const recoat = this.shapes.get(shape), more = { key, shape, geometries: new Map(), used: 0 };
    if (recoat) {
      const like = [...this.built.values()].find(b => b.shape === shape)!, built = { ...more, model: recoat(model), warnings: like.warnings, recoat };
      this.built.set(key, built);
      return built;
    }
    const cache = this.caches.get(slot) ?? {};
    this.caches.delete(slot);
    this.caches.set(slot, cache);
    if (this.caches.size > 8) this.caches.delete(this.caches.keys().next().value!);
    const built: Built = { ...evaluate(model, steps, copy, cache), ...more };
    for (const p of built.model.parts) for (const array of [p.position, p.normal]) {
      for (let i = 0; i < array.length; i++) if (!Number.isFinite(array[i])) throw new Error(`The edit gave ${p.name} a broken surface`);
    }
    this.built.set(key, built);
    this.shapes.set(shape, built.recoat);
    return built;
  }

  /** `alone`: meshes with a shape of the game's that can't be edited. They get the list once another one is there. */
  private show(asset: Asset, steps: Step[], plan: Dress[], alone: THREE.Mesh[], drawing: boolean) {
    const news = JSON.stringify(this.shown.get(asset) ?? []) !== JSON.stringify(steps);
    for (const mesh of alone) {
      const put = this.put.get(mesh);
      this.put.set(mesh, { again: 0, when: 0, moves: new Map(), ...(news ? {} : put), left: mesh.geometry });
    }
    this.unfit.delete(asset);
    const reshaped: { mesh: THREE.Mesh; before: THREE.BufferGeometry }[] = [], outfits = new Map<string, Outfit>(), lines = new Map<THREE.Object3D, THREE.LineSegments[]>();
    // Copies that wait for their turn go on wearing theirs.
    const had = new Set(plan.flatMap(p => this.put.get(p.mesh)?.outfit?.clones ?? [])), planned = new Set(plan.map(p => p.mesh)), kept = new Set<Outfit["clones"]>();
    if (this.shown.get(asset)?.length) this.each((of, mesh, { outfit }) => { if (of === asset && outfit && !planned.has(mesh)) kept.add(outfit.clones); });
    for (const { mesh, home, built, geometry, part, was, plain, foreign, stays } of plan) {
      const { outfit: old, moves, early, again = 0, when = 0 } = this.put.get(mesh) ?? {}, before = mesh.geometry;
      if (before !== geometry) {
        reshape(mesh, geometry);
        this.redraw(mesh, home.geometry, lines);
        if (!sameShape(before, geometry)) reshaped.push({ mesh, before });
      }
      if ((mesh as THREE.SkinnedMesh).isSkinnedMesh && !foreign) { const m = aboveBones(part); growBones(mesh as THREE.SkinnedMesh, m && new THREE.Matrix4().fromArray(m)); }
      const { base, look } = this.rest(mesh), pictures = plain ? {} : this.textures.on(look, part, was, asset.bytes, stays), values = plain ? {} : changes(look, part, was, pictures);
      let outfit: Outfit | undefined;
      const fresh = !plain && !!part.paint && part.paint !== was.paint, fade = fresh ? hues(mesh, repainted(look, values)) : 0;
      if (!plain && (fade || part.look !== was.look || part.color !== was.color)) {
        // Also a colour that the edit has left as it is: paint is mixed with the one under it, and what is white already may
        // not stay so. No edit is made from the others, and working it out again for each of them would stop the game.
        const names = [...new Set([...Object.keys(values), ...look.color === undefined ? [] : ["color"]])];
        const key = [this.id(base) + lookKey(part, was) + fade, fade & INSTANCES && NODES ? mesh.id : "", ...Object.values(pictures).map(t => (t as THREE.Texture | null)?.isTexture ? this.id(t!) : "")].join("/");
        outfit = outfits.get(key);
        if (!outfit) {
          // While a slider is dragged, the same materials get one value after another.
          const clones = old?.fade === fade && !kept.has(old.clones) ? old.clones : new Map();
          kept.add(clones);
          outfits.set(key, outfit = { base, was: Object.fromEntries(names.map(n => [n, look[n]?.isColor ? look[n].clone() : look[n]])), values, fade, clones });
        }
      }
      const bundle = bundleOf(mesh);
      if (bundle) bundle.needsUpdate = true;
      this.put.set(mesh, { from: home.geometry, geometry, outfit, built, again, when, ...(fresh ? { hues: fade } : {}), early: old ? early : drawing, bundle, moves: new Map([...moves ?? []].filter(([n, m]) => outfit && m.since !== Infinity && (n === MATERIAL || n in outfit.was))) });
    }
    for (const clones of had) if (!kept.has(clones)) for (const { clone } of clones.values()) this.old.push(clone);
    this.shown.set(asset, steps);
    this.untidy = true;
    if (reshaped.length) this.onShape(reshaped);
  }

  /** Gives the new shape to the lines and points that the game has made from a mesh's own one, under it or beside it.
   *  `lines`: those right under each object, as far as somebody has looked. A scene can have thousands of meshes. */
  private redraw(mesh: THREE.Mesh, home: THREE.BufferGeometry, lines: Map<THREE.Object3D, THREE.LineSegments[]>) {
    for (const at of [mesh, mesh.parent]) if (at && !lines.has(at)) lines.set(at, (at.children as THREE.LineSegments[]).filter(o => o.isLine || (o as unknown as THREE.Points).isPoints));
    for (const o of [...lines.get(mesh)!, ...lines.get(mesh.parent!) ?? []]) {
      const known = this.drawn.get(o), own = known?.now === o.geometry ? known.own : o.geometry, { type, parameters: { geometry: from, thresholdAngle } = {} } = own as THREE.BufferGeometry & { parameters?: { geometry?: THREE.BufferGeometry; thresholdAngle?: number } };
      const edges = from === home && (type === "EdgesGeometry" || type === "WireframeGeometry");
      if (own !== home && !edges) continue;
      const now = mesh.geometry === home ? own : own === home ? mesh.geometry : this.tracker.silently(() => type === "EdgesGeometry" ? new THREE.EdgesGeometry(mesh.geometry, thresholdAngle) : new THREE.WireframeGeometry(mesh.geometry));
      if (known && known.now !== known.own && known.now !== now && edges) known.now.dispose();
      this.drawn.set(o, { own, now });
      o.geometry = now as typeof o.geometry;
    }
  }

  /** The meshes that show an edit. This runs several times for every picture. */
  private each(run: (asset: Asset, mesh: THREE.Mesh, put: Put) => void) {
    for (const [asset, steps] of this.shown) if (steps.length) for (const copy of asset.copies) if (!this.waiting.has(copy)) {
      const visit = (ref: WeakRef<THREE.Mesh>) => { const mesh = ref.deref(), put = mesh && this.put.get(mesh); if (put) run(asset, mesh, put); };
      copy.meshes.forEach(visit);
      for (const { ref } of copy.echoes) visit(ref);
    }
  }

  /** The copies that show another shape than the game's. */
  edited(): Copy[] {
    const out = new Set<Copy>();
    this.each((_, mesh, { from, geometry }) => { const copy = this.tracker.tag(mesh)?.copy; if (copy && geometry !== from) out.add(copy); });
    return [...out];
  }

  /** Before every draw: the edited assets that need showing again, because the game has put another shape on one of
   *  their meshes. */
  disturbed(): Set<Asset> {
    const out = new Set<Asset>(), round = ++this.round;
    this.each((asset, mesh, put) => {
      const { geometry } = mesh;
      this.disown(mesh);
      if (geometry === put.from && geometry !== put.geometry) reshape(mesh, put.geometry!);
      else if (geometry !== put.geometry && geometry !== put.left) {
        // A game that makes a new shape on every frame wins in the end.
        put.left = geometry;
        put.again = round - put.when > 100 ? 1 : put.again + 1;
        put.when = round;
        if (put.again <= 20) out.add(asset);
      }
    });
    for (const [picture, assets] of this.late) if ("state" in picture ? picture.state !== "coming" : (picture.image as { width?: number } | undefined)?.width) { this.late.delete(picture); for (const a of assets) out.add(a); }
    for (const [asset, { shapes, tries }] of this.unfit) if (tries <= 20 && shapes.some(({ ref, geometry }) => { const mesh = ref.deref(); return mesh && mesh.geometry !== geometry; })) out.add(asset);
    return out;
  }

  /** At the start of every frame, when no object is dressed up for some picture: the edited assets that need showing
   *  again, because the game has left another look on one of their meshes. `now`: the game's time in milliseconds. */
  restless(now: number): Set<Asset> {
    const out = new Set<Asset>();
    this.each((asset, mesh, put) => {
      const { outfit, moves, early } = put, material = mesh.material as AnyMaterial;
      if (!outfit || Array.isArray(material)) return;
      put.early = false;
      const check = (name: string, value: unknown, was: unknown) => {
        const move = moves.get(name), moved = !same(value, was);
        if (!move && !moved) return;
        const { last } = move ?? {}, own = (value as THREE.Color)?.isColor ? (value as THREE.Color).clone() : value;
        if (move) move.last = own;
        // Back after a flash. A value that is on the move only passes, unless it comes to a stop there.
        if (!moved && (!move || move.times < MOVING || own === last || (own as THREE.Color)?.isColor && (own as THREE.Color).equals(last as THREE.Color))) moves.delete(name);
        else if (moved && early) { moves.set(name, { value: own, since: Infinity, times: 1, last: own }); out.add(asset); }
        else if (!move || !same(value, move.value)) moves.set(name, { value: own, since: now, times: (move?.times ?? 0) + 1, last: own });
        else if (now - move.since < STAYS) return;
        else if (moved) { move.since = Infinity; out.add(asset); }
        else moves.delete(name);
      };
      check(MATERIAL, material, outfit.base);
      // A picture that has come since, or the instances' first colours.
      if (put.hues !== undefined && material === outfit.base && hues(mesh, material) & ~put.hues) out.add(asset);
      for (const name in outfit.was) check(name, material[name], outfit.was[name]);
    });
    return out;
  }

  /** What a mesh is drawn with: the game's material, or one like it with the edit's values. A value that the game has
   *  changed since the edit, for a hit flash or a flicker, is the game's. */
  materialOf(mesh: THREE.Mesh): AnyMaterial {
    const base = mesh.material as AnyMaterial, { outfit, moves } = this.put.get(mesh) ?? {};
    if (!outfit || Array.isArray(base) || this.owners.has(base)) return base;
    const { values, was, fade, clones } = outfit;
    // White is white on any material. Only on one like the edit's own is it the value that the edit has changed.
    if (base !== outfit.base && (base.type !== outfit.base.type || base.map !== outfit.base.map)) return base;
    const holds = new Set(Object.keys(values).filter(n => base[n] !== undefined && same(base[n], was[n]) && !((moves!.get(n)?.times ?? 0) >= MOVING)));
    if (!holds.size && !(fade && same(base.color, was.color))) return base;
    const tints = fade & INSTANCES && NODES ? (mesh as THREE.InstancedMesh).instanceColor ?? undefined : undefined;
    let made = clones.get(base);
    if (!made || made.tints !== tints) {
      if (made) { this.old.push(made.clone); this.untidy = true; }
      const clone = fade && nodeTwin(base) || twin(base), ours = new Set(fade ? fadeIn(clone, base, fade, tints) : patched(base) ? follow(clone, base) : []);
      clones.set(base, made = { clone, version: base.version, colors: {}, ours, seen: 0, tints });
      this.owners.set(clone, base);
    }
    meet(made.clone);
    const { clone, colors } = made;
    let anew = made.version !== base.version;
    made.version = base.version;
    made.seen = this.pictures;
    // Everything else is the game's, colours and textures as the very same objects.
    for (const name of Object.keys(base)) {
      if (NOT_LOOK.has(name) || made.ours.has(name)) continue;
      let value = holds.has(name) ? values[name] : base[name];
      // The game's code may write to it while the picture is drawn.
      if (holds.has(name) && (value as THREE.Color)?.isColor) value = (colors[name] ??= new THREE.Color()).copy(value as THREE.Color);
      if (clone[name] === value) continue;
      clone[name] = value;
      anew ||= typeof value !== "number" && !(value as THREE.Color)?.isColor;
    }
    if (anew) clone.needsUpdate = true;
    return clone;
  }

  /** Puts the edited looks on for one picture. */
  wear() {
    this.undress();
    this.pictures++;
    const worn: typeof this.worn = [], done = new Map<Outfit, Map<AnyMaterial, AnyMaterial>>();
    this.each((_, mesh, put) => {
      if (!put.outfit) return;
      const own = mesh.material as AnyMaterial;
      let known = done.get(put.outfit), clone = put.moves.size ? undefined : known?.get(own);
      // The game's picture comes first: an object whose material can't be copied is drawn as the game has it.
      if (!known) done.set(put.outfit, known = new Map());
      if (!clone) {
        try { clone = this.materialOf(mesh); } catch { clone = own; }
        if (!put.moves.size) known.set(own, clone);
      }
      if (put.bundle && put.drawn !== clone) { put.drawn = clone; put.bundle.needsUpdate = true; }
      const { ours, tints } = put.outfit.clones.get(own) ?? {};
      if (clone !== own) worn.push({ mesh, own, clone, tints: ours?.has("colorNode") ? tints : undefined });
    });
    // three.js would multiply the instances' colours onto the new paint, and green times red is black.
    for (const { mesh, clone, tints } of worn) { mesh.material = clone; if (tints) (mesh as THREE.InstancedMesh).instanceColor = null; }
    this.worn = worn;
    // A game can flash with a new material on every hit.
    for (const { clones } of done.keys()) if (clones.size > 8) for (const [base, { clone, seen }] of clones) if (this.pictures - seen > PICTURES) { clones.delete(base); this.old.push(clone); this.untidy = true; }
  }

  undress() {
    for (const { mesh, own, clone, tints } of this.worn.splice(0)) { if (mesh.material === clone) mesh.material = own; if (tints) (mesh as THREE.InstancedMesh).instanceColor = tints; }
  }

  /** The edited part in the vertex formats the mesh already has. What an edit leaves alone is the game's own, down to
   *  the buffers, and a mesh whose shape and paint it leaves alone keeps its geometry. */
  private geometry(home: Home, edited: Part, was: Part, foreign: boolean, gain?: number): THREE.BufferGeometry {
    const old = home.geometry, fit = home.fit!, moved = !isIdentity(fit), part = foreign ? edited : unstretched(edited, was), stretched = !!edited.stretch && !foreign;
    const still = part.position === was.position, faces = part.index === was.index, count = was.position.length / 3;
    if (still && faces && !stretched && part.normal === was.normal && part.tangent === was.tangent && part.color === was.color && !gain && part.targets === was.targets) return old;
    return this.tracker.silently(() => {
      const many = (old as THREE.InstancedBufferGeometry).isInstancedBufferGeometry, out = many ? new THREE.InstancedBufferGeometry() : new THREE.BufferGeometry();
      let known = this.buffers.get(old);
      if (!known) this.buffers.set(old, known = new WeakMap());
      const buffer = (from: Numbers, make: () => THREE.BufferAttribute) => {
        let a = known!.get(from);
        if (!a || !this.users.get(a)) known!.set(from, a = make());
        this.users.set(a, (this.users.get(a) ?? 0) + 1);
        return a;
      };
      const attribute = (name: string, from: Numbers, size: number, normalized = false, to = (v: any): Numbers => v) => out.setAttribute(name, buffer(from, () => {
        const like = old.getAttribute(name) as THREE.BufferAttribute | undefined, array = to(from);
        const a = new THREE.BufferAttribute((array === from ? array.slice() : array) as Float32Array, size, normalized);
        if (like) a.gpuType = like.gpuType;
        return a;
      }));
      for (const [name, a] of Object.entries(old.attributes) as [string, THREE.BufferAttribute][]) {
        const same = part.position.length === was.position.length, own = () => { out.setAttribute(name, a); };
        if (!perVertex(a, count)) own();
        else if (name === "position") {
          if (still) own(); else attribute(name, part.position, 3, false, v => moved ? transform(v, fit, 3) : v);
        } else if (name === "normal") {
          if (part.normal === was.normal) own(); else attribute(name, part.normal, 3, false, v => moved ? directions(v, new THREE.Matrix3().getNormalMatrix(fit), 3) : v);
        } else if (name === "tangent" && part.tangent) {
          if (part.tangent === was.tangent) own(); else attribute(name, part.tangent, 4, false, v => moved ? directions(v, new THREE.Matrix3().setFromMatrix4(fit), 4) : v);
        } else if (name === "color" && (part.color || !part.rest.some(r => r.name === "game:color"))) {
          if (same && part.color === was.color) { own(); continue; }
          const rgba = part.color ?? new Float32Array(part.position.length / 3 * 4).fill(1);
          attribute(name, rgba, a.itemSize, a.normalized, v => as(a, a.itemSize === 4 ? v : v.filter((_: number, i: number) => i % 4 !== 3)));
        } else {
          const i = part.rest.findIndex(r => named(r, name));
          if (i >= 0 && part.rest[i].array !== was.rest[i].array) attribute(name, part.rest[i].array, a.itemSize, a.normalized && fits(a, part.rest[i].array), v => as(a, v, /^uv/.test(name) && !part.rest[i].integer));
          else if (same) own();
        }
      }
      if (part.color && !out.hasAttribute("color")) attribute("color", part.color, 4);
      // The first picture on a part comes with places for its vertices.
      for (const r of part.rest) if (r.name.startsWith("TEXCOORD_") && !was.rest.some(o => o.name === r.name)) attribute(Object.keys(NAMES).find(n => NAMES[n] === r.name)!, r.array, r.size);
      if (gain) attribute(PAINT, Float32Array.from({ length: part.paint!.length / 3 * 4 }, (_, i) => i % 4 === 3 ? gain : part.paint![(i >> 2) * 3 + i % 4]), 4);
      const Index = old.index?.array instanceof Uint16Array && part.position.length / 3 < 65535 ? Uint16Array : Uint32Array;
      if (!faces) out.setIndex(buffer(part.index, () => new THREE.BufferAttribute(Index.from(part.index), 1))); else if (old.index) out.setIndex(old.index);
      for (const [name, key] of [["position", "POSITION"], ["normal", "NORMAL"], ["tangent", "TANGENT"]] as const) {
        const from = old.morphAttributes as Record<string, THREE.BufferAttribute[] | undefined>, targets = from[name];
        if (targets) (out.morphAttributes as typeof from)[name] = targets.map((t, i) => {
          const own = part.targets[i]?.[key], at = part.rest.findIndex(r => r.name === `game:key ${name} ${i}`), array = own ?? part.rest[at]?.array;
          return own || array && array !== was.rest[at].array ? buffer(array as Float32Array, () => new THREE.BufferAttribute((array as Float32Array).slice(), 3)) : t;
        });
      }
      out.morphTargetsRelative = old.morphTargetsRelative;
      out.name = old.name;
      out.userData = old.userData;
      // Whole-mesh groups survive with their new length. Others would need a material each, which is refused earlier.
      if (old.groups.length) out.addGroup(0, Infinity, old.groups[0].materialIndex);
      // The game goes on setting how much is drawn, on whichever of the two it holds.
      out.drawRange = faces ? old.drawRange : rangeOf(old.drawRange, part.index.length / was.index.length);
      if (many) Object.defineProperty(out, "instanceCount", { get: () => (old as THREE.InstancedBufferGeometry).instanceCount, set: n => { (old as THREE.InstancedBufferGeometry).instanceCount = n; }, enumerable: true });
      if (still) Object.assign(out, { boundingBox: old.boundingBox, boundingSphere: old.boundingSphere });
      else bounds(out, old);
      // What a library or the game keeps on a geometry, such as a search tree for its rays.
      for (const [name, value] of Object.entries(old)) if (!(name in out) && name !== "_listeners") (out as any)[name] = value;
      if ((old as any).boundsTree && !(still && faces)) (out as any).computeBoundsTree?.();
      if (stretched) {
        const toAsset = new THREE.Matrix4().fromArray(edited.toAsset).multiply(fit.clone().invert());
        stretches.set(out, { vertices: toAsset.clone().invert().multiply(new THREE.Matrix4().fromArray(edited.stretch!)).multiply(toAsset), asset: edited.stretch! });
      }
      this.madeFrom.set(out, old);
      this.tracker.follow(out, old);
      return out;
    });
  }

  /** What takes the light of the colours that give way on this mesh to 1: the picture's times the instances'. */
  private gain(asset: Asset, mesh: THREE.Mesh, part: Part, was: Part, stays: boolean): number | undefined {
    const rest = this.rest(mesh).look, look = repainted(rest, this.textures.on(rest, part, was, asset.bytes, stays)), what = part.paint && part.paint !== was.paint ? hues(mesh, look) : 0, map = look.map as THREE.Texture;
    if (!what) return undefined;
    const uv = what & PICTURE ? part.rest.findLast(r => named(r, map.channel ? `uv${map.channel}` : "uv"))?.array : undefined;
    const picture = what & PICTURE ? pictureGain(map, uv, covering(part.paint!, part.color)) : { gain: 1, ready: true };
    if (!picture.ready) this.late.set(map, (this.late.get(map) ?? new Set()).add(asset));
    return picture.gain * (what & INSTANCES ? instanceGain(mesh as THREE.InstancedMesh) : 1);
  }

  /** Frees versions nobody shows any more. Call it once a good frame is out. */
  tidy(keep = VERSIONS) {
    this.untidy = false;
    for (const m of this.old.splice(0)) m.dispose();
    const worn = new Set<unknown>([...this.held.values()].flat());
    this.each((_, __, { outfit }) => { for (const v of Object.values(outfit?.values ?? {})) worn.add(v); });
    this.textures.tidy(worn);
    if (this.built.size <= keep) return;
    const live = this.live();
    for (const [key, b] of [...this.built].sort((a, b) => a[1].used - b[1].used)) {
      if (this.built.size <= keep) break;
      if (live.has(b) || [...b.geometries.values()].some(g => live.has(g))) continue;
      for (const g of b.geometries.values()) this.free(g);
      this.built.delete(key);
    }
    const shapes = new Set([...this.built.values()].map(b => b.shape));
    for (const shape of this.shapes.keys()) if (!shapes.has(shape)) this.shapes.delete(shape);
  }

  /** What the game's meshes show, and what edits have put on them. */
  private live(): Set<unknown> {
    const live = new Set<unknown>();
    for (const m of this.tracker.meshes()) { const put = this.put.get(m); live.add(m.geometry); live.add(put?.geometry); live.add(put?.built); }
    return live;
  }

  /** Drops the edited shapes whose originals the game doesn't use any more. */
  private prune(geometries: Built["geometries"], plan: Dress[]) {
    const live = this.live();
    for (const { geometry } of plan) live.add(geometry);
    for (const [key, g] of geometries) if (!live.has(g) && !live.has(this.madeFrom.get(g))) { this.free(g); geometries.delete(key); }
  }

  private free(g: THREE.BufferGeometry) {
    const home = this.madeFrom.get(g) as THREE.BufferGeometry, attributes = { ...g.attributes }, { index } = g;
    const all = [...Object.values(attributes), ...index ? [index] : [], ...Object.values(g.morphAttributes).flat()] as THREE.BufferAttribute[];
    for (const a of all) if (this.users.has(a)) this.users.set(a, this.users.get(a)! - 1);
    // Before r188, WebGPU loses the buffers of whatever a mesh shows now along with those of a shape that it showed
    // before. There, they go when nothing has them any more.
    if (NODES && Number.parseInt(THREE.REVISION) < 188) return;
    // dispose() takes the buffers along, so what the original or another version uses too has to be off the geometry
    // meanwhile.
    const used = (a: any, own: unknown) => a === own || !!this.users.get(a);
    for (const [name, a] of Object.entries(attributes)) if (used(a, home.attributes[name])) g.deleteAttribute(name);
    if (index && used(index, home.index)) g.setIndex(null);
    g.dispose();
    Object.assign(g.attributes, attributes);
    g.setIndex(index);
  }
}

type Bounds = THREE.Sphere & THREE.Box3;
/** The bounds of a mesh itself, which three.js measures once and a game can set, before an edit made them larger. */
const grownBounds = new WeakMap<Bounds, { from: THREE.BufferGeometry; was: Bounds; now: Bounds }>();

/** Gives a mesh another shape. The mesh's own bounds stay the game's, only larger if the shape is. */
function reshape(mesh: THREE.Mesh, geometry: THREE.BufferGeometry) {
  const old = mesh.geometry, own = mesh as unknown as { boundingBox?: Bounds | null; boundingSphere?: Bounds | null };
  mesh.geometry = geometry;
  for (const b of [own.boundingBox, own.boundingSphere]) {
    if (!b || b.isEmpty()) continue;
    const known = grownBounds.get(b), { from, was } = known && b.equals(known.now) ? known : { from: old, was: b.clone() as Bounds }, by = growth(mesh, from, geometry);
    b.copy(was);
    if (geometry === from) { grownBounds.delete(b); continue; }
    if (b.radius === undefined) b.expandByScalar(by); else b.radius += by;
    grownBounds.set(b, { from, was, now: b.clone() as Bounds });
  }
}

/** How much farther the points of a mesh can reach with another shape. */
function growth(mesh: THREE.Mesh, from: THREE.BufferGeometry, to: THREE.BufferGeometry): number {
  const ball = (g: THREE.BufferGeometry) => { const s = stretches.get(g), { center, radius } = sphereOf(g); return s ? { center: center.clone().applyMatrix4(s.vertices), radius: radius * s.vertices.getMaxScaleOnAxis() } : { center, radius }; };
  const a = ball(from), b = ball(to), more = a.center.distanceTo(b.center) + b.radius - a.radius, many = mesh as THREE.InstancedMesh, one = new THREE.Matrix4();
  if (!(more > 0 && more < Infinity)) return 0;
  let scale = 1;
  if (many.isInstancedMesh) for (let i = 0; i < many.count; i++) { many.getMatrixAt(i, one); scale = Math.max(scale, one.getMaxScaleOnAxis()); }
  // The bounds of a mesh on bones are in its own space, and its vertices in that of the bones.
  const { isSkinnedMesh, skeleton, bindMatrix, bindMatrixInverse } = mesh as THREE.SkinnedMesh;
  if (isSkinnedMesh) for (const [i, b] of skeleton.bones.entries()) scale = Math.max(scale, one.multiplyMatrices(bindMatrixInverse, b.matrixWorld).multiply(skeleton.boneInverses[i]).multiply(bindMatrix).getMaxScaleOnAxis());
  return more * scale;
}

/** Whether two geometries have the same triangles in the same places, so that nothing but the look has changed. */
function sameShape(a: THREE.BufferGeometry, b: THREE.BufferGeometry): boolean {
  const alike = (p?: ArrayLike<number>, q?: ArrayLike<number>) => p === q || (p?.length === q?.length && Array.prototype.every.call(p, (v: number, i: number) => v === q![i]));
  return stretches.get(a) === stretches.get(b) && alike(a.attributes.position?.array, b.attributes.position?.array) && alike(a.index?.array, b.index?.array);
}

/** Whether a buffer has one entry for every vertex, and not one for every instance. */
const perVertex = (a: any, count: number) => a.count === count && !a.isInstancedBufferAttribute && !a.data?.isInstancedInterleavedBuffer;

/** The faces that the game draws, for a shape with more or fewer of them. The game writes the numbers it knows. */
function rangeOf(own: { start: number; count: number }, by: number) {
  const now = (v: number) => Math.round(v * by / 3) * 3;
  return { get start() { return now(own.start); }, set start(v) { own.start = v; }, get count() { return now(own.count); }, set count(v) { own.count = v; } };
}

/** Bounds for a new shape. A game that moves vertices in a shader has made them larger than the shape was, and larger
 *  they stay. */
function bounds(out: THREE.BufferGeometry, old: THREE.BufferGeometry) {
  const { boundingBox: box, boundingSphere: ball } = old, tight = new THREE.BufferGeometry();
  tight.setAttribute("position", old.attributes.position);
  Object.assign(tight, { morphAttributes: old.morphAttributes, morphTargetsRelative: old.morphTargetsRelative });
  if (box) {
    out.computeBoundingBox(); tight.computeBoundingBox();
    if (!tight.boundingBox!.expandByScalar(1e-3).containsBox(box)) out.boundingBox!.union(box);
  }
  if (ball) {
    out.computeBoundingSphere(); tight.computeBoundingSphere();
    // union() can't reckon with one that has no end, which keeps an object from ever being left out.
    if (ball.radius === Infinity) out.boundingSphere!.copy(ball); else if (ball.radius > tight.boundingSphere!.radius * 1.01) out.boundingSphere!.union(ball);
  }
}

function bundleOf(mesh: THREE.Object3D): Put["bundle"] {
  for (let at = mesh.parent; at; at = at.parent) if ((at as THREE.BundleGroup).isBundleGroup) return at as THREE.Object3D & { needsUpdate: boolean };
}

/** Another material with the same fields. Material.clone() would run the game's own constructor without what it asks
 *  for, and write userData out as JSON. */
function twin(material: AnyMaterial): AnyMaterial {
  const { id: _, _listeners, ...fields } = Object.getOwnPropertyDescriptors(material) as PropertyDescriptorMap, { id, uuid } = new THREE.Material();
  return Object.defineProperties(Object.create(Object.getPrototypeOf(material)), { ...fields, id: { value: id }, uuid: { value: uuid, writable: true, enumerable: true }, version: { value: 0, writable: true, enumerable: true } });
}

/** The same as a node material, as three.js makes one for itself: rays look for nodes on no other. Absent: it is one
 *  already, or there are none here. */
function nodeTwin(material: AnyMaterial): AnyMaterial | undefined {
  const Nodes = material.isNodeMaterial ? undefined : (THREE as unknown as Record<string, new () => AnyMaterial>)[material.type.replace(/Material$/, "NodeMaterial")];
  if (!Nodes) return undefined;
  const out = new Nodes();
  for (const name in material) if (!NOT_LOOK.has(name)) out[name] = material[name];
  return Object.assign(out, { name: material.name });
}

/** A value that has changed this often is no flash, but one that keeps moving, as a pulse does. */
const MOVING = 3;
const near = (a: number, b: number) => Math.abs(a - b) < 1e-4;
/** Whether two material values are the same: numbers, switches or colours. */
const same = (a: any, b: any) => a?.isColor && b?.isColor ? near(a.r, b.r) && near(a.g, b.g) && near(a.b, b.b) : typeof a === "number" && typeof b === "number" ? near(a, b) : a === b;

/** A part's look as a material shows it: the very same object when that is the file's. */
function lookOf(m: AnyMaterial, file: Look): Look {
  const look: Look = { ...file }, color = (c: THREE.Color | undefined, was: Vec3): Vec3 => c?.isColor && ![c.r, c.g, c.b].every((v, i) => near(v, was[i])) ? [c.r, c.g, c.b] : was;
  const number = (v: unknown, was: number) => typeof v === "number" && !near(v, was) ? v : was;
  look.color = color(m.color, file.color);
  look.emissive = color(m.emissive, file.emissive);
  look.roughness = number(m.roughness, file.roughness);
  look.metalness = number(m.metalness, file.metalness);
  look.glow = number(m.emissiveIntensity, file.glow);
  return Object.keys(look).every(k => look[k as keyof Look] === file[k as keyof Look]) ? file : look;
}

/** The parts that have come from another program with a new picture and new places on it. How the game has laid the old
 *  picture out has nothing to do with those. */
const relaid = (steps: Step[]) => new Set(steps.flatMap(s => s.file ? partsIn(s.file) : []).filter(t => t.shape && t.look?.textured).map(t => `${t.part}/${t.material ?? t.primitive}`));

/** The values that an edited part needs on a material, as far as it has them. */
function changes(material: AnyMaterial, part: Part, was: Part, pictures: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}, { look } = part, old = was.look, differ = (a: number[], b: number[]) => a.some((v, i) => v !== b[i]);
  if (differ(look.color, old.color)) out.color = new THREE.Color().setRGB(...look.color, THREE.LinearSRGBColorSpace);
  if (look.roughness !== old.roughness) out.roughness = look.roughness;
  if (look.metalness !== old.metalness) out.metalness = look.metalness;
  if (differ(look.emissive, old.emissive)) out.emissive = new THREE.Color().setRGB(...look.emissive, THREE.LinearSRGBColorSpace);
  if (look.glow !== old.glow) out.emissiveIntensity = look.glow;
  if (part.color && part.color !== was.color && !material.vertexColors) out.vertexColors = true;
  Object.assign(out, pictures);
  for (const name of Object.keys(out)) if (material[name] === undefined) delete out[name];
  return out;
}

/** A material as it looks with an edit's picture. */
const repainted = (look: AnyMaterial, { map }: Record<string, unknown>): AnyMaterial => map === undefined ? look : Object.assign(Object.create(look), { map });

/** Fields of a material that say which one it is. */
const NOT_LOOK = new Set(["uuid", "id", "name", "type", "version", "_listeners"]);

/** What an edit changes on a part that its material in this game can't show. */
function unseen(material: AnyMaterial, part: Part, was: Part): string[] {
  const a = part.look, b = was.look, out: string[] = [], lacks: string[] = [];
  const check = (changed: boolean, what: string, field: string, node: string) => {
    if (!changed) return;
    if (material[field] === undefined) lacks.push(what);
    else if (material[node] || material.fragmentNode || material.outputNode) out.push(`The game's own shader sets the ${what} of ${part.name}, so that change may not show.`);
  };
  check(a.color.some((v, i) => v !== b.color[i]), "colour", "color", "colorNode");
  check(a.roughness !== b.roughness, "shine", "roughness", "roughnessNode");
  check(a.metalness !== b.metalness && a.roughness === b.roughness, "metal", "metalness", "metalnessNode");
  check(a.emissive.some((v, i) => v !== b.emissive[i]) || a.glow !== b.glow, "glow", "emissive", "emissiveNode");
  for (const [slot, from] of Object.entries(a.pictures ?? {}) as [Slot, string | null][]) if (from !== b.pictures?.[slot]) check(true, `picture for its ${SLOTS[slot][1]}`, FIELDS[slot][0], { color: "colorNode", shine: "roughnessNode", bumps: "normalNode", shade: "aoNode", glow: "emissiveNode" }[slot]);
  if (lacks.length) out.push(`The material of ${part.name} has no ${lacks.join(" and no ")} in this game, so that change can't be seen.`);
  return out;
}

const BUILTIN = new Set(["position", "normal", "tangent", "color"]);
/** glTF's names for the attributes three.js has other names for. */
const NAMES: Record<string, string> = { uv: "TEXCOORD_0", uv1: "TEXCOORD_1", uv2: "TEXCOORD_2", uv3: "TEXCOORD_3", skinIndex: "JOINTS_0", skinWeight: "WEIGHTS_0" };
const named = (r: Part["rest"][number], name: string) => r.name === NAMES[name] || r.name.toLowerCase() === name || r.name === "game:" + name;
/** The factor and the shift that take one list of numbers per vertex to another, or null when it takes more than that. */
function shiftOf(from: Float32Array, to: Float32Array, size: number): { by: number[]; plus: number[] } | null {
  const by: number[] = [], plus: number[] = [];
  for (let k = 0; k < size; k++) {
    let low = k, high = k;
    for (let i = k; i < from.length; i += size) { if (from[i] < from[low]) low = i; if (from[i] > from[high]) high = i; }
    by.push(from[high] === from[low] ? 1 : (to[high] - to[low]) / (from[high] - from[low]));
    plus.push(to[low] - from[low] * by[k]);
  }
  return from.length === to.length && from.every((v, i) => Math.abs(v * by[i % size] + plus[i % size] - to[i]) < 1e-4) ? { by, plus } : null;
}
const isIdentity = (m: THREE.Matrix4) => m.elements.every((v, i) => v === (i % 5 === 0 ? 1 : 0));

/** Which material values an edit changes, as a name. */
function lookKey(part: Part, was: Part): string {
  const a = part.look, b = was.look, painted = !!part.color && part.color !== was.color;
  const changed = [a.color.some((v, i) => v !== b.color[i]) && a.color, a.roughness !== b.roughness && a.roughness, a.metalness !== b.metalness && a.metalness,
    a.emissive.some((v, i) => v !== b.emissive[i]) && a.emissive, a.glow !== b.glow && a.glow, painted, ...(a.pictures ? [a.pictures] : [])];
  return JSON.stringify(changed);
}

/** Whether an attribute's number format has room for these values. A picture that repeats has places beyond 0 to 1. */
const fits = ({ array, normalized }: THREE.BufferAttribute, values: Float32Array) => !normalized || array instanceof Float32Array || values.every(v => v <= 1.001 && v >= (array instanceof Int8Array || array instanceof Int16Array ? -1.001 : -1e-3));
/** Values in the number format of an existing attribute, if they fit. `places`: on a picture, from another program. A file
 *  can count those in whole numbers and have the material scale them, and new ones from 0 to 1 would all end up in its
 *  corners. Those that an operation puts between the old ones can be rounded, and nothing has to compile. */
function as(like: THREE.BufferAttribute, values: Float32Array, places = false): Numbers {
  const Kind = like.array.constructor as { new(n: number): Numbers; name: string };
  if (Kind as unknown === Float32Array || !fits(like, values)) return values;
  // Half floats round by themselves.
  if (/^Float/.test(Kind.name)) { const out = new Kind(values.length); out.set(values); return out; }
  const out = new Kind(values.length), top = out instanceof Uint8Array || (out as unknown) instanceof Uint8ClampedArray ? 255 : out instanceof Uint16Array ? 65535 : out instanceof Int8Array ? 127 : out instanceof Int16Array ? 32767 : 1;
  for (let i = 0; i < values.length; i++) out[i] = Math.round(like.normalized ? values[i] * top : values[i]);
  return places && !like.normalized && values.some((v, i) => Math.abs(v - out[i]) > 1e-3) ? values : out;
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
  const trace = a[0] + a[4] + a[8], flat = Math.abs(A.determinant()) < 1e-8 * trace ** 3;
  if (!(trace > 0)) return null;
  // A flat shape leaves one direction open, which flatNormal() settles.
  for (const i of [0, 4, 8]) a[i] += trace * 1e-12;
  const inverse = A.invert().elements, m = Array<number>(9).fill(0);
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) for (let k = 0; k < 3; k++) m[c * 3 + r] += b[k * 3 + r] * inverse[c * 3 + k];
  if (!m.every(Number.isFinite)) return null;
  if (flat) flatNormal(from, mid, m);
  const t = [0, 1, 2].map(r => goal[r] - m[r] * mid[0] - m[3 + r] * mid[1] - m[6 + r] * mid[2]);
  for (let i = 0; i < from.length; i += 3) for (let r = 0; r < 3; r++) {
    if (Math.abs(m[r] * from[i] + m[3 + r] * from[i + 1] + m[6 + r] * from[i + 2] + t[r] - to[i + r]) > tolerance * size) return null;
  }
  return new THREE.Matrix4().set(m[0], m[3], m[6], t[0], m[1], m[4], m[7], t[1], m[2], m[5], m[8], t[2], 0, 0, 0, 1);
}

/** A flat shape says nothing about the direction out of its plane. That one goes to the plane's new normal, as long as
 *  the plane has grown on average, so that a bump on flat ground comes out as a bump. */
function flatNormal(points: ArrayLike<number>, mid: number[], m: number[]) {
  const at = (i: number) => new THREE.Vector3(points[i] - mid[0], points[i + 1] - mid[1], points[i + 2] - mid[2]);
  const u = new THREE.Vector3(), v = new THREE.Vector3(), n = new THREE.Vector3();
  for (let i = 0; i < points.length; i += 3) { const p = at(i); if (p.lengthSq() > u.lengthSq()) u.copy(p); }
  const size = u.length();
  u.normalize();
  for (let i = 0; i < points.length; i += 3) { const p = at(i); p.addScaledVector(u, -p.dot(u)); if (p.lengthSq() > v.lengthSq()) v.copy(p); }
  n.crossVectors(u, v.normalize());
  for (let i = 0; i < points.length; i += 3) if (Math.abs(at(i).dot(n)) > 1e-5 * size) return;
  const matrix = new THREE.Matrix3().fromArray(m), out = u.clone().applyMatrix3(matrix).cross(v.clone().applyMatrix3(matrix));
  out.divideScalar(Math.sqrt(out.length()) || 1).sub(n.clone().applyMatrix3(matrix));
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) m[c * 3 + r] += out.getComponent(r) * n.getComponent(c);
}
