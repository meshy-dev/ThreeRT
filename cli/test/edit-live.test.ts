// The live editor in a real running game, without a window. Needs the native desktop host: build it once as
// cli/live-edit/README.md says, or name it in THREERT_HYBRID_HOST. Without one these tests are skipped.
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { test, before, after, afterEach } from "node:test";
import { buildLive, type LiveBuild } from "../src/edit-build.ts";
import { Session, type NoteWriter } from "../src/edit-play.ts";
import type { Plan } from "../src/edit-plan.ts";
import type { TestRun } from "../live-edit/messages.ts";

const repo = resolve(import.meta.dirname, "../..");
const host = process.env.THREERT_HYBRID_HOST ?? join(repo, "out/host/threert-hybrid");
const skip = existsSync(host) ? false : "no native host";
let dir: string, yard: LiveBuild;

before(async () => {
  if (skip) return;
  dir = mkdtempSync(join(tmpdir(), "live-edit-"));
  yard = await copyOf("yard", "cli/live-edit/sample/rock-yard");
});
const running = new Set<Session>();
afterEach(async () => { for (const s of running) { s.stop(); await s.exit; } running.clear(); });
after(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

/** The sample in a folder of its own, so a test's edits stay out of the repository. */
async function copyOf(name: string, from: string, entry?: string) {
  const project = join(dir, name);
  cpSync(join(repo, from), project, { recursive: true, filter: f => !/[\\/](\.threert|edits)([\\/]|$)/.test(f) });
  symlinkSync(join(repo, "node_modules"), join(project, "node_modules"));
  return buildLive({ project, out: join(dir, name + "-out"), binary: host, entry });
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

async function play(build: LiveBuild, plans: Record<string, Plan> = {}, run?: TestRun, keep = false) {
  if (!keep) rmSync(join(build.project, "edits"), { recursive: true, force: true });
  const s = new Session(build, hand(plans));
  running.add(s);
  await s.start(["--frames", "1000000", "--timeout", "110", "--size", "480x300"], { test: run });
  return s;
}
const until = async (s: Session, ready: () => Promise<boolean>, what: string) => {
  for (const end = Date.now() + 45000; Date.now() < end; await new Promise(r => setTimeout(r, 25))) if (await ready()) return;
  throw new Error(`Never happened: ${what}\n${s.log.filter(l => !/rasterReason/.test(l)).slice(-8).join("\n")}`);
};
const drawn = (s: Session) => until(s, async () => { const st = await s.do("stats"); return !!st?.active && !st.rasterReason && !st.pendingPrograms; }, "a finished frame");
/** Writes a note as a player would and waits until its edit is on screen. */
async function note(s: Session, text: string, all = false) {
  const shown = s.next("shown"), id = await s.do("note", { text, all });
  return Promise.race([shown, new Promise<never>((_, fail) => s.on("noted", (n: { note: number; error?: string }) => { if (n.note === id && n.error) fail(new Error(n.error)); }))]);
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

/** A second game at the same time needs its own message files. */
let twin: Promise<LiveBuild> | undefined;
async function other(run?: TestRun, plans: Record<string, Plan> = {}) { return play(await (twin ??= copyOf("twin", "cli/live-edit/sample/rock-yard")), plans, run); }

test("a key let go during the pause counts as let go", { skip, timeout: 110000 }, async () => {
  const early = script.filter(a => !(a.code === "KeyD" && !a.down));
  const run = (more: TestRun["script"]): TestRun => ({ ...fixed(), script: [...early, ...more!] });
  const [plain, paused] = await Promise.all([
    play(yard, {}, run([{ frame: 120, act: "key", code: "KeyD", down: false }])).then(traced),
    other(run([{ frame: 120, act: "pause", hold: 30, during: [{ act: "key", code: "KeyQ", down: true }, { act: "key", code: "KeyD", down: false }, { act: "key", code: "KeyQ", down: false }] }])).then(traced),
  ]);
  same(plain, paused, "let go during the pause");
});
