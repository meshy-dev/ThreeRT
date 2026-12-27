// The catalogue of operations is the only list of them: one more entry, made here before anything else has read it.
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { OPERATIONS } from "../asset/ops.ts";

OPERATIONS.hover = {
  doc: "Lifts a part off what is under it.", says: "let it float", upright: true,
  params: { gap: { kind: "number", unit: "metres", min: 0, max: 3, default: 0.5, doc: "how far" }, light: { kind: "color", default: "#000000", doc: "what shines below" } },
  run({ body, parts, n }) { body.scaled(parts, [1, 1, 1], [0, n("gap"), 0]); },
};
const { parseArgs } = await import("../../cli/threert.ts"), { edit } = await import("../tool/command.ts"), { Drafts } = await import("../asset/draft.ts");
const dir = mkdtempSync(join(tmpdir(), "edit-catalogue-"));
after(() => rmSync(dir, { recursive: true, force: true }));

test("an operation that is added to the catalogue works everywhere", async t => {
  cpSync(resolve(import.meta.dirname, "../sample/rock-yard/assets"), join(dir, "assets"), { recursive: true });
  const said: string[] = [], drafts = new Drafts(dir), file = drafts.file("assets/crate.glb");
  t.mock.method(console, "log", (text: string) => { said.push(text); });
  const run = async (...args: string[]) => { said.length = 0; await edit(parseArgs(["edit", ...args, "--project", dir])); return said.join("\n"); };
  assert.match(await run("ops", "hover"), /^hover: Lifts a part.*\n {2}gap: 0 to 3 \(metres\), default 0\.5\. how far\n {2}light: a colour such as #\w+, default #000000/);
  assert.match(await run("ops"), /glow: .*hover: Lifts a part.*Each works on the whole object, or on one whole part/s);
  assert.ok((JSON.parse(await run("ops", "--json")) as { op: string }[]).some(o => o.op === "hover"));
  const { steps, change } = JSON.parse(await run("apply", "crate", "--json", "--step", '{"op":"hover","part":"Lid","gap":1}'));
  assert.deepEqual([steps, change.partsChanged], [[{ step: "hover1", op: "hover", part: "Lid", gap: 1, light: "#000000" }], ["Lid"]]);
  assert.ok(Math.abs(change.size.after[1] - change.size.before[1] - 1) < 1e-3);
  await assert.rejects(run("apply", "crate", "--step", '{"op":"hover","gap":4}'), /gap is 4\. Allowed: 0 to 3 \(metres\)\. For example \{"op":"hover","gap":3\}/);
  assert.match(await run("apply", "crate", "--dry-run", "--up", "0,0,1", "--step", '{"op":"hover"}'), /would change/);
  await run("set", "crate", "hover1.gap", "2");
  assert.deepEqual(drafts.get("assets/crate.glb").steps[0].values, { gap: 2, light: "#000000" });
  const text = readFileSync(file, "utf8");
  for (const [from, to, says] of [['"gap":2', '"gap":5', /gap is 5\. Allowed: 0 to 3/], ['"light":"#000000"', '"light":"off"', /light is "off"\. Allowed: a colour/], ['"gap":2', '"gab":2', /hover has no value called "gab"/]] as const) {
    writeFileSync(file, text.replace(from, to));
    assert.throws(() => drafts.get("assets/crate.glb"), says);
  }
});
