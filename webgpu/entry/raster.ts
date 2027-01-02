// The host's upscaler and frame generation for a game that is drawn without rays. The game keeps its scene, its TSL graph,
// its tone mapping and its HUD. What is enlarged is the HDR picture before the tone mapping of its RenderPipeline.
import * as T from "three/webgpu";
import { modelViewMatrix, mrt, output, positionLocal, rtt, vec4 } from "three/tsl";
import { displayBias, displayPeriod, subpixel, ViewInput, type HybridViews } from "@threert/three/hybrid";
import { GENERATION, RasterOptionsState, UPSCALING, type RasterSettings } from "./raster-options.ts";

type Host = {
  rasterCapabilities?(): number;
  rasterFrame?(src: number, dst: number, depth: number, motion: number, camera: Float32Array, generate: number): void;
};
declare const __native: { gpu: Host };
type Source = NonNullable<ReturnType<HybridViews["rasterSource"]>>;

/** What the host can do for the raster view of this window now. */
export const rasterCapabilities = () => __native.gpu.rasterCapabilities?.() ?? 0;

// A position node may put the vertices into a space of its own (a batch that a shader places). The attribute of the last
// frame then says nothing of where they were. Without a history of the deformation, take the same point for both frames
// and move it with the object and the camera.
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

export class RasterReconstruction {
  private readonly renderer: T.WebGPURenderer;
  private readonly views: HybridViews;
  private readonly options: RasterOptionsState;
  private generate = false;
  private scale = 0;
  private readonly params = new Float32Array(22);
  private readonly stable = new T.Matrix4();
  private readonly inverse = new T.Matrix4();
  private readonly size = new T.Vector2();
  private readonly velocity = new RasterVelocity();
  private readonly motion = mrt({ output, velocity: vec4(this.velocity, 0, 1) })
    .setBlendMode("velocity", new T.BlendMode(T.NormalBlending));
  // Smoke and glass that write no depth leave the motion of what is behind them. Three filters an environment map while it
  // draws the world, with our outputs still set. That has a target of its own.
  private readonly input = new ViewInput((color, { renderer, material }) =>
    renderer.getMRT() !== this.motion || renderer.getRenderTarget() !== this.view?.pass.renderTarget ? color :
      mrt({ output: color, velocity: material!.depthWrite ? this.motion.get("velocity") : vec4(0) }));
  /** The world that has our motion output, and the quad that shows it. */
  private view?: Source;
  private color?: T.Node;
  private shown?: T.Material;
  private version = -1;
  private attached?: T.Texture;
  private resolved?: ReturnType<typeof rtt>;
  private enlarged?: T.Material;
  private passOptions?: Source["pass"]["options"];
  private phase = 0;
  private drawn = false;
  private reset = true;
  private active = false;
  private renderingInput = false;
  private told?: string;

  constructor(renderer: T.WebGPURenderer, views: HybridViews, options: RasterOptionsState) {
    this.renderer = renderer;
    this.views = views;
    this.options = options;
  }

  // PassNode, RTTNode and BloomNode each size themselves by the drawing buffer. While the HDR picture is drawn, that is
  // the size of the input. A scale of their own counts from there. The canvas and the quad on it keep the display's.
  inputSize(size: T.Vector2) {
    if (!this.renderingInput) return size;
    return size.set(Math.max(1, Math.floor(size.x * this.scale)), Math.max(1, Math.floor(size.y * this.scale)));
  }

  private withInputSize<R>(run: () => R) {
    const previous = this.renderingInput;
    this.renderingInput = true;
    try {
      return run();
    } finally {
      this.renderingInput = previous;
    }
  }

  private applyOptions() {
    const { scale, generates } = this.options;
    if (this.scale === scale && this.generate === generates) return;
    if (scale !== this.scale || (!scale && !generates)) this.detach();
    this.scale = scale;
    this.generate = generates;
    this.reset = true;
    this.told = undefined;
    this.params[3] = this.params[4] = 0;
    console.info(`[gpu] raster view: ${scale ? `upscaled from ${scale.toFixed(3)}` : "native size"}${generates ? ", frame generation" : ""}`);
  }

  /** Why the quad cannot be drawn with a reconstruction. */
  private issue(view: Source | undefined, quad: T.QuadMesh) {
    const { renderer } = this;
    if (!view || Array.isArray(quad.material)) return "it needs one full-size perspective view of the world";
    if (this.scale && !view.output) return "upscaling needs one tone mapping between the world and the canvas";
    const own = view.pass.getMRT();
    if (own && own !== this.motion) return "the world has outputs of its own";
    if (renderer.logarithmicDepthBuffer || renderer.reversedDepthBuffer) return "it needs the usual depth";
    if (view.camera.view?.enabled || renderer.xr?.isPresenting) return "it needs the whole view";
  }

  // The host writes to `dst`. It may refuse what it offered: a device without the shaders, a size it does not take.
  // Then this picture is lost and the next is drawn without.
  private send({ pass, camera }: Source, src?: T.Texture, dst?: T.Texture) {
    const backend = this.renderer.backend as unknown as {
      get(t: T.Texture): { texture?: { _id?: number } } | undefined;
    };
    const id = (t?: T.Texture) => t ? backend.get(t)?.texture?._id ?? 0 : 0;
    const p = this.params;
    p[0] = camera.near;
    p[1] = camera.far;
    p[2] = 2 * Math.atan(1 / camera.projectionMatrix.elements[5]);
    p[5] = Number(this.reset);
    p.set(camera.matrixWorld.elements, 6);
    try {
      __native.gpu.rasterFrame!(id(src), id(dst), id(pass.getTexture("depth")), id(pass.getTexture("velocity")), p, Number(this.generate));
      this.reset = false;
    } catch (error) {
      this.options.refuse((this.scale ? UPSCALING : 0) | (this.generate ? GENERATION : 0));
      console.warn("[gpu] the raster view goes on without reconstruction:", error);
    }
  }

  /** Draws the world with what a reconstruction reads, and with its samples off the middle of the pixels if it is enlarged. */
  private drawWorld<R>({ camera }: Source, run: () => R): R {
    const { renderer, scale } = this;
    this.drawn = true;
    if (!scale) return this.input.draw(renderer, 0, run);
    const { width, height } = renderer.domElement, { x: w, y: h } = renderer.getDrawingBufferSize(this.size);
    const [dx, dy] = subpixel(this.phase++, displayPeriod(width / w));
    this.params[3] = dx;
    this.params[4] = dy;
    this.stable.copy(camera.projectionMatrix);
    this.inverse.copy(camera.projectionMatrixInverse);
    const previous = this.velocity.projectionMatrix;
    this.velocity.setProjectionMatrix(this.stable);
    const e = camera.projectionMatrix.elements;
    e[8] -= 2 * dx / w;
    e[9] += 2 * dy / h;
    camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
    try {
      return this.input.draw(renderer, displayBias({ method: "fsr", reason: null, input: [w,h] }, width, height), run);
    } finally {
      camera.projectionMatrix.copy(this.stable);
      camera.projectionMatrixInverse.copy(this.inverse);
      this.velocity.setProjectionMatrix(previous);
    }
  }

  /** The HDR picture at the size of the display. */
  private upscale(view: Source, color: T.Node) {
    const node = rtt(color), dst = new T.StorageTexture(1, 1);
    dst.name = "raster view, enlarged";
    dst.type = T.HalfFloatType;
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

  private attach(view: Source, shown: T.Material, color?: T.Node) {
    this.detach();
    this.view = view;
    this.color = color;
    this.shown = shown;
    this.version = shown.version;
    const { pass } = view, target = pass.renderTarget;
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
    if (!this.scale || !color) return;
    // The upscaler smooths the edges itself, from samples that are not yet averaged over a pixel of the input.
    this.passOptions = pass.options;
    pass.options = { ...pass.options, samples: 0 };
    target.samples = 0;
    const resolved = this.resolved = this.upscale(view, color);
    // The quad keeps its own compiled graph. Three caches the nodes that run before a program with it, ours too.
    const material = this.enlarged = shown.clone(), key = material.customProgramCacheKey.bind(material);
    material.customProgramCacheKey = () => key() + ":enlarged:" + resolved.id;
  }

  draw(quad: T.QuadMesh, render: () => void) {
    if (this.active) return render();
    this.applyOptions();
    if (!this.scale && !this.generate) return render();
    const view = this.views.rasterSource(this.renderer, quad), issue = this.issue(view, quad);
    if (!view || issue) {
      // A graph can stop being fit with the same world in it, which then gets its own targets back. Another quad over
      // the same canvas, such as a fade, changes nothing.
      if (quad.material === this.shown) this.detach();
      if (issue && !this.view && this.told !== issue) console.warn("[gpu] raster view without reconstruction:", this.told = issue);
      return render();
    }
    const { pass, output: tone } = view, color = tone?.colorNode, shown = quad.material as T.Material;
    if (pass !== this.view?.pass || view.camera !== this.view.camera || color !== this.color ||
        shown !== this.shown || shown.version !== this.version) this.attach(view, shown, color);
    const update = pass.updateBefore;
    this.active = true;
    this.drawn = false;
    try {
      pass.updateBefore = frame => this.drawWorld(view, () => update.call(pass, frame));
      if (this.resolved && tone) {
        tone.colorNode = this.resolved;
        quad.material = this.enlarged!;
      }
      render();
      // (Three draws the world once a frame, however often the page draws the canvas.)
      if (!this.resolved && this.drawn) this.send(view);
    } finally {
      pass.updateBefore = update;
      if (this.resolved && tone && color) {
        quad.material = shown;
        tone.colorNode = color;
      }
      this.active = false;
    }
  }

  /** Gives the world its own targets back. The next `draw` takes them again. */
  detach() {
    this.enlarged?.dispose();
    this.resolved?.dispose();
    const pass = this.view?.pass;
    if (pass?.getMRT() === this.motion) {
      pass.setMRT(null);
      const target = pass.renderTarget, index = this.attached ? target.textures.indexOf(this.attached) : -1;
      target.dispose();
      if (index >= 0) target.textures.splice(index, 1);
      if (this.passOptions) {
        pass.options = this.passOptions;
        target.samples = pass.options.samples ?? this.renderer.samples;
      }
    }
    this.enlarged = this.shown = this.attached = this.resolved = this.passOptions = this.view = this.color = undefined;
    this.reset = true;
    this.phase = 0;
  }
}
