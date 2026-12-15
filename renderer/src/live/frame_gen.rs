//! Live frame generation: synthesizes intermediate display frames between rendered frames so more frames are shown
//! than path-traced (`live/rendering.rs` `FrameGeneration`).
//!
//! On macOS 26 and iOS 26 (Apple silicon), MetalFX Frame Interpolation (`MTLFXFrameInterpolator`) generates one
//! intermediate frame (`2x`) halfway between the previous and current post-processed frames using render-resolution
//! depth and motion vectors (`sample_vel`). How the two frames are shown is the viewer's (view.rs, RUNTIME.md
//! "Generated frames: how they are shown").

use super::reconstruction::{ReconstructionSize, Skip};
use super::rendering::FrameGeneration;
#[cfg(metalfx)]
use super::{gpu, Camera, Result, Targets};
#[cfg(not(metalfx))]
use super::{gpu, Targets};

/// What frame generation requested and what the last frame ran.
#[derive(Clone, Debug)]
pub struct FrameGenerationStatus {
    pub requested: FrameGeneration,
    /// `"off"` or `"2x"`.
    pub active: &'static str,
    /// `"metalfx"` when active, else `None`.
    pub method: Option<&'static str>,
    /// Why the requested setting did not run as asked (`None` when it did, or when `requested` is `off` or `auto`).
    pub fallback: Option<Skip>,
    /// Provider or platform explanation when `fallback` is `Some`.
    pub detail: Option<String>,
}

impl Default for FrameGenerationStatus {
    fn default() -> Self {
        Self { requested: FrameGeneration::Off, active: "off", method: None, fallback: None, detail: None }
    }
}

impl FrameGenerationStatus {
    pub fn json(&self) -> serde_json::Value {
        serde_json::json!({
            "requested": self.requested.name(),
            "active": self.active,
            "method": self.method,
            "fallback": self.fallback.map(Skip::name),
            "detail": self.detail,
        })
    }
}

pub(super) struct FrameGenerator {
    pub(super) requested: FrameGeneration,
    /// Why an `auto` request generates nothing for now (`hold`: the frame rate's say, which is the viewer's).
    held: Option<String>,
    active: bool,
    prepared: bool,
    generated: bool,
    fallback: Option<Skip>,
    detail: Option<String>,
    #[cfg(metalfx)]
    parity: usize,
    #[cfg(metalfx)]
    seeded: u32,
    #[cfg(metalfx)]
    metalfx: super::metalfx::MetalFxInterpolator,
    #[cfg(metalfx)]
    textures: Option<FgTextures>,
    #[cfg(metalfx)]
    pipes: Option<FgPipelines>,
}

impl Default for FrameGenerator {
    fn default() -> Self {
        Self {
            requested: FrameGeneration::Off,
            held: None,
            active: false,
            prepared: false,
            generated: false,
            fallback: None,
            detail: None,
            #[cfg(metalfx)]
            parity: 0,
            #[cfg(metalfx)]
            seeded: 0,
            #[cfg(metalfx)]
            metalfx: Default::default(),
            #[cfg(metalfx)]
            textures: None,
            #[cfg(metalfx)]
            pipes: None,
        }
    }
}

impl FrameGenerator {
    pub(super) fn set(&mut self, r: FrameGeneration) {
        if self.requested == r {
            return;
        }
        self.requested = r;
        self.prepared = false;
        if r == FrameGeneration::Off {
            self.active = false;
            self.generated = false;
            self.fallback = None;
            self.detail = None;
            #[cfg(metalfx)]
            {
                self.seeded = 0;
            }
        }
    }

    /// Holds an `auto` request back (`why`), or lets it run again (None). What is asked for by name (`2x`) runs
    /// whatever is said here.
    pub(super) fn hold(&mut self, why: Option<String>) {
        if self.held != why {
            self.held = why;
            self.prepared = false;
        }
    }

    pub(super) fn is_active(&self) -> bool {
        self.active
    }

    /// Whether the most recently encoded frame produced a temporally distinct midpoint frame in `output_buffer()`.
    pub(super) fn has_generated_frame(&self) -> bool {
        self.active && self.generated
    }

    #[cfg_attr(not(metalfx), allow(unused_variables))]
    pub(super) fn output_buffer(&self) -> Option<&wgpu::Buffer> {
        #[cfg(metalfx)]
        {
            return self.textures.as_ref().map(|t| &t.output_buf);
        }
        #[cfg(not(metalfx))]
        {
            None
        }
    }

    pub(super) fn invalidate(&mut self) {
        self.prepared = false;
        self.generated = false;
        #[cfg(metalfx)]
        {
            self.seeded = 0;
            self.textures = None;
            self.metalfx.invalidate();
        }
    }

    pub(super) fn status(&self) -> FrameGenerationStatus {
        if !self.prepared {
            return FrameGenerationStatus {
                requested: self.requested,
                active: "off",
                method: None,
                fallback: None,
                detail: None,
            };
        }
        FrameGenerationStatus {
            requested: self.requested,
            active: if self.active { "2x" } else { "off" },
            method: self.active.then_some("metalfx"),
            fallback: self.fallback,
            detail: self.detail.clone(),
        }
    }

    #[cfg_attr(not(metalfx), allow(unused_variables))]
    pub(super) fn prepare(
        &mut self,
        g: &gpu::Gpu,
        targets: &Targets,
        size: ReconstructionSize,
        diagnostic: bool,
        #[cfg(metalfx)] scaler: Option<*mut std::ffi::c_void>,
    ) {
        self.prepared = true;
        if self.requested == FrameGeneration::Off {
            self.active = false;
            self.generated = false;
            self.fallback = None;
            self.detail = None;
            #[cfg(metalfx)]
            {
                self.seeded = 0;
            }
            return;
        }
        if let (FrameGeneration::Auto, Some(why)) = (self.requested, &self.held) {
            self.active = false;
            self.generated = false;
            self.fallback = None;
            self.detail = Some(why.clone());
            #[cfg(metalfx)]
            {
                self.seeded = 0;
            }
            return;
        }
        if diagnostic {
            self.active = false;
            self.generated = false;
            #[cfg(metalfx)]
            {
                self.seeded = 0;
            }
            if self.requested != FrameGeneration::Auto {
                self.fallback = Some(Skip::DiagnosticView);
                self.detail = Some("a view mode shows ThreeRT's own buffers".into());
            } else {
                self.fallback = None;
                self.detail = None;
            }
            return;
        }
        let limit = g.device.limits().max_texture_dimension_2d;
        if size.output.into_iter().any(|side| side > limit) {
            self.active = false;
            self.generated = false;
            #[cfg(metalfx)]
            {
                self.seeded = 0;
            }
            if self.requested != FrameGeneration::Auto {
                self.fallback = Some(Skip::Unsupported);
                self.detail = Some(format!("the view is larger than this device's {limit}-pixel textures"));
            } else {
                self.fallback = None;
                self.detail = None;
            }
            return;
        }
        #[cfg(metalfx)]
        {
            match self.metalfx.prepare(g, size.input, size.output, scaler) {
                Ok(recreated) => {
                    let pipes = self.pipes.get_or_insert_with(|| FgPipelines::new(g));
                    match &mut self.textures {
                        Some(t) if t.output_size == size.output => {
                            if t.input_size != size.input {
                                t.resize_input(g, targets, pipes, size.input);
                                self.seeded = 0;
                            } else if recreated {
                                self.seeded = 0;
                            }
                        }
                        _ => {
                            self.textures = Some(FgTextures::new(g, targets, pipes, size.input, size.output));
                            self.seeded = 0;
                            self.parity = 0;
                        }
                    }
                    self.active = true;
                    if matches!(self.requested, FrameGeneration::Multiply(n) if n > 2) {
                        self.fallback = Some(Skip::Unsupported);
                        self.detail = Some(format!("the MetalFX frame interpolator generates 2x frames ({} requested)", self.requested.name()));
                    } else {
                        self.fallback = None;
                        self.detail = None;
                    }
                }
                Err((skip, why)) => {
                    self.active = false;
                    self.generated = false;
                    self.seeded = 0;
                    if self.requested != FrameGeneration::Auto {
                        self.fallback = Some(skip);
                        self.detail = Some(why);
                    } else {
                        self.fallback = None;
                        self.detail = None;
                    }
                }
            }
        }
        #[cfg(not(metalfx))]
        {
            self.active = false;
            self.generated = false;
            if self.requested != FrameGeneration::Auto {
                self.fallback = Some(Skip::Unavailable);
                self.detail = Some("MetalFX frame interpolation runs on macOS 26 and iOS 26 or later".into());
            } else {
                self.fallback = None;
                self.detail = None;
            }
        }
    }

    #[cfg(metalfx)]
    pub(super) fn encode(
        &mut self,
        g: &gpu::Gpu,
        e: &mut wgpu::CommandEncoder,
        size: ReconstructionSize,
        cam: Camera,
        aspect: f32,
        _jitter: (f32, f32),
        dt: f32,
        reset: bool,
        ts: Option<wgpu::ComputePassTimestampWrites<'_>>,
    ) -> Result<Option<[wgpu::CommandBuffer; 2]>> {
        if !self.active {
            self.generated = false;
            return Ok(None);
        }
        if reset {
            self.seeded = 0;
        }
        let textures = self.textures.as_mut().expect("prepared frame generation textures");
        let pipes = self.pipes.as_ref().expect("prepared frame generation pipelines");
        let dims = [size.output[0], size.output[1], size.input[0], size.input[1]];
        if textures.last_dims != dims {
            g.queue.write_buffer(&textures.params, 0, bytemuck::bytes_of(&dims));
            textures.last_dims = dims;
        }
        let cur_idx = self.parity;
        let prev_idx = if self.seeded == 0 { self.parity } else { 1 - self.parity };
        let reset_hist = self.seeded == 0;
        textures.pack(e, pipes, cur_idx, 1 - cur_idx, size.input, size.output);
        let fov_deg = (2.0 * cam.tan_half_fov.atan()).to_degrees();
        // `colorTexture` and `prevColorTexture` come from `targets.out`, which reconstruction has already resolved to
        // unjittered output-pixel centres.
        let native = match self.metalfx.encode(
            g,
            &textures.color[cur_idx],
            &textures.color[prev_idx],
            &textures.depth,
            &textures.motion,
            &textures.output,
            reset_hist,
            dt,
            fov_deg,
            aspect,
            [0.0, 0.0],
        ) {
            Ok(cb) => cb,
            Err(err) => {
                eprintln!("live: MetalFX frame interpolation failed: {err:#}; turning off");
                self.active = false;
                self.generated = false;
                self.seeded = 0;
                self.fallback = Some(Skip::ProviderError);
                self.detail = Some(format!("{err:#}"));
                return Err(err);
            }
        };
        let pre_fg = std::mem::replace(e, g.device.create_command_encoder(&Default::default())).finish();
        self.seeded = self.seeded.saturating_add(1);
        self.parity ^= 1;
        // MetalFX's optical-flow + motion pyramid warms over the first two post-reset frames; from the third onward
        // `output` holds the true halfway frame between `prev` and `cur`.
        self.generated = self.seeded >= 3;
        let mut pass = e.begin_compute_pass(&wgpu::ComputePassDescriptor {
            label: Some("frame generation to px"),
            timestamp_writes: ts,
        });
        pass.set_pipeline(&pipes.output);
        pass.set_bind_group(0, &textures.output_group, &[]);
        pass.dispatch_workgroups(size.output[0].div_ceil(8), size.output[1].div_ceil(8), 1);
        Ok(Some([pre_fg, native]))
    }
}

#[cfg(metalfx)]
const FG_SHADER: &str = r#"
struct FgParams {
    size: vec2<u32>,
    isz: vec2<u32>,
};
@group(0) @binding(0) var<uniform> F: FgParams;
@group(0) @binding(1) var<storage, read> out_px: array<u32>;
@group(0) @binding(2) var<storage, read> sample_vel: array<vec4<f32>>;
@group(0) @binding(3) var fg_output: texture_2d<f32>;
@group(0) @binding(4) var<storage, read_write> interp_px: array<u32>;

@vertex fn fg_vertex(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
    let uv = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
    return vec4<f32>(uv * 2.0 - 1.0, 0.0, 1.0);
}

@fragment fn fg_color_input(@builtin(position) p: vec4<f32>) -> @location(0) vec4<f32> {
    let c = out_px[u32(p.y) * F.size.x + u32(p.x)];
    return vec4<f32>(f32((c >> 16u) & 255u), f32((c >> 8u) & 255u), f32(c & 255u), 255.0) / 255.0;
}

struct FgMotionInputs {
    @location(0) depth: f32,
    @location(1) motion: vec2<f32>,
};

@fragment fn fg_motion_inputs(@builtin(position) p: vec4<f32>) -> FgMotionInputs {
    let q = u32(p.y) * F.isz.x + u32(p.x);
    let v = sample_vel[q];
    let depth = select(0.0, 0.01 / max(v.z, 0.01), v.z > 0.0);
    // `motionTexture` is `inputWidth x inputHeight` (`F.isz`), so `motionVectorScale = (1, 1)` takes render-pixel
    // displacement `-v.xy * F.isz / F.size`. Since `MTLFXFrameInterpolator` has no separate reactive-mask input,
    // attenuate motion by `(1 - reactive)` where animated shading or foreground emission-only volumes override the
    // background surface motion.
    let motion = -v.xy * vec2<f32>(F.isz) / vec2<f32>(F.size) * (1.0 - (abs(v.w) - 2.0 * floor(abs(v.w) * 0.5)));
    return FgMotionInputs(depth, motion);
}

@compute @workgroup_size(8, 8)
fn fg_output_to_px(@builtin(global_invocation_id) id: vec3<u32>) {
    if (any(id.xy >= F.size)) { return; }
    let d = textureLoad(fg_output, vec2<i32>(id.xy), 0).rgb;
    let q = vec3<u32>(clamp(d, vec3<f32>(0.0), vec3<f32>(1.0)) * 255.0 + 0.5);
    interp_px[id.y * F.size.x + id.x] = q.z | (q.y << 8u) | (q.x << 16u) | (255u << 24u);
}
"#;

#[cfg(metalfx)]
struct FgPipelines {
    color: wgpu::RenderPipeline,
    motion: wgpu::RenderPipeline,
    output: wgpu::ComputePipeline,
}

#[cfg(metalfx)]
impl FgPipelines {
    fn new(g: &gpu::Gpu) -> Self {
        let d = &g.device;
        let module = d.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("frame generation signals"),
            source: wgpu::ShaderSource::Wgsl(FG_SHADER.into()),
        });
        let render = |entry: &str, formats: &[wgpu::TextureFormat]| {
            let targets: Vec<_> = formats.iter().map(|f| Some((*f).into())).collect();
            d.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some(entry),
                layout: None,
                vertex: wgpu::VertexState { module: &module, entry_point: Some("fg_vertex"), buffers: &[], compilation_options: Default::default() },
                fragment: Some(wgpu::FragmentState { module: &module, entry_point: Some(entry), compilation_options: Default::default(), targets: &targets }),
                primitive: Default::default(),
                depth_stencil: None,
                multisample: Default::default(),
                multiview_mask: None,
                cache: g.cache(),
            })
        };
        let output = d.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
            label: Some("fg output to px"),
            layout: None,
            module: &module,
            entry_point: Some("fg_output_to_px"),
            compilation_options: Default::default(),
            cache: g.cache(),
        });
        Self {
            color: render("fg_color_input", &[wgpu::TextureFormat::Bgra8Unorm]),
            motion: render("fg_motion_inputs", &[wgpu::TextureFormat::R32Float, wgpu::TextureFormat::Rg16Float]),
            output,
        }
    }
}

#[cfg(metalfx)]
struct FgTextures {
    input_size: [u32; 2],
    output_size: [u32; 2],
    last_dims: [u32; 4],
    params: wgpu::Buffer,
    color: [wgpu::TextureView; 2],
    depth: wgpu::TextureView,
    motion: wgpu::TextureView,
    output: wgpu::TextureView,
    output_buf: wgpu::Buffer,
    color_group: wgpu::BindGroup,
    motion_group: wgpu::BindGroup,
    output_group: wgpu::BindGroup,
    fresh: bool,
}

#[cfg(metalfx)]
impl FgTextures {
    fn make_view(d: &wgpu::Device, label: &str, format: wgpu::TextureFormat, [width, height]: [u32; 2]) -> wgpu::TextureView {
        d.create_texture(&wgpu::TextureDescriptor {
            label: Some(label),
            format,
            size: wgpu::Extent3d { width, height, depth_or_array_layers: 1 },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::TEXTURE_BINDING,
            view_formats: &[],
            texture_binding_view_dimension: None,
        })
        .create_view(&Default::default())
    }

    fn make_motion_group(d: &wgpu::Device, pipes: &FgPipelines, params: &wgpu::Buffer, targets: &Targets) -> wgpu::BindGroup {
        d.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("fg motion inputs"),
            layout: &pipes.motion.get_bind_group_layout(0),
            entries: &[
                wgpu::BindGroupEntry { binding: 0, resource: params.as_entire_binding() },
                wgpu::BindGroupEntry { binding: 2, resource: targets.buf("sample_vel").binding() },
            ],
        })
    }

    fn new(g: &gpu::Gpu, targets: &Targets, pipes: &FgPipelines, input_size: [u32; 2], output_size: [u32; 2]) -> Self {
        let d = &g.device;
        let params = d.create_buffer(&wgpu::BufferDescriptor {
            label: Some("fg params"),
            size: 16,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let color = [
            Self::make_view(d, "fg color 0", wgpu::TextureFormat::Bgra8Unorm, output_size),
            Self::make_view(d, "fg color 1", wgpu::TextureFormat::Bgra8Unorm, output_size),
        ];
        let depth = Self::make_view(d, "fg depth", wgpu::TextureFormat::R32Float, input_size);
        let motion = Self::make_view(d, "fg motion", wgpu::TextureFormat::Rg16Float, input_size);
        let output = Self::make_view(d, "fg output", wgpu::TextureFormat::Bgra8Unorm, output_size);
        let output_buf = d.create_buffer(&wgpu::BufferDescriptor {
            label: Some("fg out_px"),
            size: (output_size[0] as u64) * (output_size[1] as u64) * 4,
            usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_SRC | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let color_group = d.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("fg color input"),
            layout: &pipes.color.get_bind_group_layout(0),
            entries: &[
                wgpu::BindGroupEntry { binding: 0, resource: params.as_entire_binding() },
                wgpu::BindGroupEntry { binding: 1, resource: targets.out.as_entire_binding() },
            ],
        });
        let motion_group = Self::make_motion_group(d, pipes, &params, targets);
        let output_group = d.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("fg output"),
            layout: &pipes.output.get_bind_group_layout(0),
            entries: &[
                wgpu::BindGroupEntry { binding: 0, resource: params.as_entire_binding() },
                wgpu::BindGroupEntry { binding: 3, resource: wgpu::BindingResource::TextureView(&output) },
                wgpu::BindGroupEntry { binding: 4, resource: output_buf.as_entire_binding() },
            ],
        });
        Self {
            input_size,
            output_size,
            last_dims: [0; 4],
            params,
            color,
            depth,
            motion,
            output,
            output_buf,
            color_group,
            motion_group,
            output_group,
            fresh: true,
        }
    }

    fn resize_input(&mut self, g: &gpu::Gpu, targets: &Targets, pipes: &FgPipelines, input_size: [u32; 2]) {
        let d = &g.device;
        self.depth = Self::make_view(d, "fg depth", wgpu::TextureFormat::R32Float, input_size);
        self.motion = Self::make_view(d, "fg motion", wgpu::TextureFormat::Rg16Float, input_size);
        self.motion_group = Self::make_motion_group(d, pipes, &self.params, targets);
        self.input_size = input_size;
        self.last_dims = [0; 4];
    }

    fn pack(
        &mut self,
        e: &mut wgpu::CommandEncoder,
        pipes: &FgPipelines,
        cur_idx: usize,
        other_idx: usize,
        input: [u32; 2],
        output: [u32; 2],
    ) {
        fn attachment(view: &wgpu::TextureView) -> Option<wgpu::RenderPassColorAttachment<'_>> {
            Some(wgpu::RenderPassColorAttachment {
                view,
                depth_slice: None,
                resolve_target: None,
                ops: wgpu::Operations { load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT), store: wgpu::StoreOp::Store },
            })
        }
        if self.fresh {
            // Initialize output and ping-pong sibling before native MetalFX reads/writes them so wgpu never zero-clears
            // `output` on the first compute read.
            for view in [&self.output, &self.color[other_idx]] {
                drop(e.begin_render_pass(&wgpu::RenderPassDescriptor {
                    label: Some("fg texture init"),
                    color_attachments: &[attachment(view)],
                    ..Default::default()
                }));
            }
            self.fresh = false;
        }
        {
            let mut pass = e.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("fg color input"),
                color_attachments: &[attachment(&self.color[cur_idx])],
                ..Default::default()
            });
            pass.set_scissor_rect(0, 0, output[0], output[1]);
            pass.set_viewport(0.0, 0.0, output[0] as f32, output[1] as f32, 0.0, 1.0);
            pass.set_pipeline(&pipes.color);
            pass.set_bind_group(0, &self.color_group, &[]);
            pass.draw(0..3, 0..1);
        }
        {
            let attachments = [attachment(&self.depth), attachment(&self.motion)];
            let mut pass = e.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("fg motion inputs"),
                color_attachments: &attachments,
                ..Default::default()
            });
            pass.set_scissor_rect(0, 0, input[0], input[1]);
            pass.set_viewport(0.0, 0.0, input[0] as f32, input[1] as f32, 0.0, 1.0);
            pass.set_pipeline(&pipes.motion);
            pass.set_bind_group(0, &self.motion_group, &[]);
            pass.draw(0..3, 0..1);
        }
    }
}
