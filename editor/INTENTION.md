# What the editor is for

Somebody plays a three.js game, sees something they would like otherwise, says so, and plays on with the game changed.
That is all they do. The editor is the layer around the game that makes this possible, and it is ThreeRT's own tool for
developers: not a part of any game, and not a part of the renderer.

This page says what the editor has to be, whoever changes it, and also what is still to come. What it does today and how is
in the [README](README.md). The numbered sentences are contracts. They cover what is there today, and a test holds each of
them: [contracts.test.ts](test/contracts.test.ts) fails when a contract has none. What comes later brings its contracts
with it, under the next free numbers. A number is never given to another one.

## A layer, not a part of the game

It wraps any three.js game as it is, above all games written by an LLM, whose code nobody has read. There is nothing to
prepare in the game, and nothing to explain about it to the model that reads the notes. Whatever works for one game only
does not belong here.

The game must not notice. To it a pause never happened, however long it was and whatever the player did meanwhile. An
edit changes what is asked for and nothing beside it, and can be taken back without a trace. The project keeps its own
files as they are; edits lie beside them. The finished game has the edits, and none of the editor.

| | What always holds | Held by |
|---|---|---|
| 1 | The project's own files are never written. Edits lie in `edits/`, what can be made again in `.threert/`, and no name of an asset or a copy leads out of the folder that is meant. | contracts.test.ts “whatever is done with an edit, the project's own files stay as they are”; store.test.ts “no name leads out of the project”, “a copy's name in an edits file leads out of no folder, and no two copies share a file” |
| 2 | The rest of ThreeRT uses the editor in one place, the `threert` command. The renderer does not know it. | contracts.test.ts “the rest of the repository uses the editor in one place” |
| 3 | Undo gives back exactly what was there, and redo what was undone. | cli.test.ts “edit, tune, undo and redo, with exact files and an untouched source” |

## An edit is a conversation

The player says what they want in their own words, and the agent does the work. Mostly one sentence is enough. Where it is
not, the two take turns until the edit is done: the agent asks for what it needs and hands the game back; the player
walks through it, plays on if that is what it takes, points at the place, clicks another object or answers in words; and
the agent goes on from there. “Put it over there” is the first of these and by far not the last.

However long that takes, it is one edit to the player: they asked for one thing, they get it at once, and one undo takes
it back. The agent asks only for what the player alone can show or decide. A colour or an amount it chooses itself,
because a slider is quicker than a question.

This part is not there yet, so it has no contracts. They come with it.

## The model proposes, code decides

A model reads the note and picks operations from a catalogue. Code checks what it picked, applies it and measures the
result. So an edit is a list that can be read, repeated, adjusted and undone, and it means the same wherever it is applied.
Today a person or an agent writes that list on the command line, and it goes through the same check.

| | What always holds | Held by |
|---|---|---|
| 4 | Nothing gets into a list but operations of the catalogue with values that they allow. A plan applies completely or not at all. | cli.test.ts “what is wrong is refused with a way to put it right, and nothing is written”, “a plan with a field that does not exist is refused as a whole”; engine.test.ts “one bad step means no step at all” |
| 5 | The same list of operations on the same asset gives the same object, in every process. | cli.test.ts “the same steps make the same file in every process, also those that go by chance”; engine.test.ts “a saved edit loads as the model that was saved” |
| 6 | A new operation is an entry in the catalogue. The check, the sliders, the help and the file format read it there. | catalogue.test.ts “an operation that is added to the catalogue works everywhere” |
| 7 | Several people and programs can edit at the same time. Each change is made to the newest version or refused, and none is written over. | store.test.ts “somebody else's edit between reading and writing is built on, not lost”, “an expected version is checked when the change is written, not only before the work”, “somebody who never stops writing makes an edit fail, not wait for ever” |
| 8 | What the operations can't do, any program can that reads and writes GLB files. None is named here or needed. | cli.test.ts “an asset goes to another program and comes back” |
| 9 | What was saved once can always be read. A file that can't be read in full, also one from a newer ThreeRT, is refused with the reason and stays as it is. | file.test.ts “a file that was once written can always be read”, “a file from before an operation had a value means what it did then”, “the old file has all that the catalogue allows, so nothing can be taken out of it”, “a file that can't be read in full is refused by name, with what is wrong in it”, “a file from a newer ThreeRT says so, and stays as it is” |

## How it grows

The editor should be able to do more and more, and stay as simple to use. When something can't be done yet, ask in this
order:

1. Is an **operation** missing? Add it to [ops.ts](asset/ops.ts).
2. Does the agent lack something that only the player can show? That will be a **kind of question**.
3. Does it need a tool that this should not become? Let **another program** do it, and take the result back.

A change that breaks a contract is no detail of a feature. Stop, and ask the people who own the editor. If they want
it, this page changes first.
