/// <reference types="@webgpu/types" />
// Exercise the public encoder, native handle lifetime and replay on an actual adapter.
export {};
declare const __native: { sys: { exit(code: number): void }, gpu: { stats(): string } };

function check(ok: unknown, reason: string) {
  if (!ok) throw new Error(reason);
}

async function main() {
  const adapter = await navigator.gpu.requestAdapter();
  const device = await adapter!.requestDevice();
  const module = device.createShaderModule({ code: `
    @group(0) @binding(0) var<uniform> color: vec4f;
    @vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
      let p = array(vec2f(-1,-1), vec2f(3,-1), vec2f(-1,3));
      return vec4f(p[i], 0, 1);
    }
    @fragment fn fs() -> @location(0) vec4f { return color; }
  ` });
  const pipeline = device.createRenderPipeline({
    layout: "auto", vertex: { module, entryPoint: "vs" },
    fragment: { module, entryPoint: "fs", targets: [{ format: "rgba8unorm" }] },
  });
  const target = device.createTexture({
    size: [1, 1], format: "rgba8unorm", usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
  });
  const index = device.createBuffer({ size: 8, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST });
  device.queue.writeBuffer(index, 0, new Uint16Array([1, 2, 3, 0]));
  const color = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const group = device.createBindGroup({
    layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: color } }],
  });
  const read = device.createBuffer({ size: 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const view = target.createView();

  function record(pass: GPURenderPassEncoder | GPURenderBundleEncoder, count: number) {
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.setIndexBuffer(index, "uint16");
    for (let i = 0; i < count; i++) pass.drawIndexed(3, 1, 0, -1);
  }

  function draw(commands: (pass: GPURenderPassEncoder) => void) {
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginRenderPass({
      colorAttachments: [{ view, loadOp: "clear", clearValue: [0, 0, 0, 1], storeOp: "store" }],
    });
    commands(pass);
    pass.end();
    encoder.copyTextureToBuffer({ texture: target }, { buffer: read }, [1, 1]);
    device.queue.submit([encoder.finish()]);
  }

  async function verify(channel: number) {
    await read.mapAsync(GPUMapMode.READ);
    const pixel = new Uint8Array(read.getMappedRange());
    check(pixel[channel] === 255 && pixel[3] === 255, "unexpected color " + pixel);
    read.unmap();
  }

  const formats: GPUTextureFormat[] = ["rgba8unorm"];
  const encoder = device.createRenderBundleEncoder({ colorFormats: formats });
  formats[0] = "bgra8unorm";
  record(encoder, 2);
  const bundle = encoder.finish({ label: "colored" });
  check(bundle.label === "colored", "bundle label");
  const replay = (pass: GPURenderPassEncoder) => pass.executeBundles([bundle, bundle]);
  for (const c of [0, 1]) {
    device.queue.writeBuffer(color, 0, new Float32Array([1 - c, c, 0, 1]));
    draw(replay);
    await verify(c);
  }
  check(JSON.parse(__native.gpu.stats()).bundleDraws === 8, "explicit replay count");

  // Same command words, different uniforms. A changed tail must execute.
  for (const c of [0, 1, 0]) {
    device.queue.writeBuffer(color, 0, new Float32Array([1 - c, c, 0, 1]));
    draw(pass => record(pass, 40));
    await verify(c);
  }
  const stats = JSON.parse(__native.gpu.stats());
  check(stats.draws === 128 && stats.cachedDraws >= 40, "stable draw reuse");
  draw(pass => { record(pass, 40); pass.setScissorRect(0, 0, 1, 1); record(pass, 1); });
  await verify(0);
  check(JSON.parse(__native.gpu.stats()).cachedDraws === stats.cachedDraws, "cached a prefix");

  async function invalid(f: () => void) {
    device.pushErrorScope("validation");
    f();
    check(await device.popErrorScope() instanceof GPUValidationError, "expected a validation error");
  }
  await invalid(() => encoder.finish());
  await invalid(() => draw(pass => { record(pass, 1); pass.executeBundles([]); pass.draw(3); }));
  const wrong = device.createRenderBundleEncoder({ colorFormats: ["bgra8unorm"] }).finish();
  await invalid(() => draw(pass => pass.executeBundles([wrong])));
  await invalid(() => draw(pass => { record(pass, 1); replay(pass); pass.draw(3); }));
  draw(replay);
  await verify(0);
  console.log("render bundle checks passed");
  __native.sys.exit(0);
}

main().catch(error => { console.error(error); __native.sys.exit(1); });
