// threert edit on its own, without the game: every command as a person or an agent would type it.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import sharp from "sharp";
import { readGLB, writeGLB } from "../asset/glb.ts";
import { bytesOf, checks, dressed } from "./samples.ts";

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
  assert.ok(!existsSync(join(p.dir, ".threert")), "looking leaves no files");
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
  const [a, b] = await Promise.all(["a", "b"].map(async dir => sha((await p.json("export", "rock", "--out", dir)).path)));
  assert.equal(a, b);
  assert.notEqual(a, sha(join(p.dir, "assets/rock.glb")));
});

test("edit, tune, undo and redo, with exact files and an untouched source", async () => {
  const p = project(), source = sha(join(p.dir, "assets/rock.glb"));
  const file = async (dir: string) => { return sha((await p.json("export", "rock", "--out", dir)).path); };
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
  const [range, choice, name, json, expect, value, dry] = await Promise.all([
    p.no("apply", "rock", "--step", '{"op":"flatten","amount":4}'), p.no("apply", "rock", "--plan", "plan.json"), p.no("show", "rocket"), p.no("apply", "rock", "--step", "{op:flatten}"),
    p.no("apply", "rock", "--expect", "3", "--step", '{"op":"flatten"}'), p.no("set", "rock", "flatten1.amount", "1"),
    p.ok("apply", "rock", "--dry-run", "--step", '{"op":"flatten"}')]);
  assert.match(range, /amount is 4.*Allowed: 0 to 1.*"amount":1/s);
  assert.match(choice, /step 2.*lava.*moss/s);
  assert.match(name, /no asset rocket.*rock/s);
  assert.match(json, /not valid JSON/);
  assert.match(expect, /version 0, not 3/);
  assert.match(value, /no step flatten1/);
  assert.match(dry, /would change/);
  assert.ok(!existsSync(join(p.dir, ".threert")));
});

test("numbers that start with a minus and a clicked spot can be typed", async () => {
  const p = project();
  await p.ok("apply", "rock", "--at", "-0.3,0.5,0.6", "--facing", "-0.2,0.1,0.9", "--step", '{"op":"push","distance":-0.2}');
  const { steps } = JSON.parse(readFileSync(join(p.dir, ".threert/edit/assets-rock.json"), "utf8")).versions[0];
  assert.deepEqual(steps[0].at, [-0.3, 0.5, 0.6]);
});

test("an option that a command can't follow is refused, never ignored", async () => {
  const p = project(), file = join(p.dir, ".threert/edit/assets-rock.json");
  await p.ok("apply", "rock", "--step", '{"op":"flatten"}');
  await p.ok("set", "rock", "flatten1.depth", "0.5");
  const was = readFileSync(file, "utf8");
  const [undo, redo, note, typo, list, dry, wrong, height, expect, help] = await Promise.all([
    p.no("undo", "rock", "--dry-run"), p.no("redo", "rock", "--dry-run"), p.no("undo", "rock", "--note", "back"), p.no("set", "rock", "flatten1.depth", "0.7", "--dryrun"), p.no("list", "--expect", "1"),
    p.ok("set", "rock", "flatten1.depth", "0.7", "--dry-run"), p.no("set", "rock", "flatten1.depth", "7", "--dry-run"), p.no("set", "rock", "flatten1.above", "0.5", "--dry-run"), p.no("undo", "rock", "--expect", "1"),
    p.ok("undo", "--help")]);
  assert.match(undo, /undo does not take --dry-run.*--expect/s);
  assert.match(redo, /--dry-run/); assert.match(note, /--note/); assert.match(typo, /--dryrun.*--dry-run/s); assert.match(list, /--expect/);
  assert.match(dry, /would change/);
  assert.match(wrong, /depth is 7.*0\.02 to 0\.8/s);
  assert.match(height, /no number called above/);
  assert.match(expect, /version 2, not 1/);
  assert.match(help, /threert edit undo <asset>/);
  assert.equal(readFileSync(file, "utf8"), was);
});

test("what is typed too much or twice is refused, never dropped", async () => {
  const p = project(), flat = '{"op":"flatten"}', file = join(p.dir, ".threert/edit/assets-rock.json");
  await p.ok("apply", "rock", "--step", flat);
  const was = readFileSync(file, "utf8");
  const [dry, version, two, value, list, steps, ops] = await Promise.all([p.no("set", "rock", "flatten1.depth", "0.2", "--dry-run=false"), p.no("undo", "rock", "1"), p.no("undo", "rock", "crate"), p.no("set", "rock", "flatten1.depth", "0.2", "flatten1.amount", "0.5"), p.no("list", "rock"),
    p.no("apply", "rock", "--step", flat, "--step", '{"op":"scale"}'), p.no("ops", "flatten", "scale")]);
  assert.match(dry, /--dry-run takes no value/);
  assert.match(version, /undo takes one asset, and 1 is left over\. Nothing was done/);
  assert.match(two, /undo takes one asset, and crate is left over/);
  assert.match(value, /set takes one asset and one number, and flatten1\.amount 0\.5 is left over/);
  assert.match(list, /list takes nothing more, and rock is left over/);
  assert.match(steps, /takes --step once.*one --plan/);
  assert.match(ops, /ops takes one operation, and scale is left over/);
  assert.equal(readFileSync(file, "utf8"), was);
});

test("what is no number, no direction and no operation is refused before anything is done", async () => {
  const p = project(), flat = '{"op":"flatten"}';
  await p.ok("apply", "rock", "--step", flat);
  await p.ok("apply", "rock", "--step", '{"op":"recolor","color":"#aa3311"}');
  const was = readFileSync(join(p.dir, ".threert/edit/assets-rock.json"), "utf8");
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
  assert.equal(readFileSync(join(p.dir, ".threert/edit/assets-rock.json"), "utf8"), was);
});

test("a spot, its direction and a way up that no step uses are refused", async () => {
  const p = project(), plan = (name: string, text: string) => writeFileSync(join(p.dir, name), text);
  const [spot, facing, show] = await Promise.all([p.no("apply", "rock", "--at", "0,1,0", "--step", '{"op":"recolor","color":"#ff0000"}'), p.no("apply", "rock", "--facing", "0,0,1", "--step", '{"op":"flatten"}'), p.no("show", "rock", "--at", "0,1,0")]);
  assert.match(spot, /--at names a spot, and no step is for it.*"where":"click"/);
  assert.match(facing, /--facing is the direction of the spot that --at names/);
  assert.match(show, /show does not take --at/);
  assert.ok(!existsSync(join(p.dir, ".threert")));
  await p.ok("apply", "rock", "--at", "0,1,0", "--step", '{"op":"push"}');
  plan("amount.json", '{"change":[{"step":"push1","distance":0.1}]}'); plan("spot.json", '{"change":[{"step":"push1","where":"click"}]}');
  const [change, up, same, more] = await Promise.all([p.no("apply", "rock", "--at", "1,0,0", "--plan", "amount.json"), p.no("apply", "rock", "--up", "1,0,0", "--plan", "amount.json"), p.no("apply", "rock", "--up", "1,0,0", "--plan", "spot.json"), p.no("set", "rock", "push1.distance.x", "0.2")]);
  assert.match(change, /--at names a spot/); for (const said of [up, same]) assert.match(said, /--up is for new steps/); assert.match(more, /<step>\.<value> <number>/);
  assert.match(await p.ok("apply", "rock", "--at", "1,0,0", "--plan", "spot.json"), /version 2/);
});

test("set answers as apply does, also when the change shows nowhere", async () => {
  const p = project();
  await p.ok("apply", "crate", "--step", '{"op":"scale","part":"Lid","size":1.2}');
  assert.match(await p.ok("set", "crate", "scale1.size", "1.4"), /is at version 2\n.*Changed parts: Lid/s);
  await p.ok("apply", "rock", "--step", '{"op":"flatten","amount":0}');
  assert.match(await p.ok("set", "rock", "flatten1.depth", "0.5"), /is at version 2\n.*Changed parts: none/s);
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

test("an export shows its paint in every program, says what it could not do, and writes over nothing", async () => {
  const p = project(), GREEN = checks([40, 160, 60], [25, 110, 40]), save = (name: string, bytes: Uint8Array) => writeFileSync(join(p.dir, "assets", name + ".glb"), bytes), red = '{"op":"recolor","color":"#d02020","part":"Lid"}';
  save("good", dressed(bytesOf("crate"), { Lid: GREEN })); save("bad", dressed(bytesOf("crate"), { Lid: new Uint8Array([1, 2, 3, 4]) }));
  await Promise.all(["good", "bad"].map(name => p.ok("apply", name, "--step", red)));
  const [good, bad, text, source] = await Promise.all([p.json("export", "good"), p.json("export", "bad"), p.ok("export", "bad", "--out", "other"), p.json("export", "rock")]);
  assert.deepEqual(good, { key: "assets/good.glb", version: 1, path: join(realpathSync(p.dir), "assets-good-v1.glb"), warnings: [] });
  const { json, bin } = readGLB(new Uint8Array(readFileSync(good.path))), lid = json.meshes!.find(m => m.name === "Lid")!.primitives[0], image = json.images![json.textures![json.materials![lid.material!].pbrMetallicRoughness!.baseColorTexture!.index].source!], { byteOffset, byteLength } = json.bufferViews![image.bufferView!];
  assert.deepEqual([lid.attributes.COLOR_0, Object.keys(lid.attributes).filter(a => a.startsWith("_"))], [undefined, []]);
  const { channels: [r, g] } = await sharp(bin.subarray(byteOffset, byteOffset! + byteLength)).stats();
  assert.ok(r.min > 2 * g.max, "the picture itself is red now");
  assert.deepEqual(bad.warnings, [{ step: "colours", message: "Lid: its picture can't be read. Other programs show its new colour as a tint of the picture" }]);
  assert.match(text, /^other.assets-bad-v1\.glb\nWarning, colours: Lid: its picture can't be read\./);
  assert.deepEqual([source.version, sha(source.path)], [0, sha(join(p.dir, "assets/rock.glb"))], "without an edit it is the source, byte for byte");
  const w = readGLB(dressed(bytesOf("crate"), { Lid: GREEN }));
  w.json.images = [{ uri: "lid.png" }];
  save("apart", writeGLB(w));
  assert.deepEqual((await p.json("export", "apart", "--out", "other")).warnings, [{ step: "pictures", message: "lid.png is a file of its own. Copy it beside the exported file" }]);
  // The same again is no harm. Somebody's own work under that name is.
  assert.equal((await p.json("export", "good")).path, good.path);
  writeFileSync(good.path, "mine");
  assert.match(await p.no("export", "good"), /assets-good-v1\.glb is there already, with something else in it\. Nothing was written\. Name another folder with --out/);
  assert.equal(readFileSync(good.path, "utf8"), "mine");
  assert.deepEqual(readdirSync(p.dir).sort(), [".threert", "assets", "assets-bad-v1.glb", "assets-good-v1.glb", "assets-rock-v0.glb", "other"]);
});

test("a plan with a field that does not exist is refused as a whole", async () => {
  const p = project(), plans = ['{"add":[{"op":"flatten"}],"chnage":[{"step":"nope"}],"removes":["zzz"]}', '{"op":"flatten"}', '[{"op":"flatten"}]', "null", "{add"];
  const said = await Promise.all(plans.map((plan, i) => { writeFileSync(join(p.dir, i + ".json"), plan); return p.no("apply", "rock", "--plan", i + ".json"); }));
  for (const [i, says] of [/"chnage" or "removes"/, /single step/, /not a list/, /not null/, /not valid JSON/].entries()) {
    assert.match(said[i], says);
    assert.match(said[i], /For example '?\{"add":\[\{"op":"flatten"/);
  }
  assert.ok(!existsSync(join(p.dir, ".threert")));
});

test("a renamed asset and a broken draft are listed with the reason, and the rest works", async () => {
  const p = project();
  for (const name of ["rock", "crate", "lantern"]) await p.ok("apply", name, "--step", '{"op":"flatten"}');
  renameSync(join(p.dir, "assets/rock.glb"), join(p.dir, "assets/stone.glb"));
  writeFileSync(join(p.dir, ".threert/edit/assets-crate.json"), "<<<<<<< HEAD\n{}\n=======");
  writeFileSync(join(p.dir, ".threert/edit/assets-old.json"), "{");
  const [rows, text, show, crate] = await Promise.all([p.json("list"), p.ok("list"), p.ok("show", "lantern"), p.no("show", "crate")]);
  const of = (key: string) => rows.find((r: { key: string }) => r.key === key);
  assert.equal(rows.length, 7);
  assert.deepEqual([of("assets/rock.glb").version, of("assets/rock.glb").steps], [1, ["flatten1"]]);
  assert.match(of("assets/rock.glb").error, /source file of assets\/rock.glb is gone/);
  assert.match(of("assets/crate.glb").error, /The draft .*assets-crate\.json can't be read/);
  assert.match(of(".threert/edit/assets-old.json").error, /can't be read/);
  assert.match(text, /assets\/mushroom\.glb {2}·/);
  assert.match(show, /Version 1/);
  assert.match(crate, /The draft .*assets-crate\.json can't be read/);
  assert.match(await p.ok("undo", "rock"), /version 0/);
});

test("another spelling of the path is the same asset, and a file outside the project is none", async () => {
  const p = project(), typed = "assets/F\u00e4sser.glb";
  // Some programs save an umlaut as a letter and two dots. The game's source has it as it is typed.
  cpSync(join(p.dir, "assets/crate.glb"), join(p.dir, typed.normalize("NFD")));
  assert.equal((await p.json("apply", typed, "--step", '{"op":"flatten"}')).key, typed);
  assert.equal((await p.json("undo", "F\u00e4sser")).key, typed);
  rmSync(join(p.dir, ".threert"), { recursive: true });
  await p.ok("apply", "./assets/crate.glb", "--step", '{"op":"flatten"}');
  assert.deepEqual(readdirSync(join(p.dir, ".threert/edit")), [".gitignore", "assets-crate.json"]);
  assert.equal((await p.json("show", "crate")).version, 1);
  cpSync(join(p.dir, "assets/crate.glb"), join(p.dir, "inner/assets/box.glb"));
  assert.match(await p.no("apply", "../assets/crate.glb", "--project", "inner", "--step", '{"op":"flatten"}'), /is not in the project/);
});

test("show and export name a saved edit that the new source cannot display", async () => {
  const p = project();
  await p.ok("apply", "crate", "--step", '{"op":"glow","part":"Lid"}');
  const glb = readGLB(bytesOf("crate"));
  delete glb.json.nodes!.find(n => n.name === "Lid")!.mesh;
  writeFileSync(join(p.dir, "assets/crate.glb"), writeGLB(glb));
  for (const command of ["show", "export"]) {
    assert.match(await p.ok(command, "crate"), /glow1.*no part Lid/);
    const data = await p.json(command, "crate"), { step, message } = data.warnings[0];
    assert.equal(step, "glow1");
    assert.match(message, /no part Lid/);
  }
});
