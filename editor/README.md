# ThreeRT editor

`threert edit` changes the 3D assets of a three.js game with a list of operations: make a rock half as high, give the lid of
a crate another colour, have a lamp glow. Each works on a whole object or on one of its named parts. A change of form beyond
the size is work for a modelling program. The asset files stay as they are. The list is a local draft that can be undone,
redone and adjusted, and an export writes the result as a GLB that any program shows.

This is the first part of an editor that is to work inside the running game. [INTENTION.md](INTENTION.md) says what that is
to be, and what every change has to keep. **A running game and a build don't show the edits yet**: export the GLB and have
the game load that.

```sh
cd my-game
threert edit list                       # the project's GLB files and their edits
threert edit show rock                  # parts, sizes, materials, edits
threert edit ops                        # the operations, with their values and ranges
threert edit apply rock --step '{"op":"scale","height":0.5}'
threert edit set rock scale1.height 0.7
threert edit undo rock
threert edit export rock --out edited   # the finished GLB: edited/assets-rock-v1.glb
```

`threert` is `node <ThreeRT>/cli/threert.ts`, and `--project <folder>` names a game that is not the current folder. Its
GLB files are looked for in `assets`, or in the folder that `threert.json` names as `"assets"`, but not in `node_modules`
and hidden folders there. One elsewhere is named by its path. To try it without a game of your own, use
`--project editor/sample/rock-yard`.

[asset/](asset/) has the GLB as parts, the operations and the drafts, [tool/](tool/) the command and the colours of an
export, and [sample/](sample/) five small assets to try it on, made for this repository (CC0).

## Operations and plans

The operations are in one catalogue, [ops.ts](asset/ops.ts): scale, recolor, shade, finish and glow. The help and the check
read it, so a new operation is one new entry there.

A plan is `{"add":[…],"change":[…],"remove":[…]}`, such as
`{"add":[{"op":"glow","part":"Lamp"}],"change":[{"step":"scale1","height":2}]}`. It applies completely or not at all.
`--dry-run` checks a change without saving it, `--json` gives answers as data, and `--expect <version>` refuses to work on a
version that you have not seen. A command refuses whatever it would have to ignore, such as an option that it does not take.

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

A new size of a whole object that is more than plain meshes at one place goes on a node “Scale” above all others. So wheels
and doors turn as before, by an animation or by the game's own code. Code that takes one mesh out of such a file, without
the nodes above it, gets the old size.

New colours cover the hue of a picture and leave its light and dark, so the grain of the wood still shows. glTF can only
multiply a colour with a picture. So the export paints the picture itself ([colours.ts](tool/colours.ts)), once for each
paint on it, or more where parts lie on lighter and darker places, and the file grows by that. A picture that can't be
painted, such as one that is compressed for graphics cards (KTX2), is only tinted. A warning names the part then. Each
painted picture of 4096 x 4096 takes about 5 seconds and half a gigabyte of memory, one of 8192 x 8192 about 10 seconds
and up to 2 gigabytes.

## Tests

```sh
npx tsc -p editor
node --test editor/test/*.test.ts         # all of them, as npm test does
```

## Limits

- “Wider” works on both horizontal directions: an object that is made twice as wide is twice as deep as well.
- A new size of a part leaves lights, bones and the point that something turns around where they are, so what moves can
  shift. The answer warns of an animation, but not of a wheel that only the game's own code turns.
- Only what stands on a scaled part, and what hangs from that, moves with it. A part that hangs grows downwards, and
  what hangs from it goes along. The boxes around the parts decide this, so it is a guess where parts interlock, as in
  an engine. What hangs in a room or a frame that is one part grows upwards. One leg of a figure that gets longer lifts
  the whole body, as one of a table does. The roof of lower walls stops at the top of a door in them, until that is made
  lower too. Where a part shares an edge with another one, there can be a gap, or one can stick out. What grows or goes
  up into something that it did not touch before goes through it. So give the longest of several legs its height first.
- Where a part has a picture and also vertex colours that differ, a recolor with an amount below 1 leaves more of their
  light, dark and hue than the amount says, most of all on a dark picture.
- Compressed parts can't be edited, with Draco for example. With meshopt they can if the file has a plain copy beside them.
  `list` and `show` name those that can't.
- The surface and the picture that an edit replaced stay in the exported file, unused, so it is larger than it has to be.
