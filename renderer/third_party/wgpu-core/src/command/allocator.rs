use alloc::{boxed::Box, vec::Vec};

use crate::lock::{rank, Mutex};

/// A pool of free [`wgpu_hal::CommandEncoder`]s, owned by a `Device`.
///
/// Each encoder in this list is in the "closed" state.
///
/// Since a raw [`CommandEncoder`][ce] is itself a pool for allocating
/// raw [`CommandBuffer`][cb]s, this is a pool of pools.
///
/// [`wgpu_hal::CommandEncoder`]: hal::CommandEncoder
/// [ce]: hal::CommandEncoder
/// [cb]: hal::Api::CommandBuffer
pub(crate) struct CommandAllocator {
    free_encoders: Mutex<FreeEncoders>,
}

/// ThreeRT patch (PATCH.md): encoders that a burst of work needed go once it is over.
///
/// Every encoder keeps the memory of the largest work it ever recorded (on Adreno 128 KiB per command buffer and
/// tens of MiB per pool). A page that compiles or uploads a lot at once has dozens in flight for a moment and a few
/// for the rest of its life. But making and freeing them for every frame costs the kernel some eighty calls.
struct FreeEncoders<E = Box<dyn hal::DynCommandEncoder>> {
    /// The last one released is the next one used, so those nobody needs stay at the front.
    encoders: Vec<E>,
    /// The fewest encoders that were free at a time since the last trim.
    idle: usize,
    releases: u32,
}

/// Encoders come back this often before those that stayed free all along are dropped.
const TRIM_EVERY: u32 = 256;
const SPARE_ENCODERS: usize = 2;

impl<E> FreeEncoders<E> {
    fn new() -> Self {
        Self {
            encoders: Vec::new(),
            idle: 0,
            releases: 0,
        }
    }

    fn pop(&mut self) -> Option<E> {
        let encoder = self.encoders.pop();
        self.idle = self.idle.min(self.encoders.len());
        encoder
    }

    /// Returns the encoders to drop.
    fn push(&mut self, encoder: E) -> Vec<E> {
        self.encoders.push(encoder);
        self.releases += 1;
        if self.releases < TRIM_EVERY {
            return Vec::new();
        }
        let surplus = self.idle.saturating_sub(SPARE_ENCODERS);
        let dropped = self.encoders.drain(..surplus).collect();
        self.idle = self.encoders.len();
        self.releases = 0;
        dropped
    }
}

impl CommandAllocator {
    pub(crate) fn new() -> Self {
        Self {
            free_encoders: Mutex::new(rank::COMMAND_ALLOCATOR_FREE_ENCODERS, FreeEncoders::new()),
        }
    }

    /// Return a fresh [`wgpu_hal::CommandEncoder`] in the "closed" state.
    ///
    /// If we have free encoders in the pool, take one of those. Otherwise,
    /// create a new one on `device`.
    ///
    /// [`wgpu_hal::CommandEncoder`]: hal::CommandEncoder
    pub(crate) fn acquire_encoder(
        &self,
        device: &dyn hal::DynDevice,
        queue: &dyn hal::DynQueue,
    ) -> Result<Box<dyn hal::DynCommandEncoder>, hal::DeviceError> {
        let mut free_encoders = self.free_encoders.lock();
        match free_encoders.pop() {
            Some(encoder) => Ok(encoder),
            None => unsafe {
                let hal_desc = hal::CommandEncoderDescriptor { label: None, queue };
                device.create_command_encoder(&hal_desc)
            },
        }
    }

    /// Add `encoder` back to the free pool.
    pub(crate) fn release_encoder(&self, encoder: Box<dyn hal::DynCommandEncoder>) {
        let surplus = self.free_encoders.lock().push(encoder);
        // Freeing their memory is slow, and nobody has to wait for it.
        drop(surplus);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encoders_of_a_burst_go_and_those_in_use_stay() {
        let mut free = FreeEncoders::new();
        for encoder in 0..60 {
            assert!(free.push(encoder).is_empty());
        }
        let mut dropped = Vec::new();
        for _ in 0..200 {
            let used = [(); 5].map(|()| free.pop().unwrap());
            for encoder in used.into_iter().rev() {
                dropped.extend(free.push(encoder));
            }
        }
        // The five in use and two spares are left, and none of them was ever dropped.
        assert_eq!(free.encoders.len(), 7);
        assert_eq!(dropped, (0..53).collect::<Vec<_>>());
    }

    #[test]
    fn a_steady_page_never_drops_one() {
        let mut free = FreeEncoders::new();
        (0..6).for_each(|encoder| assert!(free.push(encoder).is_empty()));
        for _ in 0..1000 {
            let used = [(); 6].map(|()| free.pop().unwrap());
            assert!(free.pop().is_none());
            assert!(used.into_iter().all(|encoder| free.push(encoder).is_empty()));
        }
    }
}
