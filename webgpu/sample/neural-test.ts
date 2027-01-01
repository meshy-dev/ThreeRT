// A network on the Neural Engine between two passes of the GPU: what a compute pass writes arrives, what the network writes
// is where a later pass reads it, and runs that overlap keep their own slots.
/// <reference types="@webgpu/types" />
import * as T from "three/webgpu";
import { texture } from "three/tsl";
import { HybridRenderer } from "@threert/three/hybrid";
import { enableNeuralShading, ShaderNetwork, type Plan } from "@threert/three/neural";
import { affine, passing } from "./neural-models.ts";


declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __native: { sys: { exit(code: number): void } };
function check(ok: unknown, reason: string): asserts ok { if (!ok) throw Error(reason); }
const bytes = (text: string) => Uint8Array.from(atob(text), c => c.charCodeAt(0));
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));

const { spec, weights } = affine;
const half = (h: number) => { const e = h >> 10 & 31, m = h & 1023; return (h >> 15 ? -1 : 1) * (e ? 2 ** (e - 15) * (1 + m / 1024) : 2 ** -24 * m); };

async function buffers() {
  const device = await (await navigator.gpu.requestAdapter())!.requestDevice() as GPUDevice & { neural?: any };
  if (!device.neural) { console.log("neural checks skipped: no Neural Engine here"); return; }
  await device.neural.load(bytes(spec).slice(0, 64), bytes(weights)).then(() => { throw Error("a broken network was accepted"); }, () => {});
  const model = await device.neural.load(bytes(spec), bytes(weights));
  const { channels, width, height, stride } = model.input;
  check(channels === 4 && width === 100 && height === 54 && stride >= 200, "shape " + JSON.stringify(model.input));
  // Two half floats to a word.
  const fill = device.createComputePipeline({ layout: "auto", compute: { module: device.createShaderModule({ code: `
    @group(0) @binding(0) var<storage, read_write> x: array<u32>;
    @group(0) @binding(1) var<uniform> u: vec4u;
    @compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id: vec3u) {
      let v = f32(id.x * 2u + id.y + id.z * 7u + u.x) / 64.0;
      x[(id.z * ${height}u + id.y) * ${stride / 4}u + id.x] = pack2x16float(vec2f(v, v + 1.0 / 64.0));
    }` }) } });
  const read = device.createBuffer({ size: stride * height * channels, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const runs = model.slots.map((slot: any, i: number) => {
    const u = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(u, 0, new Uint32Array([i * 1000, 0, 0, 0]));
    const e = device.createCommandEncoder(), p = e.beginComputePass();
    p.setPipeline(fill);
    p.setBindGroup(0, device.createBindGroup({ layout: fill.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: slot.input } }, { binding: 1, resource: { buffer: u } }] }));
    p.dispatchWorkgroups(width / 2, height, channels);
    p.end();
    device.queue.submit([e.finish()]);
    return model.run(slot);
  });
  check(runs.join() === "1,2,3", "runs " + runs);
  check(model.run(model.slots[2]) === 0, "a busy slot was taken again");
  while (model.state().some((s: any) => s.busy)) await next();
  for (const [i, slot] of model.slots.entries()) {
    const e = device.createCommandEncoder();
    e.copyBufferToBuffer(slot.output, 0, read, 0, read.size);
    device.queue.submit([e.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const y = new Uint16Array(read.getMappedRange());
    let worst = 0;
    for (let c = 0; c < channels; c++) for (let v = 0; v < height; v++) for (let h = 0; h < width; h++)
      worst = Math.max(worst, Math.abs(half(y[(c * height + v) * model.output.stride / 2 + h]!) - (2 * (h + v + c * 7 + i * 1000) / 64 + c)));
    read.unmap();
    check(worst < 0.07, `slot ${i} is off by ${worst}`);
  }
  model.destroy();
  return true;
}

/** The network in compute shaders against the same sums one by one, with a height that its levels do not divide evenly. */
async function shaders() {
  const adapter = (await navigator.gpu.requestAdapter())!, device = await adapter.requestDevice({ requiredFeatures: adapter.features.has("shader-f16") ? ["shader-f16"] : [] });
  const plan: Plan = { ins: 6, outs: 5, cs: [8, 12, 16], n: [1, 1, 1], up: [1, 1], tensors: {} }, width = 24, height = 14;
  let seed = 7;
  const random = () => (seed = seed * 48271 % 2147483647) / 2147483647 - 0.5, toHalf = (v: number) => T.DataUtils.toHalfFloat(v), all: number[] = [], known = new Map<string, Float32Array>();
  const add = (name: string, outs: number, ins: number, size: number) => {
    for (const [end, shape] of [["weight", [outs, ins, size, size]], ["bias", [outs]]] as const) {
      const from = all.length, count = shape.reduce((a, b) => a * b);
      for (let i = 0; i < count; i++) all.push(toHalf(random() * (end === "bias" ? 0.4 : 2.4 / Math.sqrt(ins * size * size))));
      plan.tensors[`${name}.${end}`] = [from * 2, [...shape]];
      known.set(`${name}.${end}`, Float32Array.from(all.slice(from), half));
    }
  };
  const { ins, outs, cs, n, up } = plan, c = cs as [number, number, number];
  add("inp", c[0], ins, 3); add("out", outs, c[0], 3);
  cs.forEach((c, i) => { for (let k = 0; k < n[i]!; k++) for (const e of "ab") add(`enc.${i}.${k}.${e}`, c, c, 3); });
  up.forEach((count, i) => { add(`down.${i}`, c[i + 1]!, c[i]!, 2); add(`upc.${i}`, c[i]!, c[i + 1]!, 1); for (let k = 0; k < count; k++) for (const e of "ab") add(`dec.${i}.${k}.${e}`, c[i]!, c[i]!, 3); });
  const input = Uint16Array.from({ length: ins * width * height }, () => toHalf(random() * 2));

  interface Planes { d: Float32Array; c: number; w: number; h: number }
  const conv = (x: Planes, name: string, size: number, step: number): Planes => {
    const k = known.get(name + ".weight")!, bias = known.get(name + ".bias")!, y = { d: new Float32Array(bias.length * x.w / step * x.h / step), c: bias.length, w: x.w / step, h: x.h / step }, pad = size === 3 ? 1 : 0;
    for (let o = 0; o < y.c; o++) for (let v = 0; v < y.h; v++) for (let u = 0; u < y.w; u++) {
      let s = bias[o]!;
      for (let i = 0; i < x.c; i++) for (let b = 0; b < size; b++) for (let a = 0; a < size; a++) {
        const p = u * step + a - pad, q = v * step + b - pad;
        if (p >= 0 && q >= 0 && p < x.w && q < x.h) s += k[((o * x.c + i) * size + b) * size + a]! * x.d[(i * x.h + q) * x.w + p]!;
      }
      y.d[(o * y.h + v) * y.w + u] = s;
    }
    return y;
  };
  const blocks = (x: Planes, path: string, count: number) => {
    for (let k = 0; k < count; k++) {
      const a = conv(x, `${path}.${k}.a`, 3, 1);
      a.d = a.d.map(v => Math.max(0, v));
      const b = conv(a, `${path}.${k}.b`, 3, 1);
      x = { ...x, d: x.d.map((v, i) => v + b.d[i]!) };
    }
    return x;
  };
  const high = 16, filled = new Float32Array(ins * width * high);
  for (let i = 0; i < ins; i++) for (let j = 0; j < width * height; j++) filled[i * width * high + j] = half(input[i * width * height + j]!);
  const kept: Planes[] = [];
  let x = conv({ d: filled, c: ins, w: width, h: high }, "inp", 3, 1);
  for (let i = 0; i < cs.length; i++) { x = blocks(x, `enc.${i}`, n[i]!); if (i < cs.length - 1) { kept.push(x); x = conv(x, `down.${i}`, 2, 2); } }
  for (let i = cs.length - 2; i >= 0; i--) {
    const small = conv(x, `upc.${i}`, 1, 1), k = kept[i]!;
    x = blocks({ ...k, d: k.d.map((v, j) => v + small.d[Math.floor(j / (k.w * k.h)) * small.w * small.h + Math.floor(Math.floor(j / k.w) % k.h / 2) * small.w + (j % k.w >> 1)]!) }, `dec.${i}`, up[i]!);
  }
  const wanted = conv(x, "out", 3, 1).d.map(v => Math.log(1 + Math.exp(v)));

  const net = await ShaderNetwork.load(device, plan, new Uint8Array(Uint16Array.from(all).buffer), width, height), [slot] = net.slots as [(typeof net.slots)[0]];
  device.queue.writeBuffer(slot.input, 0, input);
  const run = net.run(slot);
  check(net.run(slot) === 0, "a busy slot was taken again");
  while (net.state()[0]!.run < run) await next();
  const read = device.createBuffer({ size: slot.output.size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }), e = device.createCommandEncoder();
  e.copyBufferToBuffer(slot.output, 0, read, 0, read.size);
  device.queue.submit([e.finish()]);
  await read.mapAsync(GPUMapMode.READ);
  const got = new Uint16Array(read.getMappedRange());
  let worst = 0;
  for (let o = 0; o < outs; o++) for (let i = 0; i < width * height; i++) worst = Math.max(worst, Math.abs(half(got[o * width * height + i]!) - wanted[o * width * high + i]!));
  check(Math.max(...wanted) > 0.8 && worst < 0.03, `the shaders' network is off by ${worst}`);
  net.destroy();
  return worst;
}

/** `enableNeuralShading` with a network that gives back what it got: the picture is the scene's own colour, as it is encoded
 *  for a network, and half of the albedo. */
async function shading(renderer: T.WebGPURenderer) {
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  const scene = new T.Scene(), camera = new T.PerspectiveCamera(50, 16 / 9, 0.1, 20);
  camera.position.z = 2;
  // Colours that differ from pixel to pixel in both directions, lit evenly.
  const map = new T.DataTexture(Uint8Array.from({ length: 64 * 64 * 4 }, (_, i) => [(i >> 2) % 64 * 4, (i >> 8) * 4, 90, 255][i & 3]!), 64, 64);
  map.magFilter = T.LinearFilter; map.needsUpdate = true;
  const board = new T.Mesh(new T.PlaneGeometry(6, 4), new T.MeshStandardNodeMaterial({ map, roughness: 1 }));
  scene.add(board, new T.AmbientLight(0xffffff, 2));
  const shade = enableNeuralShading(renderer, { model: bytes(passing), samples: 1 });
  renderer.render(scene, camera);
  check(!shade.stats.active, "a picture before there was a network");
  check(await shade.ready, shade.stats.reason);
  for (let i = 0; !shade.stats.active && i < 200; i++) { await next(); renderer.render(scene, camera); }
  check(shade.stats.active && shade.stats.runs > 0, "no picture: " + shade.stats.reason);
  const { width, height } = shade.inputs!;
  const pixels = async (t: T.Texture) => {
    const copy = new T.RenderTarget(width, height, { type: T.HalfFloatType }), show = new T.RenderPipeline(renderer, texture(t));
    show.outputColorTransform = false;
    renderer.setRenderTarget(copy); show.render(); renderer.setRenderTarget(null);
    const all = await renderer.readRenderTargetPixelsAsync(copy, 0, 0, width, height) as unknown as Uint16Array;
    copy.dispose(); show.dispose();
    return all;
  };
  const [picture, color, albedo] = [await pixels(shade.picture), await pixels(shade.inputs!.target.textures[0]!), await pixels(shade.inputs!.target.textures[1]!)];
  let worst = 0, most = 0;
  for (let i = 0; i < picture.length; i++) if (i % 4 < 3) {
    const wanted = Math.log2(1 + 4 * half(color[i]!)) / 4 + half(albedo[i]!) / 2;
    worst = Math.max(worst, Math.abs(half(picture[i]!) - wanted)); most = Math.max(most, wanted);
  }
  check(most > 0.3, "the picture is black");
  check(worst < 0.01, "the picture is off by " + worst);
  // Rays, where there are any, are in what the network gets.
  if (renderer instanceof HybridRenderer) check(renderer.hybridStats?.active || renderer.hybridStats?.rasterReason === "ray-query-unavailable", "the network's view was not traced: " + renderer.hybridStats?.rasterReason);
  const { stats } = shade, { runs } = stats;
  check(await shade.renderAsync(scene, camera) && stats.runs > runs, "no picture of this very frame");
  // While a picture is waited for, the page may go on drawing. And what it got is of that very view.
  const before = stats.runs, still = shade.renderAsync(scene, camera).then(made => made && stats.runs);
  for (let i = 0; i < 4; i++) { await next(); renderer.render(scene, camera); }
  check(await still === before + 1, `a still has run ${await still} after ${before}`);
  // Another view is three.js's own.
  const other = camera.clone(), waited = stats.runs + stats.waited;
  for (let i = 0; i < 4; i++) { await next(); renderer.render(scene, other); }
  check(stats.runs + stats.waited === waited, "a second camera went through the network");
  renderer.render(scene, camera);
  shade.enabled = false;
  renderer.render(scene, camera);
  check(!stats.active && stats.reason === "off", "it is still on");
  for (let i = 0; i < 4; i++) await next();
  // (The run from before is over by now. Its picture is an old one.)
  shade.enabled = true;
  renderer.render(scene, camera);
  check(!stats.active, "an old picture came back");
  for (let i = 0; !stats.active && i < 200; i++) { await next(); renderer.render(scene, camera); }
  check(stats.active, "no picture after it was on again");
  shade.dispose();
  renderer.render(scene, camera);
  renderer.dispose();
  return stats.runs;
}

async function main() {
  console.log("neural checks: shaders, off by at most", (await shaders()).toFixed(4));
  if (!await buffers()) return;
  const canvas = { canvas: __threertGpuCanvas, antialias: false };
  const runs = [await shading(new T.WebGPURenderer(canvas)), await shading(new HybridRenderer(canvas))];
  console.log("neural checks passed, runs", runs.join());
}
main().then(() => __native.sys.exit(0), e => { console.error("neural check failed:", String(e), e?.stack); __native.sys.exit(1); });
