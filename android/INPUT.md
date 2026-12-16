# Input capabilities

A title says what it needs. A device says what it has. ThreeRT matches the two before a title opens, so a title the device cannot play is known in the library, in the build and on a desktop, not halfway into a match. The idea follows PocketJS's capability contracts ([pocket-nexus/pocketjs](https://github.com/pocket-nexus/pocketjs), `contracts/spec/capabilities.ts`, `modality.ts`, `admission.ts`): a registry of ids that name behavior, never a device model; a profile per device; a requirement per title; and a list of misses instead of a bare refusal.

| Part | Where |
|---|---|
| Ids, schemes, admission and the words the library shows | [`catalog/capabilities.ts`](catalog/capabilities.ts) |
| The same rules on the device | [`Admission.java`](app/src/dev/threert/play/Admission.java), [`Capabilities.java`](app/src/dev/threert/play/Capabilities.java) |
| Shared fixtures for both | [`catalog/test/admission.tsv`](catalog/test/admission.tsv) |
| What each title declares | `input` in [`catalog/profiles.ts`](catalog/profiles.ts) (Meshy Land, copied into `land.json`) or [`catalog/sources.json`](catalog/sources.json) |
| Reference devices and the static matrix | [`catalog/devices.json`](catalog/devices.json), [`catalog/admit.ts`](catalog/admit.ts) |
| How to adapt a title | [`.claude/skills/threert-input-adaptation`](../.claude/skills/threert-input-adaptation/SKILL.md) |

## Capabilities

| Id | Meaning | Detected on Android when |
|---|---|---|
| `input.buttons` | D-pad, face buttons, shoulders and Start, normalized by `Pad.java` | A non-virtual input device reports `SOURCE_GAMEPAD`, or a joystick has **A** |
| `input.analog.left` | A left stick. A D-pad is not a stick. | That controller has `AXIS_X` and `AXIS_Y` |
| `input.analog.right` | A right stick | `AXIS_Z` and `AXIS_RZ`, or `AXIS_RX` and `AXIS_RY` |
| `input.touch` | Contacts on the screen that shows the game | A touchscreen device and `FEATURE_TOUCHSCREEN` |
| `input.touch.auxiliary` | Contacts on the second screen, where the menu's touchpad lives. Needs `display.auxiliary`. | The menu is on a second screen and there are two touch panels |
| `input.pointer` | A real mouse or trackpad | An external mouse whose name does not say "virtual". A handheld's virtual-mouse mode is the controller. |
| `input.text` | A hardware keyboard | `Configuration.keyboard` is `QWERTY` |
| `display.auxiliary` | A second screen beside the game | The menu is on a second screen |

The Activity reads them again when a controller comes or goes, when the second screen comes or goes and when the setting changes. The Retroid Pocket Duo Lite reports every id but `input.pointer` and `input.text`.

## What a title declares

A title lists the ways it can be played and what each way needs. A scheme it leaves out cannot play it.

```json
"input": {
  "gamepad": { "needs": ["input.buttons", "input.analog.right"], "pointer": "coarse" },
  "touch": { "needs": ["input.touch"], "controls": "page" }
}
```

| Field | Meaning |
|---|---|
| `gamepad.needs` | What the controller mapping needs. Always `input.buttons`. Add a stick only when the bindings need it and nothing else covers it: the D-pad repeats the left stick's keys, so most titles need no stick. |
| `gamepad.pointer` | What the page is told while a controller plays it. Absent or `fine`: a desktop page driven by the keys and mouse the profile synthesizes. `coarse`: the profile plays through the page's own touch controls, so they stay on screen. |
| `touch.needs` | Usually `input.touch` |
| `touch.controls` | `page`: the page shows its own touch controls on a coarse pointer. `direct`: taps and drags on the scene are the game and nothing appears. |

The build rejects a shipped title without a valid `input` (unknown ids or schemes, a gamepad without `input.buttons`, `input.touch.auxiliary` without `display.auxiliary`, a missing `controls`). An opened local project declares nothing. It is admitted in the device's mode, because nothing about it is known before it runs.

## Input mode

A device with buttons and a touchscreen offers both modes. **Settings › Controls** switches between **Controller** (the default) and **Touch**. The choice persists. A device without a touchscreen is always in controller mode and one without buttons is always in touch mode; Settings says so instead of offering a switch.

Touch mode changes what the player sees, never what works. The controller keeps working in every title and every page.

| | Controller mode | Touch mode |
|---|---|---|
| Page pointer | What the title declares for `gamepad` (usually `fine`) | `coarse` |
| Page touch controls | Hidden, unless the title declares `pointer: "coarse"` | Shown |
| Library | Controller glyphs and key hints | Tap hints and a graphics selector without button glyphs |
| Pocket HUD buttons (`native/src/overlay.js`) | A glyph disc and a label | A plain label. The button's controller key still presses it. |
| Single-screen menu mark | Fades after the hint | Stays in view, with a larger handle |
| Loading and result hints | Button names | Where to tap |

The page sees its pointer through `matchMedia('(pointer: …)')`, `(hover: …)`, `navigator.maxTouchPoints` (5 or 0) and `ontouchstart` (`runtime/dom.ts`). Real touches reach the page in either mode.

## Admission

`admit(input, capabilities, mode)` tries the mode's own scheme first, then the other one. A title that only one scheme can play is still admitted, and says so. A title no scheme can play lists what each scheme misses.

| Result | Tile badge | Hint line |
|---|---|---|
| The mode's scheme | none | none |
| The other scheme | **Touch only** or **Controller only** | Plays by touch · This title has no controller support |
| Only touch misses | **Needs touch** | Not available on this device · Needs a touchscreen |
| Only the controller misses | **Needs controller** | Not available on this device · Needs a controller with a right stick |
| Both miss | **Unavailable** | Not available on this device · Needs a controller with a left stick or a touchscreen |

An unavailable title stays in the list, dimmed, with its badge. **Play** and **Benchmark** are disabled on both screens, **A** and **Y** show the sentence instead of launching, and the Activity refuses a launch that gets past them.

## Static matrix

`catalog/admit.ts` answers "would it run there?" for every shipped title on every reference device, with nothing installed:

```sh
node android/catalog/admit.ts                         # every device in devices.json, every mode it offers
node android/catalog/admit.ts --device controller-only
node android/catalog/admit.ts --caps input.buttons --mode gamepad
node android/catalog/admit.ts --json
```

On a D-pad-only device, Snowball needs a right stick or a touchscreen. Everything else plays everywhere in the reference set. Add a device to `devices.json` to ask about it.

## The touchpad and the page

The second screen's touchpad, and a touch that starts where the HUD has no tracked node, find their element in `runtime/hit.ts`:

- Any element that listens for a press (`click`, `pointerdown`, `touchstart` and the rest) is a target, as well as buttons, inputs, labels, links, `[role=button]`, `[data-action]` and `[tabindex]`. A `div` with a click listener is a button.
- The topmost target wins: a descendant over its ancestor, a later element over an earlier one.
- The HUD WebView reports targets whose centre is covered by something else or has pointer events turned off, and the touchpad skips them.
- Boxes say where the page draws a node. Chromium before 128 reports boxes inside a CSS `zoom` in unzoomed pixels. Snowball zooms its home card to fit, so its character cards were measured a third larger and further right than they were drawn, and touchpad clicks landed on a neighbour or on the canvas. `runtime/hud.ts` now scales each box by the zoom above it.

## Checks

```sh
node --test android/catalog/test/*.test.ts     # admission fixtures, notices, every title's input, the matrix
node --test android/ui/*.test.ts android/tests/hit.test.ts
bash android/tests/jvm.sh                      # Admission.java against the same fixtures
```

A development build accepts a capability override, to see the library as another device would:

```sh
adb shell am start -n dev.threert.play/.MainActivity --es capabilities input.buttons                    # D-pad only
adb shell am start -n dev.threert.play/.MainActivity --es capabilities input.buttons,input.analog.left,input.analog.right
adb shell am start -n dev.threert.play/.MainActivity --es capabilities input.touch                      # a phone
```

The log reports `Input <mode> [<capabilities>]` whenever either changes.

## Limitations

- Every reference device is a guess at its capabilities. Only the Retroid Pocket Duo Lite was checked against `Capabilities.detect`.
- `input.pointer`, `input.text` and `input.touch.auxiliary` are detected, but no title needs them yet.
- A title whose page reads touch support in a way `runtime/dom.ts` does not answer, such as a user-agent check, keeps its own idea of the device. Read its source before declaring `page`.
- Benchmarks run in the device's mode. Most titles now measure with a fine pointer and without their touch controls, where they used to always run with a coarse one.
