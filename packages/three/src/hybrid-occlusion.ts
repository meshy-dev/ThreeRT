/// <reference types="@webgpu/types" />
// Ambient occlusion and one bounce of light at a fraction of the rays. Each
// frame samples one pixel of every 4×4 block, in a dispatch of its own: rays
// spread one to a 2×2 block inside the shadow dispatch would cost as much as a
// ray for all four, since a GPU traces a group of neighbouring invocations
// together. The block's pixel moves on every frame, and the temporal filter
// gathers sixteen of them.
//
// The bounce shades nothing. A ray that leaves the scene brings the sky's
// light. One that meets a surface the last frame showed brings the colour it
// had there, with its texture, lamps and shadows. For the rest it takes a grey
// wall under the sun and the sky. No material code is needed, which is what
// makes indirect light slow on a mobile GPU.
import type * as THREE from "three/webgpu";

export const occlusionBinding = 92;
export const previousColorBinding = 36;
export const skyMapBinding = 37;
export const wideBinding = 94;
const SKY_WIDTH = 64, SKY_HEIGHT = 32;

// Pixel of a 4×4 block: the 2×2 block turns every frame, the pixel inside it
// once more every four frames, so sixteen frames visit all of them.
export const occlusionWGSL = (light: boolean) => /* wgsl */ `
@group(0) @binding(${occlusionBinding}) var occlusionOut: texture_storage_2d<rgba32float, write>;
@group(0) @binding(${occlusionBinding}) var occlusionIn: texture_2d<f32>;
${light ? `
@group(0) @binding(7) var bounceOut: texture_storage_2d<rgba16float, write>;
@group(0) @binding(7) var diffuseOut: texture_storage_2d<rgba16float, write>;
@group(0) @binding(9) var diffuseIn: texture_2d<f32>;
@group(0) @binding(${previousColorBinding}) var previousColor: texture_2d<f32>;
@group(0) @binding(${skyMapBinding}) var skyMap: texture_2d<f32>;

fn skyAt(d: vec3f) -> vec3f {
  let l = (params.envBasis * d).xyz;
  let uv = vec2f(atan2(l.z, l.x) / (2.0 * PI) + 0.5, asin(clamp(l.y, -1.0, 1.0)) / PI + 0.5);
  let texel = min(vec2i(uv * vec2f(${SKY_WIDTH}.0, ${SKY_HEIGHT}.0)), vec2i(${SKY_WIDTH - 1}, ${SKY_HEIGHT - 1}));
  return textureLoad(skyMap, texel, 0).rgb * skyMultiplier(d) * params.env.y;
}

// The ray's direction and whether it got away, in the 24 bits a float32 holds exactly. Below zero is no sample.
fn packRay(d: vec3f, open: bool) -> f32 {
  let o = d.xy / (abs(d.x) + abs(d.y) + abs(d.z));
  let e = select(o, (1.0 - abs(o.yx)) * select(vec2f(-1), vec2f(1), o >= vec2f(0)), d.z < 0.0);
  let q = vec2u(round((e * 0.5 + 0.5) * 2047.0));
  return f32(q.x | (q.y << 11u) | (u32(open) << 22u));
}
fn unpackRay(w: f32) -> vec4f {
  let bits = u32(max(w, 0.0));
  let e = vec2f(vec2u(bits, bits >> 11u) & vec2u(2047u)) / 2047.0 * 2.0 - 1.0;
  var d = vec3f(e, 1.0 - abs(e.x) - abs(e.y));
  if (d.z < 0.0) { d = vec3f((1.0 - abs(d.yx)) * select(vec2f(-1), vec2f(1), d.xy >= vec2f(0)), d.z); }
  return vec4f(normalize(d), f32(bits >> 22u));
}

// What the last frame showed of a point, or a negative alpha.
fn seenBefore(point: vec3f) -> vec4f {
  let none = vec4f(0, 0, 0, -1);
  let size = textureDimensions(depth);
  if (params.historyValid.w == 0.0 || any(textureDimensions(previousColor) != size)) { return none; }
  let clip = params.clipFromWorld * vec4f(point, 1);
  if (clip.w <= 0.0) { return none; }
  let p = vec2i(floor((clip.xy / clip.w * vec2f(0.5, -0.5) + 0.5) * vec2f(size)));
  if (any(p < vec2i(0)) || any(p >= vec2i(size))) { return none; }
  let z = textureLoad(depth, p, 0);
  if (z >= 1.0) { return none; }
  let delta = unproject(p, size, z).xyz - point;
  // Three pixels' width at this distance: a surface at a grazing angle is far from its pixel's centre.
  let reach = 6.0 * clip.w * length(params.worldFromClip[1].xyz) / f32(size.y);
  if (dot(delta, delta) > reach * reach) { return none; }
  let before = params.prevClipFromWorld * vec4f(point, 1);
  let q = vec2i(floor((before.xy / before.w * vec2f(0.5, -0.5) + 0.5) * vec2f(size)));
  if (before.w <= 0.0 || any(q < vec2i(0)) || any(q >= vec2i(size))) { return none; }
  let color = textureLoad(previousColor, q, 0).rgb;
  // Also false for a NaN, which must not enter the loop from frame to frame.
  if (!all(color >= vec3f(0)) || !all(color < vec3f(65504))) { return none; }
  return vec4f(color, 1);
}

fn bounced(point: vec3f, d: vec3f) -> vec3f {
  let seen = seenBefore(point);
  if (seen.w > 0.0) { return seen.rgb; }
  var light = PI * 0.5 * skyAt(normalize(vec3f(-d.x, abs(d.y) + 0.5, -d.z)));
  if (params.sampling.x > 0.0 && params.lights[0].w == 0.0 && any(params.intensities[0].rgb > vec3f(0))) {
    let sun = normalize(params.lights[0].xyz);
    var query: ray_query;
    rayQueryInitialize(&query, scene, RayDesc(0x84u, shadowMask(0u), 0.0, params.settings.z, point - d * 0.02, sun));
    rayQueryProceed(&query);
    // The surface turns towards the ray. Half of such a hemisphere faces the sun on average.
    let facing = 0.5 - 0.5 * dot(sun, d);
    if (rayQueryGetCommittedIntersection(&query).kind == 0u) { light += 0.6 * facing * params.intensities[0].rgb; }
  }
  return 0.3 / PI * light;
}
` : ""}
fn occlusionPixel(cell: vec2i, size: vec2u) -> vec2i {
  let turn = u32(params.radii.w);
  let block = 0x9cu >> (2u * (turn & 3u));
  let inner = 0x9cu >> (2u * (((turn >> 2u) + turn) & 3u));
  let offset = vec2i(vec2u(block, block >> 1u) & vec2u(1u)) * 2 + vec2i(vec2u(inner, inner >> 1u) & vec2u(1u));
  return min(cell * 4 + offset, vec2i(size) - 1);
}

// xyz = the point in the world, w = its visibility or its ray, or -1 for the sky.
@compute @workgroup_size(8, 8)
fn occlude(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(depth);
  if (any(id.xy >= textureDimensions(occlusionOut))) { return; }
  let pixel = occlusionPixel(vec2i(id.xy), size);
  let z = textureLoad(depth, pixel, 0);
  let material = receiver(pixel);
  var result = vec4f(0, 0, 0, -1);
  ${light ? "var incoming = vec3f(0);\n  var cosine = 1.0;" : ""}
  if (z < 1.0 && material.w >= 0.0) {
    let world = unproject(pixel, size, z);
    let normal = normalize(material.xyz);
    let origin = world.xyz + normal * receiverBias(world, normal, size);
    ${light ? `let xy = disk(0u, 1u, id.xy, 3u);
    // At one, the ray would lie in the surface.
    cosine = sqrt(max(0.01, 1.0 - dot(xy, xy)));
    let d = normalize(basis(normal) * vec3f(xy, cosine));
    var query: ray_query;
    rayQueryInitialize(&query, scene, RayDesc(0x80u, 2u, 0.0, params.up.w, origin, d));
    rayQueryProceed(&query);
    let hit = rayQueryGetCommittedIntersection(&query);
    if (hit.kind == 0u) { incoming = skyAt(d); }
    else { incoming = bounced(origin + d * hit.t, d); }
    // One bright pixel must not light its whole neighbourhood.
    let level = max(incoming.r, max(incoming.g, incoming.b));
    incoming *= min(1.0, 12.0 / max(level, 1e-6));
    result = vec4f(world.xyz, packRay(d, hit.kind == 0u));`
    : "result = vec4f(world.xyz, ambient(origin, normal, id.xy, u32(params.sampling.z)));"}
  }
  textureStore(occlusionOut, id.xy, result);
  ${light ? "textureStore(bounceOut, id.xy, vec4f(incoming, cosine));" : ""}
}
${light ? `
// The light around a sample, from about a hundred rays that landed on the same surface: along the rows of the grid,
// then along its columns. Nine rays are enough for a pixel that has seen sixteen frames. One that has just come into
// the picture takes this, or a single bright ray would be a square on a dark wall. rgb = light, a = share of sky.
@group(0) @binding(${wideBinding}) var wideIn: texture_2d<f32>;
fn widen(cell: vec2i, axis: vec2i, first: bool) -> vec4f {
  let here = textureLoad(occlusionIn, cell, 0);
  if (here.w < 0.0) { return vec4f(0); }
  let size = textureDimensions(depth);
  let last = vec2i(textureDimensions(occlusionIn)) - 1;
  let n = normalize(receiver(occlusionPixel(cell, size)).xyz);
  let slope = f32(size.y) / max(0.001, (params.clipFromWorld * vec4f(here.xyz, 1)).w);
  var sum = vec4f(0);
  var total = 0.0;
  for (var i = -5; i <= 5; i++) {
    let c = cell + axis * i;
    if (any(c < vec2i(0)) || any(c > last)) { continue; }
    let tap = textureLoad(occlusionIn, c, 0);
    if (tap.w < 0.0) { continue; }
    let plane = dot((tap.xyz - here.xyz) * slope, n) / 3.0;
    let same = saturate(dot(n, normalize(receiver(occlusionPixel(c, size)).xyz)));
    let w = exp2(-0.08 * f32(i * i) - plane * plane) * pow(same, 8.0);
    var light = textureLoad(diffuseIn, c, 0);
    if (first) { light.a = unpackRay(tap.w).w; }
    sum += light * w;
    total += w;
  }
  return sum / max(total, 1e-6);
}
@compute @workgroup_size(8, 8)
fn widenRows(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= textureDimensions(occlusionIn))) { return; }
  textureStore(bounceOut, id.xy, widen(vec2i(id.xy), vec2i(1, 0), true));
}
@compute @workgroup_size(8, 8)
fn widenColumns(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= textureDimensions(occlusionIn))) { return; }
  textureStore(bounceOut, id.xy, widen(vec2i(id.xy), vec2i(0, 1), false));
}` : ""}
`;

// In the resolve, at pixel p with its position and normal: the nearest nine
// samples, weighted by their distance on the screen and to the local plane.
export const occlusionTaps = (light: boolean) => /* wgsl */ `{
    var occluded = vec2f(0);
    ${light ? `var glow = vec3f(0);
    var total = 0.0;
    // One for a pixel without a history, zero for one that has seen twelve frames.
    let young = 1.0 - smoothstep(2.0, 12.0, textureLoad(velocity, p, 0).z);
    var wide = vec4f(0);
    var wideTotal = 0.0;
    let mirror = reflect(normalize(surface.xyz * params.eye.w - params.eye.xyz), n);` : ""}
    let last = vec2i(textureDimensions(occlusionIn)) - 1;
    for (var y = -1; y <= 1; y++) {
      for (var x = -1; x <= 1; x++) {
        let cell = clamp(p / 4 + vec2i(x, y), vec2i(0), last);
        let tap = textureLoad(occlusionIn, cell, 0);
        let delta = (tap.xyz - surface.xyz) * slope;
        let plane = dot(delta, n);
        let away = vec2f(occlusionPixel(cell, size) - p);
        // The small second term keeps the closest sample where none lies on the plane.
        let w = select(0.0, exp2(-0.03 * dot(away, away) - plane * plane) + 1e-4 / (1.0 + dot(delta, delta)), tap.w >= 0.0);
        ${light ? `// Weigh the ray for this pixel's normal: the relief of a wall shows in the light it catches.
        let ray = unpackRay(tap.w);
        let light = textureLoad(diffuseIn, cell, 0);
        let facing = w * clamp(dot(ray.xyz, n) / light.a, 0.02, 2.0);
        glow += light.rgb * facing;
        total += facing;
        if (young > 0.0) {
          wide += textureLoad(wideIn, cell, 0) * w;
          wideTotal += w;
        }
        // The sky a gloss sees is around the mirror's direction. A narrower lobe would leave one ray to speak for all.
        occluded += vec2f(ray.w, 1.0) * facing * (max(dot(ray.xyz, mirror), 0.0) + 0.1);` : "occluded += vec2f(tap.w, 1.0) * w;"}
      }
    }
    masks.a = select(1.0, occluded.x / occluded.y, occluded.y > 1e-9);
    ${light ? `// A spire or a branch in front of the sky can have no sample at all.
    var incident = select(0.6 * skyAt(n), glow / total, total > 1e-9);
    if (wideTotal > 1e-9) {
      incident = mix(incident, wide.rgb / wideTotal, young);
      masks.a = mix(masks.a, wide.a / wideTotal, young);
    }
    textureStore(diffuseOut, p, vec4f(PI * incident, 1));` : ""}
  }`;

// In the accumulation at pixel p with its history at q. Nine rays say little
// about the range of the light: ask the wide estimate too, and leave the
// history room, more upwards.
export const bounceHistoryWGSL = /* wgsl */ `{
    let now = textureLoad(diffuseIn, p, 0).rgb;
    let around = PI * textureLoad(wideIn, p / 4, 0).rgb;
    var lo = min(now, around);
    var hi = max(now, around);
    let edge = vec2i(size) - 1;
    for (var i = 0; i < 4; i++) {
      let c = textureLoad(diffuseIn, clamp(p + array<vec2i, 4>(vec2i(0, 5), vec2i(0, -5), vec2i(5, 0), vec2i(-5, 0))[i], vec2i(0), edge), 0).rgb;
      lo = min(lo, c);
      hi = max(hi, c);
    }
    let old = clamp(textureLoad(previousDiffuse, q, 0).rgb, 0.5 * lo, 2.0 * hi + 0.01);
    // Longer than a shadow's history: sixteen frames are only one visit to every pixel of a block.
    let steady = select(0.0, min(1.0 - 1.0 / max(1.0, v.z), 0.97), params.history.z > 0.0);
    textureStore(diffuseOut, p, vec4f(mix(now, old, steady), 1));
  }`;

// Averages of the environment map, large enough for a cosine lobe and small
// enough that one ray's texel stands for its surroundings.
const reduceWGSL = /* wgsl */ `
@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var target_: texture_storage_2d<rgba16float, write>;
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let size = vec2f(textureDimensions(source));
  var sum = vec3f(0);
  for (var y = 0u; y < 8u; y++) {
    for (var x = 0u; x < 8u; x++) {
      let uv = (vec2f(id.xy) + (vec2f(f32(x), f32(y)) + 0.5) / 8.0) / vec2f(${SKY_WIDTH}.0, ${SKY_HEIGHT}.0);
      sum += min(textureLoad(source, vec2i(uv * size), 0).rgb, vec3f(100.0));
    }
  }
  textureStore(target_, id.xy, vec4f(sum / 64.0, 1));
}
`;

export class SkyMap {
  private readonly device: GPUDevice;
  private pipeline?: GPUComputePipeline;
  private source?: GPUTexture;
  private version = -1;
  private map?: GPUTexture;

  constructor(device: GPUDevice) { this.device = device; }

  /** An environment this can read: an equirectangular map. */
  static accepts(env: THREE.Texture | null | undefined, equirect: readonly number[]) {
    return !!env && !(env as THREE.CubeTexture).isCubeTexture && equirect.includes(env.mapping);
  }

  update(env: THREE.Texture, texture: GPUTexture) {
    const { device } = this;
    this.map ??= device.createTexture({
      label: "ThreeRT sky", size: [SKY_WIDTH, SKY_HEIGHT], format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
    });
    if (this.source === texture && this.version === env.version) return this.map;
    this.source = texture;
    this.version = env.version;
    this.pipeline ??= device.createComputePipeline({
      label: "ThreeRT sky", layout: "auto",
      compute: { module: device.createShaderModule({ label: "ThreeRT sky", code: reduceWGSL }), entryPoint: "main" },
    });
    const encoder = device.createCommandEncoder(), pass = encoder.beginComputePass();
    pass.setPipeline(this.pipeline);
    pass.setBindGroup(0, device.createBindGroup({ layout: this.pipeline.getBindGroupLayout(0), entries: [
      { binding: 0, resource: texture.createView({ baseMipLevel: 0, mipLevelCount: 1 }) },
      { binding: 1, resource: this.map.createView() },
    ] }));
    pass.dispatchWorkgroups(SKY_WIDTH / 8, SKY_HEIGHT / 8);
    pass.end();
    device.queue.submit([encoder.finish()]);
    return this.map;
  }

  dispose() {
    this.map?.destroy();
    this.map = this.source = undefined;
  }
}
