//! Give the memory of destroyed and dropped textures back to the system (macOS, iOS).
//!
//! Metal keeps a released texture's pages in the process's resource pool, where they stay in its
//! footprint: five 2048² textures (112 MB), destroyed, never came back. Marking the contents
//! discardable (`MTLPurgeableStateEmpty`) lets the driver drop them — but only once no work can
//! still use the texture. So the raw handle is kept until everything queued so far is done, then
//! marked and let go. Measured: the same five textures, 123 MB → 16 MB after destroy.
//!
//! Use: [`texture`] for each texture before destroying or dropping it, then [`arm`] once the
//! page's batched command buffers are on the queue ([`crate::flush_writes_now`]); [`poll`] from
//! the host's poll.
#[cfg(any(target_os = "macos", target_os = "ios"))]
mod imp {
    use objc2::{Message, rc::Retained, runtime::ProtocolObject};
    use objc2_metal::{MTLPurgeableState, MTLResource, MTLTexture};
    type Texture = Retained<ProtocolObject<dyn MTLTexture>>;
    use std::cell::RefCell;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};

    thread_local! {
        /// textures given up since the last `arm`
        static STAGED: RefCell<Vec<Texture>> = const { RefCell::new(Vec::new()) };
        /// textures waiting for the work queued before them
        static PENDING: RefCell<Vec<(Arc<AtomicBool>, Vec<Texture>)>> = const { RefCell::new(Vec::new()) };
    }

    pub fn texture(tex: &wgpu::Texture) -> bool {
        // SAFETY: the handle is only retained and marked purgeable, never destroyed by us
        let raw = unsafe { tex.as_hal::<wgpu::hal::api::Metal>() }.map(|h| h.raw_handle().retain());
        if let Some(raw) = raw {
            STAGED.with(|s| s.borrow_mut().push(raw));
            return true;
        }
        false
    }

    pub fn arm(queue: &wgpu::Queue) {
        let staged = STAGED.with(|s| std::mem::take(&mut *s.borrow_mut()));
        if staged.is_empty() {
            return;
        }
        // writes the queue still holds (`writeTexture`) go out with an otherwise empty submit,
        // so the work-done below covers every use of these textures
        queue.submit([]);
        let done = Arc::new(AtomicBool::new(false));
        let flag = done.clone();
        queue.on_submitted_work_done(move || flag.store(true, Ordering::Release));
        PENDING.with(|p| p.borrow_mut().push((done, staged)));
    }

    pub fn poll() {
        PENDING.with(|p| {
            let mut p = p.borrow_mut();
            if p.is_empty() {
                return;
            }
            p.retain(|(done, textures)| {
                if !done.load(Ordering::Acquire) {
                    return true;
                }
                for t in textures {
                    t.setPurgeableState(MTLPurgeableState::Empty);
                }
                false
            });
        });
    }
}

#[cfg(not(any(target_os = "macos", target_os = "ios")))]
mod imp {
    pub fn texture(_: &wgpu::Texture) -> bool { false }
    pub fn arm(_: &wgpu::Queue) {}
    pub fn poll() {}
}

pub use imp::{arm, poll, texture};
