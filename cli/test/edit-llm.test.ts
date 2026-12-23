// From a note to a plan, with recorded answers in place of the model.
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, test } from "node:test";
import { beforeSliders, Claude, LimitError, Recorded } from "../src/edit-claude.ts";
import { describe } from "../src/edit-describe.ts";
import { answerSchema, DEFAULT, noteWriter, readAnswer, summary, systemPrompt, type Style } from "../src/edit-llm.ts";
import { OPERATIONS } from "../src/edit-ops.ts";
import { applyPlan } from "../src/edit-plan.ts";
import { Store } from "../src/edit-store.ts";

const dir = mkdtempSync(join(tmpdir(), "edit-llm-"));
cpSync(join(import.meta.dirname, "../live-edit/sample/rock-yard/assets"), join(dir, "assets"), { recursive: true });
after(() => rmSync(dir, { recursive: true, force: true }));
const store = new Store(dir), key = "assets/lantern.glb", place = { up: [0, 1, 0] as [number, number, number], at: [0, 1, 0.05] as [number, number, number], facing: [0, 0, 1] as [number, number, number] };
const ask = (replies: unknown[], style?: Partial<Style>) => noteWriter({ use: new Recorded({ "make it red": replies }), style }).plan({ store, key, note: "make it red", place });

test("a good answer needs one call", async () => {
  const a = await ask([{ add: [{ op: "recolor", color: "#cc2211" }], sliders: [{ step: "1", param: "amount", label: "Red" }] }]);
  assert.equal(a.repaired, false);
  assert.equal(a.said, "Added new colour.");
  assert.equal(store.apply(key, a.plan, place, "note", "make it red", true).sliders[0].label, "Red");
});

test("a refused plan is sent back once, with the reason", async () => {
  const a = await ask([{ add: [{ op: "recolor", color: "red" }] }, { add: [{ op: "recolor", color: "#cc2211" }] }]);
  assert.equal(a.repaired, true);
  assert.match(a.refused!, /color is "red".*Allowed: a colour such as/s);
  await assert.rejects(ask([{ add: [{ op: "recolor", color: "red" }] }, { add: [{ op: "recolor", part: "Roof", color: "#cc2211" }] }]), /does not work, even after a second try.*Roof/s);
});

test("the operations are known before the sliders, and only when they pass", async () => {
  const early: unknown[] = [], writer = (replies: unknown[], race = 1) => { early.length = 0; return noteWriter({ use: new Recorded({ "make it red": replies }), style: { race } }).plan({ store, key, note: "make it red", place }, undefined, (plan, said) => early.push([plan, said])); };
  const red = { op: "recolor", color: "#cc2211" }, sliders = [{ step: "1", param: "amount", label: "Red" }];
  const a = await writer([{ add: [red], sliders }]);
  assert.deepEqual(early, [[{ add: [red] }, "Added new colour."]]);
  assert.deepEqual(a.plan, { add: [red], sliders });
  // Three at once: only the first one counts.
  assert.deepEqual((await writer([{ add: [red], sliders }], 3)).plan, { add: [red], sliders });
  assert.equal(early.length, 1);
  assert.equal((await writer([{ add: [{ op: "recolor", color: "red" }], sliders }, { add: [red], sliders }])).repaired, true);
  assert.equal(early.length, 0);
  await writer([{ add: [], cannot: "I can't.", sliders: [] }]);
  assert.equal(early.length, 0);
});

test("half an answer is read only when all but the sliders is there", () => {
  assert.equal(beforeSliders('{"add":[{"op":"smooth"}]'), undefined);
  assert.equal(beforeSliders('{"add":[{"op":"smooth"}],"cannot":"no'), undefined);
  assert.deepEqual(beforeSliders('{"add":[{"op":"smooth"}], "sliders": [{"st'), { add: [{ op: "smooth" }] });
  assert.deepEqual(beforeSliders('{"add":[],"cannot":"no \\"x\\"","sliders":['), { add: [], cannot: 'no "x"' });
  assert.equal(beforeSliders('{"cannot":"a \\"],\\"sliders\\": b'), undefined);
});

test("no answer, an empty answer and a used-up account are clear errors", async () => {
  await assert.rejects(ask([]), /did not answer within 60 seconds/);
  await assert.rejects(ask([{}]), /found nothing to change/);
  await assert.rejects(ask([new LimitError("The model's usage limit is reached: resets at 5")]), /usage limit/);
});

test("the claude command: its answer is read as it streams, and a warm-up question's answer goes to nobody", async () => {
  // Stands in for the command. It answers a question with the question, in two pieces and after a while.
  const bin = join(dir, "bin"), path = process.env.PATH;
  mkdirSync(bin);
  writeFileSync(join(bin, "claude"), `#!${process.execPath}
let rest = "", last = Promise.resolve();
const say = o => console.log(JSON.stringify(o)), wait = ms => new Promise(r => setTimeout(r, ms)), part = partial_json => say({ type: "stream_event", event: { delta: { partial_json } } });
process.stdin.on("data", d => { const lines = (rest + d).split("\\n"); rest = lines.pop(); for (const l of lines) last = last.then(async () => {
  const q = JSON.parse(l).message.content;
  if (q === "limit") { say({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 99 } }); say({ type: "result", is_error: true, result: "You have hit your limit" }); return; }
  part('{"add":["' + q + '"],"sli'); await wait(40); part('ders":[]}'); await wait(40);
  say({ type: "result", structured_output: { add: [q], sliders: [] }, usage: { input_tokens: 5, output_tokens: 7 } });
}); });
process.stdin.on("end", () => process.exit(0));
`, { mode: 0o755 });
  process.env.PATH = bin + delimiter + path;
  try {
    for (const primer of [undefined, "warm up"]) {
      const model = new Claude({ model: "m", effort: "low", system: "s", schema: {}, primer }, 1), early: unknown[] = [];
      // The first note comes while the warm-up is still being answered.
      const talk = model.open(), reply = await talk.ask("one", v => early.push(v));
      assert.deepEqual([reply.value, early, reply.outputTokens], [{ add: ["one"], sliders: [] }, [{ add: ["one"] }], 7]);
      assert.deepEqual((await talk.ask("again")).value, { add: ["again"], sliders: [] });
      await model.rested(50);
      const next = model.open(), late: unknown[] = [];
      assert.deepEqual((await next.ask("two", v => late.push(v))).value, { add: ["two"], sliders: [] });
      assert.deepEqual(late, [{ add: ["two"] }]);
      await assert.rejects(next.ask("limit"), (e: Error) => e instanceof LimitError && e.resetsAt === 99);
      for (const t of [talk, next]) t.close();
      model.close();
    }
  } finally { process.env.PATH = path; }
});

test("a note that can't be done comes back with the reason and no steps", async () => {
  const a = await ask([{ add: [], cannot: "I can't change how the game behaves." }]);
  assert.deepEqual(a.plan, { cannot: "I can't change how the game behaves." });
  assert.equal(store.apply(key, a.plan, place, "note", "x", true).changed, false);
});

test("the instructions hold every operation and value, and their examples pass the validator, in every form", () => {
  for (const format of ["flat", "strict", "pairs"] as const) for (const sliders of ["model", "code"] as const) {
    const style: Style = { ...DEFAULT, format, sliders }, text = systemPrompt(style);
    for (const [op, o] of Object.entries(OPERATIONS)) { assert.ok(text.includes(`- ${op}`)); for (const p of Object.keys(o.params)) assert.ok(text.includes(p + ":")); }
    assert.equal(text.includes("sliders"), sliders === "model");
    const plans = text.split("\nExamples:\n")[1].split("\n").filter(l => l.startsWith("{")).map(l => readAnswer(JSON.parse(l)));
    assert.equal(plans.length, 3);
    const steps = applyPlan([], { add: [{ op: "cover", with: "rust", amount: 0.75 }] }, ["Post"]);
    for (const p of plans) assert.doesNotThrow(() => applyPlan(steps, p, ["Post"], place), JSON.stringify(p));
    assert.ok(JSON.stringify(answerSchema(style)).includes("flatten"));
  }
});

test("the description says what a person would see", () => {
  const { model } = store.source(key), text = describe({ name: "lantern", source: model, steps: applyPlan([], { add: [{ op: "scale", part: "Lamp", size: 2 }] }, ["Lamp"]), place });
  for (const part of ["Base", "Post", "Lamp", "Cap"]) assert.match(text, new RegExp(`^- ${part}: \\d+% to \\d+% of the height`, "m"));
  assert.match(text, /Lamp.*glows/);
  assert.match(text, /\{"step":"scale1","op":"scale","part":"Lamp","size":2/);
});

test("the summary names what was added, changed and removed", () => {
  const one = applyPlan([], { add: [{ op: "flatten" }, { op: "cover", with: "moss" }] }, ["Rock"]), two = applyPlan(one, { change: [{ step: "cover1", amount: 0.2 }], remove: ["flatten1"], add: [{ op: "smooth" }] }, ["Rock"]);
  assert.equal(summary(one, two), "Added smooth. Changed moss. Removed flatten.");
});
