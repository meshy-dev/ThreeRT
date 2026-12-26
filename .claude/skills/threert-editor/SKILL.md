---
name: threert-editor
description: Change ThreeRT's editor, the `threert edit` command that changes a three.js game's 3D assets with a list of operations and is to work inside the running game later. Covers its operations, plans, drafts, versions and exports. Use when changing anything under editor/, when cli/ or tools/ start to use it, or when someone asks what the editor may and may not do to a game.
---

# Work on the editor

1. **Read [editor/INTENTION.md](../../../editor/INTENTION.md) first**: what the editor is for, and the numbered contracts
   that every change has to keep. [editor/README.md](../../../editor/README.md) says what is there and what its limits are.

2. **Find the right place for the change.** What can't be done yet mostly needs an operation
   ([ops.ts](../../../editor/asset/ops.ts)). The check, the help and the drafts follow from the catalogue: write no second
   list of what it holds. A fix for one game has to be a rule that is right for all of them.

3. **Test what you changed, then the contracts.** A new behaviour gets a test that fails without it.

   ```sh
   npx tsc -p editor
   node --test editor/test/contracts.test.ts                     # INTENTION.md and the tests it names
   node --test editor/test/{draft,cli}.test.ts                   # versions, several writers, the command
   node --test editor/test/{engine,ops-look,ops-shape}.test.ts   # operations
   node --test editor/test/colours.test.ts                       # the colours of an export
   ```

4. **A contract stands in the way?** Then stop and ask the people who own the editor. A changed contract is a change of
   INTENTION.md first, with its test, and code second.
