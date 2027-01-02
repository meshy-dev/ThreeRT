// Run once on a ThreeRT WebGPU device, outside the XR frame loop.
// A one-pixel readback per layer checks both view selection and routing.
export async function checkStereo(device) {
    if (!device.features.has('threert-stereo')) return false;

    const format = 'rgba8unorm';
    const texture = device.createTexture({
        size: [1, 1, 2], format,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC
    });
    const buffer = device.createBuffer({
        size: 512, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    });
    try {
        const module = device.createShaderModule({code: `
            struct Out {
                @builtin(position) position: vec4f,
                @location(0) color: vec4f,
            }
            @vertex fn vs(@builtin(view_index) view: u32, @builtin(vertex_index) i: u32) -> Out {
                let xy = vec2f(f32(i & 1u), f32(i >> 1u)) * 4.0 - 1.0;
                return Out(vec4f(xy, 0, 1), vec4f(f32(1u - view), f32(view), 0, 1));
            }
            @fragment fn fs(input: Out) -> @location(0) vec4f { return input.color; }
        `});
        const pipeline = device.createRenderPipeline({
            threertStereo: true, layout: 'auto',
            vertex: {module, entryPoint: 'vs'},
            fragment: {module, entryPoint: 'fs', targets: [{format}]}
        });
        const encoder = device.createCommandEncoder();
        const pass = encoder.beginRenderPass({
            threertStereo: true,
            colorAttachments: [{
                view: texture.createView({dimension: '2d-array', arrayLayerCount: 2}),
                loadOp: 'clear', storeOp: 'store'
            }]
        });
        pass.setPipeline(pipeline);
        pass.draw(3);
        pass.end();
        encoder.copyTextureToBuffer({texture}, {buffer, bytesPerRow: 256, rowsPerImage: 1}, [1, 1, 2]);
        device.queue.submit([encoder.finish()]);
        await buffer.mapAsync(GPUMapMode.READ);
        const bytes = new Uint8Array(buffer.getMappedRange());
        const ok = bytes[0] === 255 && bytes[1] === 0 && bytes[3] === 255 &&
            bytes[256] === 0 && bytes[257] === 255 && bytes[259] === 255;
        buffer.unmap();
        if (!ok) throw new Error('Expected red in layer 0 and green in layer 1');
        return true;
    } finally {
        buffer.destroy();
        texture.destroy();
    }
}
