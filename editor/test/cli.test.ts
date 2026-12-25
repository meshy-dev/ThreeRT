// threert edit on its own, without the game: every command as a person or an agent would type it.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { readGLB, writeGLB } from "../asset/glb.ts";
import { bytesOf, elsewhere, roofed } from "./samples.ts";

const threert = resolve(import.meta.dirname, "../../cli/threert.ts"), dirs: string[] = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
function project() {
  const dir = mkdtempSync(join(tmpdir(), "edit-cli-"));
  dirs.push(dir);
  cpSync(resolve(import.meta.dirname, "../sample/rock-yard/assets"), join(dir, "assets"), { recursive: true });
  const cli = (...args: string[]) => new Promise<{ code: number; out: string; err: string }>(done => execFile(process.execPath, [threert, "edit", ...args], { cwd: dir }, (e, out, err) => done({ code: e ? Number(e.code) : 0, out, err })));
  const ok = async (...args: string[]) => { const r = await cli(...args); assert.equal(r.code, 0, args.join(" ") + "\n" + r.err); return r.out; };
  const no = async (...args: string[]) => { const r = await cli(...args); assert.notEqual(r.code, 0, args.join(" ") + " was accepted"); return r.err + r.out; };
  return { dir, ok, no, json: async (...args: string[]) => JSON.parse(await ok(...args, "--json")) };
}
const sha = (f: string) => createHash("sha256").update(readFileSync(f)).digest("hex");

test("list, show and ops say what there is", async () => {
  const p = project(), [list, show, ops, one] = await Promise.all([p.json("list"), p.json("show", "lantern"), p.json("ops"), p.ok("ops", "flatten")]);
  assert.deepEqual(list.map((a: { key: string }) => a.key), ["crate", "lantern", "mushroom", "rock", "sprout"].map(n => `assets/${n}.glb`));
  assert.deepEqual(show.parts.map((q: { name: string }) => q.name).sort(), ["Base", "Cap", "Lamp", "Post"]);
  assert.ok(ops.length >= 10 && ops.every((o: { doc: string; values: object }) => o.doc && Object.keys(o.values).length));
  assert.match(one, /depth: 0\.02 to 0\.8/);
  assert.ok(!existsSync(join(p.dir, "edits")), "looking leaves no files");
});

test("show says as data what it says as text: the edited object", async () => {
  const p = project();
  await p.ok("apply", "rock", "--step", '{"op":"flatten","depth":0.4}');
  const [text, data] = await Promise.all([p.ok("show", "rock"), p.json("show", "rock")]);
  assert.match(text, new RegExp(data.size.map((v: number) => `${v} m`).join(" × ")));
  assert.ok(data.size[1] < 1 && data.parts[0].triangles > 1280, JSON.stringify(data.size));
});

test("the same steps make the same file in every process, also those that go by chance", async () => {
  const p = project();
  writeFileSync(join(p.dir, "plan.json"), '{"add":[{"op":"roughen"},{"op":"cover","with":"moss","where":"top"},{"op":"cover","with":"snow"},{"op":"smooth","where":"sides"}]}');
  await p.ok("apply", "rock", "--plan", "plan.json");
  const [a, b] = await Promise.all(["a", "b"].map(async dir => sha((await p.json("export", "rock", "--out", dir))[0].path)));
  assert.equal(a, b);
  assert.notEqual(a, sha(join(p.dir, "assets/rock.glb")));
});

test("edit, tune, undo and redo, with exact files and an untouched source", async () => {
  const p = project(), source = sha(join(p.dir, "assets/rock.glb"));
  const file = async (dir: string) => { const [f] = await p.json("export", "rock", "--out", dir); return sha(f.path); };
  const one = await p.json("apply", "rock", "--step", '{"op":"flatten","where":"top"}');
  assert.equal(one.version, 1);
  assert.ok(one.change.size.after[1] < one.change.size.before[1]);
  const first = await file("a");
  await p.ok("set", "rock", "flatten1.depth", "0.5");
  const second = await file("b");
  assert.notEqual(second, first);
  await p.ok("undo", "rock"); assert.equal(await file("c"), first);
  await p.ok("redo", "rock"); assert.equal(await file("d"), second);
  await p.ok("undo", "rock"); await p.ok("undo", "rock");
  assert.equal(await file("e"), source, "version 0 is the source, byte for byte");
  assert.match(await p.no("undo", "rock"), /nothing to undo/);
  assert.equal(sha(join(p.dir, "assets/rock.glb")), source);
  assert.match(await p.ok("history", "rock"), /→ 0 {2}the source/);
});

test("what is wrong is refused with a way to put it right, and nothing is written", async () => {
  const p = project();
  writeFileSync(join(p.dir, "plan.json"), '{"add":[{"op":"flatten"},{"op":"cover","with":"lava"}]}');
  const [range, choice, name, json, copy, expect, value, dry] = await Promise.all([
    p.no("apply", "rock", "--step", '{"op":"flatten","amount":4}'), p.no("apply", "rock", "--plan", "plan.json"), p.no("show", "rocket"), p.no("apply", "rock", "--step", "{op:flatten}"),
    p.no("apply", "rock", "--copy", "rock#7", "--step", '{"op":"flatten"}'), p.no("apply", "rock", "--expect", "3", "--step", '{"op":"flatten"}'), p.no("set", "rock", "flatten1.amount", "1"),
    p.ok("apply", "rock", "--dry-run", "--step", '{"op":"flatten"}')]);
  assert.match(range, /amount is 4.*Allowed: 0 to 1.*"amount":1/s);
  assert.match(choice, /step 2.*lava.*moss/s);
  assert.match(name, /no asset rocket.*rock/s);
  assert.match(json, /not valid JSON/);
  assert.match(copy, /no copy rock#7/);
  assert.match(expect, /version 0, not 3/);
  assert.match(value, /no step flatten1/);
  assert.match(dry, /would change/);
  assert.ok(!existsSync(join(p.dir, "edits")) || !readdirSync(join(p.dir, "edits")).includes("rock.json") && !readdirSync(join(p.dir, "edits")).some(f => /rock/.test(f)));
});

test("numbers that start with a minus and a clicked spot can be typed", async () => {
  const p = project();
  await p.ok("apply", "rock", "--at", "-0.3,0.5,0.6", "--facing", "-0.2,0.1,0.9", "--step", '{"op":"push","distance":-0.2}');
  const { steps } = JSON.parse(readFileSync(join(p.dir, "edits/assets-rock.json"), "utf8")).versions[0];
  assert.deepEqual(steps[0].at, [-0.3, 0.5, 0.6]);
});

test("an option that a command can't follow is refused, never ignored", async () => {
  const p = project(), file = join(p.dir, "edits/assets-rock.json");
  await p.ok("apply", "rock", "--step", '{"op":"flatten"}');
  await p.ok("set", "rock", "flatten1.depth", "0.5");
  // Two rocks that the game has shown, one of them on its side.
  mkdirSync(join(p.dir, ".threert/edit"), { recursive: true });
  writeFileSync(join(p.dir, ".threert/edit/copies.json"), JSON.stringify({ "assets/rock.glb": [{ id: "rock#1", up: [0, 1, 0] }, { id: "rock#2", up: [1, 0, 0] }] }));
  const was = readFileSync(file, "utf8");
  const [undo, redo, copy, typo, list, dry, wrong, height, expect, unknown, help] = await Promise.all([
    p.no("undo", "rock", "--dry-run"), p.no("redo", "rock", "--dry-run"), p.no("undo", "rock", "--copy", "rock#2"), p.no("set", "rock", "flatten1.depth", "0.7", "--dryrun"), p.no("list", "--copy", "rock#1"),
    p.ok("set", "rock", "flatten1.depth", "0.7", "--dry-run"), p.no("set", "rock", "flatten1.depth", "7", "--dry-run"), p.no("set", "rock", "flatten1.above", "0.5", "--dry-run"), p.no("undo", "rock", "--expect", "1"),
    p.no("apply", "rock", "--copy", "rock#7", "--step", '{"op":"flatten"}'), p.ok("undo", "--help")]);
  assert.match(undo, /undo does not take --dry-run.*--expect/s);
  assert.match(redo, /--dry-run/); assert.match(copy, /--copy/); assert.match(typo, /--dryrun.*--dry-run/s); assert.match(list, /--copy/);
  assert.match(dry, /would change/);
  assert.match(wrong, /depth is 7.*0\.02 to 0\.8/s);
  assert.match(height, /no number called above/);
  assert.match(expect, /version 2, not 1/);
  assert.match(unknown, /no copy rock#7.*rock#1, rock#2/s);
  assert.match(help, /threert edit undo <asset>/);
  assert.equal(readFileSync(file, "utf8"), was);

  // For one copy only: the other one keeps its value.
  const { steps } = await p.json("set", "rock", "flatten1.depth", "0.7", "--copy", "rock#2");
  assert.equal(steps.length, 2);
  const now = JSON.parse(readFileSync(file, "utf8")).versions.at(-1).steps as { values: { depth: number }; on?: string[]; except?: string[] }[];
  assert.deepEqual(now.map(s => [s.values.depth, s.on, s.except]), [[0.5, undefined, ["rock#2"]], [0.7, ["rock#2"], undefined]]);
  assert.match(await p.ok("show", "rock", "--copy", "rock#2"), /"depth":0\.7.*copies rock#1, rock#2/s);
});

test("what is typed too much or twice is refused, never dropped", async () => {
  const p = project(), flat = '{"op":"flatten"}', file = join(p.dir, "edits/assets-rock.json");
  await p.ok("apply", "rock", "--step", flat);
  const was = readFileSync(file, "utf8");
  const [dry, version, two, value, list, copies, steps, ops] = await Promise.all([p.no("set", "rock", "flatten1.depth", "0.2", "--dry-run=false"), p.no("undo", "rock", "1"), p.no("undo", "rock", "crate"), p.no("set", "rock", "flatten1.depth", "0.2", "flatten1.amount", "0.5"), p.no("list", "rock"),
    p.no("apply", "rock", "--copy", "rock#1", "rock#2", "--step", flat), p.no("apply", "rock", "--step", flat, "--step", '{"op":"scale"}'), p.no("ops", "flatten", "scale")]);
  assert.match(dry, /--dry-run takes no value/);
  assert.match(version, /undo takes one asset, and 1 is left over\. Nothing was done/);
  assert.match(two, /undo takes one asset, and crate is left over/);
  assert.match(value, /set takes one asset and one number, and flatten1\.amount 0\.5 is left over/);
  assert.match(list, /list takes nothing more, and rock is left over/);
  assert.match(copies, /rock#2 is left over.*one --copy, with commas/);
  assert.match(steps, /takes --step once.*one --plan/);
  assert.match(ops, /ops takes one operation, and scale is left over/);
  assert.equal(readFileSync(file, "utf8"), was);
});

test("what is no number, no direction and no operation is refused before anything is done", async () => {
  const p = project(), flat = '{"op":"flatten"}';
  await p.ok("apply", "rock", "--step", flat);
  await p.ok("apply", "rock", "--step", '{"op":"recolor","color":"#aa3311"}');
  const was = readFileSync(join(p.dir, "edits/assets-rock.json"), "utf8");
  const [empty, word, up, facing, missing, own, one, click, color] = await Promise.all([p.no("set", "rock", "flatten1.amount", ""), p.no("undo", "rock", "--expect", "abc"), p.no("apply", "rock", "--up", "0,0,0", "--step", flat),
    p.no("apply", "rock", "--at", "0,0,0", "--facing", "0,0,0", "--step", flat), p.no("ops", "nope", "--json"), p.no("ops", "toString"), p.json("ops", "flatten"), p.no("apply", "rock", "--step", '{"op":"push","where":"click"}'),
    p.no("set", "rock", "recolor1.color", "3")]);
  assert.match(empty, /<step>\.<value> <number>/);
  assert.match(word, /--expect needs the number of a version/);
  assert.match(up, /--up is a direction and can't be 0,0,0/); assert.match(facing, /--facing is a direction/);
  assert.match(missing, /There is no operation nope/); assert.match(own, /There is no operation toString/);
  assert.deepEqual(one.map((o: { op: string }) => o.op), ["flatten"]);
  assert.match(click, /Allowed: click with --at x,y,z on the command line, top, bottom/);
  assert.match(color, /color of recolor1 is no number\. A plan changes it: \{"change":\[\{"step":"recolor1","color":"#aa3311"\}\]\}/);
  assert.equal(readFileSync(join(p.dir, "edits/assets-rock.json"), "utf8"), was);
});

test("a spot, its direction and a way up that no step uses are refused", async () => {
  const p = project(), plan = (name: string, text: string) => writeFileSync(join(p.dir, name), text);
  const [spot, facing, show] = await Promise.all([p.no("apply", "rock", "--at", "0,1,0", "--step", '{"op":"recolor","color":"#ff0000"}'), p.no("apply", "rock", "--facing", "0,0,1", "--step", '{"op":"flatten"}'), p.no("show", "rock", "--at", "0,1,0")]);
  assert.match(spot, /--at names a spot, and no step is for it.*"where":"click"/);
  assert.match(facing, /--facing is the direction of the spot that --at names/);
  assert.match(show, /show does not take --at/);
  assert.ok(!existsSync(join(p.dir, "edits")));
  await p.ok("apply", "rock", "--at", "0,1,0", "--step", '{"op":"push"}');
  plan("amount.json", '{"change":[{"step":"push1","distance":0.1}]}'); plan("spot.json", '{"change":[{"step":"push1","where":"click"}]}');
  const [change, up, same, more] = await Promise.all([p.no("apply", "rock", "--at", "1,0,0", "--plan", "amount.json"), p.no("apply", "rock", "--up", "1,0,0", "--plan", "amount.json"), p.no("apply", "rock", "--up", "1,0,0", "--plan", "spot.json"), p.no("set", "rock", "push1.distance.x", "0.2")]);
  assert.match(change, /--at names a spot/); for (const said of [up, same]) assert.match(said, /--up is for new steps/); assert.match(more, /<step>\.<value> <number>/);
  assert.match(await p.ok("apply", "rock", "--at", "1,0,0", "--plan", "spot.json"), /version 2/);
});

test("answers about steps for some copies say what changed and for which", async () => {
  const p = project(), changed = (plan: string) => { writeFileSync(join(p.dir, "p.json"), plan); return p.ok("apply", "rock", "--plan", "p.json"); };
  // A name can have a comma in it.
  cpSync(join(p.dir, "assets/rock.glb"), join(p.dir, "assets/big, old.glb"));
  mkdirSync(join(p.dir, ".threert/edit"), { recursive: true });
  writeFileSync(join(p.dir, ".threert/edit/copies.json"), JSON.stringify(Object.fromEntries(["rock", "big, old"].map(name => [`assets/${name}.glb`, [1, 2, 3].map(n => ({ id: `${name}#${n}`, up: [0, 1, 0] }))]))));
  await p.ok("apply", "rock", "--copy", "rock#2", "--step", '{"op":"recolor","color":"#ff0000"}');
  const [all, two, one] = await Promise.all([p.ok("show", "rock"), p.ok("show", "rock", "--copy", "rock#1,rock#2"), p.ok("show", "rock", "--copy", "rock#1")]);
  for (const text of [all, two]) assert.match(text, /"recolor1".*, only for rock#2\. What is said above is without it/);
  assert.match(one, /Edits so far: none/);
  assert.match(await changed('{"change":[{"step":"recolor1","color":"#00ff00"}]}'), /Changed parts: Rock/);
  assert.deepEqual((await p.json("undo", "rock")).steps[0].on, ["rock#2"]);
  assert.match(await changed('{"remove":["recolor1"]}'), /Changed parts: Rock/);
  const [spaced, comma] = await Promise.all([p.json("apply", "rock", "--copy", "rock#2, rock#3", "--step", '{"op":"scale"}'), p.json("apply", "big, old", "--copy", "big, old#1,big, old#2", "--step", '{"op":"scale"}')]);
  assert.deepEqual([spaced.steps[0].on, comma.steps[0].on], [["rock#2", "rock#3"], ["big, old#1", "big, old#2"]]);
});

test("set answers as apply does, also when the change shows nowhere", async () => {
  const p = project();
  await p.ok("apply", "crate", "--step", '{"op":"scale","part":"Lid","size":1.2}');
  assert.match(await p.ok("set", "crate", "scale1.size", "1.4"), /is at version 2\n.*Changed parts: Lid/s);
  writeFileSync(join(p.dir, "back.glb"), elsewhere(bytesOf("crate"), q => q.name === "Lid" ? roofed(q) : undefined));
  await p.ok("replace", "crate", "--with", "back.glb", "--part", "Lid");
  assert.match(await p.ok("set", "crate", "scale1.size", "3"), /Changed parts: none.*Nothing looks different/s);
});

test("a move says that nothing shows it yet, and later edits don't say it again", async () => {
  const p = project();
  assert.match(await p.ok("apply", "crate", "--dry-run", "--step", '{"op":"move","right":2}'), /Nothing shows a move yet/);
  assert.match(await p.ok("apply", "crate", "--step", '{"op":"move","right":2}'), /The move is saved, and nothing shows it yet: no exported file and no game/);
  assert.doesNotMatch(await p.ok("apply", "crate", "--step", '{"op":"flatten"}'), /nothing shows it/);
});

test("where the assets are is said when none is found, and a broken threert.json by its name", async () => {
  const p = project(), manifest = (text: string) => writeFileSync(join(p.dir, "threert.json"), text);
  renameSync(join(p.dir, "assets"), join(p.dir, "models"));
  assert.match(await p.ok("list"), /There are no GLB files in .*assets\. .*threert\.json can name another folder as "assets"/);
  assert.match(await p.no("show", "rock"), /no asset rock in the folder assets/);
  assert.match(await p.ok("show", "models/rock.glb"), /Object: models\/rock\.glb/);
  manifest('{"assets":"models"}');
  assert.match(await p.ok("show", "rock"), /Object: models\/rock\.glb/);
  for (const [text, says] of [["{assets:", /threert\.json is not valid JSON/], ['{"assets":5}', /threert\.json: assets has to be the name of a folder in the project, and is 5/], ['{"assets":"../models"}', /folder in the project, and is "\.\.\/models"/]] as const) { manifest(text); assert.match(await p.no("list"), says); }
  manifest("null");
  assert.match(await p.ok("list"), /no GLB files/);
});

test("parts that can't be edited are named beside those that can", async () => {
  const p = project(), save = (name: string, change: (json: any) => void) => { const glb = readGLB(bytesOf("crate")); change(glb.json); writeFileSync(join(p.dir, `assets/${name}.glb`), writeGLB(glb)); };
  const draco = (m: any) => { m.primitives[0].extensions = { KHR_draco_mesh_compression: {} }; };
  save("half", j => draco(j.meshes[0])); save("none", j => j.meshes.forEach(draco)); save("bare", j => { for (const n of j.nodes) delete n.mesh; });
  const [list, none, bare, data] = await Promise.all([p.ok("list"), p.ok("show", "none"), p.ok("show", "bare"), p.json("show", "none")]);
  assert.match(list, /half\.glb {2}· {2}(Box|Lid) {2}· {2}can't be edited: (Box|Lid) is Draco-compressed/);
  assert.match(list, /bare\.glb {2}· {2}nothing that can be edited: no meshes/);
  assert.match(none, /nothing that can be edited: .*Draco/); assert.match(bare, /nothing that can be edited: no meshes/);
  assert.doesNotMatch(none + bare, /Infinity/);
  assert.deepEqual([data.size, data.parts], [[0, 0, 0], []]);
});

test("an asset goes to another program and comes back", async () => {
  const p = project(), roof = (from: string, to: string) => writeFileSync(join(p.dir, to), elsewhere(new Uint8Array(readFileSync(from)), q => q.name === "Lid" ? roofed(q) : undefined));
  await p.ok("apply", "crate", "--step", '{"op":"taper","top":0.7}');
  const [[{ path }], [here]] = await Promise.all([p.json("export", "crate", "--out", "work"), p.json("export", "crate")]);
  assert.equal(here.path, join(realpathSync(p.dir), "assets-crate-v1.glb"));
  roof(path, "back.glb");
  const [dry, list, help, none, part, bare, copy, old, doc] = await Promise.all([
    p.ok("replace", "crate", "--with", "back.glb", "--dry-run"), p.json("ops"), p.ok("help"), p.no("replace", "crate", "--with", "gone.glb"), p.no("replace", "crate", "--with", "back.glb", "--part", "Roof"),
    p.no("replace", "crate"), p.no("replace", "crate", "--with", "back.glb", "--copy", "crate#4"), p.no("replace", "crate", "--with", "back.glb", "--expect", "0"), p.ok("ops", "replace")]);
  assert.match(dry, /would change\nSteps: taper1, replace1.*Changed parts: Lid/s);
  assert.ok(!existsSync(join(p.dir, "edits/parts")));
  assert.ok(!list.some((o: { op: string }) => o.op === "replace"), "a plan can't ask for it");
  assert.match(help, /replace <asset> --with <file\.glb>/);
  assert.match(none, /There is no file .*gone\.glb/); assert.match(part, /no part Roof\. Parts: Box, Lid/); assert.match(bare, /--with <file\.glb>.*threert edit export crate/s);
  assert.match(copy, /no copy crate#4/); assert.match(old, /version 1, not 0/); assert.match(doc, /changed in another program/);
  const done = await p.json("replace", "crate", "--with", "back.glb");
  assert.deepEqual([done.version, done.change.partsChanged, done.steps[1].file], [2, ["Lid"], `edits/parts/${readdirSync(join(p.dir, "edits/parts"))[0]}`]);
  assert.match(await p.ok("history", "crate"), /→ 2 {2}taper1, replace1.*“from back\.glb”/);
  assert.match(await p.ok("replace", "crate", "--with", "back.glb"), /stays at version 2: nothing to change/);
  writeFileSync(join(p.dir, "lid.glb"), elsewhere(bytesOf("crate"), q => q.name === "Lid" ? roofed(q, 0.7) : null));
  assert.match(await p.ok("replace", "crate", "--with", "lid.glb", "--dry-run"), /does not have Box, so that stays as it is/);
  assert.deepEqual((await p.json("replace", "crate", "--with", "lid.glb")).kept, ["Box"]);
  rmSync(join(p.dir, "edits/parts"), { recursive: true });
  assert.match(await p.ok("show", "crate"), /is not there, and replace1 takes its parts from it/);
  assert.match((await p.json("show", "crate")).lost.join(), /is not there, and replace1/);
  assert.match(await p.ok("undo", "crate"), /version 2/);
});

test("a plan with a field that does not exist is refused as a whole", async () => {
  const p = project(), plans = ['{"add":[{"op":"flatten"}],"chnage":[{"step":"nope"}],"removes":["zzz"]}', '{"op":"flatten"}', '[{"op":"flatten"}]', "null", "{add"];
  const said = await Promise.all(plans.map((plan, i) => { writeFileSync(join(p.dir, i + ".json"), plan); return p.no("apply", "rock", "--plan", i + ".json"); }));
  for (const [i, says] of [/"chnage" or "removes"/, /single step/, /not a list/, /not null/, /not valid JSON/].entries()) {
    assert.match(said[i], says);
    assert.match(said[i], /For example '?\{"add":\[\{"op":"flatten"/);
  }
  assert.ok(!existsSync(join(p.dir, "edits")));
});

test("a renamed asset and a broken edits file are listed with the reason, and the rest works", async () => {
  const p = project();
  for (const name of ["rock", "crate", "lantern"]) await p.ok("apply", name, "--step", '{"op":"flatten"}');
  renameSync(join(p.dir, "assets/rock.glb"), join(p.dir, "assets/stone.glb"));
  writeFileSync(join(p.dir, "edits/assets-crate.json"), "<<<<<<< HEAD\n{}\n=======");
  writeFileSync(join(p.dir, "edits/assets-old.json"), "{");
  const [rows, text, show, crate] = await Promise.all([p.json("list"), p.ok("list"), p.ok("show", "lantern"), p.no("show", "crate")]);
  const of = (key: string) => rows.find((r: { key: string }) => r.key === key);
  assert.equal(rows.length, 7);
  assert.deepEqual([of("assets/rock.glb").version, of("assets/rock.glb").steps], [1, ["flatten1"]]);
  assert.match(of("assets/rock.glb").error, /source file of assets\/rock.glb is gone/);
  assert.match(of("assets/crate.glb").error, /edits\/assets-crate\.json can't be read/);
  assert.match(of("edits/assets-old.json").error, /can't be read/);
  assert.match(text, /assets\/mushroom\.glb {2}·/);
  assert.match(show, /Version 1/);
  assert.match(crate, /edits\/assets-crate\.json can't be read/);
  assert.match(await p.ok("undo", "rock"), /version 0/);
});

test("another spelling of the path is the same asset, and a file outside the project is none", async () => {
  const p = project(), typed = "assets/F\u00e4sser.glb";
  // Some programs save an umlaut as a letter and two dots. The game's source has it as it is typed.
  cpSync(join(p.dir, "assets/crate.glb"), join(p.dir, typed.normalize("NFD")));
  writeFileSync(join(p.dir, "back.glb"), elsewhere(bytesOf("crate"), q => q.name === "Lid" ? roofed(q) : undefined));
  assert.equal((await p.json("replace", typed, "--with", "back.glb")).key, typed);
  assert.equal((await p.json("undo", "F\u00e4sser")).key, typed);
  rmSync(join(p.dir, "edits"), { recursive: true });
  await p.ok("apply", "./assets/crate.glb", "--step", '{"op":"flatten"}');
  assert.deepEqual(readdirSync(join(p.dir, "edits")), ["assets-crate.json"]);
  assert.equal((await p.json("show", "crate")).version, 1);
  cpSync(join(p.dir, "assets/crate.glb"), join(p.dir, "inner/assets/box.glb"));
  assert.match(await p.no("apply", "../assets/crate.glb", "--project", "inner", "--step", '{"op":"flatten"}'), /is not in the project/);
});

test("show and export name a saved edit that the new source cannot display", async () => {
  const p = project();
  await p.ok("apply", "crate", "--step", '{"op":"glow","part":"Lid"}');
  writeFileSync(join(p.dir, "assets/crate.glb"), elsewhere(bytesOf("crate"), q => q.name === "Lid" ? null : undefined));
  for (const command of ["show", "export"]) {
    assert.match(await p.ok(command, "crate"), /glow1.*no part Lid/);
    const data = await p.json(command, "crate"), row = command === "show" ? data : data[0];
    assert.equal(row.warnings[0].step, "glow1");
    assert.match(row.warnings[0].message, /no part Lid/);
  }
});
