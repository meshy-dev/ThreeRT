// Watches what the game draws, so that a paused game can be drawn again and again without running its code.
import * as THREE from "three/webgpu";
import type { Clock } from "./clock.ts";

type Renderer = THREE.WebGPURenderer & Record<string, any>;
interface Draw { redo(): void; view?: View; /** A post-processing pipeline, whose passes draw the scene. */ pipeline?: boolean; /** Only clears. */ clears?: boolean }
export interface View { renderer: Renderer; scene: THREE.Scene; camera: THREE.Camera; /** Where on the canvas, as shares of its size. Missing: into a texture. */ area?: THREE.Vector4 }

const FLAGS = ["autoClear", "autoClearColor", "autoClearDepth", "autoClearStencil"] as const;

/** Objects that are switched off. What lies below them is not looked at. */
function hiddenIn(scene: THREE.Object3D): Set<THREE.Object3D> {
  const out = new Set<THREE.Object3D>();
  (function walk(o: THREE.Object3D) { if (!o.visible) out.add(o); else for (const c of o.children) walk(c); })(scene);
  return out;
}

export class Stage {
  readonly renderers = new Set<Renderer>();
  /** Runs before the game draws a scene for the first time in a frame, and before every other draw of its own. */
  onDraw: (scene: THREE.Scene) => void = () => {};
  private readonly clock: Clock;
  private now: Draw[] = [];
  private last: Draw[] = [];
  private depth = 0;
  private open?: Draw;
  private replaying = false;
  /** How many times something was drawn. */
  draws = 0;
  private readonly gates = new WeakMap<object, unknown>();

  constructor(clock: Clock) { this.clock = clock; }

  /** The scenes on screen, in the order they were drawn. A game may also draw into a texture and show only that. */
  views(): Required<View>[] {
    const all = (this.now.length ? this.now : this.last).flatMap(d => d.view ?? []), shown = all.filter(v => v.area);
    return shown.length ? shown as Required<View>[] : all.map(v => ({ ...v, area: new THREE.Vector4(0, 0, 1, 1) }));
  }

  /** The one that takes up most of the screen. */
  get view(): View | undefined {
    const size = (v: View) => v.area!.z * v.area!.w;
    return this.views().reduce<View | undefined>((a, b) => a && size(a) >= size(b) ? a : b, undefined);
  }

  /** The draws of the frame that is over become the ones to repeat. */
  newFrame() { if (this.now.length) { this.last = this.now; this.now = []; } }

  redraw() {
    this.replaying = true;
    this.depth++;
    try {
      for (const draw of this.now.length ? this.now : this.last) { if (!draw.clears) this.draws++; draw.redo(); }
    } finally { this.replaying = false; this.depth--; }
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
    proto.render = function (this: Renderer, scene: THREE.Scene, camera: THREE.Camera) {
      stage.meet(this);
      const first = stage.depth === 1 && !stage.replaying && !!stage.open?.pipeline && !stage.open.view, view = scene?.isScene ? stage.viewOf(this, scene, camera, first) : undefined;
      if (view && (stage.depth === 0 || first)) stage.onDraw(scene);
      if (first && view) stage.open!.view = view;
      return stage.record(() => render.call(this, scene, camera), stage.depth ? undefined : stage.again(this, scene, () => render.call(this, scene, camera)), { view });
    };
    // Clearing between two draws is part of the picture, but shows nothing by itself.
    proto.clear = function (this: Renderer, ...what: boolean[]) {
      if (stage.depth === 0) stage.keep({ redo: stage.again(this, undefined, () => clear.apply(this, what)), clears: true });
      return clear.apply(this, what);
    };
    // Post-processing draws a full-screen picture whose passes draw the scene.
    const pipeline = (THREE as any).RenderPipeline?.prototype;
    if (pipeline?.render) {
      const draw = pipeline.render;
      pipeline.render = function (this: { renderer?: Renderer }) {
        return stage.record(() => draw.call(this), this.renderer && !stage.depth ? stage.again(this.renderer, undefined, () => draw.call(this)) : () => draw.call(this), { pipeline: true });
      };
    }
  }

  private viewOf(renderer: Renderer, scene: THREE.Scene, camera: THREE.Camera, inPipeline: boolean): View {
    if (!inPipeline && renderer.getRenderTarget()) return { renderer, scene, camera };
    const { x, y } = renderer.getSize(new THREE.Vector2()), p = renderer.getViewport(new THREE.Vector4());
    return { renderer, scene, camera, area: new THREE.Vector4(p.x / x, p.y / y, p.z / x, p.w / y) };
  }

  /** Repeats a call with the renderer, and the scene's switches, as they are now. */
  private again(renderer: Renderer, scene: THREE.Scene | undefined, call: () => void): () => void {
    const state = () => {
      const target = renderer.getRenderTarget(), face = renderer.getActiveCubeFace(), mip = renderer.getActiveMipmapLevel(), flags = FLAGS.map(f => renderer[f]);
      const port = renderer.getViewport(new THREE.Vector4()), cut = renderer.getScissor(new THREE.Vector4()), cuts = renderer.getScissorTest();
      const { overrideMaterial, background } = scene ?? {}, was = renderer.getSize(new THREE.Vector2());
      return () => {
        // The window may have another size by now.
        const { x, y } = renderer.getSize(new THREE.Vector2()).divide(was);
        renderer.setRenderTarget(target, face, mip);
        FLAGS.forEach((f, i) => { renderer[f] = flags[i]; });
        renderer.setViewport(port.x * x, port.y * y, port.z * x, port.w * y);
        renderer.setScissor(cut.x * x, cut.y * y, cut.z * x, cut.w * y);
        renderer.setScissorTest(cuts);
        if (scene) { scene.overrideMaterial = overrideMaterial!; scene.background = background!; }
      };
    };
    const then = state();
    // Games switch objects on and off between their draws. With one draw a frame there is nothing to compare.
    const hidden = scene?.isScene && (renderer.getRenderTarget() || this.now.length || this.last.length > 1) ? hiddenIn(scene) : undefined;
    return () => {
      const now = state(), flipped: THREE.Object3D[] = [];
      if (hidden) (function walk(o: THREE.Object3D) {
        if (o.visible === hidden.has(o)) { o.visible = !o.visible; flipped.push(o); }
        if (o.visible) for (const c of o.children) walk(c);
      })(scene!);
      then();
      try { call(); } finally {
        now();
        for (const o of flipped) o.visible = !o.visible;
      }
    };
  }

  private keep(draw: Draw) {
    this.now.push(draw);
    // A game that draws without a loop never starts a new frame.
    if (this.now.length > 64) this.now.splice(0, 32);
  }

  private record<T>(run: () => T, redo: (() => void) | undefined, more: Partial<Draw>): T {
    if (this.depth === 0) this.draws++;
    if (this.depth === 0 && redo) this.keep(this.open = { redo, ...more });
    this.depth++;
    try { return run(); } finally { this.depth--; }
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
