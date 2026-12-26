# wgpu-hal 31.0.1, patched for ThreeRT

This is `wgpu-hal 31.0.1` from crates.io (MIT OR Apache-2.0, licenses beside this file) with local changes.

Acceleration structure updates incorporate the Metal refit and DX12 flag changes from
[gfx-rs/wgpu PR 11078](https://github.com/gfx-rs/wgpu/pull/11078) at
`b7aab93a1e613505b0e18eb57cd4714fadd4e08e`, MIT OR Apache-2.0.
The Vulkan HAL already supports update commands. See [the port notes](../wgpu-core/PATCH.md#in-place-acceleration-structure-updates).

The presentation patch adds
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

## Pipelines a driver cannot build

`vkCreateGraphicsPipelines` and `vkCreateComputePipelines` map `VK_ERROR_UNKNOWN` to `PipelineError::Linkage`
(`src/vulkan/mod.rs` `map_pipeline_build_err`, used in `src/vulkan/device.rs`) instead of `DeviceError::Unexpected`,
which wgpu-core answers by losing the device. The Adreno 740 (AYN Thor, driver 0676.53) logs "Failed to link shaders"
and answers `VK_ERROR_UNKNOWN` for a three.js physical material with clearcoat and about 20 or more unrolled point
lights (EdinburghRT's avatar with ray tracing off). With the change, the page gets an internal error for that one
pipeline (`webgpu/src/js.rs` reports it as a validation error, the scope three.js watches) and everything else keeps
drawing. Other results of pipeline creation still map as upstream.

## The compacted size of a BLAS on Adreno

`vkCmdCopyQueryPoolResults` writes a zero for `VK_QUERY_TYPE_ACCELERATION_STRUCTURE_COMPACTED_SIZE_KHR` on the Adreno 740
(driver 0676.53), while `vkGetQueryPoolResults` has the right size. `Device::acceleration_structure_compact_size`
(`src/lib.rs`, `src/dynamic/device.rs`, `src/vulkan/device.rs`) asks for it on the host. wgpu-core calls it when the
buffer holds a zero. Backends without such a query answer `None`.

## Bounded image acquisition on Windows

The Vulkan window host opts into `Surface::set_acquire_budget` after each configuration.
The native swapchain shares the budget across semaphore reuse, image acquisition and the
image availability fence. A timeout after acquisition retains the image index, suboptimal
flag and semaphore slot. The next attempt waits for the same fence. Teardown waits for
any outstanding signal before freeing synchronization resources. Other hosts keep their
existing wait budgets.

## The GPU's time on Metal

`metal::busy::ns()` (`src/metal/mod.rs`) adds up `GPUStartTime` to `GPUEndTime` of the command buffers a process submits,
overlaps once, from a completion handler on each. Timestamp queries on Metal only work inside passes, so there was no
time for a whole frame (`webgpu/src/timing.rs`). ThreeRT's statistics (docs/STATS.md) read the difference between two
frames. Where other programs use the GPU as well, a buffer's time has in it what they took in between.

## Private variables by reference in shaders that trace rays on Metal

In the MSL of a shader with a ray query, a function that takes a private variable by reference (`thread T&`) gets
`inline __attribute__((always_inline))` (`src/metal/inline.rs`, called in `load_shader`). naga writes such a parameter for
each `var<private>` that the function or one it calls uses, and for each pointer to a private or local variable. Metal's
compiler inlines nearly everything by itself, but it stopped doing so with `readSurface` when the decals' code added more
calls to it. On an M4 Max with macOS 26 such a call hung the GPU, and the computer with it, in the loop of a path tracer
that writes these variables. Measured in 8x8 tiles, each in a process of its own. In each pair the MSL is otherwise equal.
The last row is a shader that hangs, with three assignments taken out of the loop:

| Shader | `readSurface` | Result |
|---|---|---|
| with decals | as the compiler chose: a call | hangs |
| with decals | inlined | runs |
| with decals, private variables of their own | as the compiler chose: inlined | runs |
| with decals, private variables of their own | `noinline` on it and on its copy for the decals | hangs |
| without decals | as the compiler chose: inlined | runs |
| without decals | `noinline` | runs |
| with decals, and the loop does not write those variables | as the compiler chose: a call | runs |

Neither the number of candidates, the size of the stack, nor a loop without an end was the cause. What fails is not
known: it is in the compiler or the GPU. `webgpu/sample/decals.ts` with `with=layer` is the smallest scene known for it, in
ThreeRT 0.3.0.

What it costs, from the compiler's statistics: the 20 largest ray shaders of the hybrid and of the path tracer have 2 %
fewer instructions each. The largest take longer to compile, 5 % in the hybrid and 43 % in the path tracer. With every
function inlined the path tracer's would have 15 % more instructions and take 65 % longer: the compiler leaves many calls
there that take only values and buffers. Those stay. Shaders without rays are not changed.
