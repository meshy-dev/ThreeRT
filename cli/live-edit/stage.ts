// Watches what the game draws, so that a paused game can be drawn again and again without running its code.
import * as THREE from "three/webgpu";
import type { Clock } from "./clock.ts";

type Renderer = THREE.WebGPURenderer & Record<string, any>;
interface Draw { redo(): void; view?: View }
export interface View { renderer: Renderer; scene: THREE.Scene; camera: THREE.Camera }

export class Stage {
  /** The scene and camera on screen. */
  view?: View;
  readonly renderers = new Set<Renderer>();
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

  /** The draws of the frame that is over become the ones to repeat. */
  newFrame() { if (this.now.length) { this.last = this.now; this.now = []; } }

  redraw() {
    this.replaying = true;
    try { for (const draw of this.now.length ? this.now : this.last) draw.redo(); }
    finally { this.replaying = false; }
  }

  install() {
    const stage = this, proto = THREE.WebGPURenderer.prototype as any;
    const { render, setAnimationLoop } = proto;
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
      const view = scene?.isScene ? { renderer: this, scene, camera } : undefined;
      if (stage.depth === 1 && stage.open && !stage.open.view && view) stage.open.view = stage.view = view;
      const target = this.getRenderTarget(), { autoClear } = this;
      return stage.record(() => render.call(this, scene, camera), () => {
        const was = [this.getRenderTarget(), this.autoClear] as const;
        this.setRenderTarget(target); this.autoClear = autoClear;
        render.call(this, scene, camera);
        this.setRenderTarget(was[0]); this.autoClear = was[1];
      }, view);
    };
    // Post-processing draws a full-screen picture whose passes draw the scene.
    const pipeline = (THREE as any).RenderPipeline?.prototype;
    if (pipeline?.render) {
      const draw = pipeline.render;
      pipeline.render = function (this: object) { return stage.record(() => draw.call(this), () => draw.call(this)); };
    }
  }

  private record<T>(run: () => T, redo: () => void, view?: View): T {
    if (this.depth === 0) this.draws++;
    if (this.depth === 0 && !this.replaying) {
      this.now.push(this.open = { redo, view });
      if (view) this.view = view;
      // A game that draws without a loop never starts a new frame.
      if (this.now.length > 64) this.now.splice(0, 32);
    }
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
