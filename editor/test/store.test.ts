// The edits folder of a project: several writers in it, the names of its files, what is broken, and work that comes back
// from another program.
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { after, test } from "node:test";
import { describe } from "../asset/describe.ts";
import { GlbWriter, readGLB } from "../asset/glb.ts";
import { loadModel } from "../asset/model.ts";
import { applyPlan, evaluate, PlanError, type Plan } from "../asset/plan.ts";
import { Store } from "../asset/store.ts";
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
const rock = "assets/rock.glb", crate = "assets/crate.glb";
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
});

test("an expected version is checked when the change is written, not only before the work", () => {
  const dir = project(), one = new Store(dir), two = new Store(dir);
  during(one, "source", () => two.apply(rock, FLAT, {}, "cli"));
  assert.throws(() => one.apply(rock, MOSS, {}, "cli", undefined, false, 0), /version 1, not 0/);
  assert.deepEqual(ids(one), ["flatten1"]);
  during(one, "commit", () => two.apply(rock, MOSS, {}, "cli"));
  assert.throws(() => one.set(rock, "flatten1", "depth", 0.5, { expect: 1 }), /version 2, not 1/);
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

test("a write that fails leaves nothing behind", () => {
  const back = elsewhere(bytesOf("crate"), p => p.name === "Lid" ? roofed(p) : undefined), one = new Store(project()), two = new Store(project()), parts = join(two.folder, "parts");
  const file = one.replace(crate, back, {}).steps[0].file + ".glb";
  // Something is in the way that can't be written over.
  mkdirSync(join(parts, file, "in the way"), { recursive: true });
  assert.throws(() => two.replace(crate, back, {}));
  assert.deepEqual([readdirSync(parts), readdirSync(two.folder)], [[file], ["parts"]]);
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
  cpSync(join(dir, crate), join(dir, "crate.glb"));
  s.apply("crate.glb", FLAT, {}, "cli");
  rmSync(join(dir, "crate.glb"));
  assert.equal(s.resolveKey("crate.glb"), "crate.glb", "a whole path wins over the same name in assets");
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
  assert.equal(new Set(keys.flatMap(k => s.handOut(k, join(dir, "out")).map(f => f.path.toLowerCase()))).size, keys.length);
  assert.deepEqual(s.edited().problems, []);
  assert.deepEqual(s.edited().keys.sort(), [...keys].sort());
  assert.equal(s.file(rock), join(dir, "edits/assets-rock.json"), "a plain name stays readable");
  assert.throws(() => s.source("code:Tür"), /source file of code:Tür is gone: .*made/);
});

test("a name that can be spelled in two ways is one asset", () => {
  const dir = project(), s = new Store(dir), typed = "assets/F\u00e4sser.glb", dots = typed.normalize("NFD"), mixed = "assets/Mo\u0308bel/T\u00fcr.glb", door = mixed.normalize("NFC");
  mkdirSync(join(dir, "assets/Mo\u0308bel"));
  for (const f of [dots, mixed]) cpSync(join(dir, crate), join(dir, f));
  assert.deepEqual(s.glbs().filter(k => /sser|T.*r\.glb/.test(k)).sort(), [typed, door].sort());
  for (const name of [typed, dots, "F\u00e4sser", "Fa\u0308sser.glb", join(dir, dots)]) assert.equal(s.resolveKey(name), typed);
  // Copies are called after their file, and by one spelling as well.
  s.noteCopies(typed, [1, 2].map(n => ({ id: `Fa\u0308sser#${n}`, up: [0, 1, 0] })));
  assert.deepEqual(s.place(typed, ["Fa\u0308sser#1"]).on, ["F\u00e4sser#1"]);
  for (const key of [typed, door]) { s.apply(key, MOSS, {}, "cli"); assert.deepEqual(ids(s, key), ["cover1"]); }
  assert.deepEqual([s.edited().problems, s.edited().keys.sort()], [[], [typed, door].sort()]);
});

test("no name leads out of the project", () => {
  const dir = project(), inner = new Store(join(dir, "assets"));
  for (const key of ["../assets/rock.glb", "sub/../../assets/rock.glb", "..\\assets\\rock.glb", join(dir, rock), "C:\\rock.glb"]) {
    for (const go of [() => inner.source(key), () => inner.apply(key, FLAT, {}, "cli")]) assert.throws(go, /is not in the project/, key);
  }
  assert.ok(!existsSync(inner.folder));
  // A file that says so itself, as one from somebody else could.
  const s = new Store(dir);
  s.apply(rock, FLAT, {}, "cli");
  const text = readFileSync(s.file(rock), "utf8"), file = join(dir, "edits/rock-00000000.json");
  writeFileSync(file, text.replace(rock, "../rock.glb"));
  assert.match(s.edited().problems[0].message, /asset is "\.\.\/rock\.glb" and has to be a path in the project/);
});

// ---------------------------------------------------------------------------------------------- what is broken

const CONFLICT = '<<<<<<< HEAD\n{"asset":"assets/rock.glb"}\n=======\n';

test("a copy's name in an edits file leads out of no folder, and no two copies share a file", () => {
  const dir = project(), s = new Store(dir), out = join(dir, "deep/out"), names = ["/../../../evil#1", "rock#2", "rock-2", "rock 2#1", "..\\\\evil#3", "rock1#23", "rock12#3"];
  s.apply(rock, BIG, {}, "cli");
  // The names come from a file that somebody else has made.
  const list = JSON.parse(readFileSync(s.file(rock), "utf8")), [version] = list.versions, [step] = version.steps;
  version.steps = names.map((name, i) => ({ ...step, id: "scale" + (i + 1), on: [name], values: { ...step.values, size: 1.1 + i / 10 } }));
  writeFileSync(s.file(rock), JSON.stringify(list));
  const files = s.handOut(rock, out).map(f => f.path);
  assert.equal(new Set(files.map(f => f.toLowerCase())).size, names.length);
  assert.deepEqual(readdirSync(out).sort(), files.map(f => relative(out, f)).sort());
  assert.deepEqual(readdirSync(join(dir, "deep")), ["out"]);
  assert.ok(files.includes(join(out, "assets-rock-v1-rock2.glb")), files.join());
});

test("a renamed asset or a broken edits file is named and leaves the others alone", () => {
  const dir = project(), s = new Store(dir);
  for (const k of [rock, crate]) { s.apply(k, FLAT, {}, "cli"); s.apply(k, MOSS, {}, "cli"); }
  renameSync(join(dir, crate), join(dir, "assets/box.glb"));
  assert.deepEqual(ids(s, crate), ["flatten1", "cover1"]);
  assert.equal(s.move(crate, -1), 1, "undo needs no source file");
  assert.throws(() => s.apply(crate, MOSS, {}, "cli"), /source file of assets\/crate.glb is gone/);
  writeFileSync(s.file(rock), CONFLICT);
  assert.deepEqual(s.edited().keys, [crate]);
  assert.match(s.edited().problems[0].message, /^edits\/assets-rock\.json can't be read/);
  assert.throws(() => s.get(rock), /edits\/assets-rock\.json can't be read/);
  assert.throws(() => s.apply(rock, FLAT, {}, "cli"), /can't be read/);
  assert.equal(readFileSync(s.file(rock), "utf8"), CONFLICT);
  assert.equal(s.resolveKey("box"), "assets/box.glb");
  writeFileSync(s.file(rock), "[]");
  assert.match(s.edited().problems[0].message, /assets-rock\.json can't be read: the file is \[\] and has to be an object/);
  // What the game showed last is only a memory of it.
  mkdirSync(join(dir, ".threert/edit"), { recursive: true });
  writeFileSync(join(dir, ".threert/edit/copies.json"), CONFLICT);
  assert.equal(s.move(crate, -1), 0);
  assert.deepEqual(s.copies(crate), []);
  assert.throws(() => s.place(crate, ["crate#1"]), /no copy crate#1. None of its copies is known/);
  s.noteCopies(crate, [{ id: "crate#1", up: [0, 1, 0] }]);
  assert.deepEqual(s.place(crate, ["crate#1"]).on, ["crate#1"]);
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
  assert.doesNotThrow(() => applyPlan(steps, { add: undefined, sliders: [] }, ["Rock"]));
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
  assert.deepEqual([s.get(rock).version, s.get(rock).history.at(-1)!.id > at], [at, true]);
});

test("a slider that is no slider is refused, and one for a number that is not there is named", () => {
  const s = new Store(project()), add = [{ op: "flatten" }], go = (sliders: unknown) => s.apply(rock, { add, sliders } as Plan, {}, "cli", undefined, true);
  assert.throws(() => go([5]), /slider 1: A slider has to be an object.*For example/s);
  assert.throws(() => go([{ step: "1", param: "depth", label: 5 }]), /label is 5, which is no text/);
  assert.match(go([{ step: "zz", param: "nope" }]).warnings[0].message, /no number "nope" in a new or changed step "zz"/);
  assert.deepEqual(go([{ step: "1", param: "depth" }]).warnings, []);
  const six = ["amount", "patchy", "thickness"].map(param => ({ step: "cover", param })).concat(["amount", "grain", "jagged"].map(param => ({ step: "roughen", param })));
  const { sliders, warnings } = s.apply(rock, { add: [{ op: "cover" }, { op: "roughen" }], sliders: six }, {}, "cli", undefined, true);
  assert.deepEqual([sliders.length, warnings.filter(w => w.step === "sliders").map(w => w.message)], [5, ["An edit has 5 sliders at most, so roughen1.jagged gets none."]]);
});

// ---------------------------------------------------------------------------------------------- copies, and other programs

test("one file for copies that differ is refused, with the copies that it can be for", () => {
  const s = new Store(project()), file = elsewhere(bytesOf("rock"), p => roofed(p));
  s.noteCopies(rock, ["rock#1", "rock#2", "rock#3"].map(id => ({ id, up: [0, 1, 0] })));
  s.apply(rock, BIG, { on: ["rock#2"] }, "cli");
  assert.throws(() => s.replace(rock, file, {}), /rock#1 and rock#2 and rock#3 do not look the same now.*--copy rock#1,rock#3, or --copy rock#2/);
  assert.equal(s.get(rock).version, 1);
  assert.deepEqual(s.replace(rock, file, { on: ["rock#1", "rock#3"] }).steps.map(x => x.on), [["rock#2"], ["rock#1", "rock#3"]]);
});

test("copies that only stand in different ways share a file, and one that is out of sight keeps its own edits", () => {
  const s = new Store(project()), file = elsewhere(bytesOf("rock"), p => roofed(p)), see = (...n: number[]) => s.noteCopies(rock, n.map(i => ({ id: `rock#${i}`, up: i === 2 ? [1, 0, 0] : [0, 1, 0] })));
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
  const s = new Store(project()), file = elsewhere(bytesOf("rock"), p => roofed(p)), see = (...n: number[]) => s.noteCopies(rock, n.map(i => ({ id: `rock#${i}`, up: [0, 1, 0] })));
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
  // Many edits while somebody works on a part, or one that has been undone and is no version any more.
  s.apply(crate, { add: [{ op: "scale", part: "Lid", size: 1.2 }] }, {}, "cli");
  const { path, bytes } = hand(), { version } = s.get(crate);
  for (let i = 0; i < 8; i++) s.apply(crate, { change: [{ step: "scale1", size: 1.3 + i / 10 }] }, {}, "cli");
  assert.match(told(s.replace(crate, elsewhere(bytes, tall("Box")), {})), new RegExp(`^Lid is as it was in version ${version}\\.`));
  s.move(crate, -1); s.set(crate, "scale1", "size", 2.5);
  const undone = hand().bytes; s.move(crate, -1); s.set(crate, "scale1", "size", 2.6);
  assert.match(told(s.replace(crate, elsewhere(undone, tall("Box")), {})), /^Lid is as it was when it was exported before\./);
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
  assert.match(told(s.replace(crate, theirs, {}, { dry: true })), /^assets\/crate\.glb has been changed since it was exported\. .*what is new in Lid and Box there is gone\. Take over only .*--part/);
  assert.equal(told(s.replace(crate, theirs, {}, { part: "Box", dry: true })), "");
  assert.equal(told(s.replace(crate, high(hand(), "Box"), {})), "", "exported again");
});

test("what is remembered of an export are the steps in its files, whatever is done meanwhile", () => {
  const dir = project(), one = new Store(dir), two = new Store(dir), work = join(dir, "work");
  one.apply(crate, { add: [{ op: "scale", part: "Lid", size: 1.2 }] }, {}, "cli");
  const o = one as unknown as { finished(...a: unknown[]): unknown }, real = o.finished;
  o.finished = function (...a) { const done = real.apply(this, a); two.set(crate, "scale1", "size", 1.3); return done; };
  const theirs = bytesIn(one.handOut(crate, work)[0].path);
  o.finished = real;
  for (let i = 0; i < 7; i++) one.set(crate, "scale1", "size", 1.4 + i / 10);
  assert.match(told(one.replace(crate, high(theirs, "Box"), {})), /^Lid is as it was in version 1\./);
  assert.throws(() => one.handOut(crate, work, 1), /is at version \d+, not 1/);
});

test("two exports at the same time are both remembered", () => {
  const dir = project(), one = new Store(dir), two = new Store(dir), work = join(dir, "work");
  one.apply(crate, { add: [{ op: "scale", part: "Lid", size: 1.2 }] }, {}, "cli"); one.set(crate, "scale1", "size", 1.3);
  during(one, "finished", () => two.handOut(crate, work));
  one.handOut(rock, work);
  const theirs = bytesIn(join(work, "assets-crate-v2.glb")); one.move(crate, -1); one.set(crate, "scale1", "size", 2);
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
  const lid = () => { const { model, warnings } = evaluate(s.source(crate).model, s.get(crate).steps), p = model.parts.find(p => p.name === "Lid")!; s.handOut(crate, join(s.project, "out")); return { corners: [p.position.length, ...p.targets.flatMap(t => Object.values(t).map(d => d.length))].map(n => n / 3), told: warnings.map(w => w.message).join() }; };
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
  assert.ok(existsSync(s.handOut(rock, join(dir, "out"))[0].path));
  rmSync(join(dir, "edits/parts"), { recursive: true });
  assert.throws(() => new Store(dir).handOut(rock, join(dir, "out")), /edits\/parts\/\w+\.glb is not there, and replace1 takes its parts from it\. Bring it back/);
});

test("somebody with the same process number, as in another container, does not get into a file that is being written", () => {
  const s = new Store(project()), theirs = () => writeFileSync(`${s.file(rock)}.${process.pid}.tmp`, "theirs");
  // Between the text and the look whether somebody else was quicker.
  during(s, "text", () => during(s, "text", theirs));
  s.apply(rock, BIG, {}, "cli");
  assert.deepEqual(ids(new Store(s.project)), ["scale1"]);
});

test("an export has the shape of the copies that nobody has named", () => {
  const s = new Store(project()), out = folder();
  s.noteCopies(rock, [{ id: "rock#1", up: [0, 1, 0] }]);
  s.apply(rock, BIG, {}, "cli");
  s.apply(rock, { remove: ["scale1"] }, s.place(rock, ["rock#1"]), "cli");
  assert.deepEqual(s.handOut(rock, out).map(f => [relative(out, f.path), f.copies]), [["assets-rock-v2-rock1.glb", ["rock#1"]], ["assets-rock-v2.glb", ["the others"]]]);
});

test("the sliders after a change to one copy belong to that copy", () => {
  const s = new Store(project());
  s.noteCopies(rock, ["rock#1", "rock#2"].map(id => ({ id, up: [0, 1, 0] })));
  s.apply(rock, BIG, {}, "cli");
  const { sliders } = s.apply(rock, { change: [{ step: "scale1", size: 2 }], sliders: [{ step: "1", param: "size", label: "This rock" }] }, s.place(rock, ["rock#2"]), "note");
  assert.equal(sliders[0].step, "scale2");
  assert.ok(sliders.every(q => q.step === "scale2"));
  assert.deepEqual(s.apply(rock, { remove: ["scale1"] }, s.place(rock, ["rock#1"]), "note").sliders, []);
});
