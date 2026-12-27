// Drafts: several writers at one, the names of their files, what is broken, and git.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { Drafts, writeNew } from "../asset/draft.ts";
import { loadModel, type Vec3 } from "../asset/model.ts";
import { OPERATIONS } from "../asset/ops.ts";
import { applyPlan, evaluate, PlanError, type Plan } from "../asset/plan.ts";
import { bytesOf } from "./samples.ts";

const dirs: string[] = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
function folder() {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "edit-draft-")));
  dirs.push(dir);
  return dir;
}
function project() {
  const dir = folder();
  cpSync(resolve(import.meta.dirname, "../sample/rock-yard/assets"), join(dir, "assets"), { recursive: true });
  return dir;
}
const rock = "assets/rock.glb", crate = "assets/crate.glb";
const WET: Plan = { add: [{ op: "finish", shine: 0.9 }] }, RED: Plan = { add: [{ op: "recolor", color: "#aa3311" }] }, BIG: Plan = { add: [{ op: "scale", size: 1.5 }] };
const ids = (s: Drafts, key = rock) => s.get(key).steps.map(x => x.id);
/** Runs `f` once, inside the next call of a method. */
function during(object: object, method: string, f: () => void) {
  const o = object as Record<string, (...a: unknown[]) => unknown>, real = o[method];
  o[method] = function (...a) { o[method] = real; f(); return real.apply(this, a); };
}

// ---------------------------------------------------------------------------------------------- several writers

test("somebody else's edit between reading and writing is built on, not lost", () => {
  const dir = project(), one = new Drafts(dir), two = new Drafts(dir);
  // `source` is read after the list and before the new one is written.
  during(one, "source", () => two.apply(rock, WET));
  assert.equal(one.apply(rock, RED).version, 2);
  assert.deepEqual(ids(one), ["finish1", "recolor1"]);
  during(one, "commit", () => two.apply(rock, BIG));
  one.set(rock, "finish1", "shine", 0.5);
  assert.deepEqual(ids(two), ["finish1", "recolor1", "scale1"]);
  assert.equal(two.get(rock).steps[0].values.shine, 0.5);
});

test("an expected version is checked when the change is written, not only before the work", () => {
  const dir = project(), one = new Drafts(dir), two = new Drafts(dir);
  during(one, "source", () => two.apply(rock, WET));
  assert.throws(() => one.apply(rock, RED, { expect: 0 }), /version 1, not 0/);
  assert.deepEqual(ids(one), ["finish1"]);
  during(one, "commit", () => two.apply(rock, RED));
  assert.throws(() => one.set(rock, "finish1", "shine", 0.5, { expect: 1 }), /version 2, not 1/);
  assert.throws(() => one.move(rock, -1, 1), /version 2, not 1/);
  assert.equal(one.get(rock).version, 2);
  assert.deepEqual(readdirSync(one.folder), [".gitignore", "assets-rock.json"], "nothing is left lying around");
});

test("the last look at the file and its replacement are one step for other processes, and a lock that stays is named", t => {
  const dir = project(), one = new Drafts(dir), lock = one.file(rock) + ".lock", locked: boolean[] = [], o = one as unknown as { text(key: string): string }, real = o.text;
  o.text = function (key) { locked.push(existsSync(lock)); return real.call(this, key); };
  one.apply(rock, WET);
  assert.deepEqual(locked, [false, true]);
  // One that a crash has left could be somebody's new one a moment later, so nobody takes it away, however old it is.
  writeFileSync(lock, "");
  utimesSync(lock, 1, 1);
  let now = 0;
  const clock = t.mock.method(performance, "now", () => now += 1000);
  assert.throws(() => one.apply(rock, RED), ({ message }: Error) => /Nothing was changed\. Try again, and if this stays, delete /.test(message) && message.endsWith(lock));
  clock.mock.restore();
  assert.deepEqual([ids(one), readdirSync(one.folder)], [["finish1"], [".gitignore", "assets-rock.json", "assets-rock.json.lock"]]);
  rmSync(lock);
  one.apply(rock, RED);
  assert.deepEqual([ids(one), readdirSync(one.folder)], [["finish1", "recolor1"], [".gitignore", "assets-rock.json"]]);
});

test("somebody who never stops writing makes an edit fail, not wait for ever", () => {
  const dir = project(), one = new Drafts(dir), two = new Drafts(dir), real = one.source.bind(one);
  let n = 0;
  one.source = key => { two.apply(rock, { add: [{ op: "scale", size: 1 + ++n / 100 }] }); return real(key); };
  assert.throws(() => one.apply(rock, RED), /changed by somebody else/);
  assert.ok(!ids(two).includes("recolor1"));
});

test("somebody with the same process number, as in another container, does not get into a file that is being written", () => {
  const s = new Drafts(project()), theirs = () => writeFileSync(`${s.file(rock)}.${process.pid}.tmp`, "theirs");
  // Between the text and the look whether somebody else was quicker.
  during(s, "text", () => during(s, "text", theirs));
  s.apply(rock, BIG);
  assert.deepEqual(ids(new Drafts(s.project)), ["scale1"]);
});

test("a write that fails leaves nothing behind", () => {
  const s = new Drafts(project());
  // Something that can't be written over is suddenly in the way.
  during(s, "text", () => during(s, "text", () => mkdirSync(join(s.file(rock), "in the way"), { recursive: true })));
  assert.throws(() => s.apply(rock, WET));
  assert.deepEqual(readdirSync(s.folder), [".gitignore", "assets-rock.json"]);
});

test("of two exports to one new name at the same moment, one is refused", t => {
  const path = join(folder(), "out/rock-v1.glb"), [ours, theirs] = [new Uint8Array([1, 2, 3]), Buffer.from("theirs")], { writeFileSync: write } = fs;
  const refused = (code: string) => () => { throw Object.assign(new Error(code), { code }); };
  // Somebody else is done just when our file has been written under the name that it has until it is complete.
  const mock = t.mock.method(fs, "writeFileSync", (...a: Parameters<typeof write>) => { write(...a); write(path, theirs); });
  syncBuiltinESMExports();
  assert.throws(() => writeNew(path, ours), /rock-v1\.glb is there already, with something else in it\. Nothing was written/);
  mock.mock.restore(); syncBuiltinESMExports();
  assert.deepEqual([readFileSync(path), readdirSync(join(path, ".."))], [theirs, ["rock-v1.glb"]]);
  // The same again is no harm, and a disk that knows no links takes a file as well.
  writeNew(path, theirs);
  const link = t.mock.method(fs, "linkSync", refused("ENOTSUP"));
  syncBuiltinESMExports();
  assert.throws(() => writeNew(path, ours), /is there already/);
  rmSync(path);
  writeNew(path, ours);
  link.mock.restore(); syncBuiltinESMExports();
  assert.deepEqual([new Uint8Array(readFileSync(path)), readdirSync(join(path, ".."))], [ours, ["rock-v1.glb"]]);
});

// ---------------------------------------------------------------------------------------------- names

test("a file has one key, however it is typed", t => {
  const dir = project(), s = new Drafts(dir), link = join(folder(), "link");
  for (const name of ["rock", "rock.glb", rock, "./" + rock, "assets/../assets/rock.glb", join(dir, rock), "assets-rock"]) assert.equal(s.resolveKey(name), rock, name);
  if (existsSync(join(dir, "assets/ROCK.GLB"))) assert.equal(s.resolveKey("assets/Rock.glb"), rock);
  else t.diagnostic("this disk tells upper from lower case");
  symlinkSync(dir, link, "junction");
  assert.equal(s.resolveKey(join(link, rock)), rock);
  assert.equal(new Drafts(link).resolveKey(join(dir, rock)), rock);
  mkdirSync(join(dir, "game/assets"), { recursive: true });
  cpSync(join(dir, crate), join(dir, "game", crate));
  const inner = new Drafts(join(dir, "game"));
  for (const name of ["../" + rock, join(dir, rock)]) assert.throws(() => inner.resolveKey(name), /is not in the project/);
  assert.equal(inner.resolveKey("crate"), crate);
  // Behind a link, the key is the name that the list of assets shows.
  const linked = folder(), outside = join(folder(), "stone.glb");
  mkdirSync(join(linked, "real"));
  cpSync(join(dir, rock), join(linked, "real/rock.glb"));
  symlinkSync(join(linked, "real"), join(linked, "assets"), "junction");
  const behind = new Drafts(linked);
  for (const name of ["rock", rock, "real/rock.glb", join(linked, "real/rock.glb")]) assert.equal(behind.resolveKey(name), rock, name);
  try { cpSync(join(dir, rock), outside); symlinkSync(outside, join(dir, "assets/stone.glb")); } catch { t.diagnostic("no links to files here"); }
  if (existsSync(join(dir, "assets/stone.glb"))) for (const name of ["stone", "assets/stone.glb"]) assert.equal(s.resolveKey(name), "assets/stone.glb");
  // Edits whose file is gone can still be named by its path.
  s.apply(rock, WET);
  rmSync(join(dir, rock));
  assert.equal(s.resolveKey("./" + rock), rock);
  cpSync(join(dir, crate), join(dir, "crate.glb"));
  s.apply("crate.glb", WET);
  rmSync(join(dir, "crate.glb"));
  assert.equal(s.resolveKey("crate.glb"), "crate.glb", "a whole path wins over the same name in assets");
});

test("a project that is all one folder of assets has only its own, and also those in a linked folder", () => {
  const dir = project(), s = new Drafts(dir), all = s.glbs();
  for (const f of ["node_modules/some/models", ".git/x", ".threert/work", "sub/node_modules/some", "sub/.old"]) { mkdirSync(join(dir, f), { recursive: true }); cpSync(join(dir, rock), join(dir, f, "rock.glb")); }
  for (const f of ["stone.GLB", "sub/moss.glb"]) cpSync(join(dir, rock), join(dir, f));
  assert.deepEqual(s.glbs("."), [...all, "stone.GLB", "sub/moss.glb"].sort());
  assert.equal(s.resolveKey("rock", "."), rock);
  assert.deepEqual(s.glbs("nowhere"), []);
  const far = folder();
  cpSync(join(dir, rock), join(far, "far.glb"));
  symlinkSync(far, join(dir, "sub/link"), "junction");
  assert.deepEqual(s.glbs("sub"), ["sub/link/far.glb", "sub/moss.glb"]);
});

test("every asset has a draft and an exported file of its own", () => {
  const dir = project(), s = new Drafts(dir), names = ["岩", "木", "my rock", "my-rock", "a/b", "a-b", "a_b", "été"];
  mkdirSync(join(dir, "assets/a"));
  const keys = names.map(n => `assets/${n}.glb`);
  for (const k of keys) cpSync(join(dir, rock), join(dir, k));
  cpSync(join(dir, rock), join(dir, "map.glb"));
  keys.push("map.glb");
  for (const k of keys) s.apply(k, WET);
  assert.equal(new Set(keys.map(k => s.file(k).toLowerCase())).size, keys.length);
  assert.equal(new Set(keys.map(k => s.finished(k).name.toLowerCase())).size, keys.length);
  assert.deepEqual(s.edited().problems, []);
  assert.deepEqual(s.edited().keys.sort(), [...keys].sort());
  assert.equal(s.file(rock), join(dir, ".threert/edit/assets-rock.json"), "a plain name stays readable");
});

test("a name that can be spelled in two ways is one asset", () => {
  const dir = project(), s = new Drafts(dir), typed = "assets/F\u00e4sser.glb", dots = typed.normalize("NFD"), mixed = "assets/Mo\u0308bel/T\u00fcr.glb", door = mixed.normalize("NFC");
  mkdirSync(join(dir, "assets/Mo\u0308bel"));
  for (const f of [dots, mixed]) cpSync(join(dir, crate), join(dir, f));
  assert.deepEqual(s.glbs().filter(k => /sser|T.*r\.glb/.test(k)).sort(), [typed, door].sort());
  for (const name of [typed, dots, "F\u00e4sser", "Fa\u0308sser.glb", join(dir, dots)]) assert.equal(s.resolveKey(name), typed);
  for (const key of [typed, door]) { s.apply(key, RED); assert.deepEqual(ids(s, key), ["recolor1"]); }
  assert.deepEqual([s.edited().problems, s.edited().keys.sort()], [[], [typed, door].sort()]);
});

test("an asset whose name changes from lower to upper case keeps its draft where both are one file", t => {
  // The second one's draft has a hash in its name.
  for (const [was, name, end = "glb"] of [["rock", "Rock"], ["my-rock", "My-Rock"], ["rock", "rock", "GLB"], ["my-rock", "my-rock", "GLB"]]) {
    const dir = project(), s = new Drafts(dir), old = `assets/${was}.glb`, now = `assets/${name}.${end}`;
    renameSync(join(dir, rock), join(dir, old));
    s.apply(old, WET);
    renameSync(join(dir, old), join(dir, now));
    if (!existsSync(join(dir, old))) {
      // There the two are two assets, and each has its own draft.
      cpSync(join(dir, now), join(dir, old));
      s.apply(now, RED);
      assert.deepEqual([ids(s, old), ids(s, now), s.edited(s.glbs()).keys.sort()], [["finish1"], ["recolor1"], [now, old].sort()]);
      t.diagnostic("this disk tells upper from lower case");
      continue;
    }
    assert.deepEqual([s.resolveKey(name), s.resolveKey(old), ids(s, now)], [now, now, ["finish1"]]);
    assert.deepEqual(s.edited(s.glbs()), { keys: [now], problems: [] });
    assert.deepEqual([s.apply(now, RED).version, s.move(now, -1), ids(s, now), s.edited().keys], [2, 1, ["finish1"], [now]]);
    // The folder can be spelled in another way than the project says. That is no second asset.
    renameSync(join(dir, "assets"), join(dir, "Assets"));
    assert.deepEqual([s.resolveKey(name), ids(s, now), s.edited(s.glbs()).keys], [now, ["finish1"], [now]]);
  }
});

test("no name leads out of the project", () => {
  const dir = project(), inner = new Drafts(join(dir, "assets"));
  for (const key of ["../assets/rock.glb", "sub/../../assets/rock.glb", "..\\assets\\rock.glb", join(dir, rock), "C:\\rock.glb"]) {
    for (const go of [() => inner.source(key), () => inner.apply(key, WET)]) assert.throws(go, /is not in the project/, key);
  }
  assert.ok(!existsSync(inner.folder));
  // A file that says so itself, as one from somebody else could.
  const s = new Drafts(dir);
  s.apply(rock, WET);
  writeFileSync(join(s.folder, "rock-00000000.json"), readFileSync(s.file(rock), "utf8").replace(rock, "../rock.glb"));
  assert.match(s.edited().problems[0].message, /Its asset is "\.\.\/rock\.glb", which is no path in the project/);
});

// ---------------------------------------------------------------------------------------------- what is broken

test("whatever a plan can say, a draft can hold and give back", () => {
  const s = new Drafts(project()), up: Vec3 = [0, 0, 1];
  for (const [op, o] of Object.entries(OPERATIONS)) for (const end of ["min", "max"] as const) for (const part of ["Rock", undefined]) {
    const values = Object.fromEntries(Object.entries(o.params).map(([k, p]) => [k, p.kind === "number" ? p[end] : "#FFaa00"]));
    assert.doesNotThrow(() => s.apply(rock, { add: [{ op, part, ...values }] }, { ...(o.upright && { up }), dry: true }), `${op} ${end}`);
  }
  s.apply(rock, BIG, { up, note: "“Bigger”, they said" });
  const { steps } = s.apply(rock, { change: [{ step: "scale1", height: 2 }] });
  assert.deepEqual(steps, [{ id: "scale1", op: "scale", values: { size: 1.5, height: 2, width: 1 }, up }]);
  assert.deepEqual(new Drafts(s.project).get(rock), { key: rock, version: 2, steps, history: [{ id: 1, note: "“Bigger”, they said", steps: ["scale1"], current: false }, { id: 2, note: undefined, steps: ["scale1"], current: true }] });
});

test("a draft that is not as this ThreeRT makes it is refused with the reason and stays as it is", () => {
  const s = new Drafts(project()), file = s.file(rock);
  s.apply(rock, { add: [{ op: "scale", size: 2 }, { op: "recolor", color: "#aa3311" }] });
  s.apply(rock, WET);
  const good = readFileSync(file, "utf8"), changed = (f: (draft: any, big: any, wet: any) => void) => { const d = JSON.parse(good), [big, , wet] = d.versions[1].steps; f(d, big, wet); return JSON.stringify(d); };
  const cases: [string, RegExp][] = [
    ["", /JSON/], ["{", /JSON/], ["<<<<<<< HEAD\n{}\n=======\n", /JSON/], ["null", /Its asset is undefined/], ["[]", /Its asset is undefined/], ["5", /Its asset is undefined/],
    [changed(d => { d.asset = crate; }), /It is the draft of assets\/crate\.glb, which belongs in assets-crate\.json/],
    [changed(d => { delete d.source; }), /no source/], [changed(d => { d.versions = {}; }), /no list of versions/],
    [changed(d => { d.versions[1].id = 1; }), /a number higher than the one before/], [changed(d => { d.versions.reverse(); }), /a number higher/], [changed(d => { d.versions[0] = null; }), /a number higher/],
    [changed(d => { d.versions[0].steps = "none"; }), /a list of steps/], [changed(d => { d.current = 9; }), /There is no version 9/], [changed(d => { delete d.current; }), /There is no version undefined/],
    [changed(d => { d.look = 1; }), /a field that this ThreeRT does not know/], [changed(d => { d.versions[0].look = 1; }), /a field that this ThreeRT does not know/],
    [changed((_, b) => { b.op = "bend"; }), /scale1: There is no operation "bend"/], [changed((_, b) => { b.op = "constructor"; }), /There is no operation "constructor"/],
    [changed((_, b) => { b.values.size = 1e9; }), /scale1: size is 1000000000\. Allowed: 0\.1/], [changed((_, b) => { b.values.turns = 1; }), /scale has no value called "turns"/], [changed((_, b) => { b.look = 1; }), /scale has no value called "look"/],
    [changed((_, _b, w) => { w.above = 0.9; }), /finish1: finish has no value called "above"/], [changed((_, b) => { b.part = 5; }), /The object has no part 5/],
    ...[(b: any) => { delete b.values.size; }, (b: any) => { b.values.size = null; }, (b: any) => { b.part = ""; }, (b: any) => { b.up = [0, 0, 0]; }, (b: any) => { b.up = [0, 1]; }, (b: any) => { b.up = [0, null, 1]; }, (b: any) => { delete b.up; }].map((f): [string, RegExp] => [changed((_, b) => f(b)), /scale1: This ThreeRT makes no such step/]),
    [changed((_, b, w) => { w.id = b.id; }), /scale1: This ThreeRT makes no such step/], [changed((_, b) => { delete b.id; }), /step 1: This ThreeRT makes/],
    [changed(d => { d.versions[0].steps[0] = null; }), /step 1: There is no operation undefined/], [good.replace('"up"', '"__proto__": {}, "up"'), /scale has no value called "__proto__"/],
  ];
  for (const [text, says] of cases) {
    writeFileSync(file, text);
    for (const go of [() => s.get(rock), () => s.apply(rock, WET)]) assert.throws(go, ({ message }: Error) => {
      assert.match(message, says);
      assert.ok(message.startsWith(`The draft ${file} can't be read. `) && message.endsWith(" Nothing was changed, and the asset itself is as it was. Delete that file to start again from the asset.") && !message.includes("\n"), message);
      return true;
    }, text);
    assert.equal(readFileSync(file, "utf8"), text);
  }
  rmSync(file);
  assert.equal(s.apply(rock, WET).version, 1);
});

test("what could not be read again is never saved", () => {
  const s = new Drafts(project());
  s.apply(rock, WET);
  const was = readFileSync(s.file(rock), "utf8");
  assert.throws(() => s.apply(rock, BIG, { note: 5 as never }), /can't be read/);
  assert.equal(readFileSync(s.file(rock), "utf8"), was);
});

test("an edit that makes something larger than a file can say is refused", () => {
  const s = new Drafts(project()), add = Array.from({ length: 30 }, () => ({ op: "scale", size: 5, height: 5, width: 5 }));
  // The sprout has a skeleton, and its size is in a node.
  for (const key of [rock, "assets/sprout.glb"]) {
    assert.throws(() => s.apply(key, { add }), /A part gets too large for a file|would break the surface of Sprout/);
    assert.throws(() => s.apply(key, { add: add.slice(0, 28) }), /The edit would break the surface of (Rock|Sprout)/);
    assert.equal(s.apply(key, { add: add.slice(0, 5) }).version, 1);
  }
});

test("git never takes a draft, whatever the project's own rules say", () => {
  const dir = project(), s = new Drafts(dir), git = (...args: string[]) => execFileSync("git", ["-c", "core.excludesFile=", ...args], { cwd: dir, encoding: "utf8" });
  s.apply(rock, WET, { dry: true }); s.get(rock); s.edited();
  assert.ok(!existsSync(join(dir, ".threert")), "looking leaves no files");
  git("init", "-q");
  writeFileSync(join(dir, ".gitignore"), "!.threert/\n!.threert/edit/\n!*.json\n");
  s.apply(rock, WET);
  assert.equal(readFileSync(join(s.folder, ".gitignore"), "utf8"), "*\n");
  git("add", "-A");
  assert.deepEqual(git("ls-files").split("\n").filter(f => !f.startsWith("assets/")), [".gitignore", ""]);
  assert.equal(git("status", "--porcelain", "-uall").match(/threert/), null);
  // One that is gone comes back with the next change, and so does one that a full disk has left empty.
  for (const spoil of [() => rmSync(join(s.folder, ".gitignore")), () => writeFileSync(join(s.folder, ".gitignore"), "")]) {
    spoil();
    s.apply(rock, RED);
    assert.equal(readFileSync(join(s.folder, ".gitignore"), "utf8"), "*\n");
  }
});

test("a renamed asset or a broken draft is named and leaves the others alone", () => {
  const dir = project(), s = new Drafts(dir);
  for (const k of [rock, crate]) { s.apply(k, WET); s.apply(k, RED); }
  renameSync(join(dir, crate), join(dir, "assets/box.glb"));
  assert.deepEqual(ids(s, crate), ["finish1", "recolor1"]);
  assert.equal(s.move(crate, -1), 1, "undo needs no source file");
  assert.throws(() => s.apply(crate, RED), /source file of assets\/crate.glb is gone/);
  // Such as after a crash of the computer. It is not the same as no draft.
  writeFileSync(s.file(rock), "");
  assert.deepEqual(s.edited().keys, [crate]);
  assert.match(s.edited().problems[0].message, /^The draft .*assets-rock\.json can't be read/);
  for (const go of [() => s.get(rock), () => s.move(rock, -1), () => s.apply(rock, WET), () => s.set(rock, "finish1", "shine", 0.5), () => s.finished(rock)]) assert.throws(go, /assets-rock\.json can't be read/);
  assert.equal(readFileSync(s.file(rock), "utf8"), "");
  assert.equal(s.resolveKey("box"), "assets/box.glb");
  assert.equal(s.move(crate, -1), 0);
});

test("the source file counts as changed only when it has changed", () => {
  const dir = project(), s = new Drafts(dir);
  assert.equal(s.changedSource(rock), false);
  s.apply(rock, WET);
  assert.equal(s.changedSource(rock), false);
  cpSync(join(dir, crate), join(dir, rock));
  assert.equal(s.changedSource(rock), true);
  // Without an edit nothing runs on the new file, and the next one is made for it.
  s.move(rock, -1);
  assert.equal(s.changedSource(rock), false);
  s.apply(rock, BIG);
  assert.equal(s.changedSource(rock), false);
  // One that is replaced while the first edit is worked out is another one than the edit was made for.
  s.move(rock, -1);
  during(s, "commit", () => cpSync(join(dir, "assets/lantern.glb"), join(dir, rock)));
  s.apply(rock, BIG);
  assert.equal(s.changedSource(rock), true);
});

test("a step whose part is gone from the file warns and changes nothing", () => {
  const model = loadModel(bytesOf("lantern")), names = model.parts.map(p => p.name);
  for (const add of [{ op: "scale", size: 1.5 }, { op: "glow" }, { op: "recolor", color: "#ff0000" }]) {
    const steps = applyPlan([], { add: [{ ...add, part: "Lamp" }, { op: "scale", size: 2 }] }, names);
    const without = { ...model, parts: model.parts.filter(p => p.name !== "Lamp") };
    const { model: now, warnings } = evaluate(without, steps);
    assert.deepEqual(warnings.map(w => w.step), [steps[0].id]);
    assert.match(warnings[0].message, /no part Lamp any more/);
    assert.deepEqual(now.parts[0].position, evaluate(without, steps.slice(1)).model.parts[0].position);
    assert.match(evaluate({ parts: [], skipped: [] }, steps.slice(1)).warnings.map(w => w.message).join(), /^the file has no parts any more[^,]*, so this step changed nothing$/);
  }
});

test("a plan with an unknown field, or that is no plan, is refused with an example that works", () => {
  const steps = applyPlan([], WET, ["Rock"]);
  const bad: [unknown, RegExp][] = [
    [{ add: [{ op: "glow" }], chnage: [{ step: "nope" }], removes: ["zzz"] }, /"chnage" or "removes".*Allowed: add, change, remove/s],
    [{ op: "glow" }, /single step.*add/s], [[{ op: "glow" }], /not a list.*add/s], [null, /not null/], ["glow", /not "glow"/], [undefined, /not undefined/],
    [{ change: [null] }, /change 1: A change has to be an object/], [{ remove: "finish1" }, /remove has to be a list/],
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
  const s = new Drafts(project()), size = (size: number, dry = false) => s.apply(rock, { change: [{ step: "scale1", size }] }, { dry });
  s.apply(rock, BIG);
  size(2);
  s.move(rock, -1);
  for (const dry of [true, false]) assert.equal(size(1.5, dry).changed, false);
  assert.equal(s.apply(rock, { change: [{ step: "scale1", size: 2 }, { step: "scale1", size: 1.5 }] }).changed, false);
  assert.deepEqual([s.get(rock).version, s.get(rock).history.map(v => v.id)], [1, [1, 2]]);
});
