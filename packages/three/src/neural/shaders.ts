/// <reference types="@webgpu/types" />
// The same network in compute shaders, for devices that have WebGPU and no Neural Engine that can be reached: browsers.
// Tensors are slices of four channels, each a plane of vec4. 3 x 3 convolutions go through Winograd's transform (Lavin and
// Gray, "Fast Algorithms for Convolutional Neural Networks", 2015), which needs a fraction of the multiplications.

/** A network as `tools/neural/export.py` describes it: the shape of its U-Net, and where in the weights each tensor is. */
export interface Plan {
  ins: number; outs: number;
  /** Channels of each level, and its residual blocks on the way down and up. */
  cs: number[]; n: number[]; up: number[];
  /** Name: first byte in the weights, then the shape. */
  tensors: Record<string, [number, number[]]>;
}
interface Tensor { buffer: GPUBuffer; slices: number; width: number; height: number }
type Matrix = readonly (readonly number[])[];

// Patches of 4 x 4 pixels at a time from 6 x 6: 36 multiplications where there were 144.
const TILE = 4, SPAN = 6;
const KERNEL: Matrix = [[1 / 4, 0, 0], [-1 / 6, -1 / 6, -1 / 6], [-1 / 6, 1 / 6, -1 / 6], [1 / 24, 1 / 12, 1 / 6], [1 / 24, -1 / 12, 1 / 6], [0, 0, 1]];
const INTO: Matrix = [[4, 0, -5, 0, 1, 0], [0, -4, -4, 1, 1, 0], [0, 4, -4, -1, 1, 0], [0, -2, -1, 2, 1, 0], [0, 2, -1, -2, 1, 0], [0, 4, 0, -5, 0, 1]];
const BACK: Matrix = [[1, 1, 1, 1, 1, 0], [0, 1, -1, 2, -2, 0], [0, 1, 1, 4, 4, 0], [0, 1, -1, 8, -8, 1]];

const sum = (row: readonly number[], term: (i: number) => string) =>
  row.flatMap((v, i) => v === 0 ? [] : [v === 1 ? term(i) : v === -1 ? `-${term(i)}` : `F(${v}) * ${term(i)}`]).join(" + ").replaceAll("+ -", "- ");
/** `to` = m · from · mᵀ, written out without its zeros. */
function both(m: Matrix, from: string, to: string) {
  const n = m[0]!.length, lines: string[] = [];
  m.forEach((row, r) => { for (let x = 0; x < n; x++) lines.push(`let ${to}_${r}_${x} = ${sum(row, i => `${from}[${i * n + x}]`)};`); });
  m.forEach((_, r) => m.forEach((row, x) => lines.push(`${to}[${r * m.length + x}] = ${sum(row, i => `${to}_${r}_${i}`)};`)));
  return lines.join("\n    ");
}

/** What becomes of a convolution's result before it is written. */
type After = "" | "relu" | "softplus";
const AFTER: Record<After, string> = {
  "": "v", relu: "max(v, V(0))",
  // log(1 + e^v), in a form that half floats can hold.
  softplus: "max(v, V(0)) + V(log(1.0 + exp(-abs(vec4f(v)))))",
};

export class ShaderNetwork {
  readonly placement = { cpu: 0, gpu: 1, neuralEngine: 0 };
  readonly slots: readonly { index: number; input: GPUBuffer; output: GPUBuffer }[];
  readonly input: { channels: number; width: number; height: number; stride: number };
  readonly output: { channels: number; width: number; height: number; stride: number };
  private readonly device: GPUDevice;
  private readonly half: boolean;
  private readonly buffers: GPUBuffer[] = [];
  private readonly modules = new Map<string, Promise<GPUComputePipeline>>();
  /** What is dispatched for each slot, in order. */
  private readonly work: { pipeline: GPUComputePipeline; group: GPUBindGroup; size: [number, number, number] }[][] = [[], []];
  private readonly seen = [{ busy: false, run: 0, ms: 0 }, { busy: false, run: 0, ms: 0 }];
  private ticket = 0;
  private idle = 0;

  private constructor(device: GPUDevice, plan: Plan, width: number, height: number) {
    this.device = device;
    this.half = device.features.has("shader-f16");
    this.input = { channels: plan.ins, width, height, stride: width * 2 };
    this.output = { channels: plan.outs, width, height, stride: width * 2 };
    this.slots = [0, 1].map(index => ({ index, input: this.buffer(width * height * plan.ins * 2), output: this.buffer(width * height * plan.outs * 2) }));
  }

  static async load(device: GPUDevice, plan: Plan, weights: Uint8Array, width: number, height: number): Promise<ShaderNetwork> {
    const net = new ShaderNetwork(device, plan, width, height);
    try { await net.build(plan, weights); } catch (e) { net.destroy(); throw e; }
    return net;
  }

  private buffer(size: number) {
    const b = this.device.createBuffer({ label: "ThreeRT neural", size: Math.ceil(size / 16) * 16, usage: 0x80 | 0x08 | 0x04 });
    this.buffers.push(b);
    return b;
  }
  private tensor(channels: number, width: number, height: number): Tensor {
    const slices = Math.ceil(channels / 4);
    return { slices, width, height, buffer: this.buffer(slices * width * height * (this.half ? 8 : 16)) };
  }
  private numbers(values: Float32Array) {
    const b = this.buffer(values.length * (this.half ? 2 : 4));
    this.device.queue.writeBuffer(b, 0, (this.half ? halves(values) : values) as BufferSource);
    return b;
  }

  /** `names`: the storage buffers, the last one written and the others read. */
  private async step(slot: number, label: string, names: [name: string, type: string, buffer: GPUBuffer][], code: string, size: [number, number, number]) {
    const text = `${this.half ? "enable f16; alias F = f16;" : "alias F = f32;"} alias V = vec4<F>; alias M = mat4x4<F>;
  ${names.map(([name, type], i) => `@group(0) @binding(${i}) var<storage, ${i === names.length - 1 ? "read_write" : "read"}> ${name}: array<${type}>;`).join("\n  ")}
  ${code}`;
    let made = this.modules.get(text);
    if (!made) this.modules.set(text, made = this.device.createComputePipelineAsync({ label: `ThreeRT neural ${label}`, layout: "auto", compute: { module: this.device.createShaderModule({ label: `ThreeRT neural ${label}`, code: text }) } }));
    const work = { size } as (typeof this.work)[0][0];
    for (const list of slot < 0 ? this.work : [this.work[slot]!]) list.push(work);
    work.pipeline = await made;
    work.group = this.device.createBindGroup({ layout: work.pipeline.getBindGroupLayout(0), entries: names.map(([, , buffer], binding) => ({ binding, resource: { buffer } })) });
  }

  private async build(plan: Plan, weights: Uint8Array) {
    const { cs, n, up } = plan, levels = cs.length, fold = 2 ** (levels - 1), all: Promise<void>[] = [];
    const wide = this.input.width, high = Math.ceil(this.input.height / fold) * fold;
    const value = (name: string) => {
      const [at, shape] = plan.tensors[name] ?? [];
      if (at === undefined || !shape) throw Error(`the network's file does not have ${name}`);
      return { shape, data: floats(weights, at, shape.reduce((a, b) => a * b)) };
    };
    const kernel = (name: string) => ({ ...value(name + ".weight"), bias: value(name + ".bias").data });
    // The transformed input of whichever convolution is at work: as much as the largest of them needs.
    const patches = (channels: number, level: number) => Math.ceil(channels / 4) * Math.ceil(wide / 2 ** level / TILE) * Math.ceil(high / 2 ** level / TILE);
    const scratch = this.buffer(Math.max(patches(plan.ins, 0), ...cs.map(patches)) * SPAN * SPAN * (this.half ? 8 : 16));

    /** x → after(conv(x)), written to y or added to what is there. */
    const conv = (name: string, x: Tensor, y: Tensor, after: After = "", add = false) => {
      const { shape: [outs, ins], data, bias } = kernel(name) as unknown as { shape: [number, number, number, number]; data: Float32Array; bias: Float32Array };
      const a = x.slices, b = y.slices, nn = SPAN * SPAN, across = Math.ceil(x.width / TILE), down = Math.ceil(x.height / TILE);
      const u = new Float32Array(a * b * nn * 16), k = new Float64Array(SPAN * 3);
      for (let o = 0; o < outs; o++) for (let i = 0; i < ins; i++) {
        const w = (o * ins + i) * 9, to = ((o >> 2) * a + (i >> 2)) * nn;
        for (let r = 0; r < SPAN; r++) for (let c = 0; c < 3; c++) k[r * 3 + c] = KERNEL[r]![0]! * data[w + c]! + KERNEL[r]![1]! * data[w + 3 + c]! + KERNEL[r]![2]! * data[w + 6 + c]!;
        for (let r = 0; r < SPAN; r++) for (let c = 0; c < SPAN; c++)
          u[(to + r * SPAN + c) * 16 + (i & 3) * 4 + (o & 3)] = KERNEL[c]![0]! * k[r * 3]! + KERNEL[c]![1]! * k[r * 3 + 1]! + KERNEL[c]![2]! * k[r * 3 + 2]!;
      }
      const offsets = new Float32Array(b * 4); offsets.set(bias);
      all.push(this.step(-1, `${name} in`, [["x", "V", x.buffer], ["y", "V", scratch]], `
  @compute @workgroup_size(8, 4, 1) fn main(@builtin(global_invocation_id) id: vec3u) {
    if (id.x >= ${across}u || id.y >= ${down}u) { return; }
    var d: array<V, ${nn}>; var t: array<V, ${nn}>;
    let corner = vec2i(id.xy) * ${TILE} - 1; let plane = i32(id.z) * ${x.width * x.height};
    for (var j = 0; j < ${SPAN}; j++) { for (var i = 0; i < ${SPAN}; i++) {
      let p = corner + vec2i(i, j);
      if (p.x >= 0 && p.y >= 0 && p.x < ${x.width} && p.y < ${x.height}) { d[j * ${SPAN} + i] = x[plane + p.y * ${x.width} + p.x]; }
    } }
    ${both(INTO, "d", "t")}
    let to = ((id.y * ${across}u + id.x) * ${a}u + id.z) * ${nn}u;
    for (var i = 0u; i < ${nn}u; i++) { y[to + i] = t[i]; }
  }`, [Math.ceil(across / 8), Math.ceil(down / 4), a]));
      all.push(this.step(-1, name, [["x", "V", scratch], ["w", "M", this.numbers(u)], ["bias", "V", this.numbers(offsets)], ["y", "V", y.buffer]], `
  @compute @workgroup_size(8, 4, 1) fn main(@builtin(global_invocation_id) id: vec3u) {
    if (id.x >= ${across}u || id.y >= ${down}u) { return; }
    var s: array<V, ${nn}>; var t: array<V, ${TILE * TILE}>;
    let begin = (id.y * ${across}u + id.x) * ${a * nn}u; let kernel = id.z * ${a * nn}u;
    for (var k = 0u; k < ${a * nn}u; k += ${nn}u) {
      for (var i = 0u; i < ${nn}u; i++) { s[i] += w[kernel + k + i] * x[begin + k + i]; }
    }
    ${both(BACK, "s", "t")}
    let plane = id.z * ${y.width * y.height}u;
    for (var j = 0u; j < ${TILE}u; j++) { for (var i = 0u; i < ${TILE}u; i++) {
      let p = id.xy * ${TILE}u + vec2u(i, j);
      if (p.x < ${y.width}u && p.y < ${y.height}u) {
        let at = plane + p.y * ${y.width}u + p.x; let v = t[j * ${TILE}u + i] + bias[id.z];
        y[at] = ${AFTER[after]}${add ? " + y[at]" : ""};
      }
    } }
  }`, [Math.ceil(across / 8), Math.ceil(down / 4), b]));
    };
    /** Weights of a convolution whose cells do not overlap, `size` pixels wide. */
    const flat = (name: string, a: number, b: number, size: number) => {
      const { shape, data, bias } = kernel(name), [outs, ins] = shape as [number, number], w = new Float32Array(a * b * size * size * 16), offsets = new Float32Array(b * 4);
      for (let o = 0; o < outs; o++) for (let i = 0; i < ins; i++) for (let k = 0; k < size * size; k++)
        w[(((o >> 2) * a + (i >> 2)) * size * size + k) * 16 + (i & 3) * 4 + (o & 3)] = data[(o * ins + i) * size * size + k]!;
      offsets.set(bias);
      return [this.numbers(w), this.numbers(offsets)] as const;
    };
    const halve = (name: string, x: Tensor, y: Tensor) => {
      const [w, bias] = flat(name, x.slices, y.slices, 2);
      all.push(this.step(-1, name, [["x", "V", x.buffer], ["w", "M", w], ["bias", "V", bias], ["y", "V", y.buffer]], `
  @compute @workgroup_size(8, 8, 1) fn main(@builtin(global_invocation_id) id: vec3u) {
    if (id.x >= ${y.width}u || id.y >= ${y.height}u) { return; }
    var v = bias[id.z]; let kernel = id.z * ${x.slices * 4}u; let p = id.xy * 2u;
    for (var k = 0u; k < ${x.slices}u; k++) {
      let at = k * ${x.width * x.height}u + p.y * ${x.width}u + p.x; let m = kernel + k * 4u;
      v += w[m] * x[at] + w[m + 1u] * x[at + 1u] + w[m + 2u] * x[at + ${x.width}u] + w[m + 3u] * x[at + ${x.width + 1}u];
    }
    y[(id.z * ${y.height}u + id.y) * ${y.width}u + id.x] = v;
  }`, [Math.ceil(y.width / 8), Math.ceil(y.height / 8), y.slices]));
    };
    /** Twice as wide, and added to what came the short way. */
    const double = (name: string, x: Tensor, plus: Tensor, y: Tensor) => {
      const [w, bias] = flat(name, x.slices, y.slices, 1);
      all.push(this.step(-1, name, [["x", "V", x.buffer], ["w", "M", w], ["bias", "V", bias], ["plus", "V", plus.buffer], ["y", "V", y.buffer]], `
  @compute @workgroup_size(8, 8, 1) fn main(@builtin(global_invocation_id) id: vec3u) {
    if (id.x >= ${x.width}u || id.y >= ${x.height}u) { return; }
    var v = bias[id.z];
    for (var k = 0u; k < ${x.slices}u; k++) { v += w[id.z * ${x.slices}u + k] * x[(k * ${x.height}u + id.y) * ${x.width}u + id.x]; }
    let at = (id.z * ${y.height}u + id.y * 2u) * ${y.width}u + id.x * 2u;
    y[at] = plus[at] + v; y[at + 1u] = plus[at + 1u] + v; y[at + ${y.width}u] = plus[at + ${y.width}u] + v; y[at + ${y.width + 1}u] = plus[at + ${y.width + 1}u] + v;
  }`, [Math.ceil(x.width / 8), Math.ceil(x.height / 8), y.slices]));
    };

    const size = (i: number) => [wide / 2 ** i, high / 2 ** i] as const;
    const given = this.tensor(plan.ins, wide, high), made = this.tensor(plan.outs, wide, high);
    const at = cs.map((c, i) => this.tensor(c, ...size(i))), between = cs.map((c, i) => this.tensor(c, ...size(i)));
    const below = cs.slice(0, -1).map((c, i) => this.tensor(c, ...size(i)));
    // From planes of single numbers to slices, with the rows that fill the last cells left at zero.
    for (const s of this.slots) all.push(this.step(s.index, "in", [["x", "u32", s.input], ["y", "V", given.buffer]], `
  fn number(c: u32, p: vec2u) -> F { if (c >= ${plan.ins}u) { return F(0); } return F(unpack2x16float(x[((c * ${this.input.height}u + p.y) * ${wide}u + p.x) / 2u])[p.x % 2u]); }
  @compute @workgroup_size(8, 8, 1) fn main(@builtin(global_invocation_id) id: vec3u) {
    if (id.x >= ${wide}u || id.y >= ${high}u) { return; }
    var v = V(0); let c = id.z * 4u;
    if (id.y < ${this.input.height}u) { v = V(number(c, id.xy), number(c + 1u, id.xy), number(c + 2u, id.xy), number(c + 3u, id.xy)); }
    y[(id.z * ${high}u + id.y) * ${wide}u + id.x] = v;
  }`, [Math.ceil(wide / 8), Math.ceil(high / 8), given.slices]));
    conv("inp", given, at[0]!);
    const blocks = (path: string, count: number, x: Tensor, other: Tensor) => {
      for (let k = 0; k < count; k++) { conv(`${path}.${k}.a`, x, other, "relu"); conv(`${path}.${k}.b`, other, x, "", true); }
    };
    for (let i = 0; i < levels; i++) {
      blocks(`enc.${i}`, n[i]!, at[i]!, between[i]!);
      if (i < levels - 1) halve(`down.${i}`, at[i]!, at[i + 1]!);
    }
    let x = at[levels - 1]!;
    for (let i = levels - 2; i >= 0; i--) {
      double(`upc.${i}`, x, at[i]!, x = below[i]!);
      blocks(`dec.${i}`, up[i]!, x, between[i]!);
    }
    conv("out", x, made, "softplus");
    for (const s of this.slots) all.push(this.step(s.index, "out", [["x", "V", made.buffer], ["y", "u32", s.output]], `
  @compute @workgroup_size(8, 8, 1) fn main(@builtin(global_invocation_id) id: vec3u) {
    if (id.x >= ${wide / 2}u || id.y >= ${this.output.height}u || id.z >= ${plan.outs}u) { return; }
    let at = (id.z / 4u * ${high}u + id.y) * ${wide}u + id.x * 2u;
    y[(id.z * ${this.output.height}u + id.y) * ${wide / 2}u + id.x] = pack2x16float(vec2f(f32(x[at][id.z % 4u]), f32(x[at + 1u][id.z % 4u])));
  }`, [Math.ceil(wide / 16), Math.ceil(this.output.height / 8), plan.outs]));
    await Promise.all(all);
    this.modules.clear();
    // The first run is where a driver finishes its programs: not in a frame. The second says how long one takes.
    for (let i = 0; i < 2; i++) { this.run(this.slots[0]!); while (this.seen[0]!.busy) await this.device.queue.onSubmittedWorkDone(); }
  }

  run(slot: { index: number }): number {
    const mine = this.seen[slot.index]!, begun = performance.now();
    if (mine.busy) return 0;
    const run = ++this.ticket;
    mine.busy = true;
    const e = this.device.createCommandEncoder({ label: "ThreeRT neural" }), p = e.beginComputePass({ label: "ThreeRT neural" });
    for (const w of this.work[slot.index]!) { p.setPipeline(w.pipeline); p.setBindGroup(0, w.group); p.dispatchWorkgroups(...w.size); }
    p.end();
    this.device.queue.submit([e.finish()]);
    const over = () => { const now = performance.now(); Object.assign(mine, { busy: false, run, ms: now - Math.max(begun, this.idle) }); this.idle = now; };
    this.device.queue.onSubmittedWorkDone().then(over, over);
    return run;
  }
  state() { return this.seen; }
  destroy() { for (const b of this.buffers) b.destroy(); }
}

const word = new Float32Array(1), bits = new Uint32Array(word.buffer);
function halves(from: Float32Array) {
  const to = new Uint16Array(from.length);
  for (let i = 0; i < from.length; i++) {
    word[0] = from[i]!;
    const b = bits[0]!, sign = b >>> 16 & 0x8000, e = (b >>> 23 & 255) - 112, m = b & 0x7fffff;
    // (Rounding may carry into the exponent, which is then the right one.)
    to[i] = e >= 31 ? sign | 0x7bff : e > 0 ? sign | (e << 10 | m >> 13) + (m >> 12 & 1) : e > -11 ? sign | ((m | 0x800000) >> 13 - e) + ((m | 0x800000) >> 12 - e & 1) : sign;
  }
  return to;
}
/** Half floats as the file has them. */
function floats(file: Uint8Array, at: number, count: number) {
  const from = new DataView(file.buffer, file.byteOffset + at, count * 2), to = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const h = from.getUint16(i * 2, true), e = h >> 10 & 31, m = h & 1023;
    to[i] = (h & 0x8000 ? -1 : 1) * (e ? 2 ** (e - 15) * (1 + m / 1024) : m * 2 ** -24);
  }
  return to;
}
