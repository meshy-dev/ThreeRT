// Reconstruct a view at display resolution from smaller, jittered frames. Every output pixel keeps a running average
// of the samples that fell close to it, with their total weight, so a still picture converges to a supersampled one
// at the display's own resolution. This is the resolve of a view without a vendor's upscaler.
//
// The first pass runs at the size of the scene: the motion of the nearest surface around each sample, and whether
// what was there a frame ago is still in sight. The second one filters the samples onto the output grid.
import * as THREE from "three/webgpu";

/** Samples an output pixel can hold at rest. A longer memory converges further, and follows light more slowly. */
const MEMORY = 14;

const common = /* wgsl */ `
struct View {
  size: vec2f, outputSize: vec2f,
  jitter: vec2f, oldJitter: vec2f,
  // The lens: x scale, y scale, x shift, y shift. Then the two terms of the depth, now and before.
  lens: vec4f,
  depth: vec2f, oldDepth: vec2f,
  // Where a point of this view was in the previous one: its distance, and its clip coordinates.
  old: vec4f, oldX: vec4f, oldY: vec4f,
  reset: f32,
}
@group(0) @binding(0) var<uniform> view: View;
@vertex fn corner(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  return vec4f(vec2f(f32(i & 1u), f32(i >> 1u)) * 4.0 - 1.0, 0.0, 1.0);
}
`;

const surfaces = /* wgsl */ `${common}
@group(0) @binding(1) var depth: texture_depth_2d;
@group(0) @binding(2) var velocity: texture_2d<f32>;
@group(0) @binding(3) var before: texture_depth_2d;
// Either direction of the depth range. The far end of an endless one divides by zero.
fn away(z: f32, terms: vec2f) -> f32 {
  let d = terms.y / (z + terms.x);
  return select(1e6, d, d > 0.0 && d < 1e6);
}
@fragment fn surface(@builtin(position) at: vec4f) -> @location(0) vec4f {
  let last = vec2i(view.size) - 1;
  let p = vec2i(at.xy);
  let own = away(textureLoad(depth, p, 0), view.depth);
  var near = own;
  var far = own;
  var nearest = p;
  for (var j = -1; j <= 1; j++) {
    for (var i = -1; i <= 1; i++) {
      let q = clamp(p + vec2i(i, j), vec2i(0), last);
      let d = away(textureLoad(depth, q, 0), view.depth);
      if (d < near) { near = d; nearest = q; }
      far = max(far, d);
    }
  }
  let motion = textureLoad(velocity, nearest, 0).xy * vec2f(0.5, -0.5);
  let uv = (at.xy + view.jitter) / view.size;
  // The previous view can have had another size.
  let oldSize = vec2f(textureDimensions(before));
  let old = (uv - motion) * oldSize - view.oldJitter - 0.5;
  // The range of distances seen here has to meet the one that was there. A layer that is only next to this sample
  // can leave its color in the history: the color bounds of the second pass deal with that.
  let q = vec2i(floor(old));
  var oldNear = 1e6;
  var oldFar = 0.0;
  for (var j = 0; j < 2; j++) {
    for (var i = 0; i < 2; i++) {
      let d = away(textureLoad(before, clamp(q + vec2i(i, j), vec2i(0), vec2i(oldSize) - 1), 0), view.oldDepth);
      oldNear = min(oldNear, d);
      oldFar = max(oldFar, d);
    }
  }
  let ndc = uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0);
  let here = vec4f((ndc + view.lens.zw) / view.lens.xy, -1.0, 1.0 / own);
  let expected = dot(view.old, here);
  let gap = max(near * expected - oldFar, oldNear - far * expected) / max(near * expected, 1e-4);
  let known = (1.0 - smoothstep(0.02, 0.08, gap)) * (1.0 - view.reset);
  // How far this went by itself, in pixels of the output, apart from what the camera's own motion explains.
  let there = vec4f((ndc + view.lens.zw) / view.lens.xy, -1.0, 1.0 / near);
  let still = (ndc - vec2f(dot(view.oldX, there), dot(view.oldY, there)) / max(dot(view.old, there), 1e-4)) * vec2f(0.5, -0.5);
  return vec4f(motion, known, length((motion - still) * view.outputSize));
}
`;

// Average in a space where one bright sample does not outweigh all others, and bound along luma and chroma.
const encoding = /* wgsl */ `
fn encode(c: vec3f) -> vec3f {
  let rgb = c / (1.0 + dot(c, vec3f(0.2126, 0.7152, 0.0722)));
  return vec3f(dot(rgb, vec3f(0.25, 0.5, 0.25)), rgb.r - rgb.b, rgb.g - 0.5 * (rgb.r + rgb.b));
}
`;

const samples = /* wgsl */ `${common}${encoding}
@group(0) @binding(1) var scene: texture_2d<f32>;
@group(0) @binding(2) var motions: texture_2d<f32>;
@group(0) @binding(3) var history: texture_2d<f32>;
@group(0) @binding(4) var linear: sampler;
struct Resolved { @location(0) color: vec4f, @location(1) history: vec4f }

fn decode(c: vec3f) -> vec3f {
  let g = c.x + 0.5 * c.z;
  let m = c.x - 0.5 * c.z;
  let rgb = max(vec3f(m + 0.5 * c.y, g, m - 0.5 * c.y), vec3f(0.0));
  return rgb / max(1.0 - dot(rgb, vec3f(0.2126, 0.7152, 0.0722)), 1e-3);
}
// Catmull-Rom from five bilinear reads. Repeated linear filtering would blur whatever moves.
fn remember(uv: vec2f) -> vec4f {
  let p = uv * view.outputSize;
  let c = floor(p - 0.5) + 0.5;
  let f = p - c;
  let w0 = f * (-0.5 + f * (1.0 - 0.5 * f));
  let w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
  let w3 = f * f * (-0.5 + 0.5 * f);
  let w2 = 1.0 - w0 - w1 - w3;
  let w12 = w1 + w2;
  let a = (c - 1.0) / view.outputSize;
  let b = (c + w2 / w12) / view.outputSize;
  let d = (c + 2.0) / view.outputSize;
  let middle = textureSampleLevel(history, linear, b, 0.0);
  let sum = vec4f(middle.rgb, 1.0) * (w12.x * w12.y)
    + vec4f(textureSampleLevel(history, linear, vec2f(b.x, a.y), 0.0).rgb, 1.0) * (w12.x * w0.y)
    + vec4f(textureSampleLevel(history, linear, vec2f(a.x, b.y), 0.0).rgb, 1.0) * (w0.x * w12.y)
    + vec4f(textureSampleLevel(history, linear, vec2f(d.x, b.y), 0.0).rgb, 1.0) * (w3.x * w12.y)
    + vec4f(textureSampleLevel(history, linear, vec2f(b.x, d.y), 0.0).rgb, 1.0) * (w12.x * w3.y);
  return vec4f(sum.rgb / sum.w, middle.a);
}

@fragment fn resolve(@builtin(position) at: vec4f) -> Resolved {
  let last = vec2i(view.size) - 1;
  let uv = at.xy / view.outputSize;
  let p = uv * view.size - view.jitter;
  let base = floor(p);
  let f = p - base - 0.5;
  let motion = textureLoad(motions, clamp(vec2i(base), vec2i(0), last), 0);
  let past = uv - motion.xy;
  let inside = all(past >= vec2f(0.0)) && all(past <= vec2f(1.0));
  let speed = length(motion.xy * view.outputSize);
  let moving = saturate(speed * 0.5);
  // What moves by itself also turns and bends: its older samples show something else.
  let changing = saturate(motion.w * 0.4);
  // How much the closest sample of this frame says about this output pixel.
  let off = f * view.outputSize / view.size;
  let fresh = mix(exp(-2.0 * dot(off, off)), 0.5, moving);
  var old = vec4f(0.0);
  if (inside && motion.z > 0.0) {
    if (speed < 0.02) { old = textureLoad(history, vec2i(at.xy), 0); } else { old = remember(past); }
  }
  old.a *= motion.z;
  // Samples of a surface that just came into sight are alone. A wider filter hides their size and their aliasing.
  let tight = mix(1.1, 2.3, saturate(old.a * 0.3) * (1.0 - moving));
  var mean = vec3f(0.0);
  var square = vec3f(0.0);
  var low = vec3f(1e4);
  var high = vec3f(-1e4);
  var sharp = vec4f(0.0);
  var soft = vec4f(0.0);
  var alpha = 0.0;
  var around = 0.0;
  for (var j = -1; j <= 1; j++) {
    for (var i = -1; i <= 1; i++) {
      let texel = textureLoad(scene, clamp(vec2i(base) + vec2i(i, j), vec2i(0), last), 0);
      let c = encode(min(max(texel.rgb, vec3f(0.0)), vec3f(6e4)));
      let d = vec2f(f32(i), f32(j)) - f;
      let r = min(dot(d, d), 4.0);
      // Lanczos over two texels without its sine.
      let k = 0.4 * r - 1.0;
      let l = 0.25 * r - 1.0;
      let w = (1.5625 * k * k - 0.5625) * l * l;
      let g = exp(-tight * r);
      sharp += vec4f(c * w, w);
      soft += vec4f(c * g, g);
      alpha += texel.a * g;
      // The bounds follow the output pixel. Bounds of whole samples would show their squares.
      let near = exp(-0.9 * r);
      mean += c * near;
      square += c * c * near;
      around += near;
      low = min(low, c);
      high = max(high, c);
    }
  }
  mean /= around;
  let spread = sqrt(max(square / around - mean * mean, vec3f(0.0)));
  let width = spread * mix(1.9, 1.15, moving) + 1e-4;
  // At rest any color of the neighbourhood can be the right one: a line thinner than a sample is hit now and then.
  let lower = mix(min(low, mean - width), mean - width, moving);
  let upper = mix(max(high, mean + width), mean + width, moving);
  let bounded = clamp(old.rgb, lower, upper);
  let refused = abs(old.x - bounded.x) / (max(old.x, bounded.x) + 0.02);
  let memory = mix(mix(${MEMORY}.0, 4.0, saturate(speed * 0.1)), 0.0, changing);
  let weight = min(old.a, memory) * (1.0 - 0.95 * smoothstep(0.04, 0.3, refused));
  // Without a history the wide filter hides the size of the samples.
  let now = mix(soft.rgb / soft.w, clamp(sharp.rgb / sharp.w, low, high), saturate(weight * 0.4) * (1.0 - moving));
  let total = weight + fresh;
  var color = mix(bounded, now, fresh / max(total, 1e-3));
  if (!(all(abs(color) < vec3f(4.0)))) { color = now; }
  return Resolved(vec4f(decode(color), alpha / soft.w), vec4f(color, total));
}
`;

// Another resolve's picture as a history that has settled for a while.
const adoption = /* wgsl */ `${encoding}
@group(0) @binding(1) var picture: texture_2d<f32>;
@vertex fn corner(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  return vec4f(vec2f(f32(i & 1u), f32(i >> 1u)) * 4.0 - 1.0, 0.0, 1.0);
}
@fragment fn adopt(@builtin(position) at: vec4f) -> @location(0) vec4f {
  let c = textureLoad(picture, vec2i(at.xy), 0).rgb;
  return vec4f(encode(min(max(c, vec3f(0.0)), vec3f(6e4))), ${MEMORY / 2}.0);
}
`;

export interface SuperResolutionInput {
  color: GPUTexture;
  depth: GPUTexture;
  /** The change of normalized device coordinates, as three/tsl's velocity. */
  velocity: GPUTexture;
  output: GPUTexture;
  camera: THREE.PerspectiveCamera;
  /** The camera's projection without jitter. */
  projection: THREE.Matrix4;
  /** Of the samples, in input pixels. */
  dx: number;
  dy: number;
  reset: boolean;
  /** The previous frame, at whatever size it was drawn. */
  before: ResolvedView & { depth: GPUTexture };
  /** Another resolve drew the picture in the output. The average goes on from there. */
  adopt: boolean;
}

/** The camera of a resolved frame, and the offset of its samples in input pixels. */
export interface ResolvedView {
  view: THREE.Matrix4;
  projection: THREE.Matrix4;
  dx: number;
  dy: number;
}

export class SuperResolution {
  private readonly device: GPUDevice;
  private readonly view: GPUBuffer;
  private readonly params = new Float32Array(32);
  private readonly sampler: GPUSampler;
  private first?: GPURenderPipeline;
  private second?: GPURenderPipeline;
  private adopt?: GPURenderPipeline;
  private outputFormat?: GPUTextureFormat;
  private motions?: GPUTexture;
  private histories: GPUTexture[] = [];
  private groups: GPUBindGroup[] = [];
  private inputs: GPUTexture[] = [];
  private flip = 0;
  private readonly inverse = new THREE.Matrix4();

  constructor(device: GPUDevice) {
    this.device = device;
    this.view = device.createBuffer({ size: 128, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.sampler = device.createSampler({ minFilter: "linear", magFilter: "linear" });
  }

  render(input: SuperResolutionInput) {
    const { device, params: v } = this, { color, depth, velocity, output, camera, before: past, projection: { elements: p } } = input;
    this.resize(input);
    const before = this.flip;
    this.flip ^= 1;
    v[0] = color.width; v[1] = color.height;
    v[2] = output.width; v[3] = output.height;
    v[4] = input.dx; v[5] = input.dy;
    v[6] = past.dx; v[7] = past.dy;
    v[8] = p[0]!; v[9] = p[5]!; v[10] = p[8]!; v[11] = p[9]!;
    const lens = past.projection.elements;
    v[12] = p[10]!; v[13] = p[14]!;
    v[14] = lens[10]!; v[15] = lens[14]!;
    // The previous view's axes, read from this one.
    const old = this.inverse.multiplyMatrices(past.view, camera.matrixWorld).elements;
    for (let i = 0; i < 4; i++) {
      v[16 + i] = -old[4 * i + 2]!;
      v[20 + i] = lens[0]! * old[4 * i]! + lens[8]! * old[4 * i + 2]!;
      v[24 + i] = lens[5]! * old[4 * i + 1]! + lens[9]! * old[4 * i + 2]!;
    }
    v[28] = Number(input.reset);
    device.queue.writeBuffer(this.view, 0, v);
    const encoder = device.createCommandEncoder();
    const draw = (label: string, pipeline: GPURenderPipeline, targets: GPUTexture[], group: GPUBindGroup) => {
      const pass = encoder.beginRenderPass({
        label, colorAttachments: targets.map(t => ({ view: t.createView(), loadOp: "clear", storeOp: "store" })),
      });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      pass.draw(3);
      pass.end();
    };
    const first = this.first!, second = this.second!, now = this.flip;
    if (input.adopt && !input.reset) draw("ThreeRT adopted history", this.adopt!, [this.histories[before]!], device.createBindGroup({
      layout: this.adopt!.getBindGroupLayout(0), entries: [{ binding: 1, resource: output.createView() }],
    }));
    draw("ThreeRT surface motion", first, [this.motions!],
      this.group(0, () => [
        depth.createView({ aspect: "depth-only" }), velocity.createView(), past.depth.createView({ aspect: "depth-only" }),
      ], first));
    draw("ThreeRT super resolution", second, [output, this.histories[now]!],
      this.group(1 + before, () => [
        color.createView(), this.motions!.createView(), this.histories[before]!.createView(), this.sampler,
      ], second));
    device.queue.submit([encoder.finish()]);
  }

  private group(index: number, inputs: () => GPUBindingResource[], pipeline: GPURenderPipeline) {
    return this.groups[index] ??= this.device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [{ buffer: this.view }, ...inputs()].map((resource, binding) => ({ binding, resource })),
    });
  }

  private resize({ color, depth, velocity, output, before }: SuperResolutionInput) {
    const { device } = this, inputs = [color, depth, velocity, output, before.depth];
    if (inputs.every((t, i) => t === this.inputs[i])) return;
    this.inputs = inputs;
    this.groups = [];
    if (!this.first || output.format !== this.outputFormat) {
      this.outputFormat = output.format;
      const pipeline = (label: string, code: string, entryPoint: string, formats: GPUTextureFormat[]) => {
        const module = device.createShaderModule({ label, code });
        return device.createRenderPipeline({
          label, layout: "auto", vertex: { module, entryPoint: "corner" },
          fragment: { module, entryPoint, targets: formats.map(format => ({ format })) },
        });
      };
      this.first = pipeline("ThreeRT surface motion", surfaces, "surface", ["rgba16float"]);
      this.second = pipeline("ThreeRT super resolution", samples, "resolve", [output.format, "rgba16float"]);
      this.adopt = pipeline("ThreeRT adopted history", adoption, "adopt", ["rgba16float"]);
    }
    const texture = (width: number, height: number, format: GPUTextureFormat) => device.createTexture({
      size: [width, height], format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    const fits = (t: GPUTexture | undefined, { width, height }: GPUTexture) => t?.width === width && t.height === height;
    if (!fits(this.motions, color)) {
      this.motions?.destroy();
      this.motions = texture(color.width, color.height, "rgba16float");
    }
    if (!fits(this.histories[0], output)) {
      for (const t of this.histories) t.destroy();
      this.histories = [0, 1].map(() => texture(output.width, output.height, "rgba16float"));
    }
  }

  private release() {
    for (const t of [this.motions, ...this.histories]) t?.destroy();
  }

  dispose() {
    this.release();
    this.groups = [];
    this.view.destroy();
  }
}
