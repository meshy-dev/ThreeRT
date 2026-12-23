// threert edit on its own, without the game: every command as a person or an agent would type it.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";

const threert = resolve(import.meta.dirname, "../threert.ts"), dirs: string[] = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
function project() {
  const dir = mkdtempSync(join(tmpdir(), "edit-cli-"));
  dirs.push(dir);
  cpSync(resolve(import.meta.dirname, "../live-edit/sample/rock-yard/assets"), join(dir, "assets"), { recursive: true });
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
