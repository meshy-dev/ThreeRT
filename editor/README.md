# ThreeRT editor

Pause a running three.js game, click an object, write what should change, and go on playing with the changed object.
The game needs no preparation. Games drawn by `WebGPURenderer` play on the native desktop host or in a browser page, those
drawn by `WebGLRenderer` in a browser page, with a Vite project, a plain page or a single entry file.

[INTENTION.md](INTENTION.md) says what the editor is for and what every change to it has to keep.

```sh
node cli/threert.ts edit play --project editor/sample/rock-yard
```

The first start builds the desktop host if there is none yet, which takes several minutes and needs Rust (see the
[desktop guide](../webgpu/HYBRID.md)). `THREERT_HYBRID_HOST=<path>` names a host that is already built. Notes are read
by the `claude` command, which has to be installed and signed in. Sliders, undo and the command line work without it.

1. Run around with WASD or the arrow keys, jump with Space. Press `` ` `` or click “Pause and edit”. The button fades
   while the mouse is still.
2. Look around: drag to turn around what is under the pointer, Shift-drag to move sideways, scroll to come closer, WASD
   and QE to fly. The game's own view is back on resume, or with the button.
3. Click a rock, a crate, the lantern, a mushroom or the plant. Choose “only this one” or “all copies”.
4. Write a note, such as “make the top flatter and mossy”, and press Enter.
5. Some notes need something that only you can show, such as “put it over there”. The panel then says what it needs and
   the game is yours again: fly there, or press `` ` `` and walk there, pause again and click the place. Or answer in your
   own words, or press “Never mind” or Escape.
6. Move the sliders, undo (also Cmd+Z), write another note. All of them work on the object that is selected. Press
   `` ` `` to go on.

A game of your own: `node cli/threert.ts edit play --project ../my-game`. A project without a `threert.json` opens in a
browser page, and so does one that Vite builds or that draws with `WebGLRenderer`, and any other with `--web`. `--entry
src/main.ts` names the first file where there is no page, `--assets` the folder that such a game loads its files from,
`--html` the page where there are several, `--port` a fixed port, and `--no-open` leaves the browser alone.

## What is where

| Folder | What it does | Where it runs |
|---|---|---|
| [game/](game/) | pause, click, free camera, panel, and putting an edited asset on the game's own objects | inside the game. A finished game has only the parts that put saved edits on its objects |
| [asset/](asset/) | a GLB as parts, the operations, lists of edits and their versions in the project's `edits/` folder | on both sides |
| [tool/](tool/) | `threert edit`: the commands, the development build, the line to the game, notes to the model | on your machine |
| [release/](release/) | the saved edits in an ordinary build, without the editor | in the finished game |
| [preview/](preview/) | the page that `threert edit preview` takes its pictures of | on the desktop host |
| [sample/](sample/), [test/](test/) | two small games, and the tests that play them | |

The rest of ThreeRT uses this folder in two places: `cli/threert.ts` starts `threert edit`, and the builds ask
[release/edits.ts](release/edits.ts) for the saved edits.

## What a note can do

The operations are in one catalogue, [ops.ts](asset/ops.ts): flatten, scale, taper, roughen, smooth, round,
push, lean, twist, recolor, shade, finish, cover, glow and move. The command line's help, the validator, the model's
instructions and the sliders all read it, so a new operation is one new entry there. `threert edit ops` prints it.

Not possible, and said so in the panel: how the game behaves, movement by itself, sound, text, new objects, new parts.

### Notes that take several rounds

The model can answer a note with a question instead of operations. The kinds of question are a catalogue too,
[asks.ts](asset/asks.ts):

| It asks for | For example | It gets |
|---|---|---|
| a place | “put it over there”, “make it reach up to there” | how far that is, what is there, and a name for the place that an operation can use |
| an object | “next to that one”, “the same colour as the crate” | its size, colour and look, and the places at its sides |
| a part | “the little ring”, when the parts have names such as `Mesh_12` | the part, and the spot |
| a choice | a note that can mean two things that differ a lot | the option |

An answer in other words works for all of them. Nothing changes before the model has all it needs. Then the note is one
version, and one undo takes it back, however many questions there were. It has six rounds at most. The command line has no
player to ask, so a note there never comes back with a question.

While a question is open, a click answers it. A drag, a click that comes right with the question and a text about
something else that was begun before it do not. “Later” sets the question aside, so that other objects can be clicked and
edited, and “Answer” takes it up again. Notes that are already on their way, and edits from the command line, go on in the
meantime, and so does a note on another copy. A second note on the same object waits for its turn, and so does one on
another instance of an `InstancedMesh`, because all of them have one list of edits.

A new kind is an entry in `asks.ts` with what the model reads about it, the facts that `tell()` writes for the answer, and
the click in [answer.ts](game/answer.ts).

### Moving things

A move is about one object of the scene, in the game's own place for it: what the player clicked, together with the
meshes that hang together with it, or one of many instances. A plan can also name the `piece` that was clicked or the
`group` around it. A room with its floor, the group of all enemies, a camera and a bone never stand for the thing in
them. A click on the ground puts the object on it, as deep in it or as high above it as it is now. One on a wall puts it
against that, one under a roof hangs it there. Its colliders, its body and the lights inside it go along.

Right and away are the player's at the note. They are kept in the terms of what the object hangs in, so a cup that was
moved on a tray stays there when the tray turns. The command line, which has no player, uses that thing's own +x and -z.

An object that the game leaves alone, or steers by its own place, gets the new place as if the game had put it there, so
its rules go by that. Where the game sets the place all the time, the edit is added when the object is drawn, and the
panel says that the game's rules may still go by the old place. A turn is always added that way. A thing that the game
takes into somebody's hand is where the hand is, and stays where the game puts it down.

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
plan with a field it does not know. `--copy` means the copies that it names and no others.

## Changes made in another program

What the operations can't do, a modeling program can. The asset goes out as a GLB and comes back as one:

```sh
threert edit export crate --out work           # the crate with its edits so far
# … change work/assets-crate-v2.glb in the other program and save it as back.glb …
threert edit replace crate --with back.glb     # --copy crate#2 for one copy, --part Lid for one part
```

A paused game shows the result at once. It is one more step in the list, so undo, redo, the history, `--copy`, the export
and the builds work with it as with any other, and later notes and sliders go on top of it.

- **What is taken over**: the surface of every part that is another one now, the colours of its vertices, the numbers of
  its material (colour, shine, metal, glow) and its pictures (colour, shine and metal, bumps, shade, glow) with how
  strong each is and how it repeats. Vertices in another order are no change, and neither is a picture that was only
  saved again: the two are compared by what they show ([likeness.ts](tool/likeness.ts)). Another transparency is not
  taken over yet, nor are clear areas of a picture and surfaces that show from both sides, and the answer says so.
  Pictures have to be inside the GLB, as PNG, JPEG, WebP or AVIF. Others are left out with a warning, such as KTX2 and
  those in files of their own.
- **What stays**: a part that the other program has not changed keeps following the sliders of the steps before. On a
  changed one those are baked in, and their sliders go. Colours keep theirs as long as nobody has changed them there:
  where faces were cut they are what was between the corners, and what was added has the colour of the nearest place.
  Where that would come out otherwise than in the file, the colours are those of the file, for every copy. Paint covers
  the picture under it only where it is still the paint of a step: another colour tints the picture, as it does in the
  other program. Nodes, animations and whatever else is in the asset's own file stay as they are, so a program that drops
  them does no harm.
- **What the game has set on a picture**, such as how often it repeats, holds for a new one too, also when it changes
  later. A part that comes back with a new surface and a new colour picture together has the picture lie as it does in
  the other program.
- **Which part is which** goes by the names and the places, and by the materials where those leave it open. A part can
  have another ending such as `.001`, or another place when its name is clear. Without names, those in the same place are
  the same. A part that the file does not have stays as it is. One that the asset does not have is refused, because new
  parts can't be added yet: `--part Lid` says that it is the lid. A copy kept in the file as a backup has to go before the
  file is saved. Objects with several materials have to come back as one object with the same materials, and one that is
  made of several pieces of the same material can't come back from a program that joins them. When the asset's own file
  changes the order of its materials later, a taken shape goes by the material's name.
- **What the other program leaves out**, such as texture coordinates or numbers that the game has given to every vertex,
  comes from the nearest place on the old surface. Missing normals, and those that point away from their triangles, are
  worked out. While the colour picture stays, its shift and scale in the file's material are applied to the coordinates,
  and a rotation is not. A new picture brings its own.
- **Animated objects** have to come back with their skeleton and their shape keys. The pose does not matter.
- **Copies that look different** can't share one file. The command refuses it and lists the `--copy` options,
  also for copies that the game does not show at the moment.
- **Export again after each edit.** A file that was made from an older version brings the old shape of the other parts
  along. The command warns about each such part, as far as that version is one of the last five or among the project's last 40
  exports, and when the asset's own file has changed since. `--part` then takes over only the part that you have changed.
  `export` writes into the current folder. It does not write over a file that was changed there since.

The changed parts go into `edits/parts/`, in files named after their content. Commit them with the lists. When one is
missing, the rest of the list still works in the game, `show` names the file, and a build or an export stops. A file that
no list names any more, as after an undo that was followed by another edit, can be deleted.

## Builds

`threert build web` makes a folder that any browser can open and any server can hand out, with the saved edits in it. It
takes the same projects as the browser page above. A Vite project is built by its own Vite and config.

`threert build --renderer hybrid` puts the saved edits into the game, also those of single copies and of meshes made in
code, with the colliders that follow them. It adds the lists of operations and the code that applies them
([player.ts](release/player.ts), about 100 kB before compression), and nothing of the editor: no panel, no pause, no rewritten
clock. The GLB files stay the originals. The edits go on at the first picture, as in the live tool, because the game's
own set-up code may measure its models. In the sample that takes about 40 ms once, and 0.1 ms per frame. The game
gets a file whose edits have new pictures from another program once those are decoded, so files can arrive in another
order. A mesh made in code, or a copy with an edit of its own that is made later, shows as it was until then. Every
`replace --part` is a step of its own, and the files of all of them go into the build: undo a try before the next one.

`--no-edits` leaves them out. A project without edits gets the same build as ever. An edit list that can't be read or
applied stops the build. `threert bundle`, `package` and the Android and iOS builds don't have the edits yet and say so.
In a project that Vite builds, edits reach the files that the game loads by their path, from its `public` folder or from
beside the page, and meshes made in code, but not files that the game imports, and its colliders keep the shapes they
had.

## How it works

- **Assets are never changed.** `edits/<asset>.json` in the game's project holds every version of a list of operations.
  An edited asset is the source with that list applied, in the game and on the command line, by the same code. Commit
  the folder with the game. The game, the command line and agents may write at the same time; no change is lost. Edited
  GLB files are generated into `.threert/edit/`. A file has one key, however its name is stored: an umlaut can be one
  character, or a letter and two dots.
- **Pause** ([clock.ts](game/clock.ts), [stage.ts](game/stage.ts)). The builder rewrites `performance.now`, `Date`, timers,
  `requestAnimationFrame` and `Math.random` in the game's own source, and in the parts of three.js that measure time, to
  names that belong to the game's clock. While the clock stands still, the last frame's draw calls are repeated, each
  with the camera, places, lights and materials it had, so edits show with shadows and reflections. Keys and clicks stay
  with the panel, and a locked pointer is let go. On resume the clock goes on from the same millisecond.
- **Looking around** ([free.ts](game/free.ts), [look.ts](game/look.ts)). The free camera takes the place of the game's own only
  while a paused picture is drawn. Skies and what hangs on the camera stay where the game had them, and numbers that a
  game has copied from its camera into a shader follow. The game never sees the other view.
- **Which object** ([track.ts](game/track.ts), [pick.ts](game/pick.ts)). `GLTFLoader` is caught as three.js announces it. Its
  meshes carry a tag that survives `clone()`. Copies are named by the order they come to be, such as `rock#2`. One that
  appears where an earlier one first stood, after that one has left the screen, has its name: a level that starts again
  keeps the edits of single copies. A mesh made in code, or a GLB that the game parses from bytes of its own, gets a
  file in the project on its first edit. A click goes through post-processing, and through a surface that shows the
  picture of another scene. It also goes through faint light that is only added to the picture, such as a light beam or a
  halo, to what is behind it. Such light itself can be selected where only the sky is behind it.
- **Swap** ([swap.ts](game/swap.ts)). The game keeps its own meshes. They get a new geometry with the same attributes, in
  the same formats as long as the numbers fit, so nothing has to compile, and undo gives them back the very buffers they
  had. Buffers that an edit leaves alone are shared, and an edit of the look alone leaves the geometry as it is. Lines
  and points made from an object's shape get the new one too. Only the first paint on objects without vertex colours, and
  the first picture on those without one, need a new shader, which takes about half a second once in a session. The
  pictures of a step are read first ([textures.ts](game/textures.ts)), and then go on together with its shape. No edit
  is written to the game's materials: the edited look is put on while a picture is drawn and taken off again. A hit
  flash or a flicker that the game puts on a material therefore still shows, and a material shared with other objects
  stays as it is. An animated object that is scaled keeps its skeleton: the scale sits above the top bones, in the game and in the saved
  GLB, and the clip plays on. The new shape is worked out once for all copies, and the colours for each look among
  them, the clicked one's first. While a slider is dragged the others follow when there is time.
- **Colour** ([fade.ts](game/fade.ts)). Where an object's colours come from a picture, or from a colour of each instance, new
  paint takes over the hue, and light and dark stay: the grain of the wood shows on. Paint on some areas stays there
  when another program puts a new picture under it. The game's own shader stays, with a few lines added around the place
  where it reads the colours. Many games with an older three.js show their colours as the numbers they are, without
  making them linear first. The click tells which kind a game is ([output.ts](game/output.ts)), and a new colour goes in like the game's own.
- **Colliders** ([physics.ts](game/physics.ts)). Rapier colliders that were made from an object's surface or box follow its
  new shape once a slider is let go. The body keeps its place and speed. New colliders, and sizes that the game sets
  later, are fitted to the edit within three frames.
- **In a page** ([page.ts](tool/page.ts), [web.ts](../cli/src/web.ts)). The page is the game's own, with its own
  three.js and renderer. A module that runs before the game brings the editor, which talks to a server on this machine.
- **Places** ([place.ts](game/place.ts)). A move is a step in the list like any other, but no file has it: it says where a
  copy stands in the game's scene. It is applied in the game and in a build. The game's numbers are kept beside the
  edit's, and before every picture the two are compared: a game that goes on from the edited place keeps it, and one that
  sets its own again gets the edit added on top.
- **Notes** ([llm.ts](tool/llm.ts)). One call per note, and one more after each answer of the player, with all that was
  asked and answered so far. The model gets the catalogue, a short description of the object made by code, and the note.
  Its answer goes through the same validator as a plan from the command line. A plan that is refused goes back once with
  the reason, and an answer that never comes is asked for once more. The operations are applied as soon as they have arrived; the
  sliders follow a moment later. Sliders and undo never call the model.

`claude` runs in an empty folder with no tools. It gets the note, the description of the clicked object with the names of
the groups it is in, and what the player points at or says when it asks. It gets nothing else of the project.

## Tests

`npm test` runs the engine, command line and note tests, and the live ones when a desktop host is built. They play the
sample without a window, with fixed steps and scripted keys, and compare the game's state after every step.
[sample/odd-game](sample/odd-game/src/world.ts) is a second game for them, built in ways that are hard on a live editor.

```sh
node --test editor/test/game.test.ts    # the in-game code with three.js alone, without the host
node --test editor/test/draw.test.ts    # what a paused game draws again, and what a click hits
node --test editor/test/place.test.ts   # moving things: what goes along, places, undo, games that move them too
node --test editor/test/talk.test.ts    # questions, with the real panel and input, without a renderer or model
node --test editor/test/rounds.test.ts  # questions, as the tool on your machine sees them
node --test editor/test/live.test.ts    # pause, swap, colliders, undo, restart, failures, a question on the real host
node --test editor/test/contracts.test.ts   # INTENTION.md
node editor/test/notes.eval.ts          # what the real model makes of some notes; not part of npm test
```

## Limits

- Tried on macOS only, in Chrome and on the desktop host.
- Rays draw an edited look like any other. They leave out one whose nodes they can't read, as they do in the game itself.
- A Vite project opens in a browser page, not on the desktop host yet, so its edits are not seen ray traced while you work.
- A page that brings three.js in a finished bundle, together with the game, can't be opened, unless `--entry` names the
  game's source. With three.js from another server, `THREE.Clock` and `THREE.Timer` go on during a pause.
- A page needs three.js r125 or newer. An older one plays as always, and a click says why it can't be edited. Tried with
  r125, r128, r132, r137, r142, r147, r152 and r160 from a CDN, besides the newer ones of the tests.
- A split screen drawn with one `ArrayCamera` can't be clicked. One drawn with a camera for each part can.
- What a game works out from its camera stays as it was for the game's view while you look around: parts of the world it
  has left out, levels of detail, and pictures turned towards the camera by code.
- `import()` and `Promise` are not part of the game's clock. Work that was under way at the pause, such as a file being
  loaded or a shader compiling, ends during the pause, and the game's code after its `await` runs then. What a server
  sends over a `WebSocket` reaches the game during the pause too.
- A game that takes its timers or clock out of `window`, or uses another name for `window` (`const { setTimeout } =
  window`, `const w = window`), keeps those running during a pause.
- CSS animations go on during a pause. The desktop host plays no sound, so nothing has been done about sound.
- `onBeforeRender`, `onAfterRender` and `onRenderUpdate` run whenever a picture is drawn, also during a pause. Game code
  that counts or moves something there goes on counting. On an object whose look has been edited, `mesh.material` is a
  copy during these calls. It has the game's values, textures and `userData`, but data that the game keeps in a map by
  material is not found under it, and a value the game steps on there does not add up.
- A mesh whose vertices the game rewrites while it runs can't be edited: the game would undo the edit. The panel says so.
- An edit that adds vertices, or brings others from another program, gives the object texture coordinates and colours of
  its own. What the game goes on writing into the old ones, such as water that flows, does not show on it. Without new
  vertices it does.
- A mesh with several materials, and a `BatchedMesh`, can't be edited. The panel says so.
- A shape that the game makes with random numbers, such as a jittered rock, is another one at every start. Its edit goes
  onto the one made in its place in the order, and is worked out for the new shape. When a level is built again without
  a new start, such an edit is gone until the next one.
- When the game gives an edited object another look and leaves it on for half a second, the edit is worked out again from
  the new look. Until then the object shows the game's look where the two disagree. A colour or glow that never rests,
  such as a slow pulse, therefore stays the game's, and only the rest of the edit shows.
- “Wider” works on both horizontal directions: an object that is made twice as wide is twice as deep as well.
- All instances of an `InstancedMesh` change their shape and look together. The panel says how many there are. Each can be
  moved by itself.
- Copies are told apart by the order in which the game makes them. In a game that makes them in another order every time,
  an edit of “only this one” can return on another copy after a restart. An edit of all copies is not affected. A level
  that is built again with its objects in other places has new copies, without the edits of single ones. And an enemy that
  appears where an edited one first stood, after that has gone, counts as the same one.
- So an edit of “only this one” can also land on a second object in games that build all their levels at the start and
  again after a restart, that build a room in another order the next time, or that hand out objects from a pool in turn.
  Where the second one stands is the difference that the tool goes by.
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
- The desktop host sets up no Edit menu, so Cmd+V into a note may do nothing. Nobody has tried it yet.
- The desktop host is built once for all games. After an update of ThreeRT, delete its folder `out/host` to have it built
  again. An old one can miss what a game's page asks for, such as `location.reload()`.
- A game in a page that gives itself another address with `history.pushState` can't be loaded again at that address while
  it is open for editing. Queries and fragments are fine.
- A Vite project has to start in the folder of its `threert.json`. One in a folder below it, named with `root`, does not
  open for editing, or opens without its public files.
- Scripts in the page of a Vite project that are no modules keep the real clock and run on during a pause.
- An asset compressed with Draco, meshopt or Basis textures can be clicked, but its compressed parts can't be edited.
- Colliders follow for Rapier only. With another physics library, or with a list of obstacles that the game has written
  down for itself, a moved object still blocks the way at its old place.
- Things that a game has put side by side in the scene without a group around them move one by one: a table and what
  stands on it, or a figure whose parts are all children of the scene.
- A note changes the object that was clicked and no other. “Swap these two” takes two notes.
- A room that is one box seen from inside, in a material without light, counts as sky: a click on its floor is no place.
- An object that goes round by itself, as on an endless road, gets further ahead by the move's way in every round when it was
  moved ahead: the game sees it at the edge that much sooner. Moved back, it keeps its distance.
- A ball that had rolled away before it was moved starts the next round where the game puts it, without the move.
- A move of a single instance stays with its number. A game that gives the numbers to other things later moves those.
- A picture that can't be read, such as a compressed one, keeps an average light of a quarter under a new colour. Where the
  game sets the colour with a shader of its own, new paint only tints it. An exported GLB shows such paint as a tint in other
  programs.
- Sizes are shares of the whole object. In a game that has joined its whole landscape into one mesh, a thin layer of snow
  can come out metres deep. The slider for the thickness helps.
- With several views on screen, one after another without a scissor rectangle, only the last one can be clicked. An object
  without a depth test always takes the click, and so does an opaque full-screen mask with a hole.
- The same goes for a world that a second scene is drawn over in one go: something hidden behind it can be selected, or a
  part of the window may take all clicks. Selecting from another side usually helps.
- A sensor of Rapier follows an edit only when it is about as large as the object.
- A box, ball or capsule that the game made from numbers of its own follows an edit when it is about as large as the object.
