//! Optional swapchain ownership for native Vulkan presentation extensions.
//! A replacement handle is opaque to the Vulkan loader. All calls using
//! that handle must pass through the same provider, including destruction.
use alloc::{sync::Arc, vec::Vec};
use ash::vk;

/// Installed on one native surface, before its first configuration.
///
/// # Safety
/// Implementations must create a swapchain for the supplied device and
/// surface only, respect the image description, and not retain borrowed
/// create info or Vulkan objects beyond their lifetimes.
pub unsafe trait SwapchainProvider: Send + Sync {
    /// Return None to use the normal driver path, before replacing anything.
    ///
    /// # Safety
    /// The caller must meet the preconditions of vkCreateSwapchainKHR.
    unsafe fn create(
        &self,
        physical: vk::PhysicalDevice,
        device: vk::Device,
        info: &vk::SwapchainCreateInfoKHR<'_>,
    ) -> Result<Option<Arc<dyn SwapchainProxy>>, vk::Result>;
}

/// A replacement for the native KHR acquire/present functions. The last
/// reference is dropped before the device, after presentation has stopped.
///
/// # Safety
/// Implementations must obey KHR synchronization and image ownership rules.
/// Drop must release the replacement swapchain and wait for private queues.
pub unsafe trait SwapchainProxy: Send + Sync {
    /// Opaque handle for use only with this proxy.
    fn handle(&self) -> vk::SwapchainKHR;
    /// Images in acquire order, as returned by vkGetSwapchainImagesKHR.
    fn images(&self) -> Result<Vec<vk::Image>, vk::Result>;
    /// Stop background work that may still use the swapchain semaphores.
    /// No new acquires or presents will be issued after this call.
    fn drain(&self);
    /// # Safety
    /// Requires the same arguments as vkAcquireNextImageKHR.
    unsafe fn acquire(
        &self,
        timeout: u64,
        semaphore: vk::Semaphore,
        fence: vk::Fence,
    ) -> Result<(u32, bool), vk::Result>;
    /// # Safety
    /// Requires the same synchronization as vkQueuePresentKHR.
    unsafe fn present(
        &self,
        queue: vk::Queue,
        info: &vk::PresentInfoKHR<'_>,
    ) -> Result<bool, vk::Result>;
}
