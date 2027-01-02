//! Optional swapchain creation on a single HWND. No change to device creation,
//! command submission, composition surfaces or other windows.
use super::{Arc, CommandEncoder, Device, Dxgi, Foundation, Interface, Surface, SurfaceTarget};
use core::ffi::c_void;
pub use windows::core::Interface as ComInterface;

/// # Safety
/// Implementations must create the specified HWND swapchain on the supplied
/// queue. Pointers are borrowed only for this call. On failure release all
/// references to the HWND before returning None, so DXGI can create its own.
pub unsafe trait SwapchainProvider: Send + Sync {
    unsafe fn create(
        &self,
        device: *mut c_void,
        queue: *mut c_void,
        factory: *mut c_void,
        hwnd: *mut c_void,
        desc: *const c_void,
    ) -> Option<Arc<dyn SwapchainProxy>>;
}

/// # Safety
/// Return a borrowed IDXGISwapChain4 implementing the DXGI swapchain
/// interfaces. Keep it alive until the last proxy reference is released.
pub unsafe trait SwapchainProxy: Send + Sync {
    fn handle(&self) -> *mut c_void;
    fn before_present(&self);
    fn after_present(&self);
    fn drain(&self);
}

impl Surface {
    /// Install before the first configure. Composition surfaces are not HWNDs.
    pub fn set_hwnd_swapchain_provider(&self, provider: Arc<dyn SwapchainProvider>) -> bool {
        if !matches!(self.target, SurfaceTarget::WndHandle(_)) || self.swap_chain.read().is_some() {
            return false;
        }
        *self.provider.write() = Some(provider);
        true
    }

    pub(super) unsafe fn create_proxy(
        &self,
        device: &Device,
        hwnd: Foundation::HWND,
        desc: &Dxgi::DXGI_SWAP_CHAIN_DESC1,
    ) -> Option<(Dxgi::IDXGISwapChain1, Arc<dyn SwapchainProxy>)> {
        let provider = self.provider.read().as_ref()?.clone();
        let proxy = unsafe {
            provider.create(
                device.raw_device().as_raw(),
                device.present_queue.as_raw(),
                self.factory.as_raw(),
                hwnd.0,
                core::ptr::from_ref(desc).cast(),
            )
        }?;
        // SAFETY: the provider owns the primary reference. Retain one for
        // wgpu, released before the provider tears down its DXGI context.
        let ptr = proxy.handle();
        let sc = unsafe { Dxgi::IDXGISwapChain4::from_raw_borrowed(&ptr) }?;
        Some((sc.cast().ok()?, proxy))
    }
}

impl CommandEncoder {
    /// # Safety
    /// The caller must not close, release or submit the list. Only use
    /// while encoding and restore all resource states before returning.
    pub unsafe fn raw_command_list(
        &self,
    ) -> Option<&windows::Win32::Graphics::Direct3D12::ID3D12GraphicsCommandList> {
        self.list.as_ref()
    }
}
