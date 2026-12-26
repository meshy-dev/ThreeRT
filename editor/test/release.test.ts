// Ordinary builds with the saved edits in them: they show what the live game shows, and have nothing of the editor.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { Worker } from "node:worker_threads";
import { build as bundle } from "esbuild";
import { bytesOf, checks, dressed, elsewhere, roofed } from "./samples.ts";
import { editsFile, editsLeftOut, editsModule } from "../release/edits.ts";
import { Store } from "../asset/store.ts";
import type { Plan } from "../asset/plan.ts";

Object.assign(globalThis, { self: globalThis, location: { href: "http://game/index.html" } });
const load = (name: string): Promise<any> => import(name), repo = resolve(import.meta.dirname, "../..");
let dir: string, project: string, store: Store, postKey: string, heldKey: string;
const edit = (key: string, add: Plan["add"], ...on: string[]) => store.apply(key, { add }, on.length ? { on } : {}, "cli");

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "edit-release-"));
  project = join(dir, "yard");
  cpSync(join(repo, "editor/sample/rock-yard"), project, { recursive: true, filter: f => !/[\\/](\.threert|edits)([\\/]|$)/.test(f) });
  symlinkSync(join(repo, "node_modules"), join(project, "node_modules"));
  store = new Store(project);
  const THREE = await load("three/webgpu"), { saveMesh } = await load("../game/made.ts"), { fingerprint } = await load("../game/track.ts");
  const post = new THREE.Mesh(new THREE.CylinderGeometry(0.1, 0.1, 1, 8), new THREE.MeshStandardMaterial({ color: "#8a6a48" })), { array } = post.geometry.attributes.position;
  post.name = "Post";
  postKey = `code:Post-${fingerprint(new Uint8Array(array.buffer))}`;
  store.saveMade(postKey, saveMesh(post));
  heldKey = `code:Model-${fingerprint(bytesOf("mushroom"))}`;
  store.saveMade(heldKey, bytesOf("mushroom"));
});
after(() => rmSync(dir, { recursive: true, force: true }));

const PICTURE = checks([220, 30, 30], [30, 30, 220]), COLORS = ["ff0000", "00ff00", "0000ff", "ffff00", "ff00ff", "00ffff"];
/** Every copy gets a colour of its own, so that a picture tells its number. */
function saveEdits() {
  edit("assets/rock.glb", [{ op: "scale", height: 1.5 }]);
  edit(postKey, [{ op: "scale", height: 2 }]);
  // One of them keeps half of the game's colour.
  for (const [i, c] of COLORS.entries()) { edit("assets/rock.glb", [{ op: "recolor", color: "#" + c, amount: i === 3 ? 0.5 : 1 }], `rock#${i + 1}`); edit(postKey, [{ op: "recolor", color: "#" + c, amount: 1 }], `Post#${i + 1}`); }
  edit("assets/rock.glb", [{ op: "flatten", where: "top", depth: 0.3 }], "rock#2");
  edit(heldKey, [{ op: "recolor", color: "#123456" }, { op: "move", right: 3 }]);
  // One stands somewhere else, one post is turned, and one of the many in a pile lies beside it.
  edit("assets/rock.glb", [{ op: "move", right: 1.5, away: -2 }], "rock#3");
  edit(postKey, [{ op: "move", up: 1, turn: 90 }], "Post#2");
  store.apply("assets/rock.glb", { add: [{ op: "move", away: 7 }] }, { on: ["rock#6"], things: { object: { part: "0/0", up: 0, nth: 1, about: [0, 0, 0] } } }, "cli");
  // Parts from another program, on one copy and on something that is inside the game's code. That one has a new picture.
  store.replace("assets/rock.glb", elsewhere(bytesOf("rock"), p => ({ ...roofed(p, 0.8), material: -1 })), { on: ["rock#3"] });
  store.replace(heldKey, dressed(elsewhere(new Uint8Array(readFileSync(store.export(heldKey, join(dir, "out"))[0].path)), p => p.name === "Cap" ? roofed(p) : undefined), { Cap: { color: PICTURE } }), {});
}

/** The game as the live editor shows it, as a build does, and without edits. */
async function play(mode: "live" | "build" | "plain", options = {}, site = "assets/"): Promise<any> {
  const made = (key: string) => key.startsWith("code:") ? { made: Buffer.from(store.source(key).bytes).toString("base64") } : {};
  const parts = (key: string) => ({ parts: Object.fromEntries([...store.parts(store.get(key).steps)].map(([name, bytes]) => [name, Buffer.from(bytes).toString("base64")])) });
  const hello = { t: "hello", assets: store.keys().map(key => ({ ...store.get(key), ...made(key), ...parts(key) })) }, module = join(project, `release-${plays++}.ts`);
  writeFileSync(module, editsModule(project, { physics: ["@dimforge/rapier3d-compat"], ...options })!);
  return new Promise((done, fail) => new Worker(join(import.meta.dirname, "release-game.ts"), { workerData: { mode, module, hello, site } }).on("message", done).on("error", fail));
}
let plays = 0;

test("a build shows on every copy what the live game shows, and leaves the game alone", async () => {
  saveEdits();
  assert.equal(editsModule(project)!.match(/made":/g)!.length, 1, "a file inside the game's code is not there twice");
  const [live, built, plain, rooted] = await Promise.all([play("live"), play("build"), play("plain"), play("build", { root: "assets" }, "")]);
  for (const [i, d] of built.draws.entries()) assert.deepEqual(d, live.draws[i], `frame ${i}`);
  assert.deepEqual(built.boxes, live.boxes);
  assert.deepEqual(rooted.draws, built.draws, "with a site that starts at the assets folder");
  // And what they show is the edits.
  const of = (run: any, frame: number, name: string): string => run.draws[frame].findLast((l: string) => l.startsWith(name + " ")).slice(name.length + 1), color = (frame: number, name: string) => of(built, frame, name).split(" ")[1].split(",")[0];
  assert.deepEqual(["rock a", "rock b", "wall", "pile", "Post", "mushroom"].map(n => color(6, n)), ["00ff00", "0000ff", "ff00ff", "00ffff", "ffff00", "123456"], "copies in the order the game makes them");
  assert.deepEqual([color(14, "rock a"), color(14, "rock b")], ["00ff00", "0000ff"], "a level that starts again");
  assert.deepEqual([color(94, "rock a"), color(94, "rock b")], ["00ff00", "0000ff"], "and again, in another scene");
  assert.deepEqual([color(17, "rock a"), color(20, "rock a")], ["ffffff", "00ff00"], "a hit flash");
  assert.deepEqual([color(24, "rock c") === color(84, "rock c"), of(plain, 84, "rock c").split(" ")[1].split(",")[0]], [false, "227733"], "a look that the game leaves on");
  assert.notDeepEqual(built.boxes, plain.boxes, "the colliders follow");
  const shape = (run: any, name: string) => of(run, 6, name).split("@")[0], place = (run: any, frame: number, name: string) => of(run, frame, name).split(/[@ ]/)[1].split(",").map(Number);
  const moved = (frame: number, name: string) => { const from = place(plain, frame, name); return place(built, frame, name).map((v, i) => +(v - from[i]).toFixed(3)); };
  assert.deepEqual([6, 14, 94].map(f => moved(f, "rock b")), Array(3).fill([0, 0, 1.5, 0, 2]), "it stands somewhere else, also when the level starts again");
  assert.deepEqual([moved(6, "rock a"), moved(6, "rock c"), moved(6, "pile")], [[0, 0, 0, 0, 0], [0, 0, 0, 0, 0], [0, 0, 0, 0, -7]]);
  assert.deepEqual([0, 6, 70].map(f => moved(f, "mushroom")), Array(3).fill([0, 0, 3, 0, 0]), "also what the game puts back in every frame");
  assert.deepEqual(built.stand, live.stand);
  assert.deepEqual(["x", "z"].map((_, i) => +(built.stand["rock b"][i * 2] - plain.stand["rock b"][i * 2]).toFixed(3)), [1.5, 2], "and so does its collider");
  assert.deepEqual(["rock b", "mushroom"].map(n => shape(built, n) === shape(plain, n)), [false, false], "parts from another program");
  const pictured = (run: any) => run.draws.map((d: string[], i: number) => d.some(l => l.startsWith("mushroom ") && l.endsWith(`picture of ${PICTURE.length}`)) ? i : -1).filter((i: number) => i >= 0);
  assert.deepEqual([pictured(built), pictured(plain)], [pictured(live), []]);
  assert.equal(pictured(built)[0], 0, "a picture from there is on the very first one that the game draws");
  assert.deepEqual(built.draws[70].filter((l: string) => /^(crate|lantern|mirror|draw)/.test(l)), plain.draws[70].filter((l: string) => /^(crate|lantern|mirror|draw)/.test(l)), "nothing else changes");
  assert.deepEqual(built.webgl, built.draws.at(-1).slice(0, 4), "a WebGLRenderer draws the same");
  assert.ok(built.untouched, "the game's clock, timers and frames are its own");
  assert.deepEqual(built.log, plain.log, "what the game measures, finds on its materials and draws by lot is as without edits");
  assert.deepEqual(built.said, []);
});

test("with edits of the project's files alone, nothing else is looked at and the numbers are the same", async () => {
  for (const key of [postKey, heldKey]) rmSync(store.file(key));
  const [live, built] = await Promise.all([play("live"), play("build")]);
  for (const [i, d] of built.draws.entries()) assert.deepEqual(d, live.draws[i], `frame ${i}`);
  assert.deepEqual(built.boxes, live.boxes);
  assert.match(built.draws[6].join(), /rock a \S+ 00ff00/);
});

/** `threert build --renderer hybrid --js-only`. */
const build = (name: string, ...more: string[]) => new Promise<{ code: number | null; said: string; script?: string }>(done => {
  const out = join(dir, name), run = spawn(process.execPath, [join(repo, "cli/threert.ts"), "build", "--renderer", "hybrid", "--js-only", "--project", project, "--out", out, ...more]);
  let said = "";
  for (const s of [run.stdout, run.stderr]) s.on("data", d => { said += d; });
  run.on("close", code => done({ code, said, script: code === 0 ? readFileSync(join(out, "sample.js"), "utf8") : undefined }));
});

test("an ordinary build takes the edits along, and without any it is what it was", async () => {
  rmSync(store.folder, { recursive: true, force: true });
  const bare = await build("bare");
  assert.equal(bare.code, 0, bare.said);
  edit("assets/rock.glb", [{ op: "scale", height: 1.5 }]);
  edit("assets/crate.glb", [{ op: "recolor", color: "#ff0000" }]);
  store.move("assets/crate.glb", -1);
  const [full, off] = await Promise.all([build("full"), build("off", "--no-edits")]);
  assert.match(full.said, /With the saved edits/);
  assert.equal(off.script, bare.script, "--no-edits");
  assert.match(editsLeftOut(project)!, /not in this build/, "what the other builds say");
  assert.doesNotMatch(bare.said + off.said, /edits/);
  assert.ok(full.script!.includes('key:"assets/rock.glb"') && !full.script!.includes('key:"assets/crate.glb"'), "an edit that is undone stays out");
  // Nothing of the editor, and no clock but the real one.
  for (const word of ["__live", "threert-live-edit", "11fe", "Pause and edit"]) assert.ok(!full.script!.includes(word), word);
  store.move("assets/rock.glb", -1);
  assert.equal((await build("undone")).script, bare.script, "all undone");
  assert.equal(editsLeftOut(project), undefined);
});

test("a build by the project's own Vite finds the files of the public folder, whatever its name, and those beside the page", async () => {
  const root = mkdtempSync(join(tmpdir(), "edit-vite-")), files = ["static/rock.glb", "assets/crate.glb", "src/lamp.glb"], own = new Store(root);
  for (const f of files) { mkdirSync(join(root, f, ".."), { recursive: true }); writeFileSync(join(root, f), bytesOf("rock")); own.apply(f, { add: [{ op: "scale", height: 2 }] }, {}, "cli"); }
  const warned: string[] = [], { warn } = console;
  console.warn = text => { warned.push(text); };
  const written = await editsFile(root, join(root, "ui/game.html"), { base: root, vite: { publicDir: join(root, "static") }, assets: join(root, "assets") }).finally(() => { console.warn = warn; });
  const site = JSON.parse(readFileSync(written!, "utf8").match(/site: \{ root: ("\w+"), files: (\{.*?\}) \}/)!.slice(1).reduce((r, f) => `{"root":${r},"files":${f}}`));
  assert.deepEqual(site, { root: "static", files: { "assets/crate.glb": "assets/crate.glb" } });
  assert.equal(warned.length, 1);
  assert.match(warned[0], /src\/lamp\.glb may not show/);
  // The game's page, in a folder of the site and later at an address that the game has given it.
  const g = globalThis as any, { location } = g, { fileIn } = await import("../game/track.ts" as string);
  try {
    g.location = { href: "http://localhost/ui/game.html" };
    g.__native = {};
    const found = fileIn(site);
    g.location = { href: "http://localhost/level/2" };
    assert.deepEqual(["/rock.glb", "/assets/crate.glb", "blob:http://localhost/1"].map(found), ["static/rock.glb", "assets/crate.glb", ""]);
    delete g.__native;
    g.location = { href: "http://games/mine/ui/game.html" };
    const page = fileIn({ root: "public", page: "ui/game.html" });
    g.location = { href: "http://games/mine/level/2" };
    assert.deepEqual(["/mine/rock.glb", "/rock.glb"].map(page), ["public/rock.glb", ""]);
  } finally { delete g.__native; g.location = location; rmSync(root, { recursive: true, force: true }); }
});

test("the module has what applies the edits and nothing of the editor", async () => {
  store.move("assets/rock.glb", 1);
  const file = join(project, "release.ts");
  writeFileSync(file, editsModule(project)!);
  const { metafile } = await bundle({ entryPoints: [file], bundle: true, write: false, metafile: true, packages: "external", format: "esm" });
  assert.deepEqual(Object.keys(metafile.inputs).map(f => basename(f)).sort(), ["fade.ts", "frames.ts", "glb.ts", "made.ts", "measure.ts", "model.ts", "older.ts", "ops.ts", "parts.ts", "physics.ts", "pictures.ts", "pixels.ts", "place.ts", "plan.ts", "player.ts", "release.ts", "swap.ts", "textures.ts", "track.ts"]);
});

test("a build says what a step can't do any more since the asset was exported again", () => {
  const root = mkdtempSync(join(tmpdir(), "edit-again-")), own = new Store(root), file = join(root, "assets/crate.glb"), warned: string[] = [], { warn } = console;
  mkdirSync(join(root, "assets")); writeFileSync(file, bytesOf("crate"));
  own.replace("assets/crate.glb", elsewhere(bytesOf("crate"), p => p.name === "Lid" ? roofed(p) : undefined), {});
  console.warn = text => { warned.push(text); };
  try {
    assert.ok(editsModule(root)); assert.deepEqual(warned, []);
    writeFileSync(file, elsewhere(bytesOf("crate"), p => p.name === "Lid" ? { name: "Cover" } : undefined));
    assert.ok(editsModule(root));
  } finally { console.warn = warn; rmSync(root, { recursive: true, force: true }); }
  assert.equal(warned.length, 1, warned.join("\n"));
  assert.match(warned[0], /assets-crate\.json, replace1: .*Lid/);
});

test("a broken list stops the build and says which one it is", async () => {
  const list = store.file("assets/crate.glb"), broken = (text: string, says: RegExp) => { writeFileSync(list, text); assert.throws(() => editsModule(project), says); };
  broken("{", /edits\/assets-crate\.json can't be read.*--no-edits/s);
  broken(JSON.stringify({ asset: "assets/crate.glb", source: "", current: 1, versions: [{ id: 1, by: "cli", steps: [{ id: "melt1", op: "melt", values: {}, seed: 1, up: [0, 1, 0] }], sliders: [] }] }), /edits.assets-crate\.json has a step that can't be done: .*melt/s);
  const [stopped, off] = await Promise.all([build("broken"), build("broken-off", "--no-edits")]);
  assert.equal(stopped.code, 1);
  assert.match(stopped.said, /The saved edits can't go into the build/);
  assert.equal(off.code, 0, off.said);
  rmSync(list);
});
