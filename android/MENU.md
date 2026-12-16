# Game menu

ThreeRT has one native game menu for every handheld. On a dual-screen handheld such as the Retroid Pocket Duo, it stays on the second screen. On a single screen, it opens as a side sheet over the game. Touch is the main way to use it. A controller or keyboard can drive it too. Games need no changes: the shell adapts each page with standard DOM events.

| Device | In the library | In a game |
|---|---|---|
| Dual screen | The second screen lists the titles (**Library**) and has **Sources** and **Settings**. The main screen shows the selected title. | The second screen shows **Touchpad**, **Controls**, **Stats** and **Console**. |
| Single screen | The main screen's library. **L3**, the menu button or the ThreeRT mark opens a side sheet with **Sources** and **Settings**. | A side sheet with **Keys**, **Controls**, **Stats** and **Console**. Keys appears once the game's source names keys. |

New tools, such as in-app creation, join as further pages on the menu's rail.

## Opening the menu

In a game, press **Back**, **L3** or the controller's menu button.

- On a single screen, the sheet slides in from the right. The game stays in view beside it and keeps running. You can also tap the ThreeRT mark in the top-right corner. Tap the dimmed game, press **B** or tap **×** to close the sheet.
- On a dual-screen handheld, the menu is always on the second screen and touch works at any time. **Back**, **L3** or the menu button hands it the controller, and a hint appears on the main screen. **B** gives the controller back to the game.

The second screen's window never takes focus, so touching it does not take the controller from the game.

In the library, **L3** and the menu buttons open the menu too: the sheet on a single screen, or the controller on the second screen. **Back** still leaves the library.

| Key | In the menu |
|---|---|
| D-pad, left stick, arrow keys | Move the focus ring |
| **A**, Enter, Space | Press the focused control |
| **LB** and **RB** | Previous and next page |
| **B**, Back, **L3**, Start, Escape | Close the menu or give the controller back |

The header has **Pause**, **Restart** and **Library**. Pause stops the game; closing the sheet resumes it. It is not offered during a benchmark. **Library** asks for a second press before it leaves the game. Holding Select still returns to the library directly. In an app that packages one game ([cli/README.md](../cli/README.md)) the button is **Quit**: it asks the same way, then closes the app, and the header shows the game's version.

## Library

On a dual-screen handheld there is one list of titles, on the second screen. The main screen shows the title selected there: its print, source and position, how to start, its controls, and **Benchmark** and **Play**. With one list, the D-pad means the same thing whichever screen you look at.

| Input in the library | Dual screen | Single screen |
|---|---|---|
| D-pad or left stick up and down | Previous or next title in the second screen's list | Move through the grid by row |
| D-pad or left stick left and right | Previous or next source filter above the list | Previous or next title |
| Touch | Tap a title in the list to select it, tap it again to play | Tap a tile to select it, tap it again to play |
| **A**, **Y**, **Select** | Play, Benchmark and graphics preference, as on a single screen | |
| **X** | Not used: the controls are always on the main screen | Show or hide the selected title's controls |

The second screen in the library has three pages.

- **Library** filters by source and lists titles under their source. The list scrolls and flings like an Android list, and only visible rows are drawn, so a source can list many titles. The current source's heading stays at the top. The bar below shows the selected title with **Play**, **Benchmark** and the launch settings.
- **Sources** lists the sources. See below.
- **Settings** chooses **Controller** or **Touch** mode on a device that has both (see [Input capabilities](INPUT.md)) and offers the same three graphics preferences as the main screen (Auto, Quality and Performance).

If the second screen goes away, the main screen returns to the grid. If it comes back, the main screen shows the selected title again.

## Sources

ThreeRT is the player. Sources supply titles, as package sources do for a package manager. **Meshy Land** is the default source: it ships with the app, so the library is full on first launch and nothing needs to be set up. The offline sample comes from the **ThreeRT** source, and **Open project** from **This device**.

The default source stays out of the way. The first screen is the library, with no setup step and no source prompt. Meshy Land appears as the source line of its titles, as **Default source** in its heading in the list, and on the **Sources** page.

**Sources** lists each source with a fan of its covers, its kind (**Default**, **Built in** or **Local**), address, title count and last update.

- A switch shows or hides the source's titles on both screens. The last shown source cannot be turned off. The choice persists.
- **Show every source** appears when a source is hidden and turns them all back on.
- On the second screen, tap a source to list only its titles.

A build's sources are set in [`catalog/sources.json`](catalog/sources.json). Exactly one source is `default`. A source either names a hosted `catalog` file, whose titles need [module plans](catalog/README.md), or lists its `games` inline.

```json
{
  "sources": [
    {"id": "meshy.land", "name": "Meshy Land", "kind": "included", "default": true, "url": "https://meshy.land/",
     "catalog": "land.json", "collection": "Popular games and selected titles", "description": "…"},
    {"id": "threert", "name": "ThreeRT", "kind": "builtin", "description": "…", "games": [{"slug": "showcase", "…": "…"}]},
    {"id": "device", "name": "This device", "kind": "local", "description": "…", "games": [{"slug": "open", "…": "…"}]}
  ]
}
```

`build.ts` writes the packaged `catalog.json`: the `sources`, then every title with its `source`, grouped by source in this order. A catalog without `sources` reads as one source named by its `provider` field.

Sources are fixed at build time. A user cannot add a source by address yet. Hosted titles need module plans made by `tools/prepare.ts`, so a source added at run time would have to publish plans with its titles.

Each feed row shows a 2:1 cover beside the title. Each source card shows a fan of its first three covers. A cover is the same print as the title's tile on the main screen. The library guest paints each cover once at 256 × 128 and posts it as a JPEG; the menu keeps it for the rest of the session. Until a cover arrives, a wash in the genre's tint holds its place.

## Pages in a game

| Page | Contents |
|---|---|
| Touchpad (second screen) | A laptop-style touchpad with **Click** and **Right click**, and a column of keycaps for the keys found in the game's source |
| Keys (sheet) | The same keycaps in a grid. Touch to hold a key. With the controller, **A** taps the focused key. |
| Controls | How to start, then each controller button and its action |
| Stats | Frame rate, frame time, script CPU, GPU, render height, graphics preference and thermal state, with a 10-second frame time chart. Hitch markers use the recent median frame time. |
| Console | The page's `console` output with timestamps. Filter by warnings or errors, or clear it. A dot on the rail marks new warnings or errors. |

The menu remembers the last page for each title, separately for the second screen and the sheet. While a title loads, the menu shows Controls.

### Touchpad gestures

The pointer appears on the main screen while you use the touchpad and fades after a few seconds.

| Gesture | Result |
|---|---|
| Slide one finger | Move the pointer. Faster movement travels farther. |
| Tap | Click |
| Tap, then slide | Drag with the left button |
| Two-finger slide | Scroll |
| Pinch | Zoom, sent as a Ctrl + wheel event as on a laptop trackpad |
| Two-finger tap, or **Right click** | Right click |
| Hold **Click**, slide another finger | Drag |

When the page locks the pointer, the touchpad becomes a look surface and shows a crosshair. Movement is sent as `movementX`/`movementY`. To leave, tap **Esc Release** at the top right of the pad. It sends Escape, as a browser does.

## How the shell adapts a page

- **Pointer and wheel events.** The touchpad drives a virtual mouse with `pointerover`, `pointermove`, `pointerdown`, `pointerup`, `click`, `dblclick`, `contextmenu` and `wheel`, and the matching mouse events. Events go to the element under the pointer and honour pointer capture and pointer lock. The element under the pointer is the topmost one that takes presses, including a `div` with a click listener, and boxes follow CSS `zoom` ([details](INPUT.md#the-touchpad-and-the-page)).
- **Input mode.** In touch mode the page sees a coarse pointer and shows its own touch controls; in controller mode it sees what the title declares. The controller works in both. A title the device cannot play is marked in the library and does not launch ([Input capabilities](INPUT.md)).
- **Key scan.** The shell reads the JavaScript files the game loads. It looks for `KeyboardEvent.code` literals such as `'KeyM'` and single-character `.key` comparisons. Keys already mapped to the controller are left out, and up to 18 keys are offered. Three.js and its add-ons are skipped. **Shift**, **Ctrl** and **Alt** apply to the keys and clicks that follow.
- **Console capture.** `console.log`, `info`, `warn`, `error` and `debug` are forwarded in batches. The original console still runs.

## Architecture

The Java half is in `app/src/dev/threert/play/menu`. The guest half is `runtime/companion.ts`, installed in every game realm.

| Part | Role |
|---|---|
| `Menu` | The controller. Owns the model (mode, catalog, keys, console, stats), picks the host and routes the controller while the menu holds it. |
| `SecondScreen`, `Sheet` | The hosts: a non-focusable `Presentation` on the second display, or a side sheet with a scrim, corner handle and hints on the main screen |
| `MenuView` | The menu itself: rail, header and pages, the same for both hosts |
| `Rail`, `Nav` | The navigation rail and key navigation. `Nav` moves a focus ring between `Nav.Target`s by geometry. Composite controls move inside themselves first. |
| `Catalog`, `Feed`, `LibraryPages` | Sources and which are shown, the virtualized feed and the library pages |
| `Touchpad`, `KeyDeck`, `Legend`, `PerfView` | The game pages |
| `Theme`, `Widgets` | The palette, type, mark, icons and controller glyphs, and the shared buttons, chips, segmented control, stepper and scroll pane |
| `Cursor` | The pointer overlay on the main screen. It never takes input. |
| `KeyScan`, `Console`, `Stats` | Source key scan, console ring buffer and lock-free frame samples |

The menu talks to the game and the library through the existing bridge.

| Direction | Message |
|---|---|
| Game → menu | `{type: "companion", console: [[level, text], ...], dropped}`, `{type: "companion", pointerLock}` |
| Menu → game | `{type: "companion", op: "pointer", phase, x, y, dx, dy, buttons, button, locked}`, `op: "wheel"`, `op: "key"` |
| Library → menu | `{type: "focus", index, slug, quality, busy, message, guide}` after each change; `{type: "cover", slug, image}` (base64 JPEG) for each title listed in the boot's `covers`; `{type: "menu"}` when the mark is tapped |
| Menu → library | `{type: "set", selected, quality}`. Play and Benchmark are sent as the **A** and **Y** buttons. `{type: "layout", dual}` when the second screen comes or goes; `{type: "catalog", catalog, selected}` when the shown sources change. |

The library boots with `dual` and with the titles of shown sources only, so an `index` names the same title on both screens. With a second screen, the Activity hands the library's D-pad presses to the second screen's list (`Menu.libraryStep`) instead of the library.

Pointer coordinates use the 960 × 540 logical space of the main screen and are scaled to the page's `innerWidth` and `innerHeight`.

## Using it as a template

To port a desktop three.js app, start with the page as it is. The touchpad and keycaps cover mouse-and-keyboard input, and the menu needs nothing from the page. Add a [catalog profile](catalog/README.md) for controller bindings. Declare its `input` so devices that cannot play it say so before it opens ([Input capabilities](INPUT.md)). Keys bound there leave the keycaps, and the bindings appear on the Controls tab.

To add a page, give it an id in `MenuView.items()`, build its view in `MenuView`, and implement `Nav.Target` on its controls for key navigation. To ship your own titles, add a source to [`catalog/sources.json`](catalog/sources.json), or make yours the `default` source in place of Meshy Land. To change the look, edit `Theme`.

## Switches and checks

```sh
adb shell am force-stop dev.threert.play
adb shell am start -n dev.threert.play/.MainActivity --es dual off   # menu as a sheet on the main screen
adb shell am start -n dev.threert.play/.MainActivity --es dual on    # back to the second screen
```

The setting persists.

```sh
timeout 40 node --test --test-force-exit android/tests/companion.test.ts
bash android/tests/jvm.sh
```

## Cost

The second screen shares the GPU with the game. The previous version of the deck, which also mirrored the page's controls, was measured with `bench/run.py` at a fixed 720p, `handheld` variant, two 12-second rounds per title, on a Retroid Pocket Duo Lite on 2026-12-15.

| Title | Second screen | Average FPS | P95 ms | Script p50 ms | GPU p50 ms |
|---|---|---|---|---|---|
| Derby | on | 30.4 (one round) | 54.7 | 17.3 | 28.2 |
| Derby | off | 25.3, 31.0 | 72.1, 49.8 | 18.9, 16.9 | 38.1, 27.1 |

The Derby rounds vary more than the difference between having the second screen on or off. The second Derby round with the second screen was rejected because the controls were touched during the measurement. The current menu has not been measured again.

## Limitations

- There is no text entry in the menu. Pages that need typing still need an on-screen or physical keyboard.
- Two-finger scroll, pinch, the pointer-lock look mode and **Esc Release** have not been checked on the device. `adb input` cannot send multi-touch, and a title that requests pointer lock was not tested. The guest side has unit tests.
- The key scan finds literal key names. Keys built at run time, or read from `keyCode`, are not found.
- Sources come with the build. There is no way to add a source by address on the device.
