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
  const p = project(), [list, show, ops, one] = await Promise.all([p.json("list"), p.json("show", "lantern"), p.json("ops"), p.ok("ops", "scale")]);
  assert.deepEqual(list.map((a: { key: string }) => a.key), ["crate", "lantern", "mushroom", "rock", "sprout"].map(n => `assets/${n}.glb`));
  assert.deepEqual(show.parts.map((q: { name: string }) => q.name).sort(), ["Base", "Cap", "Lamp", "Post"]);
  assert.deepEqual(ops.map((o: { op: string }) => o.op), ["scale", "recolor", "shade", "finish", "glow"]);
  assert.ok(ops.every((o: { doc: string; values: object }) => o.doc && Object.keys(o.values).length));
  assert.match(one, /height: 0\.1 to 5/);
  assert.ok(!existsSync(join(p.dir, ".threert")), "looking leaves no files");
});

test("show says as data what it says as text: the edited object", async () => {
  const p = project(), { size: was } = await p.json("show", "rock");
  await p.ok("apply", "rock", "--step", '{"op":"scale","height":0.5}');
  const [text, data] = await Promise.all([p.ok("show", "rock"), p.json("show", "rock")]);
  assert.deepEqual(data.steps, [{ step: "scale1", op: "scale", size: 1, height: 0.5, width: 1 }], "steps as a plan writes them");
  assert.match(text, new RegExp(data.size.map((v: number) => `${v} m`).join(" × ")));
  assert.ok(Math.abs(data.size[1] - was[1] / 2) < 0.011 && data.size[0] === was[0], JSON.stringify(data.size));
});

test("the same steps make the same file in every process", async () => {
  const p = project();
  writeFileSync(join(p.dir, "assets/crate.glb"), dressed(bytesOf("crate"), { Lid: checks([40, 160, 60], [25, 110, 40]) }));
  writeFileSync(join(p.dir, "plan.json"), '{"add":[{"op":"scale","height":1.3,"part":"Box"},{"op":"recolor","color":"#d02020","amount":0.7},{"op":"shade","lightness":0.2},{"op":"finish"},{"op":"glow","part":"Lid"}]}');
  await p.ok("apply", "crate", "--plan", "plan.json");
  const [a, b] = await Promise.all(["a", "b"].map(async dir => sha((await p.json("export", "crate", "--out", dir)).path)));
  assert.equal(a, b);
  assert.notEqual(a, sha(join(p.dir, "assets/crate.glb")));
});

test("edit, tune, undo and redo, with exact files and an untouched source", async () => {
  const p = project(), source = sha(join(p.dir, "assets/rock.glb"));
  const file = async (dir: string) => { return sha((await p.json("export", "rock", "--out", dir)).path); };
  const one = await p.json("apply", "rock", "--step", '{"op":"scale","height":0.8}', "--note", "the rock, flatter");
  assert.equal(one.version, 1);
  assert.ok(one.change.size.after[1] < one.change.size.before[1]);
  const first = await file("a");
  await p.ok("set", "rock", "scale1.height", "0.5");
  const second = await file("b");
  assert.notEqual(second, first);
  assert.match(await p.ok("set", "rock", "scale1.height", "0.5"), /stays at version 2: nothing to change/);
  assert.match(await p.ok("history", "rock"), /^ {2}0 {2}the source\n {2}1 {2}scale1 {2}· {2}“the rock, flatter”\n→ 2 {2}scale1 {2}· {2}“set scale1 height 0\.5”/);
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
  writeFileSync(join(p.dir, "plan.json"), '{"add":[{"op":"glow"},{"op":"recolor","color":"lava"}]}');
  const [range, choice, name, json, expect, value, dry] = await Promise.all([
    p.no("apply", "rock", "--step", '{"op":"recolor","amount":4}'), p.no("apply", "rock", "--plan", "plan.json"), p.no("show", "rocket"), p.no("apply", "rock", "--step", "{op:scale}"),
    p.no("apply", "rock", "--expect", "3", "--step", '{"op":"scale","height":0.8}'), p.no("set", "rock", "scale1.size", "1"),
    p.ok("apply", "rock", "--dry-run", "--step", '{"op":"scale","height":0.8}')]);
  assert.match(range, /amount is 4.*Allowed: 0 to 1.*"amount":1/s);
  assert.match(choice, /step 2.*lava.*a colour such as/s);
  assert.match(name, /no asset rocket.*rock/s);
  assert.match(json, /not valid JSON/);
  assert.match(expect, /version 0, not 3/);
  assert.match(value, /no step "scale1" to change\. Allowed: none: the object has no edits yet/);
  assert.match(dry, /would change/);
  assert.ok(!existsSync(join(p.dir, ".threert")));
});

test("an option that a command can't follow is refused, never ignored", async () => {
  const p = project(), file = join(p.dir, ".threert/edit/assets-rock.json");
  await p.ok("apply", "rock", "--step", '{"op":"scale","height":0.8}');
  await p.ok("set", "rock", "scale1.height", "0.5");
  const was = readFileSync(file, "utf8");
  const [undo, redo, note, typo, list, dry, wrong, height, expect, help] = await Promise.all([
    p.no("undo", "rock", "--dry-run"), p.no("redo", "rock", "--dry-run"), p.no("undo", "rock", "--note", "back"), p.no("set", "rock", "scale1.height", "0.7", "--dryrun"), p.no("list", "--expect", "1"),
    p.ok("set", "rock", "scale1.height", "0.7", "--dry-run"), p.no("set", "rock", "scale1.height", "7", "--dry-run"), p.no("set", "rock", "scale1.depth", "0.5", "--dry-run"), p.no("undo", "rock", "--expect", "1"),
    p.ok("undo", "--help")]);
  assert.match(undo, /undo does not take --dry-run.*--expect/s);
  assert.match(redo, /--dry-run/); assert.match(note, /--note/); assert.match(typo, /--dryrun.*--dry-run/s); assert.match(list, /--expect/);
  assert.match(dry, /would change/);
  assert.match(wrong, /height is 7.*0\.1 to 5/s);
  assert.match(height, /scale has no value called "depth"\..*Allowed: size, height, width, part/);
  assert.match(expect, /version 2, not 1/);
  assert.match(help, /threert edit undo <asset>/);
  assert.equal(readFileSync(file, "utf8"), was);
});

test("what is typed too much or twice is refused, never dropped", async () => {
  const p = project(), flat = '{"op":"scale","height":0.8}', file = join(p.dir, ".threert/edit/assets-rock.json");
  await p.ok("apply", "rock", "--step", flat);
  const was = readFileSync(file, "utf8");
  const [dry, version, two, value, list, steps, ops] = await Promise.all([p.no("set", "rock", "scale1.height", "0.2", "--dry-run=false"), p.no("undo", "rock", "1"), p.no("undo", "rock", "crate"), p.no("set", "rock", "scale1.height", "0.2", "scale1.size", "0.5"), p.no("list", "rock"),
    p.no("apply", "rock", "--step", flat, "--step", '{"op":"scale"}'), p.no("ops", "glow", "scale")]);
  assert.match(dry, /--dry-run takes no value/);
  assert.match(version, /undo takes one asset, and 1 is left over\. Nothing was done/);
  assert.match(two, /undo takes one asset, and crate is left over/);
  assert.match(value, /set takes one asset and one value, and scale1\.size 0\.5 is left over/);
  assert.match(list, /list takes nothing more, and rock is left over/);
  assert.match(steps, /takes --step once.*one --plan/);
  assert.match(ops, /ops takes one operation, and scale is left over/);
  assert.equal(readFileSync(file, "utf8"), was);
});

test("what is no number, no direction and no operation is refused before anything is done", async () => {
  const p = project(), flat = '{"op":"scale","height":0.8}';
  await p.ok("apply", "rock", "--step", flat);
  await p.ok("apply", "rock", "--step", '{"op":"recolor","color":"#aa3311"}');
  const was = readFileSync(join(p.dir, ".threert/edit/assets-rock.json"), "utf8");
  const [empty, word, up, missing, own, one, color] = await Promise.all([p.no("set", "rock", "scale1.size", ""), p.no("undo", "rock", "--expect", "abc"), p.no("apply", "rock", "--up", "0,0,0", "--step", flat),
    p.no("ops", "nope", "--json"), p.no("ops", "toString"), p.json("ops", "glow", "--project", p.dir),
    p.no("set", "rock", "recolor1.color", "3")]);
  assert.match(await p.no("ops", "--project", join(p.dir, "nowhere")), /There is no folder .*nowhere/);
  assert.match(empty, /<step>\.<value> <number or colour>, for example scale1\.height 0\.8/);
  await p.ok("apply", "crate", "--step", '{"op":"glow"}');
  assert.match(await p.no("set", "crate", "glow1.strength", "bright"), /for example glow1\.color '#808080'/);
  assert.match(word, /--expect needs the number of a version/);
  assert.match(up, /--up is a direction and can't be 0,0,0/);
  assert.match(missing, /There is no operation nope/); assert.match(own, /There is no operation toString/);
  assert.deepEqual(one.map((o: { op: string }) => o.op), ["glow"]);
  assert.match(color, /recolor1: color is 3\. Allowed: a colour such as/);
  assert.equal(readFileSync(join(p.dir, ".threert/edit/assets-rock.json"), "utf8"), was);
  assert.equal((await p.json("set", "rock", "recolor1.color", "#2020CC")).steps[1].color, "#2020cc");
});

test("a way up that no step uses is refused", async () => {
  const p = project(), step = '{"op":"scale","height":2}';
  await p.ok("apply", "rock", "--up", "-1,0,0", "--step", step);
  assert.deepEqual(JSON.parse(readFileSync(join(p.dir, ".threert/edit/assets-rock.json"), "utf8")).versions[0].steps[0].up, [-1, 0, 0]);
  writeFileSync(join(p.dir, "change.json"), '{"change":[{"step":"scale1","height":3}]}');
  const [change, set, two, more] = await Promise.all([p.no("apply", "rock", "--up", "1,0,0", "--plan", "change.json"), p.no("set", "rock", "scale1.height", "3", "--up", "1,0,0"), p.no("apply", "rock", "--up", "1,0", "--step", step), p.no("set", "rock", "scale1.height.x", "0.2")]);
  assert.match(change, /--up is for new steps that ask for it \(scale\), and this plan has none/); assert.match(set, /set does not take --up/); assert.match(two, /--up needs three numbers/); assert.match(more, /<step>\.<value> <number or colour>/);
  // Colours have no up and down. What is no plan is told what is wrong with it, and not something about --up.
  writeFileSync(join(p.dir, "bare.json"), step); writeFileSync(join(p.dir, "one.json"), `{"add":${step}}`); writeFileSync(join(p.dir, "both.json"), `{"add":[{"op":"glow"},${step}]}`);
  const [colour, bare, one, both] = await Promise.all([p.no("apply", "rock", "--up", "1,0,0", "--step", '{"op":"recolor"}'), ...["bare", "one"].map(f => p.no("apply", "rock", "--up", "1,0,0", "--plan", f + ".json")), p.ok("apply", "rock", "--dry-run", "--up", "1,0,0", "--plan", "both.json")]);
  assert.match(colour, /--up is for new steps that ask for it/); assert.match(bare, /This is a single step\. Put it into a plan's list add/); assert.match(one, /add has to be a list/); assert.match(both, /would change/);
  assert.match(await p.ok("apply", "rock", "--plan", "change.json"), /version 2/);
});

test("set answers as apply does, also when the change shows nowhere", async () => {
  const p = project();
  await p.ok("apply", "crate", "--step", '{"op":"scale","part":"Lid","size":1.2}');
  assert.match(await p.ok("set", "crate", "scale1.size", "1.4"), /is at version 2\n.*Changed parts: Lid/s);
  await p.ok("apply", "rock", "--step", '{"op":"glow","strength":0}');
  assert.match(await p.ok("apply", "rock", "--step", '{"op":"recolor","amount":0}'), /is at version 2\n.*Changed parts: none/s);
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
  w.json.buffers!.push({ uri: "walk.bin", byteLength: 4 });
  save("apart", writeGLB(w));
  assert.deepEqual((await p.json("export", "apart", "--out", "other")).warnings, ["lid.png", "walk.bin"].map(f => ({ step: "files", message: `${f} is a file of its own. Copy it beside the exported file` })));
  // Somebody who names a file does not get a folder of that name.
  for (const out of ["edited/good.glb", "assets/good.glb", good.path]) assert.match(await p.no("export", "good", "--out", out), /--out takes a folder, not the file .*For example --out edited/);
  // The same again is no harm. Somebody's own work under that name is.
  assert.equal((await p.json("export", "good")).path, good.path);
  writeFileSync(good.path, "mine");
  assert.match(await p.no("export", "good"), /assets-good-v1\.glb is there already, with something else in it\. Nothing was written\. Name another folder with --out/);
  assert.equal(readFileSync(good.path, "utf8"), "mine");
  assert.deepEqual(readdirSync(p.dir).sort(), [".threert", "assets", "assets-bad-v1.glb", "assets-good-v1.glb", "assets-rock-v0.glb", "other"]);
});

test("a renamed asset and a broken draft are listed with the reason, and the rest works", async () => {
  const p = project();
  for (const name of ["rock", "crate", "lantern"]) await p.ok("apply", name, "--step", '{"op":"scale","height":0.8}');
  renameSync(join(p.dir, "assets/rock.glb"), join(p.dir, "assets/stone.glb"));
  writeFileSync(join(p.dir, ".threert/edit/assets-crate.json"), "<<<<<<< HEAD\n{}\n=======");
  writeFileSync(join(p.dir, ".threert/edit/assets-old.json"), "{");
  const [rows, text, show, crate] = await Promise.all([p.json("list"), p.ok("list"), p.ok("show", "lantern"), p.no("show", "crate")]);
  const of = (key: string) => rows.find((r: { key: string }) => r.key === key);
  assert.equal(rows.length, 7);
  assert.deepEqual([of("assets/rock.glb").version, of("assets/rock.glb").steps], [1, ["scale1"]]);
  assert.match(of("assets/rock.glb").error, /source file of assets\/rock.glb is gone/);
  assert.match(of("assets/crate.glb").error, /The draft .*assets-crate\.json can't be read/);
  assert.match(of(".threert/edit/assets-old.json").error, /can't be read/);
  assert.match(text, /assets\/mushroom\.glb {2}·/);
  assert.match(show, /Version 1/);
  assert.match(crate, /The draft .*assets-crate\.json can't be read/);
  assert.match(await p.ok("undo", "rock"), /version 0/);
});

test("show and export say that the source is another one, and name an edit that it cannot display", async () => {
  const p = project();
  await p.ok("apply", "crate", "--step", '{"op":"glow","part":"Lid"}');
  const glb = readGLB(bytesOf("crate"));
  delete glb.json.nodes!.find(n => n.name === "Lid")!.mesh;
  writeFileSync(join(p.dir, "assets/crate.glb"), writeGLB(glb));
  for (const command of ["show", "export"]) {
    assert.match(await p.ok(command, "crate"), /glow1.*no part Lid.*Warning, source: The asset's file has changed since the first edit/s);
    const [glow, source] = (await p.json(command, "crate")).warnings;
    assert.deepEqual([glow.step, source.step], ["glow1", "source"]);
    assert.match(glow.message, /no part Lid/);
  }
});
