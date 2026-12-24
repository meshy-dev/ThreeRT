# Live edit: measurements

Measured on 23 and 24 December 2026 on an Apple M4 Max with macOS, at a 1280 × 800 window or 480 × 300 without one, with the
sample game `rock-yard`. The model runs behind the signed-in `claude` command. Other people's builds ran on the same
computer most of the time; the load is given where it was recorded. Every number includes the failures.

## The targets

| | target | measured | runs |
|---|---|---|---|
| note to visible edit, median | 4 s | **2.1 s** (90 % 4.2 s, worst 4.7 s); 2.3 s with three that failed in a network outage | 39 edits in the running game |
| slider to visible change, median | 100 ms | **49 ms** (90 % 158 ms, worst 788 ms) | 624 moves |
| right at the first try, notes nobody had tuned for | 80 % | **85.0 %** (95 % interval 79 to 89) | 200 answers |
| the game after a pause, against one without | the same | the same in every frame | 240 and 520 frames |

The computer was busy with other work during the first two: a load of 43 to 196 on its 14 cores. 22 % of the slider moves
took longer than 100 ms.

## Notes nobody had tuned for

20 notes, written before any operation existed, were run once at the very end on the final setup, 10 times each.

| | |
|---|---|
| right | **85.0 %** of 200 (95 % interval 79 to 89) |
| right by the note's own checks only | 95.0 % |
| notes that came out right all 10 times | 17 of 20 |
| edit known, median / 90 % / worst | 2.31 / 3.75 / 5.81 s |
| whole answer, median | 2.64 s |
| repairs, errors | 0, 0 |

Three notes failed, each of them all 10 times:

- “stretch this one out lengthwise and lower it, I want a bench”: a real miss. The rock ends at a quarter of its height,
  where the note's check wants a third or more. The answer flattens the top and lowers the whole as well. It also says,
  rightly, that it can't stretch in one direction only.
- “bring it down to about waist height” makes the lantern smaller as a whole. The height is right. The judge objects
  that it also became narrower, which the note does not ask for.
- “más clara, como madera blanqueada por el sol” makes the crate lighter and paler. The judge objects to the paler part.

The judge was fixed before this run and has not been changed since, so all three count as wrong here. A person who saw one
answer to each of them among the blind pictures took them as right (see below).

## Where the time goes

The 39 notes of the timed loop that changed something, from pressing Enter to the picture with the edit in it:

| | median | 90 % | worst |
|---|---|---|---|
| describe the object | 7 ms | 20 ms | 35 ms |
| the model answers, up to the last operation | 2025 ms | 3472 ms | 4154 ms |
| read the answer, change the mesh, put it into the game | 75 ms | 415 ms | 799 ms |
| of that, changing the mesh | 27 ms | 258 ms | 474 ms |
| draw the picture | 29 ms | 130 ms | 566 ms |
| **note to visible edit** | **2131 ms** | **4164 ms** | **4720 ms** |

The model takes 95 % of the time. Everything else together is a tenth of a second.

## How answers are judged

Each note has checks that a program can do on the two meshes ([notes](../notes/README.md)): how far the surface moved and
where, sizes, flatness, roughness, colours by name, shine, whether parts still touch. What a note does not speak of has
to stay as it was. No model judges anything. What a program can't see, such as whether “battered” looks battered, is
left to a person: `blind.ts` writes before-and-after pictures without saying which setup made them.

One person looked at such pictures of 56 notes: one answer to each of 18 unseen notes, and one from each of two setups to
38 harder ones, 94 answers in all. The verdict was that all of them look fine. It was given for the whole set, not answer
by answer, so it says that nothing stood out as wrong, not which setup is better. The shares above are the program's alone.

A reviewer found that the first version of this judge passed 60 of 65 plainly wrong plans, and failed 10 of 105 that a
person would take. It was rewritten before the unseen notes were run. Now it passes 16 of the 65, mostly in matters of
taste such as flat green paint for moss, and still fails 10 of the 105, all within a few hundredths of a limit that a
note states. All answers below were judged with the new version.

## One call against an agent

The agent gets the same object and note, and works with the command line until it is satisfied; the second kind can
also render and look at a picture. Same model, same effort. 40 tuning notes, 5 runs each. The three were not run in
turns but within an hour; the call shown is the slower of the two runs next to the agents.

| | right | first edit there, median | 90 % | worst | finished, median |
|---|---|---|---|---|---|
| one call | 100 % | 2.09 s | 4.42 s | 9.33 s | 2.47 s |
| agent | 96.5 % | 9.91 s | 18.04 s | 38.18 s | 10.46 s |
| agent that looks | 97.0 % | 6.02 s | 9.33 s | 18.84 s | 10.92 s |

The agent's misses come from further steps, such as a roughened rock that it scales down again because its box had grown.

## One thing at a time

40 tuning notes, 5 runs each. The setups of a group took turns, so that a slow minute hit all of them; compare a row
with the `base` of its own group. “Edit” is the time until the operations are known, which here is the whole answer.

| group | what was changed | setup | right | edit, median | 90 % | worst |
|---|---|---|---|---|---|---|
| 1 | nothing | `base` | 100 % | 2.18 s | 3.09 s | 5.33 s |
| 1 | sliders chosen by code | `sliders-code` | 100 % | 1.77 s | 2.56 s | 3.87 s |
| 1 | Sonnet 5.6 | `sonnet` | 99.0 % | 1.74 s | 2.44 s | 4.11 s |
| 1 | Sonnet 5.6, medium effort | `sonnet-medium` | 99.5 % | 1.81 s | 2.73 s | 3.85 s |
| 1 | Haiku 5.5 | `haiku` | 99.0 % | 1.95 s | 2.70 s | 4.26 s |
| 1 | Haiku 5.5, medium effort | `haiku-medium` | 98.0 % | 2.07 s | 3.05 s | 5.42 s |
| 2 | nothing | `base-b` | 100 % | 2.12 s | 3.39 s | 5.80 s |
| 2 | catalogue without everyday words | `words-plain` | 100 % | 2.10 s | 3.06 s | 5.49 s |
| 2 | catalogue in short | `words-short` | 100 % | 2.17 s | 3.26 s | 5.21 s |
| 2 | no examples | `no-examples` | 100 % | 2.20 s | 3.44 s | 5.29 s |
| 2 | 7 operations in place of 14 | `ops-7` | 95.0 % | 2.23 s | 3.58 s | 6.60 s |
| 2 | 10 operations | `ops-10` | 100 % | 2.20 s | 3.53 s | 6.82 s |
| 3 | nothing | `base-c` | 100 % | 2.15 s | 3.02 s | 6.88 s |
| 3 | short description of the object | `object-brief` | 100 % | 2.09 s | 3.31 s | 7.42 s |
| 3 | only the names of its parts | `object-names` | 100 % | 2.21 s | 3.05 s | 6.61 s |
| 3 | with a picture of the object | `picture` | 100 % | 2.23 s | 3.36 s | 7.01 s |
| 3 | strict reply format | `format-strict` | 100 % | 2.24 s | 3.24 s | 6.83 s |
| 3 | values as name and value pairs | `format-pairs` | 100 % | 2.29 s | 3.48 s | 5.75 s |
| 3 | medium effort | `effort-medium` | 100 % | 2.13 s | 3.08 s | 5.72 s |
| 3 | high effort | `effort-high` | 100 % | 2.15 s | 3.39 s | 6.59 s |

Three equal setups differ by 0.06 s in the median, so smaller differences mean nothing. Only two things helped: a
faster model, and not waiting for the sliders. So the answer is now read as it comes in, with the sliders last, and the
edit is applied as soon as its operations are complete. That brought `base` from 2.18 to 1.80 s, as fast as with
sliders chosen by code, and keeps the sliders that the model picks. All later rows are measured this way.

## The best together, and harder notes

With nearly everything right on the 40 notes, 42 harder ones were written: indirect, misspelt, in five languages, about
several parts, or partly impossible. 200 answers per setup to the tuning notes, 126 to the hard ones.

| notes | group | setup | right | edit, median | 90 % | worst |
|---|---|---|---|---|---|---|
| tuning | 4 | **`base`** | 100 % | 1.80 s | 2.50 s | 3.81 s |
| tuning | 4 | two calls at once, the first good answer wins | 100 % | 1.71 s | 2.61 s | 3.91 s |
| tuning | 4 | Sonnet 5.6 | 99.0 % | 1.49 s | 2.11 s | 3.69 s |
| tuning | 5 | **`base`** | 100 % | 2.09 s | 4.42 s | 9.33 s |
| tuning | 5 | three calls at once | 100 % | 1.99 s | 3.88 s | 7.92 s |
| tuning | 5 | sliders chosen by code | 100 % | 2.00 s | 4.04 s | 8.27 s |
| tuning | 6 | **`base`** | 100 % | 1.97 s | 3.17 s | 5.82 s |
| tuning | 6 | short description, two calls | 100 % | 1.84 s | 2.91 s | 4.60 s |
| tuning | 6 | short prompt | 100 % | 2.04 s | 3.27 s | 7.21 s |
| tuning | 6 | Sonnet 5.6, two calls | 99.5 % | 1.53 s | 2.60 s | 6.91 s |
| tuning | 6 | Sonnet 5.6, medium effort, picture | 99.5 % | 1.77 s | 3.39 s | 7.21 s |
| hard | 7 | **`base`** (not yet read as it comes in) | 100 % | 2.37 s | 3.61 s | 6.99 s |
| hard | 7 | Sonnet 5.6 (the same) | 98.4 % | 2.43 s | 4.09 s | 6.89 s |
| hard | 7 | Haiku 5.5 (the same) | 88.9 % | 2.65 s | 4.37 s | 9.25 s |
| hard | 8 | **`base`** | 100 % | 2.53 s | 4.82 s | 16.23 s |
| hard | 8 | two calls at once | 100 % | 2.39 s | 4.88 s | 16.82 s |
| hard | 8 | Sonnet 5.6 | 96.8 % | 2.47 s | 5.29 s | 16.38 s |
| hard | 9 | three calls at once | 99.2 % | 2.33 s | 5.40 s | 10.13 s |
| hard | 9 | sliders chosen by code | 97.6 % | 2.55 s | 6.38 s | 10.58 s |
| hard | 9 | medium effort | 100 % | 2.61 s | 6.51 s | 10.22 s |
| hard | 10 | **`base`** | 99.2 % | 2.15 s | 4.06 s | 9.72 s |
| hard | 10 | short description, two calls | 100 % | 2.09 s | 3.96 s | 10.12 s |
| hard | 10 | short prompt | 99.2 % | 2.23 s | 3.95 s | 12.36 s |
| hard | 10 | Sonnet 5.6, two calls | 97.6 % | 2.10 s | 4.39 s | 7.62 s |
| hard | 10 | Sonnet 5.6, medium effort, picture | 100 % | 2.60 s | 4.81 s | 10.11 s |

Two calls at once save about 0.1 s for twice the calls. Sonnet is 0.3 to 0.4 s faster on easy notes and no faster on
hard ones, where it is wrong more often. So the default stays with one Opus 5.6 call at low effort, with the whole
catalogue and description. A
note that needs many steps, such as “polished gold” on three parts of the lantern, takes up to about 5 s every time.
The worst times of all fall within single minutes on notes that are quick otherwise, so they come from the service.

## Tried and dropped

- **A question to warm the model up** while the player types. Ten calls each, 3 s, 60 s and 360 s after the warm-up:
  between 0.1 s faster and 0.2 s slower than a fresh call. No gain.
- **A terser answer** that leaves out values equal to the default. They are 8 % of its characters, about 0.04 s.

## In the running game

The tuning notes once each in `rock-yard` on the desktop host, ray traced, without a window: click, note, edit on the
screen, 16 moves of the first slider, undo. The run was cut short several times when the disk ran full, and three notes
were asked twice for that reason.

| | |
|---|---|
| right | 43 of 43, no repairs |
| note to visible edit, median / 90 % / worst | 2.13 / 4.16 / 4.72 s |
| note to saved file, median / 90 % / worst | 2.09 / 3.72 / 4.19 s |
| slider to visible change, median / 90 % / worst | 49 / 158 / 788 ms |
| click to selected object, median / worst | 15 / 75 ms |

Four of the notes ask for something that can't be done. They rightly changed nothing, and are not in the times to an edit.

Three more notes failed when the network refused the model for 40 minutes. The panel said that the model did not answer.
All three were right when asked again, and are in the table with that second answer. With the three failures counted, each
with the time until its message, the median is 2.27 s, 90 % are under 4.46 s, and the worst took 369 s. The limit is a
minute, but at a load of over 400 its timer came late.

## On games that models had written

Five finished games, written by language models without this tool in mind, all with `WebGLRenderer`. They were played in
Chrome on a clock moved by hand, in frames of 17 ms, so that two runs without a pause give the same picture. Each was
played for a second, paused, looked at from three sides, edited, undone, played on to 2.6 s, saved, opened again and
published. The edits were fixed plans: one copy taller and pink, then all copies blue. No file of a game was changed.

| | side-scroller | top-down shooter | off-road race | walk over islands | sailing |
|---|---|---|---|---|---|
| made of | a page with scripts | one HTML file | Vite | Vite | Vite |
| the pause changes the picture | no | no | no | no | no |
| “only this one” of | 25 | 1 | 18 | 1 | 11 |
| “all copies” | 25 of 25 | 1 of 1 | 18 of 18 | 1 of 1 | 11 of 11 |
| after undo, against before | 0.00 % | 0.00 % | 0.00 % | 0.00 % | 0.00 % |
| played on, against a run without a pause | 0.00 % | 0.00 % | 0.00 % | 0.00 % | 0.00 % |
| edits there after opening it again | all | all | all | all | all |
| published game, against the edited one | 0.00 % | 0.13 % | 0.00 % | 0.01 % | same edits, by eye |
| errors on the page | 0 | 0 | 0 | 0 | 0 |

The percentages are the share of pixels that differ by more than 6 of 255. For the last comparison the published game was
stepped to the frame that is closest to the edited one. The sailing game puts its lanterns in places drawn at random, so
only the edits themselves can be compared there. A game whose physics take steps of exactly
1/60 s is one step off after a pause when the frames take exactly 1/60 s as well: the sums of the times are then rounded
differently. No screen ticks that evenly.

A sixth game draws with `WebGPURenderer`, so it was played on the desktop host, ray traced from the first frame to the last
and also during the pause. In 240 frames of 1/60 s every object stood exactly where it stands in a run without a pause,
although the camera had been turned around and two edits were left on. The edit showed 0.08 to 0.12 s after its operations
were known, also in the reflections on the wet road. `threert build --renderer hybrid` put the edits into the game, and
nothing of the editor.

Two cars of a seventh game, also ray traced, share one model that its code builds: a red one and a white one meet at
night on a wet road. (Their own code drives and lights them, but the city around them was left out, as it did not fit
into the memory that was free.) “Taller and blue, only this one” on the red car changed that car, and its reflection on
the road. 0.6 % of the white car's pixels changed, where its flank reflects the other car; its own mesh and colours
stayed as they were. After undo 0.1 % of its pixels differed, as many as between two pictures of the untouched game.
Both cars drove on, in the same places as in a run without a pause and an edit in all 520 frames, 128 of them after the
pause. Started again, the game showed the blue car as it was saved.

Eight notes about colour (“make it blue”, “plain grey stone”, “ponlo azul cielo”) went to the model five times each for
an object of that game that also glows in its colour. All 40 answers changed the glow as well, but 25 made it two to
four times as strong as it was: the model is told that an object glows, and not how strongly.

## Run it again

```sh
node cli/live-edit/bench/run.ts base --notes unseen --runs 10
node cli/live-edit/bench/report.ts base --notes unseen --fails
node cli/live-edit/bench/loop.ts [--window]
node cli/live-edit/bench/window.ts [--model]
```

Answers are kept in `out/bench/`, which is not part of the repository.
