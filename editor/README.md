# ThreeRT editor

`threert edit` changes the 3D assets of a three.js game with a list of operations: flatten the top of a rock, cover it with
moss, give the lid of a crate another colour, take over a part that was changed in another program. The asset files stay
as they are. The lists lie beside them in the project, with their versions, and can be undone, redone and adjusted.

This is the first part of an editor that is to work inside the running game. [INTENTION.md](INTENTION.md) says what that is
to be, and what every change has to keep. So far there is the command line, and an edited asset leaves it as a GLB file:
**a running game and a build don't show the edits yet.**

```sh
cd my-game
threert edit list                       # the project's GLB files and their edits
threert edit show rock                  # parts, sizes, materials, copies, edits
threert edit ops                        # the operations, with their values and ranges
threert edit apply rock --step '{"op":"flatten","where":"top","depth":0.4}'
threert edit set rock flatten1.depth 0.2
threert edit undo rock
threert edit export rock --out edited   # the edited GLB
```

`threert` is `node <ThreeRT>/cli/threert.ts`, and `--project <folder>` names a game that is not the current folder. Its
GLB files are looked for in `assets`, or in the folder that `threert.json` names as `"assets"`. One elsewhere is named by
its path. To try it without a game of your own, use `--project editor/sample/rock-yard`.

## What is where

| Folder | What it does |
|---|---|
| [asset/](asset/) | a GLB as parts, the operations, and lists of edits with their versions in the project's `edits/` folder |
| [tool/](tool/) | the command `threert edit` |
| [sample/](sample/), [test/](test/) | a few assets to try it on, and the tests |

The rest of ThreeRT uses this folder in one place: `cli/threert.ts` starts `threert edit`.

## Operations and plans

The operations are in one catalogue, [ops.ts](asset/ops.ts): flatten, scale, taper, roughen, smooth, round, push, lean,
twist, recolor, shade, finish, cover, glow and move. The help, the check, the sliders and the file format all read it, so
a new operation is one new entry there. `move` says where an object stands in the game's scene. It is saved like the
others, but no exported file shows it, and nothing else does so far.

A plan is `{"add":[…],"change":[…],"remove":[…]}`, such as
`{"change":[{"step":"flatten1","depth":0.2}],"remove":["scale1"]}`. It applies completely or not at all. `--dry-run`
checks a change without saving it, `--json` gives answers as data, and `--expect <version>` refuses to work on a version
you have not seen. A command refuses whatever it would have to ignore: options it does not take, one that is given twice,
words too many, and a plan with a field it does not know.

## Changes made in another program

What the operations can't do, a modeling program can. The asset goes out as a GLB and comes back as one:

```sh
threert edit export crate --out work           # the crate with its edits so far
# … change work/assets-crate-v2.glb in the other program and save it as back.glb …
threert edit replace crate --with back.glb     # --part Lid for one part only
```

It is one more step in the list, so undo, redo, the history, `--copy` and the export work with it as with any other, and
later steps go on top of it.

- **What is taken over**: the surface of every part that is another one now, the colours of its vertices, the numbers of
  its material (colour, shine, metal, glow) and its pictures (colour, shine and metal, bumps, shade, glow) with how
  strong each is and how it repeats. Vertices in another order are no change, and neither is a picture that was only
  saved again: the two are compared by what they show ([likeness.ts](tool/likeness.ts)). Another transparency is not
  taken over yet, nor are clear areas of a picture and surfaces that show from both sides, and the answer says so.
  Pictures have to be inside the GLB, as PNG, JPEG, WebP or AVIF. Others are left out with a warning, such as KTX2 and
  those in files of their own.
- **What stays**: a part that the other program has not changed keeps following the values of the steps before. On a
  changed one those are baked in. Colours keep theirs as long as nobody has changed them there: where faces were cut they
  are what was between the corners, and what was added has the colour of the nearest place. Where that would come out
  otherwise than in the file, the colours are those of the file, for every copy. Paint covers the picture under it only
  where it is still the paint of a step: another colour tints the picture, as it does in the other program. Nodes,
  animations and whatever else is in the asset's own file stay as they are, so a program that drops them does no harm.
- **Which part is which** goes by the names and the places, and by the materials where those leave it open. A part can
  have another ending such as `.001`, or another place when its name is clear. Without names, those in the same place are
  the same. A part that the file does not have stays as it is. One that the asset does not have is refused, because new
  parts can't be added yet: `--part Lid` says that it is the lid. A copy kept in the file as a backup has to go before the
  file is saved. Objects with several materials have to come back as one object with the same materials, and one that is
  made of several pieces of the same material can't come back from a program that joins them. When the asset's own file
  changes the order of its materials later, a taken shape goes by the material's name.
- **What the other program leaves out**, such as texture coordinates, comes from the nearest place on the old surface.
  Missing normals, and those that point away from their triangles, are worked out. While the colour picture stays, its
  shift and scale in the file's material are applied to the coordinates, and a rotation is not. A new picture brings its
  own.
- **Animated objects** have to come back with their skeleton and their shape keys. The pose does not matter.
- **Copies that look different** can't share one file. The command refuses it and lists the `--copy` options.
- **Export again after each edit.** A file that was made from an older version brings the old shape of the other parts
  along. The command warns about each such part, as far as that version is one of the last five or among the project's last 40
  exports, and when the asset's own file has changed since. `--part` then takes over only the part that you have changed.
  `export` writes into the current folder. It does not write over a file that was changed there since.

The changed parts go into `edits/parts/`, in files named after their content. Commit them with the lists. When one is
missing, the rest of the list still works, `show` names the file, and an export stops. A file that no list names any more,
as after an undo that was followed by another edit, can be deleted.

## What is saved

`edits/<asset>.json` holds the versions of an asset's list. An edited asset is the source with the current one applied. An
edit after an undo drops the versions that were undone. Commit the folder with the game. What is in the file is described
in [file.ts](asset/file.ts), and `readEdits()` there is the one place that reads it.

- **It has a format number**, 1. A file is read in full or not at all: a newer number, an operation, a value or a field
  that this ThreeRT does not know, a value out of range, two versions with one number as after a merge. The message
  says what is wrong and where, and the file stays as it is. [format-1.json](test/format-1.json) has every operation, field,
  choice and place, and the least and the most of every number. It is only ever added to, so whatever was saved once can
  always be read.
- **Several may write at once**: a change is made to the newest version, or refused when `--expect` names another. An undo
  takes back the asset's last version, whoever made it.
- **An asset has one name**, its path in the project, however it was typed and however the disk spells it: an umlaut can be
  one character, or a letter and two dots. A path that leads out of the project is refused.
- **Copies.** A game can show an asset many times, and a step can be for some of these copies only, such as `rock#2`. The
  running game will be what tells which there are, in `.threert/edit/copies.json`. Until then none is known, and `--copy` is
  refused. The numbers go by the order in which a game makes its copies, and that changes with its code. So with the first
  step that is not for all of them, the edits file also gets what each one can be known by later: where it stood, how large
  it was, which others came with it, and whether chance had a hand in it. Of a whole forest that is 200 copies, and always
  those that have steps of their own.

`.threert/` is not committed. It holds what the command knows of earlier exports, and can be deleted.

## Tests

```sh
npx tsc -p editor
node --test editor/test/*.test.ts                 # all of them, as npm test does
node --test editor/test/contracts.test.ts         # INTENTION.md
node --test editor/test/{store,file}.test.ts      # the project's files
```

## Limits

- Edits are not in the running game yet, nor in any build. Until then, export the GLB and have the game load that.
- “Wider” works on both horizontal directions: an object that is made twice as wide is twice as deep as well.
- Scaling a machine with moving parts scales every part where it is. Its hinges stay, so moving parts can shift. The
  answer warns of it.
- Parts that are compressed with Draco or meshopt can't be edited. `list` and `show` name them.
- An exported file shows a new colour on a part with a picture as a tint: red on a green picture comes out nearly black.
  How far the colour is to cover the picture is in the file, but nothing reads that yet.
- Sizes are shares of the whole object. Where a whole landscape is one mesh, a thin layer of snow can come out metres deep.
  The value `thickness` helps.
- A later ThreeRT may work out an operation a little better, and with it the shape of an old list.
