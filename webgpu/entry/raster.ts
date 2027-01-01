// Optional raster reconstruction for a RenderPipeline ending in a QuadMesh.
// The application retains the scene, its TSL graph, tone mapping and HUD.
import * as T from "three/webgpu";
import { RasterOptionsState, type RasterSettings } from "./raster-options.ts";
import { modelViewMatrix, mrt, output, positionLocal, rtt, vec4 } from "three/tsl";
import type { HybridViews } from "@threert/three/hybrid";

type Host = {
  rasterCapabilities?(): number;
  rasterFrame(src: number, dst: number, depth: number, motion: number, camera: Float32Array, generate: number): void;
};
declare const __native: { gpu: Host };
type Source = NonNullable<ReturnType<HybridViews["rasterSource"]>>;

// Custom TSL position nodes may put vertices in an entirely different
// coordinate system (for example a shader-driven batch). The previous
// geometry attribute then has no relation to the current local position.
// Keep the usual model and camera history, but project the transformed
// point for both frames unless Three has deformation history of its own.
class RasterVelocity extends T.VelocityNode {
  override setup(builder: T.NodeBuilder) {
    const { object, material } = builder;
    if (!(material instanceof T.NodeMaterial && material.positionNode) ||
        object instanceof T.InstancedMesh || object instanceof T.BatchedMesh || object instanceof T.SkinnedMesh ||
        (object instanceof T.Mesh && object.morphTargetInfluences)) return super.setup(builder);
    const current = this.currentProjectionMatrix.mul(modelViewMatrix).mul(positionLocal);
    const previous = this.previousProjectionMatrix.mul(this.previousCameraViewMatrix)
      .mul(this.previousModelWorldMatrix).mul(positionLocal);
    return current.xy.div(current.w).sub(previous.xy.div(previous.w));
  }
}

// AMD FSR 3.1, Camera jitter. Bases 2 and 3, with offsets in input pixels.
// https://gpuopen.com/manuals/fsr_sdk/techniques/super-resolution-upscaler/#camera-jitter
function halton(i: number, base: number) {
  let sum = 0, unit = 1;
  for (; i > 0; i = Math.floor(i / base)) {
    unit /= base;
    sum += unit * (i % base);
  }
  return sum - .5;
}

export class RasterReconstruction {
  readonly options: RasterOptionsState;
  private generate = false;
  private scale = 0;
  private material?: T.Material;
  private sourceMaterial?: T.Material;
  private sourceVersion = -1;
  private attached?: T.Texture;
  private readonly params = new Float32Array(22);
  private readonly stable = new T.Matrix4();
  private readonly inverse = new T.Matrix4();
  private readonly size = new T.Vector2();
  private readonly velocity = new RasterVelocity();
  private readonly motion = mrt({ output, velocity: vec4(this.velocity, 0, 1) })
    .setBlendMode("velocity", new T.BlendMode(T.NormalBlending));
  private view?: Source;
  private color?: T.Node;
  private resolved?: ReturnType<typeof rtt>;
  private phase = 0;
  private reset = true;
  private active = false;
  private renderingInput = false;
  private warned = false;

  private readonly renderer: T.WebGPURenderer;
  private readonly views: HybridViews;

  constructor(renderer: T.WebGPURenderer, views: HybridViews,
              settings: RasterSettings) {
    this.renderer = renderer;
    this.views = views;
    this.options = new RasterOptionsState(settings, __native.gpu.rasterCapabilities?.() ?? 0);
  }

  ownsMotionPass() {
    return this.active && this.renderer.getMRT() === this.motion;
  }

  // PassNode, RTTNode and BloomNode all size themselves independently from
  // the drawing buffer. Their own scale is relative to the world resolution.
  // Only the HDR input graph runs in this coordinate system. In particular
  // the canvas, final depth attachment and foreground retain the output size.
  inputSize(size: T.Vector2) {
    if (!this.renderingInput) return size;
    return size.set(Math.max(1, Math.floor(size.x * this.scale)), Math.max(1, Math.floor(size.y * this.scale)));
  }

  private withInputSize<T>(run: () => T) {
    const previous = this.renderingInput;
    this.renderingInput = true;
    try {
      return run();
    } finally {
      this.renderingInput = previous;
    }
  }

  // NodeMaterial's fragmentNode path bypasses the renderer MRT. Keep its
  // complete color result (including fog and premultiplication) and supply
  // the extra location only in our own pass. Volumes with no depth writes
  // leave the underlying surface velocity intact through zero alpha.
  drawFragment(material: T.NodeMaterial, draw: () => void) {
    const setup = material.setupOutput;
    const own = Object.getOwnPropertyDescriptor(material, "setupOutput");
    const motion = this.motion;
    material.setupOutput = function(builder, node) {
      const color = setup.call(this, builder, node);
      if ("isOutputStructNode" in color || builder.renderer.getMRT() !== motion) return color;
      return mrt({ output: color, velocity: this.depthWrite ? motion.get("velocity") : vec4(0) });
    };
    try {
      draw();
    } finally {
      if (own) Object.defineProperty(material, "setupOutput", own);
      else Reflect.deleteProperty(material, "setupOutput");
    }
  }

  private applyOptions() {
    const requested = this.options.value;
    const scale = requested.upscaler === "fsr" ? requested.renderScale : 0;
    if (this.scale === scale && this.generate === requested.frameGeneration) return;
    if (scale !== this.scale || (!scale && !requested.frameGeneration)) this.dispose();
    this.scale = scale;
    this.generate = requested.frameGeneration;
    this.reset = true;
    this.warned = false;
    this.params[3] = this.params[4] = 0;
    console.info("[gpu] raster reconstruction", scale || "native", "frame generation", this.generate);
  }

  private send({ pass, camera }: Source, src?: T.Texture, dst?: T.Texture) {
    const backend = this.renderer.backend as unknown as {
      get(t: T.Texture): { texture?: { _id?: number } } | undefined;
    };
    const id = (t: T.Texture) => backend.get(t)?.texture?._id ?? 0;
    const z = id(pass.getTexture("depth")), v = id(pass.getTexture("velocity"));
    const a = src ? id(src) : 0, b = dst ? id(dst) : 0;
    if (!z || !v || (src && (!a || !b))) throw new Error("Missing raster reconstruction attachments");
    const p = this.params;
    p[0] = camera.near;
    p[1] = camera.far;
    p[2] = 2 * Math.atan(1 / camera.projectionMatrix.elements[5]);
    p[5] = Number(this.reset);
    p.set(camera.matrixWorld.elements, 6);
    __native.gpu.rasterFrame(a, b, z, v, p, Number(this.generate));
    this.reset = false;
  }

  private jitter({ pass, camera }: Source) {
    const run = pass.updateBefore;
    pass.updateBefore = frame => {
      const { x: w, y: h } = this.renderer.getDrawingBufferSize(this.size);
      // FSR uses eight phases at native size, scaled by the output / input area.
      // https://gpuopen.com/manuals/fsr_sdk/techniques/super-resolution-upscaler/#camera-jitter
      const i = 1 + this.phase++ % Math.floor(8 / (this.scale * this.scale));
      const dx = this.params[3] = halton(i, 2), dy = this.params[4] = halton(i, 3);
      this.stable.copy(camera.projectionMatrix);
      this.inverse.copy(camera.projectionMatrixInverse);
      const previous = this.velocity.projectionMatrix;
      this.velocity.setProjectionMatrix(this.stable);
      const e = camera.projectionMatrix.elements;
      e[8] -= 2 * dx / w;
      e[9] += 2 * dy / h;
      camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
      try {
        return run.call(pass, frame);
      } finally {
        camera.projectionMatrix.copy(this.stable);
        camera.projectionMatrixInverse.copy(this.inverse);
        this.velocity.setProjectionMatrix(previous);
      }
    };
    return run;
  }

  private upscale(view: Source, color: T.Node) {
    const node = rtt(color);
    const { width, height } = this.renderer.domElement;
    const dst = new T.StorageTexture(width, height);
    dst.name = "FSR raster HDR";
    dst.type = T.HalfFloatType;
    dst.format = T.RGBAFormat;
    dst.minFilter = dst.magFilter = T.LinearFilter;
    dst.generateMipmaps = false;
    const run = node.updateBefore, dispose = node.dispose;
    Object.defineProperty(node, "value", { get: () => dst, configurable: true });
    node.updateBefore = frame => {
      const updated = this.withInputSize(() => run.call(node, frame));
      const { width, height } = this.renderer.domElement;
      const image = dst.image as { width: number; height: number };
      if (width !== image.width || height !== image.height) {
        dst.setSize(width, height, 1);
        this.reset = true;
      }
      this.renderer.initTexture(dst);
      this.send(view, node.renderTarget!.texture, dst);
      return updated;
    };
    node.dispose = () => {
      dst.dispose();
      dispose.call(node);
    };
    return node;
  }

  draw(quad: T.QuadMesh, render: () => void) {
    if (this.active) return render();
    this.applyOptions();
    if (!this.scale && !this.generate) return render();
    const view = this.views.rasterSource(this.renderer, quad);
    if (!view || Array.isArray(quad.material) || (this.scale && !view.output) || (view.pass.getMRT() && view.pass.getMRT() !== this.motion)) {
      if (!this.warned) {
        console.warn("[gpu] raster reconstruction skipped", !!view, !!view?.output, !!view?.pass.getMRT());
        this.warned = true;
      }
      // A graph can become ineligible without replacing its world pass.
      // Detach our motion output before Three draws the original graph.
      if (this.view) this.dispose();
      this.reset = true;
      return render();
    }
    const { pass, output: tone } = view;
    const color = tone?.colorNode;
    const original = quad.material;
    if (pass !== this.view?.pass || view.camera !== this.view.camera || this.color !== color ||
        original !== this.sourceMaterial || original.version !== this.sourceVersion) {
      this.dispose();
      this.view = view;
      this.color = color;
      this.sourceMaterial = original;
      this.sourceVersion = original.version;
      const target = pass.renderTarget;
      const hadMotion = target.textures.some(t => t.name === "velocity");
      target.dispose();
      pass.setMRT(this.motion);
      pass.getTextureNode("velocity");
      const velocity = pass.getTexture("velocity");
      if (!target.textures.includes(velocity)) {
        velocity.image = { ...target.texture.image as object };
        target.textures.push(velocity);
      }
      if (!hadMotion) this.attached = velocity;
      if (this.scale && color) {
        this.resolved = this.upscale(view, color);
        // Keep the native quad's compiled graph untouched. Three caches
        // updateBefore nodes with each program, including the HDR RTT.
        const material = this.material = original.clone();
        const key = material.customProgramCacheKey.bind(material);
        material.customProgramCacheKey = () => key() + ":fsr:" + this.resolved!.id;
      }
    }
    this.active = true;
    const scale = pass.getResolutionScale();
    const update = pass.updateBefore;
    try {
      if (this.resolved && tone) {
        // Only the world pass is jittered. Restore the graph, camera and
        // resolution even if a custom node throws while rendering.
        // Keep the application's MSAA layout. Imported depth can be used
        // by multiple cached TSL passes whose bind-group layouts are fixed.
        // The native guide packer handles both single- and multi-sample Z.
        pass.setResolutionScale(1);
        this.jitter(view);
        tone.colorNode = this.resolved;
        quad.material = this.material!;
      }
      render();
      if (!this.resolved && this.generate) this.send(view);
    } finally {
      if (this.resolved && tone && color) {
        quad.material = original;
        tone.colorNode = color;
        pass.updateBefore = update;
        pass.setResolutionScale(scale);
      }
      this.active = false;
    }
  }

  dispose() {
    this.material?.dispose();
    this.material = this.sourceMaterial = undefined;
    this.resolved?.dispose();
    const pass = this.view?.pass;
    if (pass?.getMRT() === this.motion) {
      pass.setMRT(null);
      const target = pass.renderTarget;
      target.dispose();
      const index = this.attached ? target.textures.indexOf(this.attached) : -1;
      if (index >= 0) target.textures.splice(index, 1);
    }
    this.attached = undefined;
    this.resolved = undefined;
    this.view = undefined;
    this.color = undefined;
    this.reset = true;
    this.phase = 0;
  }
}
