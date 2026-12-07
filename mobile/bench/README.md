# three.js mobile bench: WebView shells vs native shells

The same three.js r187 app, packaged the way three.js developers ship to phones today (offline
inside a WebView), measured for package size, cold first-frame time, frame interval, memory and
CPU. ThreeRT's native shells (three.js on JavaScriptCore + WebGPU over wgpu) plug into the same
harness through app descriptors and the same `[bench]` log lines.

```
scenes/<id>/main.ts      cube, helmet, game: plain three.js (three/webgpu, WebGPURenderer)
scenes/shared/           the bench marks (bench.ts) and the first import (start.ts)
scenes/index.html        the page every WebView loads
shells/ios-minimal/      Objective-C UIApplication + one WKWebView, built with xcrun clang (no Xcode project)
shells/android-minimal/  one Java Activity + android.webkit.WebView, built with javac/d8/aapt2 (no Gradle)
shells/capacitor/        a standard Capacitor 9 project (ios/, android/), see capacitor.config.ts
build.ts                 builds scenes and shells into out/, writes out/apps.json
native.ts                ThreeRT's apps from the same out/scenes bundles, writes out/native.json
run.ts                   installs, launches and measures apps; writes out/results/<time>.{json,md}
RESULTS.md               the measurements so far
```

The full comparison, WebView and native interleaved in one run:

```sh
node build.ts all && node native.ts          # 12 WebView apps, 6 ThreeRT apps
node -e 'const a=require("./out/apps.json"),n=require("./out/native.json");require("fs").writeFileSync("out/all.json",JSON.stringify([...a,...n]))'
node run.ts --apps out/all.json --boot --runs 10 --full-runs 3
```

## Scenes

Each scene is ordinary three.js a web developer would write: `import * as THREE from "three/webgpu"`,
`new THREE.WebGPURenderer({ antialias: true })` (it falls back to its WebGL2 backend where WebGPU is
missing), `setPixelRatio(devicePixelRatio)`, `setSize(innerWidth, innerHeight)`, the canvas appended
to `document.body`, `setAnimationLoop`, a resize handler and pointer events on the canvas. Assets
are fetched by relative URL. No DOM UI except the `game` HUD.

| id | what | bundle (`app.js`, minified) | total |
|---|---|---:|---:|
| `cube` | one rotating `MeshStandardMaterial` box, hemisphere + directional light; drag to spin | 820 KB | 0.82 MB |
| `helmet` | DamagedHelmet (unmodified, `assets/DamagedHelmet.LICENSE.md`: CC BY-NC 4.0 parts) via `GLTFLoader`, `RoomEnvironment` PMREM, `OrbitControls` (touch orbit, auto-rotate) | 915 KB | 4.69 MB |
| `game` | 300 crates drop onto a platform and pile up (cannon-es, plain JS; one `InstancedMesh`, shadows); tap throws a ball; score HUD | 912 KB | 0.91 MB |

`node build.ts scenes` bundles each with esbuild (IIFE, minified, es2022) into
`out/scenes/<id>/{index.html,app.js,assets/}`. The three.js addons import bare `"three"`; the
build maps that to `three/webgpu`, as the three.js WebGPU examples do in their import map, so the
WebGL build (`three.module.js`, ~160 KB) is not bundled a second time.

The `game` scene steps the physics once per rendered frame (fixed 1/60 s) and uses a seeded
random generator, so every host does the same work per frame.

## Marks

Every scene calls `globalThis.__bench?.mark(name, extra?)`. The host installs `__bench` before the
bundle runs and logs **exactly one line per mark**:

```
[bench] <name> <ms since process start> <json extra or {}>
```

| mark | when | extra |
|---|---|---|
| `script` | first statement of the bundle (the first import of every scene) | `{}` |
| `first-frame` | at the top of the animation-loop callback after the first frame rendered with the whole scene (helmet loaded) | `{backend: "webgpu"\|"webgl2", width, height, dpr, navigatorGpu, secure}` |
| `frames` | after 300 more frames | `{n, avg, p95, jsAvg, jsP95}`: interval between animation-loop callbacks (ms), and time spent inside the callback (JavaScript + command submission, not GPU time) |

Process start: iOS `sysctl(KERN_PROC_PID).kp_proc.p_starttime`; Android
`Process.getStartElapsedRealtime()` against `SystemClock.elapsedRealtime()`. The WebView shells
take the time when the native side receives the message (one IPC hop after the JavaScript call).

How each shell bridges the mark:

* iOS minimal and Capacitor: a `WKUserScript` at document start defines `__bench`, which posts to a
  `WKScriptMessageHandler`; the handler prints the line to stdout and to the unified log
  (`os_log`). Capacitor: `BenchBridgeViewController` (in `ios/App/App/CapacitorView.swift`)
  installs both in `capacitorDidLoad()`, before Capacitor loads the page.
* Android minimal: a JavaBridge object (`addJavascriptInterface`) plus a two-line shim that the
  `shouldInterceptRequest` handler inserts at the top of `index.html`'s `<head>`; logcat tag `bench`.
* Android Capacitor: `BenchPlugin` (a local Capacitor plugin, registered before `super.onCreate`)
  adds the JavaBridge object and the shim through `WebViewCompat.addDocumentStartJavaScript`, the
  mechanism Capacitor uses for its own bridge.

## Shells

All shells load `index.html` from the app's own files, offline.

| shell | iOS | Android |
|---|---|---|
| minimal (best case) | `UIApplication` + `UIWindowScene` + one `WKWebView`; files served by a `WKURLSchemeHandler` on `app://localhost/` (what Capacitor does with `capacitor://localhost/`); black launch screen from the empty `UILaunchScreen` dictionary + `UIUserInterfaceStyle Dark`; `xcrun -sdk iphonesimulator clang`, `Info.plist`, ad-hoc `codesign` | one `Activity` + `android.webkit.WebView`; files served by `shouldInterceptRequest` on `https://appassets.androidplatform.net/` (no androidx); `javac --release 11`, `d8 --release`, `aapt2 link`, `zipalign -P 16`, `apksigner` with `out/keys/bench.keystore`; minSdk 26, targetSdk 35 |
| Capacitor 9.1.0 (typical case) | template project (SwiftUI app, SPM, Capacitor linked statically), `xcodebuild -configuration Release -sdk iphonesimulator` | template project, `./gradlew :app:assembleRelease` (R8 minify on, as the template ships), signed with the same keystore; compileSdk/targetSdk 37 |

One Capacitor project ships whichever scene `BENCH_SCENE` names (`capacitor.config.ts`); build.ts
runs `npx cap sync` per scene and passes the bundle id (`PRODUCT_BUNDLE_IDENTIFIER`) or
`-PbenchAppId` on the command line. Changes to the generated projects: `CapacitorView.swift`
(bench bridge), `BenchPlugin.java` + one line in `MainActivity.java`, and two lines in
`app/build.gradle` (`applicationId` from `-PbenchAppId`, `androidx.webkit` declared for the plugin;
Capacitor already ships it).

Bundle ids / packages: `dev.threert.bench.{min,cap}.{cube,helmet,game}`.

### Requirements

* Node 24 (runs `.ts` directly), Xcode 27.2, JDK 17 for the minimal Android shell (`javac` on
  PATH), JDK 21+ for Gradle (build.ts uses `/opt/homebrew/opt/openjdk`, JDK 26; override with
  `BENCH_GRADLE_JAVA_HOME`), Android SDK at `$ANDROID_HOME` (default
  `/opt/homebrew/share/android-commandlinetools`) with build-tools 36.0.0 and platform 36.
* `node_modules`: three 0.187.0 and esbuild come from the repository root's `node_modules`;
  `npm install` here adds Capacitor 9.1.0 and cannon-es 0.20.0.

Steps that need the network (once; everything after is offline): `npm install` (npm registry);
the first Gradle build (Gradle 9.8.2 distribution from services.gradle.org, AGP 9.4.1 and androidx
from Google Maven / Maven Central, and the Android SDK Platform 37, which AGP installs on its own
because the SDK licenses are accepted). The Capacitor iOS build needs no network (its Swift package
points at `node_modules/@capacitor/ios`). Nothing needs a sign-in: simulator builds are ad-hoc
signed and APKs are signed with a keystore made under `out/keys/`. Capacitor's CLI telemetry prompt
is skipped with `CI=1`.

## Build

```sh
cd mobile/bench
npm install
node build.ts all                 # scenes, ios-min, android-min, cap-ios, cap-android, out/apps.json
node build.ts scenes ios-min --scenes cube   # any subset of steps and scenes
```

Outputs: `out/apps/ios-sim/{min,cap}-<id>.app` and `.ipa` (zipped `Payload/`),
`out/apps/android/{min,cap}-<id>.apk`, `out/apps.json`.

## Run

```sh
node run.ts                                   # every app in out/apps.json on the "ThreeRT Bench" simulator and emulator-5580
node run.ts --platform android --runs 20 --drop-caches
node run.ts --apps my-native-apps.json --sim "ThreeRT Bench" --serial emulator-5580
node run.ts --boot                            # boot the simulator / the bench35 AVD (out/avd) first; shut down afterwards
node run.ts --report out/results/<time>.json  # print the markdown table again
```

| option | default | |
|---|---|---|
| `--apps <file>` | `out/apps.json` | descriptor array; relative paths resolve against the file's directory (`mobile/bench` for `out/apps.json`) |
| `--only <names>` / `--platform <list>` | all | filter by descriptor name / platform |
| `--runs <n>` | 10 | cold launches per app, after one first launch |
| `--full-runs <k>` | 3 | how many of the cold launches also wait for `frames` and sample memory and CPU (the first launch always does) |
| `--drop-caches` | off | Android: `sync; echo 3 > /proc/sys/vm/drop_caches` through `su` before each launch. iOS: not possible without root on the host |
| `--sim <udid or name>` | `ThreeRT Bench` | iOS Simulator for `ios-sim` apps |
| `--serial <serial>` | `emulator-5580` | adb device for `android` apps. The AYN Thor (`cc4997ef`) is refused unless `--allow-serial cc4997ef` |
| `--device <id>` | | devicectl device for `ios-device` apps |
| `--boot`, `--avd <name>`, `--avd-home <dir>`, `--boot-settle <s>` | `bench35`, `out/avd`, 60 | boot what is not running (then wait for the OS to settle), shut it down at the end |
| `--timeout <ms>`, `--settle <ms>` | 60000, 1500 | per-mark timeout; pause after terminating an app |

What it does, per platform: uninstall and install every app (measuring sizes), then launch them
round by round, interleaved (round 0 is each app's first launch after install, rounds 1..n are
cold launches), so drift on the host hits all apps alike. Before each launch the app is terminated
(`simctl terminate`, `am force-stop`). Results are saved after every round.

The simulator and emulator used here were made for this bench:
`xcrun simctl create "ThreeRT Bench" iPhone-17-Pro iOS-27-2`, and the AVD `bench35`
(`system-images;android-35;google_apis;arm64-v8a`, pixel_7, 4 GB, `hw.gpu.mode=host`) under
`out/avd` (`ANDROID_AVD_HOME`).

### What is measured

| metric | iOS Simulator | Android (emulator or device) |
|---|---|---|
| download size | `.ipa` = zipped `Payload/<app>.app` (`zip -r`, deflate) | the `.apk` |
| install size | sum of file sizes of the installed `.app` (`simctl get_app_container`) | `du -sk` of the `pm path` install dir (`base.apk` + `oat/`); `dumpsys diskstats` app size when listed |
| first launch | first launch after install (includes shader compilation and WebKit/WebView cache creation) | same |
| cold first frame | `first-frame` mark of each cold launch: median and p90 | same; plus `am start -W` TotalTime |
| frames | `frames` mark (median over the full launches) | same |
| memory | after `frames`: `footprint` phys_footprint of the app + the WebKit WebContent, GPU and Networking processes it spawned (children of the simulator's `launchd_sim` that appeared with the launch) | after `frames`: `dumpsys meminfo` TOTAL PSS of the app + its isolated WebView renderer (matched by the host app's uid in `dumpsys activity processes`) |
| CPU | cumulative CPU time (`ps`) of the same processes between the `first-frame` and `frames` marks, as percent of one core | `/proc/<pid>/stat` utime+stime, same window |

Every result carries the target (`where`: simulator, emulator or physical device; device model, OS,
WebView version, host CPU and load average).

## App descriptors

`run.ts` measures whatever the descriptor file lists. `build.ts` writes `out/apps.json` for the
WebView shells; a native ThreeRT shell plugs in with its own file:

```json
[
  {
    "name": "ios-threert-helmet",
    "platform": "ios-sim",
    "shell": "threert-native",
    "scene": "helmet",
    "id": "dev.threert.go.helmet",
    "app": "/path/to/ThreeRT.app",
    "download": "/path/to/ThreeRT.ipa"
  },
  {
    "name": "android-threert-helmet",
    "platform": "android",
    "shell": "threert-native",
    "scene": "helmet",
    "id": "dev.threert.go.helmet",
    "app": "/path/to/threert-helmet.apk",
    "activity": "dev.threert.go.MainActivity"
  }
]
```

| field | required | meaning |
|---|---|---|
| `name` | yes | unique label in the results |
| `platform` | yes | `ios-sim` (a simulator build `.app`), `ios-device` (a device-signed `.app`, run with `--device`), `android` (an `.apk`; emulator or device by `--serial`) |
| `shell`, `scene` | yes | labels for the table (`webview-minimal`, `capacitor`, `threert-native`, ...; `cube`, `helmet`, `game`) |
| `id` | yes | bundle id / package name |
| `app` | yes | `.app` or `.apk` to install |
| `download` | no | `.ipa` whose size is the download size; without it run.ts zips the `.app` into one |
| `activity` | no | Android launch component (`pkg/.Activity` or a class name); default: `cmd package resolve-activity` |
| `marks` | no | where the `[bench]` lines come from: iOS default `stdout` (`simctl launch --console-pty`, `devicectl ... --console`), or `oslog` (`log stream` in the simulator); Android always logcat, tag `bench` at info level |
| `notes` | no | free text, kept in the results |

A native shell needs to:

1. define `globalThis.__bench = { mark(name, extra) }` before the bundle runs;
2. log one `[bench] <name> <ms since process start, one decimal> <JSON of extra, or {}>` line per
   mark, measured from the same process start as above, to stdout (iOS) / logcat tag `bench`
   (Android);
3. run the same `out/scenes/<id>/app.js` with its `assets/` (relative `fetch`).

Memory and CPU then cover the app process plus any WebKit/WebView helper processes it starts (none
for a single-process native shell).

## Results, 2026-12-07 (simulator and emulator only)

Apple M3 Max (16 CPUs), macOS 26.6.2. **The Mac was shared**: other sessions were compiling (load
average 36-156) and ran up to three more Android emulators during these runs. Raw data:
`out/results/2026-12-07T02-54-10.json` (run 1), `...T03-17-37.json` (run 2, Android),
`...T03-24-41.json` (run 2, iOS). MB = 10^6 bytes; times in ms since process start; frames, memory
and CPU are medians over the first launch + 3 cold launches.

**WebGL2 ran in all twelve apps** (WebGPU unavailable in both WebViews here; see Caveats).

### iOS Simulator: "ThreeRT Bench" (iPhone 17 Pro), iOS 27.2 (run 1: 10 cold launches, load 36-52)

| app | download | install | first launch | cold first frame median / p90 / min | `script` median | frame avg / p95 | JS per frame | memory | CPU |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| minimal cube | 0.24 | 0.91 | 2497 | 1114 / 1138 / 1102 | 1044 | 16.66 / 17.00 | 0.52 | 91.4 | 25 % |
| minimal helmet | 3.64 | 4.78 | 4583 | 1480 / 1500 / 1466 | 1045 | 16.64 / 17.00 | 0.66 | 195.1 | 25 % |
| minimal game | 0.26 | 1.01 | 3391 | 1163 / 1171 / 1157 | 1046 | 16.70 / 17.00 | 5.42 | 128.6 | 56 % |
| Capacitor cube | 1.36 | 4.28 | 2754 | 1154 / 1176 / 1108 | 1087 | 16.65 / 17.00 | 0.60 | 99.2 | 27 % |
| Capacitor helmet | 4.76 | 8.15 | 4268 | 1526 / 1545 / 1476 | 1094 | 16.66 / 17.00 | 0.76 | 202.8 | 27 % |
| Capacitor game | 1.39 | 4.38 | 3352 | 1210 / 1233 / 1170 | 1096 | 16.63 / 17.00 | 5.39 | 137.3 | 55 % |

Run 2 (load 24-70) reproduced the order with medians 40-110 ms higher and wider p90s; the game's
CPU and JS per frame rose by 40-50 % (likely more of its time on efficiency cores under load). Memory per
process (cube / helmet / game, minimal): app 20 / 20 / 20, WebContent 48 / 61 / 81, GPU 15 / 104 /
18, Networking 9 MB; Capacitor's app process is 28 MB (+8). Data container after the runs: ~19 MB
(WebKit caches) for every app. About 1.0 s of every cold launch passes before the bundle starts
(`script`): process start, `WKWebView`, the WebContent process, loading and parsing ~0.9 MB of
JavaScript.

### Android Emulator: sdk_gphone64_arm64 (pixel_7 profile), Android 15, WebView 124.0.6367.219 (run 2: 15 cold launches, load 47-72)

| app | download | install | first launch | cold first frame median / p90 / min | `script` median | frame avg / p95 | JS per frame | memory | CPU |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| minimal cube | 0.24 | 0.31 | 316 | 306 / 1090 / 269 | 195 | 16.67 / 16.75 | 0.47 | 121.8 | 30 % |
| minimal helmet | 3.64 | 3.72 | 1329 | 678 / 2166 / 614 | 202 | 16.95 / 16.80 | 0.72 | 240.0 | 42 % |
| minimal game | 0.26 | 0.34 | 1307 | 467 / 1526 / 406 | 200 | 17.23 / 16.75 | 7.49 | 144.6 | 81 % |
| Capacitor cube | 1.30 | 2.14 | 1083 | 531 / 1190 / 278 | 342 | 17.22 / 25.00 | 0.66 | 128.6 | 47 % |
| Capacitor helmet | 4.71 | 5.55 | 648 | 1902 / 2634 / 627 | 686 | 17.00 / 16.75 | 0.82 | 251.5 | 49 % |
| Capacitor game | 1.33 | 2.17 | 453 | 516 / 1520 / 409 | 233 | 16.67 / 16.75 | 6.02 | 151.4 | 63 % |

The emulator's launch times are bimodal: each launch is either fast (`script` ~190 ms) or ~3.5x
slower (~650-750 ms), in both runs and for every app, with every stage of the launch stretched
alike. That matches the emulator's virtual CPUs being starved by the other work on the Mac, so read
the **min** column (best of 15) as the uncontended cost and the medians as noisy: by min, Capacitor
costs +3 to +13 ms of first frame over the minimal shell. Canvas: minimal 1081x2401, Capacitor
1081x2202. Memory per process (cube / helmet / game, minimal): app 64 / 74 / 65 (WebView's GL
context lives in the app process), renderer 58 / 166 / 79 MB; Capacitor's app process is +6 to +10
MB. `dumpsys meminfo` shows 0 for graphics in the emulator. `am start -W` TotalTime median: minimal
190-207 ms, Capacitor 202-601 ms.

### What the sizes say

The shell itself: minimal iOS = an 89 KB binary; Capacitor iOS = a 3.1 MB binary (Capacitor and
Cordova linked statically) + a 0.3 MB asset catalog (icon, splash), **+1.1 MB download, +3.4 MB
installed**. Minimal Android = 7 KB of dex; Capacitor Android = 750 KB of dex (R8-minified
androidx + Capacitor) + a 273 KB resource table, 53 KB `native-bridge.js` and ~440 more files,
**+1.1 MB download, +1.8 MB installed**. three.js itself is the bulk of every small app: `app.js`
is 0.82-0.91 MB minified, 0.22-0.25 MB deflated.

## Caveats

* **Simulators and emulators are not phones.** Their GPUs are the Mac's, reached through
  translation layers (the simulator's Metal, the emulator's gfxstream). GPU memory and GPU work
  land in host processes that are not counted. CPU is the Mac's. Use them for relative
  comparisons between shells, not for absolute phone numbers; every result is labelled with where
  it ran.
* **No WebGPU in either WebView here.** The iOS 27.2 simulator's `WKWebView` exposes
  `navigator.gpu`, but `requestAdapter()` returns null; the Android emulator's WebView 124 (the
  system image's own, no Play Store to update it) does the same. three.js falls back to its WebGL2
  backend in all twelve apps. On a phone, Safari/WKWebView 26+ and Chrome/WebView 121+ (Android
  12+, supported GPUs) do run WebGPU; measure there before comparing WebGPU against WebGPU.
* Canvas sizes differ by shell on Android: the minimal shell draws under the system bars
  (1081x2401), Capacitor's template keeps the WebView inside them (1081x2202, 8 % fewer pixels).
  The `first-frame` extra records it.
* The `.ipa` built for the simulator is not what the App Store delivers (no app thinning, no
  FairPlay encryption, simulator slice). It is the same code and files, so the comparison between
  shells holds.
* iOS caches cannot be dropped without root, so "cold" on iOS means a new process with warm OS
  file caches; Android launches are the same unless `--drop-caches` is passed.
