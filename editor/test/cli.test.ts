// threert edit on its own, without the game: every command as a person or an agent would type it.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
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
  // Two rocks that were clicked in the game, one of them on its side.
  writeFileSync(join(p.dir, "edits/map.json"), JSON.stringify({ "assets/rock.glb": { name: "rock", copies: [{ id: "rock#1", up: [0, 1, 0] }, { id: "rock#2", up: [1, 0, 0] }] } }));
  const was = readFileSync(file, "utf8");
  const [undo, redo, copy, typo, list, play, dry, wrong, height, expect, two, unknown, help] = await Promise.all([
    p.no("undo", "rock", "--dry-run"), p.no("redo", "rock", "--dry-run"), p.no("undo", "rock", "--copy", "rock#2"), p.no("set", "rock", "flatten1.depth", "0.7", "--dryrun"), p.no("list", "--copy", "rock#1"), p.no("play", "--dry-run"),
    p.ok("set", "rock", "flatten1.depth", "0.7", "--dry-run"), p.no("set", "rock", "flatten1.depth", "7", "--dry-run"), p.no("set", "rock", "flatten1.above", "0.5", "--dry-run"), p.no("undo", "rock", "--expect", "1"),
    p.no("preview", "rock", "--out", "x.png", "--copy", "rock#1,rock#2"), p.no("preview", "rock", "--out", "x.png", "--copy", "rock#7"), p.ok("undo", "--help")]);
  assert.match(undo, /undo does not take --dry-run.*--expect/s);
  assert.match(redo, /--dry-run/); assert.match(copy, /--copy/); assert.match(typo, /--dryrun.*--dry-run/s); assert.match(list, /--copy/); assert.match(play, /play does not take --dry-run/);
  assert.match(dry, /would change/);
  assert.match(wrong, /depth is 7.*0\.02 to 0\.8/s);
  assert.match(height, /no number called above/);
  assert.match(expect, /version 2, not 1/);
  assert.match(two, /shows one copy.*rock#1, rock#2/s);
  assert.match(unknown, /no copy rock#7.*rock#1, rock#2/s);
  assert.match(help, /threert edit undo <asset>/);
  assert.equal(readFileSync(file, "utf8"), was);

  // For one copy only: the other one keeps its value.
  const { steps } = await p.json("set", "rock", "flatten1.depth", "0.7", "--copy", "rock#2");
  assert.equal(steps.length, 2);
  const now = JSON.parse(readFileSync(file, "utf8")).versions.at(-1).steps as { values: { depth: number }; on?: string[]; except?: string[] }[];
  assert.deepEqual(now.map(s => [s.values.depth, s.on, s.except]), [[0.5, undefined, ["rock#2"]], [0.7, ["rock#2"], undefined]]);
  assert.match(await p.no("preview", "rock", "--out", "x.png", "--copy", "rock#1,rock#2"), /shows one copy/);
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

test("a web build does not miss an asset whose edits are all undone", async () => {
  const p = project();
  for (const name of ["rock", "crate"]) await p.ok("apply", name, "--step", '{"op":"scale","size":1.5}');
  await p.ok("undo", "rock");
  rmSync(join(p.dir, "assets/rock.glb"));
  writeFileSync(join(p.dir, "index.html"), '<script type="importmap">{"imports":{"three":"https://cdn.example/three.module.js"}}</script><script type="module">import "three";</script>');
  const said = await new Promise<string>((done, fail) => execFile(process.execPath, [threert, "build", "web", "--project", p.dir], (e, out, err) => e ? fail(e) : done(out + err)));
  assert.match(said, /with the saved edits/);
  assert.doesNotMatch(said, /rock/);
});

test("a note on the command line starts one model process, not the spare ones of a game", { skip: process.platform === "win32" }, async () => {
  const p = project(), path = process.env.PATH, reply = { type: "result", structured_output: { add: [{ op: "scale", values: [{ name: "height", value: 1.3 }] }] } };
  writeFileSync(join(p.dir, "claude"), `#!/bin/sh\necho started >> ${p.dir}/log\nread note\nsleep 1\necho '${JSON.stringify(reply)}'\n`, { mode: 0o755 });
  process.env.PATH = `${p.dir}:${path}`;
  try { assert.equal((await p.json("note", "rock", "taller")).version, 1); } finally { process.env.PATH = path; }
  assert.equal(readFileSync(join(p.dir, "log"), "utf8"), "started\n");
});
