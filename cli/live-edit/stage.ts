// Watches what the game draws, so that a paused game can be drawn again and again without running its code.
import * as THREE from "three/webgpu";
import type { Clock } from "./clock.ts";

type Renderer = THREE.WebGPURenderer & Record<string, any>;
/** A call that drew something, with all that has to be put back before it is repeated. */
interface Draw {
  renderer: Renderer; call(): void; state: RendererState; casts: Cast[]; eyes: Eye[];
  /** The scenes it draws. A post-processing picture can have several, each drawn by one of its passes. */
  shots: Shot[];
  /** What it takes from other pictures, if all it draws is one surface that fills the picture. */
  page?: Page;
  /** Only clears. */
  clears?: boolean;
  /** Nothing is left of what was there before. */
  covers: boolean;
  /** The part of the canvas of which that is true. */
  wipes?: THREE.Vector4;
}
/** One scene in one picture. */
interface Shot { renderer: Renderer; scene: THREE.Scene; eye: Eye; cast: Cast; target?: THREE.RenderTarget }
export interface View {
  renderer: Renderer; scene: THREE.Scene; /** As it stood then, on its own. */ camera: THREE.Camera;
  /** Where on the canvas, as shares of its size. Missing: into a texture. */
  area?: THREE.Vector4;
  target?: THREE.RenderTarget;
  /** What was switched on in that picture, the materials in it, and where all stood. Missing: as they are now. */
  cast?: Pick<Cast, "put" | "stand">;
  /** The parts of the canvas where something else has been drawn over it. */
  hidden?: THREE.Vector4[];
}

const FLAGS = ["autoClear", "autoClearColor", "autoClearDepth", "autoClearStencil", "toneMapping", "toneMappingExposure", "outputColorSpace", "opaque", "transparent"] as const;
const SETTING = ["overrideMaterial", "background", "environment", "fog", "backgroundNode", "environmentNode", "fogNode", "backgroundIntensity", "environmentIntensity", "backgroundBlurriness"] as const;
const FOG = ["near", "far", "density"] as const;

/** The settings of a renderer, and of the scene it draws, at one moment. */
class RendererState {
  readonly target: THREE.RenderTarget | null;
  readonly scene?: THREE.Scene & Record<string, any>;
  private readonly renderer: Renderer;
  private readonly face: number;
  private readonly mip: number;
  private readonly flags: unknown[];
  private readonly port: THREE.Vector4;
  private readonly cut: THREE.Vector4;
  private readonly cuts: boolean;
  private readonly size: THREE.Vector2;
  private readonly mrt: unknown;
  private readonly clear?: THREE.Color;
  private readonly alpha: number = 1;
  private readonly setting: unknown[];
  /** The fog, and the colours of the fog and the background. */
  private readonly air: number[] = [];

  constructor(renderer: Renderer, scene?: THREE.Scene) {
    this.renderer = renderer;
    this.scene = scene;
    this.target = renderer.getRenderTarget();
    this.face = renderer.getActiveCubeFace(); this.mip = renderer.getActiveMipmapLevel();
    this.flags = FLAGS.map(f => renderer[f]);
    this.port = renderer.getViewport(new THREE.Vector4()); this.cut = renderer.getScissor(new THREE.Vector4()); this.cuts = renderer.getScissorTest();
    this.size = renderer.getSize(new THREE.Vector2());
    this.mrt = renderer.getMRT();
    if (renderer._clearColor) { this.clear = renderer.getClearColor(new THREE.Color() as never) as unknown as THREE.Color; this.alpha = renderer.getClearAlpha(); }
    this.setting = scene ? SETTING.map(n => this.scene![n]) : [];
    for (const c of this.tints()) this.air.push(c.r, c.g, c.b);
    if (scene?.fog) this.air.push(...FOG.map(n => (scene.fog as unknown as Record<string, number>)[n]));
  }

  private tints(): THREE.Color[] { return [this.scene?.background, this.scene?.fog?.color].filter(c => (c as THREE.Color)?.isColor) as THREE.Color[]; }

  put() {
    const { renderer, scene, port, cut } = this;
    // The window may have another size by now.
    const { x, y } = renderer.getSize(new THREE.Vector2()).divide(this.size);
    renderer.setRenderTarget(this.target, this.face, this.mip);
    FLAGS.forEach((f, i) => { if (renderer[f] !== this.flags[i]) (renderer as Record<string, unknown>)[f] = this.flags[i]; });
    renderer.setViewport(port.x * x, port.y * y, port.z * x, port.w * y);
    renderer.setScissor(cut.x * x, cut.y * y, cut.z * x, cut.w * y);
    renderer.setScissorTest(this.cuts);
    renderer.setMRT(this.mrt as never);
    if (this.clear) renderer.setClearColor(this.clear, this.alpha);
    if (scene) SETTING.forEach((n, i) => { if (scene[n] !== this.setting[i]) (scene as Record<string, unknown>)[n] = this.setting[i]; });
    let i = 0;
    for (const c of this.tints()) { c.r = this.air[i++]; c.g = this.air[i++]; c.b = this.air[i++]; }
    if (scene?.fog) for (const n of FOG) { const v = this.air[i++]; if (v !== undefined) (scene.fog as unknown as Record<string, number>)[n] = v; }
  }

  /** Whether the renderer clears the colours before it draws. */
  get clears(): boolean {
    const [auto, color] = this.flags, { scene } = this;
    return !!auto && color !== false || !!(scene?.background || scene?.backgroundNode);
  }

  /** Where on the canvas it draws, as shares of its size, and where it clears. */
  get area(): THREE.Vector4 { return this.share(this.port); }
  get wiped(): THREE.Vector4 { return this.cuts ? this.share(this.cut) : new THREE.Vector4(0, 0, 1, 1); }
  private share(v: THREE.Vector4) { const { x, y } = this.size; return new THREE.Vector4(v.x / x, v.y / y, v.z / x, v.w / y); }
}

/** Where an object stands. The angles are written past their setters, which would work one kind out from the other and
 *  leave the game with other numbers than its own. */
const POSE = { position: ["x", "y", "z"], scale: ["x", "y", "z"], quaternion: ["_x", "_y", "_z", "_w"], rotation: ["_x", "_y", "_z", "_order"] };
const PLACES = ["matrix", "matrixWorld", "matrixWorldInverse"] as const, LENS = ["projectionMatrix", "projectionMatrixInverse"] as const;
const LENS_VALUES = ["near", "far", "coordinateSystem", "_reversedDepth"] as const;

/** A camera at one moment. Games move one camera about between their draws. */
class Eye {
  readonly camera: THREE.Camera & Record<string, any>;
  private readonly size: THREE.Vector2;
  private readonly poses: { object: Record<string, any>; values: unknown[] }[] = [];
  private readonly places: number[][];
  private readonly lens: number[][];
  private readonly values: unknown[];
  private readonly mask: number;
  private readonly pass: boolean;
  private readonly shakes: boolean;

  /** `size`: the canvas's. `pass`: taken inside a step of post-processing, which sets by itself what the camera looks
   *  at, and may shake its lens to smooth edges. */
  constructor(camera: THREE.Camera, size: THREE.Vector2, pass = false) {
    this.camera = camera;
    this.size = size;
    this.pass = pass;
    this.shakes = pass && !!this.camera.view?.enabled;
    for (let o: THREE.Object3D | null = camera; o && !(o as THREE.Scene).isScene; o = o.parent) {
      const values: unknown[] = [], object = o as unknown as Record<string, any>;
      for (const field in POSE) for (const k of POSE[field as keyof typeof POSE]) values.push(object[field][k]);
      this.poses.push({ object, values });
    }
    this.places = PLACES.map(m => camera[m].elements.slice());
    this.lens = LENS.map(m => camera[m].elements.slice());
    this.values = LENS_VALUES.map(n => this.camera[n]);
    this.mask = camera.layers.mask;
  }

  /** Moves the camera back there. `size`: the canvas's now. Another one than then has given the camera another lens. */
  put(size: THREE.Vector2) {
    const { camera } = this;
    for (const { object, values } of this.poses) {
      let i = 0;
      for (const field in POSE) for (const k of POSE[field as keyof typeof POSE]) { if (object[field][k] !== values[i]) object[field][k] = values[i]; i++; }
    }
    PLACES.forEach((m, i) => { camera[m].fromArray(this.places[i]); });
    if (size.equals(this.size) && !this.shakes) {
      LENS.forEach((m, i) => { camera[m].fromArray(this.lens[i]); });
      LENS_VALUES.forEach((n, i) => { if (camera[n] !== this.values[i]) camera[n] = this.values[i]; });
    }
    if (!this.pass) camera.layers.mask = this.mask;
  }

  /** A camera of its own that stands there. */
  still(size: THREE.Vector2): THREE.Camera {
    const { camera } = this;
    if (!camera.isPerspectiveCamera && !camera.isOrthographicCamera) return camera;
    const out = new (camera.isOrthographicCamera ? THREE.OrthographicCamera : THREE.PerspectiveCamera)() as THREE.Camera & Record<string, any>, same = size.equals(this.size);
    out.matrixAutoUpdate = false;
    for (const m of [out.matrix, out.matrixWorld]) m.fromArray(this.places[1]);
    out.matrixWorldInverse.copy(out.matrixWorld).invert();
    LENS.forEach((m, i) => { if (same) out[m].fromArray(this.lens[i]); else out[m].copy(camera[m]); });
    LENS_VALUES.forEach((n, i) => { out[n] = same ? this.values[i] : camera[n]; });
    out.layers.mask = this.mask;
    return out;
  }
}

/** The objects of a scene at one moment. Games switch them on and off between their draws, move the sky to the eye that
 *  looks, and put stand-in materials on them, such as black for everything that does not glow. */
class Cast {
  root!: THREE.Object3D;
  /** What is to be seen, or has parts that are, and the material of each. */
  private readonly shown: THREE.Object3D[] = [];
  private readonly materials: unknown[] = [];
  /** What is switched off. What lies below it is not looked at. */
  private readonly hidden: THREE.Object3D[] = [];
  /** Place, turn and size of each, ten numbers. */
  private readonly poses: number[] = [];
  private readonly lights: THREE.Light[] = [];
  private readonly shine: number[] = [];

  /** This runs on every frame of the running game. */
  take(root: THREE.Object3D): this {
    this.root = root;
    const { shown, materials, hidden, poses, lights, shine } = this;
    let n = 0, m = 0, k = 0, l = 0;
    (function walk(o: THREE.Object3D) {
      if (!o.visible) { hidden[m++] = o; return; }
      shown[n] = o;
      materials[n++] = (o as THREE.Mesh).material;
      k = poseOf(o, poses, k);
      if ((o as THREE.Light).isLight) { lights[l] = o as THREE.Light; shineOf(lights[l], shine, 4 * l++); }
      const { children } = o;
      for (let i = 0; i < children.length; i++) walk(children[i]);
    })(root);
    shown.length = materials.length = n;
    poses.length = k;
    hidden.length = m;
    lights.length = l;
    return this;
  }

  /** Lets go of the objects, which the game may have thrown away. */
  drop() { for (const list of [this.shown, this.materials, this.hidden, this.lights]) list.length = 0; }

  /** The one surface in it, if there is no more than that, and it is simple enough to be a page. */
  get only(): THREE.Mesh | undefined {
    if (this.shown.length > 4) return;
    const all = this.shown.filter(o => (o as THREE.Mesh).isMesh) as THREE.Mesh[];
    return all.length === 1 && all[0].geometry.attributes.position?.count <= 64 ? all[0] : undefined;
  }

  /** Puts the objects back where they were, and the lights to what they gave. Returns what takes it back. `world`: for
   *  somebody who doesn't draw them. The renderer works out by itself where that is in the world. */
  stand(world = false): () => void {
    const { shown, poses, lights, shine } = this, moved: { o: THREE.Object3D; now: number[] }[] = [], lit: { light: THREE.Light; now: number[] }[] = [];
    for (const [i, o] of shown.entries()) {
      const { position: p, quaternion: q, scale: s } = o as unknown as Record<string, Record<string, number>>, k = i * 10;
      if (p.x === poses[k] && p.y === poses[k + 1] && p.z === poses[k + 2] && q._x === poses[k + 3] && q._y === poses[k + 4] && q._z === poses[k + 5] && q._w === poses[k + 6]
        && s.x === poses[k + 7] && s.y === poses[k + 8] && s.z === poses[k + 9]) continue;
      const now: number[] = [];
      poseOf(o, now, 0);
      moved.push({ o, now });
      setPose(o, poses, k);
    }
    for (const [i, light] of lights.entries()) {
      const now: number[] = [];
      shineOf(light, now, 0);
      if (now.every((v, j) => v === shine[4 * i + j])) continue;
      lit.push({ light, now });
      setShine(light, shine, 4 * i);
    }
    if (world && moved.length) this.root.updateMatrixWorld();
    return () => {
      for (const { o, now } of moved) setPose(o, now, 0);
      for (const { light, now } of lit) setShine(light, now, 0);
      if (world && moved.length) this.root.updateMatrixWorld();
    };
  }

  /** Makes the objects look like that again. Returns what takes it back. */
  put(): () => void {
    const { shown, materials, hidden } = this, flipped: THREE.Object3D[] = [], changed: { mesh: THREE.Mesh; own: THREE.Material | THREE.Material[] }[] = [];
    for (const [i, o] of shown.entries()) {
      if (!o.visible) { o.visible = true; flipped.push(o); }
      const mesh = o as THREE.Mesh;
      if (mesh.material !== materials[i]) { changed.push({ mesh, own: mesh.material }); mesh.material = materials[i] as THREE.Material; }
    }
    for (const o of hidden) if (o.visible) { o.visible = false; flipped.push(o); }
    return () => {
      for (const o of flipped) o.visible = !o.visible;
      for (const { mesh, own } of changed) mesh.material = own;
    };
  }
}

// Past the setters, as in POSE. three.js reads the turn from the quaternion alone.
function poseOf(o: THREE.Object3D, out: number[], k: number): number {
  const { position: p, quaternion, scale: s } = o, q = quaternion as unknown as Record<string, number>;
  out[k] = p.x; out[k + 1] = p.y; out[k + 2] = p.z;
  out[k + 3] = q._x; out[k + 4] = q._y; out[k + 5] = q._z; out[k + 6] = q._w;
  out[k + 7] = s.x; out[k + 8] = s.y; out[k + 9] = s.z;
  return k + 10;
}
function setPose(o: THREE.Object3D, from: number[], k: number) {
  const { position: p, quaternion, scale: s } = o, q = quaternion as unknown as Record<string, number>;
  p.x = from[k]; p.y = from[k + 1]; p.z = from[k + 2];
  q._x = from[k + 3]; q._y = from[k + 4]; q._z = from[k + 5]; q._w = from[k + 6];
  s.x = from[k + 7]; s.y = from[k + 8]; s.z = from[k + 9];
}
function shineOf({ intensity, color }: THREE.Light, out: number[], k: number) { out[k] = intensity; out[k + 1] = color.r; out[k + 2] = color.g; out[k + 3] = color.b; }
function setShine(light: THREE.Light, from: number[], k: number) { light.intensity = from[k]; light.color.r = from[k + 1]; light.color.g = from[k + 2]; light.color.b = from[k + 3]; }

/** Whether a surface covers all of a camera's picture: a page to show something on, and not a thing in the world. */
export function fills(mesh: THREE.Mesh, camera: THREE.Camera): boolean {
  const { min, max } = new THREE.Box3().setFromBufferAttribute(mesh.geometry.attributes.position as THREE.BufferAttribute), seen = new THREE.Box2();
  for (let i = 0; i < 8; i++) {
    const p = new THREE.Vector3(i & 1 ? max.x : min.x, i & 2 ? max.y : min.y, i & 4 ? max.z : min.z).applyMatrix4(mesh.matrixWorld).project(camera);
    seen.expandByPoint(new THREE.Vector2(p.x, p.y));
  }
  return seen.min.x < -0.99 && seen.min.y < -0.99 && seen.max.x > 0.99 && seen.max.y > 0.99;
}

type Input = THREE.Node & { value: any };
/** The numbers and textures that a material's shader reads. */
const inputs = new WeakMap<object, { version: number; nodes: Set<Input> }>();
function inputsOf(material: THREE.Material): Set<Input> {
  let known = inputs.get(material);
  if (known?.version !== material.version) {
    // Those inside of TSL functions only turn up when the shader is written. See install().
    inputs.set(material, known = { version: material.version, nodes: known?.nodes ?? new Set() });
    const { nodes } = known, seen = new Set<unknown>(), look = (node: any) => {
      if (!node?.isNode || seen.has(node)) return;
      seen.add(node);
      if (node.isUniformNode || node.isTextureNode) nodes.add(node);
      for (const c of node.getChildren()) look(c);
    };
    for (const v of Object.values(material)) look(v);
  }
  return known.nodes;
}

/** A step of post-processing that the game does by itself: one surface over the whole picture. Games use one material for
 *  several steps, and give it another texture and other numbers for each. */
class Page {
  /** The textures it shows. */
  readonly reads: THREE.Texture[] = [];
  /** It leaves nothing of what was there. */
  readonly solid: boolean;
  private readonly held: { on: any; name: string; value: any; copy?: any }[] = [];

  constructor(mesh: THREE.Mesh) {
    const material = (Array.isArray(mesh.material) ? mesh.material[0] : mesh.material) as THREE.Material & Record<string, any>;
    this.solid = !material.transparent && !material.alphaTest && !material.alphaHash && material.colorWrite && (material.blending === THREE.NormalBlending || material.blending === THREE.NoBlending);
    for (const node of inputsOf(material)) this.hold(node, "value");
    for (const name of Object.keys(material)) if (name === "opacity" || material[name]?.isTexture || material[name]?.isColor) this.hold(material, name);
  }

  private hold(on: any, name: string) {
    const value = on[name];
    if (value?.isTexture) this.reads.push(value);
    else if (value && typeof value === "object" && !(value.clone && value.copy)) return;
    this.held.push({ on, name, value, copy: value?.isTexture ? undefined : value?.clone?.() });
  }

  /** Gives the material all that back. Returns what takes it away again. */
  put(): () => void {
    const back = this.held.map(({ on, name, value, copy }) => {
      const now = on[name], was = copy && value.clone();
      if (now !== value) on[name] = value;
      if (copy) value.copy(copy);
      return () => { if (was) value.copy(was); if (now !== value) on[name] = now; };
    });
    return () => { for (const undo of back.reverse()) undo(); };
  }
}

/** For how many pictures after an edit one that goes on from the last is drawn on, so that the edit comes through. */
const COMES = 60;
/** How many draws a frame can have. A game that draws without a loop never starts a new one. */
const DRAWS = 2048;
/** How long a picture in a texture counts after its last draw, in the game's milliseconds. */
const LASTS = 1000;
/** How many frames the game has had. */
export const frames = { count: 0 };
const sizeOf = (r: Renderer) => r.getSize(new THREE.Vector2());

export class Stage {
  readonly renderers = new Set<Renderer>();
  /** Runs before every scene that the game draws. Shadows and mirrors in it don't count. */
  onDraw: (scene: THREE.Scene) => void = () => {};
  /** Run around every repeated draw, when all is as it was for the game's own, and after every one of the game's own. */
  onRedraw: () => void = () => {};
  onDrawn: () => void = () => {};
  private readonly clock: Clock;
  private now: Draw[] = [];
  private last: Draw[] = [];
  /** The last draws into each texture. A game may refresh a screen in its world on every sixth frame only. `times`: the
   *  frames that drew into it. */
  private readonly into = new Map<THREE.RenderTarget, { draws: Draw[]; at: number; times: number }>();
  private depth = 0;
  /** A scene is being drawn. */
  private inside = false;
  private open?: Draw;
  private replaying = false;
  /** How many times something was drawn. */
  draws = 0;
  private readonly gates = new WeakMap<object, unknown>();
  /** Lists for the next frames, so that a running game leaves no garbage behind. */
  private spare: Cast[] = [];

  constructor(clock: Clock) { this.clock = clock; }

  /** The draws that a picture is made of. */
  private picture() { return this.now.length ? this.now : this.last; }

  /** What the last picture shows of textures without drawing them anew. */
  private older() {
    const fresh = new Set(this.picture().map(d => d.state.target));
    return [...this.into].filter(([target]) => !fresh.has(target)).map(([, o]) => o);
  }

  /** The scenes of the last picture, in the order they were drawn. Those without an area went into a texture. */
  views(): View[] {
    const view = ({ renderer, scene, eye, cast, target }: Shot, area?: THREE.Vector4): View => ({ renderer, scene, camera: eye.still(sizeOf(renderer)), area, target, cast, hidden: [] });
    const last = this.picture(), all = [...this.older().flatMap(o => o.draws), ...last], canvas: View[] = [];
    // A flat scene in a picture with a deep one is a display on top, whichever of the two its passes draw first.
    const order = ({ shots }: Draw) => {
      const flat = (s: Shot) => !!s.eye.camera.isOrthographicCamera && shots.some(o => o.scene !== s.scene && !o.eye.camera.isOrthographicCamera);
      return [...shots.filter(s => !flat(s)), ...shots.filter(flat)];
    };
    // A page that the game draws by itself shows the scenes in its textures, or in those that made them.
    const behind = (page: Page, seen = new Set<Draw>()): Shot[] => all.filter(d => d.state.target?.textures.some(t => page.reads.includes(t)) && !seen.has(d) && seen.add(d))
      .flatMap(d => d.shots.length ? order(d) : d.page ? behind(d.page, seen) : []);
    for (const d of last) if (!d.state.target) {
      if (d.wipes) for (const v of canvas) if (v.renderer === d.renderer) v.hidden!.push(d.wipes);
      const { area } = d.state;
      canvas.push(...(d.shots.length || !d.page ? order(d) : behind(d.page)).map(s => view(s, area)));
    }
    // A game that shows none may show the textures in a way of its own.
    const whole = canvas.length ? undefined : new THREE.Vector4(0, 0, 1, 1);
    return [...all.filter(d => d.state.target).flatMap(order).map(s => view(s, whole)), ...canvas];
  }

  /** The one that takes up most of the screen. */
  get view(): View | undefined {
    const size = (v: View) => v.area ? v.area.z * v.area.w : 0;
    return this.views().reduce<View | undefined>((a, b) => a && size(a) >= size(b) ? a : b, undefined);
  }

  private recycle(draws: Draw[] = []) { for (const d of draws) if (this.spare.length < 64) for (const c of d.casts) { c.drop(); this.spare.push(c); } }

  /** The draws of the frame that is over become the ones to repeat. */
  newFrame() {
    frames.count++;
    this.touched.clear();
    if (!this.now.length) return;
    const { into } = this, at = this.clock.now(), fresh = new Set<THREE.RenderTarget>();
    this.recycle(this.last.filter(d => !d.state.target));
    this.last = this.now;
    this.now = [];
    for (const d of this.last) {
      const { target } = d.state;
      if (!target) continue;
      if (!fresh.has(target)) {
        fresh.add(target);
        const before = into.get(target), times = (before?.times ?? 0) + 1;
        this.recycle(before?.draws);
        into.delete(target);
        into.set(target, { draws: [], at, times });
      }
      into.get(target)!.draws.push(d);
    }
    for (const [target, o] of into) if (at - o.at > LASTS || into.size > 16 && !fresh.has(target)) { into.delete(target); this.recycle(o.draws); }
  }

  redraw() {
    // What was drawn only once, such as a picture for the inventory, is not drawn again: its scene may be empty by now.
    const draws = [...this.older().filter(o => o.times > 1).flatMap(o => o.draws), ...this.picture()], held = this.held(draws);
    let failed: { error: unknown } | undefined;
    for (const draw of draws) {
      if (held.has(draw.state.target!)) continue;
      if (!draw.clears) this.draws++;
      try { this.repeat(draw); } catch (error) { failed ??= { error }; }
    }
    for (const [scene, left] of this.touched) if (left > 1) this.touched.set(scene, left - 1); else this.touched.delete(scene);
    if (failed) throw failed.error;
  }

  /** Scenes with something in them that an edit has changed, and for how many pictures that counts. */
  private readonly touched = new Map<THREE.Object3D, number>();
  touch(scene: THREE.Object3D) { this.touched.set(scene, COMES); }

  /** Textures that go on from what they had: tracks in the snow, water, the trail behind a sword. One more draw would take
   *  them one step on, and the game has not taken it. They stay as they are, unless an edit has to come through. */
  private held(draws: Draw[]): Set<THREE.RenderTarget> {
    const held = new Set<THREE.RenderTarget>(), begun = new Set<THREE.RenderTarget>(), read = new Set<THREE.Texture>(), { touched } = this;
    for (const { state: { target }, covers, page } of draws) {
      if (target && !begun.has(target)) {
        begun.add(target);
        if (!covers || target.textures.some(t => read.has(t))) held.add(target);
      }
      for (const t of page?.reads ?? []) read.add(t);
    }
    if (!held.size || !touched.size) return held;
    const reached = new Set<THREE.Texture>();
    for (let before = -1; before < reached.size;) {
      before = reached.size;
      for (const { state: { target }, shots, page } of draws) {
        if (target && (shots.some(s => touched.has(s.scene)) || page?.reads.some(t => reached.has(t)))) for (const t of target.textures) reached.add(t);
      }
    }
    return new Set([...held].filter(target => !target.textures.some(t => reached.has(t))));
  }

  /** Repeats a draw with the renderer, the cameras and the objects as they were then, and leaves them as they are now. */
  private repeat({ renderer, call, state, casts, eyes, page }: Draw) {
    const back: (() => void)[] = [];
    this.replaying = true;
    this.depth++;
    try {
      const size = sizeOf(renderer), now = new RendererState(renderer, state.scene);
      back.push(() => now.put());
      for (const eye of eyes) { const is = new Eye(eye.camera, size); back.push(() => is.put(size)); eye.put(size); }
      for (const cast of casts) back.push(cast.stand(), cast.put());
      if (page) back.push(page.put());
      state.put();
      this.onRedraw();
      call();
    } finally {
      this.replaying = false;
      this.depth--;
      try { this.onDrawn(); } finally { for (const undo of back.reverse()) undo(); }
    }
  }

  install() {
    const stage = this, proto = THREE.WebGPURenderer.prototype as any;
    const { render, clear, setAnimationLoop } = proto;
    proto.setAnimationLoop = function (this: Renderer, user: ((time: number, frame?: unknown) => void) | null) {
      if (user && !stage.gates.has(user)) {
        const own = user;
        user = (time, xr) => {
          const now = stage.clock.frame(time);
          if (!stage.clock.paused) own(now, xr);
        };
        stage.gates.set(user, own);
      }
      return setAnimationLoop.call(this, user);
    };
    proto.render = function (this: Renderer, root: THREE.Object3D, camera: THREE.Camera) {
      stage.meet(this);
      const { inside } = stage, call = () => render.call(this, root, camera), scene = (root as THREE.Scene)?.isScene ? root as THREE.Scene : undefined;
      if (stage.replaying || inside || !root || stage.depth && !scene) return call();
      stage.inside = !!scene;
      try {
        if (!stage.depth) return stage.record(this, call, scene, () => stage.shoot(this, root, camera));
        stage.shoot(this, root, camera);
        return call();
      } finally { stage.inside = inside; }
    };
    // Clearing between two draws is part of the picture, but shows nothing by itself.
    proto.clear = function (this: Renderer, ...what: boolean[]) {
      const call = () => clear.apply(this, what);
      if (!stage.depth) {
        const draw = stage.keep(this, call);
        draw.clears = true;
        // Only the depth, before something is drawn on top, takes nothing away.
        if (what[0] === false) { draw.covers = false; draw.wipes = undefined; }
      }
      return call();
    };
    for (const { prototype } of [THREE.UniformNode, THREE.TextureNode] as unknown as { prototype: any }[]) {
      const { generate } = prototype;
      // three.js counts the parameters: a node with one is written once, whatever it is asked for.
      prototype.generate = function (builder: { material?: THREE.Material }, output: unknown) {
        if (builder.material) inputsOf(builder.material).add(this);
        return generate.call(this, builder, output);
      };
    }
    // Post-processing draws a full-screen picture whose passes draw the scene.
    const pipeline = (THREE as any).RenderPipeline?.prototype;
    if (pipeline?.render) {
      const draw = pipeline.render;
      pipeline.render = function (this: { renderer: Renderer }) {
        const call = () => draw.call(this);
        return stage.depth ? call() : stage.record(this.renderer, call);
      };
    }
  }

  private keep(renderer: Renderer, call: () => void, scene?: THREE.Scene): Draw {
    const state = new RendererState(renderer, scene), draw: Draw = { renderer, call, state, casts: [], eyes: [], shots: [], covers: !scene || state.clears };
    if (draw.covers && !state.target) draw.wipes = state.wiped;
    this.now.push(draw);
    if (this.now.length > DRAWS) this.now.splice(0, DRAWS / 2);
    return draw;
  }

  private record<T>(renderer: Renderer, call: () => T, scene?: THREE.Scene, ready?: () => void): T {
    this.draws++;
    this.open = this.keep(renderer, call, scene);
    ready?.();
    this.depth++;
    try { return call(); } finally { this.depth--; this.onDrawn(); }
  }

  /** Notes how the objects and the camera of the open draw stand right before they are drawn. */
  private shoot(renderer: Renderer, root: THREE.Object3D, camera: THREE.Camera) {
    const draw = this.open!, pass = this.depth > 0, size = sizeOf(renderer);
    let cast = draw.casts.find(c => c.root === root);
    if (!cast) {
      // The step before has left the edits' own materials on.
      if (pass) this.onDrawn();
      draw.casts.push(cast = (this.spare.pop() ?? new Cast()).take(root));
    }
    camera.updateWorldMatrix(true, false);
    const eye = new Eye(camera, size, pass);
    if (!draw.eyes.some(e => e.camera === camera)) draw.eyes.push(eye);
    const { state } = draw, only = pass ? undefined : (root as THREE.Mesh).isMesh ? root as THREE.Mesh : (camera as THREE.OrthographicCamera).isOrthographicCamera ? cast.only : undefined;
    if (only) only.updateWorldMatrix(true, false);
    if (only && (only === root || fills(only, camera))) {
      const { solid } = draw.page = new Page(only), clears = !!renderer.autoClear && renderer.autoClearColor !== false;
      draw.covers = solid || state.clears && (clears || root !== only);
      draw.wipes = state.target || !draw.covers ? undefined : clears ? state.wiped : state.area;
    }
    if (!(root as THREE.Scene).isScene) return;
    // The steps of post-processing draw into textures of their own. The one that counts is where the last one draws to.
    draw.shots.push({ renderer, scene: root as THREE.Scene, eye, cast, target: (pass && state.target || renderer.getRenderTarget()) ?? undefined });
    this.onDraw(root as THREE.Scene);
  }

  /** Shader time stands still with the game: three.js advances it by itself on every frame. */
  private meet(renderer: Renderer) {
    if (this.renderers.has(renderer) || !renderer._nodes?.nodeFrame) return;
    this.renderers.add(renderer);
    const { clock } = this, frame = renderer._nodes.nodeFrame, update = frame.update;
    frame.update = function (delta?: number) {
      return update.call(this, clock.paused ? 0 : clock.step ? clock.step / 1000 : delta);
    };
  }
}
