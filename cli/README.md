# threert: one three.js game as an Android and an iOS app

The ThreeRT app on a handheld is a player: it subscribes to catalogs and opens the games they list. `threert` packages
**one** game as its own app instead. The app has the game's name, icon, id and version, and it opens straight into
the game with no library, catalog or network. The game is ordinary three.js r187 code (WebGPU renderer, TSL) bundled
into one script. ThreeRT's native renderer and UI layer run it on Vulkan (Android) or Metal (iOS).

```sh
threert init star-hop          # a new project from templates/game
cd star-hop
threert dev android            # the game on a connected device, reloaded on every save
threert dev ios                # the same in the iOS Simulator
threert build android --release
threert build ios --release
```

## Set up

The CLI drives the native builds in this repository, so it runs from a ThreeRT checkout.

```sh
git clone https://github.com/meshy-dev/ThreeRT && cd ThreeRT
npm ci
npm install --global ./cli      # links `threert` onto PATH; or run node <checkout>/cli/threert.ts
threert doctor                 # what this machine has for each platform
```

- **Android:** the SDK, NDK, JDK 17, JavaScriptCore libraries, a signing key and the `aarch64-linux-android` Rust target, as in [android/SETUP.md](../android/SETUP.md). No Gradle or Android Studio. An arm64 device or emulator for `run` and `dev`.
- **iOS:** a Mac with Xcode and the `aarch64-apple-ios-sim` Rust target (`aarch64-apple-ios` for iPhones). No Xcode project. See [ios/README.md](../ios/README.md).
- **Node** 22.18 or newer runs the CLI's TypeScript directly. The repository uses Node 24.

## A project

```
star-hop/
  threert.json       name, id, version, entry, assets, icon, resolution, input
  src/main.ts        the entry; imports are bundled into one script
  src/threert.d.ts   types for ThreeRT, the HUD hooks and __boot
  assets/            copied beside the script; fetched by relative URL
  icon.png           1024 px square
```

`threert.json` is the only configuration. Both platforms read the same validated copy.

| Field | |
| --- | --- |
| `name` | Shown under the icon, 1 to 30 characters |
| `id` | Android application id and iOS bundle identifier: lowercase reverse-DNS such as `com.example.starhop`. `dev.threert.*` is reserved. |
| `version`, `build` | Marketing version (`1.2.3`) and a whole build number that grows with every release (versionCode, CFBundleVersion) |
| `entry` | The module bundled into `game.js` |
| `assets` | A folder copied as-is. The game reads `assets/level.json` with `fetch("assets/level.json")`. |
| `icon` | A square PNG, 1024 px. Without one the app uses the ThreeRT mark. |
| `resolution` | Height of the image the game draws: 540, 720 (default), 900 or 1080. The shell scales it to the screen. |
| `input` | How the game is played and what each way needs, as in [android/INPUT.md](../android/INPUT.md) |

`threert init` fills in the name and id from the folder name. Change them before the first release: the id is how
stores and devices tell apps apart.

## Commands

| Command | |
| --- | --- |
| `threert init <dir> [--name N] [--id I]` | A new project from [templates/game](../templates/game) |
| `threert dev android\|ios` | Installs a development app once, then serves the game from this computer and relaunches it on every save |
| `threert run android\|ios` | Builds, installs and launches the standalone app |
| `threert build android\|ios` | `build/android/<Name>.apk`, or `build/ios/<Name>.app` for the simulator |
| `threert bundle` | Only the script and files, staged in `.threert/bundle` |
| `threert doctor` | Checks the tools for both platforms |

Options: `--project <dir>` (default: the current folder), `--release`, `--device <adb serial | simulator UDID or name>`,
`--port <n>` for the dev server (default 8642), `--rebuild` to reinstall the development app.

### The dev loop

`threert dev` builds a development app with the game's own id, name, icon and input, and installs it. It rebuilds the
app only when `threert.json`, the icon or the ThreeRT checkout changes. Then it serves `game.js` and the asset folder
on `127.0.0.1` and starts the app pointed at that server. Saving a source file rebuilds the script; saving an asset
needs no rebuild. Either one relaunches the game. A build error prints and keeps the running game.

- On Android the server is reached through `adb reverse`, so USB or wireless debugging is enough. Logs (`ThreeRT` tag,
  including the game's console) follow in the terminal.
- In the simulator the app reaches the Mac's loopback directly. The game's console follows in the terminal.

A release build ignores dev servers: it reads only the files inside the app.

### Release builds

`--release` minifies the script and builds the native code with the release profile.

- **Android:** `build/android/<Name>.apk`, arm64, signed with the key in `THREERT_ANDROID_KEY` / `THREERT_ANDROID_CERT`
  (a PKCS#8 key and PEM certificate). The default is the development key from [android/README.md](../android/README.md).
  Use your own key for anything you distribute: Android only updates an app signed with the same key.
- **iOS Simulator:** `build/ios/<Name>.app`, signed ad hoc.
- **iPhone and iPad:** `threert build ios --release --iphone --identity "Apple Development: …" --profile <file.mobileprovision>`
  writes `build/iphone/<Name>.app`. The profile must cover the app's id. Install it with
  `xcrun devicectl device install app --device <id> build/iphone/<Name>.app`. App Store packaging is not automated yet.

## What the game can use

The game runs in a JavaScriptCore realm, not a browser. It has:

- `THREE` and `TSL`: three.js r187 with its `WebGPURenderer`. Import `three`, `three/webgpu` or `three/tsl` as usual;
  the bundler maps them to the runtime's copy. Addons (`three/addons/...`) are bundled from the same release.
- `ThreeRT.createRenderer({ prefer: ["raster"], fallback: "throw" })`: the native renderer, a `WebGPURenderer`.
- The HUD hooks from `ThreeRT.extensions.get("pocket").hooks`: `panel`, `label`, `button` and `onInput`, on a 960 × 540
  logical screen ([android/examples/README.md](../android/examples/README.md)). A button bound to `"a"` is pressed by a
  tap or by the controller's A.
- `fetch` for the game's own files, `ImageBitmapLoader` / `createImageBitmap`, `localStorage`, `requestAnimationFrame`,
  timers, `TextDecoder` and `console`.
- `__boot.input.scheme`: `"touch"` or `"gamepad"`, how this device plays the game. Show touch controls only in touch
  mode; keep the controller and touches working in both. A packaged app has no settings page, so the mode follows
  the device: controller mode when it has a controller, touch mode otherwise. To try touch mode on a handheld, start
  a development build with `adb shell am start -S -n <id>/dev.threert.play.MainActivity --es capabilities input.touch`;
  in the simulator pass `-threertInput touch`.

It has no DOM: `document.createElement("canvas")` makes an offscreen 2D canvas (useful for `CanvasTexture`), and
nothing else exists: no `<img>` (so no `TextureLoader`), CSS or HTML overlay. It cannot reach the network: `fetch`
reads only files inside the app. There is no sound yet. The script may be up to 16 MiB; put larger data in the asset folder.

The template game shows each of these. The skill in
[.claude/skills/threert-game-shell](../.claude/skills/threert-game-shell/SKILL.md) walks through porting an existing
three.js game.

## How it works

`threert bundle` runs esbuild on the entry with three.js mapped onto the runtime's globals and writes `game.js`,
`app.json` (the shell's part of `threert.json`), the icon and the asset folder.

- **Android** ([android/README.md](../android/README.md)): `node android/build.ts --app <staged>` builds the same APK
  as the ThreeRT player with the staged folder in `assets/app/` and a catalog of one game. The application id, label,
  version and icon are rewritten at link time. At launch the activity opens the game directly. The game's files are
  served at `https://app.threert.local/` from the APK, or from the dev server in a development build. Back opens the
  game menu (on a second screen when there is one) and its Quit button closes the app.
- **iOS** ([ios/README.md](../ios/README.md)): the native page in `android/native` is built as a static library for
  iOS and linked into a small UIKit shell. wgpu renders into a `CAMetalLayer`. The shell handles touches, game
  controllers, a hardware keyboard, the game's files and `localStorage`.
