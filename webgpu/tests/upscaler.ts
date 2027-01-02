// An upscaler that only stretches, in place of the host's. With it, a check sees on every device what an upscaler is given.
type Gpu = { rasterCapabilities?(): number; rasterFrame?(src: number, dst: number): void };
declare const __native: { gpu: Gpu };

const code = `@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var smooth_: sampler;
@group(0) @binding(2) var dst: texture_storage_2d<rgba16float, write>;
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) at: vec3u) {
  let uv = (vec2f(at.xy) + 0.5) / vec2f(textureDimensions(dst));
  textureStore(dst, at.xy, textureSampleLevel(src, smooth_, uv, 0.0));
}`;

/** Before the first device is made. */
export function addUpscaler() {
  const textures = new Map<number, GPUTexture>(), { prototype } = GPUDevice, { createTexture } = prototype;
  let device: GPUDevice, pipeline: GPUComputePipeline | undefined, sampler: GPUSampler;
  prototype.createTexture = function (this: GPUDevice, descriptor) {
    const texture = createTexture.call(this, descriptor);
    device = this;
    textures.set((texture as unknown as { _id: number })._id, texture);
    return texture;
  };
  __native.gpu.rasterCapabilities = () => 1;
  __native.gpu.rasterFrame = (from, to) => {
    const src = textures.get(from)!, dst = textures.get(to)!;
    if (!pipeline) {
      pipeline = device.createComputePipeline({ layout: "auto", compute: { module: device.createShaderModule({ code }), entryPoint: "main" } });
      sampler = device.createSampler({ magFilter: "linear", minFilter: "linear" });
      console.log(`stand-in upscaler ${src.width}x${src.height} ${dst.width}x${dst.height}`);
    }
    const encoder = device.createCommandEncoder(), pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
      { binding: 0, resource: src.createView() }, { binding: 1, resource: sampler }, { binding: 2, resource: dst.createView() },
    ] }));
    pass.dispatchWorkgroups(Math.ceil(dst.width / 8), Math.ceil(dst.height / 8));
    pass.end();
    device.queue.submit([encoder.finish()]);
  };
}
