// What a network gets and what it gives. A model file says it, so that a picture that was captured for the training and one
// that is drawn in a game go through the same shader.

import type { Plan } from "./shaders.ts";

/** The inputs there are. `constant` ones are the same for the whole picture. */
export const SOURCES = {
  /** The picture as the renderer has it: linear light as log2(1 + 4 x) / 4. */
  color: 3,
  /** Of the same. */
  luminance: 1,
  albedo: 3,
  /** In the world. */
  normal: 3,
  /** In the world, metres from the model's `origin`. */
  position: 3,
  /** From the surface to the camera. */
  view: 3,
  roughness: 1,
  metalness: 1,
  /** Four numbers that materials choose (`neuralGuide`): the direction of a strand, what kind of surface this is. */
  guide: 4,
  /** As many as the application gives (`conditions`): where the sun is, how a thing is turned. */
  conditions: 0,
} as const;
export type Source = keyof typeof SOURCES;

/** An input at 1, 1/2 or 1/4 of the picture's width: each cell of 4 x 4 pixels has 16, 4 or 1 times its numbers. */
export interface Input { from: Source; scale: 1 | 2 | 4; count?: number }
export interface Layout {
  inputs: Input[];
  /** `position` is counted from here. */
  origin: [number, number, number];
  /** Taught on HybridRenderer's traced light. Without it the network gets what three.js draws by itself, with any renderer. */
  traced?: boolean;
}
export const CELL = 4;
/** What the view's five textures need of a WebGPU device beyond its defaults: `new WebGPURenderer({ requiredLimits: NEURAL_LIMITS })`. */
export const NEURAL_LIMITS = { maxColorAttachmentBytesPerSample: 40 };
/** The output: light that the albedo takes its share of, for every 2 x 2 pixels, and then light to add, for every pixel. */
export const OUTPUTS = 3 * (CELL / 2) ** 2 + 3 * CELL ** 2;

export const numbers = (i: Input) => i.from === "conditions" ? i.count ?? 0 : SOURCES[i.from];
export const channels = (l: Layout) => l.inputs.reduce((n, i) => n + numbers(i) * (i.from === "conditions" ? 1 : (CELL / i.scale) ** 2), 0);

const CONDITIONS = 16;
/** One file: eight bytes "THREERTN", the lengths of the three parts as 32-bit numbers, then JSON, network and weights. */
export interface ModelFile {
  layout: Layout; name: string; width: number; height: number; spec: Uint8Array; weights: Uint8Array;
  /** For compute shaders. Files from before they could run a network do not have it. */
  net?: Plan;
}
export function parseModel(file: ArrayBuffer | Uint8Array): ModelFile {
  const b = file instanceof Uint8Array ? file : new Uint8Array(file), head = new DataView(b.buffer, b.byteOffset, Math.min(20, b.byteLength));
  if (b.length < 20 || String.fromCharCode(...b.subarray(0, 8)) !== "THREERTN") throw Error("this is not a network for neural shading");
  const [json, spec, weights] = [8, 12, 16].map(i => head.getUint32(i, true)) as [number, number, number];
  if (20 + json + spec + weights !== b.length) throw Error("the network's file is not whole");
  const facts = JSON.parse(new TextDecoder().decode(b.subarray(20, 20 + json)));
  if ((facts as ModelFile).layout.inputs.some(i => i.from === "conditions" && numbers(i) > CONDITIONS)) throw Error(`a network can have ${CONDITIONS} conditions at most`);
  return { ...facts, spec: b.subarray(20 + json, 20 + json + spec), weights: b.subarray(20 + json + spec) };
}

const TEXTURES = ["color", "albedo", "normal", "position", "guide"] as const;
/** Puts the numbers of each cell of 4 x 4 pixels behind each other. Every invocation has two cells that lie side by side,
 *  since a word holds two half floats. */
export function packShader(l: Layout, width: number, height: number, stride: number): string {
  let at = 0;
  const body = l.inputs.map(i => {
    const n = numbers(i), first = at, steps = CELL / i.scale;
    if (i.from === "conditions") {
      at += n;
      return `for (var k = 0u; k < ${n}u; k++) { put(${first}u + k, vec2f(u.conditions[k / 4u][k % 4u])); }`;
    }
    at += n * steps * steps;
    const size = i.scale * i.scale;
    // In the order of PixelUnshuffle: all places of the first number, then those of the second.
    return `for (var sy = 0u; sy < ${steps}u; sy++) { for (var sx = 0u; sx < ${steps}u; sx++) {
      var a = vec4f(0); var b = vec4f(0);
      for (var y = 0u; y < ${i.scale}u; y++) { for (var x = 0u; x < ${i.scale}u; x++) {
        let o = vec2u(sx, sy) * ${i.scale}u + vec2u(x, y);
        a += ${i.from}Of(cell * ${CELL}u + o); b += ${i.from}Of((cell + vec2u(1, 0)) * ${CELL}u + o);
      } }
      for (var k = 0u; k < ${n}u; k++) { put(${first}u + k * ${steps * steps}u + sy * ${steps}u + sx, vec2f(a[k], b[k]) / ${size}.0); }
    } }`;
  }).join("\n    ");
  return `struct Frame { eye: vec4f, conditions: array<vec4f, 4> }
  ${TEXTURES.map((t, i) => `@group(0) @binding(${i}) var ${t}: texture_2d<f32>;`).join("\n  ")}
  @group(0) @binding(${TEXTURES.length}) var<uniform> u: Frame;
  @group(0) @binding(${TEXTURES.length + 1}) var<storage, read_write> tensor: array<u32>;
  var<private> cell: vec2u;
  fn put(channel: u32, v: vec2f) { tensor[(channel * ${height}u + cell.y) * ${stride / 4}u + cell.x / 2u] = pack2x16float(v); }
  fn at(t: texture_2d<f32>, p: vec2u) -> vec4f { return textureLoad(t, p, 0); }
  fn colorOf(p: vec2u) -> vec4f { return log2(1.0 + 4.0 * clamp(at(color, p), vec4f(0), vec4f(1e4))) / 4.0; }
  fn luminanceOf(p: vec2u) -> vec4f { return log2(1.0 + 4.0 * clamp(vec4f(dot(at(color, p).rgb, vec3f(0.2126, 0.7152, 0.0722))), vec4f(0), vec4f(1e4))) / 4.0; }
  fn albedoOf(p: vec2u) -> vec4f { return at(albedo, p); }
  fn normalOf(p: vec2u) -> vec4f { return at(normal, p); }
  fn positionOf(p: vec2u) -> vec4f { return at(position, p); }
  fn viewOf(p: vec2u) -> vec4f { let d = u.eye.xyz - at(position, p).xyz; return vec4f(d / max(length(d), 1e-4), 0); }
  fn roughnessOf(p: vec2u) -> vec4f { return at(normal, p).aaaa; }
  fn metalnessOf(p: vec2u) -> vec4f { return at(albedo, p).aaaa; }
  fn guideOf(p: vec2u) -> vec4f { return at(guide, p) * 2.0 - 1.0; }
  @compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3u) {
    cell = vec2u(id.x * 2u, id.y);
    if (cell.x >= ${width}u || cell.y >= ${height}u) { return; }
    ${body}
  }`;
}

/** The picture from a network's output and the albedo that it was made with. */
export function unpackShader(width: number, height: number, stride: number): string {
  return `@group(0) @binding(0) var albedo: texture_2d<f32>;
  @group(0) @binding(1) var<storage, read> tensor: array<u32>;
  @group(0) @binding(2) var picture: texture_storage_2d<rgba16float, write>;
  fn number(channel: u32, cell: vec2u) -> f32 {
    return unpack2x16float(tensor[(channel * ${height}u + cell.y) * ${stride / 4}u + cell.x / 2u])[cell.x % 2u];
  }
  fn light(p: vec2i) -> vec3f {
    let q = vec2u(clamp(p, vec2i(0), vec2i(${width * 2 - 1}, ${height * 2 - 1}))); let sub = (q.y % 2u) * 2u + q.x % 2u;
    return vec3f(number(sub, q / 2u), number(4u + sub, q / 2u), number(8u + sub, q / 2u));
  }
  @compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3u) {
    if (id.x >= ${width * CELL}u || id.y >= ${height * CELL}u) { return; }
    let cell = id.xy / ${CELL}u; let o = id.xy % ${CELL}u; let sub = 12u + o.y * ${CELL}u + o.x;
    // Between the four nearest: a pixel is a quarter of a step from the middle of its own pair of pairs.
    let near = vec2i(id.xy / 2u); let side = vec2i(id.xy % 2u) * 2 - 1;
    let lit = light(near) * 0.5625 + (light(near + vec2i(side.x, 0)) + light(near + vec2i(0, side.y))) * 0.1875 + light(near + side) * 0.0625;
    let add = vec3f(number(sub, cell), number(sub + 16u, cell), number(sub + 32u, cell));
    textureStore(picture, id.xy, vec4f(textureLoad(albedo, id.xy, 0).rgb * lit + add, 1));
  }`;
}
