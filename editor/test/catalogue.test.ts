// The catalogue of operations is the only list of them: one more entry, made here before anything else has read it.
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { OPERATIONS } from "../asset/ops.ts";

OPERATIONS.hover = {
  doc: "Lifts a part off what is under it.", says: "let it float", where: ["all"], whole: true, view: true,
  params: { gap: { kind: "number", unit: "metres", min: 0, max: 3, default: 0.5, step: 0.1, doc: "how far" }, mood: { kind: "choice", choices: ["calm", "wild"], default: "calm", doc: "how" } },
  run({ body, target, n }) {
    const mask = body.mask(target.part);
    for (let i = 0; i < body.count; i++) if (mask[i]) body.p[i * 3 + 1] += n("gap");
    body.touch(mask);
  },
};
const { parseArgs } = await import("../../cli/threert.ts"), { edit } = await import("../tool/command.ts"), { readEdits } = await import("../asset/file.ts");
const dir = mkdtempSync(join(tmpdir(), "edit-catalogue-"));
after(() => rmSync(dir, { recursive: true, force: true }));

test("an operation that is added to the catalogue works everywhere", async t => {
  cpSync(resolve(import.meta.dirname, "../sample/rock-yard/assets"), join(dir, "assets"), { recursive: true });
  const said: string[] = [], file = join(dir, "edits/assets-crate.json"), saved = () => readEdits(readFileSync(file, "utf8"), "assets-crate.json");
  t.mock.method(console, "log", (text: string) => { said.push(text); });
  const run = async (...args: string[]) => { said.length = 0; await edit(parseArgs(["edit", ...args, "--project", dir])); return said.join("\n"); };
  assert.match(await run("ops", "hover"), /^hover: Lifts a part.*\n {2}where: all\n {2}gap: 0 to 3 \(metres\), default 0\.5\. how far\n {2}mood: calm, wild, default calm/);
  // What the help says about all of them follows as well.
  assert.match(await run("ops"), /hover: Lifts a part.*Every operation but move also takes part.*All but finish, glow, move, and hover take above and below/s);
  assert.ok((JSON.parse(await run("ops", "--json")) as { op: string }[]).some(o => o.op === "hover"));
  const { steps, sliders, change } = JSON.parse(await run("apply", "crate", "--json", "--step", '{"op":"hover","part":"Lid","gap":1}'));
  assert.deepEqual([steps, sliders[0], change.partsChanged], [[{ step: "hover1", op: "hover", part: "Lid", gap: 1, mood: "calm" }], { step: "hover1", param: "gap", label: "Lid: hover gap" }, ["Lid"]]);
  assert.ok(Math.abs(change.size.after[1] - change.size.before[1] - 1) < 1e-3);
  await assert.rejects(run("apply", "crate", "--step", '{"op":"hover","gap":4}'), /gap is 4\. Allowed: 0 to 3 \(metres\)\. For example \{"op":"hover","gap":3\}/);
  await assert.rejects(run("apply", "crate", "--step", '{"op":"hover","above":0.5}'), /hover works on whole parts/);
  assert.deepEqual([saved().versions[0].steps[0].right, saved().versions[0].steps[0].away], [[1, 0, 0], [0, 0, -1]], "it goes by the player's view");
  await run("set", "crate", "hover1.gap", "2");
  assert.deepEqual(saved().versions.at(-1)!.steps[0].values, { gap: 2, mood: "calm" });
  const text = readFileSync(file, "utf8");
  for (const [from, to, says] of [['"gap":2', '"gap":5', /values\.gap is 5 and has to be 0 to 3/], ['"mood":"calm"', '"mood":"sad"', /values\.mood is "sad" and has to be calm, wild/], ['"gap":2', '"gab":2', /does not know versions\[\d\]\.steps\[0\]\.values\.gab/]] as const) assert.throws(() => readEdits(text.replace(from, to), "x"), says);
});
