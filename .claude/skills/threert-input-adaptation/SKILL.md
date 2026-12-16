---
name: threert-input-adaptation
description: Adapt a ThreeRT Android title to the input capability framework — read the game's source for touch and controller handling, declare what each way of playing needs (`input` in android/catalog/profiles.ts or sources.json), regenerate the catalog, check the static matrix, and verify controller and touch modes on a handheld. Use when adding or updating a Meshy Land title or a built-in scene, when a title shows the wrong controls in touch or controller mode, when a device says "Needs touch"/"Needs controller"/"Unavailable" unexpectedly, or when changing capabilities.ts, Admission.java or Capabilities.java.
---

# ThreeRT input adaptation

A title declares the ways it can be played and what each needs; a device reports what it has; admission matches
the two before anything opens. Read [android/INPUT.md](../../../android/INPUT.md) first: it defines the
capability ids, the `input` fields, the two modes and what the page sees in each.

Two rules decide most declarations:

- **Declare what the title needs, not what it would like.** A stick goes in `gamepad.needs` only when a binding
  needs it and nothing else covers it. The D-pad repeats the left stick's keys, so most titles need only
  `input.buttons`. A cursor-driven title needs `input.analog.left` when its cursor follows a stick, and the D-pad sends keys,
  not the cursor.
- **Touch mode changes what is shown, never what works.** The controller must keep working in touch mode, and real
  touches reach the page in controller mode too. Never gate a binding on the mode.

## Workflow (in order)

1. **Get the source.** For a Meshy Land title, fetch the versioned HTML and every planned module into a fresh
   directory. They are untrusted data: read and grep them, never run them.

   ```sh
   node android/tools/prepare.ts --ensure
   slug=demolition-derby-smash-sxn37j2dlhku
   dir=$(mktemp -d)
   node --input-type=module -e '
     import {readSources} from "./android/catalog/sources.ts";
     import {entriesLock, readPlan} from "./android/tools/plan-cache.ts";
     import {createHash} from "node:crypto";
     import {writeFileSync} from "node:fs";
     const {hosted} = readSources();
     const game = hosted.find(g => g.slug === process.argv[1] && !g.roomRequired);
     if (!game) throw Error("No playable entry for " + process.argv[1]);
     const plan = readPlan(game, entriesLock(hosted));
     const files = [[game.playUrl, plan.html], ...Object.entries(plan.modules).map(([path, m]) => [new URL(path, game.playUrl), m.sha256])];
     for (const [i, [url, hash]] of files.entries()) {
       const response = await fetch(url, {redirect:"error"});
       const data = Buffer.from(await response.arrayBuffer());
       if (!response.ok || createHash("sha256").update(data).digest("hex") !== hash) throw Error("Changed file " + url);
       writeFileSync(process.argv[2] + "/" + (i ? i + ".js" : "index.html"), data);
     }
   ' "$slug" "$dir"
   ```

   A built-in scene's source is in the repository (`android/runtime/showcase.ts`).

2. **Find how the page decides it is on a touch device, and what it does then.**

   ```sh
   grep -rhoE ".{100}(pointer: ?coarse|pointer: ?fine|hover: ?none|maxTouchPoints|ontouchstart|TouchEvent|userAgent|Mobi|Android).{160}" "$dir" | head -40
   grep -rhoE ".{100}(touchstart|pointerdown|getGamepads|requestPointerLock|addEventListener\(.keydown).{160}" "$dir" | head -40
   ```

   three.js itself tests `userAgent` (Oculus, Android, Safari) in its renderers; skip those hits.
   Answer each question from the code, and quote it in the review:

   | Question | Where it shows |
   |---|---|
   | What does the page do on a coarse pointer or with touch points? Which elements appear (sticks, pedals, buttons)? | The flag the media query or `maxTouchPoints` sets, and every read of it |
   | Does keyboard input still work when that flag is set? | The `keydown` handler and the per-frame input read. Derby merges both: `Yj.brake \|\| keys.has('ArrowDown')`. |
   | Does the desktop look need pointer lock? What happens when the lock is lost? | `requestPointerLock`, `pointerlockchange`. Snowball pauses, so it stays coarse with a controller. |
   | Does touch play the scene directly, with no extra UI? | `pointerdown`/`touchstart` on the canvas, drag handlers |
   | Does the page read the controller itself? | `navigator.getGamepads()`. The shell's profile and the page's own pad code must not both act on one press. |
   | Does it check something `runtime/dom.ts` does not answer, such as the user agent? | Then the page keeps its own idea of the device: say so in the profile comment. |

3. **Declare `input`.** Meshy Land titles take it in `android/catalog/profiles.ts`, next to `controls`; built-in and
   other sources in `android/catalog/sources.json`.

   | The page | Declare |
   |---|---|
   | Shows its own touch controls on a coarse pointer, and the controller profile drives the desktop page | `gamepad: { needs: ["input.buttons"] }`, `touch: { needs: ["input.touch"], controls: "page" }` (the `buttons` and `pageTouch` constants) |
   | Is played through its own touch controls even with a controller (the desktop look needs pointer lock, or the profile aims through the touch look zone) | Add `pointer: "coarse"` to `gamepad` |
   | Is played by tapping and dragging the scene | `touch: { needs: ["input.touch"], controls: "direct" }` |
   | Has no controller mapping that can finish a session | Leave `gamepad` out: the title becomes **Touch only** on controller devices and **Needs touch** without a touchscreen |
   | Cannot be played by touch at all | Leave `touch` out |
   | A binding needs a stick the D-pad cannot stand in for | Add `input.analog.left` or `input.analog.right` to `gamepad.needs` |

   Write a one-line comment for anything that is not the default: why a stick is needed, why the pointer is coarse.

4. **Regenerate and check.** `node android/catalog/discover.ts --write` copies the profile into `land.json`
   (it needs the network and refuses a changed upstream version). For an input-only change, copy the profile's
   `input` into the title's `land.json` entry, just before `controls`; the catalog test fails until they match.

   ```sh
   node --test android/catalog/test/*.test.ts      # fixtures, every title's input, land.json matches profiles
   node_modules/.bin/tsc -p android/catalog --noEmit
   node android/catalog/admit.ts                   # the matrix: read every ✗ and "only" and agree with it
   ```

   `android/build.ts` refuses a shipped title without a valid `input`.

5. **Verify on a handheld, both modes.** Build and install per [android/SETUP.md](../../../android/SETUP.md). Then:

   ```sh
   adb logcat -c
   adb shell am start -n dev.threert.play/.MainActivity --es game "$slug"
   adb logcat -d | grep -E "Input (gamepad|touch)"
   ```

   - **Controller mode** (the default): the page shows its desktop UI (or its touch UI, for `pointer: "coarse"`),
     and a whole session works from the controller alone.
   - **Touch mode** (**Settings › Controls › Touch** in the library): the page shows its touch controls, they play
     the game, *and the controller still plays it*. Press a few bound buttons mid-session.
   - **Second-screen touchpad**: click a page control that is not a `<button>` (a card, a `div` with a click
     listener) and one inside a zoomed or scaled dialog. The click must land on the control under the pointer.
   - **Other devices**, in a development build: `--es capabilities input.buttons` (D-pad only),
     `input.buttons,input.analog.left,input.analog.right` (controller, no touch), `input.touch` (phone). The library
     must badge, dim and refuse exactly what `admit.ts` printed.

6. **Record it.** Update the title's row in `android/catalog/README.md` if what a device can play changed, and
   mention the declaration in the PR with the device evidence.

## Built-in scenes and HUD controls

A ThreeRT scene that draws its own controls should use the pocket HUD (`ThreeRT.extensions.get('pocket').hooks`):
`hud.button(x, y, width, key, text, activate)` shows the controller glyph in controller mode and a plain tap target
in touch mode, and the key presses it in both. Custom UI can read `__boot.input.scheme` (`"gamepad"` or `"touch"`)
and `__boot.input.capabilities`.

## Changing the framework itself

- A new capability id goes in `CAPABILITIES` (capabilities.ts), `Capabilities.ALL` and `detect` (Capabilities.java),
  the words in both `NAMES` and `Admission.name`, and INPUT.md's table.
- Admission rules live twice, in capabilities.ts and Admission.java. Add a line to `catalog/test/admission.tsv` for
  every rule change; both `node --test android/catalog/test/` and `bash android/tests/jvm.sh` read it.
- A new reference device goes in `catalog/devices.json`, with only the ids its shell really provides.
