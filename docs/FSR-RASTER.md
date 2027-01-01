# Raster upscaling and frame generation on Windows

The optional `--with-fsr` build of the hybrid host can run AMD's upscaler and frame generation independently in `--mode raster`. The renderer keeps the application's scene, camera, tone mapping and final composition. Ray queries are optional. This integration is experimental.

## Build and launch

Use Windows x64, the public [AMD FSR SDK 2.4](https://github.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK/tree/v2.4.0) and Vulkan headers. Set `FSR_SDK` to the directory containing `Kits/FidelityFX` and `VULKAN_SDK` to the directory containing `include/vulkan`. The build tool stages the six signed AMD runtime libraries and the SDK license alongside the executable. The native bindings are compiled into the host. A build without `--with-fsr` has no AMD runtime dependency.

```powershell
node tools/build.ts --renderer hybrid --entry path/to/index.html --bundler vite --with-fsr
$env:WGPU_BACKEND = 'dx12'
$env:THREERT_FSR_VERSION = '3.1'
```

For Vulkan, set `WGPU_BACKEND=vulkan` and `WGPU_VULKAN_SWAPCHAIN_KIND=native`. Select the backend before launching the host. The optional `THREERT_FSR_VERSION=3.1` selects an advertised 3.1 upscaler. By default the SDK selects its preferred provider.

On D3D12, wgpu can fall back to FXC if it cannot load DXC. If the application's compute shaders fail with FXC error X3511, make a matching, trusted x64 `dxcompiler.dll` and `dxil.dll` from the Windows SDK available to the process. The FSR build does not distribute these files.

Add these flags to the windowed invocation of the host.

| Initial state | Arguments |
| --- | --- |
| Neither effect | `--window --mode raster --fsr-live` |
| Upscaling | `--window --mode raster --fsr-live --upscaler fsr --render-scale 0.75` |
| Frame generation at native resolution | `--window --mode raster --fsr-live --frame-generation fsr` |
| Both | `--window --mode raster --fsr-live --upscaler fsr --render-scale 0.75 --frame-generation fsr` |

`--fsr-live` arms the presenter even when interpolation starts disabled. A fixed configuration can omit this flag. In that case the host only requests the interpolation swapchain if `--frame-generation fsr` is specified. The native swapchain remains available when the optional provider cannot be created.

## Canvases with a separate HTML sidebar

The default window blit stretches the canvas to the client area. A page that puts a full-density 3D canvas at the top left and reserves the remaining pixels for HTML can opt into `THREERT_CANVAS_FIT=native`. The host then draws that canvas at its physical dimensions. Both the real blit and the AMD [generation rectangle](https://gpuopen.com/manuals/fsr_sdk/techniques/frame-interpolation-api/) use the same origin and output size. The swapchain stays at full window size. The area resets temporal history when its dimensions change. If the canvas exceeds the current window during resize the host falls back to fitting it and skips interpolation for that frame.

This setting assumes a top-left canvas with a one-to-one CSS-to-physical pixel mapping after applying the device pixel ratio. Use the default mode for intentionally low-resolution canvases stretched across the window. Arbitrary CSS placement, transforms and independent output rectangles are outside this option. `rasterFrameStats().generationSize` in the parsed diagnostic JSON reports the last configured interpolation dimensions in pixels.

## Changing settings

A settings menu can call these methods on the active native renderer after initialization.

```js
const options = renderer.getRasterOptions()
upscaling.disabled = !options.upscalingAvailable
interpolation.disabled = !options.frameGenerationAvailable
upscaling.checked = options.upscaler === "fsr"
interpolation.checked = options.frameGeneration

upscaling.onchange = () => renderer.setRasterOptions({
  upscaler: upscaling.checked ? "fsr" : "off",
  renderScale: 0.75
})
interpolation.onchange = () => renderer.setRasterOptions({
  frameGeneration: interpolation.checked
})
```

Changes apply together on the next top-level presentation. Each renderer owns its own settings. The setter validates a partial update before changing any setting and accepts render scales from 0.5 to 1. Availability describes the loaded native providers. An unsupported render graph still uses the normal draw. Applications targeting additional hosts can feature-detect these methods.

## Scope and implementation

- `webgpu/entry/raster-options.ts` owns options. `webgpu/entry/raster.ts` identifies a single perspective world pass in a RenderPipeline ending in a QuadMesh. It preserves the MSAA layout and uses a separate quad material for the upscaled result. Multiple eligible views, an existing custom MRT and an already downscaled world are skipped.
- The renderer supplies conventional depth, motion, camera data and optionally HDR color. Three.js custom position nodes without deformation history use an approximation of the previous vertex. The renderer keeps separate HTML overlays outside interpolation. UI already baked into the canvas may be interpolated.
- `gpu/crates/reconstruction/src/raster.rs` packs guides on the GPU. `fsr_sdk/common.h` and `fsr_sdk/frame_generation.h` share the public AMD descriptor setup. Toggling a mode or changing size invalidates temporal history. Menus without fresh motion data disable interpolation.
- `fsr_sdk/dx12.rs` and `fsr_sdk/dx12.cpp` borrow the D3D12 direct queue, textures and command list. The HWND provider creates the [AMD DXGI proxy](https://gpuopen.com/manuals/fsr_sdk/techniques/frame-interpolation-swap-chain/) before acquisition of back buffers.
- `fsr_sdk/presentation.rs` and `fsr_sdk.cpp` use a native Vulkan swapchain with four queues in one graphics and compute family. The platform-specific `presentation.rs` files in the vendored `wgpu-hal` keep swapchain ownership local to a surface. The rest of the renderer continues to submit through wgpu.

Custom color-only `fragmentNode` materials bypass Three.js's default MRT setup. Inside the reconstruction pass, the renderer retains their final color and adds the motion output. Materials without depth writes preserve the velocity behind them. This is an approximation for translucent particles and volumes, which lack their own motion history. The integration leaves application-owned output structs untouched.

The worker can still own the previous interpolation slot when the renderer finishes the world pass. Before preparing the next frame, the bridge waits for the worker's presentation reply with the same 24 ms budget as the Windows Vulkan window. A timeout skips interpolation for this frame, keeps upscaling if requested and lets the next prepared frame reset its history. Normal rendering without frame generation does not take this wait.

During reconstruction, the world and auto-sized effects feeding the HDR image share one internal drawing-buffer size. A half-resolution pass uses half of the internal size on each axis. Its own resolution setting is preserved. The final output transform, canvas, foreground layers and HTML overlay retain their display dimensions. Effects with explicit texture dimensions continue to own their sizes.

## Verification

Run the raster option and hybrid view tests, the Windows FSR host tests, and an interactive run on each backend. Verify both transitions to and from each mode and a resize. For diagnostics, `__native.gpu.rasterFrameStats()` returns JSON counters for this purpose. Compare differences over an interval without a resize. Swapchain counters restart on recreation. Use the actual frame-generation dispatch count (`generated`) separately from application draws and the provider's presentation count. Presentation counts can include queued frames and do not measure physical monitor refreshes.
