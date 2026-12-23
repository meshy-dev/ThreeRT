# Test notes

Notes a player might type at a paused game, each with the check that says whether the result is right. The first 60
were written before any edit operation existed, so the checks speak of the object, never of an operation.

- `tuning.json`: 40 notes used while the prompt and the operations are tuned.
- `hard.json`: 42 more for tuning, added when every setup got nearly all of the 40 right. Written by three independent
  model runs that knew the objects and this page, but not the operations: long, indirect, misspelt, in other
  languages, about several parts, or partly impossible.
- `unseen.json`: 20 notes that a separate model run wrote against this page. They are for the final setup only.

`places.json` holds where each note's click lands, recorded from the running game by `bench/places.ts`.

## The objects

All sizes are as the object stands in the sample game.

| object | parts | what it is | copies |
|---|---|---|---|
| `rock` | Rock | a lumpy warm-grey boulder, 1.7 × 1.15 × 1.4 m, matte | `rock-a` stands upright, `rock-b` lies on its side and is 1.2 × larger |
| `lantern` | Base, Post, Lamp, Cap | a dark metal garden lantern, 2.1 m tall, with a pale yellow lamp | 1 |
| `crate` | Box, Lid | a plain light-brown wooden crate, 0.9 m, of very few triangles | 3 |
| `mushroom` | Stem, Cap | a cream stem 0.5 m tall under a red cap 0.8 m wide | 2 |
| `sprout` | Sprout | an animated plant of one skinned mesh, 1.4 m tall, green, thin at the bottom with a round bud on top | 1 |

## A note

`id`, `object`, `copy` (which one was clicked; the first when absent), `note`, `kind`, `right` (the check in plain
words) and `check` (the same, for the computer; every line must hold). `click` is where the pointer hit: `top`, `side`
or `bottom`. `given` names an earlier edit already on the object.

`kind` is `shape`, `look`, `both`, `part`, `place` (near the click), `vague`, `follow-up`, `refuse` or `partial`.

| check | holds when |
|---|---|
| `{"m":"height","ratio":[a,b]}` | after ÷ before is within a..b (`null`: open). Also `width` (the wider horizontal extent), `volume`, `bottomWidth`, `topWidth` (extents of the lowest and highest quarter) |
| `{"m":"unevenTop","ratio":[a,b]}` | the same for how much the upper surface's height varies over the middle of the object. Smaller is flatter |
| `{"m":"bumpiness","ratio":[a,b]}` | the same for how much neighbouring surface directions differ. Larger is rougher to the touch |
| `{"m":"lightness","delta":[a,b]}` | after − before is within a..b, on a scale of 0..1. Also `chroma` (how colourful, 0..0.4), `shine` (0 matte .. 1 mirror) and `metal` (0..1) |
| `{"m":"color","is":"red"}` | the mean colour after the edit has that name: red, orange, yellow, green, turquoise, blue, purple, pink, brown, white, grey, black |
| `{"m":"cover","is":"green","after":[a,b]}` | that share of the surface has the colour after the edit |
| `{"m":"moved","max":0.02}` | no point of the surface moved by more than that share of the object's size. `min`: some point moved at least that much |
| `{"m":"apart","max":0.02}` | parts that touched still touch, to that share of the object's size |
| `{"m":"changed","min":0.02}` | any visible change, in shape or colour, as a 0..1 share (mean surface movement over the object's size, plus mean colour distance). `max`: no more than that |
| `{"m":"paler"}` | the colour is lighter or less colourful than before |
| `{"refuse":true}` | nothing changed, and the reply says that it can't do this |
| `{"partial":true}` | the reply also says what it could not do |

`part` limits a check to a named part and `region` to `top` (the upper third, facing up), `sides`, `bottom`, `near` (within a
quarter of the object's size around the click) or `far` (everything else). `top` is the top as seen in the game, also
for a copy that lies on its side. The surface before the edit decides what is near: the floor of a deep dent still
belongs to the click.

## What a note does not speak of

Every note but the refusals is also held against one rule: what it does not speak of stays as it was. A property that
one of its checks measures is left to that check; the others (lightness, colourfulness, shine, metal, light given off,
shape, width) may only change a little, and a note about one part leaves the other parts alone. `vague` notes are free
to change all but light and metal. `FREE` in `bench/cases.ts` lists what a person would let pass on a note all the
same. The report counts answers that fail only this rule under "side effects".

The rule, the point-by-point `near` and `far`, and stricter lines for t09, t11, t18, t19, t25, t27 and t29 were added
after the tuning runs, because a reviewer showed that 60 of 65 plainly wrong plans passed. No limit was loosened, and
all kept answers were judged again. The unseen notes were not opened for it.
