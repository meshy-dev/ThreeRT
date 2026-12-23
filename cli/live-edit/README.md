# Live edit

Pause a running three.js game, click an object, write what should change, and go on playing with the changed object.
Works on the native desktop host, with games drawn by `WebGPURenderer`.

```sh
node cli/threert.ts edit play --project cli/live-edit/sample/rock-yard
```

The first start builds the desktop host if there is none yet, which takes several minutes and needs Rust (see the
[desktop guide](../../webgpu/HYBRID.md)). `THREERT_HYBRID_HOST=<path>` names a host that is already built. Notes are read
by the `claude` command, which has to be installed and signed in. Sliders, undo and the command line work without it.

1. Run around with WASD or the arrow keys, jump with Space. Press `` ` `` or click “Pause and edit”.
2. Click a rock, a crate, the lantern, a mushroom or the plant. Choose “only this one” or “all copies”.
3. Write a note, such as “make the top flatter and mossy”, and press Enter.
4. Move the sliders, undo (also Cmd+Z), write another note. Press `` ` `` to go on.

A game of your own: `node cli/threert.ts edit play --project ../my-game --entry src/main.ts`.

## What a note can do

The operations are in one catalogue, [edit-ops.ts](../src/edit-ops.ts): flatten, scale, taper, roughen, smooth, round,
push, lean, twist, recolor, shade, finish, cover and glow. The command line's help, the validator, the model's
instructions and the sliders all read it, so a new operation is one new entry there. `threert edit ops` prints it.

Not possible, and said so in the panel: how the game behaves, movement, sound, text, new objects, new parts.

## The command line

It works with or without the game. A paused game shows a change made this way at once.

```sh
threert edit list                       # the project's GLB files and their edits
threert edit show rock                  # parts, sizes, materials, copies, edits
threert edit apply rock --copy rock#2 --step '{"op":"flatten","where":"top","depth":0.4}'
threert edit set rock flatten1.depth 0.2
threert edit undo rock
threert edit export rock --out edited   # the edited GLB
threert edit preview rock --out rock.png
```

A plan is `{"add":[…],"change":[…],"remove":[…]}`. It applies completely or not at all. `--dry-run` checks a change
without saving it, `--json` gives answers as data, and `--expect <version>` refuses to work on a version you have not
seen (a slider that is dragged again right away keeps its version). A command refuses options it does not take, and a
plan with a field it does not know.

## How it works

- **Assets are never changed.** `edits/<asset>.json` in the game's project holds every version of a list of operations.
  An edited asset is the source with that list applied, in the game and on the command line, by the same code. Commit
  the folder with the game. The game, the command line and agents may write at the same time; no change is lost. Edited
  GLB files are generated into `.threert/edit/`.
- **Pause** ([clock.ts](clock.ts), [stage.ts](stage.ts)). The builder rewrites `performance.now`, `Date`, timers,
  `requestAnimationFrame` and `Math.random` in the game's own source, and in the parts of three.js that measure time, to
  names that belong to the game's clock. While the clock stands still, the last frame's draw calls are repeated, each
  with the camera, places, lights and materials it had, so edits show with shadows and reflections. Keys and clicks stay
  with the panel, and a locked pointer is let go. On resume the clock goes on from the same millisecond.
- **Which object** ([track.ts](track.ts), [pick.ts](pick.ts)). `GLTFLoader` is caught as three.js announces it. Its
  meshes carry a tag that survives `clone()`. Copies are named by the order they come to be, such as `rock#2`. One that
  appears where an earlier one first stood, after that one has left the screen, has its name: a level that starts again
  keeps the edits of single copies. A mesh made in code, or a GLB that the game parses from bytes of its own, gets a
  file in the project on its first edit. A click goes through post-processing, and through a surface that shows the
  picture of another scene.
- **Swap** ([swap.ts](swap.ts)). The game keeps its own meshes. They get a new geometry with the same attributes and
  formats, so nothing has to compile, and undo gives them back the very buffers they had. Buffers that an edit leaves
  alone are shared, and an edit of the look alone leaves the geometry as it is. Only the first paint on objects without
  vertex colours needs a new shader, which takes about half a second once in a session. No edit is written to the
  game's materials: the edited look is put on while a picture is drawn and taken off again. A hit flash or a flicker
  that the game puts on a material therefore still shows, and a material shared with other objects stays as it is.
  An animated object that is scaled keeps its skeleton: the scale sits above the top bones, in the game and in the saved
  GLB, and the clip plays on. Copies with looks of their own are worked out one by one, the clicked one first. While
  a slider is dragged the others follow when there is time.
- **Colliders** ([physics.ts](physics.ts)). Rapier colliders that were made from an object's surface or box follow its
  new shape once a slider is let go. The body keeps its place and speed. New colliders, and sizes that the game sets
  later, are fitted to the edit within three frames.
- **Notes** ([edit-llm.ts](../src/edit-llm.ts)). One call per note. The model gets the catalogue, a short description of
  the object made by code, and the note. Its answer goes through the same validator as a plan from the command line. A
  plan that is refused goes back once with the reason. The operations are applied as soon as they have arrived; the
  sliders follow a moment later. Sliders and undo never call the model.

`claude` runs in an empty folder with no tools. It gets the note and the description of the clicked object, and nothing
else of the project.

## Tests

`npm test` runs the engine, command line and note tests, and the live ones when a desktop host is built. They play the
sample without a window, with fixed steps and scripted keys, and compare the game's state after every step.
[sample/odd-game](sample/odd-game/src/world.ts) is a second game for them, built in ways that are hard on a live editor.

```sh
node --test cli/test/edit-game.test.ts                    # the in-game code with three.js alone, without the host
node --test cli/test/edit-draw.test.ts                    # what a paused game draws again, and what a click hits
node --test cli/test/edit-live.test.ts                    # pause, swap, colliders, undo, restart, failures
node cli/live-edit/bench/window.ts                        # the same loop in a real window, about a minute
node cli/live-edit/bench/run.ts base,haiku --runs 5       # test notes through one or more setups
node cli/live-edit/bench/report.ts base,haiku --fails     # judge the answers
node cli/live-edit/bench/loop.ts --window                 # every stage of the loop timed in the running game
```

The notes and how they are judged are in [notes/](notes/README.md), the measurements in
[bench/RESULTS.md](bench/RESULTS.md).

## Limits

- Desktop only, on macOS so far. The code has nothing for Windows that has been tried.
- A project that has a Vite configuration can't be opened yet.
- `import()` and `Promise` are not part of the game's clock. Work that was under way at the pause, such as a file being
  loaded or a shader compiling, ends during the pause, and the game's code after its `await` runs then.
- A game that takes its timers or clock out of `window`, or uses another name for `window` (`const { setTimeout } =
  window`, `const w = window`), keeps those running during a pause.
- CSS animations go on during a pause. The desktop host plays no sound, so nothing has been done about sound.
- `onBeforeRender`, `onAfterRender` and `onRenderUpdate` run whenever a picture is drawn, also during a pause. Game code
  that counts or moves something there goes on counting. On an object whose look has been edited, `mesh.material` is a
  copy during these calls. It has the game's values, textures and `userData`, but data that the game keeps in a map by
  material is not found under it, and a value the game steps on there does not add up.
- A mesh whose vertices the game rewrites while it runs can't be edited: the game would undo the edit. The panel says so.
- A mesh with several materials, and a `BatchedMesh`, can't be edited. The panel says so.
- When the game gives an edited object another look and leaves it on for half a second, the edit is worked out again from
  the new look. Until then the object shows the game's look where the two disagree. A colour or glow that never rests,
  such as a slow pulse, therefore stays the game's, and only the rest of the edit shows.
- “Wider” works on both horizontal directions: an object that is made twice as wide is twice as deep as well.
- All instances of an `InstancedMesh` change together. The panel says how many there are.
- Copies are told apart by the order in which the game makes them. In a game that makes them in another order every time,
  an edit of “only this one” can return on another copy after a restart. An edit of all copies is not affected. A level
  that is built again with its objects in other places has new copies, without the edits of single ones. And an enemy that
  appears where an edited one first stood, after that has gone, counts as the same one.
- A screen in the game's world that the game has not redrawn for a second counts as a plain surface: a click picks the
  screen, and an edit shows on it when the game draws it again.
- Textures that a game draws on from frame to frame, such as tracks in snow or water, stand still during a pause. If an
  edited object is drawn into one, it goes on for 60 pictures after the edit so that the edit shows, and a trail in it
  fades. The after-image effect of three.js always fades during a pause.
- What a game changes between two draws of one frame is repeated for places, visibility, materials, lights, fog and
  background, and for the textures and numbers of a full-screen step. Other values, such as a uniform in the world, have
  their last value in both.
- Shadows with `autoUpdate = false` keep the object's old shape until the game draws them again.
- With an `ArrayCamera` a click finds nothing.
- When macOS resets the graphics processor, as it does when it is overloaded, the desktop host can lose a picture, stop
  answering or end. That also happens without live edit. Edits are saved by then.
- Scaling a machine with moving parts scales every part where it is. Its hinges stay, so moving parts can shift. The
  answer warns of it.
- Files that use `import.meta.url` are built without the game's `tsconfig.json`, in ordinary builds too.
- The desktop host closes its window on Escape without asking the game, so Escape can't close the panel. The host sets up
  no Edit menu, so Cmd+V into a note may do nothing. Nobody has tried it yet.
- An asset compressed with Draco, meshopt or Basis textures can be clicked, but its compressed parts can't be edited.
- Colliders follow for Rapier only. A collider the game made from numbers of its own, not from the mesh, stays as it is.
- A new colour is a tint. On a part with a picture texture a new colour tints the picture.
