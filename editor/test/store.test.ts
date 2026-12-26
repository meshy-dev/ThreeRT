// The edits folder of a project: several writers in it, the names of its files, and what is broken.
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { loadModel } from "../asset/model.ts";
import { applyPlan, evaluate, PlanError, type Plan } from "../asset/plan.ts";
import { Store } from "../asset/store.ts";
import { bytesOf } from "./samples.ts";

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
  during(one, "source", () => two.apply(rock, FLAT));
  assert.equal(one.apply(rock, MOSS).version, 2);
  assert.deepEqual(ids(one), ["flatten1", "cover1"]);
  during(one, "commit", () => two.apply(rock, BIG));
  one.set(rock, "flatten1", "depth", 0.5);
  assert.deepEqual(ids(two), ["flatten1", "cover1", "scale1"]);
  assert.equal(two.get(rock).steps[0].values.depth, 0.5);
});

test("an expected version is checked when the change is written, not only before the work", () => {
  const dir = project(), one = new Store(dir), two = new Store(dir);
  during(one, "source", () => two.apply(rock, FLAT));
  assert.throws(() => one.apply(rock, MOSS, {}, { expect: 0 }), /version 1, not 0/);
  assert.deepEqual(ids(one), ["flatten1"]);
  during(one, "commit", () => two.apply(rock, MOSS));
  assert.throws(() => one.set(rock, "flatten1", "depth", 0.5, { expect: 1 }), /version 2, not 1/);
  assert.throws(() => one.move(rock, -1, 1), /version 2, not 1/);
  assert.equal(one.get(rock).version, 2);
  assert.deepEqual(readdirSync(join(dir, "edits")), ["assets-rock.json"], "nothing is left lying around");
});

test("the last look at the file and its replacement are one step for other processes, and a crash blocks nobody", () => {
  const dir = project(), one = new Store(dir), lock = one.file(rock) + ".lock", locked: boolean[] = [], o = one as unknown as { text(key: string): string }, real = o.text;
  o.text = function (key) { locked.push(existsSync(lock)); return real.call(this, key); };
  one.apply(rock, FLAT);
  assert.deepEqual(locked, [false, true]);
  writeFileSync(lock, "");
  const old = Date.now() / 1000 - 60;
  utimesSync(lock, old, old);
  one.apply(rock, MOSS);
  assert.deepEqual(ids(one), ["flatten1", "cover1"]);
  assert.deepEqual(readdirSync(join(dir, "edits")), ["assets-rock.json"]);
});

test("somebody who never stops writing makes an edit fail, not wait for ever", () => {
  const dir = project(), one = new Store(dir), two = new Store(dir), real = one.source.bind(one);
  let n = 0;
  one.source = key => { two.apply(rock, { add: [{ op: "scale", size: 1 + ++n / 100 }] }); return real(key); };
  assert.throws(() => one.apply(rock, MOSS), /changed by somebody else/);
  assert.ok(!ids(two).includes("cover1"));
});

test("somebody with the same process number, as in another container, does not get into a file that is being written", () => {
  const s = new Store(project()), theirs = () => writeFileSync(`${s.file(rock)}.${process.pid}.tmp`, "theirs");
  // Between the text and the look whether somebody else was quicker.
  during(s, "text", () => during(s, "text", theirs));
  s.apply(rock, BIG);
  assert.deepEqual(ids(new Store(s.project)), ["scale1"]);
});

test("a write that fails leaves nothing behind", () => {
  const s = new Store(project());
  // Something that can't be written over is suddenly in the way.
  during(s, "text", () => during(s, "text", () => mkdirSync(join(s.file(rock), "in the way"), { recursive: true })));
  assert.throws(() => s.apply(rock, FLAT));
  assert.deepEqual(readdirSync(s.folder), ["assets-rock.json"]);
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
  s.apply(rock, FLAT);
  rmSync(join(dir, rock));
  assert.equal(s.resolveKey("./" + rock), rock);
  cpSync(join(dir, crate), join(dir, "crate.glb"));
  s.apply("crate.glb", FLAT);
  rmSync(join(dir, "crate.glb"));
  assert.equal(s.resolveKey("crate.glb"), "crate.glb", "a whole path wins over the same name in assets");
});

test("every asset has an edits file and edited files of its own", () => {
  const dir = project(), s = new Store(dir), names = ["岩", "木", "my rock", "my-rock", "a/b", "a-b", "a_b", "été"];
  mkdirSync(join(dir, "assets/a"));
  const keys = names.map(n => `assets/${n}.glb`);
  for (const k of keys) cpSync(join(dir, rock), join(dir, k));
  cpSync(join(dir, rock), join(dir, "map.glb"));
  keys.push("map.glb");
  for (const k of keys) s.apply(k, FLAT);
  assert.equal(new Set(keys.map(k => s.file(k).toLowerCase())).size, keys.length);
  assert.equal(new Set(keys.map(k => s.handOut(k, join(dir, "out")).path.toLowerCase())).size, keys.length);
  assert.deepEqual(s.edited().problems, []);
  assert.deepEqual(s.edited().keys.sort(), [...keys].sort());
  assert.equal(s.file(rock), join(dir, "edits/assets-rock.json"), "a plain name stays readable");
});

test("a name that can be spelled in two ways is one asset", () => {
  const dir = project(), s = new Store(dir), typed = "assets/F\u00e4sser.glb", dots = typed.normalize("NFD"), mixed = "assets/Mo\u0308bel/T\u00fcr.glb", door = mixed.normalize("NFC");
  mkdirSync(join(dir, "assets/Mo\u0308bel"));
  for (const f of [dots, mixed]) cpSync(join(dir, crate), join(dir, f));
  assert.deepEqual(s.glbs().filter(k => /sser|T.*r\.glb/.test(k)).sort(), [typed, door].sort());
  for (const name of [typed, dots, "F\u00e4sser", "Fa\u0308sser.glb", join(dir, dots)]) assert.equal(s.resolveKey(name), typed);
  for (const key of [typed, door]) { s.apply(key, MOSS); assert.deepEqual(ids(s, key), ["cover1"]); }
  assert.deepEqual([s.edited().problems, s.edited().keys.sort()], [[], [typed, door].sort()]);
});

test("no name leads out of the project", () => {
  const dir = project(), inner = new Store(join(dir, "assets"));
  for (const key of ["../assets/rock.glb", "sub/../../assets/rock.glb", "..\\assets\\rock.glb", join(dir, rock), "C:\\rock.glb"]) {
    for (const go of [() => inner.source(key), () => inner.apply(key, FLAT)]) assert.throws(go, /is not in the project/, key);
  }
  assert.ok(!existsSync(inner.folder));
  // A file that says so itself, as one from somebody else could.
  const s = new Store(dir);
  s.apply(rock, FLAT);
  const text = readFileSync(s.file(rock), "utf8"), file = join(dir, "edits/rock-00000000.json");
  writeFileSync(file, text.replace(rock, "../rock.glb"));
  assert.match(s.edited().problems[0].message, /asset is "\.\.\/rock\.glb" and has to be a path in the project/);
});

// ---------------------------------------------------------------------------------------------- what is broken

const CONFLICT = '<<<<<<< HEAD\n{"asset":"assets/rock.glb"}\n=======\n';

test("a renamed asset or a broken edits file is named and leaves the others alone", () => {
  const dir = project(), s = new Store(dir);
  for (const k of [rock, crate]) { s.apply(k, FLAT); s.apply(k, MOSS); }
  renameSync(join(dir, crate), join(dir, "assets/box.glb"));
  assert.deepEqual(ids(s, crate), ["flatten1", "cover1"]);
  assert.equal(s.move(crate, -1), 1, "undo needs no source file");
  assert.throws(() => s.apply(crate, MOSS), /source file of assets\/crate.glb is gone/);
  writeFileSync(s.file(rock), CONFLICT);
  assert.deepEqual(s.edited().keys, [crate]);
  assert.match(s.edited().problems[0].message, /^edits\/assets-rock\.json can't be read/);
  assert.throws(() => s.get(rock), /edits\/assets-rock\.json can't be read/);
  assert.throws(() => s.apply(rock, FLAT), /can't be read/);
  assert.equal(readFileSync(s.file(rock), "utf8"), CONFLICT);
  assert.equal(s.resolveKey("box"), "assets/box.glb");
  writeFileSync(s.file(rock), "[]");
  assert.match(s.edited().problems[0].message, /assets-rock\.json can't be read: the file is \[\] and has to be an object/);
  assert.equal(s.move(crate, -1), 0);
});

test("the source file counts as changed only when it has changed", () => {
  const dir = project(), s = new Store(dir);
  assert.equal(s.changedSource(rock), false);
  s.apply(rock, FLAT);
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
});

test("a plan with an unknown field, or that is no plan, is refused with an example that works", () => {
  const steps = applyPlan([], FLAT, ["Rock"]);
  const bad: [unknown, RegExp][] = [
    [{ add: [{ op: "flatten" }], chnage: [{ step: "nope" }], removes: ["zzz"] }, /"chnage" or "removes".*Allowed: add, change, remove/s],
    [{ op: "flatten" }, /single step.*add/s], [[{ op: "flatten" }], /not a list.*add/s], [null, /not null/], ["flatten", /not "flatten"/], [undefined, /not undefined/],
    [{ change: [null] }, /change 1: A change has to be an object/], [{ remove: "flatten1" }, /remove has to be a list/],
  ];
  for (const [plan, says] of bad) try { applyPlan(steps, plan as Plan, ["Rock"]); assert.fail("accepted " + JSON.stringify(plan)); } catch (e) {
    assert.ok(e instanceof PlanError, String(e));
    assert.match(e.message, says);
    const x = e.problems[0].example as Plan & { step?: string };
    assert.doesNotThrow(() => applyPlan(steps, x.step ? { change: [x as { step: string }] } : x, ["Rock"]), JSON.stringify(x));
  }
  assert.doesNotThrow(() => applyPlan(steps, { add: undefined, remove: [] }, ["Rock"]));
});

test("a change that changes nothing makes no version, and drops none that was undone", () => {
  const s = new Store(project()), size = (size: number, dry = false) => s.apply(rock, { change: [{ step: "scale1", size }] }, {}, { dry });
  s.apply(rock, BIG);
  size(2);
  s.move(rock, -1);
  for (const dry of [true, false]) assert.equal(size(1.5, dry).changed, false);
  assert.deepEqual([s.get(rock).version, s.get(rock).history.map(v => v.id)], [1, [1, 2]]);
});
