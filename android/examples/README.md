# Three.js and PocketJS on Android

Open **Orbit Foundry** from the ThreeRT library to try both layers offline. Drag or use the left stick to orbit, press **A** to flip the light and **X** to pause the rings. The on-screen buttons also respond to touch. **Back** or **L3** returns to the library. Starting the sample with **Y** measures the scene alone on both benchmark targets.

## Run a local project

Save [knot-studio.js](knot-studio.js) to your handheld. Select **Open project** in ThreeRT and choose the file in Android Files. Press **A** or tap **Next knot** to change the geometry. **X** pauses automatic rotation. The project generates its own geometry and uses the installed renderer, so it needs no assets or network access.

Use a trusted, self-contained UTF-8 JavaScript bundle up to 16 MiB. Each project runs in its own JavaScriptCore realm with `THREE`, `TSL`, `ThreeRT` and PocketJS `ui` already available. The entry script runs in function scope. Use `requestAnimationFrame` for drawing. Assign `globalThis.frame` explicitly only if you need the PocketJS guest callback after the animation turn.

Knot Studio uses a TSL `MeshStandardNodeMaterial` with procedural stripes. Pressing A changes the geometry and the tint uniform while retaining the same shader graph. The built-in Orbit Foundry combines a TSL planet and two instanced asteroid belts with a PocketJS overlay.

## Draw controls

Get the native scene renderer with `await ThreeRT.createRenderer({ prefer: ["raster"], fallback: "throw" })` and the UI helpers with `ThreeRT.extensions.get("pocket").hooks`. The canvas, UI and touch positions share a 960 × 540 logical viewport. The host scales and centers it on screen.

| Helper | Result |
| --- | --- |
| `panel(x, y, width, height, rgb, radius = 0, opacity = 1)` | Retained rectangle with `setFill(rgb, opacity)` and `moveTo(x, y)` |
| `label(x, y, width, height, text, slot = 2, rgb = 0xf5f4ef, center = false)` | Single line with `setText(text)` and `moveTo(x, y)`. Slots 0–7 use sizes 13, 14, 16, 18, 21, 26, 32 and 12. |
| `button(x, y, width, key, text, activate, accent = 0xff995c)` | 52 px high. Calls `activate()` on key down or touch release inside. Use lowercase face keys such as `"a"`. Change the caption with `setText(text)`. |
| `onInput(handler)` | Receive unclaimed events. `axis` carries `lx, ly, rx, ry`, `button` carries `code, down`, and `touch` carries `id, phase, x, y`. Clear held state on `suspend`. |

Call `remove()` to release a control. Colors use `0xRRGGBB`. PocketJS draws its retained display list over the same GPU image as the scene, before presentation. For an on-demand renderer, redraw the scene whenever the controls change. The last complete frame stays visible while idle. Catalog games skip the PocketJS host.

## Verify on a Mac

With the Android JS bundles built, run this offline test from the repository root.

```sh
cargo test --locked --manifest-path android/native/Cargo.toml --lib pocket_overlay -- --ignored --test-threads=1
```

The test loads `out/android/assets` by default. Set `THREERT_OVERLAY_ASSETS` to a different bundle directory or `THREERT_OVERLAY_PREVIEW` to an existing directory for PNGs. It checks scene preservation, direct drawing, controls, cancellation and simultaneous touches on Metal. Pixel readback is limited to the test.
