//! Raster input to the existing FSR provider. The renderer owns the color
//! transform, jitter and composition. Nothing here depends on ray queries.
use crate::{
    Context, ReconstructionSize, UpscaleProvider,
    fsr_sdk::{self, Fsr, Inputs},
};
use anyhow::{Result, ensure};
use wgpu::{Texture, TextureFormat as F, TextureUsages as U};

pub struct RasterInputs<'a> {
    pub color: Option<(&'a Texture, &'a Texture)>,
    pub depth: &'a Texture,
    pub velocity: &'a Texture,
    pub clip: [f32; 2],
    pub fov: f32,
    pub jitter: [f32; 2],
    pub reset: bool,
    /// The window blit preserves the output dimensions at the top left.
    pub native_canvas: bool,
    pub world: Option<[f32; 16]>,
}

#[derive(Default)]
pub struct RasterView {
    guides: Option<Guides>,
    output: Option<[u32; 2]>,
    fsr: Fsr,
    pub frames: u64,
    pub upscaled: u64,
}

impl Context {
    pub fn raster_fsr_available(&self) -> bool {
        match self.adapter_info.backend {
            wgpu::Backend::Vulkan => fsr_sdk::loader_path("amd_fidelityfx_upscaler_vk.dll").is_ok(),
            wgpu::Backend::Dx12 => fsr_sdk::loader_path("amd_fidelityfx_upscaler_dx12.dll").is_ok(),
            _ => false,
        }
    }
    pub fn frame_generation_active(&self) -> bool {
        self.presentation.as_ref().is_some_and(|p| p.active())
    }
}

impl RasterView {
    pub fn provider(&self) -> Option<&str> {
        self.fsr.version().filter(|s| !s.is_empty())
    }

    pub fn encode(
        &mut self,
        gpu: &Context,
        encoder: &mut wgpu::CommandEncoder,
        input: RasterInputs<'_>,
    ) -> Result<wgpu::CommandBuffer> {
        let RasterInputs {
            depth,
            velocity,
            color,
            clip,
            jitter,
            fov,
            reset,
            native_canvas,
            world,
        } = input;
        ensure!(
            depth.size() == velocity.size()
                && velocity.sample_count() == 1
                && depth.format().is_depth_stencil_format()
                && matches!(
                    velocity.format(),
                    F::Rgba16Float | F::Rg16Float | F::Rgba32Float | F::Rg32Float
                )
                && depth.depth_or_array_layers() == 1
                && depth.mip_level_count() == 1
                && velocity.mip_level_count() == 1
                && depth.usage().contains(U::TEXTURE_BINDING)
                && velocity.usage().contains(U::TEXTURE_BINDING),
            "invalid raster guides: depth {:?} {:?}, velocity {:?} {:?}",
            depth.size(),
            depth.format(),
            velocity.size(),
            velocity.format()
        );
        let size = [depth.width(), depth.height()];
        let changed = self
            .guides
            .as_ref()
            .is_none_or(|t| t.size != depth.size() || t.samples != depth.sample_count());
        if changed {
            eprintln!(
                "[gpu] raster guides {}x{} depth samples {}",
                size[0],
                size[1],
                depth.sample_count()
            );
            self.guides = Some(Guides::new(gpu, depth.size(), depth.sample_count()));
        }
        let guides = self.guides.as_ref().unwrap();
        let views = if let Some((src, dst)) = color {
            let output = [dst.width(), dst.height()];
            ensure!(
                src != dst
                    && src.size() == depth.size()
                    && src.sample_count() == 1
                    && dst.sample_count() == 1
                    && dst.depth_or_array_layers() == 1
                    && src.mip_level_count() == 1
                    && dst.mip_level_count() == 1
                    && src.format() == F::Rgba16Float
                    && dst.format() == F::Rgba16Float
                    && src.usage().contains(U::TEXTURE_BINDING)
                    && dst.usage().contains(U::STORAGE_BINDING)
                    && dst.width() >= size[0]
                    && dst.height() >= size[1],
                "invalid HDR raster input or storage output"
            );
            if self.output != Some(output) {
                let mut fsr = Fsr::raster();
                fsr.prepare(
                    gpu,
                    ReconstructionSize {
                        input: size,
                        output,
                        dynamic: true,
                    },
                )?;
                eprintln!(
                    "[gpu] raster FSR {:?} -> {:?} ({})",
                    size,
                    output,
                    fsr.version().unwrap_or("?")
                );
                self.fsr = fsr;
                self.output = Some(output);
            }
            Some((
                src.create_view(&Default::default()),
                dst.create_view(&Default::default()),
            ))
        } else {
            ensure!(
                gpu.frame_generation_active(),
                "no active raster reconstruction provider"
            );
            None
        };
        guides.encode(gpu, encoder, depth, velocity);
        let frame = Inputs {
            size,
            generation_size: if native_canvas {
                color.map_or(size, |(_, dst)| [dst.width(), dst.height()])
            } else {
                [0, 0]
            },
            depth: &guides.targets[0],
            motion: &guides.targets[1],
            color: views.as_ref().map(|(src, dst)| (src, dst)),
            clip,
            offset: jitter,
            fov,
            reset: reset || changed,
            world: world.as_ref(),
        };
        let commands = self.fsr.record(gpu, frame, encoder)?;
        self.frames += 1;
        self.upscaled += u64::from(color.is_some());
        Ok(commands)
    }
}

struct Guides {
    samples: u32,
    pipeline: wgpu::RenderPipeline,
    targets: [wgpu::TextureView; 2],
    size: wgpu::Extent3d,
}
impl Guides {
    fn new(g: &Context, size: wgpu::Extent3d, samples: u32) -> Self {
        let mut code = String::from(include_str!("raster_guides.wgsl"));
        if samples > 1 {
            let nearest = (1..samples).fold("textureLoad(z,p,0)".to_owned(), |prev, i| {
                format!("min({prev},textureLoad(z,p,{i}))")
            });
            code = code
                .replace("texture_depth_2d", "texture_depth_multisampled_2d")
                .replace("textureLoad(z,p,0)", &nearest);
        }
        let module = g.device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("raster depth and motion for AMD"),
            source: wgpu::ShaderSource::Wgsl(code.into()),
        });
        let formats = [F::R32Float, F::Rg16Float];
        let pipeline = g
            .device
            .create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some("AMD guide conversion"),
                layout: None,
                vertex: wgpu::VertexState {
                    module: &module,
                    entry_point: Some("triangle"),
                    buffers: &[],
                    compilation_options: Default::default(),
                },
                fragment: Some(wgpu::FragmentState {
                    module: &module,
                    entry_point: Some("pack"),
                    targets: &formats.map(|f| Some(f.into())),
                    compilation_options: Default::default(),
                }),
                primitive: Default::default(),
                depth_stencil: None,
                multisample: Default::default(),
                multiview_mask: None,
                cache: None,
            });
        let targets = formats.map(|format| {
            g.device
                .create_texture(&wgpu::TextureDescriptor {
                    label: Some("FSR guides"),
                    size,
                    mip_level_count: 1,
                    sample_count: 1,
                    dimension: wgpu::TextureDimension::D2,
                    format,
                    usage: U::TEXTURE_BINDING | U::RENDER_ATTACHMENT | U::COPY_SRC,
                    view_formats: &[],
                    texture_binding_view_dimension: None,
                })
                .create_view(&Default::default())
        });
        Guides {
            pipeline,
            targets,
            size,
            samples,
        }
    }
    fn encode(&self, g: &Context, e: &mut wgpu::CommandEncoder, z: &Texture, m: &Texture) {
        let dv = z.create_view(&wgpu::TextureViewDescriptor {
            aspect: wgpu::TextureAspect::DepthOnly,
            ..Default::default()
        });
        let mv = m.create_view(&Default::default());
        let group = g.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("Three.js raster inputs"),
            layout: &self.pipeline.get_bind_group_layout(0),
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::TextureView(&dv),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::TextureView(&mv),
                },
            ],
        });
        let colors = self.targets.each_ref().map(|view| {
            Some(wgpu::RenderPassColorAttachment {
                view,
                depth_slice: None,
                resolve_target: None,
                ops: wgpu::Operations {
                    load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                    store: wgpu::StoreOp::Store,
                },
            })
        });
        let mut pass = e.begin_render_pass(&wgpu::RenderPassDescriptor {
            label: Some("pack FSR"),
            color_attachments: &colors,
            depth_stencil_attachment: None,
            timestamp_writes: None,
            occlusion_query_set: None,
            multiview_mask: None,
        });
        pass.set_pipeline(&self.pipeline);
        pass.set_bind_group(0, &group, &[]);
        pass.draw(0..3, 0..1);
    }
}
