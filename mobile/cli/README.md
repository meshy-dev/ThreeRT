# @threert/cli

three.js apps as native iOS and Android apps. You write a three.js app as for the web (`WebGPURenderer`,
OrbitControls, GLTFLoader, pointer events). ThreeRT runs it natively: JavaScriptCore plus WebGPU over Metal
or Vulkan, with no WebView. An interface, where you want one, is [PocketJS](https://github.com/pocket-nexus/pocketjs).

```sh
npx @threert/cli create my-game          # or: --template game (three.js + a PocketJS interface)
cd my-game && npm install
npx threert dev                          # a QR code: scan it with the phone's Camera → ThreeRT Go
npx threert run ios                      # build, install and start on a simulator (--device: an iPhone)
npx threert run android                  # on a device or an emulator (adb)
npx threert build ios --device --release # a signed .ipa
npx threert build android --release --aab   # an .apk and an .aab for Google Play
npx threert size ios                     # what the app costs to download and install, part by part
npx threert doctor
```

## threert.json

```json
{
  "name": "My Game",
  "id": "com.example.mygame",
  "version": "1.0.0",
  "entry": "src/main.ts",
  "assets": "public",
  "orientation": "portrait",
  "fps": 60,
  "icon": "icon.png",
  "ios": { "bundleId": "com.example.mygame", "team": "ABCDE12345" },
  "android": { "package": "com.example.mygame", "minSdk": 29 }
}
```

`assets` is copied next to `app.js`: `fetch("./model.glb")` and `new GLTFLoader().load("model.glb")` read
it. `icon` is a 1024 × 1024 PNG.

## What a build needs

- **iOS**: a Mac with Xcode.
  - Simulator builds are signed ad hoc.
  - Device builds use a provisioning profile for the bundle id. Open Xcode once with that id, or set `ios.bundleId` to one you have.
  - The CLI signs with the certificate that profile lists.
- **Android**: the SDK's build-tools (`ANDROID_HOME`) and a JDK.
  - `--aab` needs [bundletool](https://github.com/google/bundletool) (`brew install bundletool`).
  - Release signing reads `THREERT_ANDROID_KEYSTORE` and `THREERT_ANDROID_KEYSTORE_PASS`; without them it uses a debug key in `~/.threert`.
- **PocketJS interfaces** are compiled with [Bun](https://bun.sh).

Nothing native is compiled for an app: the shells ship prebuilt in this package. An app is its bundle plus
an Info.plist or a manifest.

## The runtime's extras

- `ThreeRT.safeArea`: the notch and the home indicator, in CSS px.
- `ThreeRT.keyboard.show("text" | "number" | "url" | "email" | "search")`, `.hide()`, `.height`. Text arrives as `beforeinput` / `input` / composition events, including the IME's.
- `ThreeRT.haptic("light" | "medium" | "heavy" | "selection" | "success" | "warning" | "error")`.
- `ThreeRT.openURL(url)`.

MIT. Part of [ThreeRT](https://github.com/meshy-dev/ThreeRT).
