// One note, several rounds: the model hands the game back with a question, the player answers when they are ready, and what
// comes of it is one edit. Here the tool's side runs without a game and without a model.
import assert from "node:assert/strict";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { Reply, Round } from "../asset/asks.ts";
import type { Vec3 } from "../asset/model.ts";
import type { Place, Plan } from "../asset/plan.ts";
import type { Clicked, ToGame, ToTool } from "../game/messages.ts";
import { Store } from "../asset/store.ts";
import { Session, type Answer, type NoteWriter } from "../tool/play.ts";

const dirs: string[] = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const rock = "assets/rock.glb", crate = "assets/crate.glb";
const PLACE = { for: "place", say: "Click the spot where it should stand." }, RED = { op: "recolor", color: "#cc2211" };
const spot = (...object: Vec3): Reply => ({ spot: { on: "the floor", facing: "up", from: { right: object[0], away: -object[2], up: object[1] }, moves: { object } } });
interface Said { place: Place; clicked?: Clicked; rounds: Round[] }

/** The tool with a model that answers its notes from a list, and that keeps what it was told. */
function game(...answers: (Partial<Answer> & { early?: Plan } | Error)[]) {
  const dir = mkdtempSync(join(tmpdir(), "edit-rounds-"));
  dirs.push(dir);
  cpSync(join(import.meta.dirname, "../sample/rock-yard/assets"), join(dir, "assets"), { recursive: true });
  mkdirSync(join(dir, "out"));
  const heard: Said[] = [], writer: NoteWriter = {
    async plan({ place, clicked, rounds }, _on, tell) {
      heard.push(structuredClone({ place, clicked, rounds: rounds! }));
      const a = answers.shift()!;
      if (a instanceof Error) throw a;
      if (a.early) tell?.(a.early, "Done early.");
      return { plan: {}, said: "Done.", check() {}, repaired: false, ms: {}, ...a };
    },
    close() {},
  };
  const session = new Session({ project: dir, out: join(dir, "out"), binary: process.execPath, runtime: "-", script: "-", name: "Test" }, writer), sent: ToGame[] = [], waits: { t: string; done(): void }[] = [];
  const inner = session as unknown as { receive(m: ToTool): void; page: { send(text: string): void; close(): void } };
  inner.page = { send: text => { const m = JSON.parse(text) as ToGame; sent.push(m); for (const w of waits.splice(0)) if (w.t === m.t) w.done(); else waits.push(w); }, close() {} };
  const of = <T extends ToGame["t"]>(t: T) => sent.filter((m): m is ToGame & { t: T } => m.t === t);
  const next = (t: ToGame["t"]) => new Promise<void>(done => { waits.push({ t, done }); });
  return { session, store: session.store, heard, of, next, hear: (m: ToTool) => inner.receive(m),
    noted: () => new Promise<{ error?: string; given?: boolean }>(done => session.once("noted", done)),
    note: (note: number, key = rock, place: Place = {}) => inner.receive({ t: "note", note, key, text: "put it over there and paint it red", place, clicked: { part: "Rock", height: 0.5 } as Clicked, clickAt: 0, at: 0 }),
    answer: (note: number, reply?: Reply) => inner.receive({ t: "answer", note, reply, at: 0 }) };
}

test("however many rounds a note takes, it is one version, and one undo takes all of it back", async () => {
  const g = game({ ask: PLACE }, { ask: { for: "choice", say: "Upright?", options: ["yes", "no"] } }, { plan: { add: [{ op: "move", to: "spot1" }, RED] } }), { store } = g;
  let asked = g.next("ask");
  const over = g.noted();
  g.note(1);
  await asked;
  assert.deepEqual(g.of("ask").at(-1), { t: "ask", note: 1, ask: PLACE });
  assert.deepEqual([store.get(rock).version, existsSync(store.file(rock)), g.of("state").length], [0, false, 0], "nothing changes before the model has all it needs");
  asked = g.next("ask");
  g.answer(1, spot(3, 0, -2));
  await asked;
  assert.equal(store.get(rock).version, 0);
  g.answer(1, { choice: "yes" });
  await over;
  const { version, steps, history } = store.get(rock);
  assert.deepEqual([version, history.length, steps.map(s => s.op), steps[0].values], [1, 1, ["move", "recolor"], { right: 3, away: 2, up: 0, turn: 0 }]);
  assert.deepEqual(g.heard.map(h => h.rounds.map(r => r.ask.for)), [[], ["place"], ["place", "choice"]], "each time the model hears all of it");
  g.hear({ t: "undo", key: rock, at: 0 });
  assert.deepEqual([store.get(rock).version, store.get(rock).steps], [0, []]);
});

test("an answer in other words, a new click on the object, and what was put on early", async () => {
  const g = game({ early: { add: [RED] }, ask: { for: "part", say: "Click the part." } }, { plan: { add: [{ op: "cover", with: "moss", where: "click" }] } }), { store } = g, asked = g.next("ask"), over = g.noted(), at: Vec3 = [0.1, 0.9, 0];
  g.note(1, rock, { at: [0, 0, 0], facing: [1, 0, 0] });
  await asked;
  assert.deepEqual([store.get(rock).steps, g.of("state").at(-1)!.state.steps], [[], []], "operations before a question come again with the rest");
  g.answer(1, { part: { name: "Rock", at, facing: [0, 1, 0], side: "top", height: 0.9 } });
  await over;
  assert.deepEqual([g.heard[1].place.at, g.heard[1].clicked!.height, store.get(rock).steps[0].at], [at, 0.9, at]);
  assert.equal(store.get(rock).history.length, 1);

  const w = game({ ask: PLACE }, { plan: { add: [RED] } }), told = w.next("ask"), done = w.noted();
  w.note(1);
  await told;
  w.answer(1, { words: "leave it there, just paint it" });
  await done;
  assert.equal(w.heard[1].rounds[0].reply.words, "leave it there, just paint it");
  assert.equal(w.store.get(rock).version, 1);
});

test("a note that is given up, fails after an answer, or whose game is gone changes nothing", async () => {
  const g = game({ ask: PLACE }, { ask: PLACE }, new Error("The model did not answer."), { ask: PLACE }), start = async (note: number) => { const asked = g.next("ask"); g.note(note); await asked; };
  await start(1);
  let over = g.noted();
  g.answer(1);
  assert.equal((await over).given, true);
  assert.deepEqual([g.of("state").at(-1)!.note, g.of("state").at(-1)!.said], [1, "Given up. Nothing was changed."]);
  await start(2);
  over = g.noted();
  g.answer(2, spot(1, 0, 0));
  assert.match((await over).error!, /did not answer/);
  assert.equal(g.of("failed").at(-1)!.note, 2);
  await start(3);
  over = g.noted();
  // The page is loaded again: the question went with it, and the new page has no note 3.
  g.hear({ t: "hello", page: 1 });
  assert.ok((await over).error);
  assert.deepEqual([g.of("failed").at(-1)!.note, g.of("failed").at(-1)!.message], [undefined, "“put it over there and paint it red” was given up: the game has been opened again."]);
  g.answer(3, spot(1, 0, 0));
  assert.deepEqual([g.store.get(rock).version, existsSync(g.store.file(rock))], [0, false]);
});

test("a note that is given up after its first operations were there brings back what had been undone before", async () => {
  const g = game({ early: { add: [RED] }, ask: PLACE }), { store } = g, asked = g.next("ask"), over = g.noted();
  store.apply(rock, { add: [{ op: "flatten" }] }, {}, "cli");
  store.move(rock, -1);
  g.note(1);
  await asked;
  g.answer(1);
  await over;
  assert.deepEqual([store.get(rock).version, store.get(rock).redo, g.of("state").at(-1)!.state.redo], [0, true, true]);
});

test("a question for a page that is gone is asked nobody, and the notes of the next page are not mixed up with it", async () => {
  let ask!: () => void;
  const g = game({ plan: { add: [RED] } }), late = new Promise<Answer>(done => { ask = () => done({ plan: {}, ask: PLACE, check() {}, repaired: false, ms: {} } as Answer); }), { writer } = g.session as unknown as { writer: NoteWriter }, { plan } = writer;
  // The model still thinks while the page is loaded again. The new page counts from 1, too.
  let lost!: () => void;
  writer.plan = (_note, on) => { writer.plan = plan; lost = () => on!("lost"); return late; };
  g.note(1);
  await Promise.resolve();
  g.hear({ t: "hello", page: 1 });
  let over = g.noted();
  g.note(1, crate);
  await over;
  assert.deepEqual([g.store.get(crate).steps.map(s => s.op), g.of("state").at(-1)!.note], [["recolor"], 1]);
  // What is said about a note that is done stays on its line.
  const said = g.of("status").length;
  lost();
  assert.equal(g.of("status").length, said);
  over = g.noted();
  ask();
  assert.match((await over).error!, /opened again/);
  assert.deepEqual([g.of("ask"), g.of("failed").map(m => [m.note, m.message])], [[], [[undefined, "“put it over there and paint it red” was given up: the game has been opened again."]]]);
});

test("while a question is open, the next note on the object waits, and one on another object does not", { timeout: 20000 }, async () => {
  const g = game({ ask: PLACE }, { plan: { add: [RED] } }, { plan: { add: [{ op: "move", to: "spot1" }] } }, { plan: { add: [{ op: "smooth" }] } }), { store } = g, asked = g.next("ask");
  g.note(1);
  await asked;
  let over = g.noted();
  g.note(2);
  g.note(3, crate);
  await over;
  assert.deepEqual([store.get(crate).steps.map(s => s.op), store.get(rock).version, g.of("status").filter(m => m.note === 2).map(m => m.text)], [["recolor"], 0, ["Waiting for the note before it…"]]);
  over = g.noted();
  g.answer(1, spot(1, 0, 0));
  await over;
  await g.noted();
  assert.deepEqual(store.get(rock).history.map(v => v.steps.at(-1)), ["move1", "smooth1"]);
});

test("while the player is asked about one copy, a note on another one goes on, and none is worked on beside another", { timeout: 20000 }, async () => {
  const g = game({ ask: PLACE }, { early: { add: [RED] }, ask: PLACE }, { plan: { add: [{ op: "move", to: "spot1" }] } }, { plan: { add: [RED, { op: "move", to: "spot1" }] } }, { plan: { add: [{ op: "smooth" }] } }, { plan: { add: [{ op: "flatten" }] } }), { store } = g;
  const waits = (note: number) => g.of("status").filter(m => m.note === note).map(m => m.text), of = (id: string): Place => ({ copy: id, on: [id], up: [0, 1, 0] }), settled = () => new Promise(done => setTimeout(done, 50));
  let asked = g.next("ask");
  g.note(1, rock, of("a"));
  await asked;
  asked = g.next("ask");
  g.note(2, rock, of("b"));
  await asked;
  // These are about the first copy too.
  g.note(3, rock, of("a"));
  g.note(4, rock);
  await settled();
  assert.deepEqual([g.heard.length, waits(2), waits(3), waits(4)], [2, ["Thinking…"], ["Waiting for the note before it…"], ["Waiting for the note before it…"]]);
  // Both are answered at once. One waits, so that the other can take back what it has put on early.
  g.answer(1, spot(1, 0, 0)); g.answer(2, spot(2, 0, 0));
  while (g.heard.length < 6) await settled();
  await settled();
  assert.deepEqual([waits(2).slice(1), waits(1)], [["Waiting for the other note…", "Thinking…"], ["Thinking…", "Thinking…"]]);
  assert.deepEqual(store.get(rock).history.map(v => v.steps.join()), ["move1", "move1,recolor1,move2", "move1,recolor1,move2,smooth1", "move1,recolor1,move2,smooth1,flatten1"]);
});

test("a second note that waits for a question's object holds up none on another copy", { timeout: 20000 }, async () => {
  const g = game({ ask: PLACE }, { plan: { add: [RED] } }), asked = g.next("ask"), of = (id: string): Place => ({ copy: id, on: [id], up: [0, 1, 0] });
  g.note(1, rock, of("a"));
  await asked;
  const over = g.noted();
  g.note(2, rock, of("a"));
  g.note(3, rock, of("b"));
  await over;
  assert.deepEqual(g.store.get(rock).steps.map(s => s.on), [["b"]]);
});

test("an edit that somebody makes while a question is open stands, and the note goes on from it", async () => {
  const g = game({ ask: PLACE }, { plan: { add: [{ op: "move", to: "spot1" }] } }), { store } = g, asked = g.next("ask"), over = g.noted();
  g.note(1);
  await asked;
  store.apply(rock, { add: [{ op: "flatten" }] }, {}, "cli");
  g.answer(1, spot(1, 0, 0));
  await over;
  assert.deepEqual(store.get(rock).steps.map(s => s.op), ["flatten", "move"]);
});

test("a game's messages delete no file but the tool's own", () => {
  const g = game(), mine = join(g.store.project, "notes-00000000");
  writeFileSync(mine, "");
  g.hear({ t: "hello", page: "/../../../notes-" as unknown as number });
  g.hear({ t: "read", count: 1 });
  assert.ok(existsSync(mine));
});

test("a line of the game's own log that looks like a message is only logged", { skip: process.platform === "win32" }, async () => {
  const out = mkdtempSync(join(tmpdir(), "edit-log-")), binary = join(out, "host");
  dirs.push(out);
  writeFileSync(binary, `#!/bin/sh\nfor line in 'physics ready' null '{"t":"ready","at":0}'; do echo "[log] @live $line" >&2; done\nexec sleep 20\n`);
  chmodSync(binary, 0o755);
  const session = new Session({ project: out, out, binary, runtime: "-", script: "-", name: "Test" });
  await session.start([]);
  session.stop();
  assert.deepEqual(session.log, ["[log] @live physics ready", "[log] @live null"]);
});

test("a mesh that the game builds in code gets its file with the first edit that stays", async () => {
  const g = game({ early: { add: [RED] }, ask: PLACE }, new Error("No answer."), { plan: { add: [RED] } }), key = "code:crag-1", glb = readFileSync(join(g.store.project, rock));
  const saved = () => new Store(g.store.project).hasSource(key);
  g.hear({ t: "made", key, name: "crag", glb: glb.toString("base64") });
  assert.equal(saved(), false, "a click");
  const asked = g.next("ask"), failed = g.noted();
  g.note(1, key);
  await asked;
  assert.equal(saved(), false, "a question, after operations that were put on early");
  g.answer(1, spot(1, 0, 0));
  assert.equal((await failed).error, "No answer.");
  assert.equal(saved(), false, "a note that fails");
  const over = g.noted();
  g.note(2, key);
  await over;
  assert.ok(glb.equals(new Store(g.store.project).source(key).bytes));
});
