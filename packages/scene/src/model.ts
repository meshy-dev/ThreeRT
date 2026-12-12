// A glTF model in a scene, and how scene code animates it.
//
// The file is the engine's: it loads it, samples its clips, blends them, applies its morph targets and skins its
// meshes on the GPU (renderer/src/skin.rs). Scene code poses a model three ways, each over the one before on what
// it animates:
//
//  1. `model.animation = { clip, time, ... }`: a pose, stated outright (`AnimationPose`).
//  2. A three.js `AnimationMixer` on the model (animation.ts), over `model.animations` (the file's clips): the mixer
//     works out each action's time and weight as three.js does, and the model hands them to the engine as the pose's
//     layers, which the engine blends the way three.js's `PropertyMixer` does. The clips' keys never cross to the
//     script, so a crowd of mixers costs the script a few numbers a model. (Several mixers on one model: each a
//     blend of its own, the one that updated last over the others on what it animates, as in three.js the last to
//     write a property has it.)
//  3. The model's nodes as objects (`model.getObjectByName("Head")`: a `Bone` for a skin's joint, an `Object3D`
//     otherwise, under the model as the file has them): scene code reads where the pose puts them, moves them (the
//     engine takes what it changed as the pose's `nodes`), parents things to them (a sword in a hand), and sets a
//     mesh node's `morphTargetInfluences`.
//
// A clip that is not the file's own as it is (one scene code made, cut out of another, made additive, or whose tracks
// it took) cannot be the engine's to sample. A mixer plays such a clip on a model's nodes itself, in the script, by
// three.js's own code (animation.ts), and from then on every clip of that model: one blend has one place. What the
// script computed reaches the engine as the pose's `nodes` and `morphs`.
import { Object3D, touched, type AnimationPose, type ShaderBinding } from "./core.ts";
import { Bone } from "./skinning.ts";
import {
  AnimationClip, Interpolant, InterpolateDiscrete, InterpolateLinear, NormalAnimationBlendMode, NumberKeyframeTrack, PropertyBinding,
  QuaternionKeyframeTrack, VectorKeyframeTrack, type AnimationAction, type AnimationMixer, type ClipHost, type HostedLayer, type KeyframeTrack,
} from "./animation.ts";
import { Quaternion } from "./math.ts";
import type { AnimationDesc, Engine, ModelClipTracks, ModelInfo } from "./engine.ts";

type ModelQueries = Pick<Engine, "modelInfo" | "modelClip" | "modelPose">;
const engineOf = (): Partial<ModelQueries> | undefined => (globalThis as { __engine?: Partial<ModelQueries> }).__engine;

/** What of a node a clip animates (`ModelInfo`'s channels). */
const TRANSLATION = 0, ROTATION = 1, SCALE = 2, WEIGHTS = 3;

/** A model file as scene code knows it: one for all its `GLTFModel`s. */
class ModelFile {
  readonly uri: string;
  readonly info: ModelInfo;
  readonly clips: ModelClip[];
  /** Each node's name as its object has it: the file's, as three.js's loader makes it (unique), or `#index`. */
  readonly names: string[];
  /** The file's pose as `Engine.modelPose` lays one out: ten numbers a node, then the morph targets' weights. */
  readonly rest: Float32Array;
  /** By node: where its morph targets' weights are in a pose's numbers (-1: it has none). */
  readonly weightsAt: Int32Array;
  /** No mesh of it is skinned or morphed: the engine draws it in parts, by the nodes its poses name. */
  readonly rigid: boolean;
  constructor(uri: string, info: ModelInfo) {
    this.uri = uri;
    this.info = info;
    const n = info.nodes.length;
    const used: Record<string, number> = {};
    this.names = info.nodes.map((node, i) => {
      if (!node.name) return `#${i}`;
      const name = PropertyBinding.sanitizeNodeName(node.name);
      if (name in used) return `${name}_${++used[name]!}`;
      used[name] = 0;
      return name;
    });
    this.weightsAt = new Int32Array(n).fill(-1);
    let at = n * 10;
    info.nodes.forEach((node, i) => {
      if (!node.weights) return;
      this.weightsAt[i] = at;
      at += node.weights.length;
    });
    this.rest = new Float32Array(at);
    info.nodes.forEach((node, i) => {
      this.rest.set([...node.t, ...node.r, ...node.s], i * 10);
      if (node.weights) this.rest.set(node.weights, this.weightsAt[i]!);
    });
    this.rigid = !info.nodes.some((node) => node.skinned || node.targets);
    this.clips = info.clips.map((c, i) => new ModelClip(this, i, c.name ?? `animation_${i}`, c.duration));
  }
}

const files = new Map<string, ModelFile>();

/** The file of `uri`, asked of the engine once (null: this engine answers no such question). */
function fileOf(uri: string): ModelFile | null {
  let f = files.get(uri);
  if (!f) {
    const e = engineOf();
    if (!e?.modelInfo) return null;
    f = new ModelFile(uri, JSON.parse(e.modelInfo(uri)) as ModelInfo);
    files.set(uri, f);
  }
  return f;
}

/**
 * A clip of a model file: `model.animations` has them. Its name and length are known; its keys are the engine's,
 * which samples it for a mixer that plays it on a model of the file. Scene code that asks for `tracks` gets them as
 * three.js's glTF loader makes them (the nodes by their objects' names), and may change them: a mixer then samples
 * the clip itself, as it does any clip scene code made.
 */
export class ModelClip extends AnimationClip {
  readonly uri: string;
  /** What a pose names the clip: `#` and its index in the file. */
  readonly key: string;
  /** @internal Scene code has had the tracks: what they are now is no longer known to be the file's. */
  _opened = false;
  private _made: KeyframeTrack[] | null = null;
  constructor(file: ModelFile, index: number, name: string, duration: number) {
    super(name, duration, []);
    this.uri = file.uri;
    this.key = `#${index}`;
    Object.defineProperty(this, "tracks", {
      get: (): KeyframeTrack[] => {
        this._opened = true;
        return this._tracks();
      },
      set: (v: KeyframeTrack[]) => {
        this._opened = true;
        this._made = v;
      },
      enumerable: true,
      configurable: true,
    });
  }
  /** @internal The tracks, for a mixer that samples the clip itself (asking does not count as scene code's). */
  _tracks(): KeyframeTrack[] {
    return (this._made ??= makeTracks(this));
  }
  /** A copy scene code may change: a clip of its own (three.js). */
  override clone(): this {
    const clip = new AnimationClip(this.name, this.duration, this._tracks().map((t) => t.clone()), this.blendMode);
    clip.userData = JSON.parse(JSON.stringify(this.userData));
    return clip as this;
  }
}

/** A clip's tracks as three.js's GLTFLoader makes them from the file (`_createAnimationTracks`). */
function makeTracks(clip: ModelClip): KeyframeTrack[] {
  const e = engineOf(), file = fileOf(clip.uri);
  if (!e?.modelClip || !file) throw new Error(`${clip.uri}: this engine does not give a clip's tracks`);
  const data = JSON.parse(e.modelClip(clip.uri, clip.key)) as ModelClipTracks;
  const PROPERTY = { translation: "position", rotation: "quaternion", scale: "scale", weights: "morphTargetInfluences" } as const;
  return data.tracks.map((t) => {
    const Track = t.path === "rotation" ? QuaternionKeyframeTrack : t.path === "weights" ? NumberKeyframeTrack : VectorKeyframeTrack;
    const track = new Track(`${file.names[t.node]}.${PROPERTY[t.path]}`, Float32Array.from(t.times), Float32Array.from(t.values), t.interpolation === "STEP" ? InterpolateDiscrete : t.interpolation === "LINEAR" ? InterpolateLinear : undefined);
    if (t.interpolation === "CUBICSPLINE") {
      // (A track's values are three a key here: its interpolant is the loader's, not one of the track's own.)
      const quaternion = t.path === "rotation";
      const factory = function (this: KeyframeTrack, result: unknown) {
        return new (quaternion ? GLTFCubicSplineQuaternionInterpolant : GLTFCubicSplineInterpolant)(this.times, this.values, this.getValueSize() / 3, result as never);
      };
      (factory as unknown as { isInterpolantFactoryMethodGLTFCubicSpline: boolean }).isInterpolantFactoryMethodGLTFCubicSpline = true;
      (track as unknown as { createInterpolant: unknown }).createInterpolant = factory;
    }
    return track;
  });
}

/** glTF's cubic spline (three.js GLTFLoader's `GLTFCubicSplineInterpolant`): a key is (in tangent, value, out tangent). */
class GLTFCubicSplineInterpolant extends Interpolant {
  override copySampleValue_(index: number) {
    const result = this.resultBuffer, values = this.sampleValues, valueSize = this.valueSize, offset = index * valueSize * 3 + valueSize;
    for (let i = 0; i !== valueSize; i++) result[i] = values[offset + i];
    return result;
  }
  override interpolate_(i1: number, t0: number, t: number, t1: number) {
    const result = this.resultBuffer, values = this.sampleValues, stride = this.valueSize;
    const stride2 = stride * 2, stride3 = stride * 3;
    const td = t1 - t0, p = (t - t0) / td, pp = p * p, ppp = pp * p;
    const offset1 = i1 * stride3, offset0 = offset1 - stride3;
    const s2 = -2 * ppp + 3 * pp, s3 = ppp - pp, s0 = 1 - s2, s1 = s3 - pp + p;
    for (let i = 0; i !== stride; i++) {
      const p0 = values[offset0 + i + stride]; // splineVertex_k
      const m0 = values[offset0 + i + stride2] * td; // outTangent_k * (t_k+1 - t_k)
      const p1 = values[offset1 + i + stride]; // splineVertex_k+1
      const m1 = values[offset1 + i] * td; // inTangent_k+1 * (t_k+1 - t_k)
      result[i] = s0 * p0 + s1 * m0 + s2 * p1 + s3 * m1;
    }
    return result;
  }
}

const _quaternion = new Quaternion();

class GLTFCubicSplineQuaternionInterpolant extends GLTFCubicSplineInterpolant {
  override interpolate_(i1: number, t0: number, t: number, t1: number) {
    const result = super.interpolate_(i1, t0, t, t1);
    _quaternion.fromArray(result as ArrayLike<number>).normalize().toArray(result as number[]);
    return result;
  }
}

/** A model's node as an object of scene code's: which model's, and which node of the file. */
const nodeOf = new WeakMap<Object3D, { model: GLTFModel; index: number }>();

/** The model and the file's node an object stands for (undefined: an object of scene code's own making). */
export function modelNode(o: Object3D): { model: GLTFModel; index: number } | undefined {
  return nodeOf.get(o);
}

/** A node with a mesh that has morph targets: as three.js has a mesh's (the loader's names, or the targets' numbers). */
type MorphNode = Object3D & { morphTargetInfluences: number[]; morphTargetDictionary: Record<string, number>; geometry: { morphAttributes: Record<string, unknown[]> } };

/** What a model keeps beyond `animation`: its mixers' layers, its nodes as objects, what the engine last made of them. */
class Rig {
  /**
   * By mixer, the one that updated last at the end: its actions on the file's own clips, in its order
   * (`ClipHost.setLayers`). `within`: an action stopped since the mixer's last update, kept for the properties the
   * actions still active animate too (`dropLayer`).
   */
  readonly mixed = new Map<AnimationMixer, (HostedLayer & { within?: string[] })[]>();
  /** A mixer samples the clips on this model itself: a clip the engine cannot sample plays on its nodes. */
  scripted = false;
  /** The nodes as objects, by index (those of the file's scene), once scene code asked for one. */
  nodes: (Object3D | undefined)[] | null = null;
  /** What the nodes' objects were last set to by the model (the file's pose, then the engine's): a pose's numbers. */
  shadow: Float32Array | null = null;
  /** The properties the engine's pose last animated (node * 4 + what of it). */
  animated = new Set<number>();
  /** The nodes and the morph nodes a pose has named so far (a rigid model's poses name the same ones every time). */
  readonly named = new Set<number>();
  readonly namedMorphs = new Set<number>();
  /** The pose changed since the nodes' objects were last set from the engine's. */
  stale = true;
}

const rigs = new WeakMap<GLTFModel, Rig>();

/**
 * Instance of an external glTF/GLB asset (path under the asset root). Skinned / animated assets (characters) are posed
 * by `animation`: set it once for a still, or every frame from a frame script (`{ clip: "Walk_Loop", time: f.time }`,
 * or joint by joint: `{ nodes: { spine: [x, y, z, w], ... } }`); the engine samples the clip, poses the named nodes and
 * skins the meshes. null = the file's rest pose.
 *
 * Or by a three.js `AnimationMixer` over `animations`, the file's clips (`mixer.clipAction(model.animations[0])`, or
 * by name: `mixer.clipAction("Walk_Loop")`), with everything a mixer does: weights, fades, cross-fades, warps, loop
 * modes, events. The file's nodes are objects under the model once one is asked for (`getObjectByName`): bones to
 * read, turn and attach things to, mesh nodes with `morphTargetInfluences`.
 */
export class GLTFModel extends Object3D implements ClipHost {
  readonly isGLTFModel = true;
  override type = "GLTFModel";
  uri: string;
  /** Only these glTF nodes (by name, with their transforms in the file); all when null. */
  nodes: string[] | null;
  /**
   * Material functions on the file's own materials, by material name prefix (the first that matches): the function
   * gets the glTF material's shading (`base`, its maps sampled) and changes it, e.g. `WetLayer` on a city's ground.
   * Set at build: changing them rebuilds the scene.
   */
  functions: Record<string, ShaderBinding> | null;
  declare private _animation: AnimationPose | null;
  /** The clips scene code set in place of the file's. */
  declare private _clips: AnimationClip[] | undefined;
  constructor(uri: string, opts: { nodes?: string[]; animation?: AnimationPose; functions?: Record<string, ShaderBinding> } = {}) {
    super();
    this.uri = uri;
    this.nodes = opts.nodes ?? null;
    this.functions = opts.functions ?? null;
    this.animation = opts.animation ?? null;
  }
  get animation(): AnimationPose | null {
    return this._animation;
  }
  set animation(a: AnimationPose | null) {
    this._animation = a;
    const rig = rigs.get(this);
    if (rig) rig.stale = true;
    touched(this);
  }
  /**
   * three.js: the clips a mixer on the model plays. The file's (`ModelClip`s: name, `duration`; the same objects for
   * every model of the file), unless scene code set others. Empty where the engine cannot say (a recording one).
   */
  override get animations(): AnimationClip[] {
    return this._clips ?? fileOf(this.uri)?.clips ?? [];
  }
  override set animations(v: AnimationClip[]) {
    this._clips = v;
  }
  /**
   * three.js: an object below the model by name. The file's nodes are objects once one is asked for by name here,
   * of the model itself: all of them, under the model as the file has them, each where the pose puts it. (A search
   * from above, `scene.getObjectByName`, finds a node only once they are objects: it asks no model for its file.)
   */
  override getObjectByName(name: string): Object3D | undefined {
    const own = super.getObjectByName(name);
    if (own || rigs.get(this)?.nodes) return own;
    if (!fileOf(this.uri)?.names.includes(name)) return undefined;
    this.materializeNodes();
    return super.getObjectByName(name);
  }
  /** The file's nodes as objects under the model (as `getObjectByName` makes them): for code that walks them all. */
  materializeNodes(): this {
    const rig = rigOf(this), file = fileOf(this.uri);
    if (rig.nodes || !file) return this;
    const nodes: (Object3D | undefined)[] = new Array(file.info.nodes.length);
    const make = (i: number): Object3D => {
      const d = file.info.nodes[i]!;
      const o = d.joint ? new Bone() : new Object3D();
      o.name = file.names[i]!;
      o.position.set(...d.t);
      o.quaternion.set(...d.r);
      o.scale.set(...d.s);
      if (d.weights) {
        const m = o as MorphNode;
        m.morphTargetInfluences = [...d.weights];
        m.morphTargetDictionary = Object.fromEntries(d.weights.map((_, k) => [d.targets?.[k] || String(k), k]));
        m.geometry = { morphAttributes: { position: new Array(d.weights.length) } };
      }
      nodeOf.set(o, { model: this, index: i });
      nodes[i] = o;
      for (const c of d.children) if (!nodes[c]) o.add(make(c));
      return o;
    };
    for (const r of file.info.roots) if (!nodes[r]) super.add(make(r));
    rig.nodes = nodes;
    rig.shadow = Float32Array.from(file.rest);
    rig.stale = true;
    refresh(this, rig, file);
    touched(this);
    return this;
  }
  /** As three.js; the file's nodes' objects are not copied (the copy makes its own when asked). */
  override copy(source: Object3D, recursive = true): this {
    super.copy(source, false);
    if (recursive) for (const c of source.children) if (!nodeOf.has(c)) this.add(c.clone());
    return this;
  }

  // ---- A mixer's side (animation.ts `ClipHost`) ----

  /** @internal Whether the engine samples `action`'s clip for a mixer: one of the file's own, as it is, blended plainly. */
  hostsAction(action: AnimationAction): boolean {
    const clip = action.getClip();
    return !rigs.get(this)?.scripted && clip instanceof ModelClip && clip.uri === this.uri && !clip._opened && action.blendMode === NormalAnimationBlendMode;
  }
  /** @internal A mixer's actions on the file's own clips after an update, in its order (none: it has none active). */
  setLayers(mixer: AnimationMixer, layers: HostedLayer[]): void {
    const rig = rigOf(this);
    const had = rig.mixed.delete(mixer);
    if (layers.length) {
      // (The last to update is the last of them. A mixer left behind, whose clips' properties later ones animate
      // all of, shows nothing more and is let go: one made anew in place of another, say.)
      rig.mixed.set(mixer, layers);
      if (rig.mixed.size > 1) prune(rig, fileOf(this.uri)!);
    } else if (!had) return;
    rig.stale = true;
    touched(this);
    if (rig.nodes) refresh(this, rig, fileOf(this.uri)!);
  }
  /** @internal An action of `mixer`'s stopped (animation.ts `ClipHost.dropLayer`). */
  dropLayer(mixer: AnimationMixer, action: AnimationAction, remaining: AnimationAction[]): void {
    const rig = rigs.get(this), list = rig?.mixed.get(mixer);
    if (!rig || !list) return;
    const entry = list.find((l) => l.action === action);
    if (!entry) return;
    if (remaining.length) {
      // What the still active actions animate holds its value; the stopped ones count there alone.
      const within = remaining.map((a) => (a.getClip() as ModelClip).key);
      entry.within = within;
      for (const l of list) if (l.within) l.within = within;
    } else rig.mixed.delete(mixer);
    rig.stale = true;
    touched(this);
    if (rig.nodes) refresh(this, rig, fileOf(this.uri)!);
  }
  /** @internal The node of the file a track names, for a mixer that samples a clip itself: it does so for this model from now on. */
  findAnimationNode(name: string): Object3D | null {
    if (!fileOf(this.uri)?.names.includes(name)) return null;
    this.materializeNodes();
    const node = super.getObjectByName(name);
    if (node) rigOf(this).scripted = true;
    return node ?? null;
  }
  /** @internal A mixer samples this model's clips itself (`findAnimationNode` was asked for a node). */
  get scripted(): boolean {
    return rigs.get(this)?.scripted ?? false;
  }

  // ---- The binding's side ----

  /**
   * @internal Whether the file's nodes are objects under the model: scene code may then have changed one since the
   * last sync (a bone turned, a morph target's influence set), which no field of the model's reports.
   */
  get watched(): boolean {
    return rigs.get(this)?.nodes != null;
  }
  /** @internal Before a sync of a watched model: the nodes' objects where the pose puts them. */
  _prepare(): void {
    const rig = rigs.get(this);
    if (rig?.nodes && rig.stale) refresh(this, rig, fileOf(this.uri)!);
  }
  /**
   * @internal The pose the engine is sent: `animation`, the mixers' layers after its own, and over them the nodes and
   * the weights scene code (or a mixer that samples in the script) left other than the model set them.
   */
  _pose(): AnimationPose | null {
    const base = this._animation, rig = rigs.get(this);
    if (!rig) return base;
    const layers = [...(base?.layers ?? []), ...mixedLayers(rig)];
    const nodes: Record<string, ArrayLike<number>> = { ...base?.nodes }, morphs: Record<string, ArrayLike<number>> = { ...base?.morphs };
    const file = rig.nodes && fileOf(this.uri);
    if (file && rig.nodes && rig.shadow) {
      const s = rig.shadow, v = new Float32Array(10);
      rig.nodes.forEach((o, i) => {
        if (!o) return;
        read(o, v);
        let differs = false;
        for (let k = 0; k < 10 && !differs; k++) differs = v[k] !== s[i * 10 + k];
        // (A rigid model's parts are the nodes its poses name: once named, a node stays so.)
        if (differs && file.rigid) rig.named.add(i);
        if (differs || rig.named.has(i)) nodes[`#${i}`] = Array.from(v);
        const at = file.weightsAt[i]!;
        if (at < 0) return;
        const w = (o as MorphNode).morphTargetInfluences, n = file.info.nodes[i]!.weights!.length;
        let moved = rig.namedMorphs.has(i);
        for (let k = 0; k < n && !moved; k++) moved = Math.fround(w[k] ?? 0) !== s[at + k];
        if (moved) morphs[`#${i}`] = Array.from({ length: n }, (_, k) => Math.fround(w[k] ?? 0));
      });
    }
    const pose: AnimationPose = { ...(base?.clip ? { clip: base.clip, time: base.time, loop: base.loop } : {}) };
    if (layers.length) pose.layers = layers;
    if (Object.keys(nodes).length) pose.nodes = nodes;
    if (Object.keys(morphs).length) pose.morphs = morphs;
    return pose.clip || pose.layers || pose.nodes || pose.morphs ? pose : null;
  }
}

/**
 * The mixers' actions as a pose's layers: a group a mixer, in the order the mixers last updated. An action at weight
 * 0 is one too: it still animates what its clip does (those properties are the file's, as three.js's bindings have it).
 */
function mixedLayers(rig: Rig): NonNullable<AnimationDesc["layers"]> {
  const out: NonNullable<AnimationDesc["layers"]> = [];
  let group = 0;
  for (const list of rig.mixed.values()) {
    group++;
    for (const l of list) out.push({ clip: (l.action.getClip() as ModelClip).key, time: l.time, weight: Math.max(l.weight, 0), ...(l.within ? { within: l.within } : {}), group });
  }
  return out;
}

/** Mixers whose every animated property a mixer that updated later animates too are let go. */
function prune(rig: Rig, file: ModelFile): void {
  const later = new Set<number>();
  for (const [mixer, list] of [...rig.mixed].reverse()) {
    const own: number[] = [];
    for (const l of list) {
      const ch = file.info.clips[Number((l.action.getClip() as ModelClip).key.slice(1))]!.channels;
      for (let k = 0; k < ch.length; k += 2) own.push(ch[k]! * 4 + ch[k + 1]!);
    }
    if (later.size && own.every((p) => later.has(p))) rig.mixed.delete(mixer);
    else for (const p of own) later.add(p);
  }
}

function rigOf(model: GLTFModel): Rig {
  let rig = rigs.get(model);
  if (!rig) rigs.set(model, (rig = new Rig()));
  return rig;
}

/** A node's object as a pose's ten numbers (as the engine keeps them: single precision). */
function read(o: Object3D, out: Float32Array): void {
  const p = o.position, q = o.quaternion, s = o.scale;
  out[0] = p.x; out[1] = p.y; out[2] = p.z;
  out[3] = q.x; out[4] = q.y; out[5] = q.z; out[6] = q.w;
  out[7] = s.x; out[8] = s.y; out[9] = s.z;
}

/**
 * The nodes' objects set to what the engine makes of the model's clips (`animation`'s and the mixers'): each property
 * a clip animates, and each one animated before that no clip animates now (back as the file has it, as three.js puts
 * a property back when its action stops). What no clip animates is left as scene code has it.
 */
function refresh(model: GLTFModel, rig: Rig, file: ModelFile): void {
  rig.stale = false;
  if (!rig.nodes || !rig.shadow) return;
  const base = model.animation;
  const clips: number[] = [];
  const desc: AnimationDesc = { clip: base?.clip ?? "", time: base?.time ?? 0, loop: base?.loop ?? true };
  if (base?.clip) {
    const i = file.info.clips.findIndex((c, k) => c.name === base.clip || `#${k}` === base.clip);
    if (i >= 0) clips.push(i);
  }
  const layers: NonNullable<AnimationDesc["layers"]> = [];
  for (const l of base?.layers ?? []) {
    layers.push({ clip: l.clip, time: l.time ?? 0, weight: l.weight ?? 1, ...(l.loop ? { loop: true } : {}) });
    const i = file.info.clips.findIndex((c, k) => c.name === l.clip || `#${k}` === l.clip);
    if (i >= 0) clips.push(i);
  }
  // (A stopped action's clip animates nothing more by itself: what it still counts for, another's clip animates.)
  for (const list of rig.mixed.values()) for (const l of list) if (!l.within) clips.push(Number((l.action.getClip() as ModelClip).key.slice(1)));
  layers.push(...mixedLayers(rig));
  if (layers.length) desc.layers = layers;
  const animated = new Set<number>();
  for (const c of clips) {
    const ch = file.info.clips[c]!.channels;
    for (let k = 0; k < ch.length; k += 2) animated.add(ch[k]! * 4 + ch[k + 1]!);
  }
  if (!animated.size && !rig.animated.size) return;
  const e = engineOf();
  const pose = animated.size && e?.modelPose ? e.modelPose(model.uri, desc) : file.rest;
  const s = rig.shadow;
  for (const key of new Set([...animated, ...rig.animated])) {
    const i = key >> 2, o = rig.nodes[i];
    if (!o) continue;
    const at = i * 10;
    switch (key & 3) {
      case TRANSLATION:
        o.position.set(pose[at]!, pose[at + 1]!, pose[at + 2]!);
        s.set(pose.subarray(at, at + 3), at);
        break;
      case ROTATION:
        o.quaternion.set(pose[at + 3]!, pose[at + 4]!, pose[at + 5]!, pose[at + 6]!);
        s.set(pose.subarray(at + 3, at + 7), at + 3);
        break;
      case SCALE:
        o.scale.set(pose[at + 7]!, pose[at + 8]!, pose[at + 9]!);
        s.set(pose.subarray(at + 7, at + 10), at + 7);
        break;
      case WEIGHTS: {
        const w = file.weightsAt[i]!, n = file.info.nodes[i]!.weights?.length ?? 0;
        if (w < 0) break;
        const influences = (o as MorphNode).morphTargetInfluences;
        for (let k = 0; k < n; k++) influences[k] = pose[w + k]!;
        s.set(pose.subarray(w, w + n), w);
        break;
      }
    }
  }
  rig.animated = animated;
}
