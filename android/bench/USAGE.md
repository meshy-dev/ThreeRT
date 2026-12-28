# Collect Android gameplay benchmarks

Use Python 3.9+ and [adb](https://developer.android.com/tools/adb) on macOS or Linux with the matching **development APK** already installed. Unlock the device and leave the controls untouched. The runner cold-starts and stops the selected package, preserving its data and caches. It defaults to `dev.threert.play`. Use `--preview` for a [parallel installation](../SETUP.md) of `dev.threert.preview`. The app needs access to the catalog content. No screenshots are taken.

From the repository root, inspect the plan or run a short comparison.

```sh
python3 android/bench/run.py --dry-run --display --cooldown 10
python3 android/bench/run.py --preview -s SERIAL --games coast --variants auto pace30 pace60 --heights 720 --rounds 1 \
  --display --battery --cooldown 10 --timeout 230 --warmup 1000 --duration 10000
python3 android/bench/run.py -s SERIAL --games snowball coast --variants web original mobile \
  --heights 720 --rounds 2 --seed 71523 --warmup 3000 --duration 12000 \
  --display --cooldown 10 --out out/android-bench/paired
python3 android/bench/run.py --games snowball --variants handheld-stock handheld auto \
  --heights 720 --rounds 2 --duration 60000 --display --cooldown 10 --battery --out out/android-bench/gameplay
python3 -B -m unittest discover -s android/bench -p 'test_*.py'
```

Omit `-s SERIAL` with one connected device. The default plan samples one solo title per source renderer at 720p across four variants for two rounds. It prefers declarative trials. Use `--games` to select an explicit list. Each round shares one seed across every title, height and variant. The order reverses on even rounds and rotates across titles and round pairs. The seed controls `Math.random`. It cannot synchronize game clocks or network loading.

| Variant | Runtime | Preset | Tuning | Size |
| --- | --- | --- | --- | --- |
| `web` | Publisher's three.js in WebView | original | stock | fixed |
| `web-opt` (opt in) | WebView with the portable optimizer | original | stock | fixed |
| `original-opt` (opt in) | ThreeRT Vulkan with the same optimizer | original | handheld | fixed |
| `stock` | ThreeRT Vulkan | original | stock | fixed |
| `original` | ThreeRT Vulkan | original | handheld | fixed |
| `handheld` | ThreeRT Vulkan | rapid if the last GPU step requests performance rasterization, otherwise mobile | handheld | fixed |
| `handheld-stock` (opt in) | ThreeRT Vulkan | same as handheld | stock | fixed |
| `bridge` (opt in) | ThreeRT Vulkan | original | bridge | fixed |
| `handheld-bridge` (opt in) | ThreeRT Vulkan | same as handheld | bridge | fixed |
| `auto` (opt in) | ThreeRT Vulkan | recommended or mobile | handheld with matching profile | adaptive pacing and size |
| `generic` (opt in) | ThreeRT Vulkan | mobile | handheld with profiles bypassed | same controller as Auto |
| `pace30` (opt in) | ThreeRT Vulkan | quality or mobile | handheld with matching profile | adaptive, internal 30 Hz budget |
| `pace60` (opt in) | ThreeRT Vulkan | performance or mobile | handheld with matching profile | adaptive, internal 60 Hz budget |

Compare the [portable optimizer](../optimizer/README.md) at a matched drawing-buffer size. The collector requires an explicit `optimizerAttached` receipt for each opt-in sample. A renderer may still use the full pipeline. Check the rendered scene, interaction and size before comparing frame times.

```sh
python3 -B android/bench/run.py --preview --dry-run --variants web web-opt original original-opt --rounds 2
```

Use `stock` vs `original` or `handheld-stock` vs `handheld` to isolate host tuning at matched graphics and size. The latter pair uses the same fixed handheld preset at both tuning levels. Use `--variants` with other native presets listed by `--help`. Keep changes in quality, shadows or effects separate from host speedups. The WebView reference may use WebGL2 or WebGPU. Record the actual backend.

The `bridge` tuning keeps the optimized native WebGPU bridge and bypasses the retained scene renderer. Compare `bridge` with `original`, or `handheld-bridge` with `handheld`, to measure what the retained path adds at identical graphics settings. Compare `stock` with `bridge` or `handheld-stock` with `handheld-bridge` for the earlier bridge optimizations alone.

The launcher’s Y test follows the selected graphics preference. The CLI names `auto`, `pace30` and `pace60` correspond to Auto, Quality and Performance. Use `generic` to measure the fallback without the game adapter. A thermal or display limit may lower the effective target. Neon Coast starts measuring once the race clock advances and the car moves. Its input holds the accelerator and steers right at 5.82–6.64 s. The example includes the first turn. Inspect `metrics.activitySamples` for the visible clock in ms, speed and frame count. A collision or result screen can stop the car or the clock. The raw measurements include those intervals. Report them separately when evaluating moving gameplay.

The `auto` trial sends `--es baseline auto` to exercise the gameplay controller with the same scripted input. It can change render size and target 30 or 60 FPS as load, thermal status and refresh rate vary. Compare its delivery against its stated targets and report the time spent at each size. A lower pixel count, a different frame budget or a different thermal starting point makes a direct FPS ratio unsuitable for attributing an engine speedup.

- `--heights` accepts 540, 720, 900 and 1080. Warmup and duration are milliseconds. Cooldown and additional load timeout are seconds, defaulting to 5 and 150.
- `--passes` appends separate native profiling attempts. Exclude these from normal cadence comparisons. `--battery` records battery temperature in °C before and after each attempt when available.
- `--no-run-id` supports older builds with matching revision and timing fields. It requires a changed metrics file, a newer device timestamp and an active gameplay flag or process-specific active trial message.

## Look into one page

A development build opens a project directly and takes switches for measuring. [push-package.ts](../tools/push-package.ts) puts a package from `threert package` on the device without publishing it.

```sh
node android/tools/push-package.ts out/package --repo threert/EdinburghRT -s SERIAL
adb -s SERIAL shell "am start -S -n dev.threert.play/.MainActivity --es game github.com/threert/EdinburghRT --ez offline true \
  --es boot '{\"frameLog\":true,\"gpuPasses\":true}'"
adb -s SERIAL exec-out run-as dev.threert.play cat files/trace.jsonl > trace.jsonl
```

`--ez offline true` opens the package on the device and never asks for the published one. `--es hybrid '{…}'` is merged into the project's `hybrid` block after the handheld's own, and `--es rtHeight 720` sets the drawable's height. `--es boot '{…}'` replaces any field of the launch, whole: `watts` is what the device can cool away, for the axes that ask (`needs` and `watts`, [docs/STATS.md](../../docs/STATS.md)). `tracing` needs all the options that should stay on ([HybridProfile.java](../app/src/dev/threert/play/HybridProfile.java)).

| Boot field | Effect |
| --- | --- |
| `frameLog` | One line per frame in `files/trace.jsonl`: `t` on the monotonic clock (as `logcat -v monotonic`) and the native counters. Prints the ray tracing statistics to the log every four seconds. |
| `gpuPasses` | GPU time of every labelled pass, in the same file. Times every frame, which costs a little itself. |
| `phases` | Script time of a frame by part, to the log. |
| `script` | JavaScript that runs before the page. |
| `tracing` | The renderer's options for this device. |
| `frameRate`, `frameLatency` | The steady rate, and the swapchain's pictures in flight (1 to 4). |
| `renderWorker` | `false` encodes and submits on the page's own thread. |
| `cores` | `false` leaves the page's core to the scheduler. |
| `gpuClock`, `visibilityRoom` | `false` turns off what `docs/RUNTIME.md` describes under these names. |

A lost device says why in the kernel's log, where the build allows reading it: `adb shell dmesg | grep -iE "kgsl|gmu"`.

## Read results

Each run uses a new directory under `out/android-bench/` unless `--out` selects an empty destination. `manifest.json` contains the plan and catalog and collector hashes. `samples.jsonl` has one row per attempt. Paths are relative to the run directory.

Each sample directory contains `sample.json` with the exact launch arguments and validation status. `metrics.json` preserves the host response, including rejected or malformed responses. A missing response has a null `metricsPath`. Use only `status == "valid"` with matched game, revision, height, round and seed. A failed attempt has an explanation and no inferred frame rate. Only a valid attempt receives `summary.json` and a `summaryPath`.

The runner checks run identity, activity foreground, controller-confirmed gameplay, renderer and material fallback, cadence and requested duration. Fixed samples must match the requested dimensions throughout. Adaptive trials require `adaptive=true`, `fixed=false`, a matching launch preference (`targetFps` of 0, 30 or 60) and per-frame width, height, target, thermal and ADPF fields. When measured GPU work exceeds the frame period and the controller sees missed deadlines at 324p, `pace30` can drop to 288p. `auto` and `pace60` can reach 270p. Every size must be an exact 16∶9 step from `FrameBudget` within the cap. The final backing must match the final measured frame. Changes within the interval require `changedSize=true`.

## Interpret the summary

`display.windowFps` counts actual presents during the application's timed interval, excluding its left endpoint and including its right endpoint. `windowLongestMs` clips a stall at those boundaries. `display.fps` and `longestMs` retain both complete bracketing intervals. Check `leadMs` and `tailMs` for loading stalls outside the timed window. Both rates require complete SurfaceFlinger coverage.

Adaptive recordings include the GPU and CPU step indices used for each submission. `profiles` groups those pairs by frame count, elapsed time, time share and submission FPS. `profileChanges` counts transitions between measured frames. The pair `(-1, -1)` means no ladder was active. Older recordings without both columns return an empty distribution. Compare step indices only within the same manifest revision and inspect `resolutions`, `targets` and the display capture alongside them.

With `--display`, a complete SurfaceFlinger capture also produces `display.minimumPresents1s`. This is the fewest new buffers presented in any full sliding second inside the timed window. Samples shorter than one second yield null. Use it alongside display FPS and tail latency when checking a minimum rate.

These are submitted-frame intervals. A submission can be delayed or dropped before display. The runner cannot verify screen scanout or input-to-display latency. Use `summarize(report, sample)` in `run.py` to recompute a summary from host metrics and the corresponding plan or valid sample. It reruns data validation. The collector checks transport freshness and foreground separately.

- `fps` divides the frame count by elapsed seconds. `p50Ms`, `p95Ms`, `p99Ms` use nearest rank. `longestMs` includes stalls. `onePercentLowFps` is the reciprocal of the mean interval in seconds for the slowest `ceil(count / 100)` frames. Short trials may contribute only one frame to this value.
- `misses` counts intervals beyond the rounded-up nanosecond period at nominal `30`, `60` and, for adaptive trials, each frame’s `target`. `lateCount` and `latePct` apply the controller’s 1.2× threshold using integer nanoseconds. Strict misses can include minor jitter and fractional refresh rates.
- `windows` end on the first submission at least one second after the window began. A partial tail has `complete=false`. `resolutions`, `targets`, `thermal` and `adpf` assign intervals to the state on the ending row. Each group reports frame count, elapsed ms, time share and FPS. Thermal −1 and refresh 0 mean unknown. ADPF 1 means an active hint session. A target or hint does not establish achieved performance.
- Native `alignment.json` joins delayed GPU results to the source frame by vsync token. For index `i`, `gpuNs[i]` is device time and `passIndices[i]` addresses `metrics.passSamples`. Missing observations are null. The `gpu` summary reports matched samples, missing frames (including unsampled frames) and unmatched readbacks such as warmup tokens. Its percentiles use matched times only. `guest` summarizes CPU-side guest work. WebView lacks these native measurements and both fields are null.

Exit codes are 0 for all valid, 1 for rejected samples, 2 for setup or argument errors and 130 for cancellation.
