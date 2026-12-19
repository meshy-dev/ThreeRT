# Adaptive rendering on Android

Use **Select** to change graphics in the library. On a single screen, press **X** to see all three choices and tap one. On a dual-screen device, open **Settings** on the second screen. **Y** measures the current selection. Stats reports measured performance.

| Preference | Rendering policy | If a reviewed profile is available |
| --- | --- | --- |
| Auto (default) | Adapts resolution, scene detail and pacing to the workload. | Selects initial steps from the device tier and reuses calibration for the same revision. |
| Quality | Preserves more detail and gives each frame more rendering time. | Budgets more time for expensive effects. |
| Performance | Favors smoother motion and sheds more incidental detail under load. | Starts closer to the cheaper end of the ladder. |

All three work without a profile. [DeviceProfile](app/src/dev/threert/play/DeviceProfile.java) and [DeviceTier](app/src/dev/threert/play/DeviceTier.java) classify hardware capabilities (`low`, `mid`, `high`) from physical memory, peak CPU clock, Vulkan feature level and display modes without hardcoding device model names. High-capability handhelds default to a `1080p` ceiling (`900p` initial in Auto, `1080p` in Quality), request native `120 Hz` display modes when supported, raise sampler anisotropy up to `8x`, and select the `high` / `ultra` full-pipeline presets. Entry-level handhelds retain a `720p` internal ceiling (`324p–540p` start) and the `mobile` / `rapid` presets. Developer launches can override both ceiling and preset. A saved `pace30` or `original` selection migrates to Quality, `pace60` or `performance` to Performance, and other legacy values to Auto.

The adaptive controls apply to native catalog entries running with handheld tuning. Local files and the publisher browser path have different launch options.

The optional [portable optimizer](optimizer/README.md) runs in JavaScript. Its browser ESM and the fixed-size development comparison share one implementation. Auto, Quality and Performance keep the manifest contract below.

## What changes automatically

[FrameBudget](app/src/dev/threert/play/FrameBudget.java) observes CPU work, asynchronous GPU timestamps, missed display deadlines and thermal state. Internal budgets guide scheduling. On entry-level devices Auto starts at 30 Hz and can move to 60 Hz with sustained headroom; on high-tier devices Auto starts at 60 Hz immediately and can promote to 120 Hz on high-refresh panels when CPU and GPU frame times stay comfortably under budget, stepping back to 60 Hz before lowering resolution. Quality prioritizes crisp internal resolution on high-tier hardware (stepping 60 Hz down to 30 Hz before dropping below 720p). Performance prioritizes frame rate subject to thermal and refresh limits. These are internal preferences and imply no frame rate certification.

Large quality transitions can compile pipelines. If the first frame after a switch costs more than four frame budgets, the controller delays that upgrade for 200 times its measured cost. Above eight budgets, the controller avoids repeating that upgrade during continuous play. Resolution and the other quality axis can recover independently. A pause or new surface clears this history.

Low-memory devices start at most at 414p for Auto and Quality, or 324p for Performance. Sustained GPU misses can take the internal height below 324p, down to 288p for Quality or 270p for Auto and Performance. A CPU stall alone cannot trigger these steps. Resolution increases need spare capacity in multiple windows. Pacing does not rescale the game's clock or interpolate frames.

The [composition hook](runtime/composition.ts) traces the output graph to a live color pass. A declared inline step can render that scene through its camera with tone mapping and exposure. Multiple live views, custom viewports, XR, overrides and offscreen targets retain the publisher's pipeline. The [generic path](runtime/budget.ts) checks scene workload and attachment layout before reducing a pipeline. Changes in shadow refresh, lighting, geometry, sampling and post-processing can all be visible. Compare motion, highlights, shadows and UI separately.

An inline step must still produce a valid fragment output for each visible material. The [attachment check](runtime/attachments.ts) revisits visible materials at draw time. When an eligible WebGPU pass drops bloom, a material may still request only the emissive attachment. The single internal display target can compile a color-only view of that material. Other passes retain the source material. Unknown local outputs keep the full pipeline. This check belongs to the renderer and needs no title flag. Exercise both directions of a quality transition with moving objects and watch for missing draws as well as validation errors. A higher rate with absent geometry fails the check.

## One quality contract

Put per-game decisions in [`threert.json`](catalog/manifest.ts). The CLI and the catalog share validation and resolution normalization. Set `resolution` at the top level. Existing projects may supply `quality.maxResolution` as a legacy input. A conflicting pair fails validation. Hardware tiers, display modes, frame budgets and thermal limits belong to the host. A new hardware tier should work with all games. A new game should work without edits to the host.

A page with a built-in quality selector can declare `quality.pageSelect`. Its `id` names an HTML select and `auto`, `performance` and `quality` name existing option values. The adaptive player applies the selected default before page scripts restore preferences. It sends no change event and writes no saved settings. A generic benchmark or a fixed-resolution run leaves the page default alone. For example, Fall Line uses the lighter option for Auto and Performance, and the next option for Quality.

A page can list up to eight high-density, display-only 2D instruments in `quality.hudCanvases` by element ID. In adaptive mode, a connected instrument with even dimensions over 65,536 and up to 331,776 source pixels can render directly at half width and height. Its logical coordinates stay unchanged. Only declare canvases that the game never samples or exports. The host uses the normal backing for detached canvases, pixel readback contexts, resized canvases and the generic comparison. This keeps the route display within the HUD image budget while preserving steering, clock and physics updates.

The game project owns these steps. When publishing an editable game, copy its reviewed quality settings into the catalog snapshot and run `node android/tools/check-quality.ts PATH_TO_GAME` from the repository root. This compares the normalized resolution and both ladders. An exact project ID wins. If the store assigns its own ID, exactly one catalog slug must match an existing project alias. It ignores release packaging and metadata. Build standalone browser defaults from the same manifest and consume the live step objects when a host supplies them.

A minimal fragment for a game with one optional rendering reduction and an audio budget looks like this.

```json
{
  "resolution": 900,
  "quality": {
    "gpu": [
      { "label": "full", "post": "full", "shadows": "full" },
      { "label": "balanced", "post": "full", "shadows": "stable" },
      { "label": "lean", "post": "inline-tonemap", "shadows": "off", "localLights": 2 }
    ],
    "cpu": [
      { "audioVoices": 24 },
      { "audioVoices": 12, "deferBackgroundPreload": true }
    ]
  }
}
```

- Each optional axis contains one to eight complete steps, ordered from most detailed to cheapest. Missing properties use defaults. Labels are for people. Never branch on a label or device name. Keep clocks, input, camera, simulation, collisions, scoring and actionable UI at their original cadence.
- Use the smallest measured change. `omitObjects` accepts exact decoration names or a prefix with a trailing `*`. Review moving views before omitting anything. `shaderFastMath` permits approximate shading. Inline `exposure` multiplies the final display exposure once, including for an imperative scene.
- `geometryLod` sets the desired triangle ratio and maximum error for a display index. `preserveAttributes` names additional indexed vertex channels to include in the simplification metric at **that step**. The runtime respects UV seams, shares identical recipes and reverts to source geometry on edits. A channel name cannot certify stable topology. Never substitute a display index in collision queries.
- Only declare `quality.geometry.packedAttributes` for channels that can be converted once to tightly packed floats without breaking shared writes, buffer identity or integer semantics. `quality.geometry.versionedQueries` permits structural acceleration of side-effect-free spatial queries on reviewed modules. The source must not rely on observable helper calls or mutate query inputs during traversal. Every edit to positions, indices or morph targets must replace the view or set `needsUpdate` before the next query. Without this guarantee the engine still checks raw storage on reuse. Both promises apply across levels. Omit them unless verified on the pinned revision.
- Editable games can read `ThreeRT.quality.getState()` and subscribe via `ThreeRT.quality.onChange(({ gpu, cpu }) => ...)`. The returned function unsubscribes. The immutable snapshot includes the current step objects, indices, render height and target FPS. The guest consumes CPU hints such as `audioVoices`. Subscribing does not change renderer policy. A guest without manifest steps can establish counts once with `register({ gpuLevels, cpuLevels, apply })`. Later registrations must agree with both active counts and reuse calibration.
- Keep a hosted game's entry SHA-256 in its manifest. [Preparation](tools/prepare.ts) pins the entire module graph and structural edits in [plans.sha256](catalog/plans.sha256). Review a revision change before updating the lock. Keep identifiers, aliases and selectors in the manifest. Implement reusable operations by checking capabilities, geometry or syntax and fall back on unsupported inputs. Add a positive fixture, a renamed fixture and a negative fixture.
- Measure Auto against the developer-only `generic` baseline on each device. Use the [benchmark runner](bench/USAGE.md) with `--display` and record activity, actual backing sizes, layer presents, frame intervals, refresh changes and thermal state. Compare WebView and native at equal fixed sizes separately. A title screen proves startup only. A layer can present more often than the game submits frames.

For editable games the [handheld SDK skill](../.agents/skills/threert-handheld/SKILL.md) also shows how to rate-limit pure HUD paint work.
