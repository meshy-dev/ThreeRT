# Firefly Field

A ThreeRT game project: three.js r187 code that `threert` packages as an Android app and an iOS app. Steer a lantern
across a meadow at dusk and catch fireflies before the time runs out.

```sh
npm install                    # editor types only; the runtime brings three.js
threert dev android            # on a connected device, reloaded on every save
threert dev ios                # in the iOS Simulator
threert build android --release
threert build ios --release
```

The CLI and what a game can use are described in
[cli/README.md](https://github.com/meshy-dev/ThreeRT/blob/main/cli/README.md) in the ThreeRT repository.

## Files

| | |
| --- | --- |
| `threert.json` | Name, id, version, entry, asset folder, icon, resolution and how the game is played |
| `src/main.ts` | Loads the tuning file, makes the renderer, builds the scene and HUD, runs the frame loop |
| `src/input.ts` | Steering from the D-pad, the left stick, or an on-screen stick in touch mode |
| `src/threert.d.ts` | Types for `ThreeRT`, the HUD hooks and `__boot` |
| `assets/field.json` | Round length, firefly count, speeds: change it and the dev app reloads |
| `assets/meadow.png` | The ground texture, loaded with `ImageBitmapLoader` |
| `icon.png` | The app icon, 1024 px |

## Make it yours

1. Set `name` and `id` in `threert.json`. The id is permanent once the app is installed somewhere.
2. Replace the scene and rules in `src/main.ts`. Keep the order: load files, `await ThreeRT.createRenderer(...)`,
   `await renderer.init()`, then draw on `requestAnimationFrame`.
3. Draw the HUD with the hooks on the 960 × 540 logical screen. Bind actions to controller keys (`"a"`, `"b"`…) so
   the same button answers a tap and a controller.
4. Read `__boot.input.scheme` to decide whether to show touch controls, and keep the controller working in both
   modes. Update `input` in `threert.json` if the game needs more than buttons (a stick, a second stick).
5. Replace `icon.png` and bump `version` and `build` for each release.
