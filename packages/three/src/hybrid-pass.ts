/// <reference types="@webgpu/types" />
// Owns the resources and execution order of one hybrid view. Both explicit
// compilation and a draw use the same scene selection and shader variants.
import * as THREE from "three/webgpu";
import {
  attributeBuffer,
  prepareNodeState,
  type NativeBackend,
  type RayScene,
  flow,
  type Context,
  type Shadow,
  type Builder,
} from "./three-compat.ts";
import { Fn, uniform, context, ivec2, output, screenCoordinate, textureLoad, int, vec3, vec4 } from "three/tsl";
import { reflectionBinding } from "./hybrid-guide.ts";
import { cameraReflection, reflectionResponse, untracedEnvironment } from "./hybrid-receiver.ts";
import { visibilityWGSL, extraShadowCapacity, extraShadowStride } from "./hybrid-visibility.ts";
import { HitQueue } from "./hybrid-hit-queue.ts";
import { traceLayout } from "./hybrid-trace-layout.ts";
import { CoverageRepair, repairBinding } from "./hybrid-coverage.ts";
import { fieldBinding } from "./hybrid-fields.ts";
import { Reconstruction } from "./hybrid-reconstruction.ts";
import { VisibilityPipelines } from "./hybrid-pipelines.ts";
import { IrradianceProbes,probeBytes } from "./hybrid-probe-cache.ts";
import { TemporalFilter, motionBinding } from "./hybrid-temporal.ts";
import { regionStart } from "./hybrid-relight.ts";
import { gradientStart, gradientFloats } from "./hybrid-environment.ts";
import { EmissionHistory, writeEnvironmentTint } from "./hybrid-light-history.ts";
import { ParticlePass } from "./hybrid-particles.ts";
import { RayEffects } from "./hybrid-effects.ts";
import { DeformationPass } from "./hybrid-deform.ts";
import { scatterBinding, fogResolve, compositeFog } from "./hybrid-fog-scattering.ts";
import { thinBinding, replaceThinRadiance } from "./hybrid-thin-reflections.ts";
import { mediaFloats } from "./hybrid-media.ts";
import { MaterialWarmup } from "./hybrid-warmup.ts";
import { DeformationWarmup } from "./hybrid-deformation-warmup.ts";
import type { Surface } from "./hybrid-sections.ts";
import type { HybridInspector } from "./hybrid-diagnostics.ts";
import { mutePrepassCallbacks, NormalMaterials, normalTarget, normalMRT, paneMRT } from "./hybrid-prepass.ts";
import { depthTransform } from "./hybrid-depth.ts";
import { RadianceCache } from "./hybrid-radiance.ts";
import { ReflectionPass } from "./hybrid-reflections.ts";
import { counterBinding, RayProbe } from "./hybrid-counters.ts";
import { checkRaySampling, type RaySampling } from "./hybrid-sampling.ts";
import type { DirectLight as Light } from "./hybrid-lights.ts";
import { BounceMaterials } from "./hybrid-bounce.ts";
import type { SurfaceDispatch } from "./hybrid-programs.ts";
import { clamp, emptyStats, type RasterReason, type HybridOptions, type HybridStats } from "./hybrid-options.ts";
import { SceneDraws, type Preview, type TraceEstimate } from "./hybrid-gather.ts";

export type Draw = NonNullable<ReturnType<THREE.WebGPURenderer["getRenderObjectFunction"]>>;

function acceptsLighting(material: THREE.Material) {
  return (
    !material.transparent &&
    !(material as THREE.MeshBasicMaterial).isMeshBasicMaterial &&
    !(material as THREE.MeshBasicNodeMaterial).isMeshBasicNodeMaterial
  );
}

function separateShadows(object: THREE.Object3D, material: THREE.Material, receives: boolean) {
  return object.receiveShadow && (!receives || !acceptsLighting(material) || !!(material as Surface).lightsNode);
}

// Three calls getShadow while building shaders. Cached draws skip it.
// Remember reads for the whole lifetime of the cached shaders, including
// frames when the affected mesh is hidden. Invalidate on either transition.
class ShadowContext {
  readonly node: Context;
  private enabled = false;
  private used = false;

  constructor(make: (rasterShadows: () => boolean) => Context) {
    this.node = make(() => {
      this.used = true;
      return this.enabled;
    });
  }

  update(enabled: boolean) {
    if (this.enabled === enabled) return;
    this.enabled = enabled;
    if (this.used) {
      this.node.needsUpdate = true;
      this.used = false;
    }
  }
}

const shadowSlot = () => uniform(-1, "int");

export class VisibilityPass {
  private readonly diffuseBounces?: number;
  // Isolate the diffuse contribution after reconstruction without changing
  // the ray distribution, exposure, individual light state or specular paths.
  readonly diffuseVisibility = uniform(1);
  readonly specularVisibility = uniform(1);
  private gbuffer = normalTarget();
  private origins = false;
  private guide = false;
  private vertexMotion = false;
  private readonly normals = new NormalMaterials();
  private readonly paneNormals = new NormalMaterials(true);
  private paneGuide?: ReturnType<typeof normalTarget>;
  private readonly paneRadiance = new THREE.StorageTexture();
  private paneScratch?: GPUTexture;
  private paneHorizontal?: GPUBindGroup;
  private paneVertical?: GPUBindGroup;
  private thinReflections = false;
  private readonly deformations: DeformationPass;
  private readonly effects = new RayEffects();
  private readonly particles: ParticlePass;
  private readonly outputs = [new THREE.StorageTexture()];
  // Float offsets of the aligned vec4s in hybrid-visibility.ts::Params.
  // The optional projection is last, leaving media offsets identical for
  // all variants and the ordinary visibility upload the same size.
  private readonly projectedParams = new Float32Array(gradientStart + gradientFloats + mediaFloats + 16 + extraShadowCapacity * extraShadowStride);
  private readonly params = this.projectedParams.subarray(0, gradientStart + gradientFloats + mediaFloats);
  private readonly withProjection = this.projectedParams.subarray(0, this.params.length + 16);
  private shadowLayers = 3;
  private readonly sampling: Float32Array;
  private readonly settings: Float32Array;
  private readonly bounceSamples: Float32Array;
  private readonly secondaryDistance?: number;
  readonly reflections?: ReflectionPass;
  readonly probe?: RayProbe;
  private readonly raySampling: RaySampling;
  private readonly radiance?: RadianceCache;
  private readonly size = new THREE.Vector2();
  private readonly viewport = new THREE.Vector4();
  private readonly matrix = new THREE.Matrix4();
  private readonly position = new THREE.Vector3();
  readonly warmup?: MaterialWarmup;
  private readonly staged?: DeformationWarmup;
  private readonly backgroundCompile: boolean;
  private readonly splitVisibility?: boolean;
  private readonly materialBinning?: boolean;
  private readonly queue?: HitQueue;
  private readonly queueSize = new THREE.Vector2();
  private readonly draws: SceneDraws;
  private readonly lights: Light[] = [];
  private shadowSlots?: ReturnType<typeof shadowSlot>[];
  private readonly pipelines: VisibilityPipelines;
  private current?: { features: string; dispatch: SurfaceDispatch };
  private resolve?: GPUComputePipeline;
  private readonly denoise: boolean;
  private readonly half: boolean;
  private readonly repair?: CoverageRepair;
  private repairBytes = 0;
  private readonly temporal?: TemporalFilter;
  private readonly filter: "off" | "spatial" | "temporal";
  private readonly reconstruction?: Reconstruction;
  private readonly outputTextures: GPUTexture[] = [];
  private readonly bounce?: BounceMaterials;
  private readonly hits: BounceMaterials;
  private readonly uniform: GPUBuffer;
  private readonly renderer: THREE.WebGPURenderer;
  private readonly backend: NativeBackend;
  private readonly device: GPUDevice;
  private readonly rays: RayScene;
  inspector?: HybridInspector;
  private readonly shadows: boolean;
  private group?: GPUBindGroup;
  private filterGroup?: GPUBindGroup;
  private joint = false;
  private readonly raw: GPUTexture[] = [];
  // RGB visibility for thin colored sheets and additional direct lights.
  private readonly chroma = new THREE.StorageArrayTexture(1, 1, 3);
  private chromaRaw?: GPUTexture;
  private readonly scattered = new THREE.StorageTexture();
  private scattering = false;
  private colored = false;
  private sceneVersion = -1;
  private textureVersion = -1;
  private lighting?: { traced: ShadowContext; raster: ShadowContext };
  private dataContext?: Context;
  private dataSource?: Context;
  private dataVersion = -1;
  private previousContext?: Context;
  private lightKey = "";

  constructor(
    renderer: THREE.WebGPURenderer,
    options: HybridOptions,
    backend: NativeBackend,
    device: GPUDevice,
    rays: RayScene,
    inspector?: HybridInspector
  ) {
    this.inspector = inspector;
    this.warmup = options.prewarm ? new MaterialWarmup() : undefined;
    const budget = options.materialWarmupMs ?? (options.prewarm ? 2 : 0);
    if (budget > 0) this.staged = new DeformationWarmup(budget);
    this.backgroundCompile = !!options.backgroundCompile;
    this.splitVisibility = options.splitVisibility;
    this.materialBinning = options.materialBinning;
    this.renderer = renderer;
    this.device = device;
    this.rays = rays;
    this.particles = new ParticlePass(renderer, device, a => attributeBuffer(renderer, a, 3));
    this.deformations = new DeformationPass(
      device,
      renderer,
      a => attributeBuffer(renderer, a, 3),
      t => backend.get(t).texture,
      rays.vertexInputLimit
    );
    rays.profileHybrid?.(this);
    this.backend = backend;
    this.shadows = options.shadows ?? true;
    const maxShadowLights = options.maxShadowLights ?? 3;
    if (!Number.isInteger(maxShadowLights) || maxShadowLights < 1 || maxShadowLights > 3 + extraShadowCapacity)
      throw new RangeError("maxShadowLights must be an integer from 1 to 11");
    this.half = options.rayScale === 0.5;
    if (this.half && options.coverageRepair) this.repair = new CoverageRepair();
    this.raySampling = checkRaySampling(options.raySampling);
    if (options.radianceCache) this.radiance = new RadianceCache(rays.radianceLibrary);
    const countRays = (options.reflectionSamples ?? 0) >= 1 && !!options.reflectionCounters;
    if (options.samplingCounters || countRays) this.probe = new RayProbe(device, !!options.samplingCounters, countRays);
    const mode = options.reflectionMode ?? "hardware";
    if ((options.reflectionSamples ?? 0) >= 1 && mode !== "hardware") {
      this.reflections = new ReflectionPass(device, mode);
    }
    const reuse = this.reflections?.reuse;
    this.sampling = this.params.subarray(32, 36);
    this.settings = this.params.subarray(36, 40);
    this.bounceSamples = this.params.subarray(68, 72);
    const diffuseCache = !!this.radiance && (options.diffuseSamples ?? 0) >= 1;
    const denoiser =
      options.denoiser ??
      (options.denoise === false ? "off" : this.raySampling === "adaptive" || diffuseCache ? "temporal" : "spatial");
    this.denoise = this.half || denoiser !== "off";
    const joint = denoiser === "dlss-rr" || denoiser === "metalfx-denoised";
    const upscale = options.upscaler ?? "off";
    if (reuse || upscale !== "off" || denoiser === "oidn" || joint) {
      this.reconstruction = new Reconstruction(renderer, rays, t => backend.get(t).texture, options);
    }
    const accumulate = denoiser === "temporal" || denoiser === "auto" || joint;
    this.filter = accumulate ? "temporal" : denoiser === "off" ? "off" : "spatial";
    if (reuse || accumulate || (upscale !== "off" && upscale !== "fsr")) {
      this.temporal = new TemporalFilter(
        Math.floor(clamp(options.historyLength ?? 12, 2, 32)),
        accumulate,
        reuse || this.raySampling === "adaptive" || diffuseCache,
        // Native reconstruction guides also read the two unsigned digits.
        // Preserve their storage layout across existing host versions.
        !this.reconstruction
      );
      this.temporal.motion.classifyReflections =
        this.raySampling === "adaptive" && accumulate && (options.reflectionSamples ?? 0) >= 1;
    }
    this.pipelines = new VisibilityPipelines(device, this.denoise, this.temporal, rays.prepareShader?.bind(rays));
    if ((options.diffuseSamples ?? 0) >= 1 || (options.reflectionSamples ?? 0) >= 1) {
      this.bounce = new BounceMaterials(
        renderer,
        device,
        t => backend.get(t).texture,
        this.reflections?.mode,
        countRays
      );
      this.bounceSamples[0] = Math.floor(clamp(options.diffuseSamples ?? 0, 0, 64));
      if (this.bounceSamples[0]) this.diffuseBounces = options.diffuseBounces;
      if ((this.diffuseBounces || diffuseCache) && this.temporal) {
        this.bounce.emissions = new EmissionHistory();
        if (this.diffuseBounces && accumulate && !joint && !options.radianceCache && (options.irradianceProbes ?? this.diffuseBounces >= 2))
          this.temporal.probes = new IrradianceProbes(device);
      }
      this.bounceSamples[1] = Math.floor(clamp(options.reflectionSamples ?? 0, 0, 64));
      this.bounceSamples[2] = options.reflectionBounces ?? 1;
      if (options.materialBinning !== false && options.splitVisibility !== false)
        this.queue = new HitQueue(device, this.bounceSamples[0] + this.bounceSamples[1], options.materialBinBudgetMiB);
      // Unused w channels in the direction vectors. LightWriter only
      // writes xyz. These runtime limits never change a pipeline layout.
      this.params[87] = options.maxTransparentLayers ?? 4;
      this.params[91] = options.maxTransmissionCrossings ?? 4;
      this.outputs.push(new THREE.StorageTexture(), new THREE.StorageTexture());
      this.outputs[1].type = this.outputs[2].type = THREE.HalfFloatType;
    }
    this.hits =
      this.bounce ?? new BounceMaterials(renderer, device, t => backend.get(t).texture, "hardware", false, true);
    for (const texture of this.outputs) texture.generateMipmaps = false;
    this.chroma.generateMipmaps = false;
    this.scattered.type = THREE.HalfFloatType;
    this.scattered.generateMipmaps = false;
    this.paneRadiance.type = THREE.HalfFloatType;
    this.paneRadiance.generateMipmaps = false;
    if (options.lightRadius !== undefined) this.hits.lightWriter.defaultRadius = clamp(options.lightRadius, 0, 1000);
    if (this.temporal) this.temporal.lighting.writer = this.hits.lightWriter;
    this.sampling[1] = Math.floor(clamp(options.shadowSamples ?? 8, 1, 128));
    this.sampling[3] = clamp(options.aoRadius ?? 1, 0, 1e6);
    this.sampling[2] = this.sampling[3] ? Math.floor(clamp(options.aoSamples ?? 8, 0, 128)) : 0;
    this.settings[0] = clamp(options.normalBias ?? 0.002, 0, 1e3);
    this.settings[1] = clamp(options.aoStrength ?? 1, 0, 1);
    this.settings[2] = clamp(options.shadowDistance ?? 1000, 0.001, 1e8);
    const limit = options.secondaryDistance ?? options.shadowDistance;
    if (limit !== undefined) this.secondaryDistance = clamp(limit, 0.001, 1e8);
    this.draws = new SceneDraws({
      renderer,
      device,
      rays,
      deformations: this.deformations,
      motion: this.temporal?.motion,
      shadows: this.shadows,
      maxShadowLights: this.shadows ? maxShadowLights : 3,
      worldEffects: options.effects === "world",
      bounce: !!this.bounce,
      occlusion: this.sampling[2] > 0,
      reflections: this.reflections,
      traceReflections: this.bounceSamples[1] > 0 && options.reflectionGuide !== false,
    });
    this.uniform = device.createBuffer({
      size: this.projectedParams.byteLength,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
  }

  private prepare(stats: HybridStats, reusePipeline: boolean) {
    const { device, hits: bounce } = this;
    const motion = this.temporal?.motion;
    if (motion) {
      const buffer = motion.rows.buffer;
      stats.motionUploadBytes = motion.rows.upload(device);
      if (buffer !== motion.rows.buffer) this.group = undefined;
      stats.movingInstances = motion.moving;
    }
    stats.denoiser = this.filter;
    const prev = bounce?.version;
    stats.normalUploadBytes = bounce?.upload(device) ?? 0;
    if (bounce) {
      stats.materialUploadBytes = bounce.uploadBytes;
      stats.cubeTextures = bounce.textures.cubes;
      stats.volumeTextures = bounce.textures.volumes;
      stats.sampledTextures = bounce.textures.count + stats.cubeTextures + stats.volumeTextures;
      stats.packedTextures = bounce.textures.packed;
      stats.textureCopies = bounce.textures.copies;
      stats.skippedTextures = bounce.textures.skipped;
      stats.fallbackMaterials = bounce.dropped;
      stats.partialMaterials = bounce.partial;
      stats.materialPrograms = bounce.functions.count;
      stats.programmedMaterials = bounce.programmed;
      stats.volumes = bounce.media.count;
      stats.skippedVolumes = bounce.media.skipped;
      if (prev !== bounce.version || this.textureVersion !== bounce.textures.version) {
        this.group = undefined;
        this.textureVersion = bounce.textures.version;
      }
    }
    const variant = this.variant(bounce, this.origins, stats);
    const { batch, source, switched } = reusePipeline
      ? this.pipelines.reuse()
      : this.pipelines.use(variant.key, variant.code);
    if (!reusePipeline && (switched || this.current?.dispatch !== bounce.dispatch)) {
      this.current = bounce.dispatch && { features: variant.features, dispatch: bounce.dispatch };
    }
    this.scattering = stats.fogScattering;
    this.colored = stats.coloredShadows || stats.lights > 3;
    const layers = Math.max(3, stats.lights);
    if (this.shadowLayers !== layers) {
      this.shadowLayers = layers;
      this.chromaRaw?.destroy();
      this.chromaRaw = undefined;
      this.group = this.filterGroup = undefined;
    }
    stats.pipelineSource = source;
    stats.visibilityPasses = batch.indirectLight ? 2 : 1;
    if (switched) {
      this.group = this.filterGroup = undefined;
      this.resolve = batch.resolve;
      this.temporal?.usePipelines(batch.reproject!, batch.accumulate);
    }
    return { ...batch, coverageRepair: variant.coverageRepair };
  }

  private get traceGloss() {
    return !!this.diffuseBounces && !!this.bounceSamples[1];
  }

  private variant(
    bounce: BounceMaterials,
    origins: boolean,
    stats: HybridStats,
    vertexMotion = this.vertexMotion,
    groups?: boolean
  ) {
    const { code: bounceCode, coverage } = bounce;
    const materialBinning = (stats.materialBinning = bounce.materialBinning);
    const split = materialBinning || (!!bounceCode && (this.splitVisibility ?? bounce.separateCoverage));
    const colored = (stats.coloredShadows = bounce.tintedShadows && stats.lights > 0);
    const sampling = (stats.raySampling =
      this.raySampling === "adaptive" && (!this.temporal?.accumulateLighting || this.temporal.joint)
        ? "sobol"
        : this.raySampling);
    // Visibility-only programs have no indirect entry. Use the same optional
    // module for the pipeline key, WGSL, binding layout and resolve dispatch.
    stats.radianceCacheReason = this.radiance?.blocker(
      bounceCode ? this.bounceSamples[0] : 0,
      !!this.temporal?.accumulateLighting && !this.temporal.joint,
      this.traceBuffers(bounce, groups),
      this.device.limits
    ) ?? null;
    const radianceLibrary = stats.radianceCacheReason ? undefined : this.radiance?.library;
    const radianceCache = (stats.radianceCache = !!radianceLibrary);
    const scattering = stats.fogScattering = !!this.bounce && bounce.media.scattering &&
      this.device.limits.maxStorageTexturesPerShaderStage >= 4 + Number(colored || stats.lights>3);
    const filterIrradiance = !!this.diffuseBounces && this.filter === "temporal" && !this.temporal?.joint;
    const coverageRepair = !!this.repair && !!bounceCode &&
      this.traceBuffers(bounce, groups) + Number(radianceCache) < this.device.limits.maxStorageBuffersPerShaderStage &&
      fieldBinding + 2 * bounce.textures.volumes <= repairBinding;
    const features =
      sampling +
      Number(radianceCache) +
      Number(coverageRepair) +
      Number(filterIrradiance) +
      Number(scattering) +
      Number(stats.thinReflections) +
      Number(bounce.tintedShadows) +
      Number(colored) +
      Number(stats.reflectionGuide) +
      Number(origins) +
      Number(vertexMotion) +
      Number(split) +
      Number(materialBinning) +
      Number(stats.lights > 3);
    const key = features + "|" + bounce.shaderKey;
    const code = () => {
      const options = {
        bounce: bounceCode,
        coverage,
        half: this.half,
        coverageRepair,
        temporal: !!this.temporal,
        filterIrradiance,
        reflection: this.reflections?.mode,
        sampling,
        counters: this.probe,
        radianceLibrary,
        colored: colored || stats.lights > 3,
        tinted: bounce.tintedShadows,
        origins,
        guide: stats.reflectionGuide,
        deformed: vertexMotion,
        split,
        materialBinning,
        extraShadows: stats.lights > 3,
        scattering,
        thinReflections: stats.thinReflections,
      };
      const wgsl = visibilityWGSL(this.rays.library, options);
      return {
        code: wgsl,
        ...(split && traceLayout(this.device, bounce, options, groups)),
        radianceCache,
        thin: stats.thinReflections && this.denoise,
      };
    };
    return { key, code, features, coverageRepair };
  }

  // The optional cache gets a spare binding only after accounting for
  // the full trace group. It must never push a working view to raster.
  private traceBuffers(hits: BounceMaterials, groups?: boolean) {
    return (
      hits.storageBuffers(groups) +
      Number(!!this.temporal) +
      Number(this.reflections?.mode === "screen-first") +
      Number(!!this.probe)
    );
  }

  // Unsupported combinations retain the whole inline path. In particular
  // media can contribute on a miss, and probes must count every traversal.
  private queueIssue(hits: BounceMaterials, buffers: number, slots: number): HybridStats["materialBinningReason"] {
    if (!this.queue) return "inline";
    if (this.reflections) return "reflection-mode";
    if (this.probe) return "counters";
    if (this.radiance) return "radiance-cache";
    if (hits.media.count) return "media";
    if (hits.dispersive) return "dispersion";
    const target = this.renderer.getRenderTarget();
    const { width, height } = target ?? this.renderer.getDrawingBufferSize(this.queueSize);
    const stride = this.half ? 2 : 1;
    return this.queue.blocker(
      buffers, slots, Math.ceil(width / stride), Math.ceil(height / stride), this.materialBinning === undefined
    );
  }

  private prepareVisibility(hits: BounceMaterials, stats: HybridStats, estimate?: TraceEstimate) {
    const groups = estimate?.groups;
    const limits = this.device.limits;
    const buffers = this.traceBuffers(hits, groups);
    if (buffers > limits.maxStorageBuffersPerShaderStage || hits.maxBytes > limits.maxStorageBufferBindingSize)
      return false;
    stats.materialBinningReason = this.materialBinning && !this.queue ? "inline" : null;
    hits.assemble(groups, this.diffuseBounces, this.bounceSamples[2], recommended => {
      if (!this.queue || !(this.materialBinning ?? recommended)) return false;
      // A tile owns one origin and one set of ray slots per cell. Neither
      // the compact repair dispatch nor a second glass origin fits that
      // layout. Preserve both receiver types on the inline path.
      if (this.repair || stats.thinReflections) {
        stats.materialBinningReason = this.repair ? "coverage-repair" : "thin-reflections";
        return false;
      }
      stats.materialBinningReason = this.queueIssue(hits, buffers, estimate?.slots ?? hits.slots);
      return !stats.materialBinningReason;
    });
    return true;
  }

  // Share the material decisions with render(), without advancing motion,
  // touching live geometry or recording a hidden render into the app target.
  async compileAsync(scene: THREE.Scene, camera: THREE.Camera) {
    const hits = new BounceMaterials(
      this.renderer,
      this.device,
      t => this.backend.get(t).texture,
      "hardware",
      false,
      false,
      this.hits
    );
    const preview = {
      hits,
      effects: new RayEffects(),
      particles: new ParticlePass(),
      groups: false,
      slots: 0,
      vertices: new Map<string, () => string>(),
    };
    const stats = emptyStats();
    try {
      const attachments = this.gather(scene, camera, stats, preview);
      if (hits.shadowLayers.overflow || !preview.slots || (!stats.lights && !this.sampling[2] && !this.bounce))
        return;
      if (!this.prepareVisibility(hits, stats, preview)) return;
      const variant = this.variant(hits, attachments.origins, stats, attachments.vertexMotion, preview.groups);
      await Promise.all([
        this.pipelines.compileAsync(variant.key, variant.code),
        this.particles.compileAsync(preview.particles),
        this.deformations.compileAsync(preview.vertices),
      ]);
    } finally {
      preview.effects.dispose();
      preview.particles.dispose();
      hits.dispose();
    }
  }

  private gather(scene: THREE.Scene, camera: THREE.Camera, stats: HybridStats, preview?: Preview) {
    const view = this.draws.collect(scene, camera, {
      stats,
      preview,
      hits: preview?.hits ?? this.hits,
      effects: preview?.effects ?? this.effects,
      particles: preview?.particles ?? this.particles,
      lights: preview ? [] : this.lights,
      params: preview ? this.params.slice() : this.params,
      inspector: preview ? undefined : this.inspector,
      origins: false,
      vertexMotion: false,
    });
    const { origins, vertexMotion } = view;
    if (stats.reflectionGuide) {
      const limits = this.device.limits;
      const count = 2 + Number(origins) + Number(vertexMotion);
      // Two sampled slots in the normal texture budget already cover motion
      // and the previous HDR view. Split and single-pass layouts use the same budget.
      const history = this.reflections?.reuse ? 2 : Number(this.raySampling === "adaptive" || !!this.radiance);
      const extra = history + Number(origins) + 1 - 2;
      if (count > limits.maxColorAttachments || count * 8 > limits.maxColorAttachmentBytesPerSample) {
        stats.reflectionGuideReason = "attachment-limit";
      } else if (extra > 0 && !view.hits.textures.reserveGuides(extra)) {
        stats.reflectionGuideReason = "texture-limit";
      }
      if (stats.reflectionGuideReason) stats.reflectionGuide = false;
    }
    const guide = stats.reflectionGuide;
    const extra = Number(stats.lights > 3 || (view.hits.tintedShadows && stats.lights > 0));
    // Only request both sampled bindings together. A device at its limit
    // keeps ordinary raster reflections without losing any scene maps.
    stats.thinReflections &&= this.traceGloss && !this.reflections && !this.temporal?.joint &&
      !scene.environmentNode &&
      this.device.limits.maxStorageTexturesPerShaderStage >= 4 + extra + Number(view.hits.media.scattering) &&
      view.hits.textures.reserveGuides(Number(origins) + Number(guide) + Number(this.raySampling === "adaptive" || !!this.radiance));
    if (!preview && this.thinReflections !== stats.thinReflections) {
      this.thinReflections = stats.thinReflections;
      this.group = undefined;
    }
    if (!preview && (this.origins !== origins || this.vertexMotion !== vertexMotion || this.guide !== guide)) {
      // Adding or removing a deforming mesh changes only a prepass
      // attachment. Preserve static receivers' independent guide textures.
      if (this.origins !== origins || this.guide !== guide) this.resetHistory();
      this.guide = guide;
      this.vertexMotion = vertexMotion;
      this.origins = origins;
      const old = this.gbuffer;
      this.gbuffer = normalTarget(origins, vertexMotion, guide);
      this.gbuffer.setSize(old.width, old.height);
      old.dispose();
      this.group = undefined;
    }
    view.hits.layout(this.device.limits.maxStorageBufferBindingSize);
    const background = !preview && this.backgroundCompile && !!this.renderer.getAnimationLoop?.();
    const pending = background ? this.pendingSurfaces(stats) : undefined;
    if (!preview) {
      view.pending = pending?.slots;
      this.draws.submit(camera, view);
    }
    return { origins, vertexMotion, background, pending };
  }

  // Only the surface switch may change. Check the rest of the shader and
  // all its resource bindings before leaving pending instances out of the
  // TLAS. A cached or completed request can use the full scene immediately.
  private pendingSurfaces(stats: HybridStats) {
    const { current, hits } = this;
    if (!current || hits.shadowLayers.overflow) return;
    const slots = hits.pendingSurfaces(current.dispatch);
    if (!slots) return;
    const estimate = this.draws.pendingLayout(hits);
    if (!this.prepareVisibility(hits, stats, estimate) || hits.dispatch?.layout !== current.dispatch.layout) return;
    const next = this.variant(hits, this.origins, stats, this.vertexMotion, estimate.groups);
    if (next.features !== current.features) return;
    if (this.pipelines.defer(next.key, next.code, this.draws.frame) === "pipeline-compiling") {
      return { key: next.key, slots };
    }
  }

  private receives(object: THREE.Object3D, material: THREE.Material) {
    if (this.warmup?.receives(object, material)) return true;
    if ((material as Surface).positionNode) material = this.deformations.source(material);
    return this.draws.receives(object, material);
  }

  private normalFor(object: THREE.Object3D, geometry: THREE.BufferGeometry, material: THREE.Material, deformed?: boolean) {
    const discards = this.hits.discards.size > 0 && this.hits.discards.has(material);
    return this.normals.get(
      material,
      geometry,
      Array.isArray((object as THREE.Mesh).material),
      this.temporal?.motion,
      discards,
      deformed === false ? undefined : this.deformations.prepass(object, material),
      object
    );
  }

  private drawNormals: Draw = (object, scene, camera, geometry, material, group, lights, clipping, id) => {
    if (!this.receives(object, material)) return;
    const deformed = this.deformations.has(object);
    const normal = this.normalFor(object, geometry, material, deformed);
    this.staged?.drawn(object, normal);
    const restore = mutePrepassCallbacks(object);
    try {
      if (deformed) {
        this.deformations.draw(
          this.renderer,
          object,
          scene,
          camera,
          geometry,
          material,
          group,
          lights,
          clipping,
          normal,
          id ?? "threeRT:normal"
        );
      } else this.renderer.renderObject(object, scene, camera, geometry, normal, group, lights, clipping, id);
    } finally {
      restore?.();
    }
  };

  private drawPanes: Draw = (object, scene, camera, geometry, material, group, lights, clipping, id) => {
    if (!this.draws.thinReceiver(object,material)) return;
    const discards = this.hits.discards.size > 0 && this.hits.discards.has(material);
    const guide = this.paneNormals.get(material,geometry,Array.isArray((object as THREE.Mesh).material),
      undefined,discards,undefined,object);
    const restore = mutePrepassCallbacks(object);
    try {
      this.renderer.renderObject(object,scene,camera,geometry,guide,group,lights,clipping,id ?? "threeRT:pane");
    } finally {
      restore?.();
    }
  };

  private stage(scene: THREE.Scene, camera: THREE.Camera, stats: HybridStats, draw: Draw, lit: boolean) {
    const { renderer, deformations, staged } = this;
    if (!staged || this.inspector?.visual) return draw;
    return staged.wrap(scene, camera, draw, lit, stats, (mesh, source, lights) => {
      const output = lit ? source : this.normalFor(mesh, mesh.geometry, source);
      const material = deformations.material(mesh, source, output);
      const previous = renderer.contextNode;
      try {
        if (lit && separateShadows(mesh, source, true)) renderer.contextNode = this.lighting!.raster.node;
        if (prepareNodeState(renderer, mesh, material, scene, camera, lights, lit ? "threeRT:lit" : "threeRT:normal"))
          return output;
      } finally {
        renderer.contextNode = previous;
      }
    });
  }

  private prepass(scene: THREE.Scene, camera: THREE.Camera, stats: HybridStats) {
    const { renderer, gbuffer, size } = this;
    const previous = renderer.getRenderTarget();
    const mrt = renderer.getMRT();
    if (previous) size.set(previous.width, previous.height);
    else renderer.getDrawingBufferSize(size);
    if (size.x !== gbuffer.width || size.y !== gbuffer.height) {
      gbuffer.setSize(size.x, size.y);
      for (const output of this.outputs) output.setSize(size.x, size.y, 1);
      this.group = undefined;
      for (const t of this.raw) t.destroy();
      this.raw.length = 0;
      this.chromaRaw?.destroy();
      this.chromaRaw = undefined;
      this.temporal?.resize();
      this.paneScratch?.destroy();
      this.paneScratch = undefined;
    }
    const { background, backgroundNode } = scene;
    const { autoClear, autoClearColor, autoClearDepth, contextNode } = renderer;
    if (this.dataSource !== contextNode || this.dataVersion !== contextNode.version) {
      const { getOutput, getShadow, getAO, getGI, ...coordinates } = flow(contextNode);
      this.dataContext = context(coordinates);
      this.dataSource = contextNode;
      this.dataVersion = contextNode.version;
    }
    const restore = mutePrepassCallbacks(scene);
    try {
      // Do not run application lighting or color grading on packed data.
      renderer.contextNode = this.dataContext!;
      scene.background = null;
      scene.backgroundNode = null;
      renderer.autoClear = renderer.autoClearColor = renderer.autoClearDepth = true;
      renderer.setMRT(normalMRT(this.origins, this.vertexMotion, this.guide));
      renderer.setRenderTarget(gbuffer);
      this.normals.begin(this.origins, this.vertexMotion, this.guide ? this.draws.reflectionSurfaces : undefined, true);
      renderer.setRenderObjectFunction(this.stage(scene, camera, stats, this.drawNormals, false));
      renderer.render(scene, camera);
      if (this.thinReflections) {
        const guide = this.paneGuide ??= normalTarget();
        guide.setSize(size.x,size.y);
        renderer.setMRT(paneMRT);
        renderer.setRenderTarget(guide);
        this.paneNormals.begin(false, false, undefined, true);
        renderer.setRenderObjectFunction(this.drawPanes);
        renderer.render(scene,camera);
      }
    } finally {
      restore?.();
      renderer.setRenderObjectFunction(null);
      this.normals.end(this.staged?.retained);
      this.paneNormals.end();
      renderer.setRenderTarget(previous);
      renderer.setMRT(mrt);
      renderer.autoClear = autoClear;
      renderer.autoClearColor = autoClearColor;
      renderer.autoClearDepth = autoClearDepth;
      renderer.contextNode = contextNode;
      scene.background = background;
      scene.backgroundNode = backgroundNode;
    }
  }

  private trace(scene: THREE.Scene, camera: THREE.Camera, stats: HybridStats, reusePipeline: boolean, color?: GPUTexture) {
    const { rays, device, renderer, backend, uniform, lights, params, position, gbuffer, size } = this;
    const batch = this.prepare(stats, reusePipeline);
    const { main: pipeline, indirectLight, resolveIrradiance, thinHorizontal, thinVertical, coverageRepair } = batch;
    const repair = coverageRepair ? this.repair : undefined;
    const adaptive = stats.raySampling === "adaptive";
    const earlyMotion = adaptive || !!resolveIrradiance || !!this.reflections?.reuse;
    stats.renderWidth = size.x;
    stats.renderHeight = size.y;
    stats.rayWidth = this.half ? Math.ceil(size.x / 2) : size.x;
    stats.rayHeight = this.half ? Math.ceil(size.y / 2) : size.y;
    depthTransform(camera, this.matrix).toArray(params);
    for (const [i, light] of lights.entries()) {
      if (i >= 3) {
        const at = this.withProjection.length + extraShadowStride * (i - 3);
        const extended = this.projectedParams;
        extended.fill(0, at, at + extraShadowStride);
        extended[at + 16] = this.hits.lightWriter.write(light, extended, at, at + 4, at + 8, at + 12);
        extended[at + 17] = this.hits.shadowLayers.light(light);
        continue;
      }
      params[28 + i] = this.hits.lightWriter.write(light, params, 16 + 4 * i, 40 + 4 * i, 72 + 4 * i, 84 + 4 * i);
    }
    this.sampling[0] = stats.lights;
    this.settings[3] = Math.min(lights.length, 3);
    // Keep the shadow budget independent from a large world-space camera.
    const far = (camera as THREE.PerspectiveCamera).far;
    params[63] = this.secondaryDistance ?? (Number.isFinite(far) ? clamp(far, 1000, 1e8) : 1000);
    if (camera instanceof THREE.OrthographicCamera) {
      camera.getWorldDirection(position).negate().toArray(params, 64);
      params[67] = 0;
    } else {
      camera.getWorldPosition(position).toArray(params, 64);
      params[67] = 1;
    }
    writeEnvironmentTint(params, scene, stats.tracedSky);
    const emission = this.hits.emissions?.finish() ?? false;
    if (!resolveIrradiance) this.radiance?.invalidate();
    else if (this.radiance!.lightingChanged(params, scene.environment, emission || this.hits.lightListsChanged)) {
      this.temporal!.invalidateLighting();
    }
    // A shadows-only pass has no secondary light list. Still track cuts
    // in the extra layers and restart their rotating half-resolution grid.
    stats.historyFrames = this.temporal?.prepare(
      params, scene, camera, renderer.getRenderTarget(),
      lights.length > 3 ? lights.slice(0, 3) : lights,
      !this.bounce && lights.length > 3 ? lights : this.hits.sceneLights,
      emission
    ) ?? 0;
    stats.localLightRegions = params[regionStart]-params[regionStart+3];
    stats.localMotionRegions = params[regionStart+3];
    stats.irradianceProbeBytes = this.temporal?.probes && !this.temporal.joint ? probeBytes : 0;
    const reflections = this.reflections;
    if (this.bounceSamples[1]) stats.reflectionMode = reflections?.mode ?? "hardware";
    if (reflections?.reuse) {
      if (color !== reflections.color) this.group = undefined;
      reflections.color = color;
      const medium = this.hits.media.fog || this.hits.media.count > 0;
      stats.reflectionHistoryReason = reflections.historyBlocker(color, stats.historyFrames, medium);
      stats.reflectionHistory = stats.reflectionHistoryReason === null;
      this.bounceSamples[3] = stats.reflectionHistory ? 1 : 0;
    }
    const projected = reflections?.reuse || this.hits.projectedLighting;
    if (projected)
      this.matrix
        .multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
        .toArray(this.projectedParams, params.length);
    device.queue.writeBuffer(uniform, 0, lights.length > 3 ? this.projectedParams : projected ? this.withProjection : params);
    // A joint provider receives noisy lighting and handles its own history.
    // Half-rate tracing still needs the edge-aware expansion to render size.
    const joint = !!this.temporal?.joint;
    const resolve = joint && !this.half ? undefined : this.resolve;
    if (!this.group || rays.version !== this.sceneVersion || joint !== this.joint) {
      this.joint = joint;
      const depth = backend.get(gbuffer.depthTexture!).texture;
      const shared: GPUBindGroupEntry[] = [
        { binding: 1, resource: depth.createView() },
        { binding: 2, resource: backend.get(gbuffer.texture).texture.createView() },
        { binding: 4, resource: { buffer: uniform } },
      ];
      if (this.temporal) shared.push({ binding: 28, resource: { buffer: this.temporal.motion.rows.buffer! } });
      if (this.guide)
        shared.push({ binding: reflectionBinding, resource: backend.get(gbuffer.textures.at(-1)!).texture.createView() });
      const trace: GPUBindGroupEntry[] = [...shared, { binding: 0, resource: rays as unknown as GPUBindingResource }];
      const filter: GPUBindGroupEntry[] = [...shared];
      if (this.origins) trace.push({ binding: 51, resource: backend.get(gbuffer.textures[1]).texture.createView() });
      if (this.scattering) {
        this.scattered.setSize(stats.rayWidth,stats.rayHeight,1);
        renderer.initTexture(this.scattered);
        trace.push({ binding: scatterBinding, resource: backend.get(this.scattered).texture.createView() });
      }
      if (this.thinReflections) {
        this.paneRadiance.setSize(stats.rayWidth,stats.rayHeight,1);
        renderer.initTexture(this.paneRadiance);
        const guide = this.paneGuide!;
        const normal = backend.get(guide.texture).texture.createView();
        const output = backend.get(this.paneRadiance).texture.createView();
        trace.push(
          { binding: thinBinding.depth, resource: backend.get(guide.depthTexture!).texture.createView() },
          { binding: thinBinding.normal, resource: normal },
          { binding: thinBinding.output, resource: output }
        );
        if (thinHorizontal && thinVertical) {
          this.paneScratch ??= device.createTexture({
            size: [stats.rayWidth,stats.rayHeight], format: "rgba16float",
            usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
          });
          const tmp = this.paneScratch.createView();
          const bind = (pass: GPUComputePipeline, from: GPUTextureView, to: GPUTextureView) =>
            device.createBindGroup({layout:pass.getBindGroupLayout(0),entries:[
              {binding:4,resource:{buffer:uniform}},
              {binding:thinBinding.normal,resource:normal},
              {binding:thinBinding.input,resource:from},
              {binding:thinBinding.output,resource:to},
            ]});
          this.paneHorizontal = bind(thinHorizontal,output,tmp);
          this.paneVertical = bind(thinVertical,tmp,output);
        }
      }
      this.hits.bind(trace);
      for (const [i, t] of this.outputs.entries()) {
        renderer.initTexture(t);
        this.outputTextures[i] = backend.get(t).texture;
      }
      if (this.vertexMotion)
        shared.push({
          binding: motionBinding,
          resource: backend.get(gbuffer.textures[1 + Number(this.origins)]).texture.createView(),
        });
      const targets = this.temporal?.bind(device, shared, this.outputTextures, adaptive) ?? this.outputTextures;
      this.temporal?.bindProbes(uniform, this.outputTextures);
      reflections?.bind(trace, depth, this.temporal?.velocity);
      if (earlyMotion && !reflections?.reuse)
        trace.push({ binding: 32, resource: this.temporal!.velocity!.createView() });
      if (resolveIrradiance) this.radiance!.bind(device, trace, resolveIrradiance);
      if (this.probe) trace.push({ binding: counterBinding, resource: { buffer: this.probe.buffer } });
      for (const [i, texture] of targets.entries()) {
        const output = texture.createView();
        const binding = [3, 7, 8][i];
        if (resolve) {
          this.raw[i] ??= device.createTexture({
            size: [stats.rayWidth, stats.rayHeight],
            format: i === 0 ? "rgba8unorm" : "rgba16float",
            usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
          });
          filter.push({ binding, resource: output }, { binding: binding + 2, resource: this.raw[i].createView() });
        }
        trace.push({ binding, resource: resolve ? this.raw[i].createView() : output });
      }
      if (this.colored) {
        this.chroma.setSize(size.x, size.y, this.shadowLayers);
        renderer.initTexture(this.chroma);
        let target = backend.get(this.chroma).texture;
        if (resolve) {
          this.chromaRaw ??= device.createTexture({
            size: [stats.rayWidth, stats.rayHeight, this.shadowLayers],
            format: "rgba8unorm",
            usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
          });
          filter.push(
            { binding: 48, resource: target.createView({ dimension: "2d-array" }) },
            { binding: 49, resource: this.chromaRaw.createView({ dimension: "2d-array" }) }
          );
          target = this.chromaRaw;
        }
        trace.push({ binding: 48, resource: target.createView({ dimension: "2d-array" }) });
      }
      this.repairBytes = repair?.bind(device, pipeline, size.x, size.y, trace, filter) ?? 0;
      this.filterGroup = resolve
        ? device.createBindGroup({ layout: resolve.getBindGroupLayout(0), entries: filter })
        : undefined;
      this.group = device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: trace,
      });
      this.sceneVersion = rays.version;
    }
    const encoder = device.createCommandEncoder();
    stats.deformationUploadBytes += this.deformations.updateFaces(encoder, this.hits);
    const dispatch = (p: GPUComputePipeline, group: GPUBindGroup, width: number, height: number) => {
      const compute = encoder.beginComputePass();
      compute.setPipeline(p);
      compute.setBindGroup(0, group);
      compute.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8));
      compute.end();
    };
    reflections?.encode(encoder, stats.reflectionHistory);
    stats.coverageRepairBytes = this.repairBytes;
    repair?.clear(encoder);
    if (this.probe) encoder.clearBuffer(this.probe.buffer);
    if (resolveIrradiance) this.radiance!.begin(encoder, stats.historyFrames);
    if (earlyMotion) this.temporal!.reprojectFirst(encoder, size.x, size.y);
    dispatch(pipeline, this.group, stats.rayWidth, stats.rayHeight);
    if (batch.traceHits) this.queue!.encode(encoder, batch, this.group, this.hits.slots, stats);
    else {
      this.queue?.dispose();
      if (indirectLight) dispatch(indirectLight, this.group, stats.rayWidth, stats.rayHeight);
    }
    if (resolveIrradiance) this.radiance!.resolve(encoder, resolveIrradiance);
    if (thinHorizontal && thinVertical) {
      dispatch(thinHorizontal,this.paneHorizontal!,stats.rayWidth,stats.rayHeight);
      dispatch(thinVertical,this.paneVertical!,stats.rayWidth,stats.rayHeight);
    }
    if (resolve && this.filterGroup) dispatch(resolve, this.filterGroup, size.x, size.y);
    repair?.trace(encoder, pipeline, indirectLight);
    this.temporal?.encode(encoder, this.outputTextures, earlyMotion);
    device.queue.submit([encoder.finish()]);
  }

  private context(original: Context, enabled: boolean) {
    const tracedEnvironment = this.params[96] !== 0;
    const media = this.hits.media;
    // Moving a car or switching on a lamp can change the set every frame.
    // With no raster shadows or external hooks, the unselected result is
    // exactly the analytic light's base colour. Route visibility by uniform
    // in this case; a raster fallback must still build its own shadow graph.
    const pool = this.draws.shadowCandidates;
    const routed = !enabled && pool.length > 0 && this.lights.length > 0 && !flow(original).getShadow;
    const candidates = routed ? pool : this.lights;
    let key = `${original.version},${tracedEnvironment},${media.cameraCount},${this.scattering},${this.thinReflections},${this.colored},${routed}`;
    for (let i = 0; i < candidates.length; i++) key += "," + candidates[i].id;
    if (!this.lighting || original !== this.previousContext || this.lightKey !== key) {
      const [mask, diffuse, specular] = this.outputs.map(t => textureLoad(t, ivec2(screenCoordinate)));
      const traceSky = !!this.diffuseBounces && tracedEnvironment;
      const traceSpecular = traceSky && !!this.bounceSamples[1];
      const lights = this.shadows ? candidates.slice() : [];
      const slots = routed ? lights.map(shadowSlot) : undefined;
      this.shadowSlots = slots;
      const channels = slots ? [] : [mask.r, mask.g, mask.b].map((energy, i) => {
        if (!this.colored || i >= lights.length) return vec3(energy);
        // Keep existing temporal filtering for each light's energy. Apply
        // spatially filtered chromaticity only to the corresponding light.
        const rgb = textureLoad(this.chroma, ivec2(screenCoordinate)).depth(int(i));
        const ratio = rgb.rgb.div(rgb.a.max(1 / 255));
        return rgb.a.greaterThan(0).select(ratio, vec3(1)).mul(energy);
      });
      // The RGB of each extra layer is already visibility, including
      // shadow intensity. Only the first three need temporal energy.
      for (let i = 3; !slots && i < lights.length; i++)
        channels.push(textureLoad(this.chroma, ivec2(screenCoordinate)).depth(int(i)).rgb);
      const layer = (slot: ReturnType<typeof shadowSlot>) => {
        // Even if a backend evaluates both branches, no texture or vector
        // load may use the unbound (-1) slot or read beyond the RGB mask.
        const index = slot.lessThan(int(0)).select(int(0), slot);
        const energy = vec3(slot.equal(int(0)).select(mask.r, slot.equal(int(1)).select(mask.g, mask.b)));
        if (!this.colored) return energy;
        const rgb = textureLoad(this.chroma, ivec2(screenCoordinate)).depth(index);
        const ratio = rgb.rgb.div(rgb.a.max(1 / 255));
        const primary = rgb.a.greaterThan(0).select(ratio, vec3(1)).mul(energy);
        return index.lessThan(int(3)).select(primary, rgb.rgb);
      };
      // r187 merges nested contexts by key, without chaining the callbacks.
      // Compose renderer hooks explicitly. Material-local hooks still win.
      const hooks = flow(original);
      const visibility = this.diffuseVisibility;
      const fogLight = this.scattering ? this.scattered : undefined;
      const half = this.half;
      // Shadows-only views allocate the visibility mask alone.
      const reflection = this.bounce ? specular.rgb.mul(this.specularVisibility) : vec3(0);
      const pane = this.thinReflections ? this.paneRadiance : undefined;
      const paneVisibility = this.specularVisibility;
      const draws = this.draws;
      const accepts = (b: Builder) => this.receives(b.object, b.material) && acceptsLighting(b.material);
      const make = (rasterShadows: () => boolean) => context({
        ...hooks,
        ...(this.bounce && {
          getGI(input: THREE.Node<"vec3"> | null, builder: Builder) {
            if (hooks.getGI) input = hooks.getGI(input, builder);
            if (pane && draws.thinReceiver(builder.object,builder.material)) {
              const reflected = replaceThinRadiance(pane,half,builder.camera instanceof THREE.OrthographicCamera,paneVisibility);
              return input ? input.add(reflected) : reflected;
            }
            if (!accepts(builder)) return input;
            // Three multiplies all indirect diffuse by AO. The traced term
            // has already accounted for visibility at both ends.
            let gi = diffuse.rgb.div(mask.a.max(0.01)).mul(visibility);
            if (traceSky) {
              const mat = builder.material as THREE.MeshStandardMaterial & THREE.MeshStandardNodeMaterial;
              if (mat.envMap || mat.envNode || builder.scene.environmentNode) return input;
              if (mat.isMeshStandardMaterial) {
                // getGI runs before LightingContextNode exists. Defer this
                // replacement until the environment has registered its lobes.
                const traced = gi;
                gi = Fn((b) => {
                  const ctx = b.context as unknown as { iblIrradiance: THREE.Node<"vec3">; radiance: THREE.Node<"vec3"> };
                  ctx.iblIrradiance.assign(traced);
                  // Hits and misses now sample the same lobe. Subtracting
                  // unfiltered sky from a different PMREM lobe leaves bright
                  // seams. Let Three apply its material BRDF once, here.
                  if (traceSpecular) ctx.radiance.assign(reflection.max(0));
                  return vec3(0);
                })();
              }
            }
            return input ? input.add(gi) : gi;
          },
          getOutput(input: THREE.Node<"vec4">, builder: Builder) {
            const mat = builder.material as THREE.MeshStandardMaterial & THREE.MeshStandardNodeMaterial;
            const finish = (color: THREE.Node<"vec4">) => {
              const air = media.camera(color, builder.object, mat, builder.camera);
              const lit = fogLight && builder.object instanceof THREE.Mesh && !builder.object.userData.threeRTComposite
                ? compositeFog(air,fogResolve(fogLight, half, builder.camera instanceof THREE.OrthographicCamera),mat) : air;
              const result = hooks.getOutput ? hooks.getOutput(lit, builder) : lit;
              // r187 resolves the shared output variable *before* getOutput.
              // With a custom outputNode, Three itself performs this write.
              if (builder.renderer.getMRT() && !mat.outputNode && result !== input) output.assign(result);
              return result;
            };
            if (traceSpecular || !accepts(builder) || !cameraReflection(mat, untracedEnvironment(builder.scene, tracedEnvironment)))
              return finish(input);
            const response = reflectionResponse(mat);
            return finish(vec4(input.rgb.add(specular.rgb.mul(response)).max(0), input.a));
          },
        }),
        getShadow(source: Shadow, builder: Builder) {
          const { light, baseColorNode, shadowColorNode } = source;
          const i = lights.indexOf(light);
          // Replace only this light's visibility. Do not multiply the final
          // image, other lights, emissive surfaces or the sky by a shadow.
          if (i < 0 || !accepts(builder)) {
            if (!rasterShadows()) return baseColorNode;
            return hooks.getShadow ? hooks.getShadow(source, builder) : shadowColorNode;
          }
          // r187 invokes the receive hook after shadow intensity and
          // transmission. Keep its TSL in the camera graph (per light).
          const m = builder.material as THREE.Material & {
            receivedShadowNode?: (shadow: THREE.Node<"vec3">) => THREE.Node<"vec3">;
          };
          const slot = slots?.[i];
          const factor = slot ? layer(slot) : channels[i];
          const lit = baseColorNode.mul(
            typeof m.receivedShadowNode === "function" ? vec3(m.receivedShadowNode(factor)) : factor
          );
          if (slot) return slot.lessThan(int(0)).select(baseColorNode, lit);
          // A built-in or application shadow context expects the analytic
          // light as input. Keep its cached raster shadow intact.
          if (!hooks.getShadow) return lit;
          const view = Object.create(source, { shadowColorNode: { value: lit } }) as Shadow;
          return hooks.getShadow(view, builder);
        },
        getAO(input: THREE.Node<"float"> | null, builder: Builder) {
          if (hooks.getAO) input = hooks.getAO(input, builder);
          return !accepts(builder) ? input : input ? input.mul(mask.a) : mask.a;
        },
      });
      this.lighting = { traced: new ShadowContext(make), raster: new ShadowContext(make) };
      this.lightKey = key;
      this.previousContext = original;
    }
    if (this.shadowSlots) {
      for (let i = 0; i < pool.length; i++) this.shadowSlots[i].value = this.lights.indexOf(pool[i]);
    }
    this.lighting.traced.update(enabled);
    this.lighting.raster.update(enabled);
    return this.lighting.traced.node;
  }

  viewIssue(camera: THREE.Camera): RasterReason | null {
    const { renderer } = this;
    const target = renderer.getRenderTarget();
    // Validate the receiver target, including pass nodes with extra outputs.
    if (
      target &&
      ((target.textures.length !== 1 && !renderer.getMRT()) ||
        target.depth !== 1 ||
        target.scissorTest ||
        (target.texture as THREE.CubeTexture).isCubeTexture ||
        renderer.getActiveCubeFace() ||
        renderer.getActiveMipmapLevel())
    )
      return "target";
    const v = target ? target.viewport : renderer.getViewport(this.viewport);
    const size = target ? this.size.set(target.width, target.height) : renderer.getSize(this.size);
    if (v.x || v.y || v.z !== size.x || v.w !== size.y || !size.x || !size.y) return "viewport";
    if (camera instanceof THREE.ArrayCamera) return "camera";
    return null;
  }

  render(scene: THREE.Scene, camera: THREE.Camera, stats: HybridStats): RasterReason | null {
    const { background, pending } = this.gather(scene, camera, stats);
    if (this.hits.shadowLayers.overflow) return "shadow-layers";
    if (!stats.instances) {
      if (!pending) {
        this.queue?.dispose();
        this.staged?.clear();
      }
      this.rays.build(); // release slots when the last eligible object disappears
      stats.instanceUpdates = this.rays.changes;
      return pending ? "pipeline-compiling" : "no-geometry";
    }
    if (!stats.lights && !this.sampling[2] && !this.bounce) return "no-effects";
    if (
      this.temporal &&
      (!this.temporal.motion.fits || this.temporal.motion.rows.bytes > this.device.limits.maxStorageBufferBindingSize)
    )
      return "storage-limit";
    if (!this.prepareVisibility(this.hits, stats)) return "storage-limit";
    let reusePipeline = !!pending;
    // A loader can add materials between compileAsync and the first draw.
    // Only defer when a subsequent frame can actually consume the result.
    if (background) {
      const variant = this.variant(this.hits, this.origins, stats);
      if (pending) {
        // A singular transform or a filtered shadow proxy can remove the
        // final group binding during submission. Never reuse a stale layout.
        if (variant.key !== pending.key) return "pipeline-compiling";
        stats.pendingPrograms = pending.slots.size;
      } else {
        const reason = this.pipelines.defer(variant.key, variant.code, this.draws.frame);
        if (reason) {
          // A pending surface may leave before the new switch is ready.
          // Keep the current dispatch without reporting any skipped meshes.
          if (
            reason !== "pipeline-compiling" ||
            this.current?.features !== variant.features ||
            !this.hits.canReuseForSubset(this.current.dispatch)
          ) return reason;
          reusePipeline = true;
        }
      }
    }
    stats.bounce = !!this.bounce;
    stats.diffuseBounces = this.bounceSamples[0] ? this.diffuseBounces ?? 1 : 0;
    stats.tracedSky = !!this.diffuseBounces && this.params[96] !== 0;
    if (this.particles.active) {
      const version = this.hits.version;
      this.particles.dispatch(this.hits.prepareParticles(this.device));
      if (version !== this.hits.version) this.group = undefined;
      stats.computedParticles = this.particles.dispatched;
      stats.particleUploadBytes = this.particles.bytes;
    }
    this.deformations.dispatch();
    stats.deformedVertices = this.deformations.dispatched;
    stats.deformationUploadBytes = this.deformations.bytes;
    const builds = this.rays.build();
    stats.blasBuilds = Math.max(0, builds);
    stats.blasRefits = this.rays.blasRefits ?? 0;
    stats.blasQualityRebuilds = this.rays.blasQualityRebuilds ?? 0;
    stats.blasSampled = this.rays.blasSampled ?? 0;
    stats.blasRebuilds = stats.blasBuilds - stats.blasRefits;
    stats.blasReused = (this.rays.blasCount ?? stats.blasBuilds) - stats.blasBuilds;
    stats.tlasRefit = this.rays.tlasRefit ?? false;
    stats.instanceUpdates = this.rays.changes;
    stats.tlasBuilt = builds >= 0 && this.rays.blasCount !== 0;
    const draw = (color?: GPUTexture) => this.draw(scene, camera, stats, reusePipeline, color);
    if (this.reconstruction) {
      this.reconstruction.render(
        camera,
        this.gbuffer,
        this.temporal,
        this.outputTextures,
        stats,
        draw,
        this.hits.media.fog || this.hits.media.count > 0
      );
    } else {
      draw();
    }
    this.draws.commit();
    return null;
  }

  // Auxiliary and primary cameras can use identical attachment formats and
  // lighting. Keep their render objects apart so switching the lighting
  // context does not tear down both sets of uniforms and shaders every frame.
  private drawLit: Draw = (object, scene, camera, geometry, material, group, lights, clipping, id) => {
    // A transparent receiver or a material-local light list can require
    // raster shadows even when all the scene's shadow lights are traced.
    const receives = this.receives(object, material);
    const { renderer } = this;
    const previous = renderer.contextNode;
    const separate = separateShadows(object, material, receives);
    const visual = this.inspector?.visual;
    const output = visual ? this.inspector!.color(object, material) : material;
    const deformed = this.deformations.has(object);
    const pass = visual ? "threeRT:coverage" : deformed || receives ? "threeRT:lit" : "threeRT:raster";
    const passId = id == null || (visual && !deformed) ? pass : pass + ":" + id;
    try {
      if (separate) renderer.contextNode = this.lighting!.raster.node;
      if (deformed) {
        this.deformations.draw(
          renderer,
          object,
          scene,
          camera,
          geometry,
          material,
          group,
          lights,
          clipping,
          output,
          passId
        );
      } else renderer.renderObject(object, scene, camera, geometry, output, group, lights, clipping, passId);
    } finally {
      if (separate) renderer.contextNode = previous;
    }
  };

  private draw(scene: THREE.Scene, camera: THREE.Camera, stats: HybridStats, reusePipeline: boolean, color?: GPUTexture) {
    const { renderer } = this;
    const original = renderer.contextNode;
    const enabled = renderer.shadowMap.enabled;
    const autoUpdate = scene.matrixWorldAutoUpdate;
    try {
      // SceneDraws.collect() already ran scene.updateMatrixWorld() when
      // matrixWorldAutoUpdate was enabled. Skip redundant scene-graph walks
      // in prepass(), thin-reflection prepass, and the primary camera draw.
      scene.matrixWorldAutoUpdate = false;
      // The same cutout and vertex graphs run in both camera passes. They
      // must see the same effective shadow state. Three's analytic lights
      // only invoke getShadow when shadows are enabled.
      if (stats.lights) renderer.shadowMap.enabled = true;
      const staged = this.staged;
      if (this.inspector?.visual) staged?.clear();
      else if (staged) {
        let key = `${original.id}/${original.version}/${this.gbuffer.texture.id}/${renderer.getMRT()?.id ?? ""}/${renderer.getRenderTarget()?.texture.id ?? ""}/${enabled}`;
        for (let i = 0; i < this.lights.length; i++) key += "/" + this.lights[i].id;
        staged.begin(scene, camera, key);
        this.deformations.forEachDraw((o, buffer) => {
          if (!Array.isArray(o.material) && this.draws.receives(o, o.material)) staged.consider(scene, o, buffer);
        });
      }
      this.prepass(scene, camera, stats);
      this.trace(scene, camera, stats, reusePipeline, color);
      renderer.contextNode = this.context(original, enabled);
      const before = this.warmup?.prepared ?? 0;
      const lit = this.warmup && !this.inspector?.visual ? this.warmup.wrap(scene, camera, this.drawLit, true) : this.drawLit;
      renderer.setRenderObjectFunction(this.stage(scene, camera, stats, lit, true));
      renderer.render(scene, camera);
      stats.prewarmedDraws = (this.warmup?.prepared ?? 0) - before;
      stats.active = true;
    } finally {
      scene.matrixWorldAutoUpdate = autoUpdate;
      this.staged?.end();
      renderer.setRenderObjectFunction(null);
      renderer.contextNode = original;
      renderer.shadowMap.enabled = enabled;
    }
  }

  resetHistory() {
    this.temporal?.reset();
    this.reconstruction?.reset();
  }

  dispose() {
    this.pipelines.dispose();
    this.staged?.clear();
    this.current = undefined;
    this.probe?.buffer.destroy();
    this.radiance?.dispose();
    this.queue?.dispose();
    this.repair?.dispose();
    this.reflections?.dispose();
    this.reconstruction?.dispose();
    this.temporal?.dispose();
    this.outputTextures.length = 0;
    this.scattered.dispose();
    this.paneRadiance.dispose();
    this.paneScratch?.destroy();
    this.paneGuide?.dispose();
    this.paneNormals.dispose();
    this.chroma.dispose();
    this.chromaRaw?.destroy();
    this.rays.destroy();
    this.deformations.dispose();
    this.effects.dispose();
    this.particles.dispose();
    this.draws.dispose();
    this.gbuffer.dispose();
    this.normals.dispose();
    for (const t of this.outputs) t.dispose();
    this.uniform.destroy();
    for (const t of this.raw) t.destroy();
    this.hits.dispose();
    this.lights.length = 0;
    this.shadowSlots = undefined;
    this.lighting = undefined;
    this.previousContext = undefined;
    this.group = undefined;
    this.filterGroup = undefined;
  }
}
