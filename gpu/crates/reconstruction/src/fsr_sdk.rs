//! Windows Vulkan and DirectX 12 integration for the shared HDR/motion provider contract.
use crate::{Context, Prepared, ReconstructionFrame, ReconstructionSize, UpscaleProvider};
use anyhow::{Context as _, Result, ensure};
use ash::vk;
use std::{
    ffi::{CStr, c_char, c_void},
    os::windows::ffi::OsStrExt,
    ptr::NonNull,
    sync::Arc,
    time::Instant,
};
use wgpu::{CommandBuffer, CommandEncoder, TextureTransition, TextureUses, hal::api::Vulkan};

pub(crate) mod dx12;
pub(crate) mod presentation;

pub(crate) enum Output {
    Vulkan(Arc<presentation::Presentation>),
    Dx12(Arc<dx12::Presentation>),
}

impl Output {
    pub(crate) fn active(&self) -> bool {
        match self {
            Self::Vulkan(p) => p.active(),
            Self::Dx12(p) => p.active(),
        }
    }
}

impl Context {
    pub fn attach_frame_generation(&self, surface: &wgpu::Surface<'_>) {
        let attached = match &self.presentation {
            Some(Output::Vulkan(p)) => p.attach(surface),
            Some(Output::Dx12(p)) => p.attach(surface),
            None => return,
        };
        if !attached {
            eprintln!("[gpu] frame generation requires a native Vulkan or DXGI HWND swapchain");
        }
    }

    pub fn frame_generation_stats(&self) -> Option<presentation::FrameStats> {
        match self.presentation.as_ref()? {
            Output::Vulkan(p) => p.stats(),
            Output::Dx12(p) => p.stats(),
        }
    }
}

pub(crate) fn loader_path(component: &str) -> Result<Vec<u16>> {
    let exe = std::env::current_exe()?;
    let dir = exe.parent().context("no application directory")?;
    let loader = dir.join(if component.ends_with("_dx12.dll") {
        "amd_fidelityfx_loader_dx12.dll"
    } else {
        "amd_fidelityfx_loader_vk.dll"
    });
    ensure!(
        loader.is_file() && dir.join(component).is_file(),
        "missing FSR runtime ({component}) beside the executable"
    );
    Ok(loader.as_os_str().encode_wide().chain([0]).collect())
}

unsafe extern "C" {
    fn threert_fsr_create(
        path: *const u16,
        device: vk::Device,
        physical: vk::PhysicalDevice,
        lookup: vk::PFN_vkGetDeviceProcAddr,
        width: u32,
        height: u32,
        raster: bool,
        prefer_31: bool,
        result: *mut *mut c_void,
        provider: *mut *const c_char,
    ) -> u32;
    fn threert_fsr_dispatch(
        view: *mut c_void,
        commands: vk::CommandBuffer,
        images: *const vk::Image,
        width: u32,
        height: u32,
        dx: f32,
        dy: f32,
        fov: f32,
        elapsed_ms: f32,
        reset: bool,
        near: f32,
        far: f32,
    ) -> u32;
    fn threert_fsr_destroy(view: *mut c_void);
}

struct Native {
    ptr: NonNull<c_void>,
    destroy: unsafe extern "C" fn(*mut c_void),
    _device: wgpu::Device,
}

// SAFETY: only the owning view records commands and does so under &mut self.
// Submission callbacks hold lifetime references only. The last one may run
// on a polling thread, after the GPU is done with the context.
unsafe impl Send for Native {}
unsafe impl Sync for Native {}

impl Drop for Native {
    fn drop(&mut self) {
        // SAFETY: the device is still live and there are no outstanding frames.
        unsafe { (self.destroy)(self.ptr.as_ptr()) };
    }
}

#[derive(Default)]
pub(crate) struct Fsr {
    native: Option<Arc<Native>>,
    raster: bool,
    version: String,
    last: Option<Instant>,
}

impl UpscaleProvider for Fsr {
    fn resize_input(&mut self, _: ReconstructionSize) -> bool {
        // The dynamic context reserves the full output extent.
        self.native.is_some()
    }

    fn version(&self) -> Option<&str> {
        Some(&self.version)
    }

    fn prepare(&mut self, gpu: &Context, size: ReconstructionSize) -> Result<Prepared> {
        let prefer_31 = self.raster && std::env::var("THREERT_FSR_VERSION").as_deref() == Ok("3.1");
        if gpu.adapter_info.backend == wgpu::Backend::Dx12 {
            let (native, version) = dx12::create(gpu, size.output, self.raster, prefer_31)?;
            self.native = Some(Arc::new(native));
            self.version = version;
            self.last = None;
            return Ok(Prepared::ready(size));
        }
        let path = loader_path("amd_fidelityfx_upscaler_vk.dll")?;
        // SAFETY: handles belong to the same wgpu device. The SDK borrows them
        // until destruction, which is ordered before the retained device drop.
        let device = unsafe { gpu.device.as_hal::<Vulkan>() }.context("FSR needs Vulkan")?;
        let instance = device.shared_instance().raw_instance();
        let mut ptr = std::ptr::null_mut();
        let mut provider = std::ptr::null();
        let [w, h] = size.output;
        let code = unsafe {
            threert_fsr_create(
                path.as_ptr(),
                device.raw_device().handle(),
                device.raw_physical_device(),
                instance.fp_v1_0().get_device_proc_addr,
                w,
                h,
                self.raster,
                prefer_31,
                &mut ptr,
                &mut provider,
            )
        };
        ensure!(
            code == 0,
            "FSR Vulkan context creation failed (code {code})"
        );
        self.native = Some(Arc::new(Native {
            ptr: NonNull::new(ptr).context("FSR returned no context")?,
            destroy: threert_fsr_destroy,
            _device: gpu.device.clone(),
        }));
        // SAFETY: the bridge checked the provider name and its SDK is loaded.
        self.version = unsafe { CStr::from_ptr(provider) }
            .to_string_lossy()
            .into_owned();
        self.last = None;
        Ok(Prepared::ready(size))
    }

    fn encode(
        &mut self,
        frame: ReconstructionFrame<'_>,
        encoder: &mut CommandEncoder,
    ) -> Result<Option<CommandBuffer>> {
        let [dx, dy] = frame.jitter;
        let inputs = Inputs {
            size: frame.size.input,
            generation_size: [0, 0],
            depth: frame.depth,
            motion: frame.motion,
            color: Some((frame.color, frame.output)),
            // pack.wgsl uses reverse infinite Z. The SDK wants image
            // displacement, the negative of the hybrid sample offset.
            clip: [f32::MAX, 0.01],
            offset: [-dx, -dy],
            fov: 2.0 * frame.view_to_clip[5].recip().atan(),
            reset: frame.reset,
            world: None,
        };
        self.record(frame.gpu, inputs, encoder).map(Some)
    }
}

pub(crate) struct Inputs<'a> {
    pub size: [u32; 2],
    /// [0, 0] preserves full-backbuffer interpolation.
    pub generation_size: [u32; 2],
    pub depth: &'a wgpu::TextureView,
    pub motion: &'a wgpu::TextureView,
    pub color: Option<(&'a wgpu::TextureView, &'a wgpu::TextureView)>,
    pub clip: [f32; 2],
    pub offset: [f32; 2],
    pub fov: f32,
    pub reset: bool,
    pub world: Option<&'a [f32; 16]>,
}

impl<'a> Inputs<'a> {
    fn views(&self) -> [Option<&'a wgpu::TextureView>; 4] {
        [
            self.color.map(|x| x.0),
            Some(self.depth),
            Some(self.motion),
            self.color.map(|x| x.1),
        ]
    }
}

impl Fsr {
    pub(crate) fn raster() -> Self {
        Self {
            raster: true,
            ..Default::default()
        }
    }

    pub(crate) fn record(
        &mut self,
        gpu: &Context,
        frame: Inputs<'_>,
        encoder: &mut CommandEncoder,
    ) -> Result<CommandBuffer> {
        // Raster views can request interpolation at native resolution. In
        // that case the SDK only needs depth and motion, never an upscaler.
        let native = if frame.color.is_some() {
            Some(self.native.clone().context("FSR was not prepared")?)
        } else {
            None
        };
        ensure!(
            frame.fov.is_finite() && frame.fov > 0.,
            "invalid FSR field of view"
        );
        let now = Instant::now();
        let delta = self
            .last
            .map_or(1000. / 60., |t| (now - t).as_secs_f32() * 1000.);
        let reset = frame.reset || self.last.is_none() || (self.raster && delta > 200.);
        let ms = if self.raster && reset {
            1000. / 60.
        } else {
            delta
        };
        encoder.transition_resources(
            std::iter::empty(),
            frame.views().into_iter().enumerate().filter_map(|(i, v)| {
                Some(TextureTransition {
                    texture: v?.texture(),
                    selector: None,
                    state: if i == 3 {
                        TextureUses::STORAGE_WRITE_ONLY
                    } else {
                        TextureUses::RESOURCE
                    },
                })
            }),
        );
        let mut commands = gpu.device.create_command_encoder(&Default::default());
        if gpu.adapter_info.backend == wgpu::Backend::Dx12 {
            dx12::record(gpu, &frame, native.as_deref(), &mut commands, ms, reset)?;
        } else {
            let mut images = [vk::Image::null(); 4];
            for (image, view) in images.iter_mut().zip(frame.views()) {
                let Some(view) = view else { continue };
                // SAFETY: wgpu retains single-level 2D textures through submission.
                let tex =
                    unsafe { view.texture().as_hal::<Vulkan>() }.context("non-Vulkan FSR image")?;
                *image = unsafe { tex.raw_handle() };
            }
            // SAFETY: SDK operations record on the borrowed buffer and restore all
            // resources to their input states. Submit after the transitions.
            unsafe {
                commands.as_hal_mut::<Vulkan, _, _>(|cmd| -> Result<()> {
                    let cmd = cmd.context("missing Vulkan command buffer")?.raw_handle();
                    if let Some(sdk) = &native {
                        let [w, h] = frame.size;
                        let [dx, dy] = frame.offset;
                        let [near, far] = frame.clip;
                        let rc = threert_fsr_dispatch(
                            sdk.ptr.as_ptr(),
                            cmd,
                            images.as_ptr(),
                            w,
                            h,
                            dx,
                            dy,
                            frame.fov,
                            ms,
                            reset,
                            near,
                            far,
                        );
                        ensure!(rc == 0, "FSR Vulkan dispatch failed (code {rc})");
                    }
                    if let (Some(world), Some(Output::Vulkan(presenter))) =
                        (frame.world, &gpu.presentation)
                    {
                        presenter.prepare(cmd, images[1], images[2], &frame, world, ms, reset)?;
                    }
                    Ok(())
                })
            }?;
        }
        if let Some(native) = native {
            commands.on_submitted_work_done(move || drop(native));
        }
        self.last = Some(now);
        Ok(commands.finish())
    }
}
