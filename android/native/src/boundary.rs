//! Keeps command buffers off the 4 GB boundaries of an Adreno's address space. The GPU's command processor (Adreno 740,
//! driver 0676.53) carries on at the wrong address after a nested buffer when the calling one lies across a multiple
//! of 4 GB: the upper half of the address keeps its old value. It then runs whatever is there. The kernel reports "CP
//! opcode error" with an `ib1` of `41_00000120` where `42_00000120` was meant, the picture stands still for half a
//! second or the device is lost, and `vkQueueSubmit` may tell nobody.
//!
//! The kernel always gives out the address after the highest one in use, so a page that runs for some minutes passes
//! several boundaries, and at each its next piece of command memory (16 KiB) may be the one that lies across. So the
//! address is looked at before commands are recorded. Close to a boundary, a range that needs no memory covers the
//! rest of the way, and everything after it lies above.
const REACH: u64 = 1 << 32;
/// What a page can allocate between two looks. More than that at once is textures, which may lie across.
const NEAR: u64 = 64 << 20;
const PIECE: u64 = 64 << 10;

/// The size of the range from here to beyond the next boundary, if that is near.
fn rest(address: u64) -> Option<u64> {
    let left = REACH - address % REACH;
    (left <= NEAR).then_some(left + PIECE)
}

#[cfg(target_os = "android")]
mod guard {
    use super::{PIECE, REACH, rest};
    use ash::vk;
    use std::sync::OnceLock;

    const VENDOR_QUALCOMM: u32 = 0x5143;
    static GUARD: OnceLock<Option<Guard>> = OnceLock::new();

    /// A device of its own: the addresses belong to the process, and wgpu's has no sparse buffers. It stays for good.
    struct Guard {
        _entry: ash::Entry,
        device: ash::Device,
    }

    impl Guard {
        /// # Safety
        /// The entry must be that of a working Vulkan loader.
        unsafe fn open(entry: ash::Entry) -> Option<Self> {
            unsafe {
                let app = vk::ApplicationInfo::default().api_version(vk::API_VERSION_1_2);
                let instance = entry.create_instance(&vk::InstanceCreateInfo::default().application_info(&app), None).ok()?;
                let device = instance.enumerate_physical_devices().ok().and_then(|all| all.into_iter().find_map(|physical| {
                    let about = instance.get_physical_device_properties(physical);
                    if about.vendor_id != VENDOR_QUALCOMM || about.api_version < vk::API_VERSION_1_2 {
                        return None;
                    }
                    let mut addresses = vk::PhysicalDeviceBufferDeviceAddressFeatures::default();
                    let mut has = vk::PhysicalDeviceFeatures2::default().push_next(&mut addresses);
                    instance.get_physical_device_features2(physical, &mut has);
                    let sparse = has.features.sparse_binding;
                    if sparse == 0 || addresses.buffer_device_address == 0 {
                        return None;
                    }
                    let mut addresses = vk::PhysicalDeviceBufferDeviceAddressFeatures::default().buffer_device_address(true);
                    let features = vk::PhysicalDeviceFeatures::default().sparse_binding(true);
                    let queues = [vk::DeviceQueueCreateInfo::default().queue_priorities(&[1.])];
                    let info = vk::DeviceCreateInfo::default().queue_create_infos(&queues).enabled_features(&features).push_next(&mut addresses);
                    instance.create_device(physical, &info, None).ok()
                }));
                if device.is_none() {
                    instance.destroy_instance(None);
                }
                Some(Self { _entry: entry, device: device? })
            }
        }

        /// Addresses without memory.
        fn range(&self, size: u64) -> Option<(vk::Buffer, u64)> {
            let info = vk::BufferCreateInfo::default().flags(vk::BufferCreateFlags::SPARSE_BINDING).size(size)
                .usage(vk::BufferUsageFlags::SHADER_DEVICE_ADDRESS);
            // SAFETY: the device lives as long as the process and has both features.
            unsafe {
                let buffer = self.device.create_buffer(&info, None).ok()?;
                Some((buffer, self.device.get_buffer_device_address(&vk::BufferDeviceAddressInfo::default().buffer(buffer))))
            }
        }

        fn free(&self, buffer: vk::Buffer) {
            // SAFETY: the buffer is this device's and no work ever used it.
            unsafe { self.device.destroy_buffer(buffer, None) }
        }

        fn keep_clear(&self) {
            let Some((buffer, address)) = self.range(PIECE) else { return };
            self.free(buffer);
            let Some(size) = rest(address) else { return };
            match self.range(size) {
                Some((_, at)) if at / REACH == address / REACH => {
                    log::info!("Command buffers stay off GPU address {:x}", (at / REACH + 1) * REACH);
                }
                // Somebody else went across in the meantime.
                Some((buffer, _)) => self.free(buffer),
                None => {}
            }
        }
    }

    pub(crate) fn install(adapter: &wgpu::Adapter) {
        if adapter.get_info().vendor != VENDOR_QUALCOMM {
            return;
        }
        // SAFETY: only the loader's entry is copied, and wgpu has just opened a device with it.
        let guard = GUARD.get_or_init(|| unsafe {
            let entry = adapter.as_hal::<wgpu::hal::api::Vulkan>()?.shared_instance().entry().clone();
            Guard::open(entry)
        });
        if guard.is_some() {
            webgpu::gpu::set_before_commands(|| {
                if let Some(Some(guard)) = GUARD.get() {
                    guard.keep_clear();
                }
            });
        }
    }
}
#[cfg(target_os = "android")]
pub(crate) use guard::install;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_range_reaches_beyond_a_boundary_that_is_near() {
        assert_eq!(rest(0x40_0009_2000), None);
        assert_eq!(rest(0x41_0000_0000), None);
        for address in [0x40_ffff_f000, 0x40_ffff_9000, 0x41_fc00_0000u64] {
            let end = address + rest(address).unwrap();
            assert!(address / REACH + 1 == end / REACH && end % REACH == PIECE, "{address:x} {end:x}");
        }
    }
}
