//! Programmable WGSL post-processing pass (`shaders/post_fx.wgsl`): compiles and dispatches `PostFunction`s
//! registered on the world and bound in `PostPreset::shaders`. Built lazily on first active shader so scenes
//! without custom post functions pay zero compile and dispatch cost.

use super::*;
use crate::desc::PostShaderRef;

/// Maximum chained custom post passes per frame (each occupies one 256-byte aligned dynamic uniform slot).
const MAX_PASSES: usize = 8;
const SLOT_BYTES: usize = 256;

#[repr(C)]
#[derive(Clone, Copy, Default, bytemuck::Pod, bytemuck::Zeroable)]
struct PostFxParams {
    size: [u32; 4],
    isz: [u32; 4],
    env: [f32; 4],
    cam: [f32; 4],
    p: [[f32; 4]; 8],
}

const _: () = assert!(std::mem::size_of::<PostFxParams>() <= SLOT_BYTES);

/// Compiled `post_fx.wgsl` pipeline, ping-pong bind groups over `Targets`' `fa`/`fb`, and dynamic uniform slots.
pub(super) struct PostFxGpu {
    fns: Vec<(String, String, String)>,
    layout: wgpu::BindGroupLayout,
    pipeline: wgpu::ComputePipeline,
    params: wgpu::Buffer,
    bg_ab: wgpu::BindGroup,
    bg_ba: wgpu::BindGroup,
    size: (u32, u32),
}

/// `post_fx.wgsl` with the scene's post functions (`fn post_<name>`) and their dispatch.
fn post_fx_source(fns: &[(String, String, String)]) -> String {
    let base = include_str!("../../shaders/post_fx.wgsl");
    let mut f = String::new();
    let mut seen = std::collections::HashSet::new();
    for (_, _, helpers) in fns {
        if !helpers.is_empty() && seen.insert(helpers.clone()) {
            f.push_str(helpers);
            f.push('\n');
        }
    }
    for (_, code, _) in fns {
        f.push_str(code);
        f.push('\n');
    }
    f.push_str("fn post_function(f: u32, c: vec3<f32>, i: PostIn, p: array<vec4<f32>, 8>) -> vec3<f32> {\n    switch f {\n");
    for (k, (id, _, _)) in fns.iter().enumerate() {
        f.push_str(&format!("        case {k}u {{ return post_{id}(c, i, p); }}\n"));
    }
    f.push_str("        default { return c; }\n    }\n}\n");
    let f = gpu::legacy_wgsl(f);
    let (head, rest) = base.split_once("// @post-functions-begin").unwrap();
    let (_, tail) = rest.split_once("// @post-functions-end").unwrap();
    format!("{head}{f}{tail}")
}

fn validate_post_fx_wgsl(src: &str) -> Result<(), String> {
    gpu::try_wesl_wgsl(src, &[], &[]).map(|_| ())
}

fn make_layout(d: &wgpu::Device) -> wgpu::BindGroupLayout {
    let sb = |binding: u32, read_only: bool| wgpu::BindGroupLayoutEntry {
        binding,
        visibility: wgpu::ShaderStages::COMPUTE,
        ty: wgpu::BindingType::Buffer { ty: wgpu::BufferBindingType::Storage { read_only }, has_dynamic_offset: false, min_binding_size: None },
        count: None,
    };
    d.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
        label: Some("post_fx"),
        entries: &[
            wgpu::BindGroupLayoutEntry {
                binding: 0,
                visibility: wgpu::ShaderStages::COMPUTE,
                ty: wgpu::BindingType::Buffer {
                    ty: wgpu::BufferBindingType::Uniform,
                    has_dynamic_offset: true,
                    min_binding_size: std::num::NonZeroU64::new(std::mem::size_of::<PostFxParams>() as u64),
                },
                count: None,
            },
            sb(1, true),
            sb(2, false),
            sb(3, true),
            sb(4, true),
            sb(5, true),
        ],
    })
}

fn make_bind_groups(d: &wgpu::Device, layout: &wgpu::BindGroupLayout, params: &wgpu::Buffer, targets: &Targets) -> (wgpu::BindGroup, wgpu::BindGroup) {
    let make = |label: &str, src: &str, dst: &str| {
        d.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some(label),
            layout,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                        buffer: params,
                        offset: 0,
                        size: std::num::NonZeroU64::new(std::mem::size_of::<PostFxParams>() as u64),
                    }),
                },
                wgpu::BindGroupEntry { binding: 1, resource: targets.buf(src).binding() },
                wgpu::BindGroupEntry { binding: 2, resource: targets.buf(dst).binding() },
                wgpu::BindGroupEntry { binding: 3, resource: targets.buf("bloom_a").binding() },
                wgpu::BindGroupEntry { binding: 4, resource: targets.buf("sample_vel").binding() },
                wgpu::BindGroupEntry { binding: 5, resource: targets.buf("ae_state").binding() },
            ],
        })
    };
    (make("post_fx ab", "fa", "fb"), make("post_fx ba", "fb", "fa"))
}

impl PostFxGpu {
    pub(super) fn new(g: &gpu::Gpu, targets: &Targets, size: (u32, u32), fns: Vec<(String, String, String)>) -> Self {
        let d = &g.device;
        let layout = make_layout(d);
        let candidate = post_fx_source(&fns);
        let src = match validate_post_fx_wgsl(&candidate) {
            Ok(()) => candidate,
            Err(e) => {
                let msg = format!("this scene's post functions do not compile, so custom post passes are skipped: {e}");
                #[cfg(not(target_arch = "wasm32"))]
                crate::script::engine_log("error", &msg);
                #[cfg(target_arch = "wasm32")]
                eprintln!("{msg}");
                post_fx_source(&[])
            }
        };
        let module = d.create_shader_module(wgpu::ShaderModuleDescriptor { label: Some("post_fx"), source: wgpu::ShaderSource::Wgsl(src.into()) });
        let pl = d.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor { label: Some("post_fx"), bind_group_layouts: &[Some(&layout)], immediate_size: 0 });
        let pipeline = d.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
            label: Some("post_fx"),
            layout: Some(&pl),
            module: &module,
            entry_point: Some("post_fx"),
            compilation_options: Default::default(),
            cache: g.cache(),
        });
        let params = d.create_buffer(&wgpu::BufferDescriptor {
            label: Some("post_fx params"),
            size: (MAX_PASSES * SLOT_BYTES) as u64,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let (bg_ab, bg_ba) = make_bind_groups(d, &layout, &params, targets);
        Self { fns, layout, pipeline, params, bg_ab, bg_ba, size }
    }

    pub(super) fn matches(&self, fns: &[(String, String, String)]) -> bool {
        self.fns == fns
    }

    pub(super) fn ensure_targets(&mut self, d: &wgpu::Device, targets: &Targets, size: (u32, u32)) {
        if self.size != size {
            (self.bg_ab, self.bg_ba) = make_bind_groups(d, &self.layout, &self.params, targets);
            self.size = size;
        }
    }

    /// Uploads per-pass parameters for `shaders` and returns how many resolved passes will run (0 = none).
    pub(super) fn prepare(
        &self,
        q: &wgpu::Queue,
        shaders: &[PostShaderRef],
        out: (u32, u32),
        traced: (u32, u32),
        frame: u32,
        auto_exp: bool,
        bloom_on: bool,
        time: f32,
        dt: f32,
        rain: f32,
        wetness: f32,
        manual_exposure: f32,
    ) -> usize {
        let mut buf = vec![0u8; MAX_PASSES * SLOT_BYTES];
        let mut count = 0usize;
        let aspect = out.0 as f32 / out.1.max(1) as f32;
        for s in shaders {
            if count >= MAX_PASSES {
                break;
            }
            let Some(fn_idx) = self.fns.iter().position(|(name, ..)| name == &s.id) else { continue };
            let mut p = [[0f32; 4]; 8];
            for (k, &v) in s.params.iter().take(32).enumerate() {
                p[k / 4][k % 4] = v;
            }
            let u = PostFxParams {
                size: [out.0, out.1, frame, fn_idx as u32],
                isz: [traced.0, traced.1, auto_exp as u32, bloom_on as u32],
                env: [time, dt, rain, wetness],
                cam: [manual_exposure, aspect, 0.0, 0.0],
                p,
            };
            let bytes = bytemuck::bytes_of(&u);
            buf[count * SLOT_BYTES..count * SLOT_BYTES + bytes.len()].copy_from_slice(bytes);
            count += 1;
        }
        if count > 0 {
            q.write_buffer(&self.params, 0, &buf[..count * SLOT_BYTES]);
        }
        count
    }

    /// Dispatches `count` chained passes ping-ponging `fa -> fb -> fa ...`. Returns true when the final result sits
    /// in `fb` (odd `count`) and needs a buffer copy back into `fa` before `post`.
    pub(super) fn dispatch<'a>(&'a self, pass: &mut wgpu::ComputePass<'a>, count: usize, out: (u32, u32)) -> bool {
        if count == 0 {
            return false;
        }
        pass.set_pipeline(&self.pipeline);
        let (gx, gy) = (out.0.div_ceil(8), out.1.div_ceil(8));
        for k in 0..count {
            let bg = if k % 2 == 0 { &self.bg_ab } else { &self.bg_ba };
            pass.set_bind_group(0, bg, &[(k * SLOT_BYTES) as u32]);
            pass.dispatch_workgroups(gx, gy, 1);
        }
        count % 2 == 1
    }
}
