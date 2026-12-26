// From a note to a plan, with recorded answers in place of the model.
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, test } from "node:test";
import { beforeSliders, Claude, LimitError, LostError, Recorded } from "../tool/claude.ts";
import { describe } from "../asset/describe.ts";
import { answerSchema, DEFAULT, noteWriter, readAnswer, summary, systemPrompt, type Style } from "../tool/llm.ts";
import { OPERATIONS } from "../asset/ops.ts";
import { ASKS, ROUNDS, placeAfter, type Reply, type Round } from "../asset/asks.ts";
import { applyPlan, PLANNED, type Place } from "../asset/plan.ts";
import { Store } from "../asset/store.ts";

const spotsOf = (rounds: Round[]) => placeAfter({}, rounds).spots!;

const dir = mkdtempSync(join(tmpdir(), "edit-llm-"));
cpSync(join(import.meta.dirname, "../sample/rock-yard/assets"), join(dir, "assets"), { recursive: true });
after(() => rmSync(dir, { recursive: true, force: true }));
const store = new Store(dir), key = "assets/lantern.glb", place = { up: [0, 1, 0] as [number, number, number], at: [0, 1, 0.05] as [number, number, number], facing: [0, 0, 1] as [number, number, number] };
const ask = (replies: unknown[], style?: Partial<Style>) => noteWriter({ use: new Recorded({ "make it red": replies }), style }).plan({ store, key, note: "make it red", place });

const OVER_THERE: Round = { ask: { for: "place", say: "Click the spot." }, reply: { spot: { on: "the floor", facing: "up", from: { right: 2, away: 1, up: 0 }, moves: { object: [2, 0, -1] } } } };
/** One note after these rounds with the player. */
const asked = (replies: unknown[], rounds: Round[] | undefined, more: Partial<Place> = {}) => {
  const use = new Recorded({ ["put it over there" + (rounds?.length ? ` +${rounds.length}` : "")]: replies }), heard: string[] = [], { open } = use;
  use.open = () => { const talk = open.call(use), { ask } = talk; talk.ask = (content, part) => { heard.push(String(content)); return ask.call(talk, content, part); }; return talk; };
  return { heard, answer: noteWriter({ use }).plan({ store, key, note: "put it over there", place: { ...place, spots: spotsOf(rounds ?? []), ...more }, rounds }) };
};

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

test("an answer that is lost is asked for once more, with all that the player has answered, and one that is on screen is not", async () => {
  const lost = new LostError("The model did not answer within 60 seconds."), put = { add: [{ op: "move", to: "spot1" }] }, heard: string[] = [];
  /** Each call is another process. One that loses its answer may have sent the operations before. */
  const run = (...replies: unknown[]) => {
    const said: string[] = [], shown: unknown[] = [], use = { close() {}, open: (fresh = false) => ({ close() {}, async ask(content: string | object[], draft?: (v: unknown) => void) { heard.push(String(content)); if (fresh) said.push("a new process"); const v = replies.shift(); if (v instanceof Error) throw v; if (Array.isArray(v)) { draft?.(v[0]); throw v[1]; } return { value: v, ms: 1 }; } }) };
    return { said, shown, answer: noteWriter({ use }).plan({ store, key, note: "put it over there", place: { ...place, spots: spotsOf([OVER_THERE]) }, rounds: [OVER_THERE] }, s => { said.push(s); if (s === "lost") meanwhile(); }, plan => shown.push(plan)) };
  };
  let meanwhile = () => {};
  const again = run(lost, put);
  assert.deepEqual((await again.answer).plan, put);
  assert.deepEqual(again.said, ["described", "lost", "a new process"]);
  assert.match(heard[1], /Player clicked spot1/);
  assert.equal(heard[0], heard[1]);
  await assert.rejects(run(lost, lost, put).answer, /did not answer/);
  const limit = run(new LimitError("The model's usage limit is reached"), put);
  await assert.rejects(limit.answer, /usage limit/);
  assert.deepEqual(limit.said, ["described"]);
  const half = run([put, lost], put);
  await assert.rejects(half.answer, /did not answer/);
  assert.deepEqual([half.said, half.shown], [["described"], [put]]);
  // The second try hears of what has been edited while the first one was waited for.
  heard.length = 0;
  const { version } = store.get(key);
  meanwhile = () => { store.apply(key, { add: [{ op: "recolor", color: "#2244cc", amount: 0.3 }] }, {}, "cli"); };
  const change = { change: [{ step: "recolor1", amount: 0.2 }] };
  assert.deepEqual((await run(lost, change).answer).plan, change);
  assert.deepEqual(heard.map(h => h.includes('"amount":0.3')), [false, true]);
  while (store.get(key).version !== version) store.move(key, -1);
});

test("the claude command: its answer is read as it streams, a repair goes to the same process, and a limit says when it ends", async () => {
  // Stands in for the command. It answers a question with the question, in two pieces and after a while.
  const bin = join(dir, "bin"), path = process.env.PATH;
  mkdirSync(bin);
  writeFileSync(join(bin, "claude"), `#!${process.execPath}
let rest = "", last = Promise.resolve();
const say = o => console.log(JSON.stringify(o)), wait = ms => new Promise(r => setTimeout(r, ms)), part = partial_json => say({ type: "stream_event", event: { delta: { partial_json } } });
process.stdin.on("data", d => { const lines = (rest + d).split("\\n"); rest = lines.pop(); for (const l of lines) last = last.then(async () => {
  const q = JSON.parse(l).message.content;
  if (q === "limit") { say({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 99 } }); say({ type: "result", is_error: true, result: "You have hit your limit" }); return; }
  if (q === "sign-in") { say({ type: "result", is_error: true, result: "Not logged in · Please run /login" }); return; }
  part('{"add":["' + q + '"],"sli'); await wait(40); part('ders":[]}'); await wait(40);
  say({ type: "result", structured_output: { add: [q === "who" ? process.pid : q === "files" ? require("node:fs").readdirSync(".").length : q], sliders: [] }, usage: { input_tokens: 5, output_tokens: 7 } });
}); });
process.stdin.on("end", () => process.exit(0));
`, { mode: 0o755 });
  process.env.PATH = bin + delimiter + path;
  try {
    const model = new Claude({ model: "m", effort: "low", system: "s", schema: {} }, 1), early: unknown[] = [], talk = model.open(), reply = await talk.ask("one", v => early.push(v));
    assert.deepEqual([reply.value, early, reply.outputTokens], [{ add: ["one"], sliders: [] }, [{ add: ["one"] }], 7]);
    assert.deepEqual((await talk.ask("again")).value, { add: ["again"], sliders: [] });
    assert.deepEqual((await talk.ask("files")).value, { add: [0], sliders: [] }, "nothing of any project is around it");
    await assert.rejects(talk.ask("limit"), (e: Error) => e instanceof LimitError && e.resetsAt === 99);
    talk.close();
    // A note takes a process that is up already. The second try of one whose answer was lost starts its own.
    const ready = (model as any).ready[0].child.pid, other = model.open(true), who = (await other.ask("who")).value as { add: number[] }, waiting = model.open();
    assert.notEqual(who.add[0], ready);
    assert.deepEqual((await waiting.ask("who")).value, { add: [ready], sliders: [] });
    await assert.rejects(other.ask("sign-in"), (e: Error) => e instanceof LostError && /could not read its sign-in/.test(e.message));
    other.close(); waiting.close();
    model.close();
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
    for (const op of PLANNED) { assert.ok(text.includes(`- ${op}`)); for (const p of Object.keys(OPERATIONS[op].params)) assert.ok(text.includes(p + ":")); }
    assert.equal(text.includes("sliders"), sliders === "model");
    const answers = text.split("\nExamples:\n")[1].split("\n").filter(l => l.startsWith("{")).map(l => JSON.parse(l)), asks = answers.filter(a => a.ask);
    assert.deepEqual([answers.length, asks.length], [6, 1]);
    const steps = applyPlan([], { add: [{ op: "cover", with: "rust", amount: 0.75 }, { op: "move", right: -1.2 }] }, ["Post"]);
    for (const p of answers.filter(a => !a.ask).map(readAnswer)) assert.doesNotThrow(() => assert.ok(applyPlan(steps, p, ["Post"], { ...place, spots: spotsOf([OVER_THERE]) })), JSON.stringify(p));
    for (const kind of Object.keys(ASKS)) assert.ok(text.includes(`    ${kind}: `));
    const schema = JSON.stringify(answerSchema(style));
    assert.ok(schema.includes("flatten") && schema.includes(JSON.stringify(Object.keys(ASKS))));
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

test("the model can hand the game back with a question, and goes on with the same note when it is answered", async () => {
  const question = { ask: { for: "place", say: "Click the spot." } }, one = await asked([{ ...question, add: [{ op: "recolor", color: "#cc2211" }] }], []).answer;
  assert.deepEqual([one.ask, one.plan, one.repaired], [question.ask, {}, false], "the operations come again with the rest");
  const { answer, heard } = asked([{ add: [{ op: "move", to: "spot1" }, { op: "recolor", color: "#cc2211" }] }], [OVER_THERE]), two = await answer;
  assert.equal(two.ask, undefined);
  assert.equal(two.said, "Moved it. Added new colour.");
  assert.match(heard[0], /Note: put it over there\nYou asked for a place: “Click the spot\.”\nPlayer clicked spot1: on the floor, a surface facing up\. From where the object stands now that is 2 m right, 1 m further away\. To put it there, move with "to": "spot1" and no numbers\.$/);
  const [step] = applyPlan([], two.plan, ["Post"], { spots: spotsOf([OVER_THERE]) });
  assert.deepEqual([step.values.right, step.values.away, step.values.up], [2, 1, 0]);
});

test("a question that no player can answer is refused, with the reason", async () => {
  const good = { cannot: "I can't." }, refused = async (ask: object, rounds?: Round[]) => (await asked([{ ask }, good], rounds).answer).refused;
  assert.match((await refused({ for: "sound", say: "Hum it." }, []))!, /no question for "sound"\. for is one of place, object, part, choice/);
  assert.match((await refused({ for: "place", say: " " }, []))!, /needs say/);
  assert.match((await refused({ for: "choice", say: "Which?", options: ["this"] }, []))!, /two to four options, not 1/);
  // From the command line nobody is there to point at anything.
  assert.match((await refused(OVER_THERE.ask))!, /Nobody can answer a question now.*threert edit play/);
  assert.match((await refused(OVER_THERE.ask, Array(ROUNDS).fill(OVER_THERE)))!, /answered enough questions/);
  assert.equal((await asked([{ ask: OVER_THERE.ask }], Array(ROUNDS - 1).fill(OVER_THERE)).answer).ask!.for, "place");
  assert.equal(ROUNDS, 6, "the README says so");
  assert.ok(asked([good], undefined).heard[0].endsWith("Note: put it over there\nThe player is not at the game now: ask nothing."));
});

test("every kind of answer reaches the model as facts, and names what a plan can use", async () => {
  const beside = { left: { object: [-1, 0, 0] as [number, number, number] }, top: { object: [0, 1, 0] as [number, number, number] } };
  const told = async (ask: Round["ask"], reply: Reply) => { const { heard, answer } = asked([{ cannot: "x" }], [{ ask, reply }]); await answer; return heard[0].split("Note: put it over there\n")[1]; };
  assert.match(await told({ for: "object", say: "Click it." }, { object: { name: "crate", size: [1, 1, 1], from: { right: -3, away: 0, up: 0 }, color: "#aa7744", shine: 0.2, beside } }),
    /asked for an object.*\nPlayer clicked object1: crate, 1 m × 1 m × 1 m, colour #aa7744, shine 0\.2\. From the object of the note that is 3 m left\..*"to": "object1 left" or "object1 top"\./s);
  assert.match(await told({ for: "part", say: "Click it." }, { part: { name: "Box.003", at: [0, 1, 0], facing: [0, 0, 1], side: "side", height: 0.62 } }), /\nPlayer clicked the part "Box\.003" of the object, 62% of the way up\. "click" is that spot now\./);
  assert.match(await told({ for: "choice", say: "Which?", options: ["the lid", "all of it"] }, { choice: "the lid" }), /asked for a choice: “Which\?” \(the lid \/ all of it\)\nPlayer: “the lid”$/);
  assert.match(await told({ for: "place", say: "Click it." }, { words: "never mind, just make it red" }), /\nPlayer, in words: “never mind, just make it red”$/);
  const names = Object.keys(spotsOf([OVER_THERE, { ask: { for: "object", say: "" }, reply: { object: { name: "crate", size: [1, 1, 1], from: { right: 0, away: 0, up: 0 }, beside } } }, OVER_THERE]));
  assert.deepEqual(names, ["spot1", "object1 left", "object1 top", "spot2"]);
});

test("a move takes no part, a name nobody has given is refused with those there are, and numbers go on from where it stands as the player sees it now", () => {
  const facing = { sight: { right: [1, 0, 0] as [number, number, number], away: [0, 0, -1] as [number, number, number] } }, behind = { sight: { right: [-1, 0, 0] as [number, number, number], away: [0, 0, 1] as [number, number, number] } }, parts = ["Post", "Lamp"];
  assert.throws(() => applyPlan([], { add: [{ op: "move", right: 1, part: "Lamp" }] }, parts, facing), /can't take a part/);
  assert.throws(() => applyPlan([], { add: [{ op: "move", to: "spot2" }] }, parts, { ...facing, spots: spotsOf([OVER_THERE]) }), /no place "spot2".*spot1/s);
  assert.throws(() => applyPlan([], { add: [{ op: "move", to: "spot1" }] }, parts, facing), /has not pointed out a place/);
  assert.throws(() => applyPlan([], { add: [{ op: "move", right: 1, what: "the shop" }] }, parts, facing), /Nothing here is called "the shop"/);
  const one = applyPlan([], { add: [{ op: "move", right: 2, away: 1 }] }, parts, facing), two = applyPlan(one, { change: [{ step: "move1", right: -1.5 }] }, parts, behind);
  assert.deepEqual([two[0].values.right, two[0].values.away, two[0].right], [-1.5, -1, [-1, 0, 0]], "from behind, 2 m right was 2 m left");
  assert.match(describe({ name: "lantern", source: store.source(key).model, steps: one, place: { ...place, ...behind } }), /\{"step":"move1","op":"move","right":-2,"away":-1/);
  assert.equal(summary(one, applyPlan(one, { change: [{ step: "move1", right: 0, away: 0 }] }, parts, facing)), "Put it back in its place.");
  assert.equal(summary(one, []), "Put it back in its place.");
  assert.equal(summary([], applyPlan([], { add: [{ op: "move", turn: 90 }] }, parts, facing)), "Turned it.");
});
