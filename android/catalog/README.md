# Meshy Land catalog for ThreeRT

Meshy Land is the default source of hosted projects in the Android library: it ships with the app and needs no setup. [`sources.json`](./sources.json) declares it as the build's `default` source next to the built-in sample and local files. The packaged `catalog.json` lists the sources, and each title names its source (see [Sources](../MENU.md#sources)). The five solo titles run in ThreeRT with the native WebGPU renderer. Neon Air Hockey opens a multiplayer lobby in the system browser. Local projects and the built-in scene work independently of this catalog.

## Selection and controls

[`land.json`](./land.json) records a snapshot of the [public home page](https://meshy.land/) at **2026-12-13 12:21:29.564 UTC**. Discovery found 112 unique linked listings across the displayed categories. Two lacked a seven-day count. The script sorts by descending `playersLast7Days`, breaking ties by ascending slug, and inspects the leading titles until it finds seven verified Three.js projects. Paws Clash had 525 players and used Unity, so it was excluded from this ranking. The counts describe that snapshot of the home page. The app does not rerank at launch.

| Three.js rank | Published title | Version | Players | Publisher renderer | First steps on the handheld |
| ---: | --- | --- | ---: | --- | --- |
| 1 | [Demolition Derby Smash](https://meshy.land/games/demolition-derby-smash-sxn37j2dlhku) | v1 | 506 | WebGPU | A enters the garage and starts an unlocked car. Steer with the left stick, accelerate with RT, brake with LT and boost with A. |
| 2 | [Snowball Showdown](https://meshy.land/games/snowball-showdown-aziya2emdfxl) | v9 | 486 | WebGL | A starts a solo round. Move with the left stick and aim with the right. Hold RT to pack, release to throw. |
| 3 | [ENT Neck Dissection – Surgical Anatomy](https://meshy.land/games/ent-neck-dissection-surgical-anatomy-xk34wvlnvxid) | v1 | 478 | WebGPU | A starts playback. Use the D-pad to step, X for labels, RT + right stick to orbit and LT + right stick to pan. |
| 4 | [Neon Air Hockey](https://meshy.land/games/neon-air-hockey-b5xlkztkiiwx) | v1 | 454 | WebGPU | A opens the official lobby. Both people sign in, one hosts and the other follows the invitation. |
| 5 | [8 Seconds](https://meshy.land/games/8-seconds-s3ynx3jy3qcg) | v5 | 445 | WebGPU | A opens the gate. Balance with the left stick or D-pad. Press A to close results and A again to retry. |
| 6 | [Nocturna](https://meshy.land/games/nocturna-5ekur3242sm7) | v1 | 405 | WebGPU | Reserve metadata only. The APK omits this title. |

The `games` array preserves ranks 1–4. The [official Neon Air Hockey listing](https://api.meshy.ai/web/public/3d-games/games/neon-air-hockey-b5xlkztkiiwx) requires a room and two players. A public play URL does not grant a seat or supply a multiplayer host. ThreeRT leaves authentication and invitations to the official site. It does not join rooms, substitute a bot or time the lobby. The APK includes rank 5 from `supplemental` and hand-picked titles from `pinned`. Catalog refreshes keep these pins separate from the ranking.

The fifth solo title is [Neon Coast](https://meshy.land/games/neon-coast-z2eikiyl4tnx) v2 by robin. Press A to start. Steer with the left stick, accelerate with RT, brake with LT, drift with X and boost with Y. Auto uses this revision's [recommended visual limits](tuning/coast.ts) and adapts pacing as you play. Without a matching profile, the same renderer chooses general adaptive limits. On Android hosts without Web Audio convolution, the reverb branch is silent and any parallel dry signal stays connected.

Each profile also declares the title's `input`: whether it plays with a controller, by touch or both, and what each needs. All five solo titles and the lobby play both ways. Snowball's aim needs a right stick, so a D-pad-only device cannot play it without a touchscreen. `node android/catalog/admit.ts` prints the matrix ([Input capabilities](../INPUT.md)).

## How a hosted project starts

The APK contains the catalog, controller mappings, one verified plan per playable entry and optional [visual profiles](./tuning/profiles.json). The room-only listing opens the publisher lobby and needs no native plan. Publishers host the source modules and game assets. The first launch needs network access. The Android client can reuse eligible public responses in its private cache. A cached project may still need additional assets or revalidation.

1. [Plan generation](../tools/prepare.ts) reads the versioned HTML and follows same-version JavaScript imports in memory, including literal dynamic imports. The [planner](../tools/plan.ts) parses the syntax tree and records SHA-256 digests, module dependencies, UTF-16 lengths and structural edit ranges. It rejects unfamiliar renderer graphs, escaping imports and remaining direct GL context creation. The [plan cache](../tools/plan-cache.ts) checks the origin, entry and full plan against [plans.sha256](./plans.sha256). The Android host opens only the selected game's plan.
2. The Android resource client checks executable module bytes against their digests, including lazy imports. The document can vary by region. The native player uses it for markup and evaluates only the planned modules. The Chromium harness additionally checks the HTML digest. [The loader](../runtime/modules.ts) rejects unknown imports, cyclic static imports, invalid lengths and conflicting offsets.
3. The migrated WebGL entries (such as Snowball) use Three r187's WebGPU renderer, shared render targets, WebGPU environment-map generation and registered light nodes. The [material adapter](../runtime/materials.ts) translates the reviewed GLSL operations and material injection points into Three.js Shading Language (TSL). Point sprites use instanced quads. Asynchronous target reads restore GL row order. Existing WebGPU projects retain their own Three and TSL types. The planner removes their GL backend and disables renderer fallback. **Normal play has no WebGL rendering path.**
4. Unsupported shader translation in a pinned title raises an error. A changed executable, unknown renderer or failed WebGPU setup requires investigation before play. Treat any reported fallback, lost context, GPU validation error or stalled canvas as an invalid comparison. The generic unpinned shader fixtures deliberately exercise separate fallback diagnostics.

The PocketJS library handles selection. A transparent WebView presents inert HUD markup and relays touch and layout. It does not execute the native game's render loop. Small 2D widgets update separately. A large 2D result card that calls `toBlob` gets a bounded preview once attached. Card display does not imply recording, sharing or media export support.

## Visual differences

**Auto**, **Quality** and **Performance** can all vary the backing resolution. Auto takes the recommended preset from the matching profile. Quality favors detail and Performance favors motion. All three can run without a profile. See [adaptive rendering](../HANDHELD.md) for workload detection, limits and fallback behavior. Reduced geometry, simpler shadows, fewer multisamples and display-space transparency can all change the image. Match the actual backing size and effects before treating two runs as equal quality.

- **Derby** culls individual instances and groups compatible adjacent draws. The faster lighting path reuses the sky capture and interpolates diffuse arena lighting. Approximating the ACES and sRGB transfer can shift saturated colors and highlights.
- **Snowball and 8 Seconds** use selective geometry reduction. Eligible materials use cheaper lighting. The fast riding profile simplifies coat and arena texture detail.
- **ENT** decodes normalized, interleaved animation attributes into packed floating-point values before the published deformation code takes its working copies. This fixes large triangles during later steps. Exclude a visibly malformed source view from equal-image comparisons. The fast profile batches compatible static surfaces, protects boundaries when reducing static geometry and simplifies fine grain, bump and roughness detail. The animated channels retain their full vertex layout.

## Reproduce the checks

Run from the repository root with Node 24, both sets of dependencies installed and a WebGPU-capable Chromium. Set `TRT_CHROMIUM` to the executable if Playwright's default browser is unavailable.

```sh
node --test android/catalog/test/*.test.ts
node_modules/.bin/tsc -p android/catalog --noEmit
node android/catalog/test/browser.ts
```

The following checks use public GETs. Each browser trial uses a fresh context, blocks WebSockets, rejects scripts outside the plan and limits requests to the published version directory.

```sh
node android/tools/prepare.ts
node android/catalog/test/browser.ts --live --both
node android/catalog/test/browser.ts --live --rapid --check-lod-pixels
node android/catalog/test/browser.ts --live --rapid --check-batch-pixels
node android/catalog/test/browser.ts --live --rapid --check-anatomy --height=540
```

The library's Y action tests the native renderer. The publisher baseline is a separate developer tool. A debuggable build can run the published entry in an instrumented Android WebView. Browser `--both` checks the published entry and the migrated plan in turn. Browser `--webgl-reference` hides WebGPU only in the reference context to exercise the publisher's GL path. The release build omits the reference launcher and its instrumentation.

Both hosts use [the same controller adapter](./pad.ts) and [trial sequence](./trial.ts). A trial waits for a changed dip counter, consumed boost, snowball charge and release, an advancing timeline after model preparation, a live ride after the gate opens, or a running race clock with positive speed in Neon Coast. Manual input interrupts automation. The reference records intervals between drawn frames, backend and actual canvas size. It has no native GPU timer. Exclude diagnostic probes and mismatched or changing backing sizes from fixed-size comparisons.

### Verified scope

| Environment | Checks that passed | Limits |
| --- | --- | --- |
| Mac, Node and Chromium | Catalog tests, type checking and plan verification. The original five solo entries reached active play in both browser paths. Generated shader fixtures covered orientation, alpha, uniform changes and target readback. Same-pose checks covered geometry reduction and ENT batching. | Chromium runs ES module wrappers. Browser results cannot establish handheld performance. |
| Mac, extended interaction checks | Snowball completed a solo match, restarted, charged and threw again. ENT checks followed six animated surfaces through the later deformation. The native JavaScriptCore host also exercised a synthetic 2D result preview. | These checks did not save or share media or enter a multiplayer room. |
| Android handheld | The five solo titles reached their native trial gates. A device capture confirmed corrected ENT geometry in step 4. Publisher WebView trials completed for Derby, Snowball and 8 Seconds using WebGL2. | ENT lost the WebGL context in the tested WebView, leaving no valid publisher result. A successful desktop run cannot replace a missing device baseline. |

## Refreshing the snapshot

`node android/catalog/discover.ts` prints a fresh ranking. After reviewing the public versions and controls, use `node android/catalog/discover.ts --write` to refresh the catalog. Review the entries, plan generation and optional adapters before running `node android/tools/prepare.ts --update-lock`. Review both changes together. Use `--check` for online verification without writes, `--ensure` to fill missing or invalid cached plans, or `--offline` to check an existing cache. Discovery stops for incomplete counts across linked cards, unknown engines, missing controller profiles, changed versions or changed solo availability. Check [profiles.ts](./profiles.ts), the launch steps, the title's `input` ([Input capabilities](../INPUT.md)) and the active-play signal before admitting a new revision. Re-run the checks above after refreshing.
