import assert from "node:assert/strict";
import test from "node:test";
import * as T from "three/webgpu";
import { directPlan } from "../src/hybrid-frame-plan.ts";
import { checkHybridOptions } from "../src/hybrid-options.ts";
import { reflectionStateBinding } from "../src/hybrid-reflection-filter.ts";
import { TemporalFilter } from "../src/hybrid-temporal.ts";

test("independent reflection history requires a boolean override", () => {
  checkHybridOptions({ reflectionDenoising: true });
  checkHybridOptions({ reflectionDenoising: false });
  assert.throws(() => checkHybridOptions({ reflectionDenoising: "off" as unknown as boolean }), /reflectionDenoising/);
});

test("reflection history uses the current parity across display filtering, regridding and disposal", t => {
  if (!("GPUTextureUsage" in globalThis)) {
    Reflect.set(globalThis, "GPUTextureUsage", { TEXTURE_BINDING: 4, STORAGE_BINDING: 8, COPY_DST: 2 });
    t.after(() => { Reflect.deleteProperty(globalThis, "GPUTextureUsage"); });
  }
  const textures = new Set<GPUTexture>();
  function texture(width: number, height: number, format: GPUTextureFormat, usage = 4) {
    const image = {
      format, width, height, usage,
      createView: () => image,
      destroy() { assert.ok(textures.delete(image), "double destroy"); },
    } as unknown as GPUTexture;
    textures.add(image);
    return image;
  }
  const pipeline = (name: string) => ({ getBindGroupLayout: () => name }) as unknown as GPUComputePipeline;
  const commands: { layout: string; entries: Map<number, GPUTexture> }[] = [];
  const encoder = {
    beginComputePass: () => ({
      setPipeline() {},
      setBindGroup(_index: number, group: typeof commands[number]) { commands.push(group); },
      dispatchWorkgroups() {},
      end() {},
    }),
    copyTextureToTexture() {},
    finish() {},
  } as unknown as GPUCommandEncoder;
  const device = {
    createTexture({ size: [w,h], format, usage }: { size: number[]; format: GPUTextureFormat; usage: number }) {
      return texture(w,h,format,usage);
    },
    createBindGroup({ layout, entries }: GPUBindGroupDescriptor) {
      return { layout, entries: new Map(Array.from(entries, e => [e.binding,e.resource])) };
    },
    createCommandEncoder: () => encoder,
    createShaderModule: () => ({}),
    createComputePipeline: () => pipeline("transfer"),
    queue: { submit() {} },
  } as unknown as GPUDevice;
  const filter = new TemporalFilter(12);
  const camera = new T.PerspectiveCamera();
  const scene = new T.Scene();
  filter.usePipelines(pipeline("motion"),pipeline("accumulate"),pipeline("display"));
  const state = reflectionStateBinding;
  function draw(w: number, h: number) {
    const outputs = [texture(w,h,"rgba8unorm"),texture(w,h,"rgba16float"),texture(w,h,"rgba16float")];
    filter.prepare(new Float32Array(152),scene,camera,null,[]);
    filter.bind(device, [{ binding: 4, resource: {} as GPUBufferBinding }], outputs);
    filter.encode(encoder,outputs);
    const [motion,accumulate,display] = commands.splice(0);
    assert.deepEqual([motion.layout,accumulate.layout,display.layout],["motion","accumulate","display"]);
    assert.equal(motion.entries.get(30), display.entries.get(29));
    assert.equal(accumulate.entries.get(state+1),display.entries.get(state));
    assert.notEqual(accumulate.entries.get(state),display.entries.get(state));
    assert.equal(display.entries.get(8),outputs[2]);
    assert.equal(display.entries.get(35),accumulate.entries.get(35));
    assert.notEqual(display.entries.get(35),outputs[2]);
    assert.equal(filter.reflectionBytes, w*h*8);
    outputs.forEach(o => o.destroy());
    return accumulate.entries;
  }
  const first = draw(51,33);
  const next = draw(51,33);
  assert.equal(first.get(state+1), next.get(state));
  filter.resize(device,39,25,true);
  const [signals,moments] = commands.splice(0);
  assert.equal(signals.entries.size,8);
  assert.equal(moments.entries.size,2);
  assert.equal(moments.entries.get(0),next.get(state+1));
  assert.equal(moments.entries.get(1)?.format,"r32uint");
  assert.equal(draw(39,25).get(state),moments.entries.get(1));
  filter.reset();
  filter.resize(device,27,17,true);
  assert.equal(commands.length,0);
  assert.equal(filter.reflectionBytes,0);
  draw(27,17);
  filter.dispose();
  assert.equal(textures.size,0);

  // A temporal upscaler with no separate lighting accumulator still needs
  // the old visibility guide and jitter in the new pixel units.
  const motion = new TemporalFilter(12, false);
  motion.usePipelines(pipeline("motion"));
  const params = new Float32Array(256);
  const input = texture(64,32,"rgba16float");
  motion.prepare(params,scene,camera,null,[],undefined,false,undefined,{ ...directPlan, jitter: [0.25, -0.25] });
  motion.bind(device, [], [input]);
  motion.encode(encoder,[input]);
  const [geometry] = commands.splice(0);
  motion.resize(device,32,16,true);
  const [transfer] = commands.splice(0);
  assert.equal(transfer.entries.size,2);
  assert.equal(transfer.entries.get(0),geometry.entries.get(30));
  assert.equal(motion.prepare(params,scene,camera,null,[]),2);
  assert.equal(motion.hasPreviousView,true);
  assert.deepEqual([...params.slice(150,152)],[0.125,-0.125]);
  motion.dispose();
  input.destroy();
  assert.equal(textures.size,0);
});
