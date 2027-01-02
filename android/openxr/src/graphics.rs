//! Borrow an OpenXR swapchain on the exact Vulkan device ThreeRT initialized.
//! XR_KHR_vulkan_enable permits application-created devices. Refuse incompatible
//! devices before a session is created, even on multiple-adapter systems.
use crate::Result;
use ash::vk::{self, Handle};
use openxr as xr;
use wgpu::{hal, hal::api::Vulkan};

pub fn binding(
    instance: &xr::Instance,
    system: xr::SystemId,
) -> Result<xr::vulkan::SessionCreateInfo> {
    let req = instance.graphics_requirements::<xr::Vulkan>(system)?;
    let instance_ext = instance.vulkan_legacy_instance_extensions(system)?;
    let device_ext = instance.vulkan_legacy_device_extensions(system)?;
    crate::log(&format!(
        "XR instance extensions: {instance_ext}, device extensions: {device_ext}"
    ));
    hal::vulkan::set_android_host_extensions(&instance_ext, &device_ext)?;
    webgpu::gpu::set_error_log(|_, msg| crate::log(msg));
    let gpu = webgpu::init(&webgpu::GpuOptions {
        // Optional. The bridge advertises stereo only on a capable device.
        extra_features: wgpu::Features::MULTIVIEW,
        ..Default::default()
    })?;
    let dev = unsafe { gpu.device.as_hal::<Vulkan>() }.ok_or("Vulkan unavailable")?;
    let shared = dev.shared_instance();
    let ver = shared.instance_api_version();
    let version = xr::Version::new(
        vk::api_version_major(ver) as _,
        vk::api_version_minor(ver) as _,
        0,
    );
    if version < req.min_api_version_supported {
        return Err("Vulkan below runtime minimum".into());
    }
    for (required, enabled) in [
        (instance_ext, shared.extensions()),
        (device_ext, dev.enabled_device_extensions()),
    ] {
        for ext in required.split_ascii_whitespace() {
            if !enabled.iter().any(|s| s.to_bytes() == ext.as_bytes()) {
                return Err(
                    format!("XR requires Vulkan extension {ext} missing from wgpu device").into(),
                );
            }
        }
    }
    let vk_instance = shared.raw_instance().handle().as_raw() as _;
    // SAFETY: global ThreeRT GPU retains the instance for the lifetime of the session.
    let physical = unsafe { instance.vulkan_graphics_device(system, vk_instance)? };
    if physical as u64 != dev.raw_physical_device().as_raw() {
        return Err("OpenXR selected a different Vulkan GPU".into());
    }
    Ok(xr::vulkan::SessionCreateInfo {
        instance: vk_instance,
        physical_device: physical,
        device: dev.raw_device().handle().as_raw() as _,
        queue_family_index: dev.queue_family_index(),
        queue_index: dev.queue_index(),
    })
}

pub fn format(session: &xr::Session<xr::Vulkan>) -> Result<(vk::Format, wgpu::TextureFormat)> {
    let formats = session.enumerate_swapchain_formats()?;
    for pair in [
        (vk::Format::R8G8B8A8_UNORM, wgpu::TextureFormat::Rgba8Unorm),
        (vk::Format::B8G8R8A8_UNORM, wgpu::TextureFormat::Bgra8Unorm),
        (
            vk::Format::R8G8B8A8_SRGB,
            wgpu::TextureFormat::Rgba8UnormSrgb,
        ),
        (
            vk::Format::B8G8R8A8_SRGB,
            wgpu::TextureFormat::Bgra8UnormSrgb,
        ),
    ] {
        if formats.contains(&(pair.0.as_raw() as _)) {
            return Ok(pair);
        }
    }
    Err(format!("unsupported XR formats: {formats:?}").into())
}

/// Caller must own the acquired, waited image from the session created with binding().
pub unsafe fn wrap(
    image: u64,
    width: u32,
    height: u32,
    format: wgpu::TextureFormat,
) -> Result<wgpu::Texture> {
    let device = webgpu::device();
    let size = wgpu::Extent3d {
        width,
        height,
        depth_or_array_layers: 1,
    };
    let dimension = wgpu::TextureDimension::D2;
    let desc = hal::TextureDescriptor {
        label: Some("XR projection"),
        size,
        mip_level_count: 1,
        sample_count: 1,
        dimension,
        format,
        usage: wgpu::TextureUses::COLOR_TARGET,
        memory_flags: hal::MemoryFlags::empty(),
        texture_binding_view_dimension: None,
        view_formats: vec![],
    };
    let raw = unsafe { device.as_hal::<Vulkan>() }.ok_or("Vulkan device lost")?;
    // Runtime owns both the VkImage and its allocation. Never free either on drop.
    let tex = unsafe {
        raw.texture_from_raw(
            vk::Image::from_raw(image),
            &desc,
            Some(Box::new(|| {})),
            hal::vulkan::TextureMemory::External,
        )
    };
    drop(raw);
    let desc = wgpu::TextureDescriptor {
        label: desc.label,
        size,
        mip_level_count: 1,
        sample_count: 1,
        dimension,
        format,
        usage: wgpu::TextureUsages::RENDER_ATTACHMENT,
        texture_binding_view_dimension: None,
        view_formats: &[],
    };
    // Discard old contents. ThreeRT clears both eye rectangles on each submitted frame.
    Ok(unsafe {
        device.create_texture_from_hal::<Vulkan>(
            tex,
            &desc,
            wgpu::TextureUses::UNINITIALIZED,
            false,
        )
    })
}

/// One non-owning wgpu handle per OpenXR swapchain image. The runtime
/// returns color attachments in COLOR_ATTACHMENT_OPTIMAL on the same
/// queue. The first use discards contents and subsequent uses retain that
/// layout. Use only the bound queue and join replay before release.
pub struct Targets(Vec<Option<wgpu::Texture>>);
impl Targets {
    pub fn new(count: usize) -> Self {
        Self(vec![None; count])
    }
    pub fn get(
        &mut self,
        index: usize,
        create: impl FnOnce() -> Result<wgpu::Texture>,
    ) -> Result<&wgpu::Texture> {
        let slot = self.0.get_mut(index).ok_or("Invalid swapchain index")?;
        if slot.is_none() {
            *slot = Some(create()?);
        }
        Ok(slot.as_ref().unwrap())
    }
}
impl Drop for Targets {
    fn drop(&mut self) {
        // The runtime can destroy VkImages as soon as its swapchain drops.
        webgpu::wait_idle();
    }
}
