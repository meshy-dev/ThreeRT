//! Optional frame interpolation on a native Vulkan surface. The shared
//! device still belongs to wgpu, including its original graphics queue.
use super::*;
use std::sync::{Mutex, Weak};
use wgpu::hal::vulkan::{SwapchainProvider, SwapchainProxy};

#[derive(Default, Clone, Copy)]
#[repr(C)]
pub struct FrameStats {
    pub real: u64,
    pub presented: u64,
    pub prepares: u64,
    pub callbacks: u64,
    pub generated: u64,
    pub errors: u64,
    pub resets: u64,
    pub frame: u64,
    pub enabled: u64,
    pub rect_width: u64,
    pub rect_height: u64,
}

unsafe extern "C" {
    fn threert_fsr_swap_create(
        path: *const u16,
        device: vk::Device,
        physical: vk::PhysicalDevice,
        lookup: vk::PFN_vkGetDeviceProcAddr,
        family: u32,
        info: *const vk::SwapchainCreateInfoKHR<'_>,
        owner: *mut *mut c_void,
        handle: *mut vk::SwapchainKHR,
        provider: *mut *const c_char,
    ) -> u32;
    fn threert_fsr_swap_drain(owner: *mut c_void);
    fn threert_fsr_swap_destroy(owner: *mut c_void);
    fn threert_fsr_images(owner: *mut c_void, n: *mut u32, images: *mut vk::Image) -> vk::Result;
    fn threert_fsr_acquire(
        owner: *mut c_void,
        t: u64,
        sem: vk::Semaphore,
        fence: vk::Fence,
        i: *mut u32,
    ) -> vk::Result;
    fn threert_fsr_present(
        owner: *mut c_void,
        queue: vk::Queue,
        info: *const vk::PresentInfoKHR<'_>,
    ) -> vk::Result;
    fn threert_fsr_stats(owner: *mut c_void, stats: *mut FrameStats);
    fn threert_fsr_prepare(
        owner: *mut c_void,
        commands: vk::CommandBuffer,
        depth: vk::Image,
        motion: vk::Image,
        width: u32,
        height: u32,
        dx: f32,
        dy: f32,
        fov: f32,
        near_plane: f32,
        far_plane: f32,
        world: *const f32,
        ms: f32,
        reset: bool,
        rect_width: u32,
        rect_height: u32,
    ) -> u32;
}

pub(crate) struct Presentation {
    path: Vec<u16>,
    device: vk::Device,
    family: u32,
    lookup: vk::PFN_vkGetDeviceProcAddr,
    // Surface owns the chain. Retain neither old swapchains nor the device.
    current: Mutex<Weak<Chain>>,
}

pub(crate) fn open(
    adapter: &wgpu::Adapter,
    desc: &wgpu::DeviceDescriptor<'_>,
) -> Result<(wgpu::Device, wgpu::Queue, Arc<Presentation>)> {
    let path = loader_path("amd_fidelityfx_framegeneration_vk.dll")?;
    // SAFETY: the device is opened on this adapter with precisely the
    // requested features and limits. Queue 0 remains owned by wgpu. Reserve
    // three additional, independent queues in the same family for the SDK.
    let hal = unsafe { adapter.as_hal::<Vulkan>() }.context("frame generation needs Vulkan")?;
    let instance = hal.shared_instance().raw_instance();
    let physical = hal.raw_physical_device();
    let families = unsafe { instance.get_physical_device_queue_family_properties(physical) };
    let lookup = instance.fp_v1_0().get_device_proc_addr;
    let mut selected = None;
    let opened = unsafe {
        hal.open_with_callback(
            desc.required_features,
            &desc.required_limits,
            &desc.memory_hints,
            Some(Box::new(|arg| {
                let queue = &mut arg.queue_create_infos[0];
                let idx = queue.queue_family_index;
                let flags = vk::QueueFlags::GRAPHICS | vk::QueueFlags::COMPUTE;
                if families[idx as usize].queue_count >= 4
                    && families[idx as usize].queue_flags.contains(flags)
                {
                    *queue = queue.queue_priorities(&[1., 1., 1., 1.]);
                    selected = Some(idx);
                }
            })),
        )
    }
    .map_err(|e| anyhow::anyhow!("could not reserve Vulkan queues: {e:?}"))?;
    drop(hal);
    let family =
        selected.context("frame generation requires four queues in the graphics family")?;
    let (device, queue) = unsafe { adapter.create_device_from_hal::<Vulkan>(opened, desc) }?;
    let raw = unsafe { device.as_hal::<Vulkan>() }
        .context("missing Vulkan device")?
        .raw_device()
        .handle();
    Ok((
        device,
        queue,
        Arc::new(Presentation {
            path,
            device: raw,
            family,
            lookup,
            current: Mutex::default(),
        }),
    ))
}

// SAFETY: create is called only on this device. The replacement owns all
// presentation functions and releases them before the surface drops it.
unsafe impl SwapchainProvider for Presentation {
    unsafe fn create(
        &self,
        physical: vk::PhysicalDevice,
        device: vk::Device,
        info: &vk::SwapchainCreateInfoKHR<'_>,
    ) -> Result<Option<Arc<dyn SwapchainProxy>>, vk::Result> {
        if device != self.device || info.image_array_layers != 1 {
            return Ok(None);
        }
        let mut current = self.current.lock().unwrap();
        if current.strong_count() != 0 {
            return Ok(None);
        }
        let mut raw = vk::SwapchainKHR::null();
        let mut owner = std::ptr::null_mut();
        let mut provider = std::ptr::null();
        let code = unsafe {
            threert_fsr_swap_create(
                self.path.as_ptr(),
                device,
                physical,
                self.lookup,
                self.family,
                info,
                &mut owner,
                &mut raw,
                &mut provider,
            )
        };
        let Some(ptr) = NonNull::new(owner) else {
            eprintln!(
                "[gpu] FSR frame generation unavailable (code {code}), using native presentation"
            );
            return Ok(None);
        };
        if !provider.is_null() {
            // SAFETY: provider is owned by the active SDK context.
            let name = unsafe { CStr::from_ptr(provider) }.to_string_lossy();
            eprintln!(
                "[gpu] frame generation {}x{} ({name})",
                info.image_extent.width, info.image_extent.height
            );
        }
        let chain = Arc::new(Chain {
            owner: Mutex::new(ptr),
            raw,
        });
        *current = Arc::downgrade(&chain);
        Ok(Some(chain))
    }
}

struct Chain {
    owner: Mutex<NonNull<c_void>>,
    raw: vk::SwapchainKHR,
}

// SAFETY: all host accesses to the opaque context are serialized. SDK
// callbacks use their own synchronization and never take this mutex.
unsafe impl Send for Chain {}
unsafe impl Sync for Chain {}

impl Drop for Chain {
    fn drop(&mut self) {
        unsafe { threert_fsr_swap_destroy(self.owner.get_mut().unwrap().as_ptr()) }
    }
}

fn suboptimal(rc: vk::Result) -> Result<bool, vk::Result> {
    match rc {
        vk::Result::SUCCESS => Ok(false),
        vk::Result::SUBOPTIMAL_KHR => Ok(true),
        other => Err(other),
    }
}

// SAFETY: calls use the KHR replacements returned for this exact chain.
// No proxy handle is ever passed to the Vulkan loader.
unsafe impl SwapchainProxy for Chain {
    fn handle(&self) -> vk::SwapchainKHR {
        self.raw
    }

    fn drain(&self) {
        let owner = self.owner.lock().unwrap();
        unsafe { threert_fsr_swap_drain(owner.as_ptr()) };
    }

    fn images(&self) -> Result<Vec<vk::Image>, vk::Result> {
        let owner = self.owner.lock().unwrap();
        let mut count = 0;
        unsafe { threert_fsr_images(owner.as_ptr(), &mut count, std::ptr::null_mut()) }.result()?;
        let mut images = vec![vk::Image::null(); count as usize];
        unsafe { threert_fsr_images(owner.as_ptr(), &mut count, images.as_mut_ptr()) }.result()?;
        images.truncate(count as usize);
        Ok(images)
    }

    unsafe fn acquire(
        &self,
        t: u64,
        sem: vk::Semaphore,
        fence: vk::Fence,
    ) -> Result<(u32, bool), vk::Result> {
        let owner = self.owner.lock().unwrap();
        let mut index = 0;
        let rc = unsafe { threert_fsr_acquire(owner.as_ptr(), t, sem, fence, &mut index) };
        Ok((index, suboptimal(rc)?))
    }

    unsafe fn present(
        &self,
        queue: vk::Queue,
        info: &vk::PresentInfoKHR<'_>,
    ) -> Result<bool, vk::Result> {
        let owner = self.owner.lock().unwrap();
        suboptimal(unsafe { threert_fsr_present(owner.as_ptr(), queue, info) })
    }
}

impl Presentation {
    pub(super) fn attach(self: &Arc<Self>, surface: &wgpu::Surface<'_>) -> bool {
        unsafe { surface.as_hal::<Vulkan>() }
            .is_some_and(|s| s.set_native_swapchain_provider(self.clone()))
    }
    pub(super) fn stats(&self) -> Option<FrameStats> {
        let chain = self.current.lock().unwrap().upgrade()?;
        let owner = chain.owner.lock().unwrap();
        let mut stats = FrameStats::default();
        unsafe { threert_fsr_stats(owner.as_ptr(), &mut stats) };
        Some(stats)
    }
}

impl Presentation {
    pub(crate) fn active(&self) -> bool {
        self.current.lock().unwrap().strong_count() != 0
    }

    pub(crate) fn prepare(
        &self,
        cmd: vk::CommandBuffer,
        depth: vk::Image,
        motion: vk::Image,
        frame: &super::Inputs<'_>,
        world: &[f32; 16],
        ms: f32,
        reset: bool,
    ) -> Result<()> {
        let Some(chain) = self.current.lock().unwrap().upgrade() else {
            return Ok(());
        };
        let owner = chain.owner.lock().unwrap();
        let [w, h] = frame.size;
        let [dx, dy] = frame.offset;
        let [near, far] = frame.clip;
        // SAFETY: all Vulkan image resources remain tracked through
        // submission. The camera matrix is copied before the call returns.
        let rc = unsafe {
            threert_fsr_prepare(
                owner.as_ptr(),
                cmd,
                depth,
                motion,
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
            )
        };
        ensure!(rc == 0, "frame generation prepare failed (code {rc})");
        Ok(())
    }
}
