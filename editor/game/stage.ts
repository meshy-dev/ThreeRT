// Watches what the game draws, so that a paused game can be drawn again and again without running its code. It knows the
// renderers of three/webgpu and WebGLRenderer. For a game with the latter, "three/webgpu" is the game's own "three".
import * as THREE from "three/webgpu";
import type { Clock } from "./clock.ts";
import { frames, throughRender } from "./frames.ts";
import { FreeCamera, type Input, type Stood } from "./free.ts";
import { sphereOf } from "./measure.ts";
import { isGL, tooOld } from "./older.ts";
import { converts, turnsBy } from "./output.ts";

type Renderer = THREE.WebGPURenderer & Record<string, any>;
/** A call that drew something, with all that has to be put back before it is repeated. */
interface Draw {
  renderer: Renderer; call(): void; state: RendererState; casts: Cast[]; eyes: Eye[];
  /** The scenes it draws. A post-processing picture can have several, each drawn by one of its passes. */
  shots: Shot[];
  /** What it takes from other pictures, if all it draws is one surface that fills the picture. */
  page?: Page;
  /** The textures that a picture of post-processing takes from. */
  reads?: THREE.Texture[];
  /** Only clears. */
  clears?: boolean;
  /** Nothing is left of what was there before. */
  covers: boolean;
  /** The part of the canvas of which that is true. */
  wipes?: THREE.Vector4;
}
/** One scene in one picture. */
interface Shot { renderer: Renderer; state: RendererState; scene: THREE.Scene; eye: Eye; cast: Cast; target?: THREE.RenderTarget }
export interface View {
  renderer: Renderer; scene: THREE.Scene; /** As it stood then, on its own. */ camera: THREE.Camera;
  /** Where on the canvas, as shares of its size. Missing: into a texture. */
  area?: THREE.Vector4;
  target?: THREE.RenderTarget;
  /** Its colours are shown as the numbers they are: nothing turns them into those of a screen. */
  plain?: boolean;
  /** The game's own camera, and where it stood. */
  own?: Stood;
  /** What was switched on in that picture, the materials in it, and where all stood. Missing: as they are now. */
  cast?: Pick<Cast, "put" | "stand" | "count">;
  /** The parts of the canvas where something else has been drawn over it. */
  hidden?: THREE.Vector4[];
}

/** The output has had another name since r152. three.js then prints a warning whenever the old one is read. */
const FLAGS = ["autoClear", "autoClearColor", "autoClearDepth", "autoClearStencil", "toneMapping", "toneMappingExposure", Number.parseInt(THREE.REVISION) < 152 ? "outputEncoding" : "outputColorSpace", "opaque", "transparent", "localClippingEnabled", "clippingPlanes", "sortObjects"] as const;
const SETTING = ["overrideMaterial", "background", "environment", "fog", "backgroundNode", "environmentNode", "fogNode", "backgroundIntensity", "environmentIntensity", "backgroundBlurriness"] as const;
const FOG = ["near", "far", "density"] as const;

/** The settings of a renderer, and of the scene it draws, at one moment. */
class RendererState {
  readonly target: THREE.RenderTarget | null;
  readonly scene?: THREE.Scene & Record<string, any>;
  /** Whether it turned colours into those of a screen then. */
  readonly converts: boolean;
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
    this.converts = converts(renderer, this.target);
    this.face = renderer.getActiveCubeFace(); this.mip = renderer.getActiveMipmapLevel();
    this.flags = FLAGS.map(f => renderer[f]);
    this.port = renderer.getViewport(new THREE.Vector4()); this.cut = renderer.getScissor(new THREE.Vector4()); this.cuts = renderer.getScissorTest();
    this.size = renderer.getSize(new THREE.Vector2());
    this.mrt = renderer.getMRT?.();
    if (isGL(renderer) || renderer._clearColor) { this.clear = renderer.getClearColor(new THREE.Color() as never) as unknown as THREE.Color; this.alpha = renderer.getClearAlpha(); }
    this.setting = scene ? SETTING.map(n => this.scene![n]) : [];
    for (const c of this.tints()) this.air.push(c.r, c.g, c.b);
    if (scene?.fog) this.air.push(...FOG.map(n => (scene.fog as unknown as Record<string, number>)[n]));
  }

  private tints(): THREE.Color[] { return [this.scene?.background, this.scene?.fog?.color].filter(c => (c as THREE.Color)?.isColor) as THREE.Color[]; }

  put() {
    const { renderer, scene, port, cut } = this;
    // The window may have another size by now.
    const { x, y } = renderer.getSize(new THREE.Vector2()).divide(this.size);
    FLAGS.forEach((f, i) => { if (renderer[f] !== this.flags[i]) (renderer as Record<string, unknown>)[f] = this.flags[i]; });
    renderer.setViewport(port.x * x, port.y * y, port.z * x, port.w * y);
    renderer.setScissor(cut.x * x, cut.y * y, cut.z * x, cut.w * y);
    renderer.setScissorTest(this.cuts);
    // After the canvas's viewport, which WebGLRenderer would take for the texture's.
    renderer.setRenderTarget(this.target, this.face, this.mip);
    renderer.setMRT?.(this.mrt as never);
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
  private share(v: THREE.Vector4) { const { x, y } = this.size; return new THREE.Vector4(v.x / x, (isGL(this.renderer) ? y - v.y - v.w : v.y) / y, v.z / x, v.w / y); }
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
  private readonly lenses: number[][];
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
    this.lenses = LENS.map(m => camera[m].elements.slice());
    this.values = LENS_VALUES.map(n => this.camera[n]);
    this.mask = camera.layers.mask;
  }

  /** Its place in the world, and its projection. */
  get world(): number[] { return this.places[1]; }
  get lens(): number[] { return this.lenses[0]; }

  /** Moves the camera back there. `size`: the canvas's now. Another one than then has given the camera another lens. */
  put(size: THREE.Vector2) {
    const { camera } = this;
    for (const { object, values } of this.poses) {
      let i = 0;
      for (const field in POSE) for (const k of POSE[field as keyof typeof POSE]) { if (object[field][k] !== values[i]) object[field][k] = values[i]; i++; }
    }
    PLACES.forEach((m, i) => { camera[m].fromArray(this.places[i]); });
    if (size.equals(this.size) && !this.shakes) {
      LENS.forEach((m, i) => { camera[m].fromArray(this.lenses[i]); });
      LENS_VALUES.forEach((n, i) => { if (camera[n] !== this.values[i]) camera[n] = this.values[i]; });
    }
    if (!this.pass) camera.layers.mask = this.mask;
  }

  /** A camera of its own that stands there. */
  still(size: THREE.Vector2): THREE.Camera {
    const { camera } = this;
    const out = new (camera.isOrthographicCamera ? THREE.OrthographicCamera : camera.isPerspectiveCamera ? THREE.PerspectiveCamera : THREE.Camera)() as THREE.Camera & Record<string, any>, same = size.equals(this.size);
    out.matrixAutoUpdate = false;
    for (const m of [out.matrix, out.matrixWorld]) m.fromArray(this.places[1]);
    out.matrixWorldInverse.copy(out.matrixWorld).invert();
    LENS.forEach((m, i) => { if (same) out[m].fromArray(this.lenses[i]); else out[m].copy(camera[m]); });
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

  /** So many things are to be seen. */
  get count(): number { return this.materials.reduce<number>((n, m) => m ? n + 1 : n, 0); }

  /** The skies that the game moves along with a camera that stands there: seen from inside, with the camera in the middle. */
  skies(eye: THREE.Vector3): THREE.Object3D[] {
    return this.shown.filter((o, i) => {
      if ((this.materials[i] as THREE.Material | undefined)?.side !== THREE.BackSide || !(o as THREE.Mesh).geometry?.attributes.position) return false;
      o.updateWorldMatrix(true, false);
      return new THREE.Vector3().setFromMatrixPosition(o.matrixWorld).distanceTo(eye) < 0.02 * sphereOf((o as THREE.Mesh).geometry).radius * o.matrixWorld.getMaxScaleOnAxis();
    });
  }

  /** All that the game's own shaders in it read. */
  *inputs(): Generator<Input> {
    for (const m of new Set(this.materials.flat() as (THREE.ShaderMaterial | undefined)[])) if (m) {
      yield* inputsOf(m);
      for (const u of Object.values(m.uniforms ?? {})) if (u) yield u;
    }
  }

  /** The one surface in it, if there is no more than that, and it is simple enough to be a page. */
  get only(): THREE.Mesh | undefined {
    if (this.shown.length > 4) return;
    const all = this.shown.filter(o => (o as THREE.Mesh).isMesh) as THREE.Mesh[];
    // A shader can make its corners from their numbers alone.
    return all.length === 1 && (all[0].geometry.attributes.position?.count ?? all[0].geometry.drawRange.count) <= 64 ? all[0] : undefined;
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

  /** An edit has put an object from one place to another: it has in this picture too. */
  move(o: THREE.Object3D, from: number[], to: number[]) {
    const i = this.shown.indexOf(o), { poses } = this, k = i * 10;
    if (i < 0) return;
    // The game may have had it elsewhere for this draw. It is as far from there then.
    if (from.every((v, j) => poses[k + j] === v)) { for (const [j, v] of to.entries()) poses[k + j] = v; return; }
    for (let j = 0; j < 3; j++) poses[k + j] += to[j] - from[j];
    const turn = (v: number[], j: number) => new THREE.Quaternion(v[j], v[j + 1], v[j + 2], v[j + 3]);
    turn(to, 3).multiply(turn(from, 3).invert()).multiply(turn(poses, k + 3)).toArray(poses, k + 3);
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

/** The textures of a render target. Older versions of three.js have one there, or a list under the same name. */
export const texturesOf = (target: THREE.RenderTarget): THREE.Texture[] => target.textures ?? [target.texture].flat();

/** Brings a camera's place in the world up to date as three.js does before it draws. One that the game has put somewhere
 *  by its world matrix alone, such as an eye of a stereo pair or the far side of a portal, stays there. */
function settle(camera: THREE.Camera) {
  const line: THREE.Object3D[] = [];
  for (let o: THREE.Object3D | null = camera; o; o = o.parent) line.unshift(o);
  let moved = false;
  for (const o of line) {
    if (o.matrixAutoUpdate) o.updateMatrix();
    // It stays marked: three.js still has to do the same for everything else in there.
    if (!(moved ||= o.matrixWorldNeedsUpdate) || o.matrixWorldAutoUpdate === false) continue;
    if (o.parent) o.matrixWorld.multiplyMatrices(o.parent.matrixWorld, o.matrix); else o.matrixWorld.copy(o.matrix);
  }
  camera.matrixWorldInverse.copy(camera.matrixWorld).invert();
}

const PLAIN = new THREE.Matrix4();
/** A camera that projects nothing. Steps of post-processing and displays on the screen are drawn with one. */
export const isBare = (c: THREE.Camera): boolean => !(c as THREE.PerspectiveCamera).isPerspectiveCamera && !(c as THREE.OrthographicCamera).isOrthographicCamera && c.projectionMatrix.equals(PLAIN);

/** Whether a shader puts a surface somewhere by itself, whatever its object's place is. */
export const placesItself = (m: any): boolean => !!m?.vertexNode || !!m?.isShaderMaterial && !/\bmodel(View)?Matrix\b|<project_vertex>/.test(m.vertexShader);

/** Whether a surface covers all of a camera's picture: a page to show something on, and not a thing in the world. */
export function fills(mesh: THREE.Mesh, camera: THREE.Camera): boolean {
  const { position } = mesh.geometry.attributes;
  if (!position) return placesItself(mesh.material);
  const { min, max } = new THREE.Box3().setFromBufferAttribute(position as THREE.BufferAttribute), seen = new THREE.Box2();
  // Such a shader makes a page of a surface of 1 by 1 or more. A smaller one is a bar or a cross on the screen.
  if (isBare(camera) && placesItself(mesh.material) && max.x - min.x > 0.99 && max.y - min.y > 0.99) return true;
  for (let i = 0; i < 8; i++) {
    const p = new THREE.Vector3(i & 1 ? max.x : min.x, i & 2 ? max.y : min.y, i & 4 ? max.z : min.z).applyMatrix4(mesh.matrixWorld).project(camera);
    seen.expandByPoint(new THREE.Vector2(p.x, p.y));
  }
  return seen.min.x < -0.99 && seen.min.y < -0.99 && seen.max.x > 0.99 && seen.max.y > 0.99;
}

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
  private readonly material: THREE.Material & Record<string, any>;
  private known?: boolean | "renderer";
  private readonly held: { on: any; name: string; value: any; copy?: any }[] = [];

  constructor(mesh: THREE.Mesh) {
    const material = (Array.isArray(mesh.material) ? mesh.material[0] : mesh.material) as THREE.Material & Record<string, any>;
    this.solid = !material.transparent && !material.alphaTest && !material.alphaHash && material.colorWrite && (material.blending === THREE.NormalBlending || material.blending === THREE.NoBlending);
    this.material = material;
    for (const node of inputsOf(material)) this.hold(node, "value");
    for (const u of Object.values(material.uniforms ?? {})) if (u) this.hold(u, "value");
    for (const name of Object.keys(material)) if (name === "opacity" || material[name]?.isTexture || material[name]?.isColor) this.hold(material, name);
  }

  /** Whether its shader turns colours into those of a screen, or leaves that to the renderer. Read only when somebody asks,
   *  not in every frame of the game. */
  get turns(): boolean | "renderer" {
    const { material } = this;
    return this.known ??= !material.isShaderMaterial || /<(encodings|colorspace)_fragment>|linearToOutputTexel/.test(material.fragmentShader) ? "renderer" : turnsBy(material as never);
  }

  private hold(on: any, name: string) {
    // The numbers in a buffer are the game's to write, and may be many.
    const value = on[name], whole = value?.isTexture || value?.isBufferAttribute || value?.isInterleavedBufferAttribute;
    if (value?.isTexture) this.reads.push(value);
    else if (value && typeof value === "object" && !(value.clone && value.copy)) return;
    this.held.push({ on, name, value, copy: whole ? undefined : value?.clone?.() });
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
    const { free } = this, last = this.picture(), all = [...this.older().flatMap(o => o.draws), ...last], canvas: View[] = [];
    const plain = ({ renderer, state, target }: Shot): boolean => {
      // Nobody can say what the steps of a WebGPURenderer do.
      if (state.converts || target && !isGL(renderer)) return false;
      if (!state.target) return true;
      // The steps that it goes through on its way to the canvas. All of them, when none shows it: a mirror in the world.
      const from: THREE.RenderTarget[] = [state.target], way = new Set<Draw>(), pages = all.filter(d => d.page && d.renderer === renderer);
      for (const t of from) for (const d of pages) if (!way.has(d) && texturesOf(t).some(x => d.page!.reads.includes(x))) { way.add(d); if (d.state.target) from.push(d.state.target); }
      const steps = [...way].some(d => !d.state.target) ? [...way] : pages;
      return !(steps.length ? steps.some(d => d.page!.turns === true || d.page!.turns && d.state.converts) : converts(renderer));
    };
    const view = (shot: Shot, area?: THREE.Vector4): View => {
      const { renderer, scene, eye, cast, target } = shot;
      const camera = eye.still(sizeOf(renderer));
      if (free?.is(eye) && camera !== eye.camera) free.place(camera);
      return { renderer, scene, camera, own: eye, area, target, cast, hidden: [], ...(plain(shot) ? { plain: true } : {}) };
    };
    // A flat scene in a picture with a deep one is a display on top, whichever of the two its passes draw first.
    const order = ({ shots }: Draw) => {
      const flat = (s: Shot) => !!s.eye.camera.isOrthographicCamera && shots.some(o => o.scene !== s.scene && !o.eye.camera.isOrthographicCamera);
      return [...shots.filter(s => !flat(s)), ...shots.filter(flat)];
    };
    // A page that the game draws by itself shows the scenes in its textures, or in those that made them.
    const behind = (page: Page, seen = new Set<Draw>()): Shot[] => all.filter(({ state: { target } }) => target && [...texturesOf(target), target.depthTexture].some(t => t && page.reads.includes(t)))
      .filter(d => !seen.has(d) && seen.add(d)).flatMap(d => d.page ? behind(d.page, seen) : order(d));
    for (const d of last) if (!d.state.target) {
      if (d.wipes) for (const v of canvas) if (v.renderer === d.renderer) v.hidden!.push(d.wipes);
      const { area } = d.state;
      const shown = d.page ? behind(d.page) : [];
      canvas.push(...(shown.length ? shown : order(d)).map(s => view(s, area)));
    }
    // A game that shows none may show the textures in a way of its own.
    const whole = canvas.length ? undefined : new THREE.Vector4(0, 0, 1, 1);
    return [...all.filter(d => d.state.target).flatMap(order).map(s => view(s, whole)), ...canvas];
  }

  /** The one that takes up most of the screen. Of several, the world is deep and has the most in it: the others are a sky
   *  behind it or a display on top. */
  get view(): View | undefined {
    const worth = (v: View) => [v.area ? v.area.z * v.area.w : 0, (v.camera as THREE.PerspectiveCamera).isPerspectiveCamera ? 1 : 0, v.cast?.count ?? 0];
    return this.views().map(v => ({ v, by: worth(v) })).reduce<{ v: View; by: number[] } | undefined>((a, b) => {
      const at = a ? a.by.findIndex((n, i) => n !== b.by[i]) : 0;
      return a && (at < 0 || a.by[at] > b.by[at]) ? a : b;
    }, undefined)?.v;
  }

  /** The camera of the player who looks around in the paused game, if they do. */
  free?: FreeCamera;
  /** Lets the player look around from where one of the game's cameras stood. */
  look(from = this.view?.own): FreeCamera | undefined {
    const { camera } = from ?? {} as Partial<Stood>;
    if (!this.free && camera && ((camera as THREE.PerspectiveCamera).isPerspectiveCamera || (camera as THREE.OrthographicCamera).isOrthographicCamera)) this.free = new FreeCamera(from!);
    return this.free;
  }
  /** Textures that go on from what they had show the world from the new place too. */
  looked() { const by = this.free ?? this.turned?.by; this.turned = by && { by, left: COMES }; }
  /** The camera that the player has moved, and for how many pictures that still counts. */
  private turned?: { by: FreeCamera; left: number };

  private recycle(draws: Draw[] = []) { for (const d of draws) for (const c of d.casts) { c.drop(); this.spare.push(c); } }

  /** The draws of the frame that is over become the ones to repeat. */
  newFrame() {
    frames.count++;
    this.touched.clear();
    this.turned = undefined;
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
    // After a frame with very many draws, no more than the next one needs.
    this.spare.length = Math.min(this.spare.length, this.last.reduce((n, d) => n + d.casts.length, 0));
  }

  redraw() {
    // What was drawn only once, such as a picture for the inventory, is not drawn again: its scene may be empty by now.
    const older = this.older().filter(o => o.times > 1).flatMap(o => o.draws), draws = [...older, ...this.picture()], held = this.held(draws, older.length);
    let failed: { error: unknown } | undefined;
    for (const draw of draws) {
      if (held.has(draw.state.target!)) continue;
      if (!draw.clears) this.draws++;
      try { this.repeat(draw); } catch (error) { failed ??= { error }; }
    }
    for (const [scene, left] of this.touched) if (left > 1) this.touched.set(scene, left - 1); else this.touched.delete(scene);
    if (this.turned && !--this.turned.left) this.turned = undefined;
    if (failed) throw failed.error;
  }

  /** Scenes with something in them that an edit has changed, and for how many pictures that counts. */
  private readonly touched = new Map<THREE.Object3D, number>();
  touch(scene: THREE.Object3D) { this.touched.set(scene, COMES); }

  /** Textures that go on from what they had: tracks in the snow, water, the trail behind a sword. One more draw would take
   *  them one step on, and the game has not taken it. They stay as they are, unless an edit has to come through. `older`:
   *  how many of the draws are from earlier pictures. */
  private held(draws: Draw[], older: number): Set<THREE.RenderTarget> {
    const held = new Set<THREE.RenderTarget>(), begun = new Set<THREE.RenderTarget>(), read = new Set<THREE.Texture>(), before = new Set<THREE.Texture>(), { touched } = this;
    const from = (d: Draw) => d.page?.reads ?? d.reads ?? [];
    // Two textures that take turns: what one had goes into the other, and comes back from there.
    const returns = (target: THREE.RenderTarget) => {
      const met = new Set(draws.filter(d => d.state.target === target).flatMap(from));
      for (const t of met) for (const d of draws) if (d.state.target && texturesOf(d.state.target).includes(t)) for (const r of from(d)) met.add(r);
      return texturesOf(target).some(t => met.has(t));
    };
    for (const [i, d] of draws.entries()) {
      const { state: { target }, covers } = d;
      if (target && !begun.has(target)) {
        begun.add(target);
        if (!covers || texturesOf(target).some(t => read.has(t)) || texturesOf(target).some(t => before.has(t)) && returns(target)) held.add(target);
      }
      for (const t of from(d)) (i < older ? before : read).add(t);
    }
    if (!held.size || !touched.size && !this.turned) return held;
    const comes = (s: Shot) => touched.has(s.scene) || !!this.turned?.by.is(s.eye);
    const reached = new Set<THREE.Texture>();
    for (let count = -1; count < reached.size;) {
      count = reached.size;
      for (const d of draws) {
        const { state: { target }, shots } = d;
        if (target && (shots.some(comes) || from(d).some(t => reached.has(t)))) for (const t of texturesOf(target)) reached.add(t);
      }
    }
    return new Set([...held].filter(target => !texturesOf(target).some(t => reached.has(t))));
  }

  /** An edit has put an object somewhere else, by `f`: the pictures that are repeated show it there, and a click finds it. */
  moves(object: THREE.Object3D, f: () => void) {
    const from: number[] = [], to: number[] = [];
    poseOf(object, from, 0); f(); poseOf(object, to, 0);
    if (from.every((v, i) => v === to[i])) return;
    for (const d of new Set([...this.now, ...this.last, ...[...this.into.values()].flatMap(o => o.draws)])) for (const c of d.casts) c.move(object, from, to);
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
      const { free } = this;
      if (free) for (const eye of eyes) if (free.is(eye)) back.push(free.put(casts.flatMap(c => c.skies(new THREE.Vector3().setFromMatrixPosition(eye.camera.matrixWorld)))));
      if (page) back.push(page.put());
      state.put();
      if (free) back.push(free.tell(casts.flatMap(c => [...c.inputs()])));
      this.onRedraw();
      call();
    } finally {
      this.replaying = false;
      this.depth--;
      try { this.onDrawn(); } finally { for (const undo of back.reverse()) undo(); }
    }
  }

  install() {
    const stage = this;
    if (THREE.WebGPURenderer) this.watch(THREE.WebGPURenderer.prototype);
    // This one makes its functions anew for every renderer, and tells of itself when it is there.
    const bus = (globalThis as any).__THREE_DEVTOOLS__ as EventTarget | undefined;
    bus?.addEventListener("observe", e => { const { detail } = e as CustomEvent; if (detail && isGL(detail) && !tooOld()) this.watch(detail); });
    for (const kind of [THREE.UniformNode, THREE.TextureNode] as unknown as ({ prototype: any } | undefined)[]) if (kind) {
      const { prototype } = kind, { generate } = prototype;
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
      pipeline.render = function (this: { renderer: Renderer; _quadMesh?: THREE.Mesh }) {
        const call = () => draw.call(this);
        if (stage.depth) return call();
        const out = stage.record(this.renderer, call), material = this._quadMesh?.material as THREE.Material | undefined;
        // Only now, when its shader is written, all of them are known.
        if (material) stage.open!.reads = [...inputsOf(material)].map(n => n.value).filter(v => v?.isTexture);
        return out;
      };
    }
  }

  /** Watches a renderer, or all of a class. */
  private watch(proto: any) {
    const stage = this, { render, clear, setAnimationLoop } = proto;
    throughRender(proto);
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
        stage.beside(() => stage.shoot(this, root, camera));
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
    if (ready) this.beside(ready);
    this.depth++;
    try { return call(); } finally { this.depth--; this.onDrawn(); }
  }

  private readonly told = new Set<string>();
  /** Does the tool's part of a draw. A fault in it must not keep the game from being drawn. */
  private beside(run: () => void) {
    try { run(); } catch (e) {
      const text = String((e as Error)?.stack ?? e);
      if (!this.told.has(text)) { this.told.add(text); console.error("Live edit:", e); }
    }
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
    settle(camera);
    const eye = new Eye(camera, size, pass);
    if (!draw.eyes.some(e => e.camera === camera)) draw.eyes.push(eye);
    const { state } = draw, only = pass ? undefined : (root as THREE.Mesh).isMesh ? root as THREE.Mesh : (camera as THREE.PerspectiveCamera).isPerspectiveCamera ? undefined : cast.only;
    if (only) only.updateWorldMatrix(true, false);
    if (only && (only === root || fills(only, camera))) {
      const { solid } = draw.page = new Page(only), clears = !!renderer.autoClear && renderer.autoClearColor !== false;
      draw.covers = solid || state.clears && (clears || root !== only);
      draw.wipes = state.target || !draw.covers ? undefined : clears ? state.wiped : state.area;
    }
    if (!(root as THREE.Scene).isScene) return;
    // The steps of post-processing draw into textures of their own. The one that counts is where the last one draws to.
    draw.shots.push({ renderer, state, scene: root as THREE.Scene, eye, cast, target: (pass && state.target || renderer.getRenderTarget()) ?? undefined });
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
