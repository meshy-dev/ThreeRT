# ThreeRT editor

`threert edit` changes the 3D assets of a three.js game with a list of operations: flatten the top of a rock, cover it with
moss, give the lid of a crate another colour. The asset files stay as they are. The list is a local draft that can be
undone, redone and adjusted, and an export writes the result as a GLB that any program shows.

This is the first part of an editor that is to work inside the running game. [INTENTION.md](INTENTION.md) says what that is
to be, and what every change has to keep. **A running game and a build don't show the edits yet**: export the GLB and have
the game load that.

```sh
cd my-game
threert edit list                       # the project's GLB files and their edits
threert edit show rock                  # parts, sizes, materials, edits
threert edit ops                        # the operations, with their values and ranges
threert edit apply rock --step '{"op":"flatten","where":"top","depth":0.4}'
threert edit set rock flatten1.depth 0.2
threert edit undo rock
threert edit export rock --out edited   # the finished GLB: edited/assets-rock-v1.glb
```

`threert` is `node <ThreeRT>/cli/threert.ts`, and `--project <folder>` names a game that is not the current folder. Its
GLB files are looked for in `assets`, or in the folder that `threert.json` names as `"assets"`. One elsewhere is named by
its path. To try it without a game of your own, use `--project editor/sample/rock-yard`.

[asset/](asset/) has the GLB as parts, the operations and the drafts, [tool/](tool/) the command and the colours of an
export, and [sample/](sample/) five small assets to try it on, made for this repository (CC0). The rest of ThreeRT uses
this folder in one place: `cli/threert.ts` starts `threert edit`.

## Operations and plans

The operations are in one catalogue, [ops.ts](asset/ops.ts): flatten, scale, taper, roughen, smooth, round, push, lean,
twist, recolor, shade, finish, cover and glow. The help and the check read it, so a new operation is one new entry there.

A plan is `{"add":[…],"change":[…],"remove":[…]}`, such as
`{"change":[{"step":"flatten1","depth":0.2}],"remove":["scale1"]}`. It applies completely or not at all. `--dry-run`
checks a change without saving it, `--json` gives answers as data, and `--expect <version>` refuses to work on a version
that you have not seen. A command refuses whatever it would have to ignore, such as an option that it does not take.

## Drafts

A draft is one file per asset in the project's folder `.threert/edit`, with all versions of its list. The folder is local.
A `.gitignore` in it keeps it out of git, whatever the project's own rules say.

- **A draft is for this ThreeRT only.** A later one may refuse it. So does this one when a draft is damaged or has
  something in it that no plan could say. The message gives the reason, and the file stays as it is. The asset itself is
  unchanged: delete the draft to start again from it.
- **Several may write at once.** A change is made to the newest version, or refused when `--expect` names another. An undo
  takes back the asset's last version, whoever made it. An edit after an undo drops the versions that were undone.
- **An asset has one name**, its path in the project, however it was typed and however the disk spells it. When its file
  has changed since the first edit, the edits run on the new file, and `show` and `export` say so.

## Exports

An export is an ordinary GLB. What the edit does not mention comes out as it went in, and without an edit the file is the
source, byte for byte. A file of that name with something else in it is not written over.

New colours cover the hue of a picture and leave its light and dark, so the grain of the wood still shows. glTF can only
multiply a colour with a picture. So the export paints the picture itself, once for all painted parts on it, or leaves it out
and colours the corners where many places share one spot of a palette ([colours.ts](tool/colours.ts)). Where neither works,
the colour stays a tint of the picture, and a warning names the part. That is so for paint on some of a wall whose bricks
repeat, and for a picture that is compressed for graphics cards (KTX2). Painting a picture of 4096 x 4096 on a million
triangles takes about 6 seconds and half a gigabyte of memory, one of 8192 x 8192 about 17 seconds. Without such a colour
an export costs nothing extra.

## Tests

```sh
npx tsc -p editor
node --test editor/test/*.test.ts         # all of them, as npm test does
```

## Limits

- “Wider” works on both horizontal directions: an object that is made twice as wide is twice as deep as well.
- Scaling a machine with moving parts scales every part where it is. Its hinges stay, so moving parts can shift. The
  answer warns of it.
- Parts that are compressed with Draco or meshopt can't be edited, unless the file also has a plain copy of them. `list`
  and `show` name them.
- Sizes are shares of the whole object. Where a whole landscape is one mesh, a thin layer of snow can come out metres deep.
  The value `thickness` helps.
- The surface and the picture that an edit replaced stay in the exported file, unused, so it is larger than it has to be.
