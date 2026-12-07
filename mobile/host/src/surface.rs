//! The window's swapchain: a wgpu surface on the view's CAMetalLayer (iOS) or ANativeWindow
//! (Android), sized in device px.

use std::ffi::c_void;

use crate::View;

/// The drawable's format: what the platform's compositor takes without a conversion (and what
/// the PocketJS interface renders in).
#[cfg(target_os = "android")]
pub const FORMAT: wgpu::TextureFormat = wgpu::TextureFormat::Rgba8Unorm;
#[cfg(not(target_os = "android"))]
pub const FORMAT: wgpu::TextureFormat = wgpu::TextureFormat::Bgra8Unorm;

pub struct Surface {
    handle: *mut c_void,
    surface: wgpu::Surface<'static>,
    config: wgpu::SurfaceConfiguration,
}

impl Surface {
    /// # Safety
    /// `handle` is a live `CAMetalLayer*` (iOS) / `ANativeWindow*` (Android) for as long as the
    /// surface exists.
    pub unsafe fn new(handle: *mut c_void, view: View) -> Result<Surface, String> {
        let gpu = webgpu::gpu().ok_or("no GPU device")?;
        #[cfg(target_vendor = "apple")]
        let target = wgpu::SurfaceTargetUnsafe::CoreAnimationLayer(handle);
        #[cfg(target_os = "android")]
        let target = {
            use raw_window_handle::{AndroidDisplayHandle, AndroidNdkWindowHandle, RawDisplayHandle, RawWindowHandle};
            let window = std::ptr::NonNull::new(handle).ok_or("null ANativeWindow")?;
            wgpu::SurfaceTargetUnsafe::RawHandle {
                raw_display_handle: RawDisplayHandle::Android(AndroidDisplayHandle::new()),
                raw_window_handle: RawWindowHandle::AndroidNdk(AndroidNdkWindowHandle::new(window)),
            }
        };
        #[cfg(not(any(target_vendor = "apple", target_os = "android")))]
        let target: wgpu::SurfaceTargetUnsafe = return Err("no surface on this platform".into());

        let surface = unsafe { gpu.instance.create_surface_unsafe(target) }.map_err(|e| format!("create surface: {e}"))?;
        let caps = surface.get_capabilities(&gpu.adapter);
        // the page renders straight into the drawable when it configures this format
        // (getPreferredCanvasFormat answers it): BGRA on Metal, RGBA on most Vulkan drivers
        let prefer = [FORMAT, wgpu::TextureFormat::Bgra8Unorm, wgpu::TextureFormat::Rgba8Unorm];
        let format = prefer.iter().copied().find(|f| caps.formats.contains(f)).or_else(|| caps.formats.first().copied()).ok_or("surface has no formats")?;
        let alpha = if caps.alpha_modes.contains(&wgpu::CompositeAlphaMode::Opaque) { wgpu::CompositeAlphaMode::Opaque } else { caps.alpha_modes[0] };
        // three.js asks for RENDER_ATTACHMENT | COPY_SRC on its canvas texture
        let mut usage = wgpu::TextureUsages::RENDER_ATTACHMENT;
        if caps.usages.contains(wgpu::TextureUsages::COPY_SRC) {
            usage |= wgpu::TextureUsages::COPY_SRC;
        }
        let config = wgpu::SurfaceConfiguration {
            usage,
            format,
            width: view.width.max(1),
            height: view.height.max(1),
            present_mode: wgpu::PresentMode::Fifo,
            desired_maximum_frame_latency: 2,
            alpha_mode: alpha,
            view_formats: vec![],
        };
        surface.configure(&gpu.device, &config);
        crate::log(1, &format!("[threert] surface {}x{} {format:?} alpha {alpha:?} (formats {:?}, alpha modes {:?}) on {:?}", config.width, config.height, caps.formats, caps.alpha_modes, gpu.adapter.get_info().name));
        Ok(Surface { handle, surface, config })
    }

    pub fn handle(&self) -> *mut c_void {
        self.handle
    }
    pub fn format(&self) -> wgpu::TextureFormat {
        self.config.format
    }

    pub fn resize(&mut self, view: View) {
        if self.config.width == view.width && self.config.height == view.height {
            return;
        }
        self.config.width = view.width.max(1);
        self.config.height = view.height.max(1);
        self.surface.configure(webgpu::device(), &self.config);
    }

    /// This frame's drawable.
    pub fn acquire(&mut self) -> Result<wgpu::SurfaceTexture, String> {
        match self.surface.get_current_texture() {
            Ok(f) => Ok(f),
            Err(wgpu::SurfaceError::Lost | wgpu::SurfaceError::Outdated) => {
                self.surface.configure(webgpu::device(), &self.config);
                self.surface.get_current_texture().map_err(|e| format!("{e:?}"))
            }
            Err(e) => Err(format!("{e:?}")),
        }
    }
}
