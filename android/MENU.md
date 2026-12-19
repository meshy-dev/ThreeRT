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

A dual-screen launcher can sit on the second screen, and Android opens an app on the screen it was opened from. When ThreeRT opens on the second screen, it moves to the main screen at once, so the game is on top and the menu below whichever screen you opened it from. The move keeps the running app and its game. `--es dual off` turns this off along with the menu's second screen.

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
- **Settings** chooses **Controller** or **Touch** mode on a device that has both (see [Input capabilities](INPUT.md)), offers the same three graphics preferences as the main screen (Auto, Quality and Performance), and turns on **Diagnostics** for ray-traced projects (shown on the Stats page from the next title).

If the second screen goes away, the main screen returns to the grid. If it comes back, the main screen shows the selected title again.

## Sources

ThreeRT is the player. Sources supply titles, as package sources do for a package manager. **GitHub** lists projects that publish a ThreeRT package ([docs/PROJECTS.md](../docs/PROJECTS.md)): EdinburghRT ships listed, and a `threert://github.com/<owner>/<repo>` link adds a repository. **Meshy Land** is enabled by default on game handhelds. It lists Lockdown, Neon Coast, Brick Siege, Snowball Showdown and Fall Line. **This device** supplies **Open project**.

Meshy Land is `handheldsOnly`: it shows by default only on game handhelds, devices with a built-in controller and no phone (Capabilities.handheld). On phones and tablets it starts off, and its Sources card says so; its switch turns it on, and the choice persists. GitHub projects and EdinburghRT show everywhere.

The default source stays out of the way. The first screen is the library, with no setup step and no source prompt. Meshy Land appears as the source line of its titles, as **Default source** in its heading in the list, and on the **Sources** page.

**Sources** lists each source with a fan of its covers, its kind (**Default**, **Included**, **GitHub** or **Local**), address, title count and last update.

- A switch shows or hides the source's titles on both screens. The last shown source cannot be turned off. The choice persists.
- **Show every source** appears when a source is hidden and turns them all back on.
- On the second screen, tap a source to list only its titles.
- **Add a source** sits below the list. Adding your own sources is in development: a source will be a feed address that ThreeRT follows for new titles, as an RSS reader follows a feed or a package manager its sources. Until then, pressing the card says so.

A build's sources are set in [`catalog/sources.json`](catalog/sources.json). Exactly one source is `default`. A source names a folder of `manifests`, one `threert.json` per title whose plans are made by [`tools/prepare.ts`](catalog/README.md), names a hosted `catalog` file, or lists its `games` inline. A folder's titles are listed in their manifests' `origin.rank` order.

```json
{
  "sources": [
    {"id": "meshy.land", "name": "Meshy Land", "kind": "included", "default": true, "url": "https://meshy.land/",
     "manifests": "games", "collection": "Popular games and selected titles", "description": "…"},
    {"id": "device", "name": "This device", "kind": "local", "description": "…", "games": [{"slug": "open", "…": "…"}]}
  ]
}
```

`build.ts` writes the packaged `catalog.json`: the `sources`, the `coverImages`, then every title with its `source`, grouped by source in this order. A catalog without `sources` reads as one source named by its `provider` field.

Sources are fixed at build time. A user cannot add a source by address yet. Hosted titles need module plans made by `tools/prepare.ts`, so a source added at run time would have to publish plans with its titles.

Each feed row shows a 2:1 cover beside the title. Each source card shows a fan of its first three covers. A cover is the same picture as the title's tile on the main screen: the title's own cover image when its manifest names one (`"cover": "cover.webp"`, beside `threert.json`), otherwise an original print for its genre. Every hosted title uses its Meshy Land listing's card, cropped to 2:1 and stored as a 512 × 256 WebP, the size of a library tile and of the largest texture PocketJS takes. The library realm reads no files, so `catalog.json` carries the images as `data:` URLs in `coverImages`, by slug; a launched game's record never includes them. The library guest decodes them before its first layout, paints each cover once at 256 × 128 for the menu and posts it as a JPEG; the menu keeps it for the rest of the session. Until a cover arrives, a wash in the genre's tint holds its place.

## Pages in a game

| Page | Contents |
|---|---|
| Touchpad (second screen) | A laptop-style touchpad that fills the page, with **Click**, **Right click** and the keyboard key below it. The keyboard key opens a full keyboard over the top half of the second screen, with the touchpad below it. |
| Keys (sheet) | Keycaps for the keys found in the game's source, in a grid. Touch to hold a key. With the controller, **A** taps the focused key. |
| Controls | Each controller button and its action. How to start a title is on the main screen in the library, not repeated here |
| Stats | Frame rate, frame time, script CPU, GPU, render height, graphics preference and thermal state, with a 10-second frame time chart. Hitch markers use the recent median frame time. A hybrid GitHub project (EdinburghRT) adds the **Ray tracing** switch above them where the GPU traces (it lasts the session: each launch starts traced); with **Settings › Diagnostics** on, the page's report (GPU, ray queries, whether the view is traced and if not why, trace size, denoiser) follows it. |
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

### Keyboard

The keyboard is only on a dual-screen handheld's second screen; a single screen keeps the **Keys** page. The key at the right end of the touchpad's button row opens it. It takes the top half of the second screen, and the touchpad moves below it, as on Omarchy Pocket's lower screen. The rail and the header come back when it closes. The menu remembers per title whether it was open.

| Row | Keys |
|---|---|
| 1 | Esc, 1 to 0 |
| 2 | Tab, Q to P |
| 3 | Ctrl, A to L, Backspace |
| 4 | Shift, Z to M, ↑, Enter |
| 5 | Fn, Alt, Space, ← ↓ → |

**Fn** swaps in F1 to F12, the punctuation keys (`-` `=` `[` `]` `\` `;` `'` `` ` `` `,` `.` `/`), Insert, Delete, Home, End, Page Up and Page Down. It stays on until it is tapped again.

- Every key is held while it is touched, so keys chord across both thumbs: hold Shift and W to run.
- A quick tap of Shift, Ctrl or Alt applies it to the next key, as on a phone. Tap it again to take it back.
- Keys the game reads are lit: their labels turn orange over an orange rim. That includes keys the controller already sends. A dot on **Fn** means some are on the other layer.
- With the controller, the D-pad moves between keys and **A** taps the focused one.
- Keys are sent with US-layout `key` values, so Shift + 1 types `!`.

## How the shell adapts a page

- **Pointer and wheel events.** The touchpad drives a virtual mouse with `pointerover`, `pointermove`, `pointerdown`, `pointerup`, `click`, `dblclick`, `contextmenu` and `wheel`, and the matching mouse events. Events go to the element under the pointer and honour pointer capture and pointer lock. The element under the pointer is the topmost one that takes presses, including a `div` with a click listener, and boxes follow CSS `zoom` ([details](INPUT.md#the-touchpad-and-the-page)).
- **Input mode.** In touch mode the page sees a coarse pointer and shows its own touch controls; in controller mode it sees what the title declares. The controller works in both. A title the device cannot play is marked in the library and does not launch ([Input capabilities](INPUT.md)).
- **Key scan.** The shell reads the JavaScript files the game loads. It looks for `KeyboardEvent.code` literals such as `'KeyM'` and single-character `.key` comparisons. Three.js and its add-ons are skipped. On a single screen, keys already mapped to the controller are left out, and up to 18 keys get keycaps. On a second screen, the keyboard lights every key found and every key the controller sends. **Shift**, **Ctrl** and **Alt** apply to the keys and clicks that follow.
- **A page without a DOM.** A local or packaged ThreeRT project, and the built-in sample, has a document that only makes canvases. There the touchpad's pointer events and the keys go to the window.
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
| `Touchpad`, `Keyboard`, `KeyDeck`, `Legend`, `PerfView` | The game pages: the second screen's touchpad and keyboard, the sheet's keycaps, controls and stats |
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

To port a desktop three.js app, start with the page as it is. The touchpad, the keyboard and the keycaps cover mouse-and-keyboard input, and the menu needs nothing from the page. Add a [catalog profile](catalog/README.md) for controller bindings. Declare its `input` so devices that cannot play it say so before it opens ([Input capabilities](INPUT.md)). Keys bound there leave the sheet's keycaps, and the bindings appear on the Controls tab.

## Starting a title

While a title starts, the main screen shows its splash until the game's first frame. By default that is the ThreeRT mark as it plays at the end of [threert.dev](https://threert.dev): the path of light turns inside the triangle and leaves afterimages, and a glint runs round it. The title, what is loading, and how to open the menu sit below it. A title's `threert.json` can replace it with its own `splash` ([cli/README.md](../cli/README.md#splash)): an image on a colour, or only the colour. Then nothing of ThreeRT's is drawn over it. A game can also show its own splash from its first frame.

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

- On a single screen the menu has no full keyboard: the **Keys** page offers only the keys found in the game's source. A page that needs typing needs a dual-screen handheld's keyboard or a physical one.
- The second screen's keyboard does not repeat a held key, and it types a US layout only.
- Two-finger scroll, pinch, the pointer-lock look mode and **Esc Release** have not been checked on the device. `adb input` cannot send multi-touch, and a title that requests pointer lock was not tested. The guest side has unit tests.
- The key scan finds literal key names. Keys built at run time, or read from `keyCode`, are not found.
- Sources come with the build. There is no way to add a source by address on the device.
