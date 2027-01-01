//! Windows FSR over wgpu's own D3D12 device, textures and direct queue.
//! No shared handles, readback or second graphics device.
use super::{presentation::FrameStats, *};
use std::sync::{Mutex, Weak};
use wgpu::hal::{
    api::Dx12,
    dx12::{ComInterface as _, SwapchainProvider, SwapchainProxy},
};

type Ptr = *mut c_void;
unsafe extern "C" {
    fn threert_dx12_create(
        path: *const u16,
        device: Ptr,
        width: u32,
        height: u32,
        raster: bool,
        prefer_31: bool,
        result: *mut Ptr,
        provider: *mut *const c_char,
    ) -> u32;
    pub(super) fn threert_dx12_destroy(view: Ptr);
    fn threert_dx12_dispatch(
        view: Ptr,
        commands: Ptr,
        textures: *const Ptr,
        width: u32,
        height: u32,
        dx: f32,
        dy: f32,
        fov: f32,
        ms: f32,
        reset: bool,
        near: f32,
        far: f32,
    ) -> u32;
    fn threert_dx12_chain(
        path: *const u16,
        device: Ptr,
        queue: Ptr,
        factory: Ptr,
        hwnd: Ptr,
        desc: *const c_void,
        owner: *mut Ptr,
        handle: *mut Ptr,
        provider: *mut *const c_char,
    ) -> u32;
    fn threert_dx12_drop(owner: Ptr);
    fn threert_dx12_drain(owner: Ptr);
    fn threert_dx12_before(owner: Ptr);
    fn threert_dx12_after(owner: Ptr);
    fn threert_dx12_stats(owner: Ptr, stats: *mut FrameStats);
    fn threert_dx12_prepare(
        owner: Ptr,
        cmd: Ptr,
        depth: Ptr,
        motion: Ptr,
        width: u32,
        height: u32,
        dx: f32,
        dy: f32,
        fov: f32,
        near: f32,
        far: f32,
        world: *const f32,
        ms: f32,
        reset: bool,
        rect_width: u32,
        rect_height: u32,
    ) -> u32;
}

pub(super) fn create(
    gpu: &Context,
    size: [u32; 2],
    raster: bool,
    prefer_31: bool,
) -> Result<(Native, String)> {
    let path = loader_path("amd_fidelityfx_upscaler_dx12.dll")?;
    // SAFETY: Native retains this device until all command lists complete.
    let device = unsafe { gpu.device.as_hal::<Dx12>() }.context("missing D3D12 device")?;
    let mut ptr = std::ptr::null_mut();
    let mut provider = std::ptr::null();
    let rc = unsafe {
        threert_dx12_create(
            path.as_ptr(),
            device.raw_device().as_raw(),
            size[0],
            size[1],
            raster,
            prefer_31,
            &mut ptr,
            &mut provider,
        )
    };
    ensure!(
        rc == 0,
        "FSR DirectX 12 context creation failed (code {rc})"
    );
    let native = Native {
        ptr: NonNull::new(ptr).context("FSR returned no D3D12 context")?,
        destroy: threert_dx12_destroy,
        _device: gpu.device.clone(),
    };
    // SAFETY: the provider string is valid for this context's lifetime.
    let version = unsafe { CStr::from_ptr(provider) }
        .to_string_lossy()
        .into_owned();
    Ok((native, version))
}

pub(super) fn record(
    gpu: &Context,
    frame: &Inputs<'_>,
    native: Option<&Native>,
    commands: &mut CommandEncoder,
    ms: f32,
    reset: bool,
) -> Result<()> {
    let mut textures = [std::ptr::null_mut(); 4];
    for (slot, view) in textures.iter_mut().zip(frame.views()) {
        let Some(view) = view else { continue };
        // SAFETY: the preceding transition encoder retains these textures
        // through the submission containing the SDK command list.
        let tex = unsafe { view.texture().as_hal::<Dx12>() }.context("non-D3D12 FSR texture")?;
        *slot = unsafe { tex.raw_resource() }.as_raw();
    }
    let [w, h] = frame.size;
    let [dx, dy] = frame.offset;
    let [near, far] = frame.clip;
    // SAFETY: isolated command list, all resources restored to wgpu's states.
    // The SDK only borrows the camera and records commands, never submits.
    unsafe {
        commands.as_hal_mut::<Dx12, _, _>(|cmd| -> Result<()> {
            let cmd = cmd
                .and_then(|c| c.raw_command_list())
                .context("no D3D12 command list")?
                .as_raw();
            if let Some(view) = native {
                let code = threert_dx12_dispatch(
                    view.ptr.as_ptr(),
                    cmd,
                    textures.as_ptr(),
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
                ensure!(code == 0, "FSR DirectX 12 dispatch failed (code {code})");
            }
            if let (Some(world), Some(Output::Dx12(p))) = (frame.world, &gpu.presentation)
                && let Some(chain) = p.current.lock().unwrap().upgrade()
            {
                let owner = chain.owner.lock().unwrap();
                let code = threert_dx12_prepare(
                    owner.as_ptr(),
                    cmd,
                    textures[1],
                    textures[2],
                    w,
                    h,
                    dx,
                    dy,
                    frame.fov,
                    near,
                    far,
                    world.as_ptr(),
                    ms,
                    reset,
                    frame.generation_size[0],
                    frame.generation_size[1],
                );
                ensure!(code == 0, "FG DirectX 12 prepare failed (code {code})");
            }
            Ok(())
        })
    }
}

pub(crate) struct Presentation {
    path: Vec<u16>,
    current: Mutex<Weak<Chain>>,
}

impl Presentation {
    pub(crate) fn new() -> Result<Arc<Self>> {
        Ok(Arc::new(Self {
            path: loader_path("amd_fidelityfx_framegeneration_dx12.dll")?,
            current: Mutex::default(),
        }))
    }
    pub(super) fn attach(self: &Arc<Self>, surface: &wgpu::Surface<'_>) -> bool {
        unsafe { surface.as_hal::<Dx12>() }
            .is_some_and(|s| s.set_hwnd_swapchain_provider(self.clone()))
    }
    pub(super) fn active(&self) -> bool {
        self.current.lock().unwrap().strong_count() != 0
    }
    pub(super) fn stats(&self) -> Option<FrameStats> {
        let chain = self.current.lock().unwrap().upgrade()?;
        let owner = chain.owner.lock().unwrap();
        let mut stats = FrameStats::default();
        unsafe { threert_dx12_stats(owner.as_ptr(), &mut stats) };
        Some(stats)
    }
}

// SAFETY: only called for this surface and device, before obtaining any
// backbuffers. Failed creation releases the COM chain before returning None.
unsafe impl SwapchainProvider for Presentation {
    unsafe fn create(
        &self,
        device: Ptr,
        queue: Ptr,
        factory: Ptr,
        hwnd: Ptr,
        desc: *const c_void,
    ) -> Option<Arc<dyn SwapchainProxy>> {
        let mut current = self.current.lock().unwrap();
        if current.strong_count() != 0 {
            return None;
        }
        let mut ptr = std::ptr::null_mut();
        let mut raw = std::ptr::null_mut();
        let mut provider = std::ptr::null();
        let code = unsafe {
            threert_dx12_chain(
                self.path.as_ptr(),
                device,
                queue,
                factory,
                hwnd,
                desc,
                &mut ptr,
                &mut raw,
                &mut provider,
            )
        };
        if code != 0 {
            eprintln!(
                "[gpu] DirectX 12 frame generation unavailable (code {code}), using native DXGI"
            );
            return None;
        }
        if !provider.is_null() {
            let name = unsafe { CStr::from_ptr(provider) }.to_string_lossy();
            eprintln!("[gpu] DirectX 12 frame generation ({name})");
        }
        let chain = Arc::new(Chain {
            owner: Mutex::new(NonNull::new(ptr)?),
            raw,
        });
        *current = Arc::downgrade(&chain);
        Some(chain)
    }
}

struct Chain {
    owner: Mutex<NonNull<c_void>>,
    raw: Ptr,
}

// SAFETY: DXGI owns a separate COM reference. The opaque SDK owner is always
// serialized. Worker callbacks take only the native effect lock.
unsafe impl Send for Chain {}
unsafe impl Sync for Chain {}
impl Drop for Chain {
    fn drop(&mut self) {
        unsafe { threert_dx12_drop(self.owner.get_mut().unwrap().as_ptr()) }
    }
}

// SAFETY: the borrowed interface stays live through the last proxy reference.
unsafe impl SwapchainProxy for Chain {
    fn handle(&self) -> Ptr {
        self.raw
    }
    fn before_present(&self) {
        unsafe { threert_dx12_before(self.owner.lock().unwrap().as_ptr()) }
    }
    fn after_present(&self) {
        unsafe { threert_dx12_after(self.owner.lock().unwrap().as_ptr()) }
    }
    fn drain(&self) {
        unsafe { threert_dx12_drain(self.owner.lock().unwrap().as_ptr()) }
    }
}
