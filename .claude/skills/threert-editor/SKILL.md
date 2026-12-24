---
name: threert-editor
description: Change ThreeRT's live editor, the layer that pauses any running three.js game so that a player can click an object, write a note and play on with the edit — add an operation or a kind of question the model can ask, or work on pause, picking, moving, panel, saved edits, builds or the note prompt. Use when changing anything under editor/, when cli/ or tools/ start to use it, or when someone asks what the editor may and may not do to a game.
---

# Work on the live editor

1. **Read [editor/INTENTION.md](../../../editor/INTENTION.md) first**: what the editor is for, and the numbered contracts
   that every change has to keep. [editor/README.md](../../../editor/README.md) says how it works, what is where and what
   its limits are.

2. **Find the right place for the change.** A note that can't be done yet needs an operation
   ([ops.ts](../../../editor/asset/ops.ts)), a kind of question ([asks.ts](../../../editor/asset/asks.ts)) or another
   program, in this order. The model's instructions, the check, the sliders and the help follow from the two catalogues:
   write no second list of what they hold. Nothing about a certain game goes into the instructions or the code, and a fix
   for one game has to be a rule that is right for all of them.

3. **Never let the game notice.** Code in `editor/game/` runs inside somebody else's game. It uses the real clock through
   what [clock.ts](../../../editor/game/clock.ts) keeps for it, adds nothing to the game's scene, writes to the game's
   objects only what an edit asks for, and can put back exactly what was there. Whatever a build needs too goes through
   [player.ts](../../../editor/release/player.ts), and nothing else of the editor does.

4. **Test what you changed, then the contracts.**

   ```sh
   npx tsc -p editor
   node --test editor/test/contracts.test.ts                   # INTENTION.md and the tests it names
   node --test editor/test/{llm,rounds,talk,store,place}.test.ts   # notes, questions, versions, places: a few seconds
   node --test editor/test/game.test.ts                        # the in-game code with three.js alone
   node --test editor/test/live.test.ts                        # the real game; needs a desktop host, see the README
   node editor/test/notes.eval.ts                              # what the real model makes of notes; needs `claude`
   ```

   A new behaviour gets a test that fails without it. A new operation or question also gets a note in `notes.eval.ts`,
   and the ordinary notes there still have to go without a question.

5. **A contract stands in the way?** Then stop and ask the people who own the editor. A changed contract is a change of
   INTENTION.md first, with its test, and code second.
