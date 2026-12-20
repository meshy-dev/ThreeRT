// Build-time replacement for the named WebGPURenderer export in an --entry
// bundle. The normal Three.js build, the app's files and the renderer
// prototype are untouched. Only presentation sources and explicit opt-ins enter the RT pass.
import { WebGPURenderer as Base, QuadMesh, Scene, type Camera, type Object3D } from "three/webgpu";
import { type HybridCompileOptions, compileHybridView, createHybridPass, MaterialWarmup, HybridViews, renderRasterView, retainShadowSources } from "@threert/three/hybrid";
import { lightingOptions, prewarm } from "./lighting.ts";
import { bindWindow, unbindWindow, sys } from "./platform.ts";
import { CoverageTimeline } from "./timeline.ts";
import { createExposureMeter, createMotionResolve } from "@threert/three/hybrid";
export * from "three/webgpu";

let timeline: CoverageTimeline | undefined;

export class WebGPURenderer extends Base {
  readonly createExposureMeter = createExposureMeter;
  readonly createMotionResolve = createMotionResolve;
  // Expose the user's mode before the first draw, including after a live
  // switch. getHybridStats() reports what the last draw actually used.
  get rayTracingEnabled() {
    return !this.released && sys.mode !== "raster" && sys.mode !== "maps";
  }
  private readonly views = new HybridViews();
  private pass?: ReturnType<typeof createHybridPass>;
  private quality?: number;
  private raySampling?: string;
  private reflectionMode?: string;
  private readonly warmup = prewarm ? new MaterialWarmup() : undefined;
  private drawing = false;
  private released = false;
  private releaseSources?: () => void;
  private auxScenes?: WeakSet<Scene>;
  private skipped = false;
  private analyzing: "off" | "report" | "coverage" = "off";
  private reasons = new Set<string | null>();

  constructor(parameters: ConstructorParameters<typeof Base>[0] = {}) {
    if (parameters.forceWebGL) throw new Error("The native entry requires WebGPURenderer with WebGPU");
    super({ ...parameters, canvas: bindWindow(parameters.canvas) });
    sys.profileRenderer?.(this);
  }

  private indirectDiffuseVisible = true;
  setIndirectDiffuseVisible(visible: boolean) {
    this.indirectDiffuseVisible = visible;
    this.pass?.setIndirectDiffuseVisible(visible);
  }

  private indirectSpecularVisible = true;
  setIndirectSpecularVisible(visible: boolean) {
    this.indirectSpecularVisible = visible;
    this.pass?.setIndirectSpecularVisible(visible);
  }

  getHybridStats() {
    return this.pass && !this.released && !this.skipped ? { ...this.pass.stats } : null;
  }

  private changed() {
    return this.quality !== sys.balanced || this.raySampling !== sys.raySampling || this.reflectionMode !== sys.reflectionMode;
  }

  private ensurePass() {
    this.releaseSources ??= retainShadowSources(this);
    const changed = this.changed();
    if (!this.pass || changed) {
      this.pass?.dispose();
      this.quality = sys.balanced;
      this.raySampling = sys.raySampling;
      this.reflectionMode = sys.reflectionMode;
      this.pass = createHybridPass(this, { ...lightingOptions(), backgroundCompile: !!sys.backgroundCompile });
      this.pass.setIndirectDiffuseVisible(this.indirectDiffuseVisible);
      this.pass.setIndirectSpecularVisible(this.indirectSpecularVisible);
      this.analyzing = "off";
    }
    return this.pass;
  }

  override compileAsync(scene: Object3D, camera: Camera, ...options: HybridCompileOptions) {
    const args: Parameters<Base["compileAsync"]> = [scene,camera,...options];
    return compileHybridView(this,args,()=>super.compileAsync(...args),()=>{
      if (this.drawing || this.released || sys.mode === "raster" || sys.mode === "maps") return;
      // A running game may compile a partial scene before the loader adds
      // the last materials. Finish Three's compile, then use the actual view
      // for the optional RT work. Explicit prewarming still waits for both.
      if (sys.backgroundCompile && !prewarm && this.getAnimationLoop() && this.pass?.stats.rasterReason !== "pipeline-error") return;
      return this.ensurePass();
    });
  }

  override render(scene: Object3D, camera: Camera) {
    if (this.drawing || !this.initialized) return super.render(scene,camera);
    if (sys.mode === "raster" && !this.warmup) {
      this.skipped = true;
      if (!(scene instanceof Scene)) return super.render(scene, camera);
      const target = this.getRenderTarget();
      this.drawing = true;
      try {
        if (target) {
          if (target.texture?.userData?.threeRTMainView === true) {
            if (this.auxScenes?.has(scene)) {
              return renderRasterView(this, () => super.render(scene, camera), undefined, scene, camera, true);
            }
          } else {
            (this.auxScenes ??= new WeakSet()).add(scene);
          }
        }
        return super.render(scene, camera);
      } finally {
        this.drawing = false;
      }
    }
    if (scene instanceof QuadMesh) {
      this.views.present(this, scene, () => super.render(scene, camera));
      if (sys.analyze && sys.frameIndex === sys.frames - 1 && this.views.viewFailure) {
        console.warn("ThreeRT", this.views.viewFailure);
      }
      return;
    }
    if (!(scene instanceof Scene)) return super.render(scene,camera);
    return this.views.draw(this, scene, camera, main => this.drawScene(scene,camera,!main));
  }

  private drawScene(scene: Scene, camera: Camera, auxiliary: boolean) {
    if (auxiliary && !this.warmup) return super.render(scene,camera);
    this.drawing = true;
    const maps = this.shadowMap.enabled;
    try {
      const { mode } = sys;
      if (auxiliary) {
        renderRasterView(this, () => super.render(scene,camera),this.warmup,scene,camera);
      } else if (mode === "raster" || mode === "maps") {
        // The game keeps moving with tracing disabled. The old guides and
        // the reconstruction provider no longer describe the previous frame.
        this.skipped = true;
        if (mode === "maps") this.shadowMap.enabled = true;
        renderRasterView(this, () => super.render(scene, camera),this.warmup,scene,camera,true);
      } else {
        const analyze = !!sys.analyze && (sys.frameIndex ?? 0) === sys.frames - 1;
        const changed = this.changed();
        const pass = this.ensurePass();
        if (this.skipped) pass.resetHistory();
        const watch = !!sys.analyze && !!sys.analyzeAll;
        const diagnostic = analyze ? "coverage" : watch ? "report" : "off";
        if (this.analyzing !== diagnostic) {
          pass.setDiagnostics(diagnostic);
          this.analyzing = diagnostic;
        }
        pass.render(scene, camera);
        if (watch && pass.diagnostics) {
          timeline ??= new CoverageTimeline();
          timeline.add((sys.frameIndex ?? 0)+1, scene.id, camera.id, pass.diagnostics);
          if (analyze) console.log("threeRT-timeline", JSON.stringify(timeline.result()));
        }
        if (analyze) console.log("threeRT-coverage", JSON.stringify(pass.diagnostics));
        if (this.skipped || changed || sys.frameIndex === sys.frames - 1 || !this.reasons.has(pass.stats.rasterReason)) {
          this.reasons.add(pass.stats.rasterReason);
          console.log("entry", JSON.stringify(pass.stats));
        }
        this.skipped = false;
      }
    } finally {
      this.shadowMap.enabled = maps;
      this.drawing = false;
    }
  }

  override dispose() {
    this.released = true;
    this.releaseSources?.();
    this.releaseSources = undefined;
    this.auxScenes = undefined;
    this.pass?.dispose();
    this.pass = undefined;
    unbindWindow(this.domElement);
    return super.dispose();
  }
}
