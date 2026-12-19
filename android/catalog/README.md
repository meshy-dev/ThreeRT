# Meshy Land catalog for ThreeRT

[Meshy Land](./sources.json) supplies five hosted games. The Android library shows this source by default on game handhelds. On other devices, turn it on in **Sources**. The native WebGPU renderer runs every entry. The launcher orders cards by `origin.rank` and uses 512 × 256 WebP images. Fall Line has an original illustration. The other cards use the corresponding Meshy Land listing images. GitHub and local projects remain independent of this source.

## Selection and controls

The reviewed [project manifests](./games/) supply the ordering, version and controller bindings. The library does not rerank at launch. The optional discovery tool reports upstream metadata for review.

| Order | Published title | Version | Players | Source | First steps on the handheld |
| ---: | --- | --- | ---: | --- | --- |
| 1 | [Lockdown](https://meshy.land/games/lockdown-d55e4ntuy2hc) | v2 | — | Meshy Land | Deploy into a solo sector wave. Move with the left stick, aim with the right stick, fire with RT and reload with X. By touch, the page's own stick, look drag and buttons. |
| 2 | [Neon Coast](https://meshy.land/games/neon-coast-z2eikiyl4tnx) | v2 | — | Meshy Land | A starts a three-lap time attack. Steer with the left stick, accelerate with RT, brake with LT, drift with X and boost with Y. |
| 3 | [Brick Siege](https://meshy.land/games/brick-siege-zozr75j4j4cb) | v1 | — | Meshy Land | Aim with the right stick or touch, launch projectiles with RT or A, orbit with the left stick and swap ammo with Y. |
| 4 | [Snowball Showdown](https://meshy.land/games/snowball-showdown-aziya2emdfxl) | v9 | 486 | Meshy Land | A starts a solo round. Move with the left stick and aim with the right. Hold RT to pack, release to throw. |
| 5 | [Fall Line](https://meshy.land/games/fall-line-x34scp663a2r) by YorgLas | v1 | — | Meshy Land | Press A to enter, choose Time Trial, then select Wildwood Trail, Madeira or Whiteout with the D-pad and A. Steer with the left stick. Hold RT to pedal, LT for the rear brake, LB for the front brake and RB to tuck. A jumps, X recovers, Y changes the camera. |

Fall Line opens the publisher’s versioned page. Its module, separate UI files and worker are verified against the release plan. The client downloads the game and course assets at runtime. The page polls a standard controller and displays its own pedals, jump and steering buttons in touch mode. Start pauses, Select toggles the route map, R3 toggles the HUD and L3 opens the ThreeRT menu. The second display opens the controls guide with Map, HUD, Recover and Pause shortcuts. The timed trial checks the visible HUD, moving timer and nonzero speed after the start gate.

Demolition Derby Smash, ENT Neck Dissection and 8 Seconds left the library on 2026-12-18, and the offline Orbit Foundry sample with them. The sample's code stays for the native tests. Lockdown and Brick Siege still load the WebGPU builds made for ThreeRT (`origin.playUrl` on threert.dev), not the versions currently on their Meshy Land pages. Lockdown v2 adds the page's own touch controls ([threert/lockdown#3](https://github.com/threert/lockdown/pull/3)); before it, a phone had nothing to play it with. Brick Siege is v1.

Each `threert.json` manifest declares the title's `input` capabilities, declarative `controls` / `guide`, dual-axis `quality` ladder (`gpu` × `cpu`) and `trial` specification. All five hosted solo titles play with a controller, by touch, or with a keyboard and a mouse (the desktop clients). Snowball Showdown, Lockdown and Fall Line need analog sticks in controller mode, so a D-pad-only device plays them by touch when a touchscreen is present. `node android/catalog/admit.ts` prints the matrix ([Input capabilities](../INPUT.md)). A manifest may set its own `splash` ([cli/README.md](../../cli/README.md#splash)); its `image` is a PNG beside the manifest, and the build packs it as `assets/splash/<slug>.png`. Without one, the title starts with the ThreeRT mark ([Starting a title](../MENU.md#starting-a-title)).

## How a hosted project starts

The APK contains the catalog, controller mappings, one verified plan per playable entry and the optional [quality ladder](../HANDHELD.md#one-quality-contract) from each manifest. The room-only listing opens the publisher lobby and needs no native plan. Publishers host the source modules and game assets. The first launch needs network access. The Android client can reuse eligible public responses in its private cache. A cached project may still need additional assets or revalidation.

1. [Plan generation](../tools/prepare.ts) reads the versioned HTML and follows JavaScript imports in memory, including literal dynamic imports. The [graph planner](../tools/graph.ts) resolves exact names and longest-prefix mappings from a same-origin import map, then pins every executable dependency. The [planner](../tools/plan.ts) parses the syntax tree and records SHA-256 digests, module dependencies, UTF-16 lengths and structural edit ranges. It rejects unfamiliar renderer graphs, escaping imports and remaining direct GL context creation. The [plan cache](../tools/plan-cache.ts) checks the origin, entry and full plan against [plans.sha256](./plans.sha256). The Android host opens only the selected game's plan.
2. The Android resource client checks executable module bytes against their digests, including lazy imports. The document can vary by region. The native player uses it for markup and evaluates only the planned modules. The Chromium harness additionally checks the HTML digest. [The loader](../runtime/modules.ts) rejects unknown imports, cyclic static imports, invalid lengths and conflicting offsets.
3. The migrated WebGL entries (such as Snowball) use Three r187's WebGPU renderer, shared render targets, WebGPU environment-map generation and registered light nodes. The [material adapter](../runtime/materials.ts) translates the reviewed GLSL operations and material injection points into Three.js Shading Language (TSL). Point sprites use instanced quads. Asynchronous target reads restore GL row order. Existing WebGPU projects retain their own Three and TSL types. The planner removes their GL backend and disables renderer fallback. **Normal play has no WebGL rendering path.**
4. Unsupported shader translation in a pinned title raises an error. A changed executable, unknown renderer or failed WebGPU setup requires investigation before play. Treat any reported fallback, lost context, GPU validation error or stalled canvas as an invalid comparison. The generic unpinned shader fixtures deliberately exercise separate fallback diagnostics.

The PocketJS library handles selection. A transparent WebView presents inert HUD markup and relays touch and layout. It does not execute the native game's render loop. Small 2D widgets update separately. A large 2D result card that calls `toBlob` gets a bounded preview once attached. Card display does not imply recording, sharing or media export support.

## Visual differences

**Auto**, **Quality** and **Performance** can all vary the backing resolution. Auto selects the initial step from the hardware tier and the manifest ladder, then adapts to measured load. Quality favors detail and Performance favors motion. All three can run without a profile. See [adaptive rendering](../HANDHELD.md) for workload detection, limits and fallback behavior. Reduced geometry, simpler shadows, fewer multisamples and display-space transparency can all change the image. Match the actual backing size and effects before treating two runs as equal quality.

- **Snowball** uses selective geometry reduction. Eligible materials use cheaper lighting.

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
```

Use `--check-batch-pixels` only for projects declaring static batching. Offline fixtures cover [rotation kernels](../tests/rotation.test.ts) and [batching](../tests/batching.test.ts) independently of the current roster.

The library's Y action tests the native renderer. The publisher baseline is a separate developer tool. A debuggable build can run the published entry in an instrumented Android WebView. Browser `--both` checks the published entry and the migrated plan in turn. Browser `--webgl-reference` hides WebGPU only in the reference context to exercise the publisher's GL path. The release build omits the reference launcher and its instrumentation.

Both hosts use [the same controller adapter](./pad.ts) and [trial sequence](./trial.ts). An active trial requires a guest signal or the conditions declared in the manifest. Manual input interrupts automation. The reference records intervals between drawn frames, backend and actual canvas size. It has no native GPU timer. Exclude diagnostic probes and mismatched or changing backing sizes from fixed-size comparisons.

### Historical checks on earlier releases

| Environment | Checks that passed | Limits |
| --- | --- | --- |
| Mac, Node and Chromium | Catalog tests, type checking and plan verification. The original five solo entries reached active play in both browser paths. Generated shader fixtures covered orientation, alpha, uniform changes and target readback. Same-pose checks covered geometry reduction and ENT batching. | Chromium runs ES module wrappers. Browser results cannot establish handheld performance. |
| Mac, extended interaction checks | Snowball completed a solo match, restarted, charged and threw again. ENT checks followed six animated surfaces through the later deformation. The native JavaScriptCore host also exercised a synthetic 2D result preview. | These checks did not save or share media or enter a multiplayer room. |
| Android handheld | The five solo titles reached their native trial gates. A device capture confirmed corrected ENT geometry in step 4. Publisher WebView trials completed for Derby, Snowball and 8 Seconds using WebGL2. | ENT lost the WebGL context in the tested WebView, leaving no valid publisher result. A successful desktop run cannot replace a missing device baseline. |

## Refreshing the snapshot

`node android/catalog/discover.ts` prints metadata for matching listings. Review each published version, entry digest, controls, [input capabilities](../INPUT.md), quality steps and active-play signal before editing the corresponding manifest. Run `node android/tools/prepare.ts --update-lock` and review the manifest and plan changes together. Use `--check` for online verification without writes, `--ensure` to fill missing or invalid cached plans, or `--offline` to check an existing cache. Re-run the checks above after refreshing.
