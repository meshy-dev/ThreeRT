# What the editor is for

Somebody plays a three.js game, sees something they would like otherwise, says so, and plays on with the game changed.
That is all they do. The editor is the layer around the game that makes this possible, and it is ThreeRT's own tool for
developers: not a part of any game, and not a part of the renderer.

This page says what the editor has to stay, whoever changes it. What it does today and how is in the [README](README.md).
The numbered sentences are contracts. A test holds each of them, and [contracts.test.ts](test/contracts.test.ts) fails
when a contract has none.

## A layer, not a part of the game

It wraps any three.js game as it is, above all games written by an LLM, whose code nobody has read. There is nothing to
prepare in the game, and nothing to explain about it to the model that reads the notes. Whatever works for one game only
does not belong here.

The game must not notice. To it a pause never happened, however long it was and whatever the player did meanwhile. An
edit changes what is asked for and nothing beside it, and can be taken back without a trace. The project keeps its own
files as they are; edits lie beside them. The finished game has the edits, and none of the editor.

| | What always holds | Held by |
|---|---|---|
| 1 | A game needs no change to be edited, and has no trace of the editor in its code. | contracts.test.ts “the sample games know nothing of the editor”; live.test.ts “a game that was not written for this can be paused, picked and edited”; page.test.ts “a page's game is paused, looked at from another side, edited and played on” |
| 2 | A pause, with looking around and edits in it, leaves the game's course exactly as it was. | live.test.ts “a pause with an edit leaves the game's course exactly as it was”, “looking around leaves no trace, and an edit made from behind stays”; game.test.ts “a game that runs by the real clock goes on from a long pause with an ordinary step” |
| 3 | While it is paused, the game hears nothing of what the player does. | live.test.ts “while paused the game hears nothing, and a locked pointer is free”; input.test.ts “a paused game hears of nothing that the player does with keys, mouse, wheel or fingers”, “a finger that is lifted during the pause is up after it, and one that stays is not”, “what the player lets go of in the pause, the game lets go of where it last saw it, button by button and finger by finger”, “a press ends where it began: in the game, also over the panel, or in the pause, also after it” |
| 4 | Undo gives the game back exactly what it had, and redo what was undone. | live.test.ts “only this one, or all copies; undo and restart bring back exactly what was there”; place.test.ts “an object that the game leaves alone gets a new place of its own, and undo gives back the very numbers”, “a move that the game has made its own can still be changed, taken back and done again”; store.test.ts “an edit that was undone can be done again after a new one that is taken back” |
| 5 | The project's own files are never written. Edits lie in `edits/`, and what can be made again from them in `.threert/`. | contracts.test.ts “whatever is done with an edit, the project's own files stay as they are” |
| 6 | A build shows what the live game shows, and has nothing of the editor. Without edits it is the build it was. | release.test.ts “a build shows on every copy what the live game shows, and leaves the game alone”, “the module has what applies the edits and nothing of the editor”, “an ordinary build takes the edits along, and without any it is what it was” |
| 7 | The model hears the note, the facts about the clicked object and the groups it is in, what the player points at or says when it asks, and the catalogues. Nothing about the game is ever written into its instructions. | contracts.test.ts “the model hears nothing of the game but the clicked object” |
| 8 | The rest of ThreeRT uses the editor in two places: the `threert` command, and the builds that take the saved edits along. The renderer does not know it. | contracts.test.ts “the rest of the repository uses the editor in two places” |

## An edit is a conversation

The player says what they want in their own words, and the agent does the work. Mostly one sentence is enough. Where it is
not, the two take turns until the edit is done: the agent asks for what it needs and hands the game back; the player
walks through it, plays on if that is what it takes, points at the place, clicks another object or answers in words; and
the agent goes on from there. “Put it over there” is the first of these and by far not the last.

However long that takes, it is one edit to the player: they asked for one thing, they get it at once, and one undo takes
it back. The agent asks only for what the player alone can show or decide. A colour or an amount it chooses itself,
because a slider is quicker than a question.

| | What always holds | Held by |
|---|---|---|
| 9 | One note is one version and one undo, however many rounds it takes. | rounds.test.ts “however many rounds a note takes, it is one version, and one undo takes all of it back” |
| 10 | Nothing changes while a question is open, and a note that is given up or fails leaves nothing behind. | rounds.test.ts “a note that is given up, fails after an answer, or whose game is gone changes nothing”, “a note that is given up after its first operations were there brings back what had been undone before” |
| 11 | With a question the player gets the whole game back: they look around, play on and pause again before they answer. | live.test.ts “put it over there: the player gets the game back, goes there and clicks, and it is one edit”; talk.test.ts “asked for a place, the player looks around, plays on, comes back and clicks it, and it is one edit” |
| 12 | The player can always answer in other words, later, or not at all, and nothing they do for another reason counts as an answer. | rounds.test.ts “an answer in other words, a new click on the object, and what was put on early”; talk.test.ts “a question can be set aside, and comes back when the player wants it or plays on”, “a click that was meant for something else is no answer”, “Escape gives up one question, and none while it means something else”, “a text that is begun just when a question about something else comes is still the note that was meant”, “a question that is set aside for long can still be answered, and the next one is asked” |
| 13 | The questions about one note have an end. | llm.test.ts “a question that no player can answer is refused, with the reason” |
| 14 | One open question keeps nobody waiting who edits something else, and undoes nothing that others do meanwhile. | talk.test.ts “a text goes to the object that it was written about, also when a question comes in between”; rounds.test.ts “while a question is open, the next note on the object waits, and one on another object does not”, “while the player is asked about one copy, a note on another one goes on, and none is worked on beside another”, “an edit that somebody makes while a question is open stands, and the note goes on from it” |

## The model proposes, code decides

A model reads the note, and picks operations and questions from two catalogues. Code checks what it picked, applies it
and measures the result. So an edit is a list that can be read, repeated, adjusted and undone, and it means the same in
the running game, on the command line and in a build.

| | What always holds | Held by |
|---|---|---|
| 15 | Nothing a model writes reaches the game but operations and questions of the catalogues, after the check. A plan applies completely or not at all. | llm.test.ts “a refused plan is sent back once, with the reason”; live.test.ts “a bad plan, a silent model or a broken edit leaves the paused game as it was, and says why” |
| 16 | The same list of operations gives the same object everywhere. | live.test.ts “the game and the command line build the same mesh” |
| 17 | A new operation or a new kind of question is an entry in its catalogue. The model's instructions, the check, the sliders and the help all read it there. | llm.test.ts “the instructions hold every operation and value, and their examples pass the validator, in every form” |
| 18 | People, agents and the game can edit at the same time, and no change is lost. | store.test.ts “somebody else's edit between reading and writing is built on, not lost” |
| 19 | What the operations can't do, any program can that reads and writes GLB files. None is named here or needed. | live.test.ts “a GLB from another program shows in the paused game, goes back and forth, and is there after a restart” |

## How it grows

The editor should be able to do more and more, and stay as simple to use. When a note can't be done yet, ask in this
order:

1. Is an **operation** missing? Add it to [ops.ts](asset/ops.ts). One that says something about the scene instead of the
   object's shape, as `move` does, also needs its part in [game/](game/) and in [release/player.ts](release/player.ts).
2. Does the agent lack something that only the player can show? Add a **kind of question** to [asks.ts](asset/asks.ts):
   what the model reads about it, what a click or a choice answers, and the facts that go back.
3. Does it need a tool that this should not become? Let **another program** do it, and take the result back.

Then add a note for it to [notes.eval.ts](test/notes.eval.ts), and see that the ordinary notes still go as they did.

A change that breaks a contract is no detail of a feature. Stop, and ask the people who own the editor. If they want
it, this page changes first.
