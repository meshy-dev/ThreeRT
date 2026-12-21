# Hybrid ray tracing for three.js WebGPURenderer

[中文可行性分析与实测](../docs/HYBRID-FEASIBILITY.zh-CN.md) · [JS 传输、光追成本与参考代码](../docs/HYBRID-COSTS.zh-CN.md) · [Shared GPU services](../gpu/README.md) · [Sample](sample/hybrid.ts)

![Solar orrery, neon circuit, porcelain gallery and Kaleido. Shadow maps on the left and matched hybrid lighting on the right.](../docs/images/hybrid-comparison.jpg)

Three.js r187 draws the main image, evaluates TSL and runs post-processing. A native compute pass uses hardware ray queries to supply shadows, ambient occlusion, indirect diffuse light and reflections. The path tracer and the hybrid host share wgpu 31, triangle acceleration structures, several shading functions and reconstruction providers. Hybrid keeps the three.js render loop.

[Nightline 04](sample/nightline.ts) uses a standard Three.js render pipeline, two output textures, bloom, shadow nodes and material-local lights. See the [r187 API guide and measurements](../docs/HYBRID-API.zh-CN.md) for the native conversion and test cases.

## Run the examples

Use Node 24, a Rust compiler that supports this workspace and a current GPU driver. The measured desktop target is Windows x64, MSVC Build Tools with Desktop development with C++, and Vulkan. On Linux the sample uses X11 and the JavaScriptCore GTK development package. On macOS it uses the system JavaScriptCore. See the [validation matrix](../docs/HYBRID-FEASIBILITY.zh-CN.md) for actual platform coverage.

```sh
npm ci
npm run build:hybrid
./out/hybrid/threert-hybrid
```

On Windows, open `out\hybrid\threert-hybrid.exe`. The [development host](../tools/windows-jsc.ts) downloads the WebKit revision pinned by playwright-core into `out/windows` once, builds an import library with `dumpbin` and `lib`, then copies JavaScriptCore and ICU DLLs alongside the executable. Set `THREERT_JSC_DIR` to a compatible directory with those DLLs to reuse an existing build. Keep the JS bundles, assets and libraries with the executable. The x64 host and JavaScriptCore also import the Microsoft C++ runtime. Install the [Visual C++ Redistributable for x64](https://learn.microsoft.com/en-us/cpp/windows/latest-supported-vc-redist) if Windows reports a missing MSVCP140 or VCRUNTIME140 library. Review runtime servicing and redistribution requirements before shipping an application.

The default window opens the circuit at 1280 × 800. To open the orrery, run `./out/hybrid/threert-hybrid --scene orrery --size 1920x1080 --balanced`. The startup line includes `hardware ray queries: true` when the native extension is enabled. Set `THREERT_HWRT=0` to test fallback to the ordinary three.js draw. The window title identifies the active mode. The bundled demos support resizing.

To test a specific desktop device, set `WGPU_ADAPTER_NAME` to part of its name and optionally set `WGPU_BACKEND` to `vulkan` or `dx12` on Windows. An explicit device stays selected even if it lacks ray queries. Check the startup line for the actual adapter and feature status. Clear both variables to restore automatic selection. The hybrid desktop application asks wgpu to use smaller memory blocks for its persistent HDR and history textures.

| Keys | Action |
| --- | --- |
| 1, 2, 3, 4, 5 | Neon circuit, porcelain gallery, Kaleido, original TSL studio, solar orrery |
| A / D or ← / →, W or ↑ | Steer and boost on the circuit, orbit and zoom in the orrery |
| P | Freeze the simulation for a matched comparison |
| Space | Switch between tracing and the selected raster baseline |
| M | Select and display either plain raster or three.js shadow maps |
| Q | Switch ray grid width and height between full and half |
| F8 | Cycle hardware, screen-first and hit-reuse reflections |
| F9 | Cycle fixed, adaptive and Sobol sampling independently of the reflection path |
| F | Switch the studio floor and camera |
| Esc | Close the window |

The [studio](sample/studio.ts) shares the original WebGPU knot, TSL materials and four-frame reference pose. The [gallery](sample/demos/gallery.ts) loads the repository’s [CC0 Horse Statue 01 by Rico Cilliers](../showcase/museum/CREDITS.md) with GLTFLoader, its maps and its original morph. [Kaleido](sample/demos/kaleido.ts) reuses the [game timeline](../games/kaleido/sim.ts) for 288 orbs. The [circuit](sample/demos/circuit.ts) keeps the rails and lights instanced. Add `--merged` to test merging rigid groups by material with the same geometry. The [orrery](sample/demos/orrery.ts) uses a procedural sun, orbiting planets, glass, animated rings and a reflective floor. Camera, exposure and bloom are held fixed between comparison methods.

### Animated geometry and surface coverage

[Astral Tide](sample/astral-tide.ts) is a standalone three.js application. The whale uses a traveling vertex wave and wireframe, the shoal uses per-instance attributes and independent material groups, and the glints use a fragment cutout and RGB blending. Use `1`–`3` to change views, arrow keys to orbit, Space to pulse, `P` to pause and `R` to reset. See the [r187 measurements and limits](../docs/HYBRID-PATHS.zh-CN.md).

```sh
node cli/threert.ts build webgpu/sample/astral-tide.ts --renderer hybrid --out out/astral --quality balanced --render-scale 1 --effects world --ray-sampling sobol --reflection-samples 4 --denoiser temporal
```

## Package an existing source entry

```sh
node cli/threert.ts build --renderer hybrid --entry webgpu/sample/circuit-app.ts --quality balanced --out out/hybrid-app
./out/hybrid-app/threert-hybrid --window --size 1920x1080
```

The [browser-style example](sample/circuit-app.ts) imports `WebGPURenderer` from `three/webgpu`, appends the default canvas, awaits initialization, listens for keyboard and resize events, and runs `setAnimationLoop`. Its source has no ThreeRT calls. A project with a `threert.json` manifest can provide `entry` and `assets` there. Explicit paths are also supported.

```sh
node cli/threert.ts build desktop --renderer hybrid --project ../my-game --entry src/main.ts --assets assets --quality balanced
```

Entry and asset paths are relative to the project. The CLI defaults to `.threert/desktop` under the project, with a separate `desktop-vendor` directory for opted-in SDKs. An explicit `--out` is relative to the shell's current directory. A JS-only build refreshes the bundles for a previously built host. The alternate command `npm run build:hybrid -- --entry webgpu/sample/circuit-app.ts` uses `out/hybrid-app`.

The desktop build uses `--bundler auto`. A project declaring Vite as a dependency or dev dependency and providing a Vite config or a `vite build` script runs its own installed Vite in production mode. Use this with trusted projects only. The config and plugins execute as local code. Choose `--bundler esbuild` to skip them, or `--bundler vite` to force Vite. An explicit `--project` or ThreeRT manifest sets the project root. For a standalone entry, detection stops at the closest package.

Vite resolves aliases, globs and imported assets before the native linker substitutes Three.js. The build packs the project's public directory, generated assets and imported CSS, using a temporary output directory. Vite's `index.html` supplies initial markup unless you pass `--html`. Only the selected source entry runs. The desktop host requires a single JS chunk, and browser plugins that depend on a server or a worker may need adaptation.

- The [bundler](../tools/hybrid-entry.ts) substitutes the [WebGPURenderer export](entry/renderer.ts) and shares the pinned three.js modules with the pass. It recognizes scene draws to a single native canvas and the scene behind a supported presentation pass. Omit the canvas, use `document.querySelector("canvas")`, or pass a fresh `document.createElement("canvas")` before it acquires another context. Existing event listeners stay on that element. Separate scratch canvases can hold 2D or offscreen WebGPU contexts. Nested draws and auxiliary targets remain under three.js control.
- The entry adapter and `enableHybridRayTracing` follow a unique current color `pass(scene, camera)` or its `getTextureNode("output")` inside a presented `RenderPipeline`. For an earlier full-size scene draw, detection takes one successful presentation. The next draw must use the same target, scene and camera. Full-size post-processing quads can carry the color through depthless targets. A `QuadMesh` can use `fragmentNode`, `outputNode`, `colorNode` or a basic material's `map`. A named MRT beauty attachment can occupy any slot. Straight-alpha `mix(bg, fg, fg.a)` and premultiplied `fg + bg * (1 - fg.a)` identify the background when the same foreground sample supplies its own alpha. Independent masks and additive blends with multiple candidates remain ambiguous. Previous-frame reads and depth alone do not select a view.
- To opt into the first draw or disambiguate sources, set `target.texture.userData.threeRTMainView = true`. Set it to `false` to keep a target on raster. For a second overlay draw into the same target, set the hint to `false` before the overlay, keep the depth attachment and disable automatic clearing. Use an ordinary colour pass without reconstruction when later draws need its original scene depth. With the same attachment formats, two cameras that see different light sets can evict each other's render objects in Three.js r187. ThreeRT gives the tagged main view its own draw ID for both hybrid lighting and raster fallback. It preserves any custom render hook. In a browser a mirror pass can supply its own stable ID via `renderer.setRenderObjectFunction` and the last argument of `renderer.renderObject`. Restore the previous hook after the draw.
- Source assets can be inlined by importing a GLB as bytes or a PNG, JPEG or WebP as a data URL. `--assets` packs a dedicated project directory as opaque SHA-256 files. The host resolves local relative URLs, `new URL(path, import.meta.url)` in source modules, data URLs and blobs. The [loader fixture](sample/loader-test.ts) exercises a glTF file, texture maps, controls and resizing. Decoders, external services, workers and remote URLs need application-specific support.
- Application shortcuts are **F6** for tracing, **F7** for ray resolution, **F8** for reflections, **F9** for sampling and **Esc** to release a locked pointer or exit when unlocked. The host forwards other keys, mouse pointers, wheel events and viewport changes. Handle `resize` and update your camera and renderer as on the web. OrbitControls works with the window canvas.
- A project can render once, on demand, or in a continuous animation loop. The native host counts completed canvas frames, so multiple draws inside a single callback count once. A packaged application's headless screenshot captures the first completed image by default. Use `--frames N` for a later frame or `--sequence existing-directory --frames N` to save each one. Supply a target count the application will actually draw.
- Multiple presentation canvases, WebGL-only code, arbitrary downloaded bundles, network services, persistent saves, gamepads and audio are outside this desktop adapter. Custom composers and multiple views may require explicit integration.

### Desktop DOM overlay

[Knot studio](sample/dom-controls.ts) uses a [page](sample/dom-controls.html) with a select, a slider and two buttons. Change the finish, adjust the speed, pause, or drag on the canvas. Choose **Lock pointer** to turn the knot without holding a button or hitting the screen edge. Click or press **Esc** to release it.

```sh
node cli/threert.ts build webgpu/sample/dom-controls.ts --renderer hybrid --html webgpu/sample/dom-controls.html --quality balanced --out out/knot
./out/knot/threert-hybrid --window --size 960x600@2
```

On Windows run `out\knot\threert-hybrid.exe`. Keep `runtime.js`, `sample.js`, `hud.js`, any `_assets` directory and the Windows DLLs together. Windows needs the WebView2 Runtime for windows with a DOM overlay. macOS uses system WebKit. A canvas-only application can run without opening a WebView.

- Create elements from your entry with `document.createElement`, or supply an initial document with `--html path/to/page.html`. The path is relative to `--project`. The JS or TS entry supplies the application logic. Script tags in the page and HTML event attributes are inert. Register listeners in the entry.
- Import CSS in the entry to bundle it and inline supported images and fonts. For a linked stylesheet or relative image, include the file in a dedicated `--assets` folder and reference it relative to the HTML page. Without a page, document-relative paths start at the project root. The view can load packaged images, stylesheets, fonts and embedded images. It blocks external navigation, scripts, frames and network resources.
- The scene occupies the full native window. Use a full-window canvas and position controls above it with CSS. The view keeps the page background and presentation canvas transparent. A small auxiliary 2D canvas can display a meter or map. Use `pointer-events: none` on decorations that should pass presses through to the scene.
- The entry runs once in JavaScriptCore. The [shared document](../runtime/dom/document.ts) sends markup and incremental changes to the [presentation view](sample/src/window/hud.rs). WebGPU draws directly to the native surface. The system view handles CSS layout, hit testing, text editing and controls. It sends measured rectangles, font widths, pointer, wheel, keyboard, focus, IME composition, input and change events back. Layout arrives asynchronously. Use `ResizeObserver` when a control's exact dimensions matter. The guest's synchronous style and layout APIs are approximations until measurements arrive.
- Interactive builds on macOS and Windows display the overlay. Headless captures (`--shot`, `--sequence`), material reports and `--window-bench` operate on the GPU image alone. Linux currently has no system overlay. The entry can still access its in-memory document.

Run `npm run check:hybrid:dom -- --out out/knot` from an interactive desktop to exercise real system views at 1×, 1.25× and 2×. The test uses a separate fixture under the output directory and closes each test window automatically. On Windows, keep the test window visible. The check samples three pixels in its client area to verify an opaque control, a translucent control over the scene and the unobstructed GPU surface in the same frame. A WebView2 child requires the owner to paint behind it, so the Windows host disables `WS_CLIPCHILDREN` for application entries.

### Pointer lock

In a foreground application window, request pointer lock from a click or key handler. This works with a bare canvas and with the macOS and Windows overlays. The host hides the cursor and delivers relative device motion to the locked element. Its `pointermove` and `mousemove` events bubble to the document with fixed client coordinates. Read `movementX` and `movementY` from one of those events. Three.js `PointerLockControls` can use the same canvas.

```js
const canvas = renderer.domElement;
canvas.addEventListener("click", async () => {
  if (!document.pointerLockElement) {
    try { await canvas.requestPointerLock(); }
    catch (error) { console.warn(error.message); }
  }
});
document.addEventListener("mousemove", event => {
  if (document.pointerLockElement === canvas) camera.rotation.y -= event.movementX * 0.002;
});
```

Listen for `pointerlockchange` to show or hide a menu. `document.exitPointerLock()`, **Esc**, focus loss and removal of the locked element release the cursor. A refused request rejects the promise and fires `pointerlockerror`. Headless builds and hidden window tests cannot grab the system cursor. For ordinary dragging with a visible cursor, use `setPointerCapture(event.pointerId)`.

### Verify a game build

```sh
npm run check:hybrid -- --app out/hybrid-app --window
npm run check:hybrid -- --app out/hybrid-app --require-rt --frames 8 --size 1280x720
```

This runs the built application directly. It writes automatic, raster and forced fallback PNGs and a JSON report to the application's `validation` folder (override with `--out dir`). The first command also checks that the app can present a frame in a hidden native window. The second requires an active traced view. Timing, randomness and application state can differ across launches, so the checker does not assume matching pixels. Use deterministic inputs when comparing results.

Inspect `stats.rasterReason` to distinguish a disabled effect, missing device support, an incompatible view or a scene without eligible geometry. Check `skippedMeshes` and `skippedTextures` for scene coverage. The separate `reconstructionFallback` field describes changes to image reconstruction.

### Inspecting a game

```sh
node cli/threert.ts build webgpu/sample/material-lab.ts --renderer hybrid --quality balanced --reflection-samples 4 --ray-sampling sobol --out out/orbit --analyze-frame 24
```

[Orbit 07](sample/material-lab.ts) is a standalone WebGPURenderer entry. Look at the stencil panels, lettering and lacquer in the floor. Space pauses, the arrow keys orbit and C swaps the light colors. See the [material guide in Chinese](../docs/HYBRID-MATERIALS.zh-CN.md).

`--analyze` runs the staged application and inspects frame 1. `--analyze-frame N` warms up the preceding frames and inspects frame N instead. Use `--analyze-frames N` to track frames 1 through N. The timeline lists each main view's findings by object, group, material and state with the first and last occurrences and a count of frames. The coverage preview always shows the selected final frame. Disable these options for benchmarks. Find `compatibility.html` (offline, searchable by object, material and reason), `compatibility.json` and `coverage.png` next to the executable. Coverage counts draws per main view including eligible off-screen objects. In the pass API call `pass.setDiagnostics("report")` before drawing and read `pass.diagnostics` afterwards. Use `"coverage"` to display the colors, then `"off"` to stop collecting. Coverage replaces the surface color for inspection and can pass through postprocessing. Green means no known omission was detected, yellow partial, orange raster only, red needs inspection, blue separately composited.

Native WebGPU records explicit render bundles at `finish()` and reuses their GPU handles. Ordinary raster and hybrid passes can also reuse a complete sequence of at least 32 direct draws when the commands and attachment layout repeat exactly. Viewport and scissor setup may precede the draws. Changes to ordering, bindings, offsets or formats take the ordinary path. Buffer writes still execute in queue order. Each replay context retains up to 16 sequences and 1 MiB of command words. This limit excludes driver memory. Set `THREERT_WEBGPU_BUNDLES=off` before launch to disable automatic recording while keeping explicit bundles. The native counters `cachedDraws` and `bundleDraws` distinguish automatic reuse and explicit bundle draws.

For a persistent Vulkan pipeline cache across desktop launches, set `THREERT_PIPELINE_CACHE` to an application cache directory. This cache is local to the adapter and driver. A rebuild after a native shader library change needs a matching executable. `rasterReason: "native-library"` means to rebuild without `--js-only`.

### Materials at ray hits

The camera keeps the Three.js material. Ray hits can use diffuse color, emission, roughness, metalness, normal and bump maps, local cube probes with explicit LOD and the [physical hit model](../packages/three/src/hybrid-physical.ts). The latter includes a separate clearcoat normal, specular color and intensity, sheen, anisotropy, iridescence, rough diffuse and retroreflection, AO, baked light, absorption, thickness, transmission and dispersion. Thin-film color, height slopes and three-band dispersion approximate their camera counterparts. The tangent frame follows the first applicable normal, bump, coat normal or anisotropy map. Layers with different tangent frames share that basis. Supported lit TSL outputs share a single node flow. If a slot needs screen coordinates, a framebuffer, derivatives or another missing input, the compiler retries slots separately and retains the usable ones. `partialMaterials` includes materials with dropped slots, incomplete lighting lists or missing model inputs. `fallbackMaterials` includes unsupported lighting models and failed surface programs. Inspect individual draws for texture details and other approximations. Neither counter measures pixels.

[Material Studio](sample/material-studio.ts) exercises the [secondary lighting models](../packages/three/src/hybrid-models.ts). Use `1`–`4` to focus on a sculpture, `R` to point the camera down at its reflection, `L` to change finishes and Space to pause. Use `0` for the gallery and `5` for a tour. The report's optional `hitModel` names the shading model on secondary surfaces. Ordinary and node materials share the Phong specular, Toon gradient and view-dependent MatCap inputs. The SSS model adds the six r187 thickness inputs to physical shading when `thicknessColorNode` is active. This approximates thin backlit surfaces. The default Toon edge lacks screen derivatives, and classic Phong and Lambert environment blending is incomplete. Custom lighting methods can trigger a `material-model` warning.

A scalar material follows `drawRange`. A material array follows the intersection of each visible group with that range. The hit's geometry index selects a material within one instance. Standard `alphaTest` uses opacity, texture alpha, the r187 WebGPURenderer alpha-map channel and vertex alpha at candidate hits for direct shadows, AO, diffuse and specular paths. A compilable `maskNode`, `alphaTestNode`, `colorNode` or `opacityNode` can also control the intersection. Alpha hashing, wireframe and alpha-to-coverage use approximate ray footprints. A supported TSL `Discard` rejects the candidate. A fragment-only WGSL include can invalidate its dependent slot. The report identifies these cases. A final `outputNode` expression using `output` can run after hit lighting. Normal and Shadow materials have view-dependent and shadow-visibility responses respectively.

Opt in on a mesh or material with `userData.threeRTDecal = true` for markings, or supply `{ depth: 0.02, minNormalDot: 0.5, order: 1 }`. Each projected layer must be within `depth` world units of the hit along the receiver normal. Defaults use the object's `renderOrder`. Up to four normal-blended layers contribute to secondary surface shading. A decal casts no independent shadow. Set `userData.threeRTComposite = true` for objects drawn as independent effects. Both tags are application choices.

`sampledTextures` includes eligible 2D images and cube views. Up to 8 `cubeTextures` bind static cubes or live CubeCamera targets with their mip levels. Up to 12 2D bindings are available within the remaining device budget, after reserving inputs for depth, normals and history. For overflow, the last 2D binding becomes an array with up to 1,024 layers, subject to the device limit. The first images in scene traversal order stay at full resolution. A GPU render pass filters the rest into linear RGBA16F layers within a 128 MiB texel budget. Allocations of up to 256 layers retain 256 × 256 texels per layer. Larger arrays reduce the side length to a multiple of eight, down to 128 × 128 for 1,024 layers. Fine lettering and high-frequency normals can lose detail. UV transforms and wrapping remain per texture.

`packedTextures` counts slots in that array. `textureCopies` counts actual layer draws in the current frame. Image replacement, version changes and capacity growth can trigger copies. Moving objects and editing texture transforms do not invalidate pixels. For changed pixel data, set `texture.needsUpdate = true` as usual. Video, 2D render targets, depth, integer and non-filterable textures are outside this path.

The [TSL compiler](../packages/three/src/tsl.ts) stores 32 parameter floats and 8 textures inline. Hybrid mesh surfaces can extend that layout on demand to 1,024 vec4 slots and 16 texture references within device limits. It can read `uniformArray` elements, `instanceIndex`, `frontFacing`, `userData`, per-object uniforms, explicit texels, texture dimensions and CPU-readable `attribute` or `bufferAttribute` data. Named UVs and texture channels 0 through 3 are supported. Each extra input uses one vec4 per source vertex or instance plus shared index and layout data. Update attributes with `needsUpdate` or use `DynamicDrawUsage`. A program can read normalized and interleaved data. A regular mesh using `InstancedBufferGeometry` respects its instance count, including zero.

Secondary mesh surfaces can read up to four read-only WebGPU storage buffers per program. Use `storage(attribute, type, count).toReadOnly().element(index)` with a 32-bit scalar or vector. Compute writes queued before rendering stay on the GPU. A completed filterable 2D color target can supply an atlas. The active output, framebuffer feedback and depth reads remain restricted. Overflow layers backed by GPU writes need a fresh GPU copy. Total storage use across the scene is subject to device limits.

Pure expressions over positions, UVs and vertex attributes can estimate derivatives on the local surface plane. Diagnostics record the approximation. An independently computed RGB value can use this estimate on a cutout when the opacity program uses no such approximation. A ray has no matching group of neighboring raster fragments to evaluate arbitrary derivatives. The normal prepass suppresses ordinary application render callbacks. Update transforms and parameters before rendering to make them available during the same frame's ray tracing work.

A local medium uses an ordinary object in the scene. Its transform places a unit sphere or a box with half-extents of one. Set `field.userData.threeRTVolume = { shape: "sphere", density: 0.1, color: 0xaadfff, intensity: 0.5 }`. With secondary rays enabled, the camera integrates to participating mesh surfaces and rays integrate along their actual segments. Three.js still applies its built-in scene fog to the camera. Reflections can also use `Fog` or `FogExp2`. Up to eight active fields are integrated in ray order. Homogeneous fields use a closed form in each span. Overlapping sampled fields share the finest requested spacing, bounded to 64 samples per span. Read `volumes` and `skippedVolumes`. The model omits multiple scattering, noise fields, empty sky composition and arbitrary volume shaders.

### Dynamic lighting across views

The native entry renderer and the ThreeRT project client expose `renderer.rayTracingEnabled` for the current switch setting before drawing. A project can use it to budget a conventional shadow map while tracing is off. It does not guarantee hardware support. Read `renderer.getHybridStats()?.active` and `rasterReason` after rendering to inspect actual coverage. Both wrappers also expose `createExposureMeter`, `createMotionResolve`, `setIndirectDiffuseVisible` and `setIndirectSpecularVisible`. Feature-test these optional methods for older clients and standard Three.js.

Use the same profile to exercise the native renderer on any Three scene.

```sh
node tools/build.ts --renderer hybrid --entry scene.ts --effects world --quality balanced \
  --shadow-lights 11 --bounces 2 --diffuse-bounces 2 --ray-sampling sobol --denoiser temporal --out out/test
node tools/check-hybrid-relight.ts out/test/threert-hybrid
```

Pass the executable with its `.exe` extension on Windows. The check builds separate JavaScript entries and writes its captures into a fresh directory under `out/relight`. It runs a divided room twice with opposite light traversal orders, verifies a red diffuse return, closes and opens a shutter, turns the camera and changes roughness. A second scene moves a spotlight offscreen and checks the two sides of a shutter in fog. A third puts two emissive colors behind the camera and checks their reflections on clear and rough glass. It also moves an occluder through each ray segment, removes the backdrop and toggles the feature. All three entries construct ordinary Three.js objects and need no external assets.

The room also runs with surface probes on and off. In `turn.png`, compare the first frame after returning without reuse (left), with reuse (centre), and after settling (right). The second row repeats the turn after switching the light off while the wall was out of view. The check compares each variant against its own settled frame and verifies that old illumination disappears. This measures temporal convergence.

For an independent transport check, build the path host once and append `--path`.

```sh
node tools/build.ts --renderer path
node tools/check-hybrid-relight.ts out/test/threert-hybrid --path
```

The default path host is the release build of `threert-path-sample` or its Windows copy in `out/path`. Set `THREERT_PATH_HOST` to override the executable and `THREERT_REFERENCE_SPP` to change the default of 512 samples per pixel. Each reference uses four segments, no denoising and a fresh process. Both renderers construct the same room and camera with AgX at exposure 1.19. In `room.png`, Hybrid is on the left and the reference on the right. The rows show the lamp off, on, and on behind a closed shutter. The check allows a 25% relative difference in the red channel change on the shadowed part of the white wall, both when switching on and when closing the shutter. This is a regression check for one indirect path in display space. Inspect the floor, balls, edges and noise separately.

**Lights and transport.** When eligible lights exceed the budget, the primary shadow selector tests finite point or spot influence volumes against the camera frustum, scores contribution and gives previous lights a small preference to reduce churn. A lamp outside the frame can light a visible receiver. The remaining analytic sources still participate in camera shading and supported secondary illumination. Shadow layers cost memory and work per selected light. This bounded selector is intended for local sets. Large worlds still need spatial light lists for secondary hits.

**Bright indirect light.** With explicit diffuse bounces and the native temporal denoiser, a bright path can retain energy supported by other samples on the receiver. The spatial resolve limits the strongest weighted diffuse sample against the remaining footprint, counting each unique ray cell once even at the image border. Individual rays keep a high safety ceiling. The current frame's estimate borrows four taps from the temporal filter after checking the surface ID, normals, both tangent planes and contrast. These taps never spread old frames back onto the surface. The primary material and specular lobe stay independent. Strong isolated peaks are still biased low.

The fourth fixture, `relight-furnace.ts`, isolates a matte surface under a uniform sky. It increases sky intensity twelvefold and applies the reciprocal exposure to this test only. The centre and top left of both images should match. A third capture disables the diffuse term to check that the sky actually reached the plane through the tracer. The divided room and path comparison always keep the same fixed exposure.

**Surface probes.** An explicit `diffuseBounces` value traces the sky on misses with a supported environment. In the temporal denoiser, two or more diffuse segments enable `irradianceProbes` by default. Set that option to false to compare. When the shared `radianceCache` is active it takes precedence over surface probes, so a receiver never accumulates both estimates. The device caches recently observed incident diffuse light in 65,536 hashed world-space surface slots. A slot and its temporary ownership word cost 36 bytes, totalling 2.25 MiB per active view. A lookup validates surface identity, normals, both tangent planes and age. Only short histories borrow locally clamped irradiance. Unmodified ray estimates feed later frames. Gloss, primary shadows and albedo stay separate. The cache can reuse visible surfaces for up to 36 frames during turns. It has no independent coverage of unseen surfaces. Hardware queries still evaluate offscreen geometry and light.

**History.** A finite light switch or motion records its old and new bounds. Affected receivers shorten or discard screen history and associated probes expire. Rigid object bounds also contribute. Global lighting cuts, incompatible history and light-region overflow retain conservative fallback paths. A changed shadow roster can still reset the first three temporal channels. Inspect `historyFrames`, `localLightRegions`, `localMotionRegions`, `irradianceProbeBytes` and `tracedSky`. Use the renderer's `setIndirectDiffuseVisible(false)` and `setIndirectSpecularVisible(false)` to isolate indirect lobes without unloading the scene. Direct illumination, emissions and camera effects remain.

**Environment and materials.** Set `scene.userData.threeRTEnvironmentTint` to a linear `THREE.Color`. An optional `threeRTEnvironmentGradient` adds a horizon and a sun-facing lobe. It takes a linear `horizon` color, positive `falloff`, optional linear `forward` color, world-space `direction` vector and positive `exponent`. The camera background remains under the application's control. To match it, mix tint and horizon with `exp(-abs(d.y)*falloff)`, then add `forward*pow(max(dot(d,direction),0),exponent)` for normalized directions. Multiply the HDR sample by this result and use the same environment intensity. The [receiver guide](../packages/three/src/hybrid-receiver.ts) evaluates supported normal and bump maps, roughness and clearcoat inputs at the visible surface. Keep material graphs free of side effects because they can run in both the prepass and beauty pass. Inspect `reflectionGuide` and `reflectionGuideReason` in the render statistics.

**Local light in fog.** With a bounce pass and `THREE.FogExp2`, opt in with `scene.userData.threeRTFogScattering = { albedo: 0.65, anisotropy: 0.35 }`. Albedo is in [0, 1]. The phase mean cosine is in [-0.9, 0.9]. Use zero albedo for a live comparison. Local, finite shadow lights sample the view segment to the first opaque receiver. Six angular quadrature points per intersecting light use its power, range, cone, layer mask and shadow transmittance. A depth-aware resolve keeps the result separate from the surface BRDF. The method handles single scattering on primary surfaces, with no sky-only rays, secondary volume lighting or multiple scattering. It requires one additional RGBA16F storage texture at ray resolution. Inspect `fogScattering` for availability.

**Thin glass.** Set `material.userData.threeRTThinReflection = true` on a rigid, transparent `MeshStandardMaterial` with normal alpha blending. This option needs hardware reflections, an explicit diffuse bounce count, a reflection sample budget, and a non-joint denoiser. Inspect `getHybridStats().thinReflections` to check availability. Keep physical transmission, custom environment nodes and vertex deformation on their respective material paths.

The nearest eligible pane gets its own depth and geometric normal guide. This preserves the opaque receiver and its motion behind the window. The same hardware tracer evaluates a GGX lobe at the glass, including offscreen objects. A depth-gated spatial filter follows roughness. Three applies the material BRDF and opacity in its ordinary transparent pass. The technique supports the first visible sheet only. It retains the standard material environment at missing samples and on deeper layers. It does not refract the background, trace nested glass volumes or accumulate a separate pane history. Disable indirect specular to isolate the traced contribution.

The optional pass allocates a depth and RGBA16F guide at render resolution, an RGBA16F ray output and one ray-sized temporary when filtering. It needs two sampled bindings and one storage binding in the tracer. If that layout cannot fit, the original transparent draw remains available.

### Shadow nodes and lighting

The receiver hook `receivedShadowNode` runs as a per-light TSL callback in the camera graph. `receivedShadowPositionNode` supplies a world-space shadow origin. `castShadowPositionNode` changes the caster's local projection separately from its visible shape. `maskShadowNode` takes priority over `maskNode` on shadow rays. Enable `renderer.shadowMap.transmitted` for `castShadowNode` tint. Shadow alpha includes both the base map and the color node. Independent material groups can use different vertex and shadow projections. Implicit `materialReference` values in the shadow override resolve against the source material through a scoped, per-renderer r187 adapter. Check the adapter again when upgrading Three.

The default budget of three lights applies to primary ray-traced shadows. Set `maxShadowLights` to raise it to eleven. Secondary hits also receive non-shadow lights and additional supported scene lights. The common case uses the shadow-light uniforms, ambient sum and one hemisphere. Longer lists share storage with per-material lighting. Rectangular lights use projected solid angle on secondary hits. The camera retains Three's own lighting model. Direct work per hit scales with the light count.

On secondary hits, `lights([...])` accepts directional, point, spot, hemisphere and ambient lights, including an empty selection. `backdropNode` and `backdropAlphaNode` mix the diffuse contribution. Custom lighting functions, projected maps, per-receiver shadow callbacks on secondary surfaces and camera-only nodes have limits. Use the coverage report and a paired capture to review them.

### Program sharing and startup

`materialPrograms` counts active secondary TSL functions. `programmedMaterials` counts the records that use them. The same generated shader can be shared by several colors, materials or objects. Uniforms, textures and input sources stay separate. Use `uniform` for parameters that change, `material.needsUpdate = true` after replacing the graph, and `materialUploadBytes` to check changed buffer ranges. The pass can reuse its previous function switch for reorders and subsets. A new shader, resource layout or rendering context can still require compilation.

For a view with indirect lighting, the default splits ray queries when a custom program tests candidate coverage and another surface program is used only for shading. This can reduce driver compile time for a complex material graph. Ordinary alpha maps or additional instances alone do not trigger the split. The library option `splitVisibility` separates the two phases when indirect lighting is enabled (`true`) or keeps the combined entry (`false`).

The two phases share the scene, bind group and per-pixel sample decisions. Shadows and ambient occlusion run first, then diffuse and specular rays. The pass waits for the complete set of pipelines before switching from raster and runs the existing resolve and history steps once. `stats.visibilityPasses` reports 0 for a raster frame, 1 for combined or visibility-only tracing and 2 for split tracing. Compare startup and steady frames separately on your target GPU. The phase count remains two when the indirect phase uses multiple compute dispatches.

Use `await renderer.compileAsync(scene, camera)` before the first draw. For a `PassNode`, finish configuring its attachments and texture nodes first, then call `await scenePass.compileAsync(renderer)`. The original Three compile handles initialization, progress and its normal arguments. The same request also prepares the applicable RT compute pipelines. The native host queues validation of the visibility shader and creation of its compute pipelines on the page's compiler thread. Older hosts still prepare the module synchronously. Scene traversal, generation of shader text, later camera draw variants and acceleration structure builds can still cost main-thread time. `stats.pipelineSource` is `"compileAsync"` on a prepared first use, `"cache"` on reuse, `"render"` on synchronous creation and `null` when no RT pipeline ran. The pass keeps the current variant, up to three recent variants and one pending compile.

During an active `renderer.setAnimationLoop`, an interactive packaged entry waits for Three's `renderer.compileAsync` and schedules the extra ray pipeline on presentation. This avoids compiling transient material sets while a scene loads. Use `--prewarm` to wait for both during the loader's explicit compile. Compiles before the loop, headless captures, benchmarks and on-demand draws retain synchronous readiness.

When a new surface program is needed and the layout and global programs remain compatible, the active pipeline keeps tracing existing objects. Three still draws the new object in the camera view. Its ray instance, including every section sharing that instance, stays out of shadows, reflections and indirect lighting until the new pipeline is ready. This avoids treating an unknown cutout as a solid occluder. `stats.pendingMeshes` and `stats.pendingPrograms` report this temporary gap. The coverage report marks affected draws with `surface-compiling`. If a pending surface leaves the view, tracing continues with zero pending counts when the active pipeline still matches the features, bindings and all remaining surface and coverage programs. A returning cutout can reuse its case once compiled.

With no compatible pipeline, the whole view uses raster, reports `pipeline-compiling` and resets temporal history. A later frame adopts the completed variant. On failure the pass reports `pipeline-error` and logs the error. Retry with an explicit `compileAsync`. Library users can opt in to rendering while a pipeline compiles with `{ backgroundCompile: true }`. An explicit library pass compile always waits for readiness.

The first request starts immediately. Once a usable variant exists, the pass coalesces new variants that appear during loading. It submits the latest request after two unchanged main-view draw intervals or four intervals in total, whichever comes first. Driver compilation can take longer.

### Secondary hit scheduling

With hardware reflection queries, the indirect phase can separate the first ray intersection from material evaluation. The GPU counts committed hits by surface program, builds a compact index, shades adjacent hits from the same bucket and combines results in the original pixel and sample order. Only committed hits launch shading work. Subsequent crossings, transparent layers and bounces keep the inline shader. No hit list comes back to JavaScript.

- Leave `materialBinning` unset for automatic selection. Sorting adds work on simple materials. The default considers mixed coverage and shading switches with at least 16 textured programs and at least 96 static 2D sample sites, counting up to eight per program. This is a heuristic based on the resident switch. Repeated instances, texture IDs and individual texture sizes do not affect it. When tiling is necessary, automatic selection also requires capacity for at least 131072 rays per tile. This limits repeated scan and dispatch overhead. Explicit selection bypasses that heuristic.
- Set `materialBinning: true` to try sorting on smaller graphs or `false` to keep inline shading. Explicit `splitVisibility: false`, visibility-only views, reflection reuse, ray counters, the radiance cache, local media, dispersion and insufficient device limits or budget keep the inline shader. Sorting needs four extra storage bindings, a second bind group and a dynamic uniform offset.
- Check `stats.materialBinning` and `stats.materialBinningReason` for the selected strategy and any blocker. `stats.materialBinTiles` and `stats.materialBinBytes` report tiles and allocated buffer bytes used on this draw. In GPU profiles, include trace hits, hit offsets, group hits, shade hits and indirect light for every tile. Clears and copies can add time between these dispatches.

`materialBinBudgetMiB` limits scratch space per pass to 64 MiB by default. A smaller budget tiles the ray grid without reducing the sample ceilings, ray precision or output resolution. If even the minimum queue cannot fit, the pass shades inline. For a tile of P ray cells and S configured diffuse plus specular samples, reserve 32 bytes per hit record, 4 per sort index, 16 per sample for direction then radiance, and 16 per cell for the origin. The worst case is `P × (52 × S + 16)` bytes plus 112 bytes per allocated instance slot (rounded to the next power of two), 2064 bytes for header and histogram, 12 for indirect arguments and one aligned uniform record per tile. This covers the six active buffers. Acceleration structures, scene data, textures, render targets, driver allocation granularity and resources still in flight are separate.

The secondary shader omits unused standard map roles and shares the lookup when roughness and metalness always use the same texture slot. Changes to the set of roles can select a new variant. Texture IDs, transforms and uniform values remain runtime data. Direct secondary maps use shared sampler objects for magnification, minification and mip filtering. The bind group rounds its direct map capacity up to a power of two within the device budget. Unused slots reference an active map. The engine creates no additional images for those slots. Diffuse and specular samples use one path call site with separate budgets so the driver can avoid duplicating the entire material graph.

### Material prewarming

Add `--prewarm` to a desktop entry build or pass `{ prewarm:true }` to the hybrid API to prepare eligible node materials on the first real draw for each scene, camera and newly enabled layers. The renderer submits zero vertices in the actual view. `prewarmedDraws` counts these submissions for the hybrid main view. Auxiliary cameras have their own preparation through the entry adapter or `enableHybridRayTracing`. This can increase first-frame time and GPU memory. The default is off. Measure `firstUs` and the post-warmup frame series separately with `tools/profile-hybrid-cpu.ts`.

First-draw preparation skips custom draw callbacks, clipped subtrees, indirect, skinned, batched, instanced, displaced, transmissive and custom-position meshes. Node updates and texture uploads can still run. Set `userData.threeRTPrewarm = false` on a material, mesh or parent to exclude it.

With `prewarm`, the hybrid view also prepares one node graph at a time for eligible offscreen deformation buffers near the frustum. It uses the actual depth/normal and color contexts on separate frames. This includes single-material opaque meshes with supported `positionNode` or displacement, including eligible instanced meshes. It requires existing culling bounds and skips render hooks and grouped draws. It uses the r187 render-object cache without submitting extra geometry. A new buffer, graph or view can require new work.

`materialWarmupMs` sets the amortized budget per hybrid draw. It defaults to 2 with prewarming and 0 otherwise. An explicit positive value enables staging independently. Zero disables just these deformation builds. A graph builds synchronously and can exceed the budget. Later draws pay off the overrun before starting a new graph. Check `stats.prewarmedStages` and `stats.materialWarmupMs` for actual work. New objects, resource uploads, GPU pipeline creation and camera cuts can still cause stalls.

Try [Spectral Bloom](sample/spectral-bloom.ts) with `node cli/threert.ts build webgpu/sample/spectral-bloom.ts --renderer hybrid --out out/bloom --quality balanced --ray-sampling sobol --render-scale 1 --analyze-frames 120`. Run the executable with `--window --mode hybrid --size 1280x720`. Use 1–3 for wide, macro and mirror views, 4 for the tour, M for selected material layers, V for local media, arrow keys to orbit and Space to pause.

### Changing visibility

Triangle normals, UVs and vertex colors retain their storage ranges by geometry and attribute layout. Gather first reserves the active ranges, then assigns the final offsets to instance rows. A traversal reorder needs no triangle upload. Newly visible objects take available gaps before the table grows. The pass compacts the table when gaps exceed a third of its size or would otherwise force allocation or a storage limit fallback. A genuinely oversized live view still falls back. An edited attribute needs its usual Three.js version change or dynamic usage. The vertex buffer, index buffer and material are tracked separately.

Use `normalUploadBytes` for the normal table. The corner records for UVs and vertex colors count towards `materialUploadBytes` with the instance, property and texture transform tables. These counters measure buffer writes. A new buffer or compaction can still cause a larger write. Texture layer copies are tracked separately.

For example, [Tide Garden](sample/tide-garden.ts) combines animated water, grass, cloth, glass, smoke and a moving character. Press W to switch the wind and water motion, F to switch the particle proxies and G to toggle glass.

- [Vertex deformation](../packages/three/src/hybrid-deform.ts) evaluates a supported local `positionNode` or standard `displacementMap` on the GPU before building the ray scene. Both raster draws and ray queries share positions. Local displacement, skinning, morphs and instance placement can precede `positionNode`. Inputs include rest and current position, normals, UVs, vertex and instance attributes and indices, time, uniforms and up to eight filterable 2D images. Instances with individual deformations need a vertex stream per copy. Relative `setMorphAt` position and normal targets work with two or more instances and CPU-readable data. Keep bounds large enough for animation and mark attributes and images for update. Smooth normals follow the original geometry. On Vulkan, standard skinning, morphs and bounded `positionNode` programs can refit a BLAS with stable topology. The native host checks the generated vertex expression once per variant. The renderer checks input ranges on upload. Texture displacement, unbounded math and custom expressions combined with skinning or morphs retain full builds. The [motion pass](../docs/HYBRID-MOTION.zh-CN.md) tracks previous positions for supported deformations. `deformedVertices` and `deformationUploadBytes` track the work and the parameter writes.
- Secondary rays composite transparent geometry in distance order up to `maxTransparentLayers`. World effects can use custom RGB add, subtract or reverse subtract when each layer is affine in background color. The pass then looks for opaque surfaces. Decals and dielectric transmission have separate limits. Ordinary thin shadow casters attenuate each direct light with a color approximation. Supported TSL opacity and cutout nodes contribute to these shadows. Glass caustics and light transport through heterogeneous media remain outside this approximation.
- Build with `--effects world` or pass `{ effects: "world" }` to include supported depth-tested scene effects in secondary rays. The default `marked` uses `userData.threeRTEffect = true` for opt-in. Set it to `false` to exclude an effect. Object settings override material settings. `threeRTComposite` takes precedence. A native WebGPU point covers one physical pixel. For a larger ray proxy use `{ diameter: 0.025 }`, in world units.
- [Particle batches](../packages/three/src/hybrid-particles.ts) use one top-level instance per emitter. They can read floating-point storage attributes written by Three on the same device. Use `{ batch: true }` for a marked classic point cloud. Check `effectInstances`, `particleBatches`, `computedParticles`, `particleUploadBytes`, `volumes` and `volumeTextures`. The upload count covers the particle pass only. A moving batch still needs a bottom-level build. The camera draws the original objects.
- [Frostfire](sample/frostfire.ts) combines animated billboards, a flipbook, GPU simulation, soft particles, a dynamic line network, deformed ribbons and a volume. See the [integration notes and limits](../docs/HYBRID-VFX.zh-CN.md) for the supported r187 graphs. Run `node cli/threert.ts build webgpu/sample/frostfire.ts --renderer hybrid --effects world --quality balanced --reflection-mode hardware --reflection-samples 4 --ray-sampling sobol --out out/frostfire`. Press `0` for the tour, `1` to `5` for cameras, Space for a burst, `H` for heat distortion, `P` to pause and `R` to rewind.

For billboard effects, keep the opaque scene depth and composite transparent draws with depth testing before bloom. The camera can then see rain or steam behind a foreground object. A secondary ray needs its own representation to see those particles. Render display-space UI after tone mapping.

## Explicit pass API

When packaging your own runtime bundle, install the pass on a renderer instance. Keep the application's existing draw calls.

```ts
import { enableHybridRayTracing } from "@threert/three/hybrid";

await renderer.init();
const rt = enableHybridRayTracing(renderer, {
  quality: "balanced", shadows: true, ambientOcclusion: true,
  reflections: true, globalIllumination: true, denoiser: "temporal",
});
await renderer.compileAsync(scene, camera);
renderer.setAnimationLoop(() => renderer.render(scene, camera));
// rt.enabled = false bypasses the pass. rt.resetHistory() invalidates a cut.
// rt.dispose() restores the renderer's methods and releases the pass.
```

To select an offscreen view yourself, use `createHybridPass` and optionally call `await pass.compileAsync(scene, camera)` while that target is bound. Choose one integration per draw. An application that already calls the pass should use a normal bundle and the native executable's `--script app.js --window` options.

```ts
import { createHybridPass, rayTracingOptions } from "@threert/three/hybrid";

await renderer.init();
const pass = createHybridPass(renderer, rayTracingOptions({
  quality: "quality", upscaler: "fsr", renderScale: 0.75
}));
renderer.setAnimationLoop(() => {
  renderer.setRenderTarget(hdr);
  pass.render(scene, camera);
  renderer.setRenderTarget(null);
  post.render();
});
// Stop the loop, call pass.dispose(), then renderer.dispose().
```

Use `light.castShadow`, `mesh.castShadow` and `mesh.receiveShadow` as in three.js. `available` describes hardware support. The explicit pass also exposes `bounceAvailable`. Read `stats.active` after each draw. Copy `stats` if you need to retain it. It reports `instances`, `skippedMeshes`, `blasBuilds` (all BLAS commands), `blasRebuilds`, `blasQualityRebuilds` (a subset), `blasSampled` (meshes checked for distortion), `blasRefits`, `blasReused`, `instanceUpdates`, `tlasBuilt`, `tlasRefit`, position and material upload counts, texture fallbacks, render and ray dimensions, `historyFrames`, `upscaler`, `denoiser` and `reconstructionFallback`. Create a new pass to change options. The automatic adapter and the per-instance API leave nested rendering alone.

## Ray sampling

Sampling and the [reflection path](#reflection-paths) are independent. Use `--ray-sampling` and `--reflection-samples 0..64` at build time or launch. The latter sets the number of first-segment samples per ray cell. Zero disables reflections. A launch flag wins over the bundled default. F9 recreates the pass and resets its history.

| `raySampling` | What changes |
| --- | --- |
| `fixed` (default) | Original deterministic disk and specular sampling, including the original temporal rotation when enabled |
| `sobol` | The [shared Owen-scrambled sequence](../gpu/shaders/sequence.wgsl) jitters two dimensions of each stratified pattern. Shadow lights, AO, diffuse and specular have separate shifts. The sample counts stay fixed unless diffuse reuse is enabled. |
| `adaptive` | Use the Sobol pattern and classify each receiving ray cell before tracing. Shadow, AO, diffuse and specular counts can vary independently up to their configured ceilings. |

The [temporal filter](../packages/three/src/hybrid-temporal.ts) validates reprojected depth, normal and receiver identity. History loss restores the full counts for contributing lobes. Adaptive sampling skips reflections on fully rough standard materials with a known zero response. A roughness map, node-controlled roughness, custom fragment or clearcoat keeps the reflection path available. Broad, low-metalness lobes use fewer samples away from grazing angles when stable. In a warm frame, near-constant visibility can reduce shadow and AO work. An exponential estimate of relative diffuse and specular errors, motion and material properties guide the other two budgets. A sharp mirror can drop to one reflection. On smooth receivers the [virtual image](../gpu/shaders/reflection.wgsl) gives a second history coordinate, checked against the previous surface and ray distance. A clear miss on a mirror discards the old reflection. A moving reflected object can still disagree with this local approximation.

At low speed, diffuse light and rough reflections use a wider neighborhood to bound history. Adjacent pixels in a reduced ray grid share samples, so the bound follows the spatial resolve radius. Nearly black neighborhoods also check four outer taps for sparse light. An entirely dark neighborhood clears the old signal. The resolve stores roughness in the diffuse alpha channel for this calculation. Fast motion and smooth reflections keep tight bounds. These taps only limit the old value in the existing accumulation pass. They add no extra dispatch or spatial averaging.

Feedback uses the existing velocity and diffuse history alpha channels. The reprojection dispatch runs before tracing. No per-pixel data goes back to JS in production. `stats.raySampling` is the effective mode, or `null` for a raster draw. Adaptive requests use `sobol` when the built-in lighting accumulation is off, including spatial filtering, OIDN and joint reconstruction such as active DLSS Ray Reconstruction. With no time accumulation or motion history, a still view keeps a stable pattern. Separate super-resolution can run after the built-in filter. Call `resetHistory()` on explicit cuts.

### Sampling and history ownership

- [Window settings](entry/lighting.ts) resolve launch and build preferences once, before input handling. Scene content never selects a preset.
- [Sampling options](../packages/three/src/hybrid-options.ts) determine resource requirements when a pass is created. Motion guides can be required even without local lighting accumulation. Velocity is shared by feedback and reflection reuse.
- [Reconstruction](../packages/three/src/hybrid-reconstruction.ts) can take over accumulation for a single view. The [temporal filter](../packages/three/src/hybrid-temporal.ts) reports who owns lighting history for that draw. Pipeline selection and its feedback bindings use the effective sampling mode.
- On the GPU, a geometry match is only the first check. A local lighting reset sets history age to one. Both blending and adaptive sampling reject the old estimate there, while unaffected receivers keep their history. For a glossy reflection, motion of at least one ray cell restores the full reflection budget unless the lobe is broad and weak. Motion excludes camera jitter. The [sampling mask](../packages/three/src/hybrid-sampling.ts) travels in the existing velocity texture.

### World-space diffuse cache

`radianceCache: true` or `--radiance-cache` opts into a per-view GPU irradiance table. It needs diffuse samples, the built-in temporal filter, the shared shader library and a spare storage binding. The table uses 6 MiB per active view. `stats.radianceCache` indicates availability, including on cold frames. When a requested cache cannot run, `stats.radianceCacheReason` reports `no-diffuse`, `temporal-required`, `native-library` or `storage-limit`. The regular uncached pass remains available.

The table stores indirect irradiance divided by π at the camera-visible receiver. Its key combines a world-space voxel, quantized normal and stable instance ID. New samples alone update the table after tracing. With any sampling sequence, a trusted entry can replace a diffuse estimate. Reflection direction and hit shading remain independent. Camera cuts, view changes and significant light edits invalidate history. For an abrupt change the renderer cannot observe, such as custom time-dependent emission, call `resetHistory()`. Fast-changing lights and diffuse-cheap scenes can cost more with the cache enabled.

`cacheHits` includes both reuse and scheduled refreshes. `cacheReuses` counts receivers with no new diffuse sample. `cacheUpdates` counts accepted estimates, including those on a miss. `cacheMisses` includes cold and rejected entries. `reflectionBypasses` counts adaptive receivers with a nonzero reflection limit and a known zero specular response. See [implementation and measurements](../docs/HYBRID-RADIANCE.zh-CN.md).

```ts
const pass = createHybridPass(renderer, {
  ...rayTracingOptions({ quality: "balanced", raySampling: "adaptive", radianceCache: true }),
  samplingCounters: true, reflectionCounters: true,
});
pass.render(scene, camera);
console.log(pass.stats.raySampling, await pass.readSamplingCounters());
console.log(await pass.readReflectionCounters());
```

Counters require opt-in. Read them after an active render for diagnostics only. Sampling counters report scheduled samples and their limits on eligible receivers. `cold` counts cells with no validated history in adaptive mode. Reflection counters count directions after the hemisphere test and separate hardware queries from screen hits. Neither counts the complete secondary path. Both sets share one optional storage buffer. Each explicit read maps its own range and waits for GPU completion. Leave both options off when timing.

```sh
npm run build:hybrid
./out/hybrid/threert-hybrid --window --balanced --scene orrery --ray-sampling adaptive
./out/hybrid/threert-hybrid --scene gallery --balanced --frames 8 --ray-sampling adaptive --sampling-counters
npm run bench:hybrid:sampling
npm run profile:hybrid:cpu -- --sampling --warmup 30 --frames 90
npm run compare:hybrid:sampling
npm run reel:hybrid:sampling
```

Pass `--sampling --instances --spread` to `profile:hybrid:cpu` to check scattered edits with 1,024 and 16,384 instances. Use `--sampling --app <build directory>` to compare the two sampling modes with the application's own lighting settings. The profiler requires active tracing in each requested mode. Use a fixed simulation when comparing app runs.

The benchmark runs five rotated orders with separate processes for GPU timestamps, serialized frame time and counters. The comparison uses 90 measured frames per scene. It compares both a full-resolution spatial reference with 64 reflections and a half-resolution temporal reference with 48. Both have residual sampling error. The offline page at `out/hybrid/sampling.html` embeds lossless frame 119. Use `THREERT_FILM_DIR` to place the PNG sequences on a large drive. Use the same directory for comparison and video generation. Reuse captures with `--analyze` or rebuild only the page with `--html`. Video generation needs `FFMPEG` or an ffmpeg executable with libx264 on PATH.

## Reflection paths

Use `--reflection-mode` when building or launching a desktop application. A launch override takes precedence over the bundled setting. F8 recreates the pass and resets history. The same options work with `enableHybridRayTracing` and `createHybridPass`. Keep the scene, camera, quality and bounce count fixed for a comparison.

| Mode | First specular segment | Cost that remains |
| --- | --- | --- |
| `hardware` (default) | Query the scene and evaluate the secondary material at the hit | Full hardware traversal and hit shading |
| `screen-first` | Follow a projected ray through 16×16 and 4×4 depth intervals. Accept a visible surface only after a pixel test, an edge check and history validation. On failure, trace the original ray in hardware | Depth reduction, up to 48 search steps, validation and hardware misses from the screen search |
| `hit-reuse` | Perform the hardware intersection. Reuse previous linear color when the current visible instance and surface match the hit | All hardware queries, projection, validation and remaining hit shading |

Both alternatives require hardware ray queries. Shadows, AO, diffuse rays, later specular segments and the scene update still use the original path. Zero reflection samples disable the added work. Neither strategy modifies three.js or the application's meshes. The renderer applies no automatic per-tile classifier.

A previous color lookup follows the **hit surface's** motion. Reprojection verifies identity, depth and orientation. The first frame, a detected camera cut, a resize, a changed output target, a history reset or an invalid projection will use the hardware path. For a complete RGBA16F target, the pass preserves resolved color with a GPU copy. Reconstruction and canvas rendering use the internal linear HDR target before its next clear. A partial draw that cannot provide a complete color view skips color reuse. In non-temporal modes, enabling either shortcut still needs motion and history textures.

These methods approximate reflected radiance. One depth layer cannot represent every transparent, hidden or thin object. Reprojected color was evaluated from a different view and time. Restrictions on glossy hits reduce mirror feedback. Ordinary material color, emissive, map version and instance tint edits invalidate the affected surface history. Node and physical hits evaluate current shading. Global fog and local volumes disable camera color reuse through the first clear frame. Indirect light changes, translucent layers and view-dependent highlights can still disagree. Call `resetHistory()` after discontinuous changes the renderer cannot detect. Use `hardware` when exact first intersections and current hit shading matter.

```ts
const pass = createHybridPass(renderer, {
  reflectionSamples: 4, reflectionMode: "hit-reuse", reflectionCounters: true,
});
pass.render(scene, camera); // Prime the history on the first frame.
// At the next animation frame, after the application updates the scene
pass.render(scene, camera);
console.log(pass.stats.reflectionMode, pass.stats.reflectionHistory);
const counts = await pass.readReflectionCounters();
pass.dispose();
```

`reflectionHistory` reports whether a previous view is available. Each lookup is validated independently. Optional counters report `rays`, `screenHits`, `hardwareQueries`, `hardwareHits`, `reusedHits` and `shadedHits` for the first segment after hemisphere rejection. The read returns `null` if counters are unavailable. Atomics and readback affect timing. Leave counters off in normal use. The headless demo prints one record per frame with `--reflection-counters`.

```sh
./out/hybrid/threert-hybrid --window --balanced --scene gallery --reflection-mode screen-first
./out/hybrid/threert-hybrid --scene gallery --balanced --frames 8 --reflection-mode hit-reuse --reflection-counters
npm run bench:hybrid:reflections
npm run profile:hybrid:cpu -- --reflections --warmup 30 --frames 90
npm run compare:hybrid:reflections
npm run reel:hybrid:reflections
```

The [benchmark](../tools/bench-hybrid-reflections.ts) runs all six orderings on a Vulkan ray-query adapter. It separates diagnostic counts, GPU timestamps and offscreen frame durations. The [comparison](../tools/compare-hybrid-reflections.ts) uses that same build, runs a 41-pose visibility test and writes `out/hybrid/reflections.html`, original stills and JSON measurements. Set `THREERT_FILM_DIR` to a volume with several GiB free before recording. Use the same location for the optional [movie](../tools/reel-hybrid-reflections.ts) and provide `FFMPEG` with libx264. The [Chinese measurements](../docs/HYBRID-COSTS.zh-CN.md) explain the tradeoffs.

## Quality and reconstruction

The four `--quality` presets match `rayTracingOptions`. The per-instance API defaults to `balanced`. The CLI can also bake `--upscaler`, `--denoiser` and `--render-scale` into the JS bundle. Executable flags take priority over build defaults.

| Preset | Shadow / light | AO | Diffuse | Specular | Reflection segments | Ray dimensions | Render scale with reconstruction |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| performance | 4 | 4 | 1 | 2 | 1 | ½ | ½ |
| balanced | 6 | 8 | 3 | 4 | 1 | ½ | ⅔ |
| quality | 10 | 12 | 6 | 8 | 2 | 1 | ¾ |
| ultra | 16 | 24 | 12 | 12 | 2 | 1 | 1 |

Without an explicit quality setting the interactive demo and `--live` use 6 / 8 / 3 / 4, full ray dimensions and temporal filtering. `--balanced` halves both ray dimensions and keeps the primary view at native resolution. Kaleido and the orrery use two reflection segments in these demo modes. A default headless still uses 16 / 24 / 12 / 12 and spatial filtering. `--bounces 1|2` overrides the segment count.

Calling `createHybridPass(renderer)` directly enables shadows and AO with eight samples each and spatial filtering. It leaves diffuse and specular bounce samples at zero. The following controls apply to the pass.

| Controls | Behavior |
| --- | --- |
| `maxShadowLights` | `--shadow-lights 1..11` sets the primary shadow budget. The first three lights use temporal visibility. Additional lights use spatial RGB layers |
| `shadowSamples`, `lightRadius` | 1–128 samples, default radius 0.06 in world units for local lights and tangent of the angular radius for distant lights. Zero radius gives a hard edge |
| `aoRadius`, `aoSamples`, `aoStrength` | Default distance 1, 0–128 samples, strength 0–1. Zero distance or samples disables AO |
| `diffuseSamples`, `reflectionSamples`, `reflectionBounces` | 0–64 samples and 1–4 specular segments (`--bounces`) |
| `diffuseBounces`, `irradianceProbes` | `--diffuse-bounces 1..4` traces diffuse hits and supported sky misses. Temporal surface reuse defaults on at 2 or more |
| `maxTransparentLayers`, `maxTransmissionCrossings` | 1–16 per budget. Use `--transparent-layers` and `--transmission-crossings`. Preset defaults are 4/4 for performance and balanced, 8/8 for quality and 12/8 for ultra |
| `raySampling`, `samplingCounters` | Sampling strategy and optional per-signal GPU counters. Defaults are `fixed` and `false` |
| `reflectionMode`, `reflectionCounters` | First specular segment strategy and optional GPU counters. Defaults are `hardware` and `false` |
| `normalBias`, `shadowDistance` | Surface offset 0.002 and maximum distance 1000 in world units |
| `rayScale`, `historyLength` | Ray dimensions of 1 or 0.5 relative to the primary input. History cap of 2–32 frames, default 12 |
| `denoiser` | `off`, `spatial`, `temporal`, `auto`, `dlss-rr`, `metalfx-denoised` or `oidn`. Auto uses temporal filtering. A half grid still needs a spatial resolve |
| `upscaler`, `renderScale` | `off` by default, or `auto`, `fsr`, `dlss`, `metalfx`. Scale is ⅓–1 when reconstruction is active. DLSS at native size requests DLAA. Joint methods choose the reconstruction provider themselves |

FSR 1 runs on the shared GPU. The selected native provider can negotiate its input dimensions. An unsupported provider falls back to FSR and reports a reason. Motion and guide textures use the primary render resolution. Vendor temporal modes jitter a full perspective view and restore the camera before post-processing. Reconstruction bypasses depth-texture outputs, partial or XR views and preserved backgrounds that need an existing target. OIDN is an explicit, blocking offline operation on the final HDR image. Its hybrid path currently uses color alone.

For an enhanced local build, provision the platform SDKs and run the following commands. On the tested Windows host `DLSS_SDK` points to the [NVIDIA SDK](https://github.com/NVIDIA/DLSS/tree/v310.9.16), `VULKAN_SDK` to Vulkan headers, `LIBCLANG_PATH` to libclang and `OIDN_DIR` to the unpacked [Open Image Denoise SDK](https://github.com/RenderKit/oidn/releases/tag/v2.5.0). Each switch is optional. The helper stages the selected Windows runtime libraries into the enhanced directory. Keep that build local and review SDK terms before sharing. Set `THREERT_DLSS=0` to exercise the fallback. MetalFX is compiled on supported Apple targets. Its hybrid behavior still needs hardware verification.

```sh
npm run build:hybrid -- --with-dlss --with-oidn
./out/hybrid-vendor/threert-hybrid --scene orrery --balanced --denoiser dlss-rr --render-scale 0.6666667
npm run check:hybrid -- --require-rt --require-dlss --require-oidn --window
```

### DLSS device initialization

Vulkan needs the reconstruction provider's extensions before the application loads. Hybrid bundles carry their upscaler and denoiser defaults in a final `// threert:reconstruction` line. Each launch flag overrides the corresponding default. DLSS and automatic selection allow NGX probing. A joint denoiser selects the provider even with `--upscaler off`. Handwritten scripts without a hint keep access to DLSS unless explicitly disabled. Use `THREERT_DLSS=0` to disable NGX for the process.

On Windows, driver updates can start during extension discovery. DLSS builds isolate tests, benchmarks and finite headless captures (`--frames`, `--shot` or `--sequence`) in a private job when NGX may run. Child processes end with the host, including on timeout. Add `--test-job` to opt in for a custom test. Ordinary interactive sessions keep their normal process lifetime.

## Data flow and limits

1. [Gather](../packages/three/src/hybrid-gather.ts) walks visible layer-matched meshes, including off-camera casters. Direct float XYZ geometry uses the existing WebGPU buffer. [GPU deformation](../packages/three/src/hybrid-deform.ts) computes supported poses and vertex programs once for both passes. [CPU preparation](../packages/three/src/hybrid-geometry.ts) handles interleaved or normalized positions and poses that require Three.js CPU transforms. Update attribute versions through `needsUpdate`. The pass depends on r187 internals.
2. [Instance tracking](../packages/three/src/hybrid-instances.ts) reuses unchanged transforms and [stable slots](../webgpu/js/ray-updates.ts). [Native validation](src/ray.rs) resolves the complete transaction before mutating the scene. Rigid movement reuses the BLAS. Static geometry and transforms can reuse both levels. On Vulkan, `THREERT_RT_UPDATE=blas` (default) allows fixed-topology deformation to refit the BLAS. Set `build` to force full builds or `all` to also refit a stable TLAS. The host can asynchronously sample up to eight meshes per submission and spend accumulated triangle credits on one additional rebuild when their shape changes substantially. `THREERT_RT_REFRESH=0` disables that maintenance while keeping refits enabled. See the [sample and measurements](../docs/HYBRID-REFIT.zh-CN.md).
3. Raster depth, octahedral normals and object IDs feed [ray queries](../packages/three/src/hybrid-visibility.ts). The [hit evaluator](../packages/three/src/hybrid-bounce.ts) uses shared BRDF code, barycentric attributes, UVs, tangents and a limited number of GPU textures. The three.js TSL lighting context receives AO, bounce lighting and shadows from the selected directional, point or spot lights.
4. A depth- and normal-aware resolve and [optional temporal filter](../packages/three/src/hybrid-temporal.ts) handle low sample counts. Motion uses per-instance affine transforms, plus the camera. Depth, identity, normal and neighborhood tests reject or constrain history. Skinned vertex motion, fast highlights and sudden lighting changes can still leave error. Reset history after a discontinuous edit or a camera cut.
5. [Reconstruction](../packages/three/src/hybrid-reconstruction.ts) operates on scene-linear HDR before the caller’s post effects. DLSS RR uses approximate material guides. The regular render loop keeps color and depth on the GPU.

| Coverage | Current behavior |
| --- | --- |
| View | A full canvas or a 2D color target. MRT requires a named `output` attachment and a corresponding MRT output. Three writes the remaining attachments. Single-color reconstruction is bypassed on MRT. Scissor, partial viewports, array cameras, custom render hooks, override materials, log/reversed depth and cube or mip rendering use the ordinary draw |
| Geometry | Indexed and non-indexed triangle lists, Mesh and InstancedMesh, groups, partial ranges and standard alpha testing. Selected local vertex programs and displacement maps share a computed GPU buffer. BatchedMesh, indirect draws, absolute and color instance morphs, and arbitrary vertex/depth programs have limitations. Wireframe coverage is approximate. The camera keeps its transparent sorting. Mark projected decals explicitly |
| Secondary materials | Color, emission, vertex RGBA, instance tint, roughness, metalness, tangent normals, clearcoat, UV0 transforms, a subset of TSL, cube and equirectangular environments and approximate dielectric transmission. Unsupported slots can fall back to conventional material fields |
| Shadow layers | Mesh casters follow each light's shadow camera layers. A camera-invisible proxy only casts shadows for matching lights. Up to three distinct shadow camera layer masks can share one TLAS. Additional masks select raster with `shadow-layers`. The [GPU test](sample/shadow-layers-test.ts) checks individual light channels and a mirrored receiver |
| Accuracy | One diffuse bounce, up to four specular segments and independent limits on thin layers and glass crossings. The private geometry pass suppresses ordinary scene and mesh draw callbacks. Update RT inputs before rendering. Complex transparent ordering, exact primary material parity and unrestricted path tracing are outside this pass |

## Instance change tracking

The hybrid pass owns its snapshots. The stock three.js modules, prototypes, mesh methods and buffer attributes stay untouched. Use `setMatrixAt`, `setColorAt` and `needsUpdate` as usual. The pass never consumes `updateRanges`. A prior raster draw can clear them, and direct typed-array writes can leave the version unchanged. For ordinary CPU-backed `InstancedMesh` objects the pass compares the active matrix and color words exactly. A raw write is detectable by the ray pass even if the application forgot to request a raster upload.

The scene graph is still visited and the comparisons are linear. Unchanged instances skip matrix multiplication, determinant tests and packing new ray records. The TypeScript path keeps 64 bytes of local matrix, a 4-byte slot and optionally 12 bytes of color per allocated instance, plus object overhead. World transforms, resource bindings, geometry versions, visibility gaps, material versions and shadow masks can invalidate reuse. Unsupported layouts, custom getters, dynamic vertex/index buffers and older hosts without slot retention take the regular path.

Each ray scene owns its [native transform history](src/world.rs). For eligible batches, the tracker maps a generational primitive handle and local copy index to the actual ray slot. Growing or shrinking a pool can move its GPU records without changing the surviving slots. A zero-scale copy has no live slot. Ordinary movement and tint edits reuse the mapping. The native path keeps a 128-byte instance record, the previous 64-byte world matrix, local matrix and optional tint snapshots, validity flags and a 4-byte copy of the JS slot per retained instance. The pass also shares a 26-word scratch record per copy of its largest batch, rounded up to the allocated capacity.

A successful build publishes membership, even when the scene is empty or no GPU commands were needed. Hidden, removed and fallback batches leave the native subset at that point. If a slot binding fails after the build, the TLAS stays live and the whole retained change list becomes unavailable. The next successful publication supplies a full snapshot, including unchanged batches. Slot additions and removals are separate from the dirty transform list. A failed or skipped build leaves the last slot mapping intact. Transform scratch can already contain the attempted pose, so the next gather refreshes it and invalidates motion history. Switching scene, camera or render target also breaks motion continuity.

[RayUpdates](js/ray-updates.ts) owns slot allocation and visits a stable batch as one group. With `rayWorldBatches` support, a moving group submits one 4-byte primitive handle. The [native build](src/ray.rs) reads only changed transforms from this frame’s synchronized records and reuses committed geometry sections. It validates those slots and ordinary rows in a single transaction. Stationary and tint-only batches send no ray updates. JS still consumes the packed dirty stream for hit data and motion history.

New batches, membership changes, incompatible geometry and custom accessors use ordinary slot updates. After a direct move, the last JS matrix can be out of date. The first individual write to each affected slot refreshes it even when its pose matches the previous JS packet. Each bound slot keeps a JS reference to the batch. Native motion indices use four bytes per entry with reusable capacity.

For single-surface pools of at least 32 copies, an unchanged run can advance ray membership, hit rows and motion history together. Edits and singular transforms split runs. The ray scene validates each slot even when a run is out of order. Multiple materials, changed hit data and runtimes without range support keep individual visits. Multi-row motion batches store their frame stamps in a contiguous array of 8 bytes per allocated row.

`stats.reusedInstances` counts live slots carried forward. `stats.instanceUpdates` counts individual slot updates, including direct moves and removals. A material change may update hit data without changing a transform. Motion rows return to identity on the first stationary frame. Sparse ordered [storage writes](../packages/three/src/hybrid-surface.ts) skip gaps of at least 4 KiB. Disordered edits can coalesce into a wider write.

## Retained G-buffer commands

The [native prepass](../packages/three/src/hybrid-retained-prepass.ts) reuses the existing [render bundle backend](src/cmd.rs) on supported r187 hosts. Set `retainedPrepass: false` in the hybrid options to compare with direct submission. The main color draw, thin-surface pass and ray scene remain independent.

Three still selects and sorts each view's receivers. The first draw supplies the exact prepass pipeline, bind groups, vertex and index buffers, draw range and instance count. A consecutive run of eligible rigid meshes must repeat in the same order before it becomes a native bundle. The renderer submits that bundle at its original position in the pass. An intervening cutout or custom draw flushes the run first. After execution, the backend binds fresh state for the next ordinary draw.

The pass checks resource identities and refreshes dynamic uniforms using Three's render objects. A simple indexed mesh with static attributes can also reuse unchanged object uniforms. Camera bindings refresh separately from world transforms, roughness and motion row offsets. Custom coordinate contexts, application bundles, callbacks, grouped materials, deformation and custom node graphs retain their ordinary drawing paths. A scoped list hook is restored even when rendering throws.

`stats.prepassBundleBuilds` counts newly recorded bundles. `stats.prepassReusedDraws` counts draws in previously recorded bundles. Draws and instances have different units. The GPU still rasterizes the G-buffer every frame. For CPU comparisons sum the exclusive `prepass`, `prepass.list` and `prepass.draw` JS scopes, including work at the end of each list.

CPU samples include new render bundle streams in `commandBytes`. The fields `bundleBytes` and `bundleWorkNs` isolate that subset of command traffic and its native validation and recording time across all passes. On replay the command stream carries bundle IDs. The actual bundle execution is part of normal render pass replay. The separate `read` and `bulk` timers exclude bundle recording. When comparing prepass costs, also check recording and replay time, especially if camera motion changes the order frequently.

## Measure CPU transfer and ray cost

Run the CPU profiler on a continuously animated application. It records exactly the requested callbacks, so a static entry will time out. The host's `--cpu-profile` and `--gpu-profile` are separate to keep timestamp readback out of the CPU samples. On Metal, `--gpu-profile` reads the device's 64-bit timestamps. Compute pass intervals are usable. Render pass intervals overlap on Apple GPUs and do not add up, so take whole-frame GPU time from an Instruments Metal System Trace (`xcrun xctrace record --template 'Metal System Trace'`).

```sh
npm run profile:hybrid:cpu
npm run profile:hybrid:cpu -- --app out/hybrid-app --require-rt
npm run profile:hybrid:cpu -- --instances --require-rt
npm run profile:hybrid:cpu -- --instances --compare-raster --require-rt
npm run profile:hybrid:cpu -- --instances --spread --require-rt
npm run profile:hybrid:cpu -- --instances --batches 128 --spread --require-rt
npm run profile:hybrid:cpu -- --instances --batches 128 --spread --deform --require-rt
npm run profile:hybrid -- --paths
npm run profile:hybrid -- --app out/hybrid-app --window --require-rt --warmup 40 --frames 208
node tools/compare-hybrid-paths.ts
npm run compare:hybrid:coverage
```

- [CPU measurements](../tools/profile-hybrid-cpu.ts) use normal and instrumented runs in both orders. The default is 60 warmup and 120 measured frames per run, plus an excluded exit frame. Set `--size`, `--warmup` or `--frames` to override. With `--app`, use the packaged application's quality settings and its own clock. Freeze simulation inputs if comparing precise camera paths.
- `--instances --deform` bends the grid with a TSL position node and masks a strip of each face. The profiler checks that each changed batch sends one 84-byte instance record and one 20-byte candidate range, even with 16,384 copies. Static batches send neither. Reports use the `-deform` suffix.
- In `cpu-profile.json`, `read` includes native ingress and validation for buffer writes, command streams, submit IDs and ray records. `bulk` measures those calls from JavaScript and subtracts downstream native command replay and acceleration structure handling. It still includes JS timer and dispatch overhead. Image transfers, setup, descriptors and application callbacks outside the animation loop have separate costs. `bytes` counts logical payload bytes. GPU upload bytes are also recorded and can overlap that count.
- `scene` measures collecting the ray scene including change detection, excluding nested native GPU calls. `rayWork` is CPU time handling the native scene, excluding deferred buffer staging. `turn` ends before the last GPU wait. `frame` includes the wait. `bulkPct` is the percentile of per-frame percentages. `--instances` varies the total and moving instances of [one ordinary InstancedMesh](tests/entries/instances.ts) and writes `cpu-instances.json`.
- `phases.data` partitions each measured host frame into exclusive JS scopes, native calls, a final queue wait and remaining time. Compare mean shares in the instrumented run. Use `control` for frame time without instrumentation. The r187 list and draw probes are local to the profiled renderer instance.
- On an updated host, `js.nodeBuilds` identifies synchronous Three.js node graph builds on cache misses. Each stage retains the number of builds, their JS time and the material and object of the slowest build. These costs are already part of the enclosing stages. Native calls are deducted. Asynchronous compilation and driver pipeline creation are separate. `slowestNodeBuilds` lists the eight largest stage totals using 1-based frame and trial numbers. The raw `runs` entries use 0-based indices.
- [Application timings](../tools/three/app-timings.ts) record GPU timestamps in two orders for raster and hybrid. Add `--window` for two separate hidden window runs per mode. `app-timings.json` includes the raw samples, intervals, and time spent in events, swapchain acquisition, setup, the callback, end-of-frame work and presentation. An inactive window may be throttled. These timings do not measure visible gameplay FPS. `--present-mode immediate` or `--present-mode mailbox` requests an optional mode on supported devices. Check the recorded swapchain choice.
- Inspect P99, the maximum and `worstFrame` for rare stalls. The latter reports one interval with its actual stage times. Trial and frame indices start at zero and the frame index includes warmup. Run `out/hybrid/threert-hybrid --window-bench --frames 320 --size 960x540 --script webgpu/tests/present-clear.js` for a [clear-only control](tests/present-clear.js) at the same window size and present mode as the application. Each `present-parts-us` row lists the six stages above in microseconds. A long acquire in this control can occur independently of the scene.
- `--compare-raster` also runs the same bundled entry with the hybrid pass bypassed. These results use the native WebGPU host and exclude browser/compositor overhead. Look at `draws`, `writeBytes`, `turn` and `control` to compare the complete paths. The ray-specific `scene` timer does not measure Three.js traversal in the raster path.
- `--spread` distributes changes evenly instead of moving a contiguous prefix. `--batches N` splits the same grid over N meshes sharing one geometry and material. N must divide both tested grid sizes, 1,024 and 16,384. These layouts have distinct report names such as `cpu-instances-b128-spread.json`. Each profiled frame checks the number of moved slots and touched batches. `rayBytes` counts bytes passed to the ray build, including 84-byte ordinary rows, `raySectionBytes` and `rayBatchBytes`. `rayRetainedUpdates` counts the slots updated directly from retained transforms. The shared transform scratch and other buffer uploads are outside `rayBytes`.
- `--paths` writes `ray-paths.json` with GPU timestamps for isolated effects and two complete lighting configurations. It changes the maximum specular segments between one and two, holding the diffuse bounce count and other settings fixed. The image comparison writes `path-changes.json` using 720 PNG pairs on the same timelines. Set `THREERT_FILM_DIR` to place the 1,936 intermediate frames outside the build directory.

`npm run compare:hybrid:coverage` requires the native hybrid build with hardware ray queries. It [captures](../tools/compare-hybrid-coverage.ts) 41 positions of one emissive ring with plain raster, stock Three.js SSR and hardware reflections. Every image is compared against the same method with the ring hidden. Open `out/hybrid/coverage.html` for the offline interactive replay or `out/hybrid/coverage/report.json` for pixel counts. The 48-sample reflection setting is for visibility checks only. The [SSR sample](sample/coverage.ts) is independent of the runtime reflection path.

## Capture and verify

After building the hybrid host, run `npm run check:hybrid:parity` with a local WebGPU-capable Chrome, or add `-- --browser msedge`. The [same Three entry](tests/entries/render-parity.ts) runs in the browser and native raster mode. The check compares callbacks, texture readbacks and pixels for direct rendering, MRT, bloom, a fullscreen blit, a resized scissored target, MSAA, split viewports with a custom draw hook and a transparent sprite. See `test/parity` under the build output for screenshots and the error report. Ray-dependent changes have a separate [hardware check](sample/render-alignment-test.ts) in `npm run check:hybrid -- --require-rt`.

```sh
npm run check:hybrid -- --require-rt --window
npm run bench:hybrid
npm run bench:hybrid -- --sustained
npm run bench:hybrid -- --window
npm run bench:hybrid -- --scaling
npm run profile:hybrid
npm run capture:hybrid
npm run reel:hybrid
npm run reel:hybrid -- --analyze
```

`check:hybrid` compares native PNGs for unmodified entry conversion, fallback, motion, object disposal, off-camera hits, maps, TSL, glass, history rejection, resizing and reconstruction. `--window` also presents through a hidden native swapchain and exercises mouse, keyboard, resize and scene changes. On Windows, add `--dx12` to repeat the converted application and resize exercise on the DirectX 12 raster backend. To select a particular graphics device, set `WGPU_ADAPTER_NAME` to a distinctive part of its name. The ordinary build checks for fallback when no vendor SDK is present. `node tools/check-webgpu-gate.ts --build --render` checks the separate WebGPU-only host.

The standard benchmarks run without VSync, presentation or PNG readback and include JS, submission and a GPU wait. The GPU profile collects timestamps separately. The host emits `[first-pipelines]` with pipeline count and synchronous creation time for the first measured callback. It includes descriptor decoding. It excludes driver work delayed until queue submission.

`bench:hybrid -- --scaling` compares the circuit at 720p and 1080p with both raster controls, full and half ray grids, and the performance preset with and without FSR 1. Run with `WGPU_ADAPTER_NAME` to characterize another GPU. See `scaling-raw.json` for actual render/ray resolution, first-frame pipeline counts and individual times.

`bench:hybrid -- --window` runs the four moving scenes and a freshly bundled circuit application on a hidden 1080p native swapchain. It measures the intervals between returns from `present` without waiting on each draw. This includes event handling and swapchain back-pressure. A compositor may treat a hidden window differently from a visible one. Use the results for host pacing only. The first interval includes window creation, and the final GPU drain is reported separately. The executable accepts `--window-bench --frames 420` for a single scene or script.

For throughput without the desktop compositor, run the same application with `--offscreen-bench --frames 660`. It renders into an offscreen GPU texture with at most two draws in flight, without frame-rate limiting, readback or presentation. The first interval includes startup. Sum the measured `[offscreen-us]` intervals and add the final `[offscreen]` drain time before computing FPS. For frame latency use `--bench`, which waits for the GPU on every frame. Use `--window-bench` to measure swapchain back-pressure. These measurements are distinct.

Interactive Windows previews suspend presentation while the session is locked, leaving queued draws and animation callbacks for unlock. Timers and GPU completions continue to run. Window tests and window benchmarks still exercise the real swapchain, including when Windows reports a locked session.

On Windows with Vulkan, the host gives the previous asynchronous present and the subsequent image acquisition up to 24 ms each per attempt. The driver and scheduler can take longer. If either wait times out, the host services events and timers before retrying the pending draw. The animation callback for the next frame waits until the pending draw has been presented. The host keeps one pending canvas and resumes direct rendering when images become available.

In `--window-bench`, each entry in `[acquire-attempts]` contains the attempt count and the longest single attempt in microseconds, including any wait for the previous present. Application timing reports include both values under `worstFrame.acquire`. The acquire column of `[present-parts-us]` sums all attempts for that frame. The full interval in `[present-us]` includes time between attempts. Use that full interval for throughput. A short individual wait can still coincide with a long frame.

`bench:hybrid -- --vendor` and `bench:hybrid -- --vendor --full-rays` compare reconstruction methods with the enhanced host. Run `capture:hybrid -- --vendor` after both builds to include their stills. `capture:hybrid -- --reuse` refreshes the self-contained `out/hybrid/compare.html` and summary from existing PNGs. The reel needs `FFMPEG` pointing at an executable with libx264. Set `THREERT_FILM_DIR` to store its 5,112 intermediate PNGs outside the checkout. Encoded playback is 60 fps independent of the measured render cost.

Run `npm run reel:hybrid -- --reconstruction` with the enhanced host to record a separate four-way motion comparison. The 16-second reel uses the central 480 × 1080 pixels of each 1080p output, with a native-resolution live view and 720p input for FSR 1, DLSS SR and DLSS RR. All methods trace at their input dimensions. The 3,840 additional PNGs also feed `reconstruction-quality.json`, measured on the full frames before cropping or compression. Use `--reuse` to re-encode existing frames.
