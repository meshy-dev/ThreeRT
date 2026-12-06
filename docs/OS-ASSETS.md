# ThreeRT.os — the host OS's own assets

> Status: macOS complete, Linux best-effort, other platforms report no providers.
> Native: `runtime/crates/os` (`threert-os`, mounted as `__native.os`). JavaScript:
> `runtime/js/os.ts` (`ThreeRT.os`, mounted by `installRuntime()`). Contract:
> `interface NativeOS` in `runtime/js/native.d.ts`. Tests: `tools/runtime/test/os.test.ts`,
> `cargo test -p threert-os`, and the probe `cargo run --release -p threert-os --example probe`.
> First user: the Icon Remix screensaver in [threert/examples](https://github.com/threert/examples) ([`apps/iconremix`](https://github.com/threert/examples/tree/main/apps/iconremix)).

A native ThreeRT app is not a web page in a sandbox. It runs on the user's machine, so it can show
that machine back to them: the user's own apps, desktop picture, accent colour, windows and
sounds. `ThreeRT.os` turns those into ordinary scene inputs:
`ImageBitmap`s that three.js uploads like any texture, plain JSON records, and calls that do not
block. A scene asks whether a capability is there (`ThreeRT.os.has("icons")`); it never branches on
the platform.

```ts
const os = ThreeRT.os;
const apps = await os.apps();                                  // every installed app, sorted by name
const atlas = await os.iconAtlas(apps, { size: 192 });         // one image, one texture, one material
const tex = new THREE.Texture(atlas.image); tex.needsUpdate = true;
const [u0, v0, u1, v1] = atlas.uv(3);                          // where app 3's icon is
const wp = await os.wallpaper({ maxSize: 2048 });              // { path, fill, image }
const accent = os.appearance().accent;                         // sRGB 0..1
os.playSound("dock/poof item off dock", { volume: 0.5 });
```

## What it gives a scene

| Call | Gives you | macOS | Linux |
|---|---|---|---|
| `apps()` | installed apps: name (localised), bundle id, path, version, App Store category, system or not | `/Applications`, `/System/Applications`, `~/Applications`, CoreServices | XDG `.desktop` entries |
| `running()` | running GUI apps (+ pid, which one is frontmost) | NSWorkspace | — |
| `dock()` | the apps kept in the Dock, in Dock order | `com.apple.dock` defaults | — |
| `icon(src)` / `iconAtlas(srcs)` | icons as one `ImageBitmap` (an atlas + a cell → UV map) | NSWorkspace / NSImage, drawn on worker threads | icon-theme PNGs |
| `image(path)` | any image the OS can decode (HEIC, ICNS, TIFF…), downscaled at decode | ImageIO thumbnails | PNG/JPEG/WebP |
| `wallpaper()` | the desktop picture of a screen + its fill colour | NSWorkspace | Omarchy, then GNOME |
| `appearance()` | dark mode, accent and highlight colours, reduce motion / transparency, increase contrast | NSColor, NSWorkspace | gsettings |
| `screens()` | every screen: frame, scale, refresh rate, EDR headroom, notch height | NSScreen | — |
| `windows()` | the window layout, front to back: app, frame, layer, id (titles only with Screen Recording) | CGWindowList | — |
| `idleSeconds()` | time since the last input anywhere | CGEventSource | — |
| `power()` | battery level, charging, Low Power Mode, thermal state | IOKit, NSProcessInfo | sysfs |
| `sounds()` / `playSound()` | the alert sounds and the interface sounds ("finder/empty trash", "dock/poof item off dock"), or any audio file | NSSound | — |
| `desktopItems()` | the files on the Desktop (their icons via `icon(path)`) | ~/Desktop ¹ | ~/Desktop |
| `user()` | the user's name and full name; the account picture is the icon source `user:` | NSUserName, CBIdentity | `$USER`, passwd |
| `captureAccess()` / `capture()` | a still of a screen (this app's windows left out) or of one window | ScreenCaptureKit ² | — |
| `thumbnail(path)` | the system's preview of a file: a PDF's first page, an image, a video frame | QuickLook | — |
| `emoji(text)` | text in the colour-emoji font, as an image | Canvas 2D | Canvas 2D |

¹ the first call from a standalone app asks for Desktop-folder access (a system dialog).
² needs Screen Recording permission. `captureAccess()` only checks; `captureAccess({ prompt: true })`
shows the system dialog once. `capture()` itself never prompts: without access it resolves to `null`.
A screen capture leaves out the calling app's own windows. It lists every window, not only the
on-screen ones, so a window that is just appearing is also left out. A full-screen app should
still take its still before it draws its first frame, as Icon Remix does.
Captures take 0.15–0.45 s; thumbnails take 2–3 ms warm.

### Icon sources

One string grammar for anything that has an icon (`native.d.ts` has the full list):

| Source | Example |
|---|---|
| an app record, or `app:<bundle id>` | `app:com.apple.Safari` |
| any absolute path: an app, a folder, a document | `/Applications/Xcode.app` |
| `type:<UTI or extension>` | `type:pdf`, `type:public.folder` |
| `symbol:<SF Symbol>?color=&weight=` | `symbol:star.fill?color=ffd23f&weight=bold` |
| `system:<name>`: shell icons under portable names | `system:trash`, `system:trash-full`, `system:folder`, `system:home`, `system:computer`, `system:cloud`, `system:alert` |
| `cursor:<name>` | `cursor:arrow`, `cursor:pointing-hand`, `cursor:open-hand` |
| `user:` | the account picture |

### Cost (M3 Max, macOS 26.6, 126 apps)

| | |
|---|---|
| `apps()` scan | 70–600 ms (on a worker; the higher end on a cold disk cache) |
| `iconAtlas` of all 126 at 192 px (2304×2112) | 120–320 ms warm; **4–7 s the very first time** after login, while IconServices fills its cache |
| 14 shell icons and symbols at 256 px | 60–100 ms |
| wallpaper (6K HEIC → 2560 px) | 190–570 ms |
| sync calls (`appearance`, `screens`, `windows`, `power`, `idleSeconds`) | < 1 ms |

Every call that touches the disk or draws runs on a worker thread and answers on the main thread.
Images are premultiplied RGBA8 in the runtime's Canvas 2D registry (no PNG encode or decode in
between); `new THREE.Texture(bitmap)` uploads them like any `ImageBitmap`.

## Design rules

- **Capabilities, not platforms.** `info().providers` lists exactly what this build implements on
  this OS, and a provider is named after the call it enables. Apps check `has()`. A host without
  the native module (the web, an Electron baseline) still mounts `ThreeRT.os`. It answers from the
  page alone (appearance from `matchMedia`, the screen, emoji) and reports no providers.
- **One boundary format.** Records cross as one JSON string per call and images as Canvas 2D ids,
  never as a JS object built field by field from Rust.
- **Never surprise the user.** Nothing prompts implicitly. The two calls that can show a system
  dialog say so: `desktopItems()` on its first use, and `captureAccess({ prompt: true })`.
- **Portable names for platform things.** Icons use `system:trash`, not `TrashIcon.icns`.
  Categories are App Store categories (Linux `.desktop` categories map onto them). Sounds have a
  name, or a path.
- **Small and opt-in.** The Icon Remix host, which links winit and this crate, is a 3.4 MiB release
  binary. The bare WebGPU sample, which has neither, is 3.0 MiB. Hosts opt in with
  `os::install(c, native)`, and the `--renderer webgpu` gate (`node tools/check-webgpu-gate.ts`)
  does not link it.

## What else the OS has (and where it would go)

These are the next candidates, roughly in order of how much they would give scenes.

| Asset | How | Notes |
|---|---|---|
| **Live windows** as textures (not stills) | ScreenCaptureKit `SCStream` → IOSurface → wgpu texture | windows as 3D objects that keep updating: Exposé in 3D, a desktop you can walk through |
| **The Aerial screensaver videos** | `/Library/Application Support/com.apple.idleassetsd/Customer/*.mov`, AVAssetReader | needs a video-texture path in the runtime (also useful for `<video>`) |
| The system's colour lists | `NSColorList` ("Apple", "Crayons", "Web Safe Colors") | palettes for procedural scenes |
| Font list + glyph outlines | CTFontManager, CTFontCreatePathForGlyph | 3D extruded text in the system font |
| The "Me" contact card picture, contact avatars | Contacts (permission) | |
| Map snapshots of where you are | MKMapSnapshotter (+ CoreLocation, permission) | the real street outside as a texture |
| Sun position for local time and place | CoreLocation, or the time-zone centroid | lighting that matches the window |
| Now Playing artwork | ScriptingBridge to Music/Spotify | MediaRemote is private |
| Photos "Featured" | PhotoKit (permission) | |
| Haptics | NSHapticFeedbackManager | output, not an asset |
| Spoken voices | AVSpeechSynthesizer voices | audio assets, like `sounds()` |

Other platforms, for the same API:

| Platform | apps / icons | wallpaper / accent | sounds |
|---|---|---|---|
| Windows | Start-menu shortcuts + `SHGetFileInfo` / `IShellItemImageFactory` | `IDesktopWallpaper`, `DwmGetColorizationColor` | `C:\Windows\Media` |
| Linux (done: apps, icons, wallpaper, appearance) | XDG + icon themes (SVG icons need a rasteriser) | gsettings, Omarchy theme files | freedesktop sound theme |
| Steam Deck / SteamOS | the Steam library's artwork (`appcache/librarycache/*_library_600x900.jpg`): every game's box art | | |
| Android | `PackageManager` + `loadIcon` (QUERY_ALL_PACKAGES) | `WallpaperManager`, Material You dynamic colours | `RingtoneManager` |
| iOS | no app list (sandbox); the app's own icon, Photos picker | | |
