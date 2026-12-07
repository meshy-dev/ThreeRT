# ThreeRT for iOS and Android

three.js apps as native iOS and Android apps. The app is your three.js code, unchanged: `WebGPURenderer`,
`OrbitControls`, `GLTFLoader`, `document.body.appendChild(renderer.domElement)`, pointer and touch events.
It runs on a JavaScriptCore realm with WebGPU implemented natively over wgpu (Metal on iOS, Vulkan on
Android). There is **no WebView**: no browser process, no DOM layout, no CSS. A user interface, where the app
has one, is [PocketJS](https://github.com/pocket-nexus/pocketjs) (Solid components drawn by the same GPU
pass, over the scene).

```sh
npx threert create my-game && cd my-game
npx threert dev                 # a QR code: scan it with the phone's Camera, it opens in ThreeRT Go
npx threert run ios             # build, install, start (simulator; --device for an iPhone)
npx threert run android         # build, install, start (a device or an emulator over adb)
npx threert size ios|android    # what the app costs to download and to install
```

## How it works

```
 your three.js code (app.js)          the shell (one binary for every app, prebuilt)
 + PocketJS interface (optional)      ┌───────────────────────────────────────────────┐
             │                        │ iOS: Shell.m (UIKit)   Android: Shell.java     │
             │  threert dev           │  view + layer, vsync, touches, keyboard (IME)  │
             ├──────── LAN ─────────▶ │  lifecycle, threert:// links, dev menu         │
             │  threert build         ├───────────────────────────────────────────────┤
             └── into the app ──────▶ │ core (mobile/host, Rust): the page             │
                                      │  JavaScriptCore realm (system on iOS)          │
                                      │  runtime.js: DOM, input, fetch, timers, …      │
                                      │  WebGPU → wgpu → Metal / Vulkan                │
                                      │  Canvas 2D, image decoding, text               │
                                      │  PocketJS UiHost (interface over the scene)    │
                                      └───────────────────────────────────────────────┘
```

- **One shell, many apps.** The native part is the same for every app and ships prebuilt with the CLI. An
  app is its bundle plus an Info.plist or a manifest, so a build compiles nothing native: on iOS it copies the
  shell, writes Info.plist and signs; on Android it runs `aapt2`, `zipalign` and `apksigner` (no Gradle).
- **ThreeRT Go** is that shell with a launcher (a PocketJS app, `go/`) and the `threert://` URL scheme. A
  dev server's QR code is `threert://<lan ip>:<port>`. Go loads the project's `app.js` from there, sends
  console output and errors to the terminal, and reloads when a file changes. Shake the phone or press with
  three fingers for the dev menu (Reload, Back to ThreeRT Go).
- **Standard three.js.** `runtime/js/core/dom.ts` gives the page a document. The first `<canvas>` asking for
  `webgpu` while in the document is the screen. `<img>` and `<canvas>` are real surfaces, and other elements
  keep their tree but draw nothing. `runtime/js/core/input.ts` turns touches into Pointer Events, Touch Events
  and the `click` a tap produces, as Safari and Chrome do. Keyboard text arrives as
  `beforeinput`/`input`/composition events (`ThreeRT.keyboard.show()`).
- **The phone's services**: `ThreeRT.safeArea`, `ThreeRT.keyboard`, `ThreeRT.haptic()`, `ThreeRT.openURL()`.
- **First frame.** The GPU device is created on a worker thread while the page evaluates
  (`webgpu::init_in_background`). The page renders into the drawable directly (the canvas format is the
  surface's from the start, so there is no conversion pass), and no drawable is taken for a frame that draws
  nothing.

## Layout

| Path | What |
|---|---|
| `host/` | crate `threert-mobile`: the core. C ABI `threert_*` (iOS) and JNI (`android.rs`), the page (`page.rs`), the swapchain (`surface.rs`), `__native.sys` (`sys.rs`), the PocketJS layer (`ui.rs`), the dev client and the error screen (`js/`) |
| `ios/Shell.m` | the iOS app: scene lifecycle, CAMetalLayer view, CADisplayLink, touches, the keyboard bridge (a hidden UITextView holding a zero-width space; marked text is IME composition), dev menu |
| `android/java/dev/threert/Shell.java` | the Android app: SurfaceView, touches, an InputConnection for the soft keyboard, lifecycle, deep links, dev menu. The loop is native (AChoreographer, the main ALooper) |
| `android/jsc/` | JavaScriptCore for Android (the system has none) |
| `cli/` | `@threert/cli`: `dev`, `run`, `build`, `go`, `size`, `create` |
| `go/` | ThreeRT Go's launcher (PocketJS) |
| `templates/default` | a three.js app (a cube, OrbitControls, a tap target) |
| `templates/game` | three.js + a PocketJS interface (Lanterns: tap the lake, write a wish) |
| `bench/` | the WebView comparison: the same scenes in WKWebView / Android WebView (hand-written and Capacitor), the harness |

## The numbers

The comparison with three.js in a WebView (the same bundles in a minimal WKWebView / Android WebView app and
in Capacitor) is in [`bench/RESULTS.md`](bench/RESULTS.md); the method is in [`bench/README.md`](bench/README.md).
So far on the iOS Simulator and an Android emulator (real phones still to come):

| | iOS Simulator | Android emulator |
|---|---|---|
| cold first frame | 1.5–2.3× sooner | 1.0–1.4× sooner |
| memory | 12–44 % less | 15–43 % less |
| JS per frame (a JS-physics game) | the same | 1.6× more (V8 out-JITs this JavaScriptCore) |
| download over a minimal WebView app | +1.4 MB | +7.8 MB (the app's own JavaScriptCore) |

`threert size ios|android` gives an app's own breakdown. Hello Three (the cube template), release, arm64:

| | download | installed |
|---|---:|---:|
| iOS (.ipa) | 1.92 MiB | 5.11 MiB |

The shell's code by crate (iOS, 3.2 MB of code): naga (WGSL → MSL) 566 KB, Rust's core/std/alloc 634 KB,
wgpu (core, hal, api) 405 KB, PocketJS (core, render, runtime, layout) about 250 KB, ThreeRT's own crates
300 KB. On iOS, decompression goes through the system's Compression framework and text and images through
CoreText/ImageIO. JavaScriptCore is the system's, so it costs the app nothing. Android ships its own
JavaScriptCore ([`android/jsc`](android/jsc)).

## Limits (today)

- **Android HTTPS**: Android has no system TLS that a native library can link. `http:` works (a dev server),
  `https:` does not yet. The options are JNI to the platform's TLS, or bundling rustls.
- **Android text** is drawn by cosmic-text from `/system/fonts`. Roboto ships as a variable font that it draws
  at the default weight only (no bold yet). Drawing text with Android's own Canvas would fix this and make
  the library smaller.
- **Audio**: Web Audio runs on macOS only so far (AudioUnit); iOS (RemoteIO) and Android (AAudio) are next.
- **JIT on iOS**: an iPhone app cannot JIT, so its JavaScriptCore runs the interpreter tiers (LLInt):
  a pure-JS loop runs about 7× slower than with JIT (`jsc` on an M3 Max: 513 ms against 73 ms). The
  **iOS Simulator does JIT** (the same loop: 103 ms in a ThreeRT app), so simulator numbers flatter JS-heavy
  work. WKWebView keeps its JIT on devices. Startup barely notices: the three.js DamagedHelmet (r187
  WebGPURenderer, PMREM, GLTF) reaches its first frame 437–442 ms after launch interpreter-only and
  367–467 ms with JIT (macOS desktop host, signed without and with `allow-jit`), because code that runs
  once never reaches the JIT tiers. Hot per-frame loops (JS physics, game logic) pay the full factor:
  measure those on a phone, or move them into native code. Android's engine JITs.
- **WebAssembly on iOS**: a JavaScriptCore without JIT may not expose it. Rapier's WASM build needs checking
  on a device.
