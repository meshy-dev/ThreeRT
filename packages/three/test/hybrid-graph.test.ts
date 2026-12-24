/// <reference types="@webgpu/types" />
import assert from "node:assert/strict";
import test from "node:test";
import { Access, RenderGraph } from "../src/hybrid-graph.ts";
import { depthTexture, Kernel, storageBuffer, storageTexture } from "../src/hybrid-kernel.ts";

Object.assign(globalThis, {
  GPUTextureUsage: { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 },
  GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
});

function fixture() {
  const log: string[] = [], textures: { label: string; usage: number; alive: boolean }[] = [];
  const layouts: GPUBindGroupLayoutEntry[][] = [], shaders: string[] = [];
  let groups = 0;
  const device = {
    createTexture({ label, usage }: GPUTextureDescriptor) {
      const texture = { label: label!, usage, alive: true, createView: () => ({}), destroy() { texture.alive = false; } };
      textures.push(texture);
      return texture;
    },
    createBindGroupLayout({ entries }: GPUBindGroupLayoutDescriptor) { layouts.push([...entries]); return {}; },
    createPipelineLayout: () => ({}),
    createShaderModule({ code }: GPUShaderModuleDescriptor) { shaders.push(code); return {}; },
    createComputePipeline: () => ({}),
    createBindGroup: () => { groups++; return {}; },
  } as unknown as GPUDevice;
  const encoder = {
    beginComputePass({ label }: GPUComputePassDescriptor) {
      log.push(label!);
      return { setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, end() {} };
    },
  } as unknown as GPUCommandEncoder;
  return { device, encoder, log, textures, layouts, shaders, groups: () => groups, graph: new RenderGraph(device) };
}
const external = () => ({ createView: () => ({}) }) as unknown as GPUTexture;
const size = { width: 8, height: 8, format: "rgba16float" } as const;

test("only the passes that something outside the graph depends on run", () => {
  const { graph, encoder, log } = fixture();
  graph.beginRecording(1);
  const out = graph.import("out", external());
  const used = graph.createTexture({ ...size, name: "used" }), unused = graph.createTexture({ ...size, name: "unused" });
  const pass = (name: string) => graph.addComputePass(name).setRenderFunc(() => {});
  pass("used").useTexture(used, Access.writeAll);
  pass("unused").useTexture(unused, Access.writeAll);
  pass("after unused").useTexture(unused).useTexture(graph.createTexture({ ...size, name: "end" }), Access.writeAll);
  pass("visible").useTexture(used).useTexture(out, Access.write);
  graph.addUnsafePass("hidden effect").allowPassCulling(false).setRenderFunc(() => { log.push("hidden effect"); });
  graph.endRecordingAndExecute(encoder);
  assert.deepEqual(log, ["used", "visible", "hidden effect"]);
});

test("what a partial write keeps counts only if its result does", () => {
  const { graph, encoder, log } = fixture();
  for (const read of [false, true]) {
    log.length = 0;
    graph.beginRecording(1);
    const out = graph.import("out", external()), map = graph.createTexture({ ...size, name: "map" });
    const pass = (name: string) => graph.addComputePass(name).setRenderFunc(() => {});
    pass("first half").useTexture(map, Access.write);
    // It has to run for its other output.
    pass("second half").useTexture(map, Access.write).useTexture(out, Access.write);
    if (read) pass("reader").useTexture(map).useTexture(out, Access.write);
    graph.endRecordingAndExecute(encoder);
    assert.deepEqual(log, read ? ["first half", "second half", "reader"] : ["second half"]);
  }
});

test("textures share memory once their last reader has run, and stay the same from frame to frame", () => {
  const { graph, encoder, textures, device } = fixture();
  const seen: (GPUTexture | undefined)[][] = [];
  const out = external();
  const record = (frame: number) => {
    const now: (GPUTexture | undefined)[] = [];
    graph.beginRecording(frame);
    const [a, b, c] = ["a", "b", "c"].map(name => graph.createTexture({ ...size, name }));
    graph.addComputePass("a").useTexture(a, Access.writeAll).setRenderFunc(() => { now.push(a.resource); });
    graph.addComputePass("b").useTexture(a).useTexture(b, Access.writeAll).setRenderFunc(() => { now.push(b.resource); });
    graph.addComputePass("c").useTexture(b).useTexture(c, Access.writeAll).setRenderFunc(() => { now.push(c.resource); });
    graph.addComputePass("out").useTexture(c).useTexture(graph.import("out", out), Access.write).setRenderFunc(() => {});
    graph.endRecordingAndExecute(encoder);
    assert.equal(a.resource, undefined);
    seen.push(now);
  };
  record(1);
  record(2);
  record(3);
  assert.equal(textures.length, 2);
  assert.equal(seen[0][0], seen[0][2]);
  assert.notEqual(seen[0][0], seen[0][1]);
  assert.deepEqual(seen[2].map(t => textures.indexOf(t as never)), seen[1].map(t => textures.indexOf(t as never)));
  assert.equal(textures[0].usage, 4 | 8);
  for (const frame of [13, 14]) {
    graph.beginRecording(frame);
    graph.endRecordingAndExecute(encoder);
    assert.equal(textures.some(t => t.alive), frame === 13);
  }
  assert.ok(device);
});

test("a kernel numbers its bindings in order, and binds again only for other resources", () => {
  const { graph, encoder, shaders, layouts, groups, log } = fixture();
  const kernel = new Kernel("reduce", {
    depth: depthTexture, picture: storageTexture("rgba16float"), ranges: storageBuffer("array<vec2f>"),
  }, "@compute @workgroup_size(8, 8) fn main() {}");
  const depth = external(), sides = [external(), external()], ranges = {} as GPUBuffer;
  const run = (frame: number) => {
    graph.beginRecording(frame);
    graph.addDispatch(kernel, {
      depth: graph.import("depth", depth), picture: graph.import("picture", sides[frame & 1]), ranges: graph.import("ranges", ranges),
    }, 1);
    graph.endRecordingAndExecute(encoder);
  };
  for (let frame = 0; frame < 6; frame++) run(frame);
  assert.equal(log.length, 6);
  assert.equal(groups(), 2);
  assert.equal(shaders.length, 1);
  assert.equal(shaders[0].split("@compute")[0], `@group(0) @binding(0) var depth: texture_depth_2d;
@group(0) @binding(1) var picture: texture_storage_2d<rgba16float, write>;
@group(0) @binding(2) var<storage, read_write> ranges: array<vec2f>;
`);
  assert.deepEqual(layouts, [[
    { binding: 0, visibility: 4, texture: { sampleType: "depth" } },
    { binding: 1, visibility: 4, storageTexture: { format: "rgba16float" } },
    { binding: 2, visibility: 4, buffer: { type: "storage" } },
  ]]);
});

test("mistakes name the pass and the resource, and the next recording works", () => {
  const { graph, encoder, log, textures } = fixture();
  graph.beginRecording(1);
  const old = graph.createTexture({ ...size, name: "rays" });
  assert.throws(() => graph.addComputePass("filter").useTexture(old), /"filter" reads what no pass has written, "rays"/);
  assert.throws(() => graph.addComputePass("twice").useTexture(old, Access.write).useTexture(old, Access.write), /"twice" writes twice to "rays"/);
  assert.throws(() => graph.endRecordingAndExecute(encoder), /has no function/);
  graph.beginRecording(1);
  assert.throws(() => graph.addComputePass("late").useTexture(old, Access.write), /"late" uses a resource of an earlier recording, "rays"/);
  graph.beginRecording(1);
  graph.addComputePass("fails").allowPassCulling(false).useTexture(graph.createTexture({ ...size, name: "rays" }), Access.writeAll)
    .setRenderFunc(() => { throw new Error("lost"); });
  assert.throws(() => graph.endRecordingAndExecute(encoder), /lost/);
  graph.beginRecording(2);
  log.length = 0;
  graph.addComputePass("works").allowPassCulling(false).useTexture(graph.createTexture({ ...size, name: "rays" }), Access.writeAll).setRenderFunc(() => {});
  graph.endRecordingAndExecute(encoder);
  assert.deepEqual(log, ["works"]);
  assert.equal(textures.length, 1);
});
