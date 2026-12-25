// The project's side of live edit: the edits folder with several writers in it, what the tool answers the game, and
// what the builder makes of a game's own settings.
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import type { AssetState, Clicked, ToGame, ToTool } from "../game/messages.ts";
import { messageFile } from "../game/messages.ts";
import { buildLive, gameNames, packagesOf } from "../tool/build.ts";
import { describe } from "../asset/describe.ts";
import { GlbWriter, readGLB } from "../asset/glb.ts";
import { loadModel } from "../asset/model.ts";
import { applyPlan, evaluate, PlanError, type Plan } from "../asset/plan.ts";
import { Session, type Answer, type NoteWriter } from "../tool/play.ts";
import { Store } from "../asset/store.ts";
import { editsFile } from "../release/edits.ts";
import { bytesOf, elsewhere, roofed } from "./samples.ts";

const dirs: string[] = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
function folder() {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "edit-store-")));
  dirs.push(dir);
  return dir;
}
function project() {
  const dir = folder();
  cpSync(resolve(import.meta.dirname, "../sample/rock-yard/assets"), join(dir, "assets"), { recursive: true });
  return dir;
}
const rock = "assets/rock.glb", crate = "assets/crate.glb", lantern = "assets/lantern.glb";
const FLAT: Plan = { add: [{ op: "flatten" }] }, MOSS: Plan = { add: [{ op: "cover", with: "moss" }] }, BIG: Plan = { add: [{ op: "scale", size: 1.5 }] };
const ids = (s: Store, key = rock) => s.get(key).steps.map(x => x.id);
/** Runs `f` once, inside the next call of a method. */
function during(object: object, method: string, f: () => void) {
  const o = object as Record<string, (...a: unknown[]) => unknown>, real = o[method];
  o[method] = function (...a) { o[method] = real; f(); return real.apply(this, a); };
}

// ---------------------------------------------------------------------------------------------- several writers

test("somebody else's edit between reading and writing is built on, not lost", () => {
  const dir = project(), one = new Store(dir), two = new Store(dir);
  // `source` is read after the list and before the new one is written.
  during(one, "source", () => two.apply(rock, FLAT, {}, "cli"));
  assert.equal(one.apply(rock, MOSS, {}, "cli").version, 2);
  assert.deepEqual(ids(one), ["flatten1", "cover1"]);
  during(one, "commit", () => two.apply(rock, BIG, {}, "cli"));
  one.set(rock, "flatten1", "depth", 0.5);
  assert.deepEqual(ids(two), ["flatten1", "cover1", "scale1"]);
  assert.equal(two.get(rock).steps[0].values.depth, 0.5);
  // Two drags of one slider share a version number, so the number alone would not tell.
  one.set(rock, "flatten1", "depth", 0.6);
  const { version } = one.get(rock);
  during(one, "source", () => two.set(rock, "flatten1", "depth", 0.7));
  one.apply(rock, { add: [{ op: "smooth" }] }, {}, "cli");
  assert.equal(one.get(rock).version, version + 1);
  assert.equal(one.get(rock).steps[0].values.depth, 0.7);
});

test("an expected version is checked when the change is written, not only before the work", () => {
  const dir = project(), one = new Store(dir), two = new Store(dir);
  during(one, "source", () => two.apply(rock, FLAT, {}, "cli"));
  assert.throws(() => one.apply(rock, MOSS, {}, "cli", undefined, false, 0), /version 1, not 0/);
  assert.deepEqual(ids(one), ["flatten1"]);
  during(one, "commit", () => two.apply(rock, MOSS, {}, "cli"));
  assert.throws(() => one.set(rock, "flatten1", "depth", 0.5, "cli", 1), /version 2, not 1/);
  assert.throws(() => one.move(rock, -1, 1), /version 2, not 1/);
  assert.equal(one.get(rock).version, 2);
  assert.deepEqual(readdirSync(join(dir, "edits")), ["assets-rock.json"], "nothing is left lying around");
});

test("the last look at the file and its replacement are one step for other processes, and a crash blocks nobody", () => {
  const dir = project(), one = new Store(dir), lock = one.file(rock) + ".lock", locked: boolean[] = [], o = one as unknown as { text(key: string): string }, real = o.text;
  o.text = function (key) { locked.push(existsSync(lock)); return real.call(this, key); };
  one.apply(rock, FLAT, {}, "cli");
  assert.deepEqual(locked, [false, true]);
  writeFileSync(lock, "");
  const old = Date.now() / 1000 - 60;
  utimesSync(lock, old, old);
  one.apply(rock, MOSS, {}, "cli");
  assert.deepEqual(ids(one), ["flatten1", "cover1"]);
  assert.deepEqual(readdirSync(join(dir, "edits")), ["assets-rock.json"]);
});

test("somebody who never stops writing makes an edit fail, not wait for ever", () => {
  const dir = project(), one = new Store(dir), two = new Store(dir), real = one.source.bind(one);
  let n = 0;
  one.source = key => { two.apply(rock, { add: [{ op: "scale", size: 1 + ++n / 100 }] }, {}, "cli"); return real(key); };
  assert.throws(() => one.apply(rock, MOSS, {}, "cli"), /changed by somebody else/);
  assert.ok(!ids(two).includes("cover1"));
});

// ---------------------------------------------------------------------------------------------- names

test("a file has one key, however it is typed", t => {
  const dir = project(), s = new Store(dir), link = join(folder(), "link");
  for (const name of ["rock", "rock.glb", rock, "./" + rock, "assets/../assets/rock.glb", join(dir, rock), "assets-rock"]) assert.equal(s.resolveKey(name), rock, name);
  if (existsSync(join(dir, "assets/ROCK.GLB"))) assert.equal(s.resolveKey("assets/Rock.glb"), rock);
  else t.diagnostic("this disk tells upper from lower case");
  symlinkSync(dir, link, "junction");
  assert.equal(s.resolveKey(join(link, rock)), rock);
  assert.equal(new Store(link).resolveKey(join(dir, rock)), rock);
  mkdirSync(join(dir, "game/assets"), { recursive: true });
  cpSync(join(dir, crate), join(dir, "game", crate));
  const inner = new Store(join(dir, "game"));
  for (const name of ["../" + rock, join(dir, rock)]) assert.throws(() => inner.resolveKey(name), /is not in the project/);
  assert.equal(inner.resolveKey("crate"), crate);
  // Behind a link, the key is the name that the list of assets shows.
  const linked = folder(), outside = join(folder(), "stone.glb");
  mkdirSync(join(linked, "real"));
  cpSync(join(dir, rock), join(linked, "real/rock.glb"));
  symlinkSync(join(linked, "real"), join(linked, "assets"), "junction");
  const behind = new Store(linked);
  for (const name of ["rock", rock, "real/rock.glb", join(linked, "real/rock.glb")]) assert.equal(behind.resolveKey(name), rock, name);
  try { cpSync(join(dir, rock), outside); symlinkSync(outside, join(dir, "assets/stone.glb")); } catch { t.diagnostic("no links to files here"); }
  if (existsSync(join(dir, "assets/stone.glb"))) for (const name of ["stone", "assets/stone.glb"]) assert.equal(s.resolveKey(name), "assets/stone.glb");
  // Edits whose file is gone can still be named by its path.
  s.apply(rock, FLAT, {}, "cli");
  rmSync(join(dir, rock));
  assert.equal(s.resolveKey("./" + rock), rock);
});

test("every asset has an edits file and edited files of its own", () => {
  const dir = project(), s = new Store(dir), names = ["岩", "木", "my rock", "my-rock", "a/b", "a-b", "a_b", "été"];
  mkdirSync(join(dir, "assets/a"));
  const keys = names.map(n => `assets/${n}.glb`);
  for (const k of keys) cpSync(join(dir, rock), join(dir, k));
  cpSync(join(dir, rock), join(dir, "map.glb"));
  keys.push("map.glb", "code:Post-1a", "code:Post 1a");
  for (const k of keys.slice(-2)) s.saveMade(k, bytesOf("rock"));
  for (const k of keys) s.apply(k, FLAT, {}, "cli");
  assert.equal(new Set(keys.map(k => s.file(k).toLowerCase())).size, keys.length);
  assert.equal(new Set(keys.flatMap(k => s.export(k).map(f => f.path.toLowerCase()))).size, keys.length);
  assert.deepEqual(s.edited().problems, []);
  assert.deepEqual(s.keys().sort(), [...keys].sort());
  assert.equal(s.file(rock), join(dir, "edits/assets-rock.json"), "a plain name stays readable");
});

test("a name that can be spelled in two ways is one asset, and what was saved under the other spelling still counts", async () => {
  const dir = project(), s = new Store(dir), typed = "assets/F\u00e4sser.glb", dots = typed.normalize("NFD"), mixed = "assets/Mo\u0308bel/T\u00fcr.glb", door = mixed.normalize("NFC");
  mkdirSync(join(dir, "assets/Mo\u0308bel"));
  for (const f of [dots, mixed]) cpSync(join(dir, crate), join(dir, f));
  assert.deepEqual(s.glbs().filter(k => /sser|T.*r\.glb/.test(k)).sort(), [typed, door].sort());
  for (const name of [typed, dots, "F\u00e4sser", "Fa\u0308sser.glb", join(dir, dots)]) assert.equal(s.resolveKey(name), typed);
  // Lists and copies from before there was one spelling: they stay where they are, and get no second list beside them.
  for (const [key, was] of [[typed, dots], [door, mixed]]) {
    const [old, name] = [was, key].map(k => basename(k, ".glb") + "#1");
    s.apply(key, FLAT, { on: [name], ups: { [name]: [1, 0, 0] } }, "cli");
    const text = readFileSync(s.file(key), "utf8");
    rmSync(s.file(key)); writeFileSync(join(dir, "edits", basename(s.file(was))), text.replace(key, was).replaceAll(name, old));
  }
  writeFileSync(join(dir, "edits/map.json"), JSON.stringify({ [dots]: { name: "Fa\u0308sser", copies: [1, 2].map(n => ({ id: `Fa\u0308sser#${n}`, up: [0, 1, 0] })) } }));
  const files = readdirSync(join(dir, "edits")).sort();
  assert.deepEqual([s.edited().problems, s.keys().sort()], [[], [typed, door].sort()]);
  for (const key of [typed, door]) { s.apply(key, MOSS, {}, "cli"); assert.deepEqual(ids(s, key), ["flatten1", "cover1"]); }
  assert.deepEqual(readdirSync(join(dir, "edits")).sort(), files);
  // The copies are called as in the game, which goes by the same spelling.
  const [{ on, ups }] = s.get(typed).steps, one = "F\u00e4sser#1";
  assert.deepEqual([on, Object.keys(ups!), s.copies(typed)[0].id, s.place(typed, ["Fa\u0308sser#1"]).on], [[one], [one], one, [one]]);
  writeFileSync(s.file(typed), CONFLICT);
  assert.throws(() => s.apply(typed, BIG, {}, "cli"), new RegExp(`edits/${basename(s.file(dots))} can't be read`));
  // The game asks with either one, and so does a build that has given files other names.
  const g = globalThis as { location?: unknown }, { location } = g, { Tracker, fileIn } = await import("../game/track.ts" as string);
  try {
    g.location = { href: "http://game/index.html" };
    for (const asked of [typed, dots]) for (const pathOf of [undefined, fileIn({}), fileIn({ root: "public", files: { [dots]: dots } })]) { const { key, name } = Object.assign(new Tracker(), { pathOf }).asset("http://game/" + encodeURI(asked), bytesOf("crate")); assert.deepEqual([key, name], [typed, "F\u00e4sser"]); }
  } finally { g.location = location; }
  s.apply(door, BIG, {}, "cli"); rmSync(s.file(typed));
  assert.match(readFileSync((await editsFile(dir, "", { vite: {}, assets: join(dir, "assets/Mo\u0308bel") }))!, "utf8"), new RegExp(`files: \\{"${door}":"${door}"\\}`));
});

// ---------------------------------------------------------------------------------------------- what is broken

const CONFLICT = '<<<<<<< HEAD\n{"asset":"assets/rock.glb"}\n=======\n';

test("a renamed asset or a broken edits file is named and leaves the others alone", () => {
  const dir = project(), s = new Store(dir);
  for (const k of [rock, crate]) { s.apply(k, FLAT, {}, "cli"); s.apply(k, MOSS, {}, "cli"); }
  renameSync(join(dir, crate), join(dir, "assets/box.glb"));
  assert.deepEqual(ids(s, crate), ["flatten1", "cover1"]);
  assert.equal(s.move(crate, -1), 1, "undo needs no source file");
  assert.throws(() => s.apply(crate, MOSS, {}, "cli"), /source file of assets\/crate.glb is gone/);
  writeFileSync(s.file(rock), CONFLICT);
  assert.deepEqual(s.keys(), [crate]);
  assert.match(s.edited().problems[0].message, /^edits\/assets-rock\.json can't be read/);
  assert.throws(() => s.get(rock), /edits\/assets-rock\.json can't be read/);
  assert.throws(() => s.apply(rock, FLAT, {}, "cli"), /can't be read/);
  assert.equal(readFileSync(s.file(rock), "utf8"), CONFLICT);
  assert.equal(s.resolveKey("box"), "assets/box.glb");
  writeFileSync(s.file(rock), "[]");
  assert.match(s.edited().problems[0].message, /assets-rock\.json can't be read: it holds no list/);
  // The list of copies can be in conflict too.
  writeFileSync(join(dir, "edits/map.json"), CONFLICT);
  assert.equal(s.move(crate, -1), 0);
  assert.ok(s.edited().problems.some(p => /^edits\/map\.json can't be read/.test(p.message)));
  assert.throws(() => s.place(crate, ["crate#1"]), /map\.json can't be read/);
  assert.throws(() => s.noteCopies(crate, "crate", []), /map\.json can't be read/);
});

test("the source file counts as changed only when it has changed", () => {
  const dir = project(), s = new Store(dir);
  assert.equal(s.changedSource(rock), false);
  s.apply(rock, FLAT, {}, "cli");
  assert.equal(s.changedSource(rock), false);
  cpSync(join(dir, crate), join(dir, rock));
  assert.equal(s.changedSource(rock), true);
});

test("a step whose part is gone from the file warns and changes nothing", () => {
  const model = loadModel(bytesOf("lantern")), names = model.parts.map(p => p.name);
  for (const add of [{ op: "scale", size: 1.5 }, { op: "flatten", below: 0.5 }, { op: "taper" }, { op: "recolor", color: "#ff0000" }]) {
    const steps = applyPlan([], { add: [{ ...add, part: "Lamp" }, { op: "scale", size: 2 }] }, names);
    const without = { ...model, parts: model.parts.filter(p => p.name !== "Lamp") };
    const { model: now, warnings } = evaluate(without, steps);
    assert.deepEqual(warnings.map(w => w.step), [steps[0].id]);
    assert.match(warnings[0].message, /no part Lamp any more/);
    assert.deepEqual(now.parts[0].position, evaluate(without, steps.slice(1)).model.parts[0].position);
  }
  const [step] = applyPlan([], FLAT, names, { within: ["none of these"] });
  const { model: same, warnings } = evaluate(model, [step]);
  assert.equal(warnings.length, 1);
  assert.deepEqual(same.parts, model.parts);
});

test("a plan with an unknown field, or that is no plan, is refused with an example that works", () => {
  const steps = applyPlan([], FLAT, ["Rock"]);
  const bad: [unknown, RegExp][] = [
    [{ add: [{ op: "flatten" }], chnage: [{ step: "nope" }], removes: ["zzz"] }, /"chnage" or "removes".*Allowed: add, change, remove/s],
    [{ op: "flatten" }, /single step.*add/s], [[{ op: "flatten" }], /not a list.*add/s], [null, /not null/], ["flatten", /not "flatten"/], [undefined, /not undefined/],
    [{ change: [null] }, /change 1: A change has to be an object/], [{ sliders: "size" }, /sliders has to be a list/],
  ];
  for (const [plan, says] of bad) try { applyPlan(steps, plan as Plan, ["Rock"]); assert.fail("accepted " + JSON.stringify(plan)); } catch (e) {
    assert.ok(e instanceof PlanError, String(e));
    assert.match(e.message, says);
    const x = e.problems[0].example as Plan & { step?: string };
    assert.doesNotThrow(() => applyPlan(steps, x.step ? { change: [x as { step: string }] } : x, ["Rock"]), JSON.stringify(x));
  }
  assert.doesNotThrow(() => applyPlan(steps, { add: undefined, sliders: [], cannot: "sing" }, ["Rock"]));
});

test("a change for several copies says when one of them went its own way, and a change that changes nothing makes no version", () => {
  const dir = project(), s = new Store(dir), size = (on: string[] | undefined, step: string, size: number, dry = false) => s.apply(rock, { change: [{ step, size }] }, { on }, "cli", undefined, dry);
  s.apply(rock, { add: [{ op: "scale", size: 2 }] }, {}, "cli");
  size(["rock#2"], "scale1", 1.5);
  assert.throws(() => size(["rock#1", "rock#2"], "scale1", 1.2), /no step "scale1" on rock#2 to change.*rock#1 has scale1; rock#2 has scale2/s);
  assert.throws(() => s.apply(rock, { remove: ["scale1"] }, { on: ["rock#2", "rock#3"] }, "cli"), /no step "scale1" on rock#2 to remove/);
  size(["rock#1", "rock#3"], "scale1", 1.2);
  assert.deepEqual(s.get(rock).steps.map(x => [x.values.size, x.on, x.except]), [[2, undefined, ["rock#2", "rock#1", "rock#3"]], [1.2, ["rock#1", "rock#3"], undefined], [1.5, ["rock#2"], undefined]]);
  s.move(rock, -1);
  const at = s.get(rock).version;
  for (const on of [undefined, ["rock#1"]]) for (const dry of [true, false]) assert.equal(size(on, "scale1", 2, dry).changed, false);
  assert.deepEqual([s.get(rock).version, s.get(rock).redo], [at, true]);
});

test("an edit that was undone can be done again after a new one that is taken back", () => {
  const s = new Store(project()), all = () => { const { version, redo, history } = s.get(rock); return [version, redo, history.length]; };
  for (const plan of [FLAT, MOSS]) s.apply(rock, plan, {}, "cli");
  s.move(rock, -1);
  assert.deepEqual(all(), [1, true, 2]);
  const { version } = s.apply(rock, BIG, {}, "note");
  assert.deepEqual(all(), [version, false, 2]);
  s.drop(rock, version);
  assert.deepEqual(all(), [1, true, 2]);
  s.move(rock, 1);
  assert.deepEqual(ids(s), ["flatten1", "cover1"]);
  // All of it was undone.
  s.move(rock, -1); s.move(rock, -1);
  s.drop(rock, s.apply(rock, BIG, {}, "note").version);
  assert.deepEqual([all(), ids(s)], [[0, true, 2], []]);
});

test("a slider that is no slider is refused, and one for a number that is not there is named", () => {
  const s = new Store(project()), add = [{ op: "flatten" }], go = (sliders: unknown) => s.apply(rock, { add, sliders } as Plan, {}, "cli", undefined, true);
  assert.throws(() => go([5]), /slider 1: A slider has to be an object.*For example/s);
  assert.throws(() => go([{ step: "1", param: "depth", label: 5 }]), /label is 5, which is no text/);
  assert.match(go([{ step: "zz", param: "nope" }]).warnings[0].message, /no number "nope" in a new or changed step "zz"/);
  assert.deepEqual(go([{ step: "1", param: "depth" }]).warnings, []);
});

// ---------------------------------------------------------------------------------------------- answering the game

/** The tool without a game: `hear` is what the game says, `sent` what it is told. */
function live(dir: string, writer?: NoteWriter) {
  mkdirSync(join(dir, "out"), { recursive: true });
  const s = new Session({ project: dir, out: join(dir, "out"), binary: process.execPath, runtime: "-", script: "-", name: "Test" }, writer), sent: ToGame[] = [];
  const inner = s as unknown as { receive(m: ToTool): void; watch(): void; page: { send(text: string): void; close(): void } };
  inner.page = { send: text => { sent.push(JSON.parse(text) as ToGame); }, close() {} };
  const of = <T extends ToGame["t"]>(t: T) => sent.filter((m): m is ToGame & { t: T } => m.t === t);
  return { s, sent, of, hear: (m: ToTool) => inner.receive(m), watch: () => inner.watch(), hello: () => { inner.receive({ t: "hello", page: 1 }); return of("hello")[0]; } };
}
const refused = (version: number, note?: number, key = lantern): ToTool => ({ t: "refused", key, version, note, message: "The surface would break" });

/** Stands in for the desktop host: a page that says what it has been sent, and that can be loaded again. */
const HOST = `#!/usr/bin/env node
import { readFileSync, writeSync } from "node:fs";
const nap = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
globalThis.__native = { sys: { log: (level, text) => writeSync(2, "[" + level + "] " + text + "\\n"), readAsset: id => readFileSync("_assets/" + id) } };
const { Link } = await import(${JSON.stringify(pathToFileURL(resolve(import.meta.dirname, "../game/link.ts")).href)});
let link;
const open = () => {
  const seen = [], page = link = new Link();
  page.onMessage = m => {
    seen.push(m.t === "hello" ? m : m.t);
    if (m.act === "reload") open(); else if (m.t === "do") page.send({ t: "did", id: m.id, result: seen });
    if (m.act === "nap") nap();
  };
  page.poll();
  page.send({ t: "ready", at: 0 });
};
open();
setInterval(() => link.poll(), 1);
`;

test("a desktop game that loads its page again has its edits and its line to the tool", { skip: process.platform === "win32" && "no program made of a script" }, async () => {
  const dir = project(), binary = join(dir, "host.mjs"), s = new Session({ project: dir, out: join(dir, "out"), binary, runtime: "-", script: "-", name: "Test" });
  writeFileSync(binary, HOST, { mode: 0o755 });
  mkdirSync(join(dir, "out/_assets"), { recursive: true });
  await s.start([]);
  const late = setTimeout(() => s.stop(), 60000);
  try {
    const [first, ...rest] = await s.do("seen");
    assert.deepEqual([first.t, first.assets, rest], ["hello", [], ["do"]]);
    // A game whose window is covered reads nothing for a while.
    await s.do("nap");
    for (let i = 0; i < 300; i++) s.send({ t: "status", note: 1, text: "…" });
    assert.equal((await s.do("seen")).filter((t: string) => t === "status").length, 300);
    assert.ok(readdirSync(join(dir, "out/_assets")).length < 100, "what the game has read is deleted");
    s.store.apply(rock, FLAT, {}, "cli");
    const ready = s.next("ready");
    await assert.rejects(s.do("reload"), /opened again/);
    await ready;
    const [again, ...more] = await s.do("seen");
    assert.deepEqual([again.t, again.assets.map((a: AssetState) => [a.key, a.steps.length]), more.filter((t: string) => t !== "state")], ["hello", [[rock, 1]], ["do"]]);
  } finally { clearTimeout(late); s.stop(); await s.exit; }
  assert.deepEqual(readdirSync(join(dir, "out/_assets")), []);
});

test("the game opens with every list that can be read, and is told about the others", async () => {
  const dir = project(), store = new Store(dir);
  for (const k of [rock, crate, lantern]) store.apply(k, FLAT, {}, "cli");
  store.saveMade("code:Post-1a", bytesOf("rock"));
  store.apply("code:Post-1a", FLAT, {}, "cli");
  renameSync(join(dir, crate), join(dir, "assets/box.glb"));
  writeFileSync(store.file(rock), CONFLICT);
  rmSync(join(dir, "edits/made"), { recursive: true });
  const { assets, problems } = await live(dir).hello();
  assert.deepEqual(assets.map(a => [a.key, a.version]).sort(), [[crate, 1], [lantern, 1]]);
  assert.equal(problems?.length, 2);
  assert.match(problems!.join("\n"), /edits\/assets-rock\.json can't be read/);
  assert.match(problems!.join("\n"), /source file of code:Post-1a is gone/);
  rmSync(store.file(rock)); rmSync(store.file("code:Post-1a"));
  assert.equal((await live(dir).hello()).problems, undefined);
});

test("the game gets a file with parts once, before or with the first list that needs it", () => {
  const dir = project(), other = new Store(dir), roof = (high: number) => elsewhere(bytesOf("rock"), p => roofed(p, high)), { hear, of, watch, hello } = live(dir);
  const first = other.replace(rock, roof(0.3), {}).steps[0].file!, given = () => of("state").map(m => Object.keys(m.state.parts ?? {}));
  assert.deepEqual(Object.keys(hello().assets[0].parts!), [first]);
  other.apply(rock, MOSS, {}, "cli"); watch();
  const second = other.replace(rock, roof(0.6), { on: ["rock#1"] }).steps.at(-1)!.file!; watch();
  hear({ t: "undo", key: rock, at: 0 });
  hear({ t: "redo", key: rock, at: 0 });
  assert.deepEqual(given(), [[], [second], [], []]);
  // A page that was loaded again has none of them.
  hear({ t: "hello", page: 2 });
  assert.deepEqual(Object.keys(of("hello")[1].assets[0].parts!).sort(), [first, second].sort());
  assert.equal(of("failed").length, 0);
});

test("the source of a mesh that the game builds in code goes over the line once", () => {
  const { s, hear, of, watch, hello } = live(project()), key = "code:Post-1a", glb = Buffer.from(bytesOf("rock")).toString("base64");
  hello();
  hear({ t: "made", key, name: "Post", glb });
  s.store.apply(key, BIG, {}, "cli"); watch();
  hear({ t: "set", key, step: "scale1", param: "size", value: 1.2, at: 0 });
  // A page that was loaded again does not have it.
  hear({ t: "hello", page: 2 });
  assert.equal(of("hello")[1].assets[0].made, glb);
  hear({ t: "undo", key, at: 0 });
  assert.deepEqual(of("state").map(m => [m.state.version, m.state.made]), [[1, undefined], [2, undefined], [1, undefined]]);
});

const LOST = /edits\/parts\/\w+\.glb is not there, and replace1 takes its parts from it\. Bring it back/;

test("a list works without a file with parts that is lost, says so once, and gets the file when it is back", () => {
  const dir = project(), other = new Store(dir), parts = join(dir, "edits/parts"), { hear, sent, of, watch, hello } = live(dir), roof = (high: number) => elsewhere(bytesOf("rock"), p => roofed(p, high));
  const [first] = other.replace(rock, roof(0.3), {}).steps; other.apply(rock, BIG, {}, "cli"); other.apply(crate, FLAT, {}, "cli");
  renameSync(parts, join(dir, "away"));
  const { assets, problems } = hello();
  assert.deepEqual(assets.map(a => [a.key, a.steps.map(x => x.id), a.parts]), [[crate, ["flatten1"], undefined], [rock, ["replace1", "scale1"], undefined]]);
  assert.equal(problems!.length, 1); assert.match(problems![0], LOST);
  watch(); hear({ t: "set", key: rock, step: "scale1", param: "size", value: 1.2, at: 0 }); watch();
  assert.deepEqual(of("failed"), [], "it has been said");
  const before = of("state").length;
  renameSync(join(dir, "away"), parts); watch(); watch();
  assert.deepEqual(of("state").slice(before).map(m => Object.keys(m.state.parts ?? {})), [[first.file]]);
  // Lost while the game runs. The game shows the last message, so the list comes first.
  other.replace(rock, roof(0.6), {}); renameSync(parts, join(dir, "away")); sent.length = 0;
  watch(); watch();
  assert.deepEqual(sent.map(m => m.t), ["state", "failed"]);
  assert.match(of("failed")[0].message, /^edits\/parts\/\w+\.glb is not there, and replace\d takes/);
  // The list came first, as with a slow sync.
  renameSync(join(dir, "away"), parts); watch();
  assert.equal(Object.keys(of("state").at(-1)!.state.parts!).length, 1);
});

test("a note on an asset whose file with parts is lost is saved, once", async () => {
  const dir = project(), other = new Store(dir), { s, hear, sent, of, hello } = live(dir, twice(BIG, BIG));
  other.replace(rock, elsewhere(bytesOf("rock"), p => roofed(p)), {});
  rmSync(join(dir, "edits/parts"), { recursive: true }); hello();
  const over = new Promise(done => s.on("noted", done));
  hear(written(1)); await over;
  assert.deepEqual([ids(new Store(dir)), new Store(dir).get(rock).version], [["replace1", "scale1"], 2], JSON.stringify(sent));
  assert.deepEqual(of("failed"), []);
});

test("one file for copies that differ is refused, with the copies that it can be for", () => {
  const s = new Store(project()), file = elsewhere(bytesOf("rock"), p => roofed(p));
  s.noteCopies(rock, "rock", ["rock#1", "rock#2", "rock#3"].map(id => ({ id }) as never));
  s.apply(rock, BIG, { on: ["rock#2"] }, "cli");
  assert.throws(() => s.replace(rock, file, {}), /rock#1 and rock#2 and rock#3 do not look the same now.*--copy rock#1,rock#3, or --copy rock#2/);
  assert.equal(s.get(rock).version, 1);
  assert.deepEqual(s.replace(rock, file, { on: ["rock#1", "rock#3"] }).steps.map(x => x.on), [["rock#2"], ["rock#1", "rock#3"]]);
});

test("copies that only stand in different ways share a file, and one that is out of sight keeps its own edits", () => {
  const s = new Store(project()), file = elsewhere(bytesOf("rock"), p => roofed(p)), see = (...n: number[]) => s.noteCopies(rock, "rock", n.map(i => ({ id: `rock#${i}`, up: i === 2 ? [1, 0, 0] : [0, 1, 0] })));
  see(1, 2);
  s.apply(rock, { add: [{ op: "recolor", color: "#cc2211" }] }, s.place(rock), "cli");
  assert.deepEqual(s.replace(rock, file, s.place(rock)).change.partsChanged, ["Rock"]);
  s.move(rock, -1); s.move(rock, -1);
  // The third is in another level, and has been clicked there.
  see(1, 2, 3);
  s.apply(rock, BIG, s.place(rock, ["rock#3"]), "cli");
  see(1, 2);
  assert.throws(() => s.replace(rock, file, s.place(rock)), /--copy rock#1,rock#2, or --copy rock#3/);
  assert.deepEqual(s.replace(rock, file, s.place(rock, ["rock#1", "rock#2"])).steps.map(x => x.on), [["rock#3"], ["rock#1", "rock#2"]]);
  assert.throws(() => s.place(rock, ["rock#4"]), /no copy rock#4. Known: rock#1, rock#2, rock#3/);
});

test("a copy that is named gets the change alone, also when the game shows no other one now", () => {
  const s = new Store(project()), file = elsewhere(bytesOf("rock"), p => roofed(p)), see = (...n: number[]) => s.noteCopies(rock, "rock", n.map(i => ({ id: `rock#${i}`, up: [0, 1, 0] })));
  see(1);
  assert.deepEqual(s.apply(rock, MOSS, s.place(rock, ["rock#1"]), "cli").steps[0].on, ["rock#1"]);
  // That step says that there are others.
  assert.throws(() => s.replace(rock, file, s.place(rock)), /rock#1 and the others do not look the same now.*--copy rock#1, or the name of one of the others/);
  assert.deepEqual(s.replace(rock, file, s.place(rock, ["rock#1"])).steps.map(x => x.on), [["rock#1"], ["rock#1"]]);
  // One that went its own way after an edit of all of them says so too.
  s.move(rock, -1); s.move(rock, -1);
  s.apply(rock, BIG, s.place(rock), "cli"); s.apply(rock, { remove: ["scale1"] }, s.place(rock, ["rock#1"]), "cli");
  assert.throws(() => s.replace(rock, file, s.place(rock)), /--copy rock#1, or/);
  // With one that looks like the others there is a name for them.
  see(1, 2);
  assert.throws(() => s.replace(rock, file, s.place(rock)), /rock#1 and rock#2 do not look the same now.*--copy rock#1, or --copy rock#2\./);
});

test("nothing that somebody has made is gone without a word", () => {
  const dir = project(), s = new Store(dir), work = join(dir, "work"), hand = () => { const [{ path }] = s.handOut(crate, work); return { path, bytes: new Uint8Array(readFileSync(path)) }; }, tall = (name: string) => (p: { name: string; position: Float32Array }) => p.name === name ? { position: p.position.map((v, i) => i % 3 === 1 ? v * 1.5 : v) } : undefined;
  const told = (r: { warnings: { message: string }[] }) => r.warnings.map(w => w.message).join("\n"), first = hand().bytes;
  // Two people start from the same file.
  assert.equal(told(s.replace(crate, elsewhere(first, tall("Lid")), {})), "");
  assert.match(told(s.replace(crate, elsewhere(first, tall("Box")), {})), /^Lid is as it was in version 0\./);
  s.move(crate, -1);
  assert.match(told(s.replace(crate, first, {})), /^Lid is as it was in version 0\./, "the file from before by mistake");
  s.move(crate, -1);
  // Many edits while somebody works on a part, or one slider that keeps its version.
  s.apply(crate, { add: [{ op: "scale", part: "Lid", size: 1.2 }] }, {}, "cli");
  const { path, bytes } = hand(), { version } = s.get(crate);
  for (let i = 0; i < 8; i++) s.apply(crate, { change: [{ step: "scale1", size: 1.3 + i / 10 }] }, {}, "cli");
  assert.match(told(s.replace(crate, elsewhere(bytes, tall("Box")), {})), new RegExp(`^Lid is as it was in version ${version}\\.`));
  s.move(crate, -1); s.set(crate, "scale1", "size", 2.5);
  const dragged = hand().bytes; s.set(crate, "scale1", "size", 2.6);
  assert.match(told(s.replace(crate, elsewhere(dragged, tall("Box")), {})), /^Lid is as it was when it was exported before\./);
  // What was changed where it was written stays there.
  writeFileSync(path, elsewhere(bytes, tall("Box")));
  s.move(crate, -1); while (s.get(crate).version !== version) s.move(crate, -1);
  assert.throws(() => hand(), /work.*has been changed since. Nothing was written/);
  assert.match(told(s.replace(crate, new Uint8Array(readFileSync(path)), {})), /^$/);
});

/** A part of the crate made higher, as somebody does it in another program. */
const high = (glb: Uint8Array, name: string, by = 1.5) => elsewhere(glb, p => p.name === name ? { position: p.position.map((v, i) => i % 3 === 1 ? v * by : v) } : undefined);
const bytesIn = (path: string) => new Uint8Array(readFileSync(path)), told = (r: { warnings: { message: string }[] }) => r.warnings.map(w => w.message).join("\n");

test("a file that was exported long ago is known, however many were exported since", () => {
  const s = new Store(project()), work = join(s.project, "work"), hand = () => bytesIn(s.handOut(crate, work)[0].path);
  s.apply(crate, { add: [{ op: "taper", part: "Box", top: 0.8 }] }, {}, "cli");
  const theirs = hand();
  for (let i = 0; i < 7; i++) s.replace(crate, high(hand(), "Box", 1.1), {});
  assert.match(told(s.replace(crate, high(theirs, "Lid"), {})), /^Box is as it was in version 1\./);
  s.move(crate, -1);
  // The same one again and again takes no room from the others.
  for (let i = 0; i < 45; i++) hand();
  assert.equal((JSON.parse(readFileSync(join(s.project, ".threert/edit/given.json"), "utf8")) as unknown[]).length, 8);
});

test("a file from before the asset itself was changed is pointed out", () => {
  const s = new Store(project()), work = join(s.project, "work"), hand = () => bytesIn(s.handOut(crate, work)[0].path), at = join(s.project, crate);
  s.apply(crate, { add: [{ op: "recolor", part: "Box", color: "#3355aa" }] }, {}, "cli");
  const theirs = high(hand(), "Box");
  assert.equal(told(s.replace(crate, theirs, {}, { dry: true })), "");
  // Its author saves a new one with another lid.
  writeFileSync(at, high(bytesIn(at), "Lid", 2));
  assert.match(told(s.replace(crate, theirs, {}, { dry: true })), /^assets\/crate\.glb has been changed since it was exported\. .*what is new in Lid and Box there is gone.*--part/);
  assert.equal(told(s.replace(crate, theirs, {}, { part: "Box", dry: true })), "");
  assert.equal(told(s.replace(crate, high(hand(), "Box"), {})), "", "exported again");
});

test("two exports at the same time are both remembered", () => {
  const dir = project(), one = new Store(dir), two = new Store(dir), work = join(dir, "work");
  one.apply(crate, { add: [{ op: "scale", part: "Lid", size: 1.2 }] }, {}, "cli"); one.set(crate, "scale1", "size", 1.3);
  during(one, "finished", () => two.handOut(crate, work));
  one.handOut(rock, work);
  // A slider that is dragged again keeps the version, and the file its name.
  const theirs = bytesIn(join(work, "assets-crate-v2.glb")); one.set(crate, "scale1", "size", 2);
  one.handOut(crate, work);
  assert.match(told(one.replace(crate, high(theirs, "Box"), {})), /^Lid is as it was when it was exported before\./);
  assert.deepEqual(readdirSync(join(dir, ".threert/edit")), ["given.json"]);
});

test("a file without names that has the parts of now is taken, whatever they were before", () => {
  const s = new Store(project()), bare = (out: Uint8Array) => { const w = new GlbWriter(readGLB(out)); for (const o of [w.json.nodes!, w.json.meshes!, w.json.materials!].flat()) delete o.name; return w.finish(); };
  s.apply(crate, { add: [{ op: "scale", size: 1.4 }] }, {}, "cli");
  const [{ path }] = s.handOut(crate, join(s.project, "work"));
  assert.deepEqual(s.replace(crate, bare(elsewhere(new Uint8Array(readFileSync(path)), p => p.name === "Lid" ? { look: { ...p.look, roughness: 0.123 } } : undefined)), {}).change.partsChanged, ["Lid"]);
});

test("what is baked into a new shape has no slider any more, and nobody is told that it has changed", () => {
  const s = new Store(project()), lid = (out: Uint8Array) => elsewhere(out, p => p.name === "Lid" ? roofed(p) : undefined), now = () => new Uint8Array(readFileSync(s.handOut(crate, join(s.project, "work"))[0].path));
  s.apply(crate, { add: [{ op: "scale", part: "Lid", size: 1.5 }, { op: "recolor", part: "Lid", color: "#3355aa" }], sliders: [{ step: "1", param: "size", label: "Size" }, { step: "2", param: "amount", label: "Blue" }] }, {}, "cli");
  assert.deepEqual(s.replace(crate, lid(now()), {}).sliders.map(x => x.label), ["Blue"]);
  const idle = s.apply(crate, { change: [{ step: "scale1", size: 1.2 }] }, {}, "note");
  assert.deepEqual([idle.change.partsChanged, idle.warnings.map(w => w.message.split(":")[0])], [[], ["Nothing looks different"]]);
  // A move never changes how it looks.
  s.apply(crate, { add: [{ op: "move", right: 1 }] }, {}, "note");
  assert.deepEqual(s.apply(crate, { change: [{ step: "move1", right: 0.5 }] }, {}, "note").warnings, []);
  assert.match(describe({ name: "crate", source: s.source(crate).model, steps: s.get(crate).steps, place: {} }), /"replace1".*\(a new shape of Lid from another program\..*add a new step/);
});

test("an asset that was exported again with other shape keys keeps its own shape, and says so", () => {
  const s = new Store(project()), keyed = (n: number, normals = false) => elsewhere(bytesOf("crate"), p => p.name === "Lid" ? { targets: Array.from({ length: n }, () => ({ POSITION: p.position.map(v => v * 0.1), ...(normals ? { NORMAL: new Float32Array(p.position.length) } : {}) })) } : undefined), at = join(s.project, crate);
  writeFileSync(at, keyed(2));
  s.replace(crate, elsewhere(keyed(2), p => p.name === "Lid" ? { ...roofed(p), targets: p.targets.map(() => ({ POSITION: new Float32Array(p.position.length + 18).fill(0.1) })) } : undefined), {});
  const lid = () => { const { model, warnings } = evaluate(s.source(crate).model, s.get(crate).steps), p = model.parts.find(p => p.name === "Lid")!; s.export(crate); return { corners: [p.position.length, ...p.targets.flatMap(t => Object.values(t).map(d => d.length))].map(n => n / 3), told: warnings.map(w => w.message).join() }; };
  assert.deepEqual(lid(), { corners: [30, 30, 30], told: "" });
  for (const n of [1, 3]) { writeFileSync(at, keyed(n)); const { corners, told } = lid(); assert.deepEqual(corners, Array(n + 1).fill(24)); assert.match(told, new RegExp(`Lid has ${n} shape keys? in the asset now and had 2`)); }
  // The same number of them, with normals now.
  writeFileSync(at, keyed(2, true));
  assert.deepEqual(lid(), { corners: Array(5).fill(30), told: "" });
});

test("a file that was made from an older version is told apart from a new edit", () => {
  const s = new Store(project()), old = elsewhere(bytesOf("crate"), p => p.name === "Box" ? roofed(p) : undefined);
  const { sliders } = s.apply(crate, { add: [{ op: "scale", part: "Lid", size: 1.5 }], sliders: [{ step: "1", param: "size", label: "Lid" }] }, {}, "cli");
  const { change, warnings, sliders: kept } = s.replace(crate, old, {});
  assert.deepEqual(change.partsChanged.sort(), ["Box", "Lid"]);
  assert.match(warnings.map(w => w.message).join(), /^Lid is as it was in version 0\. .*--part/);
  assert.ok(sliders.length); assert.deepEqual(kept, [], "the old lid does not go by its slider");
  // Only the part that was changed there.
  s.move(crate, -1);
  const one = s.replace(crate, old, {}, { part: "Box" });
  assert.deepEqual([one.change.partsChanged, one.warnings], [["Box"], []]);
});

test("a file for other programs is not written without the parts that belong in it", () => {
  const dir = project(), s = new Store(dir);
  s.replace(rock, elsewhere(bytesOf("rock"), p => roofed(p)), {});
  assert.ok(existsSync(s.export(rock)[0].path));
  rmSync(join(dir, "edits/parts"), { recursive: true });
  assert.throws(() => new Store(dir).export(rock), LOST);
});

test("saved edits that the game can't show stay in the project", () => {
  const dir = project(), { s, hear, of } = live(dir), { store } = s;
  store.apply(lantern, { add: [{ op: "scale", part: "Lamp", size: 1.5 }] }, {}, "cli");
  store.apply(lantern, MOSS, {}, "cli"); store.apply(lantern, FLAT, {}, "cli");
  const file = readFileSync(store.file(lantern), "utf8");
  for (let copy = 0; copy < 3; copy++) hear(refused(3));
  assert.equal(readFileSync(store.file(lantern), "utf8"), file);
  assert.deepEqual(of("failed").map(m => [m.note, m.message]), Array(3).fill([undefined, "The surface would break"]));
  hear({ t: "undo", key: lantern, at: 0 });
  assert.equal(of("state").at(-1)!.state.version, 2);
  hear(refused(2));
  assert.deepEqual([store.get(lantern).version, store.get(lantern).history.length], [2, 3]);
});

/** Answers every note in two parts, with something happening between them. */
const twice = (early: Plan, full: Plan, between: () => void = () => {}): NoteWriter => ({
  async plan(_ask, _on, tell) { tell?.(early, "Done early."); await null; between(); return { plan: full, said: "Done.", check() {}, repaired: false, ms: {} } satisfies Answer; },
  close() {},
});
const written = (note: number, key = rock): ToTool => ({ t: "note", note, key, text: "bigger, with a sound", place: {}, clicked: {} as Clicked, clickAt: 0, at: 0 });
const noted = (s: Session) => new Promise<{ error?: string }>(done => s.once("noted", done));
const SIZE = [{ step: "1", param: "size", label: "How big" }], SOUND = "I can't add a sound.";

test("what a note has just made is taken back once when the game can't show it, and only then", async () => {
  const dir = project(), { s, hear, of } = live(dir, twice(BIG, { ...BIG, sliders: SIZE })), { store } = s;
  store.apply(rock, FLAT, {}, "cli");
  let over = noted(s);
  hear(written(1));
  await over;
  assert.equal(store.get(rock).version, 2);
  // A new copy that can't show it is no reason to take it from the others.
  hear(refused(2, undefined, rock));
  assert.equal(store.get(rock).version, 2);
  hear(refused(2, 1, rock));
  assert.deepEqual([store.get(rock).version, store.get(rock).history.length], [1, 1]);
  assert.equal(of("state").at(-1)!.state.version, 1, "the game hears what is in force now");
  store.apply(rock, MOSS, {}, "cli");
  hear(refused(2, 1, rock));
  assert.equal(store.get(rock).version, 2, "the same number, but somebody else's");
  // On screen once is good enough.
  over = noted(s);
  hear(written(2));
  await over;
  hear({ t: "shown", key: rock, note: 2, received: 0, applied: 0, frame: 0, build: 0 });
  hear(refused(3, 2, rock));
  assert.equal(store.get(rock).version, 3);
});

test("a note refused before its sliders have come ends with the reason, and is not tried again", async () => {
  const dir = project(), { s, hear, of } = live(dir, twice(BIG, { ...BIG, cannot: SOUND, sliders: SIZE }, () => hear(refused(1, 1, rock)))), over = noted(s);
  hear(written(1));
  assert.match((await over).error!, /surface would break/);
  assert.equal(s.store.get(rock).version, 0);
  assert.ok(!existsSync(s.store.file(rock)));
  assert.equal(of("failed").at(-1)!.note, 1);
});

test("an undo or another edit before the sliders have come stands, and the note is there at most once", async () => {
  // The whole answer is what the first part said, or has a refusal in it that came late.
  for (const full of [{ ...BIG, sliders: SIZE }, { ...BIG, cannot: SOUND, sliders: SIZE }]) {
    const run = async (between: (s: Session, hear: (m: ToTool) => void) => void) => {
      const g = live(project(), twice(BIG, full, () => between(g.s, g.hear))), over = noted(g.s);
      g.hear(written(1));
      assert.equal((await over).error, undefined);
      if (full.cannot) assert.ok(g.of("state").some(m => m.note === 1 && m.cannot === SOUND));
      return g.s.store;
    };
    let store = await run(() => {});
    assert.deepEqual([ids(store), store.get(rock).sliders[0].label], [["scale1"], "How big"]);

    store = await run((_s, hear) => hear({ t: "undo", key: rock, at: 0 }));
    assert.deepEqual([store.get(rock).version, ids(store), store.get(rock).sliders], [0, [], []]);
    store.move(rock, 1);
    assert.equal(store.get(rock).sliders[0].label, "How big", "done again, it has its sliders");

    store = await run(s => new Store(s.store.project).set(rock, "scale1", "size", 1.4, "cli"));
    assert.deepEqual([ids(store), store.get(rock).steps[0].values.size, store.get(rock).sliders[0].label], [["scale1"], 1.4, "How big"]);

    store = await run(s => new Store(s.store.project).apply(rock, FLAT, {}, "cli"));
    assert.deepEqual([ids(store), store.get(rock).sliders[0].label], [["scale1", "flatten1"], "How big"]);
    assert.ok(store.get(rock).sliders.some(x => x.step === "flatten1"), "the other edit keeps its own");

    store = await run(s => new Store(s.store.project).apply(rock, { remove: ["scale1"], add: [{ op: "flatten" }] }, {}, "cli"));
    assert.deepEqual(ids(store), ["flatten1"]);
    assert.ok(store.get(rock).sliders.every(x => x.step === "flatten1"));
  }
});

test("an edit whose files can't be written for other programs is still made once", async () => {
  const dir = project();
  writeFileSync(join(dir, ".threert"), "a file where the folder should be");
  const { s, hear } = live(dir, twice(BIG, { ...BIG, sliders: SIZE })), over = noted(s);
  hear(written(1));
  await over;
  assert.deepEqual(ids(s.store), ["scale1"]);
});

test("the game gets somebody else's edit even when it comes right before an answer about another asset", () => {
  const dir = project(), { s, sent, of, hear, watch } = live(dir), other = new Store(dir);
  for (const k of [rock, crate]) s.store.apply(k, FLAT, {}, "cli");
  watch();
  assert.deepEqual(of("state").map(m => m.state.key).sort(), [crate, rock], "written by a script, not in answer to the game");
  sent.length = 0;
  other.apply(crate, MOSS, {}, "cli");
  hear({ t: "set", key: rock, step: "flatten1", param: "depth", value: 0.5, at: 0 });
  watch();
  assert.deepEqual(of("state").map(m => [m.state.key, m.from, m.state.version]), [[rock, "set", 2], [crate, "cli", 2]], "its own answer is no news");
  // The same asset, written by both before the tool looks.
  sent.length = 0;
  hear({ t: "set", key: crate, step: "flatten1", param: "depth", value: 0.5, at: 0 });
  other.apply(crate, BIG, {}, "cli");
  watch(); watch();
  assert.deepEqual(of("state").map(m => [m.from, m.state.version]), [["set", 3], ["cli", 4]]);
  // One that can't be read holds nothing else up.
  sent.length = 0;
  writeFileSync(s.store.file(crate), CONFLICT);
  other.apply(rock, MOSS, {}, "cli");
  watch(); watch();
  assert.deepEqual(of("state").map(m => m.state.key), [rock]);
  assert.match(of("failed").map(m => m.message).join("\n"), /^edits\/assets-crate\.json can't be read[^\n]*$/);
});

test("undo works in the game when the asset's file is gone", () => {
  const dir = project(), { s, of, hear } = live(dir);
  s.store.apply(rock, FLAT, {}, "cli"); s.store.apply(rock, MOSS, {}, "cli");
  rmSync(join(dir, rock));
  hear({ t: "undo", key: rock, at: 0 });
  assert.deepEqual([of("state").at(-1)!.state.version, of("failed").length], [1, 0]);
});

// ---------------------------------------------------------------------------------------------- building the game

test("a game may import any kind of file", async () => {
  const dir = folder(), kinds = ["webp", "jpeg", "jpg", "png", "gif", "avif", "svg", "woff", "woff2", "ttf", "otf", "glb", "css", "whatever"];
  for (const k of kinds) writeFileSync(join(dir, "a." + k), "not read");
  writeFileSync(join(dir, "main.ts"), kinds.map(k => `import ${k} from "./a.${k}"; console.log(${k});\n`).join("") + 'import data from "./a.json"; import "./more.mts"; console.log(data);');
  writeFileSync(join(dir, "a.json"), "{}");
  writeFileSync(join(dir, "more.mts"), 'import R from "@dimforge/rapier3d-compat"; console.log(R);');
  assert.deepEqual(await packagesOf(join(dir, "main.ts")), ["@dimforge/rapier3d-compat"]);
  writeFileSync(join(dir, "more.mts"), "const = 1;");
  await assert.rejects(packagesOf(join(dir, "main.ts")), /more\.mts/);
});

test("the live build follows the game's tsconfig.json as the ordinary one does", async () => {
  const dir = folder(), write = (name: string, text: string) => { mkdirSync(join(dir, name, ".."), { recursive: true }); writeFileSync(join(dir, name), text); };
  write("tsconfig.json", '{ "compilerOptions": { "target": "ES2020", "jsx": "react-jsx", "jsxImportSource": "mini" } }');
  write("node_modules/mini/package.json", '{ "name": "mini", "type": "module", "exports": { "./jsx-runtime": "./jsx.js" } }');
  write("node_modules/mini/jsx.js", 'export const jsx = tag => "made by mini: " + tag;');
  write("src/enemy.ts", "class Thing { constructor() { this.setup(); } setup() {} }\nexport class Enemy extends Thing { hitPoints!: number; setup() { this.hitPoints = Math.random(); } }");
  write("src/view.tsx", "export const view = <b />;");
  write("src/debug.ts", 'export const debug = process.env.NODE_ENV !== "production" ? "debug panel" : "no panel";');
  write("node_modules/picks/package.json", '{ "name": "picks", "main": "index.js" }');
  write("node_modules/picks/index.js", 'module.exports = process.env.NODE_ENV === "production" ? "fast copy" : "slow copy";');
  write("src/main.ts", 'import { WebGPURenderer } from "three/webgpu"; import { Enemy } from "./enemy.ts"; import { view } from "./view.tsx"; import { debug } from "./debug.ts"; import copy from "picks";\nconsole.log(new Enemy(), view, debug, copy, WebGPURenderer);');
  const { bundleHybridEntry } = await import(resolve(import.meta.dirname, "../../tools/hybrid-entry.ts")) as { bundleHybridEntry(entry: string, opts: object): Promise<string> };
  for (const define of [undefined, gameNames]) {
    const code = await bundleHybridEntry(join(dir, "src/main.ts"), { base: dir, bundler: "esbuild", define });
    assert.match(code, define ? /this\.hitPoints=__live\.random\(\)/ : /this\.hitPoints=Math\.random\(\)/);
    assert.doesNotMatch(code, /[{;}]hitPoints[;}]/, "a field of its own would reset what setup() wrote");
    assert.match(code, /made by mini: /);
    assert.doesNotMatch(code, /React\.createElement/);
    assert.match(code, /no panel/);
    assert.doesNotMatch(code, /debug panel|slow copy/, "a released game's code, also in the editor");
  }
});

test("a missing current version cannot turn the next edit into a rewrite of the history", () => {
  const s = new Store(project());
  s.apply(rock, FLAT, {}, "cli");
  const file = s.file(rock), saved = JSON.parse(readFileSync(file, "utf8"));
  for (const text of [JSON.stringify({ ...saved, current: 9 }), JSON.stringify({ ...saved, versions: [...saved.versions, ...saved.versions] }), ""]) {
    writeFileSync(file, text);
    assert.throws(() => s.apply(rock, BIG, {}, "cli"), /can't be read/);
    assert.equal(readFileSync(file, "utf8"), text);
    assert.equal(s.edited().problems.length, 1);
  }
});

test("a late refusal never deletes another writer's redo", async () => {
  const dir = project(), { s, hear } = live(dir, twice(BIG, BIG)), other = new Store(dir), done = noted(s);
  hear(written(1));
  await done;
  other.apply(rock, FLAT, {}, "cli");
  other.move(rock, -1);
  hear(refused(1, 1, rock));
  assert.deepEqual([other.get(rock).version, other.get(rock).redo], [0, true]);
  other.move(rock, 1);
  assert.deepEqual(ids(other), ["scale1", "flatten1"]);
});

test("a second start leaves the messages of the game that is open already", async () => {
  const dir = folder(), out = join(dir, "out"), message = join(out, "_assets", messageFile(3, 4));
  for (const [path, text] of [[join(dir, "src/main.ts"), 'import { Scene } from "three/webgpu"; new Scene();'], [message, "{}"], [join(out, "live/session"), String(process.pid)]]) { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, text); }
  const s = new Session(await buildLive({ project: dir, out, binary: process.execPath }));
  await assert.rejects(s.start([]), /already open/);
  assert.ok(existsSync(message));
});

test("deleting a list outside the game puts its asset back as it was", () => {
  const { s, sent, of, hello, watch } = live(project());
  s.store.apply(rock, FLAT, {}, "cli");
  s.store.apply(crate, BIG, {}, "cli");
  hello(); watch(); sent.length = 0;
  rmSync(s.store.file(rock));
  watch(); watch();
  assert.deepEqual(of("state").map(({ state }) => [state.key, state.version, state.steps, state.undo, state.redo]), [[rock, 0, [], false, false]]);
});

test("an edits file from somebody else names no file outside the project", () => {
  const dir = project(), s = new Store(dir);
  s.apply(rock, BIG, {}, "cli");
  const good = JSON.parse(readFileSync(s.file(rock), "utf8"));
  for (const bad of [{ asset: "code:x/../../../private.glb" }, { asset: "../private.glb" }, { asset: "/private.glb" }]) {
    writeFileSync(join(dir, "edits/theirs.json"), JSON.stringify({ ...good, ...bad }));
    assert.match(s.edited().problems.map(p => p.message).join(), /not the project's/);
  }
  good.versions[0].steps[0].file = "../../private";
  writeFileSync(s.file(rock), JSON.stringify(good));
  assert.throws(() => s.get(rock), /not the project's/);
});

test("a slider that is moved for one copy stays on the others as well", () => {
  const s = new Store(project());
  s.apply(rock, BIG, {}, "cli");
  s.set(rock, "scale1", "size", 1.7, "slider", undefined, "rock#2");
  assert.deepEqual([...new Set(s.get(rock).sliders.map(r => r.step))], ["scale1", "scale2"]);
});
