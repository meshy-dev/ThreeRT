// Watches what the game draws, so that a paused game can be drawn again and again without running its code.
import * as THREE from "three/webgpu";
import type { Clock } from "./clock.ts";

type Renderer = THREE.WebGPURenderer & Record<string, any>;
/** A call that drew something, with all that has to be put back before it is repeated. */
interface Draw {
  renderer: Renderer; call(): void; state: RendererState; casts: Cast[]; eyes: Eye[];
  /** The scenes it draws. A post-processing picture can have several, each drawn by one of its passes. */
  shots: Shot[];
  /** Only clears. */
  clears?: boolean;
}
/** One scene in one picture. */
interface Shot { renderer: Renderer; scene: THREE.Scene; eye: Eye; cast: Cast; area?: THREE.Vector4; target?: THREE.RenderTarget }
export interface View {
  renderer: Renderer; scene: THREE.Scene; /** As it stood then, on its own. */ camera: THREE.Camera;
  /** Where on the canvas, as shares of its size. Missing: into a texture. */
  area?: THREE.Vector4;
  target?: THREE.RenderTarget;
  /** What was switched on in that picture, and the materials in it. Missing: as they are now. */
  cast?: Pick<Cast, "put">;
}

const FLAGS = ["autoClear", "autoClearColor", "autoClearDepth", "autoClearStencil", "toneMapping", "toneMappingExposure", "outputColorSpace", "opaque", "transparent"] as const;
const SETTING = ["overrideMaterial", "background", "environment", "fog", "backgroundNode", "environmentNode", "fogNode"] as const;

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
  }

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
  }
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

/** The objects of a scene at one moment. Games switch them on and off between their draws, and put stand-in materials
 *  on them, such as black for everything that does not glow. */
class Cast {
  root!: THREE.Object3D;
  /** What is to be seen, or has parts that are, and the material of each. */
  private readonly shown: THREE.Object3D[] = [];
  private readonly materials: unknown[] = [];
  /** What is switched off. What lies below it is not looked at. */
  private readonly hidden: THREE.Object3D[] = [];

  /** This runs on every frame of the running game. */
  take(root: THREE.Object3D): this {
    this.root = root;
    const { shown, materials, hidden } = this;
    let n = 0, m = 0;
    (function walk(o: THREE.Object3D) {
      if (!o.visible) { hidden[m++] = o; return; }
      shown[n] = o;
      materials[n++] = (o as THREE.Mesh).material;
      const { children } = o;
      for (let i = 0; i < children.length; i++) walk(children[i]);
    })(root);
    shown.length = materials.length = n;
    hidden.length = m;
    return this;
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

  /** The scenes of the last picture, in the order they were drawn. Those without an area went into a texture. A game
   *  that shows none may show the textures in a way of its own. */
  views(): View[] {
    const last = this.picture().flatMap(({ shots }) => {
      // A flat scene in a picture with a deep one is a display on top, whichever of the two its passes draw first.
      const flat = (s: Shot) => !!s.eye.camera.isOrthographicCamera && shots.some(o => o.scene !== s.scene && !o.eye.camera.isOrthographicCamera);
      return [...shots.filter(s => !flat(s)), ...shots.filter(flat)];
    });
    const whole = last.some(s => s.area) ? undefined : new THREE.Vector4(0, 0, 1, 1);
    return [...this.older().flatMap(o => o.draws.flatMap(d => d.shots)), ...last].map(({ renderer, scene, eye, cast, area, target }) =>
      ({ renderer, scene, camera: eye.still(sizeOf(renderer)), area: area ?? whole, target, cast }));
  }

  /** The one that takes up most of the screen. */
  get view(): View | undefined {
    const size = (v: View) => v.area ? v.area.z * v.area.w : 0;
    return this.views().reduce<View | undefined>((a, b) => a && size(a) >= size(b) ? a : b, undefined);
  }

  /** The draws of the frame that is over become the ones to repeat. */
  newFrame() {
    frames.count++;
    if (!this.now.length) return;
    const { into, spare } = this, at = this.clock.now(), fresh = new Set<THREE.RenderTarget>();
    for (const d of this.last) if (!d.state.target && spare.length < 8) spare.push(...d.casts);
    this.last = this.now;
    this.now = [];
    for (const d of this.last) {
      const { target } = d.state;
      if (!target) continue;
      if (!fresh.has(target)) {
        fresh.add(target);
        const times = (into.get(target)?.times ?? 0) + 1;
        into.delete(target);
        into.set(target, { draws: [], at, times });
      }
      into.get(target)!.draws.push(d);
    }
    for (const [target, o] of into) if (at - o.at > LASTS || into.size > 16) into.delete(target);
  }

  redraw() {
    // What was drawn only once, such as a picture for the inventory, is not drawn again: its scene may be empty by now.
    const older = this.older().filter(o => o.times > 1).flatMap(o => o.draws);
    let failed: { error: unknown } | undefined;
    for (const draw of [...older, ...this.picture()]) {
      if (!draw.clears) this.draws++;
      try { this.repeat(draw); } catch (error) { failed ??= { error }; }
    }
    if (failed) throw failed.error;
  }

  /** Repeats a draw with the renderer, the cameras and the objects as they were then, and leaves them as they are now. */
  private repeat({ renderer, call, state, casts, eyes }: Draw) {
    const back: (() => void)[] = [];
    this.replaying = true;
    this.depth++;
    try {
      const size = sizeOf(renderer), now = new RendererState(renderer, state.scene);
      back.push(() => now.put());
      for (const eye of eyes) { const is = new Eye(eye.camera, size); back.push(() => is.put(size)); eye.put(size); }
      for (const cast of casts) back.push(cast.put());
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
      if (!stage.depth) stage.keep(this, call).clears = true;
      return call();
    };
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
    const draw: Draw = { renderer, call, state: new RendererState(renderer, scene), casts: [], eyes: [], shots: [] };
    this.now.push(draw);
    // A game that draws without a loop never starts a new frame.
    if (this.now.length > 64) this.now.splice(0, 32);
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
    // A step of post-processing fills the canvas in the end, wherever it draws to.
    const draw = this.open!, pass = this.depth > 0, target = renderer.getRenderTarget() ?? undefined, size = sizeOf(renderer);
    let cast = draw.casts.find(c => c.root === root);
    if (!cast) {
      // The step before has left the edits' own materials on.
      if (pass) this.onDrawn();
      draw.casts.push(cast = (this.spare.pop() ?? new Cast()).take(root));
    }
    camera.updateWorldMatrix(true, false);
    const eye = new Eye(camera, size, pass);
    if (!draw.eyes.some(e => e.camera === camera)) draw.eyes.push(eye);
    if (!(root as THREE.Scene).isScene) return;
    const p = renderer.getViewport(new THREE.Vector4()), area = pass || !target ? new THREE.Vector4(p.x / size.x, p.y / size.y, p.z / size.x, p.w / size.y) : undefined;
    draw.shots.push({ renderer, scene: root as THREE.Scene, eye, cast, area, target });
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
