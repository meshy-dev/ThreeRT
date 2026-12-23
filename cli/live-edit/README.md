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

A plan is `{"add":[…],"change":[…],"remove":[…]}`. It applies completely or not at all. `--dry-run` checks one, `--json`
gives answers as data, and `--expect <version>` refuses to work on a version you have not seen.

## How it works

- **Assets are never changed.** `edits/<asset>.json` in the game's project holds every version of a list of operations.
  An edited asset is the source with that list applied, in the game and on the command line, by the same code. Commit the
  folder with the game. Edited GLB files are generated into `.threert/edit/`.
- **Pause** ([clock.ts](clock.ts), [stage.ts](stage.ts)). The builder rewrites `performance.now`, `Date`, timers,
  `requestAnimationFrame` and `Math.random` in the game's own source, and in the parts of three.js that measure time, to
  names that belong to the game's clock. While the clock stands still, the last frame's draw calls are repeated, so edits
  show with shadows and reflections. On resume the clock goes on from the same millisecond.
- **Which object** ([track.ts](track.ts), [pick.ts](pick.ts)). `GLTFLoader` is caught as three.js announces it. Its meshes
  carry a tag that survives `clone()`. Copies are named by the order they come to be, such as `rock#2`. A mesh made in
  code gets a GLB of its own on its first edit.
- **Swap** ([swap.ts](swap.ts)). The game keeps its own meshes. They get a new geometry with the same attributes and
  formats, so nothing has to compile, and undo gives them back the very buffers they had.
- **Colliders** ([physics.ts](physics.ts)). Rapier colliders that were made from an object's surface or box follow its new
  shape. The body keeps its place and speed.
- **Notes** ([edit-llm.ts](../src/edit-llm.ts)). One call per note. The model gets the catalogue, a short description of
  the object made by code, and the note. Its answer goes through the same validator as a plan from the command line. A
  plan that is refused goes back once with the reason. The operations are applied as soon as they have arrived; the
  sliders follow a moment later. Sliders and undo never call the model.

`claude` runs in an empty folder with no tools. It gets the note and the description of the clicked object, and nothing
else of the project.

## Tests

`npm test` runs the engine, command line and note tests, and the live ones when a desktop host is built. They play the
sample without a window, with fixed steps and scripted keys, and compare the game's state after every step.

```sh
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
- Sound and video go on during a pause. CSS animations do too.
- An asset compressed with Draco, meshopt or Basis textures can be clicked, but its compressed parts can't be edited.
- Colliders follow for Rapier only. A collider the game made from numbers of its own, not from the mesh, stays as it is.
- Colours are written into the material and the vertices. On a part with a picture texture a new colour tints the picture.
