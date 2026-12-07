# ThreeRT vs three.js in a WebView: results

The same three.js r187 bundles (`out/scenes/<scene>/app.js`, byte for byte) in three kinds of app:

- **ThreeRT**: the native shell (`mobile/`). JavaScriptCore + WebGPU over wgpu, no WebView.
- **WebView, minimal**: a hand-written WKWebView / Android WebView app serving the files from the app itself.
  The best case for a WebView.
- **Capacitor 9**: the usual way three.js apps are packaged for the stores.

Method, definitions and the harness: [README.md](README.md). Times are ms since the OS started the
process; *first frame* is the `requestAnimationFrame` after the first frame that shows the whole scene
(the helmet loaded). Every app ran in the same harness run, interleaved launch by launch.

## iOS Simulator (iPhone 17 Pro, iOS 27.2, Apple M3 Max), 2026-12-07

Run `out/results/2026-12-07T04-05-09.json`: one first launch, then 10 cold launches per app, with the nine apps
interleaved launch by launch. An earlier run on a loaded Mac (`2026-12-07T03-41-07.json`, load average 100–250)
put them in the same order.

| scene | app | renderer | download MB | installed MB | first launch after install | cold first frame, median (p90) | script starts (median) | memory MB | CPU | JS per frame (avg / p95) |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| cube | **ThreeRT** | WebGPU | 2.03 | 5.31 | **1456** | **683** (888) | **567** | **51** | **17 %** | 0.7 / 1.1 |
| cube | WebView, minimal | WebGL2 | **0.24** | **0.91** | 2873 | 1571 (2103) | 1480 | 92 | 25 % | 0.6 / 1.0 |
| cube | Capacitor | WebGL2 | 1.36 | 4.28 | 2487 | 1198 (2038) | 1131 | 99 | 26 % | 0.5 / 1.0 |
| helmet | **ThreeRT** | WebGPU | 5.44 | 9.18 | **2166** | **987** (1276) | **573** | **171** | **17 %** | 0.8 / 1.1 |
| helmet | WebView, minimal | WebGL2 | **3.64** | **4.78** | 4431 | 1909 (2793) | 1335 | 195 | 26 % | 0.6 / 1.0 |
| helmet | Capacitor | WebGL2 | 4.76 | 8.15 | 4545 | 1834 (2842) | 1312 | 202 | 27 % | 0.6 / 1.0 |
| game | **ThreeRT** | WebGPU | 2.06 | 5.40 | **2021** | **818** (996) | **617** | **79** | **55 %** | 6.4 / 8.6 |
| game | WebView, minimal | WebGL2 | **0.26** | **1.01** | 4439 | 1255 (2083) | 1137 | 129 | 64 % | 6.1 / 8.0 |
| game | Capacitor | WebGL2 | 1.39 | 4.38 | 4835 | 1714 (2171) | 1541 | 134 | 75 % | 7.3 / 9.5 |

What it says:

- **First frame: ThreeRT is 1.5–2.3× sooner cold, and 2.0–2.4× sooner on the first launch after install.** Its
  script starts 0.5–0.9 s earlier: there is no WebContent process to launch and no page to load. Its first
  frame then spends about 100–200 ms in three.js (node materials built to WGSL) and 10–30 ms making shaders and
  pipelines.
- **Memory: 12–44 % less.** A WebView app is the app process plus WebKit's WebContent, GPU and Networking
  processes.
- **CPU while animating: 13–36 % less.**
- **The WebViews ran WebGL2.** `navigator.gpu` exists in the simulator's WKWebView but `requestAdapter()`
  returns null, so three.js fell back to its WebGL2 backend. ThreeRT ran WebGPU.
- **Size: the WebView wins.** ThreeRT's shell adds 1.7–1.8 MB of download, because the WebView is the system's.
  JavaScriptCore is the system's too, so the shell is wgpu, naga, PocketJS and the runtime (`threert size
  ios`). The lean shell, without PocketJS, is for apps that have no interface.
- **JS per frame is the same here, and the simulator flatters ThreeRT.** The simulator's in-app
  JavaScriptCore has a JIT. An iPhone app's does not, but WKWebView keeps its JIT on a device. The game's
  physics runs in JS every frame, so it will cost several times more under ThreeRT on a phone. Startup
  barely notices the missing JIT: on macOS the three.js helmet reaches its first frame 437–442 ms after
  launch interpreter-only, against 367–467 ms with JIT.

**Not measured yet: real phones.** Absolute numbers from a simulator do not stand in for an iPhone. The
`ios-device` path of `run.ts` is written but has not run.

## Android emulator (pixel_7 profile, Android 15, WebView 124, Apple M3 Max), 2026-12-07

Run `out/results/2026-12-07T04-37-03.json`, on a quiet Mac (load average 5): one first launch, then 10 cold
launches per app, interleaved. ThreeRT ran the lean shell and the shipped JavaScriptCore (`android/jsc`
`small-nowasm`: LLInt, Baseline and DFG JIT, built `-Oz`). Download sizes are in the next section.

| scene | app | renderer | cold first frame, median (p90) | script starts (median) | first launch after install | memory MB | CPU | frame avg / p95 | JS per frame (avg / p95) |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|
| cube | **ThreeRT** | WebGPU (Vulkan) | **220** (226) | **64** | **227** | **77** | 28 % | 16.7 / 18.3 | 0.8 / 1.4 |
| cube | WebView, minimal | WebGL2 | 267 (277) | 169 | 536 | 135 | 26 % | 16.7 / 16.7 | 0.4 / 0.7 |
| cube | Capacitor | WebGL2 | 287 (291) | 188 | 308 | 142 | 25 % | 16.7 / 16.8 | 0.4 / 0.7 |
| helmet | **ThreeRT** | WebGPU (Vulkan) | 590 (602) | **69** | 1275 | **216** | 32 % | 16.7 / 18.0 | 0.8 / 1.3 |
| helmet | WebView, minimal | WebGL2 | 587 (614) | 175 | 755 | 254 | 26 % | 16.7 / 16.7 | 0.4 / 0.8 |
| helmet | Capacitor | WebGL2 | 597 (613) | 186 | **595** | 264 | 25 % | 16.7 / 16.8 | 0.4 / 0.7 |
| game | **ThreeRT** | WebGPU (Vulkan) | **299** (312) | **68** | 714 | **112** | 71 % | 21.0 / 33.7 | 9.6 / 12.5 |
| game | WebView, minimal | WebGL2 | 415 (431) | 177 | 488 | 158 | 61 % | **16.7 / 16.7** | 5.9 / 7.5 |
| game | Capacitor | WebGL2 | 417 (431) | 187 | **430** | 164 | 59 % | **16.7 / 16.7** | 5.8 / 7.4 |

What it says:

- **The page starts about 110 ms sooner** (no Chromium to load and start), and the cold first frame comes 1.2–1.4×
  sooner for the cube and the game. For the helmet it ties: loading the GLB and building the environment map
  take the time there.
- **Memory: 15–43 % less** (PSS of the app plus the WebView's renderer process).
- **The first launch after install favours the WebView on the heavier scenes.** ThreeRT compiles its Vulkan
  pipelines on that launch, while the WebView's GPU process brings a warm shader cache shared with other apps.
- **Per-frame JS is where Android's WebView wins.** In the game, which runs physics in JS every frame, it takes
  9.6 ms under ThreeRT and 5.9 ms under the WebView. Chromium's V8 has an optimizing JIT; this JavaScriptCore
  stops at DFG, without the FTL tier, which the size budget left out (+1.2 MiB zipped, 15–20 % on hot loops).
  The game drops frames under ThreeRT (21.0 ms average). JS-heavy games want their hot loops native: physics
  in Rust, which ThreeRT already has for its path tracer.
- The emulator runs Vulkan through gfxstream on the Mac's Metal, and the WebView runs GLES. A phone has to
  confirm all of this.

An earlier run (`2026-12-07T03-56-36.json`, the interim `-Os` engine with WebAssembly, a loaded Mac) put
ThreeRT's cold first frames at 182 / 536 / 251 ms.

## Sizes

What a store sends and what the phone keeps, in MB.

- ThreeRT: the **lean** shell (no PocketJS; the scenes have no interface) and, on Android, JavaScriptCore
  `small-nowasm` from `android/jsc`.
- iOS download: the .ipa.
- Android download: the APK with its native libraries compressed, which is what a store sends. The APK file
  itself stores them uncompressed so they load in place.

| scene | ThreeRT iOS | WebView minimal iOS | Capacitor iOS | ThreeRT Android | WebView minimal Android | Capacitor Android |
|---|---:|---:|---:|---:|---:|---:|
| cube | 1.67 | **0.24** | 1.36 | 8.06 | **0.24** | 1.30 |
| helmet | 4.92 | **3.64** | 4.76 | 11.46 | **3.64** | 4.71 |
| game | 1.70 | **0.26** | 1.39 | 8.09 | **0.26** | 1.33 |

Where ThreeRT's bytes go (download, MB):

| | iOS | Android |
|---|---:|---:|
| JavaScriptCore | 0 (the system's) | 5.22 |
| the shell's native code (wgpu, naga, the runtime; Android also text and image decoding) | 1.4 | 2.48 |
| runtime.js | 0.05 | 0.05 |
| three.js and the app (app.js) | 0.22 | 0.22 |

The WebView is part of the OS, so a WebView app carries only its page, and it wins on size. On iOS
ThreeRT costs about 1.4 MB more, because JavaScriptCore, CoreText and ImageIO are the system's.
On Android it costs about 7.7 MB more, because the app ships its own JavaScriptCore.

The levers left on Android:

- JavaScriptCore on the system's ICU: Android 12+ exposes ICU4C to the NDK.
- Text and images through Android's own Canvas and ImageDecoder instead of cosmic-text and image codecs:
  about 1 MB raw.
- No GLES backend in wgpu: PocketJS has to stop enabling wgpu's default features.
