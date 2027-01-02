# Raster upscaling and frame generation on Windows

A `--with-fsr` build of the hybrid host can enlarge a view that is drawn without rays (`--mode raster`) with AMD's temporal upscaler, and show a generated frame between every two that the game draws. Each of the two works without the other. The game keeps its scene, its TSL graph, its tone mapping and its HUD, and its repository holds nothing for this. It runs on Windows x64 with Vulkan or D3D12 and is experimental.

## Build and launch

Get the public [AMD FSR SDK 2.4](https://github.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK/tree/v2.4.0) and Vulkan headers. `FSR_SDK` is the directory that contains `Kits/FidelityFX`, `VULKAN_SDK` the one that contains `include/vulkan`. The build puts AMD's six signed libraries and their license beside the executable. A build without `--with-fsr` has none of it.

```powershell
node tools/build.ts --renderer hybrid --entry path/to/index.html --bundler vite --with-fsr
$env:WGPU_BACKEND = 'vulkan'
$env:WGPU_VULKAN_SWAPCHAIN_KIND = 'native'
.\out\hybrid-vendor\threert-hybrid.exe --window --mode raster --upscaler fsr --render-scale 0.6666667 --frame-generation fsr
```

| Flag | Meaning |
| --- | --- |
| `--upscaler fsr` | Starts with the upscaler. |
| `--render-scale N` | The input of the upscaler over the display, a side, from 1/3 to 1. 2/3 is the default, which AMD calls Quality. |
| `--frame-generation fsr` | Starts with generated frames. |
| `--frame-generation ready` | Starts without them in a window that can show them, for a game with a switch in its menu. |

Without `--frame-generation` the window has its usual swapchain and cannot show generated frames later.

For D3D12 set `WGPU_BACKEND=dx12`. wgpu falls back to FXC where it finds no DXC, and some compute shaders then fail with error X3511. Put `dxcompiler.dll` and `dxil.dll` from the Windows SDK beside the executable. The build does not bring them.

The SDK chooses the version of its upscaler for the device. `THREERT_FSR_VERSION=3.1` takes the 3.1 one instead, for traced views too.

## Settings in a game

```js
const options = renderer.getRasterOptions()
upscaling.disabled = !options.upscalingAvailable
interpolation.disabled = !options.frameGenerationAvailable

upscaling.onchange = () => renderer.setRasterOptions({ upscaler: upscaling.checked ? "auto" : "off", renderScale: 2/3 })
interpolation.onchange = () => renderer.setRasterOptions({ frameGeneration: interpolation.checked })
```

Each setting is a request, and a game makes the same ones on every device. Where the host has no upscaler or no such swapchain, the view is drawn as it would be without, and the two `Available` fields say so. `auto` is whichever upscaler the host has. All values of one call count from the next picture on. A value that is wrong throws, and then none of them changes. If a provider refuses at run time, that picture is lost, the console says why and the game goes on without it.

`frameGenerationAvailable` is known once the window is open, so read it when the menu opens and not in the first lines of the page.

## What is enlarged

The view is the one perspective `pass()` of a RenderPipeline that is drawn to the canvas. The upscaler takes its HDR picture right before the tone mapping. Everything that feeds this picture, such as bloom, is drawn at the size of the input, and a `setResolutionScale` of its own counts from there. The world is drawn without MSAA meanwhile, since the upscaler smooths its edges. What comes after the tone mapping, the canvas and the HTML overlay have the size of the display. (A [traced view](../webgpu/HYBRID.md#quality-and-reconstruction) is enlarged before its post effects.)

The view is drawn as usual, with a line in the console that says why, if it

- has outputs of its own (`setMRT`), which usually feed a temporal pass of the game, or there are several worlds or several tone mappings,
- already has a resolution scale,
- uses reversed or logarithmic depth, a view offset or XR.

A scene that is rendered straight to the canvas is not enlarged either.

Motion comes from three.js's velocity. A `positionNode` has no history of its deformation, so its vertices count as moved with their object and the camera. Smoke and glass that write no depth have the motion of what is behind them. Text that is drawn into the canvas takes part in generated frames. HTML does not.

## Implementation

| Where | What |
| --- | --- |
| `webgpu/entry/raster-options.ts` | The requests, and what the host has |
| `webgpu/entry/raster.ts` | Finds the view, gives it a motion output and swaps the picture under the tone mapping |
| `packages/three/src/hybrid/passes/upscale/view-input.ts` | Jitter, texture detail and outputs of the input, shared with traced views |
| `gpu/crates/reconstruction/src/raster.rs` | Packs depth and motion on the GPU and runs the upscaler |
| `gpu/crates/reconstruction/src/fsr_sdk` | AMD's SDK on Vulkan and D3D12, and its swapchains |
| `presentation.rs` in the vendored `wgpu-hal` | Lets a surface bring its own swapchain. It knows nothing of the SDK. |

Generated frames are shown by a worker of the SDK. Before the next frame is prepared, the host waits up to 24 ms for its answer. After that this frame goes without a generated one and the history starts again.

## Checks

```powershell
npm run check:hybrid -- --window --require-fsr --only raster-fsr,raster-fsr-window
```

Run it for both backends. `JSON.parse(__native.gpu.rasterFrameStats())` has the counters of the running window: `upscale` pictures enlarged, `generated` frames made, `presented` by the SDK and `provider`, its version. Compare them over a stretch without a resize, since a new swapchain starts from zero. They count what was handed over, not what the monitor showed.
