import * as THREE from "three/webgpu";
import { ivec2, screenCoordinate, textureLoad } from "three/tsl";
import type { HybridOptions, HybridStats } from "./hybrid.ts";
import type { NormalTarget } from "./hybrid-gbuffer.ts";
import type { TemporalFilter } from "./hybrid-temporal.ts";
import { viewUpscaler } from "./hybrid-options.ts";
import { ViewBudget, ViewTimer, type ViewTiming } from "./hybrid-resolution.ts";
import { TemporalUpscale } from "./hybrid-upscale.ts";
import { displayResolve } from "./hybrid-resolve.ts";
import { AttachmentResolve, canResolveAttachments } from "./hybrid-attachments.ts";

export type Upscaler = "off" | "auto" | "temporal" | "fsr" | "dlss" | "metalfx";
type Joint = "dlss-rr" | "metalfx-denoised";
type Status = { method: Exclude<Upscaler, "auto" | "off"> | Joint; version?: string | null; reason: string | null; input: [number, number] };

export interface ReconstructionAPI {
  readonly hasOidn: boolean;
  readonly viewTiming?: ViewTiming;
  prepareReconstruction(mode: string, iw: number, ih: number, w: number, h: number): Status;
  reconstruct(color: GPUTexture, output: GPUTexture, depth: GPUTexture, normals: GPUTexture,
    velocity: GPUTexture | undefined, movement: GPUBuffer | undefined, specular: GPUTexture | undefined,
    camera: Float32Array, reflectionSurface?: GPUTexture, materialAlbedo?: GPUTexture): Status;
  denoiseHdr(color: GPUTexture, exposure: number): boolean;
}

function halton(i: number, b: number) {
  let f = 1, s = 0;
  while (i > 0) { f /= b; s += f * (i % b); i = Math.floor(i / b); }
  return s - 0.5;
}

// PassNode attaches a sampled depth texture by default. Reading the resolved
// beauty after Three has drawn is safe even when redirecting the draw would
// lose depth or a second color attachment. MRT order belongs to the caller.
export function historyAttachment(target: THREE.RenderTarget, mrt: boolean) {
  if (target.samples > 1 && !target.resolveColorBuffer) return;
  let color = target.texture;
  if (mrt) {
    const outputs = target.textures.filter(t => t.name === "output");
    if (outputs.length !== 1) return;
    color = outputs[0]!;
  }
  if (color.type === THREE.HalfFloatType && color.format === THREE.RGBAFormat &&
      !color.internalFormat && (!color.colorSpace || color.colorSpace === THREE.LinearSRGBColorSpace)) return color;
}

/** Reconstruct scene-linear HDR and resolve any auxiliary targets before bloom,
 * display transform and presentation. Real-time modes keep pixels on the GPU. */
export class Reconstruction {
  private readonly single = new THREE.RenderTarget(1, 1, { type: THREE.HalfFloatType });
  private attachments?: AttachmentResolve;
  private upscale?: TemporalUpscale;
  private readonly device: GPUDevice;
  readonly budget: ViewBudget;
  private readonly timer?: ViewTimer;
  private readonly dynamic: boolean;
  private readonly output = new THREE.StorageTexture();
  private readonly size = new THREE.Vector2();
  private readonly projection = new THREE.Matrix4();
  private readonly inverse = new THREE.Matrix4();
  private readonly params = new Float32Array(36);
  private readonly renderer: THREE.WebGPURenderer;
  private readonly native: ReconstructionAPI;
  private readonly get: (t: THREE.Texture) => GPUTexture;
  private readonly material = new THREE.MeshBasicNodeMaterial({ depthTest: false, depthWrite: false, fog: false });
  private readonly quad = new THREE.QuadMesh(this.material);
  private readonly mode: Upscaler | Joint;
  private readonly offline: boolean;
  private prepared?: Status;
  private target?: THREE.RenderTarget | null;
  private key = "";
  private requested?: [number, number];
  private frame = 0;

  constructor(renderer: THREE.WebGPURenderer, device: GPUDevice, native: ReconstructionAPI, get: (t: THREE.Texture) => GPUTexture, options: HybridOptions) {
    this.renderer = renderer;
    this.native = native;
    this.get = get;
    this.offline = options.denoiser === "oidn";
    this.mode = options.denoiser === "dlss-rr" || options.denoiser === "metalfx-denoised" ?
      options.denoiser : viewUpscaler(options);
    this.device = device;
    const ceiling = this.mode === "off" ? 1 : options.renderScale ?? (options.targetFps || options.maxRenderPixels ? 1 : 2/3);
    this.budget = new ViewBudget(options, ceiling);
    this.dynamic = !!options.targetFps && this.mode !== "off";
    if (this.dynamic && native.viewTiming) this.timer = new ViewTimer(native.viewTiming);
    this.output.type = THREE.HalfFloatType;
    this.output.generateMipmaps = false;
    this.material.fragmentNode = textureLoad(this.mode === "off" ? this.single.texture : this.output, ivec2(screenCoordinate));
  }

  get wantsMaterial() {
    return this.mode === "dlss-rr" || this.mode === "metalfx-denoised";
  }

  reset() { this.frame = 0; }

  render(camera: THREE.Camera, temporal: TemporalFilter | undefined,
      outputs: GPUTexture[], stats: HybridStats, draw: (previousColor?: GPUTexture) => NormalTarget, medium: boolean) {
    const { renderer, output, params, get, native } = this;
    const target = renderer.getRenderTarget();
    // Do not consume an application's depth attachment, viewport or prior draw.
    if (this.target !== target) {
      this.target = target;
      this.budget.reset();
      this.reset();
      temporal?.reset();
    }
    const mrt = !!renderer.getMRT();
    const preserveHdr = this.mode === "off" && !this.offline && target && historyAttachment(target,mrt);
    const redirect = this.mode !== "off" && target && (mrt || !!target.depthTexture)
      && canResolveAttachments(target, mrt) && camera instanceof THREE.PerspectiveCamera;
    if (mrt && !preserveHdr && !redirect) {
      this.reset();
      stats.reconstructionFallback = "multiple-render-targets";
      draw();
      return;
    }
    if ((target?.depthTexture && !preserveHdr && !redirect) || (target && target.samples > 1 && !target.resolveColorBuffer) ||
        !renderer.autoClear || !renderer.autoClearColor || !renderer.autoClearDepth ||
        (!(camera instanceof THREE.PerspectiveCamera) && !(this.mode === "off" && camera instanceof THREE.OrthographicCamera)) ||
        camera.view?.enabled || renderer.xr?.isPresenting) {
      this.reset();
      stats.reconstructionFallback = this.mode === "off" ? "HDR history needs a complete color view" :
        "Reconstruction needs a complete perspective color view";
      draw();
      return;
    }
    if (this.offline && !native.hasOidn) {
      stats.reconstructionFallback = "OIDN is unavailable in this build";
      if (this.mode === "off") { this.reset(); draw(); return; }
    }
    // Scale the final output once. An intermediate PassNode's resolution
    // controls its own attachments, not a second reconstruction budget.
    const request = redirect ? displayResolve(target,camera) : undefined;
    const display = request?.display ?? target;
    const size = display ? this.size.set(display.width, display.height) : renderer.getDrawingBufferSize(this.size);
    const w = size.x, h = size.y;
    if (request?.reset) {
      this.reset();
      temporal?.reset();
    }
    stats.outputWidth = w;
    stats.outputHeight = h;
    if (redirect && !this.attachments?.matches(target)) {
      this.attachments?.dispose();
      this.attachments = new AttachmentResolve(target, output);
      this.key = "";
    }
    const attachments = redirect ? this.attachments : undefined;
    const input = attachments?.input ?? this.single;
    const source = attachments?.color ?? input.texture;
    this.budget.resize(w,h);
    this.timer?.update(this.budget,stats);
    if (this.dynamic && !stats.dynamicResolution) stats.dynamicResolutionFallback = "gpu-timestamps-unavailable";
    const desired: [number, number] = this.mode === "off" ? [w,h] : this.budget.size();
    const key = [w,h,target?.samples ?? renderer.samples,!!preserveHdr,!!redirect,!!request].join(",");
    let resize = false;
    if (key !== this.key || desired[0] !== this.requested?.[0] || desired[1] !== this.requested[1]) {
      const previous = this.prepared?.method;
      this.prepared = this.mode === "off" ? undefined : this.mode === "temporal"
        ? {method:"temporal",reason:null,input:desired}
        : native.prepareReconstruction(this.mode,...desired,w,h);
      input.setSize(...(this.prepared?.input ?? desired));
      output.setSize(w,h,1);
      input.samples = this.prepared ? 0 : target?.samples ?? renderer.samples;
      // Only a budget change within the same view may transfer lighting.
      // The resized primary target itself never contains a previous color.
      resize = this.dynamic && this.frame > 0 && key === this.key && !!previous && previous === this.prepared?.method;
      this.requested = desired;
      this.key = key;
      this.reset();
      if (!resize) temporal?.reset();
    }
    if (preserveHdr) {
      // The view's fog or volume attenuation is specific to the camera ray.
      // It cannot be used now or on the first clear frame after the medium.
      if (medium) {
        this.reset();
        draw();
        return;
      }
      // A complete linear HDR view already exists. Preserve the resolved
      // color before the caller reuses it, without another MSAA color/depth
      // attachment or fullscreen draw. The copy stays on the GPU.
      draw(this.frame ? get(output) : undefined);
      renderer.copyTextureToTexture(preserveHdr, output);
      this.frame++;
      return;
    }
    const iw = input.width, ih = input.height;
    const jitter = !!this.prepared;
    if (camera.coordinateSystem !== renderer.coordinateSystem) {
      camera.coordinateSystem = renderer.coordinateSystem;
      camera.updateProjectionMatrix();
    }
    this.projection.copy(camera.projectionMatrix);
    this.inverse.copy(camera.projectionMatrixInverse);
    const projection = request?.projection ?? this.projection;
    const period = this.prepared?.method === "fsr" ? Math.floor(8 * (w / iw) ** 2) : 32;
    const i = this.frame % period + 1;
    const phase = this.prepared?.method === "temporal" && iw * 2 === w && ih * 2 === h;
    const local = request && this.prepared?.method === "temporal" ? request.jitter : undefined;
    const dx = local ? local.x : phase ? (this.frame & 1 ? 0.25 : -0.25) : jitter ? halton(i,2) : 0;
    const dy = local ? local.y : phase ? (this.frame & 2 ? 0.25 : -0.25) : jitter ? halton(i,3) : 0;
    const joint = this.prepared?.method === "dlss-rr" || this.prepared?.method === "metalfx-denoised";
    if (temporal) {
      temporal.dynamicResize = resize;
      temporal.jitter.set(dx,dy);
      temporal.joint = joint;
    }
    const measuring = this.timer?.begin(this.budget);
    let completed = false;
    let gbuffer: NormalTarget;
    try {
      try {
        if (jitter) {
          camera.projectionMatrix.copy(projection);
          camera.projectionMatrix.elements[8] += 2 * dx / iw;
          camera.projectionMatrix.elements[9] -= 2 * dy / ih;
          camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
        }
        renderer.setRenderTarget(input);
        // The G-buffer and ray dispatch complete before the main draw clears
        // this target. Its last linear HDR color can be sampled in place.
        gbuffer = draw(this.frame ? get(source) : undefined);
      } finally {
        camera.projectionMatrix.copy(this.projection);
        camera.projectionMatrixInverse.copy(this.inverse);
        renderer.setRenderTarget(target);
        if (temporal) { temporal.jitter.set(0,0); temporal.joint = false; temporal.dynamicResize = false; }
      }
      const color = get(source);
      if (this.offline && native.hasOidn) {
        if (native.denoiseHdr(color, Math.max(renderer.toneMappingExposure, 1e-5))) stats.denoiser = "oidn";
        else stats.reconstructionFallback = "OIDN did not return an image";
      }
      if (this.prepared) {
        camera.matrixWorldInverse.toArray(params);
        projection.toArray(params,16);
        params[32] = dx;
        params[33] = dy;
        // Reset the display history only at a view discontinuity. Light
        // edits invalidate radiance separately in the reprojection pass.
        params[34] = (this.frame === 0 && !resize) || !temporal?.hasPreviousView ? 1 : 0;
        params[35] = Math.max(renderer.toneMappingExposure, 1e-5);
        if (!local) renderer.initTexture(output);
        const dispatched = this.prepared.method !== "temporal";
        if (dispatched) {
          this.prepared = native.reconstruct(color, get(output), get(gbuffer.depthTexture!), get(gbuffer.texture),
            temporal?.velocity, temporal?.motion.rows.buffer, outputs[2], params,
            joint && gbuffer.reflectionSurface ? get(gbuffer.reflectionSurface) : undefined,
            joint && gbuffer.materialAlbedo ? get(gbuffer.materialAlbedo) : undefined);
        }
        // A matched motion pass has the application's original velocity and
        // depth even for surfaces which did not contribute to ray lighting.
        if (request && this.prepared.method === "temporal") {
          request.resolve(renderer,input,dx,dy,dispatched || params[34] !== 0);
        } else if (this.prepared.method === "temporal") {
          this.upscale ??= new TemporalUpscale(this.device);
          this.upscale.resolve(color,temporal!.velocity!,get(output),dx,dy,dispatched || params[34] !== 0);
        }
        const { method, reason } = this.prepared;
        stats.upscalerVersion = this.prepared.version ?? null;
        if (method === "dlss-rr" || method === "metalfx-denoised") stats.denoiser = method;
        stats.upscaler = method;
        if (reason) stats.reconstructionFallback = reason;
      }
      completed = true;
    } finally {
      if (measuring) this.timer!.end(completed ? stats.raySampling === "adaptive" : undefined);
    }
    this.frame++;
    if (attachments) {
      if (request && this.prepared?.method === "temporal") {
        attachments.present(renderer,dx,dy,undefined,request.display.texture);
      } else attachments.present(renderer,dx,dy,request?.display);
      if (request) request.complete = this.prepared?.method === "temporal" ? "motion" : "provider";
    } else this.quad.render(renderer);
  }

  dispose() {
    this.single.dispose();
    this.attachments?.dispose();
    this.upscale?.dispose();
    this.output.dispose();
    this.material.dispose();
  }
}
