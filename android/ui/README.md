# ThreeRT handheld library

The launcher is a PocketJS guest. It receives the catalog from the Android Activity and creates its own offline artwork. Titles come from sources: Meshy Land is the default source, the built-in sample comes from ThreeRT and local files from This device (see [Sources](../MENU.md#sources)). Each title's details name its source. Selecting an item shows the title, creator and controls. Open project launches a self-contained JavaScript file selected through Android Files.

On a single screen the library is a grid. On a dual-screen handheld the second screen lists the titles and this screen shows the selected one: its print, source and position, how to start and its controls. The D-pad then moves through the second screen's list: up and down by title, left and right by source. The table below describes the grid; [the game menu](../MENU.md#library) describes the dual-screen library.

| Input | Library action |
|---|---|
| D-pad, left stick or tap | Select a title. The orange border and title show focus. Tap the selected tile again to open it. |
| **A**, Start or **Play** | Launch in native ThreeRT. **Lobby** opens an external multiplayer title's official lobby page in your browser when applicable. **Browse** opens Android Files. |
| **X** or **Controls** | Read the selected title's instructions. Change titles with the D-pad while the guide is open. Press **X**, **B** or tap **Library** to close it. |
| **Select** or **Graphics** | Cycle Auto, Quality and Performance. In Controls, tap a mode to select it directly. Changes are saved immediately. |
| **L1** and **R1** | Move to the previous or next page of titles. |
| **Y** or **Benchmark** | Measure ThreeRT with the selected graphics preference. For room-only titles and local files, pressing **Y** explains why there is no automated trial. |
| **B** | Dismiss a message, close the controls guide or exit the library. |
| **L3**, the menu button or the ThreeRT mark | Open the [menu](../MENU.md) with **Sources** and **Settings**. In a game, **L3** or Android Back opens the game menu. Its **Library** button returns to the library. |

In **Touch** mode (**Settings › Controls** on a device with both, see [Input capabilities](../INPUT.md)) the library drops the controller glyphs and the guide leads with touch. A title the device cannot play is dimmed with a badge such as **Needs touch**, its footer says why, and **A** and **Y** do not launch it.

**Auto** starts with the game's recommended settings when available and uses general adaptive rendering otherwise. **Quality** keeps more scene detail. **Performance** favors smoother motion. All three can adapt the internal render size. See Stats for measured FPS. These preferences apply to native catalog games. Local projects, the offline sample and external lobbies use their own graphics settings.

The loading screen gives way to the first game frame or publisher menu. After a benchmark, the final frame stays behind the result card. The card reports average FPS, P95 frame time, frame count and measured size. A changing resolution shows the last observed size. Press **A**, **L3**, Android Back or tap the card to return to the library.

The launcher has one rendering path for both play and measurement. Comparisons with the original browser runtime are confined to the developer benchmark harness. The launcher sends `renderer: "native"` in all launch requests.

## Local checks

From the repository root, run the state tests and TypeScript checks, then use the JSC/PocketJS offscreen preview on a supported desktop GPU.

```sh
node --test android/ui/*.test.ts
node_modules/.bin/tsc -p android/ui
node android/ui/preview.ts
DPR=1 W=640 H=480 node android/ui/preview.ts right right right select x
DPR=1 W=864 H=540 node android/ui/preview.ts right x
DPR=1 W=1200 H=540 node android/ui/preview.ts down right x
DUAL=1 node android/ui/preview.ts down down down
```

The preview writes `out/ui/library.png` and checks that the frame is populated and the next idle frame leaves the scene unchanged. `DUAL=1` lays out the main screen of a dual-screen handheld. It uses the packaged catalog in `out/android/assets/catalog.json` when present and falls back to `android/catalog/sources.json` and `land.json` before the first Android build. Pass button names in order or a quoted JSON event for touch and status checks.
