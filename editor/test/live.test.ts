// The live editor in a real running game, without a window. Needs the native desktop host: build it once as
// editor/README.md says, or name it in THREERT_HYBRID_HOST. Without one these tests are skipped.
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { inflateSync } from "node:zlib";
import { test, before, after, afterEach } from "node:test";
import { buildLive, type LiveBuild } from "../tool/build.ts";
import { LimitError, Recorded } from "../tool/claude.ts";
import { noteWriter } from "../tool/llm.ts";
import { loadModel } from "../asset/model.ts";
import { Session, type NoteWriter, type Timing } from "../tool/play.ts";
import { Preview } from "../tool/preview.ts";
import { PLANNED, type Plan } from "../asset/plan.ts";
import { checks, dressed, elsewhere, roofed } from "./samples.ts";
import type { TestRun } from "../game/messages.ts";

const repo = resolve(import.meta.dirname, "../..");
const host = process.env.THREERT_HYBRID_HOST ?? join(repo, "out/host/threert-hybrid");
const skip = existsSync(host) ? false : "no native host";
let dir: string, yard: LiveBuild;

before(async () => {
  if (skip) return;
  dir = mkdtempSync(join(tmpdir(), "live-edit-"));
  yard = await copyOf("yard", "editor/sample/rock-yard");
});
const running = new Set<Session>();
afterEach(async () => { for (const s of running) { s.stop(); await s.exit; } running.clear(); });
after(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

/** The sample in a folder of its own, so a test's edits stay out of the repository. */
async function copyOf(name: string, from: string, entry?: string, assets?: string) {
  const project = join(dir, name);
  cpSync(join(repo, from), project, { recursive: true, filter: f => !/[\\/](\.threert|edits)([\\/]|$)/.test(f) });
  symlinkSync(join(repo, "node_modules"), join(project, "node_modules"));
  if (assets) cpSync(join(repo, assets), join(project, "assets"), { recursive: true });
  return buildLive({ project, out: join(dir, name + "-out"), binary: host, entry, ...(assets ? { assets: "assets" } : {}) });
}

/** Plans written by hand stand in for the LLM. */
const hand = (plans: Record<string, Plan>): NoteWriter => ({
  async plan({ note }, on) {
    on?.("described");
    const plan = plans[note];
    if (!plan) throw new Error("The model did not answer. Try again.");
    return { plan, check() {}, repaired: false, ms: {} };
  },
  close() {},
});

async function play(build: LiveBuild, plans: Record<string, Plan> | NoteWriter = {}, run?: TestRun, keep = false) {
  if (!keep) rmSync(join(build.project, "edits"), { recursive: true, force: true });
  const s = new Session(build, typeof plans.plan === "function" ? plans as NoteWriter : hand(plans as Record<string, Plan>));
  running.add(s);
  await s.start(["--frames", "1000000", "--timeout", "110", "--size", "480x300"], { test: run });
  return s;
}
const until = async (s: Session, ready: () => Promise<boolean>, what: string) => {
  for (const end = Date.now() + 45000; Date.now() < end; await new Promise(r => setTimeout(r, 25))) if (await ready()) return;
  throw new Error(`Never happened: ${what}\n${s.log.filter(l => !/rasterReason/.test(l)).slice(-8).join("\n")}`);
};
/** `plain`: the game's scenes go into textures, which the renderer draws without its ray tracing and has nothing to say about. */
const drawn = (s: Session, plain = false) => until(s, async () => { const st = await s.do("stats"); return plain ? !st && (await s.do("clock")).frames > 20 : !!st?.active && !st.rasterReason && !st.pendingPrograms; }, "a finished frame");
/** Writes a note as a player would and waits until its edit is on screen. */
async function note(s: Session, text: string, all = false) {
  const refused: { note: number; error?: string }[] = [], hear = (n: { note: number; error?: string }) => refused.push(n);
  s.on("noted", hear);
  let seen: { note?: number } | undefined;
  const shown = s.next("shown", m => { seen = m; return true; });
  shown.catch(() => {});
  const id = await s.do("note", { text, all });
  await until(s, async () => !!seen || refused.some(n => n.note === id && n.error), "an answer to the note");
  s.off("noted", hear);
  const no = refused.find(n => n.note === id)?.error;
  if (no) throw new Error(no);
  return shown;
}
async function pick(s: Session, object: string, lift = 0, copy?: string) {
  const p = await s.do("pick", { object, lift });
  if (copy) assert.equal(p.copy, copy, `the click on ${object} hit ${p.copy ?? p.error}`);
  return p;
}
const end = async (s: Session) => { await s.do("exit"); assert.equal(await s.exit, 0); };
type Scene = { key: string; copies: { id: string; meshes: Record<string, unknown>[] }[] }[];
/** The surfaces of a copy without names that differ from run to run. */
const look = (scene: Scene, id: string) => scene.flatMap(a => a.copies).find(c => c.id === id)!.meshes.map(({ uuid, geometry, material, ...rest }) => (void uuid, void geometry, void material, rest));

const FLAT: Plan = { add: [{ op: "flatten", where: "top", amount: 1, depth: 0.45 }] };
const MOSS: Plan = { add: [{ op: "cover", with: "moss", where: "top", amount: 0.8 }] };
const TALL: Plan = { add: [{ op: "scale", height: 1.5 }, { op: "recolor", color: "#3050d0" }] };

// ---------------------------------------------------------------------------------------------- exact resume

const steps = 300;
const script = [
  { frame: 20, act: "key", code: "KeyD", down: true }, { frame: 70, act: "key", code: "Space", key: " ", down: true }, { frame: 80, act: "key", code: "Space", key: " ", down: false },
  { frame: 170, act: "key", code: "KeyD", down: false }, { frame: 180, act: "key", code: "KeyW", down: true }, { frame: 260, act: "key", code: "KeyW", down: false },
];
const fixed = (more: TestRun["script"] = []): TestRun => ({ step: 1000 / 60, seed: 11, trace: steps, script: [...script, ...more] });
async function traced(s: Session) {
  await until(s, async () => s.trace.length >= steps, "the whole trace");
  await end(s);
  return s.trace as { frame: number; clock: unknown; game: { bodies: { at: { x: number; y: number } }[]; jumps: number; seconds: number } }[];
}
function same(a: unknown[], b: unknown[], what: string) {
  for (let i = 0; i < steps; i++) assert.deepEqual(b[i], a[i], `${what}: step ${i + 1} differs`);
}

test("a pause with an edit leaves the game's course exactly as it was", { skip, timeout: 110000 }, async () => {
  const [one, two] = await Promise.all([play(yard, {}, fixed()).then(traced), other(fixed()).then(traced)]);
  assert.ok(one[steps - 1].game.jumps >= 1 && one[steps - 1].game.seconds >= 4, "the run has a jump and timers in it");
  assert.ok(one[steps - 1].game.bodies[0].at.x > one[0].game.bodies[0].at.x + 1, "the player walked");
  same(one, two, "two runs without a pause");

  // In the air, with a movement key held.
  const s = await play(yard, { moss: MOSS, blue: TALL }, fixed([{ frame: 90, act: "pause" }]));
  await until(s, async () => (await s.do("clock")).paused, "the pause");
  const at = await s.do("clock"), was = await s.do("scene");
  assert.equal(at.frames, 90);
  await pick(s, "rock-b", 0.35, "rock#2");
  await note(s, "moss");
  await pick(s, "sprout", 0.3, "sprout#1");
  await note(s, "blue");
  const now = await s.do("scene");
  assert.notDeepEqual(look(now, "rock#2"), look(was, "rock#2"));
  assert.notDeepEqual(look(now, "sprout#1"), look(was, "sprout#1"));
  await new Promise(r => setTimeout(r, 400));
  assert.deepEqual((await s.do("clock")).timers, at.timers);
  await s.do("resume");
  same(one, await traced(s), "a run with a pause and two edits");
});

test("looking around leaves no trace, and an edit made from behind stays", { skip, timeout: 110000 }, async () => {
  const [plain, s] = await Promise.all([play(yard, {}, fixed()).then(traced), other(fixed([{ frame: 90, act: "pause" }]), { moss: MOSS })]);
  await until(s, async () => (await s.do("clock")).paused, "the pause");
  const from = await s.do("camera");
  const front = await pick(s, "rock-b", 0.35, "rock#2"), before = (await shoot(s)).px;
  // With the mouse, half around what is in the middle of the window.
  const drag = async (dx: number, dy: number) => { for (const [type, x, y, buttons] of [["pointerdown", 150, 150, 1], ["pointermove", 150 + dx / 2, 150 + dy / 2, 1], ["pointermove", 150 + dx, 150 + dy, 1], ["pointerup", 150 + dx, 150 + dy, 0]]) await s.do("pointer", { type, x, y, buttons }); };
  await drag(120, 10);
  const there = await s.do("camera");
  assert.ok(there.free && Math.hypot(...there.at.map((v: number, i: number) => v - from.at[i])) > 1, "the camera has moved");
  await s.do("look", { object: "rock-b", side: 0, rise: 0 });
  const { place } = front, now = await s.do("camera"), turn = (Math.atan2(from.ahead[0], from.ahead[2]) - Math.atan2(now.ahead[0], now.ahead[2])) * 180 / Math.PI;
  await s.do("look", { object: "rock-b", side: 180 - turn, near: 0.6 });
  const back = await pick(s, "rock-b", 0.2, "rock#2");
  assert.ok(back.place.away.reduce((n: number, v: number, i: number) => n + v * place.away[i], 0) < -0.9, `it is seen from behind now: ${JSON.stringify([from, there, now, await s.do("camera"), place.away, back.place.away])}`);
  await note(s, "moss");
  const { px } = await shoot(s);
  assert.ok(px.filter((v, i) => Math.abs(v - before[i]) > 12).length > 0.2 * px.length, "the picture is another");
  await s.do("home");
  assert.deepEqual(await s.do("camera"), from);
  await s.do("look", { object: "rock-b", side: 40, rise: 30 });
  await s.do("resume");
  same(plain, await traced(s), "a run with a look around");
  assert.equal(s.store.get(back.key).steps.length, 1);
});

/** A second game at the same time needs its own message files. */
let twin: Promise<LiveBuild> | undefined;
async function other(run?: TestRun, plans: Record<string, Plan> | NoteWriter = {}) { return play(await (twin ??= copyOf("twin", "editor/sample/rock-yard")), plans, run); }

test("a key let go during the pause counts as let go", { skip, timeout: 110000 }, async () => {
  const early = script.filter(a => !(a.code === "KeyD" && !a.down));
  const run = (more: TestRun["script"]): TestRun => ({ ...fixed(), script: [...early, ...more!] });
  const [plain, paused] = await Promise.all([
    play(yard, {}, run([{ frame: 120, act: "key", code: "KeyD", down: false }])).then(traced),
    other(run([{ frame: 120, act: "pause", hold: 30, during: [{ act: "key", code: "KeyQ", down: true }, { act: "key", code: "KeyD", down: false }, { act: "key", code: "KeyQ", down: false }] }])).then(traced),
  ]);
  same(plain, paused, "let go during the pause");
});

test("while paused the game hears nothing, and a locked pointer is free", { skip, timeout: 110000 }, async () => {
  const s = await play(yard);
  await drawn(s);
  await s.do("listen");
  // The host lets a game lock the pointer for one second after a key, and a busy computer can take longer than that.
  let locked = false, keys = 0;
  while (!locked && keys++ < 10) {
    await s.do("key", { code: "KeyQ", down: true });
    locked = await s.do("lock").then(() => true, (e: Error) => { if (!/requires user input/.test(e.message)) throw e; return false; });
    await s.do("key", { code: "KeyQ", down: false });
  }
  await until(s, async () => (await s.do("heard")).keyup === keys, "a key that reaches the running game");
  assert.ok((await s.do("heard")).locked, "the pointer is locked");
  await s.do("pause");
  const before = await s.do("heard"), game = await s.do("game");
  assert.equal(before.locked, false);
  // A movement key that stays down until after the resume, a jump, and a click into the game.
  await s.do("key", { code: "KeyA", down: true });
  for (const down of [true, false]) await s.do("key", { code: "Space", key: " ", down });
  for (const [type, buttons] of [["pointermove", 0], ["pointerdown", 1], ["pointerup", 0]]) await s.do("pointer", { type, x: 200, y: 150, buttons });
  await new Promise(r => setTimeout(r, 200));
  assert.deepEqual(await s.do("heard"), before);
  assert.deepEqual(await s.do("game"), game);
  await s.do("resume");
  assert.deepEqual(await s.do("heard"), { ...before, locked: true }, "nothing is caught up on, and the pointer is locked again");
  await end(s);
});

test("the game and the command line build the same mesh", { skip, timeout: 110000 }, async () => {
  const { fingerprint } = await import("../game/" + "track.ts") as { fingerprint(b: Uint8Array): string }, print = (a: Float32Array) => fingerprint(new Uint8Array(a.buffer, a.byteOffset, a.byteLength));
  const some: Record<string, object> = { scale: { size: 1.3, height: 1.2 }, recolor: { color: "#aa3311" }, shade: { lightness: -0.3 }, push: { where: "top" }, glow: { strength: 3 } };
  const ops = PLANNED, step = (op: string) => ({ op, ...some[op] }), plans = Object.fromEntries([...ops, "all"].map(op => [op, { add: op === "all" ? ops.map(step) : [step(op)] }]));
  const s = await play(yard, plans);
  await drawn(s);
  await s.do("pause");
  for (const [object, copy] of [["sprout", "sprout#1"], ["lantern", "lantern#1"]]) {
    const { key } = await pick(s, object, 0.2, copy);
    for (const op of [...ops, "all"]) {
      await note(s, op);
      const shown = (await s.do("scene") as Scene).find(a => a.key === key)!.copies[0].meshes as { part: string; position: string; normal: string; color: string }[];
      const file = loadModel(new Uint8Array(readFileSync(s.store.export(key, join(dir, "same"))[0].path)));
      for (const m of shown) {
        const p = file.parts.find(p => p.id === m.part)!;
        assert.deepEqual([m.position, m.normal, p.color ? m.color : ""], [print(p.position), print(p.normal), p.color ? print(p.color) : ""], `${op} on ${p.name}`);
      }
      const back = s.next("shown");
      await s.do("undo");
      await back;
    }
  }
  await end(s);
});

test("notes written without waiting apply in order, and another object's note does not wait", { skip, timeout: 110000 }, async () => {
  const { plan } = hand({ moss: MOSS, less: { change: [{ step: "cover1", amount: 0.3 }] }, red: { add: [{ op: "recolor", color: "#c02020" }] } }), over: string[] = [];
  const s = await play(yard, { close() {}, async plan(ask, on) {
    if (ask.note === "less") assert.equal(ask.store.get(ask.key).steps.length, 1, "the model hears of the moss");
    // The answer for the rock takes until the one for the lantern is there.
    for (let i = 0; ask.note === "moss" && !over.length && i < 200; i++) await new Promise(r => setTimeout(r, 50));
    return plan(ask, on);
  } });
  await drawn(s);
  await s.do("pause");
  s.on("noted", (n: { note: number; error?: string }) => over.push(n.error ?? String(n.note)));
  const { key } = await pick(s, "rock-a", 0.2, "rock#1");
  for (const text of ["moss", "less"]) await s.do("note", { text });
  await pick(s, "lantern", 0.2, "lantern#1");
  await s.do("note", { text: "red" });
  await until(s, async () => over.length === 3, "all three answers");
  assert.deepEqual(over, ["3", "1", "2"]);
  assert.deepEqual([s.store.get(key).version, s.store.get(key).steps.map(x => x.values.amount)], [2, [0.3]]);
  await until(s, async () => (await s.do("rows")).every((r: { busy?: boolean }) => !r.busy), "all three on screen");
  await end(s);
});

test("a pause in the middle of a compile, and a compile in the middle of a pause", { skip, timeout: 110000 }, async () => {
  const glow: Plan = { add: [{ op: "glow", color: "#40ff80", strength: 6 }, { op: "finish", shine: 0.9, metal: 1 }] };
  // The game compiles the trophy's shader ahead of time, over several frames, and then shows it. The system keeps
  // compiled shaders, so every run needs one that is new.
  const win = () => ({ frame: 100, act: "call", name: "win", args: [20 + Math.random() * 10] }), keep = { act: "keep" }, course = (t: Awaited<ReturnType<typeof traced>>) => t.map(({ game, ...rest }) => ({ ...rest, game: { ...game, prize: undefined } }));
  const plain = play(yard, {}, fixed([win()])).then(traced);
  plain.catch(() => {});
  const s = await other(fixed([win(), { frame: 101, ...keep }, { frame: 101, act: "pause" }]), { glow });
  await until(s, async () => (await s.do("clock")).paused, "the pause");
  const at = await s.do("clock");
  assert.equal(at.frames, 101);
  assert.equal((await s.do("kept"))[0].prize, undefined, "the trophy's shader was still compiling at the pause");
  await until(s, async () => (await s.do("game")).prize !== undefined, "the compile that ran on during the pause");
  // One crate of three gets a material of its own. Its shape stays, or the crates would settle differently.
  await pick(s, "crate-c", 0.2, "crate#3");
  const seen = await note(s, "glow");
  const { rasterReason, pendingPrograms, pendingMeshes } = seen.stats as Record<string, unknown>;
  assert.ok(!rasterReason && !pendingPrograms && !pendingMeshes, "the edit counts as shown only once its shaders are ready");
  const clock = await s.do("clock");
  assert.deepEqual([clock.frames, clock.now], [101, at.now], "the compile ran on, the game did not");
  await s.do("resume");
  const one = course(await plain);
  same(one, course(await traced(s)), "a run paused during a compile");

  // A pause that is over before the compile is.
  const brief = await other(fixed([win(), { frame: 101, act: "pause", hold: 2, during: [keep] }]));
  await until(brief, async () => (await brief.do("clock")).frames > 101, "the end of the pause");
  const [inside] = await brief.do("kept");
  assert.ok(inside.paused && inside.prize === undefined, "the trophy's shader was still compiling at the pause");
  // How many frames that takes is up to the machine.
  await until(brief, async () => (await brief.do("game")).prize > 0, "the trophy, whose compile outlasted the pause");
  same(one, course(await traced(brief)), "a run with a pause shorter than the compile");
});

test("only this one, or all copies; undo and restart bring back exactly what was there", { skip, timeout: 110000 }, async () => {
  let s = await play(yard, { flat: FLAT, moss: { add: [...MOSS.add!, { op: "glow", color: "#40ff80", strength: 3 }] }, less: { change: [{ step: "cover1", amount: 0.3 }] } });
  await drawn(s);
  await s.do("pause");
  const first = await s.do("scene") as Scene;
  await pick(s, "rock-b", 0.35, "rock#2");
  await note(s, "flat");
  const one = await s.do("scene") as Scene;
  assert.deepEqual(look(one, "rock#1"), look(first, "rock#1"), "the other rock is as it was");
  assert.notDeepEqual(look(one, "rock#2"), look(first, "rock#2"));
  await pick(s, "rock-a", 0.2, "rock#1");
  await note(s, "moss", true);
  const both = await s.do("scene") as Scene;
  assert.notDeepEqual(look(both, "rock#1"), look(one, "rock#1"));
  assert.notDeepEqual(look(both, "rock#2"), look(one, "rock#2"));
  assert.notDeepEqual(look(both, "rock#1"), look(both, "rock#2"));
  // One copy goes its own way after an edit of all.
  await note(s, "less");
  const split = await s.do("scene") as Scene;
  assert.notDeepEqual(look(split, "rock#1"), look(both, "rock#1"));
  assert.deepEqual(look(split, "rock#2"), look(both, "rock#2"));

  // Nothing else in the yard has changed.
  for (const id of ["crate#1", "lantern#1", "mushroom#1", "mushroom#2", "sprout#1"]) assert.deepEqual(look(split, id), look(first, id), id);
  const back = async (act: string) => { const shown = s.next("shown"); await s.do(act); await shown; return await s.do("scene") as Scene; };
  const all = (x: Scene) => ["rock#1", "rock#2"].map(id => look(x, id));
  assert.deepEqual(all(await back("undo")), all(both));
  assert.deepEqual(all(await back("undo")), all(one));
  assert.deepEqual(all(await back("undo")), all(first));
  assert.deepEqual(all(await back("redo")), all(one));
  assert.deepEqual(all(await back("redo")), all(both));
  await end(s);

  s = await play(yard, {}, undefined, true);
  await drawn(s);
  assert.deepEqual(all(await s.do("scene") as Scene), all(both), "the edits are back on the right copies");
  await end(s);
});

test("put it over there: the player gets the game back, goes there and clicks, and it is one edit", { skip, timeout: 110000 }, async () => {
  const there = { ask: { for: "place", say: "Click the spot where it should stand." } }, put = { add: [{ op: "move", to: "spot1" }], sliders: [{ step: "1", param: "right", label: "Sideways" }] };
  let s = await play(yard, noteWriter({ use: new Recorded({ "put it over there": [there], "put it over there +1": [put], "next to that one": [{ ask: { for: "object", say: "Click it." } }], "next to that one +1": [{ add: [{ op: "move", to: "object1 right" }] }] }) }));
  interface Stands { own: number[]; world: number[]; low: number[]; high: number[] }
  const stands = (object: string) => s.do<Stands>("stands", { object }), foot = ({ low, high }: Stands) => [(low[0] + high[0]) / 2, low[1], (low[2] + high[2]) / 2];
  const near = (a: number[], b: number[], by: number, what: string) => assert.ok(a.every((v, i) => Math.abs(v - b[i]) <= by), `${what}: ${a.map(v => v.toFixed(3))} is not ${b}`);
  const asking = () => until(s, async () => !!(await s.do("asking")).ask, "the question"), frames = async (n: number) => { const from = (await s.do("clock")).frames; await until(s, async () => (await s.do("clock")).frames >= from + n, `${n} more pictures`); };
  const say = async (text: string) => { await s.do("note", { text, all: false }); await asking(); };
  const key = async (code: string, key: string) => { for (const down of [true, false]) await s.do("key", { code, key, down }); };
  /** Pressed at the first place, dragged over the others and let go at the last one. */
  const mouse = async (...way: number[][]) => {
    const send = (type: string, [x, y]: number[], buttons: number) => s.do("pointer", { type, x, y, buttons });
    await send("pointermove", way[0], 0); await send("pointerdown", way[0], 1);
    for (const at of way.slice(1)) await send("pointermove", at, 1);
    await send("pointerup", way.at(-1)!, 0);
  };
  // A click that comes right after a question was meant for something else.
  const soon = () => new Promise(r => setTimeout(r, 600));
  await drawn(s);
  await frames(60);
  await s.do("pause");

  // The top one of three crates, a body of the physics library. The player plays on before they answer.
  await pick(s, "crate-c", 0.2, "crate#3");
  const crate = await stands("crate-c"), others = [await stands("crate-a"), await stands("rock-a")];
  await say("put it over there");
  assert.match((await s.do("panel")).text, /Click the spot where it should stand\..*Never mind/);
  assert.deepEqual(await stands("crate-c"), crate, "nothing has moved yet");
  // All of it with the mouse and the keys. A drag looks around and is no answer.
  await mouse([240, 170], [262, 170], [290, 176]);
  assert.equal((await s.do("camera")).free, true);
  assert.ok((await s.do("asking")).ask, "a drag is no answer");
  await key("Backquote", "`");
  await frames(30);
  assert.equal((await s.do("camera")).free, false);
  assert.match((await s.do("panel")).text, /Answer: Click the spot/);
  await key("Backquote", "`");
  await until(s, async () => (await s.do("clock")).paused, "the pause");
  assert.match((await s.do("point", { x: 0.5, y: 0.02 })).error ?? "", /nothing here/i);
  assert.ok((await s.do("asking")).ask, "a click on the sky is no answer");
  await soon();
  const { x: left, y: top } = await s.do("where", { at: [-4.3, 0, 3.7] }), moved = s.next("shown");
  await mouse([left, top]);
  await moved;
  let now = await stands("crate-c");
  near(foot(now), [-4.3, 0, 3.7], 0.03, "the crate");
  assert.deepEqual([await stands("crate-a"), await stands("rock-a")], others, "the others are where they were");
  await pick(s, "crate-c", 0, "crate#3");
  assert.match((await s.do("panel")).text, /Sideways.*Further away/);
  assert.equal(s.store.get("assets/crate.glb").history.length, 1, "however many rounds, one version");
  await s.do("resume");
  await frames(90);
  now = await stands("crate-c");
  near(foot(now), [-4.3, 0, 3.7], 0.05, "the crate, played on");
  near(Object.values((await s.do("game")).bodies[3].at), [-4.3, (now.low[1] + now.high[1]) / 2, 3.7], 0.05, "its body");

  // The lantern stands still: its surface is a collider of its own, and the player can stand on it at the new place.
  await s.do("pause");
  await pick(s, "lantern", 0, "lantern#1");
  const lantern = await stands("lantern"), turn = lantern.own.slice(3);
  await say("next to that one");
  assert.match((await s.do("point", { object: "lantern" })).error ?? "", /the object itself/);
  const shown = s.next("shown");
  assert.equal((await s.do("point", { object: "mushroom-b" })).object.name, "mushroom");
  await shown;
  now = await stands("lantern");
  const { high } = await stands("mushroom-b"), way = now.own.map((v, i) => v - lantern.own[i]);
  assert.ok(now.low[0] > high[0] - 0.02 && now.low[0] < high[0] + 0.2, `right beside it: from ${now.low[0]}, the mushroom ends at ${high[0]}`);
  assert.deepEqual(now.own.slice(3), turn);
  const [x, , z] = foot(now);
  await s.do("call", { name: "teleport", args: [x, 6, z] });
  await s.do("resume");
  await frames(100);
  const { at } = (await s.do("game")).bodies[0];
  assert.ok(at.y > now.high[1] - 0.2, `the player stands on it, at ${at.y}, and not where it was`);
  await s.do("call", { name: "teleport", args: [foot(lantern)[0], 6, foot(lantern)[2]] });
  await frames(100);
  assert.ok((await s.do("game")).bodies[0].at.y < 0.7, "nothing is left at the old place");

  // Undo is exact, and a note that is given up leaves nothing.
  await s.do("call", { name: "teleport", args: [3, 1, 5] });
  await frames(90);
  await s.do("pause");
  await pick(s, "lantern", 0, "lantern#1");
  const back = s.next("shown");
  await s.do("undo");
  await back;
  assert.deepEqual((await stands("lantern")).own, lantern.own);
  const again = s.next("shown");
  await s.do("redo");
  await again;
  await say("put it over there");
  await key("Escape", "Escape");
  await until(s, async () => { const rows = await s.do("rows"); return !rows.at(-1).busy && /Given up/.test(rows.at(-1).status); }, "the end of the note");
  assert.equal(s.store.get("assets/lantern.glb").version, 1);
  await end(s);

  // The next start puts both there again, for the physics too.
  s = await play(yard, {}, undefined, true);
  await drawn(s);
  now = await stands("lantern");
  near(now.own.map((v, i) => v - lantern.own[i]), way, 1e-3, "the lantern after a restart");
  await s.do("call", { name: "teleport", args: [x, 6, z] });
  await frames(100);
  assert.ok((await s.do("game")).bodies[0].at.y > now.high[1] - 0.2, "its collider after a restart");
  near(foot(await stands("crate-c")), [-4.3, 0, 3.7], 0.1, "the crate after a restart");
  await end(s);
});

test("a preview is drawn without hardware ray tracing too", { skip, timeout: 60000 }, async () => {
  const p = new Preview(host, join(dir, "preview")), png = join(dir, "preview.png");
  process.env.THREERT_HWRT = "0";
  try { await p.start("320x240"); } finally { delete process.env.THREERT_HWRT; }
  running.add((p as unknown as { session: Session }).session);
  await p.shoot(readFileSync(join(repo, "editor/sample/rock-yard/assets/rock.glb")), png);
  assert.ok(existsSync(png));
});

test("a game whose site starts in a folder of its project finds its files, and its edits come back", { skip, timeout: 110000 }, async () => {
  const project = join(dir, "inner"), site = join(project, "site"), sample = join(repo, "editor/sample/rock-yard");
  for (const d of ["src", "assets"]) cpSync(join(sample, d), join(site, d), { recursive: true });
  symlinkSync(join(repo, "node_modules"), join(project, "node_modules"));
  writeFileSync(join(project, "threert.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(sample, "threert.json"), "utf8")), root: "site", entry: "site/src/main.ts", assets: "site/assets" }));
  const build = await buildLive({ project, out: join(dir, "inner-out"), binary: host });
  let s = await play(build, { flat: FLAT });
  await drawn(s);
  await s.do("pause");
  const first = await s.do("scene") as Scene, p = await pick(s, "rock-b", 0.35, "rock#2");
  assert.equal(p.key, "site/assets/rock.glb", "an asset is named from the project");
  await note(s, "flat");
  const edited = await s.do("scene") as Scene;
  assert.notDeepEqual(look(edited, "rock#2"), look(first, "rock#2"));
  await end(s);

  s = await play(build, {}, undefined, true);
  await drawn(s);
  const again = await s.do("scene") as Scene;
  for (const id of ["rock#1", "rock#2"]) assert.deepEqual(look(again, id), look(edited, id), id);
  await end(s);
});

test("the player lands on the new surface", { skip, timeout: 110000 }, async () => {
  const s = await play(yard, { flat: FLAT, tall: TALL, lid: { add: [{ op: "scale", part: "Lid", height: 6 }] } }, { step: 1000 / 60, seed: 3 });
  const feet = async (x: number, z: number, object: string) => {
    await s.do("call", { name: "teleport", args: [x, 6, z] });
    if ((await s.do("clock")).paused) await s.do("resume");
    let last = 9, still = 0;
    await until(s, async () => { const { y } = (await s.do("game")).bodies[0].at; still = Math.abs(y - last) < 1e-4 ? still + 1 : 0; last = y; return still > 4 && y < 5; }, "standing still");
    return { feet: last - 0.53, surface: await s.do("below", { object, x: (await s.do("game")).bodies[0].at.x, z: (await s.do("game")).bodies[0].at.z }) as number };
  };
  await drawn(s);
  let before = await feet(-2.4, -0.6, "rock-a");
  assert.ok(Math.abs(before.feet - before.surface) < 0.06, `stands at ${before.feet} on ${before.surface}`);
  for (const [text, object, copy] of [["flat", "rock-a", "rock#1"], ["tall", "rock-a", "rock#1"]] as const) {
    await s.do("call", { name: "teleport", args: [-6, 0.6, 4] });
    await new Promise(r => setTimeout(r, 1500));
    await s.do("pause");
    await pick(s, object, 0.2, copy);
    await note(s, text);
    const now = await feet(-2.4, -0.6, object);
    assert.ok(Math.abs(now.surface - before.surface) > 0.15, `${text}: the surface moved, from ${before.surface} to ${now.surface}`);
    assert.ok(Math.abs(now.feet - now.surface) < 0.06, `${text}: stands at ${now.feet} on ${now.surface}`);
    before = now;
  }
  await end(s);
});

test("a crate's box collider grows with it, and the body keeps its place and speed", { skip, timeout: 110000 }, async () => {
  const s = await play(yard, { tall: { add: [{ op: "scale", height: 1.4 }] } }, { step: 1000 / 60, seed: 3, script: [{ frame: 60, act: "pause" }] });
  await until(s, async () => (await s.do("clock")).paused, "the pause");
  const was = await s.do("game");
  const p = await pick(s, "crate-c", 0.2, "crate#3");
  assert.equal(p.clicked.copies, 3);
  await note(s, "tall");
  assert.deepEqual(await s.do("game"), was, "an edit moves nothing");
  await s.do("call", { name: "teleport", args: [1.5, 6, 1.65] });
  await s.do("resume");
  await new Promise(r => setTimeout(r, 2500));
  const { bodies } = await s.do("game"), top = await s.do("below", { object: "crate-c", x: bodies[0].at.x, z: bodies[0].at.z });
  assert.ok(Math.abs(bodies[0].at.y - 0.53 - top) < 0.08, `stands at ${bodies[0].at.y - 0.53} on ${top}`);
  await end(s);
});

test("a skinned object edited mid-clip keeps its pose and the clip's time", { skip, timeout: 110000 }, async () => {
  const s = await play(yard, { blue: TALL }, { step: 1000 / 60, seed: 5, script: [{ frame: 50, act: "pause" }] });
  await until(s, async () => (await s.do("clock")).paused, "the pause");
  const was = await s.do("game");
  assert.ok(was.clip > 0.5 && was.bones.some((b: number[]) => Math.abs(b[2]) > 0.02), "the clip is under way");
  const { clicked } = await pick(s, "sprout", 0.3, "sprout#1");
  await note(s, "blue");
  const now = await s.do("game"), taller = (await pick(s, "sprout", 0.3, "sprout#1")).clicked.size[1] / clicked.size[1];
  assert.deepEqual([now.clip, now.bones], [was.clip, was.bones]);
  assert.ok(Math.abs(taller - 1.5) < 0.02, `in this pose it is ${taller} times as tall`);
  await s.do("resume");
  await new Promise(r => setTimeout(r, 300));
  assert.ok((await s.do("game")).clip > was.clip);
  await end(s);
});

// ---------------------------------------------------------------------------------------------- other ways in, and out

test("an edit made outside shows in the paused game; a mesh built in code can be edited and comes back", { skip, timeout: 110000 }, async () => {
  let s = await play(yard, { red: { add: [{ op: "recolor", color: "#c02020" }, { op: "scale", height: 1.8 }] } });
  await drawn(s);
  await s.do("pause");
  const was = await s.do("scene") as Scene, shown = s.next("shown");
  // What the command line does: write to the project's edits folder.
  new Session(yard).store.apply("assets/mushroom.glb", { add: [{ op: "cover", with: "snow", part: "Cap", where: "top" }] }, {}, "cli");
  await shown;
  assert.notDeepEqual(look(await s.do("scene"), "mushroom#2"), look(was, "mushroom#2"));

  const p = await s.do("pick", { at: [-1, 0.8, -7.4] });
  assert.match(p.key ?? p.error, /^code:Post-/, "a fence post, one of twelve alike");
  assert.equal(p.clicked.copies, 12);
  await note(s, "red");
  const now = await s.do("scene") as Scene, posts = now.find(a => a.key === p.key)!;
  assert.equal(new Set(posts.copies.map(c => c.meshes[0].position)).size, 2, "one post differs from the others");
  await end(s);
  s = await play(yard, {}, undefined, true);
  await drawn(s);
  const again = (await s.do("scene") as Scene).find(a => a.key === p.key)!;
  const strip = (c: Scene[0]["copies"][0]) => ({ id: c.id, ...c.meshes[0], uuid: 0, geometry: 0, material: 0 });
  assert.deepEqual(again.copies.map(strip), posts.copies.map(strip), "the same post is red after a restart");
  await end(s);
});

test("a GLB from another program shows in the paused game, goes back and forth, and is there after a restart", { skip, timeout: 110000 }, async () => {
  let s = await play(yard, { tall: TALL });
  await drawn(s);
  await s.do("pause");
  // The rock as it is now goes out as a file, gets a roof there and comes back, as with threert edit export and replace.
  const { key } = await pick(s, "rock-b", 0.35, "rock#2");
  await note(s, "tall");
  const store = new Session(yard).store, find = async (id: string) => (await s.do("scene") as Scene).flatMap(a => a.copies).find(c => c.id === id)!.meshes[0] as { vertices: number; position: string; index: string };
  const [was, others] = [await find("rock#2"), await find("rock#1")], [{ path }] = store.export(key, join(dir, "work")).filter(f => f.copies === "all" || f.copies.includes("rock#2"));
  const change = async (run: () => void) => { const shown = s.next("shown"); run(); await shown; return find("rock#2"); };
  const roof = (high: number) => elsewhere(new Uint8Array(readFileSync(path)), p => roofed(p, high)), before = (await shoot(s)).px;
  const one = await change(() => store.replace(key, roof(1.2), store.place(key, ["rock#2"])));
  assert.equal(one.vertices, was.vertices + 6);
  assert.deepEqual(await find("rock#1"), others, "only this one");
  assert.ok((await shoot(s)).px.some((v, i) => Math.abs(v - before[i]) > 12), "the picture is another");
  // With a hull or box of the physics library around the new shape, the game goes on and stops again.
  await s.do("resume");
  await new Promise(r => setTimeout(r, 300));
  await s.do("pause");
  const two = await change(() => store.replace(key, roof(0.5), store.place(key, ["rock#2"])));
  assert.notEqual(two.position, one.position);
  await pick(s, "rock-b", 0.35, "rock#2");
  assert.equal((await change(() => void s.do("undo"))).position, one.position);
  assert.equal((await change(() => void s.do("undo"))).position, was.position);
  assert.equal((await change(() => void s.do("redo"))).position, one.position);
  // A picture from there: the rock is red on one side and blue on the other.
  const picture = checks([230, 20, 20], [20, 20, 230], 16), tones = (px: Uint8Array | number[]) => { let red = 0, blue = 0; for (let i = 0; i < px.length; i += 3) { if (px[i] > 60 && px[i] > 2.5 * px[i + 2]) red++; if (px[i + 2] > 60 && px[i + 2] > 2.5 * px[i]) blue++; } return [red, blue]; };
  const [bare] = tones((await shoot(s)).px), dyed = async () => { const [red, blue] = tones((await shoot(s)).px); return red > bare + 300 && blue > 200; };
  await change(() => store.replace(key, dressed(elsewhere(new Uint8Array(readFileSync(path)), p => ({ ...roofed(p, 1.2), look: { ...p.look, color: [1, 1, 1] } })), { Rock: { color: picture } }), store.place(key, ["rock#2"])));
  await until(s, dyed, "a rock in red and blue");
  await end(s);
  s = await play(yard, {}, undefined, true);
  await drawn(s);
  assert.deepEqual([(await find("rock#2")).position, (await find("rock#2")).index], [one.position, one.index]);
  await until(s, dyed, "the same after a restart");
  await end(s);
});

test("a bad plan, a silent model or a broken edit leaves the paused game as it was, and says why", { skip, timeout: 110000 }, async () => {
  const s = await play(yard, {
    bad: { add: [{ op: "cover", with: "moss" }, { op: "flatten", amount: 7 }] }, unknown: { add: [{ op: "explode" }] },
    no: { cannot: "Making it chase you needs new game code. I can only change how objects look." },
  });
  await drawn(s);
  await s.do("pause");
  const was = await s.do("scene"), game = await s.do("game");
  await pick(s, "rock-a", 0.2, "rock#1");
  const row = async () => (await s.do("rows")).at(-1);
  await assert.rejects(note(s, "bad"), /flatten.*amount is 7.*0 to 1/s);
  await assert.rejects(note(s, "unknown"), /no operation "explode".*flatten, scale/s);
  await assert.rejects(note(s, "nobody answers this"), /did not answer/);
  await until(s, async () => (await row()).bad, "the message in the panel");
  assert.match((await row()).status, /did not answer/);
  const noted = new Promise(r => s.once("noted", r));
  await s.do("note", { text: "no" });
  await noted;
  await until(s, async () => /new game code/.test((await row()).status), "the refusal in the panel");
  // An edits file that somebody broke by hand.
  mkdirSync(join(yard.project, "edits"), { recursive: true });
  writeFileSync(join(yard.project, "edits", "assets-rock.json"), "{ not json");
  await new Promise(r => setTimeout(r, 500));
  assert.deepEqual(await s.do("scene"), was);
  assert.deepEqual(await s.do("game"), game);
  await end(s);
});

test("a model's answer: the edit shows before its sliders, and a refused, late or missing answer does no harm", { skip, timeout: 110000 }, async () => {
  const flat = { op: "flatten", where: "top", amount: 1, depth: 0.4 }, moss = { op: "cover", with: "moss", where: "top" }, slider = { step: "1", param: "depth", label: "How flat" };
  // The rest of an answer comes when the test sends it.
  let send = () => {}, rest = Promise.resolve();
  const hold = () => { rest = new Promise(r => { send = r; }); };
  const s = await play(yard, noteWriter({ use: new Recorded({
    "a flat top": [{ add: [flat], sliders: [slider] }],
    "moss": [{ add: [moss], cannot: "I can't make it grow.", sliders: [{ step: "1", param: "amount", label: "Moss" }] }],
    "wrong once": [{ add: [{ ...flat, depth: 7 }], sliders: [slider] }, { add: [flat], sliders: [slider] }],
    "wrong twice": [{ add: [{ ...flat, depth: 7 }], sliders: [slider] }, { add: [{ ...flat, part: "Roof" }] }],
    "used up": [new LimitError("The model's usage limit is reached: resets at 5")],
    "sing": [{ add: [], cannot: "I can't add sound." }],
  }, () => rest) }));
  await drawn(s);
  await s.do("pause");
  const { key } = await pick(s, "rock-a", 0.3, "rock#1"), was = look(await s.do("scene"), "rock#1"), at = await s.do("clock");
  const row = async () => { const rows = await s.do<{ status: string; bad?: boolean; busy?: boolean }[]>("rows"); return rows[rows.length - 1]; };
  const rock = async () => look(await s.do("scene"), "rock#1"), answered = () => new Promise<{ error?: string }>(r => s.once("noted", r));

  let over = answered(), time: Timing | undefined;
  s.once("timing", t => { time = t; });
  hold();
  await note(s, "a flat top");
  const flatter = await rock();
  assert.notDeepEqual(flatter, was);
  assert.deepEqual(s.store.get(key).sliders, [], "on screen while the sliders are still on their way");
  send();
  await over;
  assert.equal(s.store.get(key).sliders[0].label, "How flat");
  assert.ok(s.store.get(key).sliders.length >= 2);
  await until(s, async () => /How flat/.test((await s.do("panel")).text), "the slider in the panel");
  assert.deepEqual(await rock(), flatter);
  assert.equal(s.store.get(key).history.length, 1, "one note is one version");
  assert.ok(time!.frame < time!.answered);

  // Undone before the sliders came: it stays undone.
  over = answered();
  hold();
  await note(s, "moss");
  assert.match((await row()).status, /Added moss.*Not done: I can't make it grow/);
  await s.do("undo");
  await until(s, async () => JSON.stringify(await rock()) === JSON.stringify(flatter), "the undo");
  send();
  await over;
  await new Promise(r => setTimeout(r, 200));
  assert.deepEqual(await rock(), flatter);
  await s.do("undo");
  await until(s, async () => JSON.stringify(await rock()) === JSON.stringify(was), "the second undo");

  over = answered();
  await note(s, "wrong once");
  await over;
  assert.deepEqual(await rock(), flatter, "the repaired plan");
  for (const [text, says] of [["wrong twice", /does not work, even after a second try.*Roof/], ["used up", /usage limit/], ["sing", /Not done: I can't add sound/]] as const) {
    over = answered();
    await s.do("note", { text });
    await over;
    await until(s, async () => !(await row()).busy, "the end of " + text);
    assert.match((await row()).status, says);
    assert.ok((await row()).bad);
    assert.deepEqual(await rock(), flatter, text);
  }
  const now = await s.do("clock");
  assert.deepEqual([now.frames, now.now], [at.frames, at.now]);
  await end(s);
});

test("a game that was not written for this can be paused, picked and edited", { skip, timeout: 110000 }, async () => {
  const project = join(dir, "museum");
  mkdirSync(join(project, "src"), { recursive: true });
  mkdirSync(join(project, "assets"));
  cpSync(join(repo, "webgpu/sample/loader-test.ts"), join(project, "src/main.ts"));
  cpSync(join(repo, "showcase/museum/assets/horse_statue_01_1k.glb"), join(project, "assets/Horse sculpture.glb"));
  symlinkSync(join(repo, "node_modules"), join(project, "node_modules"));
  const s = await play(await buildLive({ project, out: join(dir, "museum-out"), binary: host, assets: "assets" }), { moss: MOSS, blue: TALL });
  await drawn(s);
  await s.do("pause");
  const was = await s.do("scene") as Scene, p = await s.do("pick", { x: 0.5, y: 0.5 });
  assert.equal(p.key, "assets/Horse sculpture.glb", p.error);
  const shown = await note(s, "moss");
  assert.equal(shown.stats && (shown.stats as { rasterReason: unknown }).rasterReason, null);
  await note(s, "blue");
  const now = await s.do("scene") as Scene;
  assert.notDeepEqual(look(now, p.copy), look(was, p.copy));
  await s.do("resume");
  await until(s, async () => (await s.do("clock")).frames > 5, "the game going on");
  await end(s);
});

// ---------------------------------------------------------------------------------------------- games built in other ways

/** What is on screen, from a picture file. Colours are 0 to 255. */
function picture(file: string) {
  const png = readFileSync(file), data: Buffer[] = [], width = png.readUInt32BE(16), height = png.readUInt32BE(20), size = png[25] === 6 ? 4 : 3;
  for (let at = 8; at < png.length; at += 12 + png.readUInt32BE(at)) if (png.toString("latin1", at + 4, at + 8) === "IDAT") data.push(png.subarray(at + 8, at + 8 + png.readUInt32BE(at)));
  const raw = inflateSync(Buffer.concat(data)), row = width * size, px = new Uint8Array(row * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < row; x++) {
    const a = x < size ? 0 : px[y * row + x - size], b = y ? px[(y - 1) * row + x] : 0, c = y && x >= size ? px[(y - 1) * row + x - size] : 0, p = a + b - c;
    const near = Math.abs(p - a) <= Math.abs(p - b) && Math.abs(p - a) <= Math.abs(p - c) ? a : Math.abs(p - b) <= Math.abs(p - c) ? b : c;
    px[y * row + x] = raw[y * (row + 1) + 1 + x] + [0, a, b, (a + b) >> 1, near][raw[y * (row + 1)]];
  }
  /** Where the points of a colour are, from (0, 0) at the top left to (1, 1), and how many. */
  const find = (is: (r: number, g: number, b: number) => boolean) => {
    let n = 0, x = 0, y = 0, top = 1;
    for (let i = 0; i < width * height; i++) if (is(px[i * size], px[i * size + 1], px[i * size + 2])) { n++; x += (i % width + 0.5) / width; y += (Math.floor(i / width) + 0.5) / height; top = Math.min(top, Math.floor(i / width) / height); }
    return { n: n / (width * height), x: x / n, y: y / n, top };
  };
  return { px, find };
}
async function shoot(s: Session) {
  const path = join(dir, `shot-${shots++}.png`);
  await s.do("shot", { path });
  let last = -1;
  await until(s, async () => { const n = existsSync(path) ? statSync(path).size : 0, whole = n > 0 && n === last; last = n; return whole; }, "a picture");
  return picture(path);
}
let shots = 0;
const BLUE: Plan = { add: [{ op: "recolor", color: "#1020ff" }, { op: "scale", height: 1.5 }] };
const isBlue = (r: number, g: number, b: number) => b > 90 && b > 2 * r && b > 2 * g, isRed = (r: number, g: number, b: number) => r > 90 && r > 2 * g && r > 2 * b, isYellow = (r: number, g: number, b: number) => r > 90 && g > 70 && b < g / 2;

for (const entry of ["plain", "pipeline", "texture"]) test(`a game that draws ${{ plain: "straight to the window", pipeline: "through post-processing", texture: "into a texture first" }[entry]}`, { skip, timeout: 110000 }, async () => {
  const build = await copyOf("odd-" + entry, "editor/sample/odd-game", `src/${entry}.ts`, "editor/sample/rock-yard/assets");
  let s = await play(build, { blue: BLUE, tall: { add: [{ op: "scale", height: 1.5 }] } });
  await drawn(s, entry === "texture");
  await s.do("pause");
  const before = await shoot(s), was = await s.do("scene") as Scene, gem = before.find(isRed);
  assert.equal(before.find(isBlue).n, 0);
  assert.ok(gem.n > 0.002 && gem.x > 0.55 && gem.y > 0.5, "the painted gem is at the lower right " + JSON.stringify(gem));

  // Clicked where the picture shows them.
  const p = await s.do("pick", { x: gem.x, y: gem.y });
  assert.match(p.key ?? p.error, /^code:gem-/);
  await note(s, "tall");
  const taller = await shoot(s);
  assert.ok(taller.find(isRed).top < gem.top - 0.02, "the gem has grown");
  assert.ok(taller.find(isRed).n > gem.n * 1.2 && taller.find(isYellow).n > before.find(isYellow).n * 1.2, "and kept its colours");
  const c = await s.do("pick", { x: gem.x, y: 1 - gem.y - 0.05 });
  assert.match(c.key ?? c.error, /^code:Model-/, "the crate above it, which has no file");
  await note(s, "blue");
  const box = (await shoot(s)).find(isBlue);
  assert.ok(box.n > 0.005 && box.x > 0.55 && box.y < 0.5, "the crate is blue " + JSON.stringify(box));
  const r = await s.do("pick", { object: "low rock" });
  assert.equal(r.key, "assets/rock.glb", r.error);
  await note(s, "blue");
  const all = await shoot(s), now = await s.do("scene") as Scene;
  assert.ok(all.find(isBlue).n > box.n * 1.3 && all.find(isBlue).x < box.x - 0.05, "the rock is blue too");

  // Undone, the picture is the old one.
  await s.do("undo");
  await until(s, async () => JSON.stringify(look(await s.do("scene"), r.copy)) === JSON.stringify(look(was, r.copy)), "the undone rock");
  assert.ok(Math.abs((await shoot(s)).find(isBlue).n - box.n) < box.n * 0.05, "only the crate is blue");
  await s.do("redo");
  await until(s, async () => JSON.stringify(look(await s.do("scene"), r.copy)) === JSON.stringify(look(now, r.copy)), "the edit again");

  if (entry === "plain") {
    // The game goes on, and lets everything flash white with a material they share. The shape stays, the colour returns.
    await s.do("resume");
    const blue = (await shoot(s)).find(isBlue).n;
    await s.do("call", { name: "flash", args: [true] });
    assert.ok((await shoot(s)).find(isBlue).n < blue * 0.8, "a white flash");
    assert.equal((look(await s.do("scene"), r.copy)[0] as { position: string }).position, (look(now, r.copy)[0] as { position: string }).position);
    await s.do("call", { name: "flash", args: [false] });
    assert.ok(Math.abs((await shoot(s)).find(isBlue).n - blue) < blue * 0.05, "blue again");
    // A new level with a new physics world: the next edit is not in the way, and reaches the new collider.
    await s.do("call", { name: "level" });
    const high = await s.do("call", { name: "reach" }) as number;
    await s.do("pause");
    await s.do("pick", { object: "low rock" });
    await note(s, "tall");
    assert.ok(Math.abs(await s.do("call", { name: "reach" }) as number / high - 1.5) < 0.05, "the collider has grown");
    await s.do("undo");
    await until(s, async () => JSON.stringify(look(await s.do("scene"), r.copy)) === JSON.stringify(look(now, r.copy)), "one edit less");
  }
  await end(s);

  // Everything is there after a restart.
  s = await play(build, {}, undefined, true);
  await drawn(s, entry === "texture");
  const again = await s.do("scene") as Scene, twice = (await shoot(s)).find(isBlue);
  for (const id of [p.copy, c.copy, r.copy]) assert.deepEqual(look(again, id), look(now, id), id);
  assert.ok(Math.abs(twice.n - all.find(isBlue).n) < twice.n * 0.05, "the same picture");
  await end(s);
});

// One camera for the world and for the weapon in one's hand, a television, a roof that is only there for its picture, and
// a level that is built again.
const MANSION = `import * as THREE from "three/webgpu";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
const renderer = new THREE.WebGPURenderer({ antialias: true });
renderer.setSize(innerWidth, innerHeight); document.body.appendChild(renderer.domElement); await renderer.init();
const world = new THREE.Scene(), hand = new THREE.Scene(), film = new THREE.Scene(), camera = new THREE.PerspectiveCamera(40, innerWidth / innerHeight, 0.1, 50), lens = new THREE.PerspectiveCamera(40, 1.5, 0.1, 50);
for (const s of [world, hand, film]) s.add(new THREE.HemisphereLight("#ffffff", "#888888", 2.5));
world.background = new THREE.Color("#202428"); film.background = new THREE.Color("#404060");
const make = (to: THREE.Object3D, name: string, shape: THREE.BufferGeometry, color: string, x: number, y: number, z = 0) => { const m = new THREE.Mesh(shape, new THREE.MeshStandardMaterial({ color })); m.name = name; m.position.set(x, y, z); to.add(m); return m; };
make(world, "chest", new THREE.BoxGeometry(1, 1, 1), "#e01010", -1.6, 2.2);
const roof = make(world, "roof", new THREE.BoxGeometry(8, 0.1, 3), "#808080", 0, 2, 1.2); roof.rotation.x = 1.2;
make(hand, "gun", new THREE.BoxGeometry(0.2, 0.2, 1), "#10d010", 0.5, -0.4, -2);
make(film, "cone", new THREE.ConeGeometry(0.5, 1), "#e0c010", -0.9, 0.7); lens.position.z = 5;
// As a model has it: the places on its screen count from the top.
const picture = new THREE.RenderTarget(300, 200), face = new THREE.PlaneGeometry(2.1, 1.4), uv = face.attributes.uv; for (let i = 0; i < 4; i++) uv.setY(i, 1 - uv.getY(i));
const tv = make(world, "screen", face, "#ffffff", 1.4, 2.4); tv.material = new THREE.MeshBasicMaterial({ map: picture.texture }) as never;
const stone = (await new GLTFLoader().loadAsync("assets/rock.glb")).scene; let level = new THREE.Group();
function start() { level.removeFromParent(); level = new THREE.Group(); for (const x of [-2, 0, 2]) { const r = stone.clone(); r.position.set(x, 0.3, 0); level.add(r); } world.add(level); }
start(); (globalThis as any).game = { state: () => ({}), start };
let n = 0;
renderer.setAnimationLoop(() => {
  if (n++ % 4 === 0) { renderer.setRenderTarget(picture); renderer.render(film, lens); renderer.setRenderTarget(null); }
  camera.position.set(0, 1.6, 7); camera.lookAt(0, 1.4, 0); camera.fov = 40; camera.updateProjectionMatrix();
  roof.visible = false; renderer.autoClear = true; renderer.render(world, camera); roof.visible = true;
  camera.position.set(0, 0, 0); camera.rotation.set(0, 0, 0); camera.fov = 60; camera.updateProjectionMatrix();
  renderer.autoClear = false; renderer.clearDepth(); renderer.render(hand, camera);
});`;

test("a game with one camera for all its pictures, a television and a level that starts again", { skip, timeout: 110000 }, async () => {
  const project = join(dir, "mansion");
  mkdirSync(join(project, "src"), { recursive: true }); mkdirSync(join(project, "assets"));
  writeFileSync(join(project, "src/main.ts"), MANSION);
  cpSync(join(repo, "editor/sample/rock-yard/assets/rock.glb"), join(project, "assets/rock.glb"));
  symlinkSync(join(repo, "node_modules"), join(project, "node_modules"));
  const build = await buildLive({ project, out: join(dir, "mansion-out"), binary: host, assets: "assets" }), isGreen = (r: number, g: number, b: number) => g > 90 && g > 2 * r && g > 2 * b;
  let s = await play(build, { blue: BLUE });
  const ready = () => until(s, async () => (await s.do("clock")).frames > 30 && (await shoot(s)).find(isYellow).n > 0.001, "a picture with the film in it");
  await ready();
  const running = await shoot(s);
  await s.do("pause");
  const still = await shoot(s);
  for (const is of [isRed, isGreen, isYellow]) {
    const [a, b] = [running.find(is), still.find(is)];
    assert.ok(a.n > 0.001 && Math.abs(a.n - b.n) < a.n * 0.05 && Math.abs(a.x - b.x) + Math.abs(a.y - b.y) < 0.01, "the paused picture is the game's " + JSON.stringify([a, b]));
  }
  const at = async (is: typeof isRed) => { const { x, y } = still.find(is), p = await s.do("pick", { x, y }); return p.key ?? p.error; };
  assert.match(await at(isRed), /^code:chest-/, "behind the roof");
  assert.match(await at(isGreen), /^code:gun-/);
  assert.match(await at(isYellow), /^code:cone-/, "on the television");
  // The rock in the middle, and no other.
  const p = await s.do("pick", { x: 0.5, y: 0.71 });
  assert.deepEqual([p.key, p.copy], ["assets/rock.glb", "rock#3"], p.error);
  await note(s, "blue");
  await s.do("resume");
  const blue = (await shoot(s)).find(isBlue);
  assert.ok(blue.n > 0.005 && Math.abs(blue.x - 0.5) < 0.03, "one rock is blue " + JSON.stringify(blue));
  const same = async (what: string) => { const b = (await shoot(s)).find(isBlue); assert.ok(Math.abs(b.n - blue.n) < blue.n * 0.05 && Math.abs(b.x - blue.x) < 0.01, what + " " + JSON.stringify([b, blue])); };
  await s.do("call", { name: "start" });
  const { frames } = await s.do("clock");
  await until(s, async () => (await s.do("clock")).frames > frames + 5, "the new level");
  await same("the same rock in the new level");
  await end(s);
  s = await play(build, {}, undefined, true);
  await ready();
  await same("the same rock after a restart");
  await end(s);
});
