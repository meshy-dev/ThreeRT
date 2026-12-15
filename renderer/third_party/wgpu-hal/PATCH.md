# wgpu-hal 31.0.1, patched for ThreeRT

This is `wgpu-hal 31.0.1` from crates.io (MIT OR Apache-2.0, licenses beside this file) with one addition:
**hardware display-compositor timed presentation (`Surface::supports_timed_present` and `Queue::present_after`)**, paired
with `third_party/wgpu-core` and `third_party/wgpu` through `[patch.crates-io]` in `renderer/Cargo.toml`.

## Why

2x frame generation (`LiveCore` `frame_gen`) produces two display frames per rendered frame: the interpolated midpoint
frame $F_{k-0.5}$ and the rendered frame $F_k$. Presenting both back-to-back with a plain `presentDrawable:` flips
$F_{k-0.5}$ for a single refresh or drops it immediately, whereas pacing the second present on a CPU sleep timer or
mid-trace submission split is subject to OS scheduler wake-up jitter and GPU workload variance.

Native display compositors provide exact hardware scanout pacing relative to the previous drawable's actual physical
presentation timestamp:

- **Metal** (`src/metal/mod.rs`, `src/metal/surface.rs`): `MTLCommandBuffer::presentDrawable:afterMinimumDuration:`
  (and `MTLDrawable::presentAfterMinimumDuration:` when `presentsWithTransaction` is enabled) defers target scanout
  calculation into WindowServer / CoreAnimation DisplaySync until the preceding drawable's physical `presentedTime` is
  known, holding it on screen for at least `min_duration` across both ProMotion VRR and fixed-refresh panels when
  `CAMetalLayer.maximumDrawableCount >= 3`.
- **Vulkan** (`src/vulkan/swapchain/mod.rs`, `src/vulkan/swapchain/native.rs`, `src/vulkan/instance.rs`,
  `src/vulkan/mod.rs`): when the device has `VK_GOOGLE_display_timing` (31 enables it wherever the adapter has it) on a
  swapchain with at least 3 images, drains `vkGetPastPresentationTimingGOOGLE` to anchor in the display engine's own
  clock domain and populates `VkPresentTimeGOOGLE::desiredPresentTime` for each queued present.
- **Other backends** (`src/lib.rs`, `src/dynamic/surface.rs`, `src/dynamic/queue.rs`): default `supports_timed_present`
  to `false` and forward `present_after` to `present`, allowing callers to fall back cleanly to queue/timer pacing.

`present_after` takes the damage rectangles `present` takes since 31, and passes them on.
