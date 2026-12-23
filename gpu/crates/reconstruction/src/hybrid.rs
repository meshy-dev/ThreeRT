//! HDR reconstruction for a texture-backed renderer. The caller records the
//! returned command buffer directly after the packing encoder on the same queue.
#[cfg(any(dlss, metalfx, fsr_sdk))]
use crate::Prepared;
use crate::{
    Context, JointGuides, JointProvider, ReconstructionFrame, ReconstructionSize, UpscaleProvider,
};
use anyhow::{Result, ensure};
use wgpu::{
    Buffer, CommandBuffer, CommandEncoder, Texture, TextureFormat::*, TextureUsages as Usage,
    TextureView, util::DeviceExt,
};

/// Input textures are owned by the renderer. All signals are in linear HDR.
#[derive(Clone, Debug, PartialEq)]
pub struct Inputs {
    pub color: Texture,
    pub output: Texture,
    pub depth: Texture,
    pub velocity: Option<Texture>,
    pub normal_id: Texture,
    pub movement: Option<Buffer>,
    pub specular: Option<Texture>,
    /// Optional RGBA16F shading guide. XY is the octahedral world normal,
    /// Z is linear roughness or negative to use the geometric fallback.
    pub reflection_surface: Option<Texture>,
    /// RG32Uint with two packed UNORM colors. Diffuse includes the metalness
    /// attenuation. The high byte of directional specular is 255 when valid.
    pub material_albedo: Option<Texture>,
}

pub struct Camera {
    pub view: [f32; 16],
    pub projection: [f32; 16],
    pub jitter: [f32; 2],
    /// The factor from scene radiance to display white.
    pub exposure: f32,
    pub reset: bool,
}

impl Inputs {
    fn check(&self, size: ReconstructionSize, temporal: bool) -> Result<()> {
        let valid = |t: &Texture, dim: [u32; 2]| {
            t.dimension() == wgpu::TextureDimension::D2
                && t.depth_or_array_layers() == 1
                && t.sample_count() == 1
                && [t.width(), t.height()] == dim
                && t.usage().contains(Usage::TEXTURE_BINDING)
        };
        ensure!(
            valid(&self.color, size.input) && self.color.format() == Rgba16Float,
            "expected single-sample RGBA16F color input"
        );
        ensure!(
            valid(&self.output, size.output)
                && self.output.format() == Rgba16Float
                && self
                    .output
                    .usage()
                    .contains(Usage::STORAGE_BINDING | Usage::COPY_DST)
                && self.output != self.color,
            "expected a distinct, writable RGBA16F output"
        );
        if temporal {
            ensure!(
                valid(&self.depth, size.input)
                    && matches!(
                        self.depth.format(),
                        Depth16Unorm | Depth24Plus | Depth32Float
                    ),
                "invalid depth input"
            );
            let rgba = |t: &Texture| {
                valid(t, size.input) && t.format() == Rgba16Float && t != &self.output
            };
            ensure!(
                rgba(&self.normal_id)
                    && self.velocity.as_ref().is_some_and(rgba)
                    && self.specular.as_ref().is_none_or(rgba)
                    && self.reflection_surface.as_ref().is_none_or(rgba),
                "invalid motion, normal or reflection input"
            );
            ensure!(
                self.material_albedo
                    .as_ref()
                    .is_none_or(|t| valid(t, size.input) && t.format() == Rg32Uint),
                "expected a sampleable RG32Uint material albedo at input resolution"
            );
            ensure!(
                self.movement
                    .as_ref()
                    .is_some_and(
                        |b| b.usage().contains(wgpu::BufferUsages::STORAGE) && b.size() >= 64
                    ),
                "invalid movement storage"
            );
        }
        Ok(())
    }
}

fn constants(g: &Context, values: &[u32]) -> Buffer {
    let data: Vec<u8> = values.iter().flat_map(|x| x.to_le_bytes()).collect();
    g.device
        .create_buffer_init(&wgpu::util::BufferInitDescriptor {
            label: Some("reconstruction constants"),
            contents: &data,
            usage: wgpu::BufferUsages::UNIFORM,
        })
}

fn view(t: &Texture) -> TextureView {
    t.create_view(&wgpu::TextureViewDescriptor {
        mip_level_count: Some(1),
        ..Default::default()
    })
}

fn tex(binding: u32, v: &TextureView) -> wgpu::BindGroupEntry<'_> {
    wgpu::BindGroupEntry {
        binding,
        resource: wgpu::BindingResource::TextureView(v),
    }
}

struct Pack {
    pipeline: wgpu::RenderPipeline,
    signals: Vec<TextureView>,
}

impl Pack {
    fn new(
        g: &Context,
        module: &wgpu::ShaderModule,
        entry: &str,
        formats: &[wgpu::TextureFormat],
        size: [u32; 2],
        share_targets: Option<&Pack>,
    ) -> Self {
        let targets: Vec<_> = formats.iter().map(|&format| Some(format.into())).collect();
        let pipeline = g
            .device
            .create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some(entry),
                layout: None,
                vertex: wgpu::VertexState {
                    module,
                    entry_point: Some("triangle"),
                    buffers: &[],
                    compilation_options: Default::default(),
                },
                fragment: Some(wgpu::FragmentState {
                    module,
                    entry_point: Some(entry),
                    compilation_options: Default::default(),
                    targets: &targets,
                }),
                primitive: Default::default(),
                depth_stencil: None,
                multisample: Default::default(),
                multiview_mask: None,
                cache: g.cache(),
            });
        if let Some(other) = share_targets {
            return Self {
                pipeline,
                signals: other.signals.clone(),
            };
        }
        let signals = formats
            .iter()
            .map(|&format| {
                view(&g.device.create_texture(&wgpu::TextureDescriptor {
                    label: Some(entry),
                    format,
                    usage: Usage::TEXTURE_BINDING | Usage::RENDER_ATTACHMENT,
                    size: wgpu::Extent3d {
                        width: size[0],
                        height: size[1],
                        depth_or_array_layers: 1,
                    },
                    mip_level_count: 1,
                    sample_count: 1,
                    dimension: wgpu::TextureDimension::D2,
                    view_formats: &[],
                    texture_binding_view_dimension: None,
                }))
            })
            .collect();
        Self { pipeline, signals }
    }

    fn bind(&self, g: &Context, entries: &[wgpu::BindGroupEntry]) -> wgpu::BindGroup {
        g.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("reconstruction inputs"),
            layout: &self.pipeline.get_bind_group_layout(0),
            entries,
        })
    }

    fn encode(&self, encoder: &mut CommandEncoder, group: &wgpu::BindGroup) {
        let colors: Vec<_> = self
            .signals
            .iter()
            .map(|v| {
                Some(wgpu::RenderPassColorAttachment {
                    view: v,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                        store: wgpu::StoreOp::Store,
                    },
                })
            })
            .collect();
        let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
            label: Some("reconstruction signals"),
            color_attachments: &colors,
            depth_stencil_attachment: None,
            timestamp_writes: None,
            occlusion_query_set: None,
            multiview_mask: None,
        });
        pass.set_pipeline(&self.pipeline);
        pass.set_bind_group(0, group, &[]);
        pass.draw(0..3, 0..1);
    }
}

// Both guide variants write the same targets. Compile each layout only when
// requested, so a view without material albedo needs no integer texture.
struct GuidePipelines {
    module: wgpu::ShaderModule,
    size: [u32; 2],
    plain: Option<Pack>,
    material: Option<Pack>,
}

impl GuidePipelines {
    fn select(&mut self, g: &Context, material: bool) -> &Pack {
        let (active, other, entry) = if material {
            (&mut self.material, &self.plain, "guidesWithMaterial")
        } else {
            (&mut self.plain, &self.material, "guides")
        };
        active.get_or_insert_with(|| {
            Pack::new(
                g,
                &self.module,
                entry,
                &[Rgba8Unorm, Rgba8Unorm, Rgba16Float, R16Float, R16Float],
                self.size,
                other.as_ref(),
            )
        })
    }
}

struct Signals {
    base: Pack,
    guides: Option<GuidePipelines>,
    restore: wgpu::ComputePipeline,
    /// What the provider writes, in its own unit.
    resolved: Texture,
}

struct Bindings {
    inputs: Inputs,
    z: [f32; 2],
    unit: f32,
    base: wgpu::BindGroup,
    guides: Option<wgpu::BindGroup>,
    restore: wgpu::BindGroup,
    output: TextureView,
}

impl Bindings {
    fn sources_changed(&self, next: &Inputs) -> bool {
        let old = &self.inputs;
        old.color != next.color
            || old.depth != next.depth
            || old.velocity != next.velocity
            || (self.guides.is_some()
                && (old.normal_id != next.normal_id
                    || old.movement != next.movement
                    || old.specular != next.specular
                    || old.reflection_surface != next.reflection_surface
                    || old.material_albedo != next.material_albedo))
    }
}

impl Signals {
    fn new(g: &Context, size: ReconstructionSize, joint: bool) -> Self {
        let module = g.device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("Three.js reconstruction"),
            source: wgpu::ShaderSource::Wgsl(include_str!("pack.wgsl").into()),
        });
        let mut formats = vec![Rgba16Float, R32Float, Rg16Float, R8Unorm];
        if joint {
            formats.extend([Rgba16Float, R8Unorm]);
        }
        let base = Pack::new(
            g,
            &module,
            if joint { "joint" } else { "upscale" },
            &formats,
            size.input,
            None,
        );
        let restore = g
            .device
            .create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                label: Some("reconstruction radiance"),
                layout: None,
                module: &module,
                entry_point: Some("restore"),
                compilation_options: Default::default(),
                cache: g.cache(),
            });
        let resolved = g.device.create_texture(&wgpu::TextureDescriptor {
            label: Some("reconstruction output"),
            format: Rgba16Float,
            usage: Usage::TEXTURE_BINDING
                | Usage::STORAGE_BINDING
                | Usage::RENDER_ATTACHMENT
                | Usage::COPY_DST,
            size: wgpu::Extent3d {
                width: size.output[0],
                height: size.output[1],
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            view_formats: &[],
            texture_binding_view_dimension: None,
        });
        let guides = joint.then_some(GuidePipelines {
            module,
            size: size.input,
            plain: None,
            material: None,
        });
        Self {
            base,
            guides,
            restore,
            resolved,
        }
    }

    fn bind(&mut self, g: &Context, t: Inputs, z: [f32; 2], unit: f32) -> Bindings {
        let present = |texture: &Option<Texture>| {
            if texture.is_some() {
                1.0f32.to_bits()
            } else {
                0
            }
        };
        let uniform = constants(
            g,
            &[
                z[0].to_bits(),
                z[1].to_bits(),
                present(&t.reflection_surface),
                present(&t.specular),
                unit.to_bits(),
                0,
                0,
                0,
            ],
        );
        let params = wgpu::BindGroupEntry {
            binding: 0,
            resource: uniform.as_entire_binding(),
        };
        let color = view(&t.color);
        let depth = view(&t.depth);
        let motion = view(t.velocity.as_ref().unwrap());
        let normal;
        let mut entries = vec![
            params.clone(),
            tex(1, &color),
            tex(2, &depth),
            tex(3, &motion),
        ];
        let guides = if let Some(pipelines) = &mut self.guides {
            normal = view(&t.normal_id);
            let surface = t.reflection_surface.as_ref().map(view);
            let mirror = view(t.specular.as_ref().unwrap_or(&t.color));
            let albedo = t.material_albedo.as_ref().map(view);
            let movements = wgpu::BindGroupEntry {
                binding: 5,
                resource: t.movement.as_ref().unwrap().as_entire_binding(),
            };
            entries.extend([tex(4, &normal), movements.clone()]);
            let mut guides = vec![
                params,
                tex(4, &normal),
                movements,
                tex(6, &mirror),
                tex(7, surface.as_ref().unwrap_or(&normal)),
            ];
            if let Some(v) = &albedo {
                guides.push(tex(8, v));
            }
            Some(pipelines.select(g, albedo.is_some()).bind(g, &guides))
        } else {
            None
        };
        let output = view(&self.resolved);
        let restore = g.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("reconstruction radiance"),
            layout: &self.restore.get_bind_group_layout(0),
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: uniform.as_entire_binding(),
                },
                tex(9, &output),
                tex(10, &view(&t.output)),
            ],
        });
        Bindings {
            base: self.base.bind(g, &entries),
            guides,
            restore,
            output,
            inputs: t,
            z,
            unit,
        }
    }
}

#[cfg_attr(not(any(dlss, metalfx, fsr_sdk)), allow(dead_code))]
enum Provider {
    Upscale(&'static str, Box<dyn UpscaleProvider>),
    Joint(Box<dyn JointProvider>),
    Fallback,
}

impl Provider {
    /// Display whites a unit of the provider's color is. A scaler takes HDR radiance well below white.
    fn white_units(&self) -> f32 {
        match self {
            Self::Joint(p) => p.white_units(),
            _ => 32.0,
        }
    }

    fn name(&self) -> &'static str {
        match self {
            Self::Upscale(name, _) => name,
            Self::Joint(_) => {
                if cfg!(metalfx) {
                    "metalfx-denoised"
                } else {
                    "dlss-rr"
                }
            }
            Self::Fallback => "temporal",
        }
    }

    #[cfg(not(any(dlss, metalfx, fsr_sdk)))]
    fn create(_: &Context, _: &mut ReconstructionSize, method: &str) -> Result<Self> {
        anyhow::bail!("{method} is not available in this build on this platform")
    }

    #[cfg(any(dlss, metalfx, fsr_sdk))]
    fn create(g: &Context, size: &mut ReconstructionSize, method: &str) -> Result<Self> {
        let mut p = match method {
            #[cfg(dlss)]
            "dlss" => Self::Upscale("dlss", Box::<crate::dlss::Dlss>::default()),
            #[cfg(dlss)]
            "auto" if g.dlss_supported() => return Self::create(g, size, "dlss"),
            #[cfg(fsr_sdk)]
            "fsr" | "auto" => Self::Upscale("fsr", Box::<crate::fsr_sdk::Fsr>::default()),
            #[cfg(dlss)]
            "dlss-rr" => {
                let mut rr = Box::<crate::dlss::DlssRr>::default();
                match rr.prepare_view(g, size)? {
                    Prepared::Ready { capacity } if capacity == size.input => {
                        return Ok(Self::Joint(rr));
                    }
                    Prepared::Ready { .. } => anyhow::bail!("unsupported dynamic RR input size"),
                    Prepared::Unsupported(why) => anyhow::bail!("{why}"),
                }
            }
            #[cfg(metalfx)]
            "metalfx" | "auto" => {
                Self::Upscale("metalfx", Box::new(crate::metalfx::MetalFx::upscaler()))
            }
            #[cfg(metalfx)]
            "metalfx-denoised" => Self::Joint(Box::new(crate::metalfx::MetalFx::denoiser())),
            #[cfg(not(fsr_sdk))]
            "fsr" => anyhow::bail!("FSR SDK unavailable in this build"),
            #[cfg(not(any(metalfx, fsr_sdk)))]
            "auto" => anyhow::bail!("no native temporal upscaler available"),
            _ => anyhow::bail!("{method} is not available in this build on this platform"),
        };
        let state = match &mut p {
            Self::Fallback => unreachable!(),
            Self::Upscale(_, s) => s.prepare(g, *size)?,
            Self::Joint(s) => s.prepare(g, *size)?,
        };
        match state {
            Prepared::Ready { capacity } if capacity == size.input => Ok(p),
            Prepared::Ready { .. } => anyhow::bail!("unsupported dynamic input size"),
            Prepared::Unsupported(why) => anyhow::bail!("{why}"),
        }
    }
}

pub struct View {
    requested: String,
    requested_size: ReconstructionSize,
    size: ReconstructionSize,
    provider: Provider,
    reason: Option<String>,
    bindings: Option<Bindings>,
    signals: Option<Signals>,
    /// The exposure the provider's unit follows. A history holds one unit, so a camera that adapts a little keeps it.
    exposure: f32,
}

impl View {
    pub fn new(g: &Context, size: ReconstructionSize, method: &str) -> Result<Self> {
        for i in 0..2 {
            ensure!(
                size.input[i] > 0
                    && size.input[i] <= size.output[i]
                    && size.output[i] <= g.device.limits().max_texture_dimension_2d,
                "invalid reconstruction dimensions"
            );
        }
        let requested_size = size;
        let mut size = size;
        let (provider, reason) = match Provider::create(g, &mut size, method) {
            Ok(v) => (v, None),
            Err(err) => {
                size = requested_size;
                (Provider::Fallback, Some(format!("{err:#}")))
            }
        };
        Ok(Self {
            requested: method.into(),
            requested_size,
            size,
            provider,
            reason,
            bindings: None,
            signals: None,
            exposure: 0.0,
        })
    }

    pub fn matches(&self, size: ReconstructionSize, method: &str) -> bool {
        self.requested_size == size && self.requested == method
    }
    pub fn version(&self) -> Option<&str> {
        match &self.provider {
            Provider::Upscale(_, provider) => provider.version(),
            _ => None,
        }
    }

    /// Keep a compatible display history when only the primary size changes.
    /// Joint providers and out-of-range requests renegotiate from scratch.
    pub fn resize_input(&mut self, size: ReconstructionSize, method: &str) -> bool {
        if self.requested != method
            || size.output != self.size.output
            || size.dynamic != self.size.dynamic
            || (0..2).any(|i| size.input[i] == 0 || size.input[i] > size.output[i])
        {
            return false;
        }
        let Provider::Upscale(_, provider) = &mut self.provider else {
            return false;
        };
        if !provider.resize_input(size) {
            return false;
        }
        self.requested_size = size;
        self.size = size;
        self.signals = None;
        true
    }

    pub fn input_size(&self) -> [u32; 2] {
        self.size.input
    }
    pub fn status(&self) -> (&'static str, Option<&str>) {
        (self.provider.name(), self.reason.as_deref())
    }

    /// Keep a failed provider out of the loop until a resize or method change.
    /// The current HDR input is still valid and can be resolved immediately.
    /// After a provider ran, submit the returned commands and record [`Self::finish`] behind them.
    pub fn encode(
        &mut self,
        g: &Context,
        t: Inputs,
        camera: Camera,
        encoder: &mut CommandEncoder,
    ) -> Result<Option<CommandBuffer>> {
        let temporal = !matches!(self.provider, Provider::Fallback);
        t.check(self.size, temporal)?;
        if temporal {
            match self.native(g, t, camera, encoder) {
                Ok(buffer) => return Ok(buffer),
                Err(err) => {
                    self.reason = Some(format!("{err:#}"));
                    self.provider = Provider::Fallback;
                    self.bindings = None;
                    self.signals = None;
                }
            }
        }
        // The caller resolves this same HDR frame with its temporal shader.
        Ok(None)
    }

    fn native(
        &mut self,
        g: &Context,
        t: Inputs,
        camera: Camera,
        encoder: &mut CommandEncoder,
    ) -> Result<Option<CommandBuffer>> {
        let z = [camera.projection[10], camera.projection[14]];
        ensure!(
            z[1] < 0.0 && camera.projection[11] == -1.0,
            "a perspective camera is required"
        );
        // Display history belongs to the view. Rotating source attachments or
        // growing the movement table only changes what the packing passes read.
        let joint = matches!(self.provider, Provider::Joint(_));
        let exposure = camera.exposure.clamp(1e-5, 64.0);
        if !(0.5..=2.0).contains(&(exposure / self.exposure)) {
            self.exposure = exposure;
        }
        let unit = self.provider.white_units() / self.exposure;
        let fresh = self
            .bindings
            .as_ref()
            .is_none_or(|b| b.z != z || b.unit != unit || b.inputs.output != t.output);
        let rebind = fresh
            || self.signals.is_none()
            || self
                .bindings
                .as_ref()
                .is_some_and(|b| b.sources_changed(&t));
        let s = self.signals.get_or_insert_with(|| {
            let s = Signals::new(g, self.size, joint);
            // wgpu cannot see an external storage write. Register a partial copy
            // before first use to trigger its lazy clear here, not at first sampling.
            // This also keeps initialization safe if the caller drops the commands.
            let zero = g.device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("reconstruction output initialization"),
                size: 8,
                usage: wgpu::BufferUsages::COPY_SRC,
                mapped_at_creation: false,
            });
            encoder.copy_buffer_to_texture(
                wgpu::TexelCopyBufferInfo {
                    buffer: &zero,
                    layout: Default::default(),
                },
                s.resolved.as_image_copy(),
                wgpu::Extent3d {
                    width: 1,
                    height: 1,
                    depth_or_array_layers: 1,
                },
            );
            s
        });
        if rebind {
            self.bindings = Some(s.bind(g, t, z, unit));
        } else if !joint {
            // Avoid retaining discarded guide resources from a previous frame.
            self.bindings.as_mut().unwrap().inputs = t;
        }
        let bindings = self.bindings.as_ref().unwrap();
        s.base.encode(encoder, &bindings.base);
        let b = &s.base.signals;
        let mut projection = camera.projection;
        projection[10] = 0.0;
        projection[14] = 0.01;
        let frame = ReconstructionFrame {
            gpu: g,
            size: self.size,
            color: &b[0],
            depth: &b[1],
            motion: &b[2],
            reactive: &b[3],
            output: &bindings.output,
            radiance_unit: unit,
            jitter: camera.jitter,
            reset: fresh || camera.reset,
            world_to_view: camera.view,
            view_to_clip: projection,
        };
        match &mut self.provider {
            Provider::Fallback => unreachable!(),
            Provider::Upscale(_, p) => p.encode(frame, encoder),
            Provider::Joint(p) => {
                let guides = s
                    .guides
                    .as_mut()
                    .unwrap()
                    .select(g, bindings.inputs.material_albedo.is_some());
                guides.encode(encoder, bindings.guides.as_ref().unwrap());
                let a = &guides.signals;
                p.encode(
                    frame,
                    JointGuides {
                        overlay: &b[4],
                        bypass: &b[5],
                        diffuse_albedo: &a[0],
                        specular_albedo: &a[1],
                        normal: &a[2],
                        roughness: &a[3],
                        specular_hit_distance: &a[4],
                    },
                    encoder,
                )
            }
        }
    }

    /// Write the provider's picture to the caller's output as scene radiance.
    pub fn finish(&self, encoder: &mut CommandEncoder) {
        let (Some(s), Some(b)) = (&self.signals, &self.bindings) else {
            return;
        };
        let mut pass = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
            label: Some("reconstruction radiance"),
            timestamp_writes: None,
        });
        pass.set_pipeline(&s.restore);
        pass.set_bind_group(0, &b.restore, &[]);
        pass.dispatch_workgroups(
            self.size.output[0].div_ceil(8),
            self.size.output[1].div_ceil(8),
            1,
        );
    }
}

#[cfg(test)]
mod tests;
