---
name: threert-editor
description: Change ThreeRT's editor, the `threert edit` command that changes a three.js game's 3D assets with a list of operations and is to work inside the running game later — add an operation, or work on saved edits, their file format, versions, export or what comes back from another program. Use when changing anything under editor/, when cli/ or tools/ start to use it, or when someone asks what the editor may and may not do to a game.
---

# Work on the editor

1. **Read [editor/INTENTION.md](../../../editor/INTENTION.md) first**: what the editor is for, and the numbered contracts
   that every change has to keep. [editor/README.md](../../../editor/README.md) says what is where and what its limits are.

2. **Find the right place for the change.** What can't be done yet needs an operation
   ([ops.ts](../../../editor/asset/ops.ts)) or another program, in this order. The check, the sliders, the help and the file
   format follow from the catalogue: write no second list of what it holds. A fix for one game has to be a rule that is
   right for all of them.

3. **Saved files outlive the code.** They are in the repositories of games. Before you change what is saved, read the top of
   [file.ts](../../../editor/asset/file.ts): it says what needs a new format number. A range in the catalogue may get
   wider, never narrower, and no operation, choice or place goes away or gets another name. Whatever is new goes into
   [format-1.json](../../../editor/test/format-1.json) as well, and nothing that is there changes.

4. **Test what you changed, then the contracts.**

   ```sh
   npx tsc -p editor
   node --test editor/test/contracts.test.ts            # INTENTION.md and the tests it names
   node --test editor/test/{store,file,cli}.test.ts     # versions, the format, the command
   node --test editor/test/{engine,ops-look,ops-shape}.test.ts   # operations
   node --test editor/test/{take,parts,pictures}.test.ts         # what comes back from another program
   ```

   A new behaviour gets a test that fails without it.

5. **A contract stands in the way?** Then stop and ask the people who own the editor. A changed contract is a change of
   INTENTION.md first, with its test, and code second.
