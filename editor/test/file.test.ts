// The file format: what a saved file says, what makes one unreadable, and what it keeps of an asset's copies.
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { readEdits, writeEdits, type EditsFile } from "../asset/file.ts";
import { OPERATIONS, type NumberParam, type Param } from "../asset/ops.ts";
import { applyPlan, evaluate } from "../asset/plan.ts";
import { Store, type CopyInfo } from "../asset/store.ts";
import { bytesOf, elsewhere, roofed } from "./samples.ts";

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
// choice and every place. It is only ever added to: games have files like it. A new value of an operation comes in new
// steps, and those that are there stay without it.
test("a file that was once written can always be read", () => {
  const text = readFileSync(OLD, "utf8"), file = readEdits(text, "format-1.json"), { steps } = file.versions[1];
  assert.equal(writeEdits(old()), text);
  assert.partialDeepStrictEqual(file, old());
  assert.deepEqual([...new Set(steps.map(s => s.op))].sort(), Object.keys(OPERATIONS).sort());
  const s = project();
  cpSync(OLD, s.file(crate));
  assert.deepEqual(s.edited(), { keys: [crate], problems: [] });
  const { model, warnings } = evaluate(s.source(crate).model, s.get(crate).steps, "crate#2");
  assert.deepEqual(warnings.map(w => w.step), ["replace1"], "only the file with parts is not there");
  assert.ok(model.parts.every(p => p.position.every(Number.isFinite)));
});

test("a file from before an operation had a value means what it did then", t => {
  const { params } = OPERATIONS.flatten, text = readFileSync(OLD, "utf8"), tilt: Param = { kind: "number", unit: "degrees", min: -45, max: 45, default: 20, step: 1, doc: "" };
  t.after(() => { delete params.tilt; });
  params.tilt = tilt;
  assert.throws(() => readEdits(text, "x"), /values\.tilt is missing/, "the catalogue has to say what it was before");
  params.tilt = { ...tilt, before: 0 };
  const { steps } = readEdits(text, "x").versions[1], next = applyPlan(steps, { change: [{ step: "flatten1", depth: 0.2 }], add: [{ op: "flatten" }] }, ["Box", "Lid"]);
  assert.deepEqual([steps[0], next[0], next.at(-1)!].map(s => s.values.tilt), [0, 0, 20], "only a new step has the default");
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
  s.apply(crate, { add: [{ op: "taper", part: "Box", top: 0.5 }, { op: "cover", with: "moss", where: "top" }], sliders: [{ step: "1", param: "top", label: "Upper end" }] }, {}, "cli", "narrow and green");
  s.apply(crate, { add: [{ op: "push", distance: -0.02 }, { op: "lean" }, { op: "move", right: 1.5, turn: 90 }] }, { at: [0, 0.4, 0.2], facing: [0, 0, 1] }, "cli");
  s.replace(crate, elsewhere(bytesOf("crate"), p => p.name === "Lid" ? roofed(p) : undefined), {}, { part: "Lid" });
  s.move(crate, -1);
  const text = readFileSync(s.file(crate), "utf8"), file = readEdits(text, "x");
  assert.equal(writeEdits(file), text);
  assert.deepEqual([file.format, file.asset, file.source.length, file.current, file.versions.map(v => [v.id, v.by, v.note, v.steps.length])], [1, crate, 64, 2, [[1, "cli", "narrow and green", 2], [2, "cli", undefined, 5], [3, "cli", undefined, 6]]]);
  assert.deepEqual(file.versions[2].steps, [...s.get(crate).steps, { ...file.versions[2].steps[5], op: "replace" }]);
  assert.match(text, /\n {3}"steps": \[\n {4}\{"id":"taper1".*\},\n {4}\{"id":"cover1".*\}\n {3}\],\n {3}"sliders": \[\n {4}\{"step":"taper1","param":"top","label":"Upper end"\}/);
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
    ...["../rock.glb", "a/../../rock.glb", "a\\..\\..\\rock.glb", "/etc/rock.glb", "\\\\host\\rock.glb", "c:/rock.glb", "code:", ""].map((asset): [string, RegExp] => [changed(f => { f.asset = asset; }), /asset is ".*" and has to be a path in the project/]),
    [changed(f => { f.source = 5; }), /source is 5 and has to be a SHA-256/],
    [changed(f => { f.current = 9; }), /current is 9, and it has no such version, only 1, 2, 3/],
    [changed(f => { f.current = -1; }), /current is -1 and has to be a whole number from 0 up/],
    [changed(f => { f.versions = {}; }), /versions is \{\} and has to be a list/],
    [changed(f => { f.versions[1].id = 1; }), /its versions have the numbers 1, 1, 3, and each has to be higher.*new numbers.*into current/],
    [changed(f => { f.versions.reverse(); }), /its versions have the numbers 3, 2, 1/],
    [changed(f => { f.versions[0].by = "me"; }), /versions\[0\]\.by is "me" and has to be note, slider or cli/],
    [changed(f => { delete f.versions[0].sliders; }), /versions\[0\]\.sliders is missing/],
    [changed(f => { f.versions[1].sliders[0].mid = "1"; }), /versions\[1\]\.sliders\[0\]\.mid is "1" and has to be a number/],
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
    [changed(f => { f.versions[0].sliders[0].step = "scale1"; }), /version 1 has a slider for scale1\.amount, and no such number/],
    [changed(f => { f.versions[1].sliders[0].param = "constructor"; }), /version 2 has a slider for move1\.constructor, and no such number/],
    [changed((_, s) => { s("flatten").on = "crate#1"; }), /on is "crate#1" and has to be a list/],
    [changed((_, s) => { s("flatten").seed = 0.5; }), /seed is 0\.5/],
    [changed((_, s) => { delete s("replace").file; }), /\.file is missing/],
    [changed((_, s) => { s("replace").file = "../../assets/rock"; }), /file is ".*" and has to be the name of a file in edits\/parts/],
    [changed((_, s) => { s("scale").file = "0123456789abcdef"; }), /steps\[1\]\.file is there, and scale has none/],
    [changed((_, s) => { s("scale").thing = s("move").thing; }), /steps\[1\]\.thing is there, and scale has none/],
    [changed((_, s) => { s("move").thing.about = [1, 2]; }), /thing\.about is \[1,2\] and has to be 3 numbers/],
    [changed(f => { f.copies["crate#1"].at = [1]; }), /copies\["crate#1"\]\.at is \[1\] and has to be 3 numbers/],
    [changed(f => { f.copies["crate#1"].shared = false; }), /copies\["crate#1"\]\.shared is false and has to be true, or left out/],
    [changed((_, s) => { s("move").thing.others[1] = 4; }), /thing\.others\[1\] is 4 and has to be 3 numbers/],
    [changed((_, s) => { s("move").thing.others.pop(); }), /thing\.others is .* and has to be 2 places/],
    [changed((_, s) => { s("move").thing.nth = 12; }), /thing\.nth is 12 and has to be less than of, which is 12/],
    [changed((_, s) => { delete s("move").thing.nth; }), /thing is one of many instances, which needs nth, of, at and others/],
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
  for (const change of [(f: any) => { f.look = 1; }, (f: any) => { f.versions[0].look = 1; }, (_: any, s: any) => { s("scale").look = 1; }, (_: any, s: any) => { s("scale").values.depth = 1; }, (_: any, s: any) => { s("move").thing.look = 1; }, (f: any) => { f.copies["crate#1"].look = 1; }])
    assert.match(refused(changed(change)), /this ThreeRT does not know [\w.[\]"#]+\..*If a newer ThreeRT wrote it, update this one/);
  assert.match(refused(changed((_, s) => { s("scale").op = "bend"; })), /has no operation "bend" \(versions\[1\]\.steps\[1\]\.op\)\..*If a newer ThreeRT wrote it, update this one/);
  const s = project(), text = '{"format":2}\n';
  s.apply(rock, { add: [{ op: "flatten" }] }, {}, "cli");
  writeFileSync(s.file(rock), text);
  for (const go of [() => s.get(rock), () => s.move(rock, -1), () => s.apply(rock, { add: [{ op: "flatten" }] }, {}, "cli"), () => s.set(rock, "flatten1", "depth", 0.5), () => s.replace(rock, bytesOf("rock"), {}), () => s.handOut(rock, s.project)]) assert.throws(go, /If a newer ThreeRT wrote it/);
  assert.equal(readFileSync(s.file(rock), "utf8"), text);
  // Such as after a crash of the computer, or a merge that went wrong. It is not the same as no file.
  writeFileSync(s.file(rock), "");
  assert.throws(() => s.apply(rock, { add: [{ op: "flatten" }] }, {}, "cli"), /can't be read/);
  assert.equal(readFileSync(s.file(rock), "utf8"), "");
});

test("a mark before the text, as some editors on Windows leave it, does no harm", () => {
  const text = readFileSync(OLD, "utf8");
  assert.deepEqual(readEdits("\uFEFF" + text, "x"), readEdits(text, "x"));
});

test("what could not be read again is never saved", () => {
  const s = project();
  s.apply(rock, { add: [{ op: "flatten" }] }, {}, "cli");
  const was = readFileSync(s.file(rock), "utf8");
  assert.throws(() => s.apply(rock, { add: [{ op: "scale" }] }, { on: [""] }, "cli"), /on\[0\] is "" and has to be a name\. Nothing was changed/);
  assert.throws(() => s.apply(rock, { add: [{ op: "scale" }] }, {}, "cli", 5 as never), /note is 5 and has to be a text/);
  assert.equal(readFileSync(s.file(rock), "utf8"), was);
  // Whatever a plan can say is something that a file can.
  for (const [op, o] of Object.entries(OPERATIONS)) if (!o.file) for (const end of ["min", "max"] as const) {
    const values = Object.fromEntries(Object.entries(o.params).map(([k, p]) => [k, p.kind === "number" ? (p as NumberParam)[end] : p.kind === "choice" ? p.choices.at(-1)! : "#FFaa00"]));
    for (const where of o.where) assert.doesNotThrow(() => s.apply(rock, { add: [{ op, where, ...values }] }, { at: [0, 0.5, 0], facing: [0, 1, 0] }, "cli", undefined, true), `${op} ${where} ${end}`);
  }
});

const copy = (n: number, more: Partial<CopyInfo> = {}): CopyInfo => ({ id: `rock#${n}`, up: [0, 1, 0], at: [n, 0.5, 0], size: [1, 1, 1], ...more });
const saved = (s: Store) => readEdits(readFileSync(s.file(rock), "utf8"), "x").copies;

test("a file says what each copy is known by once a step is for some of them only", () => {
  const s = project(), BIG = { add: [{ op: "scale", size: 1.5 }] };
  s.noteCopies(rock, [copy(2, { up: [1, 0, 0] }), copy(1), copy(10, { at: undefined })]);
  assert.deepEqual(s.copies(rock).map(c => c.id), ["rock#1", "rock#2", "rock#10"]);
  s.apply(rock, BIG, {}, "cli");
  assert.equal(saved(s), undefined);
  s.apply(rock, BIG, s.place(rock, ["rock#2"]), "cli");
  const all = { "rock#1": { at: [1, 0.5, 0], size: [1, 1, 1] }, "rock#2": { up: [1, 0, 0], at: [2, 0.5, 0], size: [1, 1, 1] }, "rock#10": { size: [1, 1, 1] } };
  assert.deepEqual(saved(s), all);
  // Somebody else has the file and not what the game showed here.
  rmSync(join(s.project, ".threert"), { recursive: true });
  assert.deepEqual(s.place(rock, ["rock#2"]), { up: [1, 0, 0], ups: {}, on: ["rock#2"] });
  s.move(rock, -1);
  assert.deepEqual(saved(s), all, "an undo can be undone");
  // The game shows other ones next time. What is known of the others stays.
  s.noteCopies(rock, [copy(1, { at: [7, 0, 0] }), copy(3)]);
  s.apply(rock, BIG, s.place(rock, ["rock#3"]), "cli");
  assert.deepEqual(saved(s), { "rock#1": all["rock#1"], "rock#2": all["rock#2"], "rock#3": { at: [3, 0.5, 0], size: [1, 1, 1] }, "rock#10": all["rock#10"] });
});

test("of a whole forest a file keeps the copies that have steps and those next to them", () => {
  const s = project(), named = ["rock#50", "rock#4000"];
  s.noteCopies(rock, Array.from({ length: 5000 }, (_, i) => copy(i + 1)));
  s.apply(rock, { add: [{ op: "scale", size: 1.5 }] }, s.place(rock, named), "cli");
  const kept = Object.keys(saved(s)!).map(id => Number(id.slice(5)));
  assert.equal(kept.length, 200);
  assert.deepEqual(kept, [...kept].sort((a, b) => a - b));
  assert.ok(kept.includes(50) && kept.includes(4000) && kept.every(n => n === 1 || Math.min(Math.abs(n - 50), Math.abs(n - 4000)) <= 51), kept.join());
});

test("a file never loses a copy that has steps, however many there are", () => {
  const s = project(), many = Array.from({ length: 300 }, (_, i) => `rock#${i * 7 + 1}`), kept = () => Object.keys(saved(s)!), size = (n: number) => ({ add: [{ op: "scale", size: n }] });
  s.noteCopies(rock, Array.from({ length: 5000 }, (_, i) => copy(i + 1, { up: i % 2 ? [1, 0, 0] : [0, 1, 0], level: i < 2500 ? 1 : i < 4000 ? 2 : 3 })));
  s.apply(rock, size(1.5), s.place(rock, many), "cli");
  assert.deepEqual(kept().filter(id => !many.includes(id)), [], "no room for more");
  assert.equal(kept().length, 300);
  // Another one, after the first were taken back: a redo of somebody else may still need them.
  s.move(rock, -1);
  s.apply(rock, size(1.2), s.place(rock, ["rock#4990"]), "cli");
  assert.ok(kept().includes("rock#4990"));
  assert.equal(kept().length, 200);
  // All but one: the step names the way up of each of the others, and they are not what it is about.
  s.apply(rock, size(1.1), s.place(rock, s.copies(rock).map(c => c.id)), "cli");
  assert.ok(kept().includes("rock#4990"));
  assert.deepEqual([1, 2, 3].map(level => Object.values(saved(s)!).some(c => c.level === level)), [true, true, true], "the first of each level");
});

test("of a whole forest a file keeps a copy that a step treats alike but that stands in another way", () => {
  const s = project();
  s.noteCopies(rock, Array.from({ length: 5000 }, (_, i) => copy(i + 1, i === 2999 ? { up: [1, 0, 0] } : {})));
  s.apply(rock, { add: [{ op: "flatten" }] }, s.place(rock), "cli");
  assert.deepEqual([Object.keys(saved(s)!).length, saved(s)!["rock#3000"].up], [200, [1, 0, 0]]);
});

test("what a file says of its copies stays when this project has seen another game", () => {
  const s = project(), BIG = { add: [{ op: "scale", size: 1.5 }] };
  s.noteCopies(rock, [copy(1), copy(2)]);
  s.apply(rock, BIG, s.place(rock, ["rock#2"]), "cli");
  const was = saved(s);
  s.noteCopies(rock, [copy(1, { at: [9, 9, 9] }), copy(2, { at: [8, 8, 8] })]);
  s.apply(rock, BIG, s.place(rock, ["rock#2"]), "cli");
  assert.deepEqual(saved(s), was);
  // Also when the edit is of one that the file does not know.
  s.noteCopies(rock, [copy(1, { at: [9, 9, 9], shared: true }), copy(2, { at: [8, 8, 8] }), copy(3)]);
  s.apply(rock, BIG, s.place(rock, ["rock#3"]), "cli");
  assert.deepEqual(saved(s), { ...was, "rock#3": { at: [3, 0.5, 0], size: [1, 1, 1] } });
});

test("that others start from a copy's place gets into the file when it comes out later", () => {
  const s = project(), BIG = { add: [{ op: "scale", size: 1.5 }] };
  s.noteCopies(rock, [copy(1)]);
  s.apply(rock, BIG, s.place(rock, ["rock#1"]), "cli");
  s.noteCopies(rock, [copy(1, { shared: true }), copy(2, { at: [1, 0.5, 0], shared: true })]);
  s.apply(rock, BIG, s.place(rock, ["rock#1"]), "cli");
  assert.deepEqual(saved(s)!["rock#1"], { at: [1, 0.5, 0], size: [1, 1, 1], shared: true });
});

test("empty copy exceptions and directions still export the whole asset", () => {
  const s = project();
  s.apply(rock, { add: [{ op: "scale", size: 2 }] }, {}, "cli");
  const f = readEdits(readFileSync(s.file(rock), "utf8"), "rock.json");
  Object.assign(f.versions[0].steps[0], { except: [], ups: {} });
  writeFileSync(s.file(rock), writeEdits(f));
  const files = s.handOut(rock, s.project);
  assert.deepEqual(files.map(f => f.copies), ["all"]);
  assert.notDeepEqual(readFileSync(files[0].path), readFileSync(join(s.project, rock)));
});

test("a saved replace limited to Box leaves the other part in its file alone", () => {
  const s = project();
  s.replace(crate, elsewhere(bytesOf("crate"), p => roofed(p)), {});
  const f = readEdits(readFileSync(s.file(crate), "utf8"), "crate.json");
  f.versions[0].steps[0].part = "Box";
  writeFileSync(s.file(crate), writeEdits(f));
  const { model } = evaluate(s.source(crate).model, s.get(crate).steps);
  assert.deepEqual(model.parts.map(p => p.position.length / 3), [30, 24]);
});

test("a lost target cannot silently turn a saved step into a different one", () => {
  for (const op of ["push", "flatten", "cover"]) {
    const file = changed((_, s) => { delete s(op).where; });
    assert.throws(() => readEdits(file, "crate.json"), /where is missing/);
  }
  const move = changed((_, s) => { s("move").part = "Lid"; });
  assert.throws(() => readEdits(move, "crate.json"), /part is there, and move has none/);
});
