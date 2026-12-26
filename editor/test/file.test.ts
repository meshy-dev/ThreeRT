// The file format: what a saved file says, and what makes one unreadable.
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { readEdits, writeEdits, type EditsFile } from "../asset/file.ts";
import { OPERATIONS, type NumberParam } from "../asset/ops.ts";
import { evaluate } from "../asset/plan.ts";
import { Store } from "../asset/store.ts";

const dirs: string[] = [], rock = "assets/rock.glb", crate = "assets/crate.glb", OLD = join(import.meta.dirname, "format-1.json");
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
function project() {
  const dir = mkdtempSync(join(tmpdir(), "edit-file-"));
  dirs.push(dir);
  cpSync(resolve(import.meta.dirname, "../sample/rock-yard/assets"), join(dir, "assets"), { recursive: true });
  return new Store(dir);
}
const old = () => JSON.parse(readFileSync(OLD, "utf8")) as EditsFile;

// format-1.json has every operation and every field, and in its last version the least and the most of every number, every
// choice and every place. It is only ever added to: games have files like it.
test("a file that was once written can always be read", () => {
  const text = readFileSync(OLD, "utf8"), file = readEdits(text, "format-1.json"), { steps } = file.versions[1];
  assert.equal(writeEdits(old()), text);
  assert.partialDeepStrictEqual(file, old());
  assert.deepEqual([...new Set(steps.map(s => s.op))].sort(), Object.keys(OPERATIONS).sort());
  const s = project();
  cpSync(OLD, s.file(crate));
  assert.deepEqual(s.edited(), { keys: [crate], problems: [] });
  const { model, warnings } = evaluate(s.source(crate).model, s.get(crate).steps);
  assert.deepEqual(warnings, []);
  assert.ok(model.parts.every(p => p.position.every(Number.isFinite)));
});

test("the old file has all that the catalogue allows, so nothing can be taken out of it", () => {
  const ends = old().versions[2].steps;
  for (const [op, { where, params }] of Object.entries(OPERATIONS)) {
    const mine = ends.filter(s => s.op === op), values = (k: string) => mine.map(s => s.values[k]);
    assert.deepEqual(where.filter(w => !mine.some(s => s.where === w)), [], `${op}: a place that format-1.json does not have yet`);
    for (const [k, p] of Object.entries(params)) for (const v of p.kind === "number" ? [p.min, p.max] : p.kind === "choice" ? p.choices : []) assert.ok(values(k).includes(v), `${op}.${k}: add a step with ${v} to format-1.json`);
  }
});

test("a file says all that was saved, with each step on a line of its own", () => {
  const s = project();
  s.apply(crate, { add: [{ op: "taper", part: "Box", top: 0.5 }, { op: "cover", with: "moss", where: "top" }] }, {}, { note: "narrow and green" });
  s.apply(crate, { add: [{ op: "push", distance: -0.02 }, { op: "lean" }] }, { at: [0, 0.4, 0.2], facing: [0, 0, 1] });
  s.move(crate, -1);
  const text = readFileSync(s.file(crate), "utf8"), file = readEdits(text, "x");
  assert.equal(writeEdits(file), text);
  assert.deepEqual([file.format, file.asset, file.source.length, file.current, file.versions.map(v => [v.id, v.by, v.note, v.steps.length])], [1, crate, 64, 1, [[1, "cli", "narrow and green", 2], [2, "cli", undefined, 4]]]);
  assert.match(text, /\n {3}"steps": \[\n {4}\{"id":"taper1".*\},\n {4}\{"id":"cover1".*\}\n {3}\]/);
});

/** The old file with something else in it. */
function changed(change: (file: any, step: (op: string) => any) => void) {
  const file = old();
  change(file, op => file.versions[1].steps.find(s => s.op === op)!);
  return JSON.stringify(file);
}
const refused = (text: string) => { try { readEdits(text, "some.json"); } catch (e) { return (e as Error).message; } throw new Error("accepted " + text.slice(0, 200)); };

test("a file that can't be read in full is refused by name, with what is wrong in it", () => {
  const cases: [string, RegExp][] = [
    ["", /JSON/], ["{", /JSON/], ["null", /the file is null and has to be an object/], ["[]", /the file is \[\] and has to be an object/], ["{}", /format is missing/],
    [changed(f => { delete f.format; }), /it has no format number/],
    [changed(f => { f.format = "1"; }), /format is "1" and has to be a whole number/],
    [changed(f => { delete f.asset; }), /asset is missing/],
    ...["../rock.glb", "a/../../rock.glb", "a\\..\\..\\rock.glb", "/etc/rock.glb", "\\\\host\\rock.glb", "c:/rock.glb", ""].map((asset): [string, RegExp] => [changed(f => { f.asset = asset; }), /asset is ".*" and has to be a path in the project/]),
    [changed(f => { f.source = 5; }), /source is 5 and has to be a SHA-256/],
    [changed(f => { f.current = 9; }), /current is 9, and it has no such version, only 1, 2, 3/],
    [changed(f => { f.current = -1; }), /current is -1 and has to be a whole number from 0 up/],
    [changed(f => { f.versions = {}; }), /versions is \{\} and has to be a list/],
    [changed(f => { f.versions[1].id = 1; }), /its versions have the numbers 1, 1, 3, and each has to be higher.*new numbers.*into current/],
    [changed(f => { f.versions.reverse(); }), /its versions have the numbers 3, 2, 1/],
    [changed(f => { f.versions[0].by = "me"; }), /versions\[0\]\.by is "me" and has to be cli/],
    [changed((_, s) => { s("taper").id = s("flatten").id; }), /version 2 has two steps called flatten1/],
    [changed((_, s) => { s("scale").values.height = 1e9; }), /versions\[1\]\.steps\[1\]\.values\.height is 1000000000 and has to be 0\.\d+ to \d+/],
    [changed((_, s) => { s("scale").values.height = null; }), /values\.height is null/],
    [changed((_, s) => { delete s("scale").values.height; }), /values\.height is missing/],
    [changed((_, s) => { s("cover").values.with = "lava"; }), /values\.with is "lava" and has to be moss/],
    [changed((_, s) => { s("recolor").values.color = "red"; }), /values\.color is "red" and has to be a colour such as/],
    [changed((_, s) => { s("flatten").where = "all"; }), /where is "all" and has to be top/],
    [changed((_, s) => { delete s("push").at; }), /\.at is missing/],
    [changed((_, s) => { s("flatten").above = 2; }), /above is 2 and has to be from 0 to 1/],
    [changed((_, s) => { s("flatten").up = [0, 1]; }), /up is \[0,1\] and has to be 3 numbers/],
    [changed((_, s) => { s("flatten").up = [0, 0, 0]; }), /up is \[0,0,0\] and has to be 3 numbers that are not all 0/],
    [changed((_, s) => { s("flatten").above = 0.95; }), /above is 0\.95 and has to be less than below, which is 0\.95/],
    [changed((_, s) => { delete s("push").facing; }), /\.facing is missing/],
    [changed((_, s) => { s("finish").below = 0.5; }), /below is there, and finish has none/],
    [changed((_, s) => { s("flatten").seed = 0.5; }), /seed is 0\.5/],
  ];
  for (const [text, says] of cases) {
    const said = refused(text);
    assert.match(said, says);
    assert.match(said, /^edits\/some\.json can't be read: .*Nothing was changed\./);
    assert.ok(!said.includes("\n") && said.length < 400, said);
  }
  // Names that every object has are no operations and no fields.
  for (const op of ["constructor", "__proto__", "toString"]) assert.match(refused(changed((_, s) => { s("scale").op = op; })), /has no operation/);
  assert.match(refused(readFileSync(OLD, "utf8").replace('"seed"', '"__proto__": {}, "seed"')), /does not know .*__proto__/);
});

test("a file from a newer ThreeRT says so, and stays as it is", () => {
  assert.match(refused('{"format":2,"what":"ever"}'), /it has format 2, and this ThreeRT reads format 1\..*If a newer ThreeRT wrote it, update this one\./);
  for (const change of [(f: any) => { f.look = 1; }, (f: any) => { f.versions[0].look = 1; }, (_: any, s: any) => { s("scale").look = 1; }, (_: any, s: any) => { s("scale").values.depth = 1; }, (f: any) => { f.copies = {}; }])
    assert.match(refused(changed(change)), /this ThreeRT does not know [\w.[\]"#]+\..*If a newer ThreeRT wrote it, update this one/);
  assert.match(refused(changed((_, s) => { s("scale").op = "bend"; })), /has no operation "bend" \(versions\[1\]\.steps\[1\]\.op\)\..*If a newer ThreeRT wrote it, update this one/);
  const s = project(), text = '{"format":2}\n';
  s.apply(rock, { add: [{ op: "flatten" }] });
  writeFileSync(s.file(rock), text);
  for (const go of [() => s.get(rock), () => s.move(rock, -1), () => s.apply(rock, { add: [{ op: "flatten" }] }), () => s.set(rock, "flatten1", "depth", 0.5), () => s.handOut(rock, s.project)]) assert.throws(go, /If a newer ThreeRT wrote it/);
  assert.equal(readFileSync(s.file(rock), "utf8"), text);
  // Such as after a crash of the computer, or a merge that went wrong. It is not the same as no file.
  writeFileSync(s.file(rock), "");
  assert.throws(() => s.apply(rock, { add: [{ op: "flatten" }] }), /can't be read/);
  assert.equal(readFileSync(s.file(rock), "utf8"), "");
});

test("a mark before the text, as some editors on Windows leave it, does no harm", () => {
  const text = readFileSync(OLD, "utf8");
  assert.deepEqual(readEdits("\uFEFF" + text, "x"), readEdits(text, "x"));
});

test("what could not be read again is never saved", () => {
  const s = project();
  s.apply(rock, { add: [{ op: "flatten" }] });
  const was = readFileSync(s.file(rock), "utf8");
  assert.throws(() => s.apply(rock, { add: [{ op: "scale" }] }, {}, { note: 5 as never }), /note is 5 and has to be a text/);
  assert.equal(readFileSync(s.file(rock), "utf8"), was);
  // Whatever a plan can say is something that a file can.
  for (const [op, o] of Object.entries(OPERATIONS)) for (const end of ["min", "max"] as const) {
    const values = Object.fromEntries(Object.entries(o.params).map(([k, p]) => [k, p.kind === "number" ? (p as NumberParam)[end] : p.kind === "choice" ? p.choices.at(-1)! : "#FFaa00"]));
    for (const where of o.where) assert.doesNotThrow(() => s.apply(rock, { add: [{ op, where, ...values }] }, { at: [0, 0.5, 0], facing: [0, 1, 0] }, { dry: true }), `${op} ${where} ${end}`);
  }
});

test("a lost target cannot silently turn a saved step into a different one", () => {
  for (const op of ["push", "flatten", "cover"]) {
    const file = changed((_, s) => { delete s(op).where; });
    assert.throws(() => readEdits(file, "crate.json"), /where is missing/);
  }
});
