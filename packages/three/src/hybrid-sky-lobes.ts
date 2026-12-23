/// <reference types="@webgpu/types" />
// The environment as a surface reflects it: averaged over lobes of every
// width. A ray reads one direction of the sky. A path that ends at a surface
// needs the light of a whole lobe instead, and this answers with one sample.
//
// The average is taken over the same sky the rays find, in the world, with its
// rotation and its colour profile. Only the intensity stays outside, so fading
// a sky costs nothing.
import { gradientFloats, gradientStart, gradientWGSL } from "./hybrid-environment.ts";

const SIDE = 128;
// GGX lobes of roughness 0 to 1, then the cosine lobe of a matte surface.
const GLOSSY = 5;
const LEVELS = GLOSSY + 1;
const basisStart = 100, basisFloats = 12;
const floats = basisFloats + gradientFloats;

/** Mip levels of the lobes, read with cubeAt. The first cube of the hit textures holds them. */
export const skyLobesWGSL = /* wgsl */ `
const MATTE_LOBE = ${GLOSSY}.0;
fn glossyLobe(roughness: f32) -> f32 { return saturate(roughness) * ${GLOSSY - 1}.0; }
fn skyLobe(d: vec3f, lobe: f32) -> vec3f {
  if (params.env.x == 0.0) { return vec3f(0); }
  return cubeAt(-1.0, d, lobe).rgb * params.env.y;
}
`;

const faceWGSL = /* wgsl */ `
fn faceDirection(face: u32, texel: vec2u, side: u32) -> vec3f {
  let p = (vec2f(texel) + 0.5) / f32(side) * 2.0 - 1.0;
  switch face {
    case 0u: { return normalize(vec3f(1.0, -p.y, -p.x)); }
    case 1u: { return normalize(vec3f(-1.0, -p.y, p.x)); }
    case 2u: { return normalize(vec3f(p.x, 1.0, p.y)); }
    case 3u: { return normalize(vec3f(p.x, -1.0, -p.y)); }
    case 4u: { return normalize(vec3f(p.x, -p.y, 1.0)); }
    default: { return normalize(vec3f(-p.x, -p.y, -1.0)); }
  }
}
`;

// An exact average of the texels below, so a sun of a single texel keeps its
// energy whatever the size of the map.
const reduceWGSL = /* wgsl */ `
@group(0) @binding(0) var image: texture_2d_array<f32>;
@group(0) @binding(1) var reduced: texture_storage_2d_array<rgba16float, write>;
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(reduced);
  if (any(id.xy >= size)) { return; }
  let scale = vec2f(textureDimensions(image)) / vec2f(size);
  let low = vec2f(id.xy) * scale;
  let high = vec2f(id.xy + 1u) * scale;
  let last = min(vec2u(ceil(high)), textureDimensions(image));
  var sum = vec4f(0);
  for (var y = u32(low.y); y < last.y; y++) {
    for (var x = u32(low.x); x < last.x; x++) {
      let texel = vec2f(f32(x), f32(y));
      let covered = max(vec2f(0), min(high, texel + 1.0) - max(low, texel));
      sum += vec4f(textureLoad(image, vec2u(x, y), id.z, 0).rgb, 1) * covered.x * covered.y;
    }
  }
  textureStore(reduced, id.xy, id.z, vec4f(min(sum.rgb / sum.w, vec3f(65504)), 1));
}
`;

// Matches environment() at a ray that leaves the scene (hybrid-bounce.ts).
const worldWGSL = (cube: boolean) => /* wgsl */ `
struct Params { envBasis: mat3x4f, horizon: vec4f, forwardTint: vec4f, forwardDirection: vec3f, skyMotion: f32 }
@group(0) @binding(0) var image: ${cube ? "texture_cube" : "texture_2d"}<f32>;
@group(0) @binding(1) var world: texture_storage_2d_array<rgba16float, write>;
@group(0) @binding(2) var linearSampler: sampler;
@group(0) @binding(3) var<uniform> params: Params;
${gradientWGSL}
${faceWGSL}
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let d = faceDirection(id.z, id.xy, ${SIDE}u);
  let local = (params.envBasis * d).xyz;
  ${cube ? "let at = vec3f(-local.x, local.yz);" :
    "let at = vec2f(atan2(local.z, local.x) / 6.28318531 + 0.5, asin(clamp(local.y, -1.0, 1.0)) / 3.14159265 + 0.5);"}
  let light = textureSampleLevel(image, linearSampler, at, 0.0).rgb * skyMultiplier(d);
  textureStore(world, id.xy, id.z, vec4f(clamp(light, vec3f(0), vec3f(65504)), 1));
}
`;

const shrinkWGSL = /* wgsl */ `
@group(0) @binding(0) var image: texture_2d_array<f32>;
@group(0) @binding(1) var smaller: texture_storage_2d_array<rgba16float, write>;
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= textureDimensions(smaller))) { return; }
  var sum = vec3f(0);
  for (var i = 0u; i < 4u; i++) { sum += textureLoad(image, id.xy * 2u + vec2u(i & 1u, i >> 1u), id.z, 0).rgb; }
  textureStore(smaller, id.xy, id.z, vec4f(sum / 4.0, 1));
}
`;

// Importance sampling with a texel as wide as each sample's share of the lobe
// (Krivanek and Colbert, "Real-time Shading with Filtered Importance Sampling").
const lobeWGSL = /* wgsl */ `
@group(0) @binding(0) var world: texture_cube<f32>;
@group(0) @binding(1) var lobe: texture_storage_2d_array<rgba16float, write>;
@group(0) @binding(2) var linearSampler: sampler;
const PI = 3.14159265;
const SAMPLES = 128u;
${faceWGSL}
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let side = textureDimensions(lobe).x;
  if (any(id.xy >= vec2u(side))) { return; }
  let n = faceDirection(id.z, id.xy, side);
  let level = firstTrailingBit(${SIDE}u / side);
  if (level == 0u) {
    textureStore(lobe, id.xy, id.z, textureSampleLevel(world, linearSampler, n, 0.0));
    return;
  }
  let matte = level == ${GLOSSY}u;
  let roughness = f32(level) / ${GLOSSY - 1}.0;
  let a2 = pow(roughness, 4.0);
  let t = normalize(cross(select(vec3f(1, 0, 0), vec3f(0, 1, 0), abs(n.y) < 0.9), n));
  let b = cross(n, t);
  var sum = vec4f(0);
  for (var i = 0u; i < SAMPLES; i++) {
    let u = vec2f((f32(i) + 0.5) / f32(SAMPLES), f32(reverseBits(i)) * 2.3283064e-10);
    let phi = 2.0 * PI * u.x;
    var cosine: f32;
    var density: f32;
    if (matte) {
      cosine = sqrt(1.0 - u.y);
      density = cosine / PI;
    } else {
      // Three's convention too: the view, the normal and the reflection agree.
      let k = (a2 - 1.0) * u.y + 1.0;
      let half2 = (1.0 - u.y) / k;
      cosine = 2.0 * half2 - 1.0;
      let d = (a2 - 1.0) * half2 + 1.0;
      density = a2 / (4.0 * PI * d * d);
    }
    if (cosine <= 0.0) { continue; }
    let sine = sqrt(max(0.0, 1.0 - cosine * cosine));
    let direction = t * (sine * cos(phi)) + b * (sine * sin(phi)) + n * cosine;
    let texels = 6.0 * f32(${SIDE * SIDE}) / (4.0 * PI * f32(SAMPLES) * density);
    let light = textureSampleLevel(world, linearSampler, direction, max(0.0, 0.5 * log2(texels) + 1.0)).rgb;
    sum += vec4f(light, 1) * select(cosine, 1.0, matte);
  }
  textureStore(lobe, id.xy, id.z, vec4f(sum.rgb / sum.w, 1));
}
`;

type Step = { pipeline: GPUComputePipeline; group: GPUBindGroup; width: number; height: number; layers: number };

export class SkyLobes {
  readonly texture: GPUTexture;
  private readonly device: GPUDevice;
  private readonly world: GPUTexture;
  private readonly uniform: GPUBuffer;
  readonly sampler: GPUSampler;
  private readonly pipelines = new Map<string, GPUComputePipeline>();
  private readonly profile = new Float32Array(floats);
  private reduced?: GPUTexture;
  private source?: GPUTexture;
  private revision = "";
  private reduce?: Step;
  private steps: Step[] = [];

  constructor(device: GPUDevice) {
    this.device = device;
    const cube = (label: string) => device.createTexture({
      label, size: [SIDE, SIDE, 6], mipLevelCount: LEVELS, format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
    });
    this.world = cube("ThreeRT sky");
    this.texture = cube("ThreeRT sky lobes");
    this.uniform = device.createBuffer({
      label: "ThreeRT sky", size: floats * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.sampler = device.createSampler({ addressModeU: "repeat", magFilter: "linear", minFilter: "linear", mipmapFilter: "linear" });
  }

  /** `revision` names the contents of the source. A target that changes on the GPU has none. */
  update(encoder: GPUCommandEncoder, source: GPUTexture, revision: string | undefined, params: Float32Array) {
    const same = this.source === source && revision !== undefined && this.revision === revision;
    let still = same;
    for (let i = 0; i < floats; i++) {
      // The last word of the profile belongs to the camera's background.
      const value = i === floats - 1 ? 0 : params[i < basisFloats ? basisStart + i : gradientStart + i - basisFloats]!;
      if (this.profile[i] !== value) { this.profile[i] = value; still = false; }
    }
    if (still) return;
    if (this.source !== source) this.bind(source);
    this.revision = revision ?? "";
    this.device.queue.writeBuffer(this.uniform, 0, this.profile);
    const pass = encoder.beginComputePass({ label: "ThreeRT sky" });
    for (const step of same ? this.steps : [this.reduce!, ...this.steps]) {
      pass.setPipeline(step.pipeline);
      pass.setBindGroup(0, step.group);
      pass.dispatchWorkgroups(Math.ceil(step.width / 8), Math.ceil(step.height / 8), step.layers);
    }
    pass.end();
  }

  private bind(source: GPUTexture) {
    const cube = source.depthOrArrayLayers === 6, layers = cube ? 6 : 1;
    const width = Math.min(source.width, cube ? SIDE : 4 * SIDE), height = Math.min(source.height, cube ? SIDE : 2 * SIDE);
    const old = this.reduced;
    if (!old || old.width !== width || old.height !== height || old.depthOrArrayLayers !== layers) {
      old?.destroy();
      this.reduced = this.device.createTexture({
        label: "ThreeRT reduced environment", size: [width, height, layers], format: "rgba16float",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
      });
    }
    const reduced = this.reduced!;
    const layered = (texture: GPUTexture, baseMipLevel = 0) =>
      texture.createView({ dimension: "2d-array", baseMipLevel, mipLevelCount: 1 });
    this.source = source;
    this.reduce = this.step("reduce", reduceWGSL, [layered(source), layered(reduced)], width, height, layers);
    this.steps = [this.step(cube ? "cube" : "map", worldWGSL(cube),
      [reduced.createView({ dimension: cube ? "cube" : "2d" }), layered(this.world), this.sampler, { buffer: this.uniform }], SIDE, SIDE, 6)];
    for (let level = 1; level < LEVELS; level++) {
      const side = SIDE >> level;
      this.steps.push(this.step("shrink", shrinkWGSL, [layered(this.world, level - 1), layered(this.world, level)], side, side, 6));
    }
    const world = this.world.createView({ dimension: "cube" });
    for (let level = 0; level < LEVELS; level++) {
      const side = SIDE >> level;
      this.steps.push(this.step("lobe", lobeWGSL, [world, layered(this.texture, level), this.sampler], side, side, 6));
    }
  }

  private step(name: string, code: string, resources: GPUBindingResource[], width: number, height: number, layers: number): Step {
    const label = "ThreeRT sky " + name;
    let pipeline = this.pipelines.get(name);
    if (!pipeline) {
      pipeline = this.device.createComputePipeline({
        label, layout: "auto", compute: { module: this.device.createShaderModule({ label, code }), entryPoint: "main" },
      });
      this.pipelines.set(name, pipeline);
    }
    const group = this.device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0), entries: resources.map((resource, binding) => ({ binding, resource })),
    });
    return { pipeline, group, width, height, layers };
  }

  dispose() {
    this.texture.destroy();
    this.world.destroy();
    this.uniform.destroy();
    this.reduced?.destroy();
  }
}
