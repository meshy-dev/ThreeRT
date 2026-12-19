//! Admit only complete, self-contained sequences of direct draws. A bundle
//! starts without inherited bindings and resets them on execution, so never
//! substitute it for a fragment of a pass. Viewport and scissor stay outside.
use super::{Bundle, DrawStats, Slab, bundle};
use std::collections::VecDeque;
use std::sync::OnceLock;

// Limit both the number of retained passes and the total command words (1 MiB).
// Small passes cost more to record twice than they save in validation.
const PASSES: usize = 16;
const WORDS: usize = 256 * 1024;
const MIN_DRAWS: u32 = 32;

pub(crate) fn enabled() -> bool {
    static ENABLED: OnceLock<bool> = OnceLock::new();
    *ENABLED.get_or_init(|| std::env::var("THREERT_WEBGPU_BUNDLES").as_deref() != Ok("off"))
}

#[derive(PartialEq, Eq, Default)]
pub(super) struct Layout {
    pub colors: [Option<wgpu::TextureFormat>; 8],
    pub len: usize,
    pub depth: Option<wgpu::RenderBundleDepthStencil>,
    pub samples: u32,
}

impl Layout {
    pub(super) fn encoder(&self, device: &wgpu::Device) -> wgpu::RenderBundleEncoder<'static> {
        device.create_render_bundle_encoder(&wgpu::RenderBundleEncoderDescriptor {
            label: None,
            color_formats: &self.colors[..self.len],
            depth_stencil: self.depth,
            sample_count: self.samples,
            multiview: None,
        })
    }
}

struct Entry {
    layout: Layout,
    // Include END_PASS so a longer stream cannot match a cached prefix.
    words: Box<[u32]>,
    commands: u32,
    compiled: Option<Bundle>,
    rejected: bool,
}

#[derive(Default)]
pub(crate) struct Cache {
    recent: VecDeque<Entry>,
    words: usize,
}

impl Cache {
    pub(crate) fn clear(&mut self) {
        self.recent.clear();
        self.words = 0;
    }

    // No extra scan on a miss. The normal decoder establishes boundaries and
    // decides eligibility as it encodes. Keep the first occurrence as words.
    pub(super) fn observe(&mut self, layout: Layout, words: &[u32], draws: u32, commands: u32) {
        if draws < MIN_DRAWS || words.len() > WORDS {
            return;
        }
        if self.recent.front().is_some_and(|e| e.rejected && e.layout == layout && e.words.as_ref() == words) {
            return;
        }
        let mut storage = Box::<[u32]>::default();
        while self.recent.len() >= PASSES || self.words + words.len() > WORDS {
            let old = self.recent.pop_back().unwrap();
            self.words -= old.words.len();
            storage = old.words;
        }
        if storage.len() == words.len() {
            storage.copy_from_slice(words);
        } else {
            storage = words.into();
        }
        self.words += words.len();
        self.recent.push_front(Entry {
            layout, words: storage, commands, compiled: None, rejected: false,
        });
    }

    /// Return the number of words and the recorded draws before END_PASS on a match.
    pub(super) fn execute(
        &mut self,
        device: &wgpu::Device,
        slab: &Slab,
        layout: &Layout,
        remaining: &[u32],
        pass: &mut wgpu::RenderPass<'_>,
        counts: &mut super::Counts,
    ) -> Option<(usize, DrawStats)> {
        let i = self.recent.iter().position(|e| e.layout == *layout && remaining.starts_with(&e.words))?;
        let entry = self.recent.remove(i).unwrap();
        self.recent.push_front(entry);
        let e = &mut self.recent[0];
        if e.rejected {
            return None;
        }
        let words = &e.words[..e.words.len() - 1];
        if e.compiled.is_none() {
            // A validation restriction specific to render bundles must never
            // make a previously legal ordinary pass fail.
            let scope = device.push_error_scope(wgpu::ErrorFilter::Validation);
            let raw = bundle(layout.encoder(device), slab, words, None);
            let error = pollster::block_on(scope.pop());
            if let (Ok(b), None) = (raw, error) {
                e.compiled = Some(b);
                counts.bundle_builds += 1;
            } else {
                e.rejected = true;
                return None;
            }
        }
        let b = e.compiled.as_ref()?;
        pass.execute_bundles([&b.raw]);
        counts.commands += e.commands;
        counts.cached_draws += b.stats.draws;
        Some((words.len(), b.stats))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retention_is_bounded_by_both_count_and_command_words() {
        let mut cache = Cache::default();
        cache.observe(Layout::default(), &[1], MIN_DRAWS - 1, 1);
        cache.observe(Layout::default(), &vec![1; WORDS + 1], MIN_DRAWS, 1);
        assert!(cache.recent.is_empty());
        for i in 0..PASSES + 2 {
            cache.observe(Layout::default(), &[i as u32], MIN_DRAWS, 1);
        }
        assert_eq!(cache.recent.len(), PASSES);
        assert_eq!(cache.recent.back().unwrap().words[0], 2);
        cache.observe(Layout::default(), &vec![7; WORDS], MIN_DRAWS, 1);
        assert_eq!(cache.words, WORDS);
        assert_eq!(cache.recent.len(), 1);
        cache.clear();
        assert!(cache.recent.is_empty());
        assert_eq!(cache.words, 0);
    }
}
