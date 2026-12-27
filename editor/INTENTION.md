# What the editor is for

Somebody plays a three.js game, sees something they would like otherwise, says so, and plays on with the game changed.
That is all they do. The editor is the layer around the game that makes this possible, and it is ThreeRT's own tool for
developers: not a part of any game, and not a part of the renderer.

This page says what the editor has to be, whoever changes it, and also what is still to come. What it does today and how is
in the [README](README.md). The numbered sentences are contracts. They cover what is there today, and tests hold each of
them: [contracts.test.ts](test/contracts.test.ts) fails when a contract has none. What comes later brings its contracts
with it, under the next free numbers. A number is never given to another one.

## A layer, not a part of the game

It wraps any three.js game as it is, above all games written by an LLM, whose code nobody has read. There is nothing to
prepare in the game, and nothing to explain about it to the model that reads the notes. Whatever works for one game only
does not belong here.

The game must not notice. To it a pause never happened, however long it was and whatever the player did meanwhile. An
edit changes what is asked for and nothing beside it, and can be taken back without a trace.

| | What always holds | Held by |
|---|---|---|
| 1 | The project's own files are never written. What is being worked on is a draft in `.threert/edit/`, which git never takes, an export goes where it is told, and no name of an asset leads out of the project. | contracts.test.ts “whatever is done with an edit, the project's own files stay as they are”; draft.test.ts “no name leads out of the project”, “git never takes a draft, whatever the project's own rules say” |
| 2 | The rest of ThreeRT uses the editor in one place, the `threert` command. The renderer does not know it. | contracts.test.ts “the rest of the repository uses the editor in one place” |
| 3 | Undo gives back exactly what was there, and redo what was undone. | cli.test.ts “edit, tune, undo and redo, with exact files and an untouched source” |

## An edit is a conversation

The player says what they want in their own words, and the agent does the work. Mostly one sentence is enough. Where it is
not, the two take turns until the edit is done: the agent asks for what it needs and hands the game back; the player
walks through it, plays on if that is what it takes, points at the place, clicks another object or answers in words; and
the agent goes on from there. “Put it over there” is the first of these and by far not the last.

However long that takes, it is one edit to the player. One wish is one draft, one acceptance and one undo, however many
rounds it takes. The agent asks only for what the player alone can show or decide. A colour or an amount it chooses itself.

This part is not there yet, so it has no contracts. They come with it.

## The model proposes, code decides

A model reads the note and picks operations from a catalogue. Code checks what it picked, applies it and measures the
result. So an edit is a list that can be read, repeated, adjusted and undone, and it means the same wherever it is applied.
Today a person or an agent writes that list on the command line, and it goes through the same check.

| | What always holds | Held by |
|---|---|---|
| 4 | Nothing gets into a list but operations of the catalogue with values that they allow, also not from a draft. A plan applies completely or not at all. | cli.test.ts “what is wrong is refused with a way to put it right, and nothing is written”; engine.test.ts “one bad step means no step at all”; draft.test.ts “a plan with an unknown field, or that is no plan, is refused with an example that works”, “a draft that is not as this ThreeRT makes it is refused with the reason and stays as it is” |
| 5 | The same list of operations on the same asset gives the same object, in every process. | cli.test.ts “the same steps make the same file in every process”; engine.test.ts “a saved edit loads as the model that was saved” |
| 6 | A new operation is one entry in the catalogue. The check, the help and the drafts read it there. | catalogue.test.ts “an operation that is added to the catalogue works everywhere” |
| 7 | Several people and programs can edit at the same time. Each change is made to the newest version or refused, and none is written over. | draft.test.ts “somebody else's edit between reading and writing is built on, not lost”, “an expected version is checked when the change is written, not only before the work”, “the last look at the file and its replacement are one step for other processes, and a lock that stays is named”, “somebody who never stops writing makes an edit fail, not wait for ever” |

## The result is an ordinary game

What the editor hands out needs no editor. Today that is a file:

| | What always holds | Held by |
|---|---|---|
| 8 | An exported file is an ordinary GLB with nothing of the editor in it. Other programs show it the same, and where a colour can't be, the export says so by name. | colours.test.ts “red paint on a green picture is red in every program, and the grain is still there”, “over colours of the corners the paint and the grain stay, and a part that comes out otherwise is named”, “a picture keeps its kind of file, and one that can't be read is named”, “a finished file has nothing of the editor in it, also where the paint could only be a tint”; cli.test.ts “an export shows its paint in every program, says what it could not do, and writes over nothing” |

Later it is the game itself, by **Save**. This is agreed and not built, so it has no contracts yet:

- Playing, pausing and trying out never touch the game's files. Only an explicit Save does, after it has shown what it
  will change. After that the game is an ordinary game: no edit files, no player, nothing of the editor in it. Contract 1
  then names Save as its one exception.
- A save changes the line or the model file where the game itself sets the thing. The agent may read the project's source
  for that. The editor asks for it once per project.
- “Only this one” is saved only when the game itself tells that thing apart, by a name, an id or a fixed place.
- The check of a save says verified, failed or could not verify. What could not be verified the creator may accept, after
  playing it in a separate copy.

## How it grows

The editor should be able to do more and more, and stay as simple to use. When something can't be done yet, ask in this
order:

1. Is it a change of form beyond the size? **Another program** will do that, named in a local setting and nowhere here.
2. Is an **operation** missing? Add it to [ops.ts](asset/ops.ts).
3. Does the agent lack something that only the player can show? That will be a **kind of question**.

A change that breaks a contract is no detail of a feature. Stop, and ask the people who own the editor. If they want
it, this page changes first.
