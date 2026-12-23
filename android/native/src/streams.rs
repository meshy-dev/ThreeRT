//! Room for an Adreno's visibility streams. The GPU draws a large pass in tiles, and first writes down for every tile
//! which draws and which triangles reach it. When a frame overflows those buffers, the driver (0676.53 on the Adreno
//! 740) gives the next submission buffers of twice the size and frees the old ones. Now and then that is while the
//! GPU still writes to them: the kernel reports "premature free" and the device is lost. It happened to one launch in
//! thirty of a street with 4.5 million triangles, when its first frames came.
//!
//! The driver never makes them smaller. So a few passes with more draws and triangles than a game has go first, each
//! alone on the GPU, and no later frame needs larger ones.
use wgpu::*;

const VENDOR_QUALCOMM: u32 = 0x5143;
const SIZE: Extent3d = Extent3d { width: 1024, height: 576, depth_or_array_layers: 1 };
const COLOR: TextureFormat = TextureFormat::Rgba16Float;
const DEPTH: TextureFormat = TextureFormat::Depth32Float;
const DRAWS: u32 = 12000;
/// Triangles of a draw in each pass. A pass doubles one of the two buffers if the last one overflowed it, so the first
/// need few. These end at 268 KiB for the draws and 4 MiB for the triangles, twice what that street needs.
const PASSES: [u32; 10] = [4, 8, 16, 32, 48, 80, 80, 80, 80, 1];
/// The driver draws in tiles only what covers its pixels often enough.
const LAYERS: u32 = 24;
const LAYER: u32 = 1 << 20;

const SHADER: &str = "
@vertex fn vertex(@builtin(vertex_index) i: u32, @builtin(instance_index) k: u32) -> @builtin(position) vec4f {
  let corner = vec2f(f32(i % 3u & 1u), f32(i % 3u >> 1u));
  if (k >= 1048576u) { return vec4f(corner * 4. - 1., .5, 1.); }
  let t = i / 3u + k * 977u;
  let at = vec2f(f32((t * 7919u) % 2039u) / 1019.5, f32((t * 6151u) % 1153u) / 576.5) - 1.;
  return vec4f(at + corner * .004, .5, 1.);
}
@fragment fn fragment() -> @location(0) vec4f { return vec4f(.01); }
";

pub(crate) fn reserve(adapter: &Adapter, device: &Device, queue: &Queue) {
    if adapter.get_info().vendor != VENDOR_QUALCOMM {
        return;
    }
    let label = Some("ThreeRT visibility streams");
    let began = std::time::Instant::now();
    let target = |format| {
        device.create_texture(&TextureDescriptor {
            label, size: SIZE, mip_level_count: 1, sample_count: 1, dimension: TextureDimension::D2, format,
            usage: TextureUsages::RENDER_ATTACHMENT, view_formats: &[], texture_binding_view_dimension: None,
        }).create_view(&Default::default())
    };
    let (color, depth) = (target(COLOR), target(DEPTH));
    let module = device.create_shader_module(ShaderModuleDescriptor { label, source: ShaderSource::Wgsl(SHADER.into()) });
    let pipeline = device.create_render_pipeline(&RenderPipelineDescriptor {
        label, layout: None, primitive: Default::default(), multisample: Default::default(), multiview_mask: None, cache: None,
        vertex: VertexState { module: &module, entry_point: None, compilation_options: Default::default(), buffers: &[] },
        depth_stencil: Some(DepthStencilState {
            format: DEPTH, depth_write_enabled: Some(true), depth_compare: Some(CompareFunction::LessEqual),
            stencil: Default::default(), bias: Default::default(),
        }),
        fragment: Some(FragmentState {
            module: &module, entry_point: None, compilation_options: Default::default(),
            targets: &[Some(ColorTargetState { format: COLOR, blend: Some(BlendState::ALPHA_BLENDING), write_mask: ColorWrites::ALL })],
        }),
    });
    let _ = device.poll(PollType::wait_indefinitely());
    for triangles in PASSES {
        let mut encoder = device.create_command_encoder(&CommandEncoderDescriptor { label });
        let mut pass = encoder.begin_render_pass(&RenderPassDescriptor {
            label,
            color_attachments: &[Some(RenderPassColorAttachment { view: &color, resolve_target: None, depth_slice: None, ops: Default::default() })],
            depth_stencil_attachment: Some(RenderPassDepthStencilAttachment {
                view: &depth, depth_ops: Some(Operations { load: LoadOp::Clear(1.), store: StoreOp::Discard }), stencil_ops: None,
            }),
            ..Default::default()
        });
        pass.set_pipeline(&pipeline);
        (0..DRAWS).for_each(|k| pass.draw(0..3 * triangles, k..k + 1));
        (LAYER..LAYER + LAYERS).for_each(|k| pass.draw(0..3, k..k + 1));
        drop(pass);
        queue.submit([encoder.finish()]);
        // The buffers change hands at a submission, so none may be under way.
        let _ = device.poll(PollType::wait_indefinitely());
    }
    log::info!("Visibility streams have their room, in {:.0} ms", began.elapsed().as_secs_f64() * 1e3);
}
