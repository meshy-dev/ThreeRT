//! `GPUCanvasContext` backing: the window canvas (renders into a texture the host supplies each
//! frame) and owned canvases (DOM / OffscreenCanvas / headless: an owned texture).
use crate::res::{Res, Slab, TextureRes};

#[derive(Clone, Debug, PartialEq)]
pub struct Config {
    pub format: wgpu::TextureFormat,
    pub usage: wgpu::TextureUsages,
    /// alphaMode "premultiplied" (else "opaque")
    pub premultiplied: bool,
    pub view_formats: Vec<wgpu::TextureFormat>,
}

pub struct Canvas {
    pub window: bool,
    pub width: u32,
    pub height: u32,
    pub config: Option<Config>,
    /// owned texture (owned canvases, or the window canvas when it cannot render direct)
    pub owned: Option<(u32, wgpu::Texture)>,
    /// texture id handed out since the last frame boundary (0 = none)
    pub current: u32,
    /// Direct views expire on presentation. Waiting for JS GC can keep an
    /// old swapchain image alive across DXGI ResizeBuffers and fail resize.
    pub direct_views: Vec<u32>,
    /// the current texture still needs its implicit clear (first pass loads → clears)
    pub pending_clear: bool,
    /// `current` holds a `Res::DeferredCanvas` placeholder whose host surface
    /// image has not been acquired yet (deferred until first actual use).
    pub deferred: bool,
}

/// What the host gave us for this frame.
pub struct Target {
    pub texture: wgpu::Texture,
    pub logical: (f64, f64),
}

impl Canvas {
    pub fn new(window: bool, width: u32, height: u32) -> Self {
        Canvas { window, width, height, config: None, owned: None, current: 0, direct_views: Vec::new(), pending_clear: false, deferred: false }
    }

    /// Drop textures (unconfigure / resize / reset). Removes our slab entries; JS objects for
    /// them become invalid like a destroyed texture.
    pub fn drop_textures(&mut self, slab: &mut Slab) {
        if let Some((id, tex)) = self.owned.take() {
            tex.destroy();
            slab.remove(id);
        }
        self.release_current(slab);
    }

    /// End of a frame: the current texture is "presented"; the next getCurrentTexture starts a
    /// new one (owned textures are reused but cleared again).
    pub fn release_current(&mut self, slab: &mut Slab) {
        for id in self.direct_views.drain(..) {
            slab.remove(id);
        }
        if self.current != 0 && self.owned.as_ref().map(|o| o.0) != Some(self.current) {
            // a host target registered for this frame
            slab.remove(self.current);
        }
        self.current = 0;
        self.pending_clear = false;
        self.deferred = false;
    }

    /// Hand out a deferred placeholder texture id without acquiring the host
    /// swapchain image yet; [`materialize`] swaps it in-place on first use.
    /// Any existing `owned` intermediate stays alive until [`materialize`]
    /// knows whether the acquired surface can be rendered to directly.
    pub fn defer_texture(&mut self, slab: &mut Slab) -> u32 {
        if self.current != 0 && slab.get(self.current).is_some() {
            return self.current;
        }
        let id = slab.insert(Res::DeferredCanvas);
        self.current = id;
        self.pending_clear = true;
        self.deferred = true;
        id
    }

    /// Replace a deferred canvas texture and all its deferred views in-place with
    /// real `wgpu::Texture` / `wgpu::TextureView` handles (or reuse/allocate an
    /// owned fallback when direct rendering is unavailable).
    ///
    /// Returns `Some(tex)` when an existing owned fallback texture was reused so
    /// the caller can clear stale texels from the previous frame in queue order.
    pub fn materialize(&mut self, dev: &wgpu::Device, slab: &mut Slab, target: Option<&Target>) -> Option<wgpu::Texture> {
        if !self.deferred {
            return None;
        }
        self.deferred = false;
        let tex_id = self.current;
        if tex_id == 0 {
            return None;
        }
        let Some(cfg) = self.config.clone() else { return None };
        let (tex, format, size, usage, reused_owned) = match target.filter(|t| self.window && self.direct_ok(t)) {
            Some(t) => {
                // Direct swapchain target: drop any stale owned intermediate now.
                if let Some((old_id, old_tex)) = self.owned.take() {
                    old_tex.destroy();
                    slab.remove(old_id);
                }
                let tex = t.texture.clone();
                let fmt = tex.format();
                let sz = tex.size();
                let u = tex.usage();
                (tex, fmt, sz, u, None)
            }
            None => {
                let usage = cfg.usage
                    | wgpu::TextureUsages::COPY_SRC
                    | if self.window { wgpu::TextureUsages::TEXTURE_BINDING } else { wgpu::TextureUsages::empty() };
                let size = wgpu::Extent3d { width: self.width, height: self.height, depth_or_array_layers: 1 };
                // Only reuse when RENDER_ATTACHMENT allows clearing stale pixels; otherwise
                // allocate a fresh zero-initialized texture.
                let reusable = usage.contains(wgpu::TextureUsages::RENDER_ATTACHMENT)
                    && self.owned.as_ref().is_some_and(|(_, t)| {
                        t.width() == self.width && t.height() == self.height && t.format() == cfg.format && t.usage() == usage
                    });
                let tex = if reusable {
                    let (old_id, old_tex) = self.owned.take().unwrap();
                    // Move the existing GPU texture handle into `tex_id` without destroying it.
                    if old_id != tex_id {
                        slab.remove(old_id);
                    }
                    old_tex
                } else {
                    if let Some((old_id, old_tex)) = self.owned.take() {
                        old_tex.destroy();
                        slab.remove(old_id);
                    }
                    dev.create_texture(&wgpu::TextureDescriptor {
                        texture_binding_view_dimension: None,
                        label: Some("canvas"),
                        size,
                        mip_level_count: 1,
                        sample_count: 1,
                        dimension: wgpu::TextureDimension::D2,
                        format: cfg.format,
                        usage,
                        view_formats: &cfg.view_formats,
                    })
                };
                self.owned = Some((tex_id, tex.clone()));
                let reused = reusable.then(|| tex.clone());
                (tex, cfg.format, size, usage, reused)
            }
        };
        slab.replace(
            tex_id,
            Res::Texture(TextureRes {
                format,
                size,
                mips: 1,
                samples: 1,
                dimension: wgpu::TextureDimension::D2,
                usage,
                canvas: true,
                tex: tex.clone(),
            }),
        );
        // Materialize every deferred view created against `tex_id` in-place.
        // Keep `direct_views` populated so `release_current` cleans up these
        // frame-scoped views at end-of-frame on both direct and owned paths.
        for &vid in &self.direct_views {
            let spec_opt = match slab.get(vid) {
                Some(Res::DeferredCanvasView { texture, desc }) if *texture == tex_id => Some(desc.clone()),
                _ => None,
            };
            if let Some(spec_opt) = spec_opt {
                let (view, base_mip, vfmt) = match spec_opt {
                    Some(spec) => (tex.create_view(&spec.desc()), spec.base_mip, spec.format.unwrap_or(format)),
                    None => (tex.create_view(&wgpu::TextureViewDescriptor::default()), 0, format),
                };
                slab.replace(vid, Res::View(crate::res::ViewRes { view, texture: tex_id, base_mip, format: vfmt }));
            }
        }
        reused_owned
    }

    /// The window canvas can render straight into the host's texture.
    pub fn direct_ok(&self, t: &Target) -> bool {
        let Some(c) = &self.config else { return false };
        c.format == t.texture.format() && self.width == t.texture.width() && self.height == t.texture.height() && t.texture.usage().contains(c.usage)
    }

    /// getCurrentTexture: `Err` = InvalidStateError (not configured / zero size).
    pub fn current_texture(&mut self, dev: &wgpu::Device, slab: &mut Slab, target: Option<&Target>) -> Result<u32, String> {
        let Some(cfg) = self.config.clone() else { return Err("the canvas context is not configured".into()) };
        if self.width == 0 || self.height == 0 {
            return Err("the canvas has a zero size".into());
        }
        if self.current != 0 && slab.get(self.current).is_some() {
            return Ok(self.current);
        }
        let usage_for = |u: wgpu::TextureUsages| u | wgpu::TextureUsages::COPY_SRC | if self.window { wgpu::TextureUsages::TEXTURE_BINDING } else { wgpu::TextureUsages::empty() };
        let id = match target.filter(|t| self.window && self.direct_ok(t)) {
            Some(t) => {
                // direct: no intermediate; drop a stale one
                if let Some((id, tex)) = self.owned.take() {
                    tex.destroy();
                    slab.remove(id);
                }
                let tex = t.texture.clone();
                slab.insert(Res::Texture(TextureRes {
                    format: tex.format(),
                    size: tex.size(),
                    mips: 1,
                    samples: 1,
                    dimension: wgpu::TextureDimension::D2,
                    usage: tex.usage(),
                    canvas: true,
                    tex,
                }))
            }
            None => {
                let ok = self.owned.as_ref().is_some_and(|(_, t)| t.width() == self.width && t.height() == self.height && t.format() == cfg.format && t.usage() == usage_for(cfg.usage));
                if !ok {
                    if let Some((id, tex)) = self.owned.take() {
                        tex.destroy();
                        slab.remove(id);
                    }
                    let usage = usage_for(cfg.usage);
                    let size = wgpu::Extent3d { width: self.width, height: self.height, depth_or_array_layers: 1 };
                    let tex = dev.create_texture(&wgpu::TextureDescriptor {
                        texture_binding_view_dimension: None,
                        label: Some("canvas"),
                        size,
                        mip_level_count: 1,
                        sample_count: 1,
                        dimension: wgpu::TextureDimension::D2,
                        format: cfg.format,
                        usage,
                        view_formats: &cfg.view_formats,
                    });
                    let id = slab.insert(Res::Texture(TextureRes { tex: tex.clone(), format: cfg.format, size, mips: 1, samples: 1, dimension: wgpu::TextureDimension::D2, usage, canvas: true }));
                    self.owned = Some((id, tex));
                }
                self.owned.as_ref().unwrap().0
            }
        };
        self.current = id;
        self.pending_clear = true;
        Ok(id)
    }

    /// The texture with this frame's (or the last) content.
    pub fn content(&self, slab: &Slab) -> Option<wgpu::Texture> {
        if self.current != 0 {
            if let Ok(t) = slab.texture(self.current) {
                return Some(t.tex.clone());
            }
        }
        self.owned.as_ref().map(|(_, t)| t.clone())
    }
}

/// Scales/converts the window canvas's own texture into the host target.
pub struct Blitter {
    shader: wgpu::ShaderModule,
    layout: wgpu::BindGroupLayout,
    sampler: wgpu::Sampler,
    pipelines: Vec<((wgpu::TextureFormat, bool), wgpu::RenderPipeline)>,
}

/// A desktop page can reserve the rest of the client for an HTML sidebar.
/// The default remains stretch-to-window for intentionally low-res canvases.
pub(crate) fn native_fit() -> bool {
    static FIT: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *FIT.get_or_init(|| std::env::var("THREERT_CANVAS_FIT").as_deref() == Ok("native"))
}

fn blit_extent(native: bool, src: [u32; 2], dst: [u32; 2]) -> [u32; 2] {
    if native && src[0] <= dst[0] && src[1] <= dst[1] { src } else { dst }
}

#[test]
fn subcanvas_keeps_its_physical_size_only_when_requested() {
    let wide = [2560, 1440];
    let page = [1920, 1440];
    assert_eq!(blit_extent(false, page, wide), wide);
    assert_eq!(blit_extent(true, page, wide), page);
    assert_eq!(blit_extent(true, wide, page), page);
    assert_eq!(blit_extent(true, [2400, 1500], wide), wide);
    assert_eq!(blit_extent(true, wide, wide), wide);
}

const BLIT_WGSL: &str = r#"
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var smp: sampler;
struct VO { @builtin(position) pos: vec4f, @location(0) uv: vec2f };
@vertex fn vs(@builtin(vertex_index) i: u32) -> VO {
  let uv = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  var o: VO;
  o.pos = vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, 0.0, 1.0);
  o.uv = uv;
  return o;
}
fn lin(c: vec3f) -> vec3f { return select(pow((c + 0.055) / 1.055, vec3f(2.4)), c / 12.92, c <= vec3f(0.04045)); }
@fragment fn fs(v: VO) -> @location(0) vec4f { return textureSample(src, smp, v.uv); }
@fragment fn fs_opaque(v: VO) -> @location(0) vec4f { return vec4f(textureSample(src, smp, v.uv).rgb, 1.0); }
@fragment fn fs_srgb(v: VO) -> @location(0) vec4f { let c = textureSample(src, smp, v.uv); return vec4f(lin(c.rgb), c.a); }
@fragment fn fs_srgb_opaque(v: VO) -> @location(0) vec4f { return vec4f(lin(textureSample(src, smp, v.uv).rgb), 1.0); }
"#;

impl Blitter {
    pub fn new(dev: &wgpu::Device) -> Self {
        let shader = dev.create_shader_module(wgpu::ShaderModuleDescriptor { label: Some("canvas blit"), source: wgpu::ShaderSource::Wgsl(BLIT_WGSL.into()) });
        let layout = dev.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("canvas blit"),
            entries: &[
                wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Texture { sample_type: wgpu::TextureSampleType::Float { filterable: true }, view_dimension: wgpu::TextureViewDimension::D2, multisampled: false },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry { binding: 1, visibility: wgpu::ShaderStages::FRAGMENT, ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering), count: None },
            ],
        });
        let sampler = dev.create_sampler(&wgpu::SamplerDescriptor { mag_filter: wgpu::FilterMode::Linear, min_filter: wgpu::FilterMode::Linear, ..Default::default() });
        Blitter { shader, layout, sampler, pipelines: Vec::new() }
    }

    pub fn blit(&mut self, dev: &wgpu::Device, queue: &wgpu::Queue, src: &wgpu::Texture, dst: &wgpu::Texture, opaque: bool) {
        let format = dst.format();
        let key = (format, opaque);
        if !self.pipelines.iter().any(|(k, _)| *k == key) {
            let pl = dev.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor { label: None, bind_group_layouts: &[Some(&self.layout)], immediate_size: 0 });
            let fs = match (format.has_srgb_suffix(), opaque) {
                (false, false) => "fs",
                (false, true) => "fs_opaque",
                (true, false) => "fs_srgb",
                (true, true) => "fs_srgb_opaque",
            };
            let p = dev.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some("canvas blit"),
                layout: Some(&pl),
                vertex: wgpu::VertexState { module: &self.shader, entry_point: Some("vs"), compilation_options: Default::default(), buffers: &[] },
                primitive: Default::default(),
                depth_stencil: None,
                multisample: Default::default(),
                fragment: Some(wgpu::FragmentState {
                    module: &self.shader,
                    entry_point: Some(fs),
                    compilation_options: Default::default(),
                    targets: &[Some(wgpu::ColorTargetState { format, blend: None, write_mask: wgpu::ColorWrites::ALL })],
                }),
                multiview_mask: None,
                cache: None,
            });
            self.pipelines.push((key, p));
        }
        let pipeline = &self.pipelines.iter().find(|(k, _)| *k == key).unwrap().1;
        let view = src.create_view(&Default::default());
        let bg = dev.create_bind_group(&wgpu::BindGroupDescriptor {
            label: None,
            layout: &self.layout,
            entries: &[wgpu::BindGroupEntry { binding: 0, resource: wgpu::BindingResource::TextureView(&view) }, wgpu::BindGroupEntry { binding: 1, resource: wgpu::BindingResource::Sampler(&self.sampler) }],
        });
        let target = dst.create_view(&Default::default());
        let mut enc = dev.create_command_encoder(&Default::default());
        {
            let mut pass = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("canvas blit"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment { depth_slice: None, view: &target, resolve_target: None, ops: wgpu::Operations { load: wgpu::LoadOp::Clear(wgpu::Color::BLACK), store: wgpu::StoreOp::Store } })],
                ..Default::default()
            });
            pass.set_pipeline(pipeline);
            pass.set_bind_group(0, &bg, &[]);
            let size = [dst.width(), dst.height()];
            let [w, h] = blit_extent(native_fit(), [src.width(), src.height()], size);
            if [w, h] != size {
                pass.set_viewport(0.0, 0.0, w as f32, h as f32, 0.0, 1.0);
            }
            pass.draw(0..3, 0..1);
        }
        queue.submit([enc.finish()]);
    }
}
