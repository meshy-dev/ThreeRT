# ThreeRT OpenXR for Android

Experimental ARM64 host library with a standalone Orbit Breaker example. Package ID
`dev.threert.orbitxr`. It uses ThreeRT's JavaScriptCore host bindings,
WebGPU runtime, vendored wgpu Vulkan backend and Khronos OpenXR loader.
The APK has no web server, network permission, WebView or browser dependency.
This is a specific native host and demo, not a general WebXR implementation.

## Frame contract

The Android Activity hosts the OpenXR loader. The Rust render thread queries
the runtime's Vulkan extension names before ThreeRT allocates its process-wide
GPU. The Android HAL extension registration is opt-in. It checks the Vulkan
physical device, enabled extension names and minimum API version before
creating the XR session. The runtime must expose XR_KHR_vulkan_enable.

The runtime owns one double-width swapchain. Each frame locates both views
at predicted display time in LOCAL space, acquires and waits on one image,
and borrows it through wgpu-hal with external ownership. JavaScript receives
two poses and asymmetric FOVs, advances the simulation once, and draws two
scissored views. ThreeRT blits the canvas when the target usage differs.
By default the host uses inline WebGPU submission on the Vulkan queue bound to the
session. It caches a borrowed texture per image, uses it only between
wait and release, and drains GPU work once at teardown before destroying
the swapchain. This relies on the [Vulkan swapchain image contract](https://registry.khronos.org/OpenXR/specs/1.1/man/html/XR_KHR_vulkan_enable-swapchain-image-state.html).
Per-eye dimensions are capped at 1280 pixels.

### Threaded command replay

For CPU-heavy guests, try `THREERT_XR_THREADED=1 bash build.sh`, or enable
the `threaded-replay` Cargo feature on the host library. The worker can
encode earlier submits while the guest prepares the next eye. Both paths
submit to the same Vulkan queue. The host finishes the frame and joins
pending replay before releasing the borrowed image, including guest errors.
No GPU idle wait is added per frame. Keep the default for small guests
unless measurements show a benefit.

Compare focused submission intervals and CPU tails on the same route.
Keep canvas usage identical across runs. Guests that never copy or sample
the XR canvas can configure it with just `GPUTextureUsage.RENDER_ATTACHMENT`
to avoid the usage mismatch blit. Keep offscreen attachments for readback
or postprocessing. Replay cannot eliminate repeated stereo geometry work.

## Writing a guest

The Rust library owns the frame loop. Supply an Application with a name,
a bundled script, a binding installer and a focus callback. Its optional
resource is dropped on focus loss. The example owns its JNI symbols, Android
manifest, sound effects and assets under `examples/orbit-breaker`.

Register `globalThis.__threertXRFrame(nowMs, views, rays, focused, joints, pressed)` synchronously.
Return false during initialization, then true after drawing both viewports
into `__threertGpuCanvas`. Set `__threertXRError` to report async startup failure.

- `nowMs` is elapsed page time. Tracking uses predicted display time.
- Each view contains position xyz in metres, quaternion xyzw, then left,
  right, up and down FOV angles in radians. Left eye comes first.
- Each left/right ray is null or an array of origin xyz, direction xyz and
  a numeric select flag. Positions use the LOCAL reference space.
- While visible but unfocused, redraw the view without advancing gameplay.
  An empty input list alone cannot distinguish focus loss from gaze control.

The last two arguments are additive. Existing four-argument guests can keep using the select flag in each ray.

- `joints` is a left/right pair. Each entry is null or 26 tuples packed into a flat array in XR_EXT_hand_tracking order. Each tuple holds LOCAL x, y, z and radius in metres. Radius zero marks an invalid joint. Valid joints without a usable radius get an 8 mm fallback.
- `pressed` is a left/right pair of booleans. A controller select or thumb/index pinch sets it even when aim is unavailable. Pinch starts below 29 mm and releases at 42 mm or when either tip is lost. A wrist is required for hand aim, but not pinch. Focus loss clears the latch and hands.

## Android hand access and diagnostics

Declare the hand permissions shown in the example manifest and call
`HandTracking.requestIfNeeded` before starting the native thread. If it returns
true, wait for the permission callback. Start the host even on denial for
controller and head-aim fallback. On PICO, check the grant for
`com.picovr.permission.HAND_TRACKING` if tracking is enabled but the runtime
returns success with empty joints. Check the valid-joint counts in ThreeRT-XR
while both hands are visible. A fully tracked pair reports [26, 26].

The XR thread logs 300 focused stereo submission intervals per sample. The
rate and p50/p95 interval include frame pacing. Host p95 measures work from
the end of xrWaitFrame through xrEndFrame. Long intervals exceed 1.5 predicted
periods. These are submission statistics, not GPU timings or displayed FPS.
Call `threert_openxr::sample_mode("label")` on the XR thread to separate
measurements. Changing label or focus resets the window.

## Orbit Breaker

The XR crate opts out of the default WebGPU Canvas 2D feature. It uploads
raw texture data directly and has no bitmap or Skia dependency.

The build bakes a seamless 2048 × 1024 nebula on the host. Three.js TSL
samples the panorama for the sky and reflective surfaces, shades the gas
giant and dust rings, and adds a local glow to the gate. Rocks and hull
panels use instancing. These are raster effects. No hardware ray tracing,
multiview or foveation is required.

Pinch or hold the controller select button to fire. Bring tracked hands or
controllers together for a pulse. When no input ray is available, hold the
center reticle over a target. The hand ray is an estimate from wrist and
index joints. Support depends on the interaction profiles provided by the runtime.

## Reproduce the build

Use the repository's Node dependencies (`npm ci` at the root), JDK 17,
Android platform 35, Build Tools 35.0.1, NDK r27c, and Rust 1.100 with
`aarch64-linux-android`. Set ANDROID_HOME, ANDROID_NDK_HOME and
THREERT_JSC_LIB_DIR. Follow [the pinned JSC build](../JSC.md) first.
From the repository root:

```sh
cd android/openxr
curl -fLsS https://repo.maven.apache.org/maven2/org/khronos/openxr/openxr_loader_for_android/1.1.36/openxr_loader_for_android-1.1.36.aar -o /tmp/orbit-loader.aar
export OPENXR_LOADER_AAR=/tmp/orbit-loader.aar
echo "7bb8ef37f7fe138233998c64529e0808ee33f588986a6e54a9015abc40b44be7  $OPENXR_LOADER_AAR" | shasum -a 256 -c -
mkdir -p out
rustc --edition 2024 --test src/hand.rs -o out/hand-test && out/hand-test
node examples/orbit-breaker/test.mjs
bash build.sh
adb -d install -r out/OrbitNative.apk
adb -d shell am start -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -n dev.threert.orbitxr/.Orbit
adb -d logcat -s ThreeRT-XR OrbitNative OpenXR-Loader AndroidRuntime
```

The debug keystore is local and untracked. The JS test exercises real Three.js
camera matrices with a recording renderer. A successful native smoke test
requires the on-device log to reach `Submitted stereo frame`, a visibly
correct image in both eyes, head movement and firing. Installation or a
successful xrCreateInstance alone does not prove that a frame was submitted.
Use for local development. Before binary distribution follow the upstream
[JSC licensing and relinking checklist](../JSC.md) and include the loader,
Three.js, Rust and NDK notices.

## Sound

The example uses a 48 kHz stereo AAudio callback while OpenXR is focused.
The example synthesizes short effects at stream startup. The game sends event
bits for trigger fire, head-aim fire, hit confirmation, pulse, shield damage,
recharge and defeat. Losing XR focus closes the stream. Audio initialization
failure is nonfatal and reported in the OrbitNative log. For the offline
mixer test run `rustc --edition 2024 --test examples/orbit-breaker/audio.rs -o out/audio-test && out/audio-test`
after building.

## Sharing a broad phase between eyes

A guest with its own culling can use the optional helper in
`android/openxr/xr-frustum.mjs`. Create the updater once, then call it
after both eye cameras have current projection inverses and world matrices.

```js
import { createStereoFrustum } from './xr-frustum.mjs';
const updateStereo = createStereoFrustum();

function visible(left, right, worldBounds) {
  const frustum = updateStereo(left, right);
  return worldBounds.filter(sphere => frustum.intersectsSphere(sphere));
}
```

The updater returns a reused conservative frustum for finite WebGPU
projections in metres. A shared list can include objects visible to just
one eye. Keep distinct projection matrices for drawing. A shared cone or
occlusion test can reject an object only if it is hidden from both eyes.
Do not use either eye's depth buffer as the visibility mask for its peer.
This helper does not enable Vulkan multiview or patch the renderer.

Run `node android/openxr/xr-frustum.test.mjs` to check asymmetric,
canted eye projections under head rotation.

## Experimental two-view WebGPU passes

On supporting adapters the Android XR host requests wgpu MULTIVIEW.
Other hosts can opt in with the same GpuOptions extra feature. Check
`device.features.has('threert-stereo')` before using this ThreeRT extension.
Otherwise draw each eye separately.

Use `threertStereo: true` on **both** the render pipeline and the render
pass. The resulting view mask is 3. Attach two-layer 2d-array views for
color and, if used, depth. In WGSL select per-eye uniforms with
`@builtin(view_index) view: u32`. See [stereo-smoke.mjs](stereo-smoke.mjs)
for a two-layer draw and readback check. Run it during initialization,
while the host continues to pump WebGPU callbacks.

The host still expects a double-width projection image. A guest can
render both layers offscreen and composite them into the respective
halves of the canvas. The layers need distinct view-projection matrices
and independent depth. Existing Three.js scenes keep their current render
path. This is a low-level rendering option for custom guests. Stereo
passes bypass the single-view bundle cache. Do not execute single-view
render bundles in them. Compare CPU and GPU timings on the target device
before selecting a path.

## Vulkan pipeline cache

Orbit sets THREERT_PIPELINE_CACHE to an app-private subdirectory of
getCacheDir() before WebGPU initializes. A host-provided value takes
precedence. The setting applies to the process. The backend skips unsupported
adapters and handles missing, stale or corrupt cache data. No storage
permission is needed. Android can evict the file.

The host saves a dirty cache after ending the session, outside frame
submission. A guest that renders offline before entering XR can also call
`gpu.save_pipeline_cache()` after warmup, before starting the session.
A force-stop can skip the normal stop callback. Compare first and subsequent
starts on the same driver and shader set. Cached pipelines reduce repeat
compilation but do not eliminate first-use compilation of new variants.
