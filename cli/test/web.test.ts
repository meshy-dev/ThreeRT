// The web build of small projects of every kind. Two parts need more than this repository installs:
//   THREERT_TEST_VITE    the roots of installed Vite projects (three, @dimforge/rapier3d-compat, vite, vite-plugin-singlefile)
//   THREERT_TEST_CHROME  any value: also open the pages in this computer's Chrome
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { buildSync } from "esbuild";
import type { Browser } from "playwright-core";
import { buildWeb, serveFolder, type GameFacts, type WebOptions } from "../src/web.ts";
import { evidence, isThree, rendererOf, versionIn } from "../src/web-scan.ts";
import { APART } from "../../editor/game/names.ts";
import { gameNames, needsPage } from "../../editor/tool/build.ts";

const REPO = resolve(import.meta.dirname, "../.."), PACKAGES = join(REPO, "node_modules"), VITE = (process.env.THREERT_TEST_VITE ?? "").split(delimiter).filter(Boolean), CHROME = !!process.env.THREERT_TEST_CHROME;
const three = JSON.parse(readFileSync(join(PACKAGES, "three/package.json"), "utf8")).version as string;

function project(t: TestContext, files: Record<string, string | Uint8Array>, packages?: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "threert-web-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) { mkdirSync(dirname(join(root, name)), { recursive: true }); writeFileSync(join(root, name), text); }
  if (packages) symlinkSync(packages, join(root, "node_modules"), "junction");
  return root;
}
const list = (dir: string) => readdirSync(dir, { recursive: true, withFileTypes: true }).filter(f => f.isFile()).map(f => join(f.parentPath, f.name).slice(dir.length + 1).replaceAll("\\", "/")).sort();
const read = (dir: string, file: string) => readFileSync(join(dir, file), "utf8");

/** Notes that it ran, and what it could see. */
const BEFORE = `import * as THREE from "three/webgpu";
import { float } from "three/tsl";
const g = globalThis as any;
g.seen = { THREE, tsl: typeof float, webgpu: "WebGPURenderer" in THREE, files: "__THREERT_FILES__", ahead: [...(g.order ?? [])] };
g.order = ["before"];
g.__live = { performance: { now: () => 7 }, random: () => 0.5 };
`;
/** One script of a game. It needs our module to have run, as an edited game does. */
const part = (name: string) => `(globalThis.order ??= []).push(${JSON.stringify(name)} + (performance.now() === 7 ? "" : "!"));\n`;
const DRAW = `globalThis.same = globalThis.seen?.THREE.Object3D === THREE.Object3D;
const draw = new THREE.WebGLRenderer(); draw.setSize(64, 64); document.body.append(draw.domElement);
const scene = new THREE.Scene(); scene.background = new THREE.Color(1, 0, 0); draw.render(scene, new THREE.Camera());\n`;
const page = (body: string, head = "") => `<!doctype html><html><head><meta charset="utf-8"><link rel="icon" href="data:,">${head}</head><body>${body}</body></html>`;
const names = (file: string) => { const all = gameNames(file); return all && { "performance": all.performance, "Math.random": all["Math.random"] ?? "Math.random" }; };

let chrome: Promise<Browser> | undefined;
test.after(async () => { await (await chrome)?.close(); });
interface Visit { order?: string[]; same?: boolean; seen?: { tsl: string; webgpu: boolean; files: string; ahead: string[] }; errors: string[]; more?: unknown }
/** What the page did in a real browser. */
async function visit(dir: string, name = "index.html"): Promise<Visit> {
  const { chromium } = await import("playwright-core"), browser = await (chrome ??= chromium.launch({ channel: "chrome", headless: true, args: ["--use-angle=metal", "--enable-unsafe-webgpu"] }));
  const { url, close } = await serveFolder(dir), tab = await browser.newPage(), errors: string[] = [];
  tab.on("pageerror", e => errors.push(e.message));
  tab.on("console", m => { if (m.type() === "error") errors.push(m.text()); });
  tab.on("response", r => { if (r.status() >= 400) errors.push(`${r.status()} ${r.url()}`); });
  try {
    await tab.goto(url + name, { waitUntil: "load" });
    await tab.waitForFunction(() => (globalThis as any).same !== undefined, undefined, { timeout: 10_000 }).catch(() => errors.push("the game didn't start"));
    return { ...await tab.evaluate(() => { const g = globalThis as any; return { order: g.order, same: g.same, more: g.more, seen: g.seen && { ...g.seen, THREE: undefined } }; }), errors };
  } finally { await tab.close(); await close(); }
}
/** Builds a project with our module and opens it. `order`: the game's scripts as the page runs them by itself. */
async function played(root: string, order: string[], options: Partial<WebOptions> = {}, name?: string) {
  writeFileSync(join(root, "ours.ts"), BEFORE);
  const made = await buildWeb({ project: root, out: join(root, ".threert/web"), before: join(root, "ours.ts"), define: names, ...options });
  if (CHROME) {
    const { seen, ...did } = await visit(made.out, name);
    assert.deepEqual({ order: did.order, same: did.same, errors: did.errors, ahead: seen?.ahead }, { order: ["before", ...order], same: true, errors: [], ahead: [] });
    assert.deepEqual([seen!.webgpu, seen!.tsl !== "undefined"], made.renderer === "webgpu" ? [true, true] : [false, false]);
    assert.deepEqual(JSON.parse(seen!.files), made.files);
    return { made, more: did.more };
  }
  return { made };
}

test("the renderer is the one that the game makes, whatever its comments and types say", async () => {
  const of = async (code: string) => rendererOf([await evidence(code, "ts")]);
  assert.equal(await of(`import * as THREE from "three"; // WebGPURenderer some day\nlet r: THREE.WebGPURenderer; new THREE.WebGLRenderer();`), "webgl");
  assert.equal(await of(`import { WebGPURenderer as R } from "three/webgpu"; new R();`), "webgpu");
  assert.equal(await of(`import * as THREE from "three/webgpu"; const r = navigator.gpu ? new THREE.WebGPURenderer() : new THREE.WebGLRenderer();`), "webgpu");
  assert.equal(await of(`const { WebGLRenderer } = await import("three"); import { color } from "three/webgpu";`), "webgl");
  assert.equal(await of(`import { Pass } from "three/webgpu"; start(Pass);`), "webgpu");
  assert.equal(await of(`console.log("no renderer here")`), "webgl");
});

test("a game with a threert.json plays in a page if Vite builds it or it draws with WebGL", async t => {
  const manifest = JSON.stringify({ name: "Game", id: "com.example.game", version: "0.1.0", build: 1, entry: "src/main.ts", input: { keyboard: { needs: ["input.text", "input.pointer"] } }, renderer: "hybrid" });
  const game = (code: string, more: Record<string, string> = {}) => project(t, { "threert.json": manifest, "src/main.ts": code, ...more }), gpu = `import * as THREE from "three/webgpu"; new THREE.WebGPURenderer();`;
  assert.equal(await needsPage(game(`import * as THREE from "three"; new THREE.WebGLRenderer();`)), true);
  assert.equal(await needsPage(game(gpu)), false);
  assert.equal(await needsPage(game(`import "elsewhere";`)), false, "nobody knows");
  assert.equal(await needsPage(game(gpu, { "package.json": `{"devDependencies":{"vite":"^6.0.0"},"scripts":{"build":"vite build"}}` })), true);
  assert.equal(await needsPage(join(REPO, "editor/sample/rock-yard")), false);
});

test("three.js and its version are recognised in a package, a copy and a CDN's address", () => {
  const core = readFileSync(join(PACKAGES, "three/build/three.core.js"), "utf8"), minor = three.split(".").slice(0, 2).join(".");
  assert.ok(isThree("lib/renamed.js", core));
  assert.ok(!isThree("game.js", `console.log(window.__THREE__, THREE.REVISION); export { game };`));
  assert.equal(versionIn("", core), minor);
  assert.equal(versionIn("https://cdn.example/npm/three@0.169.0/build/three.module.js"), "0.169.0");
  assert.equal(versionIn("https://cdn.example/ajax/libs/three.js/r128/three.min.js"), "0.128");
});

test("a page with an import map: our module goes ahead of its classic scripts and modules, in the page's own order", async t => {
  const root = project(t, {
    "index.html": page(`<script src="state.js"></script><!-- <script src="old.js"></script> -->
<script type="importmap">{"imports": {"three": "./lib/three.module.js"}}</script>
<script type="module" async>import * as THREE from "three"; import "./sub/world.js"; ${part("inline module")}${DRAW}</script>
<script>${part("inline classic")}window.text = "<\\/script>";</script>
<script src="late.js" defer></script>`),
    "state.js": part("state"), "late.js": part("late"), "sub/world.js": part("world"), "sub/never.js": "performance.now();\n", ".env": "SECRET=1", "edits/map.json": "{}", "models/a.bin": "123",
  });
  for (const f of ["three.module.js", "three.core.js"]) { mkdirSync(join(root, "lib"), { recursive: true }); cpSync(join(PACKAGES, "three/build", f), join(root, "lib", f)); }
  const { made } = await played(root, ["state", "inline classic", "late", "world", "inline module"]);
  assert.deepEqual({ ...made, out: "" }, { out: "", page: "index.html", renderer: "webgl", three: three.split(".").slice(0, 2).join("."), physics: [], root: "", files: {} });
  assert.deepEqual(list(made.out), [".threert-web", "index.html", "late.js", "lib/three.core.js", "lib/three.module.js", "models/a.bin", "ours.ts", "state.js", "sub/never.js", "sub/world.js", "threert-inline-1.js"]);
  const html = read(made.out, "index.html");
  assert.ok(html.indexOf("importmap") < html.indexOf("seen") && html.indexOf("seen") < html.indexOf("state.js") && html.indexOf("late.js") < html.indexOf("world.js"));
  assert.match(html, /<!-- <script src="old.js"><\/script> -->/);
  assert.match(read(made.out, "state.js"), /__live\.performance/);
  // three.js keeps real time apart from its own clock, and what the page doesn't run is left alone.
  assert.match(read(made.out, "lib/three.core.js"), /__live\.performance/);
  assert.ok(!read(made.out, "lib/three.module.js").includes("__live"));
  assert.equal(read(made.out, "sub/never.js"), "performance.now();\n");
  assert.equal(read(root, "state.js"), part("state"));
});

test("scripts that wait for the page keep their order with the modules", async t => {
  const root = project(t, {
    "index.html": page(`<script type="module" src="game.js"></script><script defer src="hud.js"></script><script src="now.js"></script><script defer src="end.js"></script>`, `<script type="importmap">{"imports": {"three": "./lib/three.module.js"}}</script>`),
    "game.js": `import * as THREE from "three"; ${part("game")}globalThis.score = 1;\n${DRAW}`, "hud.js": part("hud") + "score.toFixed();", "now.js": part("now"), "end.js": part("end"),
  });
  for (const f of ["three.module.js", "three.core.js"]) { mkdirSync(join(root, "lib"), { recursive: true }); cpSync(join(PACKAGES, "three/build", f), join(root, "lib", f)); }
  const { made } = await played(root, ["now", "game", "hud", "end"]), html = read(made.out, "index.html");
  assert.deepEqual(["now.js", "game.js", "hud.js", "end.js"].map(f => html.indexOf(f)).map((at, i, all) => at > (all[i - 1] ?? 0)), [true, true, true, true]);
});

test("a page that imports three.js by its address, without an import map", async t => {
  const build = (name: string) => readFileSync(join(PACKAGES, "three/build", name));
  const root = project(t, {
    "index.html": page(`<script type="module" src="js/game.js"></script><script>window.closing = /<\\/script>/.source;</script>`), "vendor/three.module.js": build("three.module.js"), "vendor/three.core.js": build("three.core.js"),
    "js/game.js": `import * as THREE from "../vendor/three.module.js"; ${part("game")}globalThis.more = window.closing;\n${DRAW}`,
  });
  const { more } = await played(root, ["game"]);
  if (CHROME) assert.equal(more, "<\\/script>");
});

test("without a module of ours a page is copied as it is", async t => {
  const html = page(`<script src="a.js"></script><script type="module">import "./b.js"; new THREE.WebGLRenderer()</script>`), root = project(t, { "index.html": html, "a.js": "performance.now()", "b.js": "1" });
  const { out } = await buildWeb({ project: root, out: join(root, "site") });
  assert.deepEqual(list(out), [".threert-web", "a.js", "b.js", "index.html"]);
  assert.equal(read(out, "index.html"), html);
  // The next build doesn't take the last one for a part of the game.
  assert.deepEqual(list((await buildWeb({ project: root, out: join(root, "other") })).out), [".threert-web", "a.js", "b.js", "index.html"]);
  await assert.rejects(buildWeb({ project: root, out: join(root, "other"), before: join(root, "a.js") }), /doesn't load a three.js of its own/);
});

test("a page with a global THREE gets our module between three.js and the game", async t => {
  const root = project(t, { "index.html": page(`<script src="settings.js"></script><script src="vendor/three.min.js"></script><script src="game.js"></script>`), "settings.js": part("settings"), "game.js": part("game") + DRAW });
  buildSync({ stdin: { contents: `import * as THREE from "three"; globalThis.THREE = { ...THREE };`, resolveDir: REPO }, bundle: true, minify: true, outfile: join(root, "vendor/three.min.js") });
  const { made } = await played(root, ["settings", "game"]);
  assert.equal(made.three, "global");
  assert.equal(made.renderer, "webgl");
  writeFileSync(join(root, "index.html"), read(root, "index.html").replaceAll("<script ", "<script defer "));
  assert.ok(list((await played(root, ["settings", "game"])).made.out).includes("threert-before.js"));
});

test("a page that names three.js in node_modules takes along only what it uses", async t => {
  const root = project(t, {
    "index.html": page(`<script type="importmap">{"imports": {"three": "./node_modules/three/build/three.webgpu.js", "three/tsl": "/node_modules/three/build/three.tsl.js", "three/webgpu": "./node_modules/three/build/three.webgpu.js", "three/addons/": "./node_modules/three/examples/jsm/"}}</script><script type="module" src="./game.js?v=2"></script>`),
    "game.js": `import * as THREE from "three"; import { mergeVertices } from "three/addons/utils/BufferGeometryUtils.js"; ${part("game")} globalThis.same = globalThis.seen?.THREE.Object3D === THREE.Object3D; globalThis.more = typeof mergeVertices; new THREE.WebGPURenderer();`,
  }, PACKAGES);
  const { made, more } = await played(root, ["game"]);
  assert.equal(made.renderer, "webgpu");
  if (CHROME) assert.equal(more, "function");
  const files = list(made.out).filter(f => f.startsWith("node_modules"));
  assert.ok(files.includes("node_modules/three/build/three.webgpu.js") && files.includes("node_modules/three/build/three.core.js") && files.includes("node_modules/three/examples/jsm/utils/BufferGeometryUtils.js"));
  assert.ok(!files.some(f => !f.startsWith("node_modules/three/")), "no other package");
});

test("an entry is bundled with the project's three.js and put into its page", async t => {
  const root = project(t, {
    "threert.json": JSON.stringify({ name: "Tiny", id: "com.example.tiny", version: "1.0.0", build: 1, entry: "src/main.ts", assets: "assets", input: { touch: { needs: ["input.touch"], controls: "page" } } }),
    "index.html": page(`<div id="hud"></div><script type="module" src="dist/main.js"></script>`, `<link rel="stylesheet" href="hud.css">`), "hud.css": "#hud { background: url(pic.svg) }", "pic.svg": "<svg xmlns='http://www.w3.org/2000/svg'/>",
    "assets/a.txt": "a", "assets/.hidden": "", "src/rock.bin": "rock", "src/sky.png": "sky", "src/look.css": "body { margin: 0 }",
    "src/main.ts": `import * as THREE from "three"; import RAPIER from "@dimforge/rapier3d-compat"; import sky from "./sky.png"; import "./look.css"; import { speed } from "./speed.ts"; ${part("main")}
enum Way { Up = 3 } void import("./later.ts");
globalThis.more = { sky, speed, way: Way.Up, rock: new URL("./rock.bin", import.meta.url).href, web: typeof RAPIER.init };\n${DRAW.replaceAll("globalThis", "(globalThis as any)")}`.replace(/globalThis\.more/, "(globalThis as any).more").replace("(globalThis.order", "((globalThis as any).order"),
    "src/speed.ts": `export const speed: number = Math.random();`, "src/later.ts": `import { speed } from "./speed.ts"; (globalThis as any).later = speed;`,
  }, PACKAGES);
  let facts: GameFacts | undefined;
  const { made, more } = await played(root, ["main"], { before: game => { facts = game; return join(root, "ours.ts"); } });
  assert.deepEqual(facts, { renderer: "webgl", three, physics: ["@dimforge/rapier3d-compat"], root: "" });
  assert.deepEqual(Object.values(made.files).sort(), ["src/rock.bin", "src/sky.png"]);
  const [rock, sky] = ["rock", "sky"].map(name => Object.keys(made.files).find(f => made.files[f].includes(name))!);
  assert.deepEqual(list(made.out), [".threert-web", rock, sky, "assets/a.txt", "game.css", "game.js", "hud.css", "index.html", "pic.svg"].sort());
  assert.match(read(made.out, "index.html"), /<div id="hud"><\/div><script type="module" src="game.js"><\/script>/);
  if (CHROME) { const m = more as Record<string, unknown>; assert.deepEqual({ ...m, rock: String(m.rock).endsWith(rock), sky: String(m.sky).endsWith(sky) }, { sky: true, speed: 0.5, way: 3, rock: true, web: "function" }); }
  assert.ok(!existsSync(join(root, "dist")));
});

test("an entry without a page or a three.js of its own gets both", async t => {
  const root = project(t, { "play.js": `import * as THREE from "three/webgpu"; ${part("play")} globalThis.same = globalThis.seen?.THREE.Object3D === THREE.Object3D; new THREE.WebGPURenderer();` });
  const { made } = await played(root, ["play"], { entry: "play.js", release: true });
  assert.equal(made.renderer, "webgpu");
  assert.equal(made.three, three);
  assert.match(read(made.out, "index.html"), /<script type="module" src="game.js">/);
  await assert.rejects(buildWeb({ project: root, out: join(root, ".threert/web"), entry: "none.js" }), /There is no .*none\.js/);
  // A failed build leaves the last one, and nothing beside it.
  assert.deepEqual(readdirSync(join(root, ".threert")), ["web"]);
});

test("an entry's page finds the files that the game loads while it runs", async t => {
  const game = `import * as THREE from "three"; ${part("game")}const sound = "sounds/" + 1; void Promise.all(["models/a.json", "/models/b.txt"].map(async f => (await fetch(f)).text())).then(all => { globalThis.more = all; ${DRAW} });`;
  const files = { "models/a.json": "[1]", "models/b.txt": "b", "game.js": game, "src/notes.md": "mine", "account.json": "{}", "shot.png": "mine", "sounds/hit.ogg": "ogg", "package.json": "{}", "tsconfig.json": "{}", "edits/map.json": "{}", ".env": "HIDDEN=1" };
  // Nothing says which files those are: what the game names is there, and nothing private.
  const plain = project(t, files, PACKAGES), first = await played(plain, ["game"], { entry: "game.js" });
  assert.deepEqual(list(first.made.out), [".threert-web", "game.js", "index.html", "models/a.json", "models/b.txt", "sounds/hit.ogg"]);
  const chosen = [".threert-web", "game.js", "index.html", "models/a.json", "models/b.txt"];
  if (CHROME) assert.deepEqual(first.more, ["[1]", "b"]);
  const { made } = await played(plain, ["game"], { entry: "game.js", assets: "models" });
  assert.deepEqual(list(made.out), chosen);
  await assert.rejects(buildWeb({ project: plain, out: join(plain, "site"), entry: "game.js", assets: "none" }), /There is no folder .*none/);
  await assert.rejects(buildWeb({ project: plain, out: join(plain, "site"), entry: "game.js", assets: ".." }), /must be inside/);

  // The manifest's root is where the site starts, as in the native build.
  const manifest = { name: "Tiny", id: "com.example.tiny", version: "1.0.0", build: 1, root: "public", entry: "public/game.js", assets: "public/models", input: { touch: { needs: ["input.touch"], controls: "page" } } };
  const rooted = project(t, { ...Object.fromEntries(Object.entries(files).map(([name, text]) => ["public/" + name, text])), "threert.json": JSON.stringify(manifest) }, PACKAGES);
  const second = await played(rooted, ["game"]);
  assert.equal(second.made.root, "public");
  assert.deepEqual(list(second.made.out), chosen);
  if (CHROME) assert.deepEqual(second.more, ["[1]", "b"]);
});

test("an entry takes the place of a finished bundle in its page, and finds the physics of a package", async t => {
  const root = project(t, {
    "index.html": page(`<div id="hud"></div><script>window.onerror = () => {};</script><script src="dist/main.js"></script>`),
    // A package manager that keeps what a package needs to that package.
    "node_modules/kit/package.json": `{"name": "kit", "main": "index.js"}`, "node_modules/kit/index.js": `export { default } from "@dimforge/rapier3d-compat";`,
    "src/index.js": `import * as THREE from "three"; import RAPIER from "kit"; ${part("game")}globalThis.more = globalThis.physics === RAPIER.World;\n${DRAW}`,
  });
  symlinkSync(join(PACKAGES, "three"), join(root, "node_modules/three"), "junction");
  mkdirSync(join(root, "node_modules/kit/node_modules/@dimforge"), { recursive: true });
  symlinkSync(join(PACKAGES, "@dimforge/rapier3d-compat"), join(root, "node_modules/kit/node_modules/@dimforge/rapier3d-compat"), "junction");
  buildSync({ stdin: { contents: `import * as THREE from "three"; globalThis.twice = true; new THREE.WebGLRenderer();`, resolveDir: REPO }, bundle: true, minify: true, outfile: join(root, "dist/main.js") });
  const { made, more } = await played(root, ["game"], { entry: "src/index.js", before: ({ physics }) => { writeFileSync(join(root, "ours.ts"), `${BEFORE}import RAPIER from ${JSON.stringify(physics[0])}; g.physics = RAPIER.World;`); return join(root, "ours.ts"); } });
  assert.deepEqual(made.physics, ["@dimforge/rapier3d-compat"]);
  assert.ok(!read(made.out, "index.html").includes("dist/main.js"));
  if (CHROME) assert.equal(more, true);
});

test("a script that the page shares with a worker runs in both", async t => {
  const root = project(t, {
    "index.html": page(`<script type="importmap">{"imports": {"three": "./lib/three.module.js"}}</script><script type="module" src="game.js"></script>`),
    "game.js": `import * as THREE from "three"; import { roll } from "./roll.js"; ${part("game")}
const worker = new Worker("worker.js", { type: "module" });
globalThis.more = [roll(), await new Promise(done => { worker.onmessage = e => done(e.data); worker.onerror = e => done(e.message); })];\n${DRAW}`,
    "roll.js": `export const roll = () => { const at = performance.now(); return at >= 0 && Math.random() === 0.5 ? "ours" : "its own"; };`,
    "worker.js": `import { roll } from "./roll.js"; postMessage(roll());`,
  });
  for (const f of ["three.module.js", "three.core.js"]) { mkdirSync(join(root, "lib"), { recursive: true }); cpSync(join(PACKAGES, "three/build", f), join(root, "lib", f)); }
  const { made, more } = await played(root, ["game"], { apart: APART });
  assert.match(read(made.out, "roll.js"), /^globalThis\.__live\?\?=/);
  assert.equal(read(made.out, "worker.js"), read(root, "worker.js"));
  if (CHROME) assert.deepEqual(more, ["ours", "its own"]);
});

test("three.js as one file has the game's clock too", t => {
  const root = project(t, { "node_modules/three/build/three.module.js": "", "other/node_modules/three/build/three.module.js": "", "other/node_modules/three/build/three.core.js": "" });
  const at = (path: string) => gameNames(join(root, path));
  assert.deepEqual(Object.keys(at("node_modules/three/build/three.module.js") ?? {}), ["performance", "window.performance", "globalThis.performance", "self.performance"]);
  assert.equal(at("other/node_modules/three/build/three.module.js"), undefined);
  assert.ok(at("other/node_modules/three/build/three.core.js"));
});

test("a folder that no web build made is never replaced", async t => {
  const root = project(t, { "index.html": page(""), "keep/notes.txt": "mine" });
  await assert.rejects(buildWeb({ project: root, out: join(root, "keep") }), /no web build made it/);
  await assert.rejects(buildWeb({ project: root, out: root }), /folder of its own/);
  await assert.rejects(buildWeb({ project: root, out: dirname(root) }), /folder of its own/);
  assert.equal(read(root, "keep/notes.txt"), "mine");
});

test("our module can't wait, which would let the game start first", async t => {
  const root = project(t, { "play.js": `import * as THREE from "three"; new THREE.WebGLRenderer();`, "ours.ts": "await 0;" });
  await assert.rejects(buildWeb({ project: root, out: join(root, "site"), entry: "play.js", before: join(root, "ours.ts") }), /Top-level await/);
  assert.ok(!existsSync(join(root, "site")));
});

test("the server keeps to its folder and to this computer", async t => {
  const root = project(t, { "site/index.html": "<p>hi", "site/a b.glb": "0123456789", "site/.env": "SECRET", "secret.txt": "no" });
  symlinkSync(join(root, "secret.txt"), join(root, "site/link.txt"));
  const { port, close } = await serveFolder(join(root, "site"), { on: (req, res) => { if (req.url !== "/live") return false; res.end("mine"); return true; } });
  t.after(close);
  // fetch() would tidy the path up before it sends it.
  const ask = (path: string, headers: Record<string, string> = {}, method = "GET") => new Promise<{ status?: number; type?: string; range?: string; text: string }>((ok, fail) => get({ host: "127.0.0.1", port, path, headers, method }, res => {
    let text = ""; res.on("data", d => text += d).on("end", () => ok({ status: res.statusCode, type: res.headers["content-type"], range: res.headers["content-range"], text }));
  }).on("error", fail));
  assert.deepEqual(await ask("/?x=1"), { status: 200, type: "text/html; charset=utf-8", range: undefined, text: "<p>hi" });
  assert.deepEqual(await ask("/a%20b.glb", { range: "bytes=2-4" }), { status: 206, type: "model/gltf-binary", range: "bytes 2-4/10", text: "234" });
  assert.equal((await ask("/a%20b.glb", { range: "bytes=-3" })).text, "789");
  assert.equal((await ask("/a%20b.glb", { range: "bytes=20-" })).status, 416);
  assert.equal((await ask("/live")).text, "mine");
  for (const path of ["/../secret.txt", "/%2e%2e/secret.txt", "/..%2fsecret.txt", "/.env", "/link.txt", "/none", "//index.html", "/%"]) assert.equal((await ask(path)).status, 404, path);
  assert.equal((await ask("/", { host: "elsewhere.example" })).status, 403);
  assert.equal((await ask("/", {}, "POST")).status, 405);
});

// ---- Vite ----

test("a project that is named through a link, or in other letters, is built as by its own name", async t => {
  // As much of Vite as this needs. It takes the current folder, which is the real one.
  const root = project(t, {
    "package.json": `{"scripts": {"build": "vite build"}, "devDependencies": {"vite": "*"}}`, "index.html": page(`<script type="module" src="/src/main.js"></script>`), "src/main.js": `const wheel = "models/parts/wheel.glb";`,
    "public/models/a.bin": "public file", "public/models/Fa\u0308sser.bin": "another", "edits/parts/b.glb": "a part", "node_modules/vite/package.json": `{"name": "vite", "type": "module"}`,
    "node_modules/vite/dist/node/index.js": `import { cpSync } from "node:fs";
export async function build({ plugins: [plugin], build: { outDir } }) {
  const root = process.cwd(), publicDir = root + "/public";
  plugin.configResolved({ root, publicDir, build: {} });
  cpSync(publicDir, outDir, { recursive: true }); cpSync(root + "/index.html", outDir + "/index.html");
  plugin.writeBundle({}, {});
}`,
  }), link = root + "-link", capitals = join(dirname(root), "THREERT-WEB-" + root.split("threert-web-")[1]);
  symlinkSync(root, link, "junction");
  t.after(() => rmSync(link));
  for (const named of [link, ...(existsSync(capitals) ? [capitals] : []), root]) {
    const made = await buildWeb({ project: named, out: join(root, ".threert/web") });
    // A name has one spelling where it says which file of the project is meant.
    assert.deepEqual([made.root, Object.values(made.files).sort()], ["public", ["public/models/F\u00e4sser.bin", "public/models/a.bin"]], named);
    assert.deepEqual(list(made.out).map(f => f.normalize("NFC")), [".threert-web", "index.html", "models/F\u00e4sser.bin", "models/a.bin"].sort(), named);
  }
});
test("an entry and its files may be named through the same link", async t => {
  const root = project(t, { "src/main.ts": `import * as THREE from "three/webgpu"; new THREE.WebGPURenderer(); fetch("assets/a.bin");`, "assets/a.bin": "123" }), link = root + "-link";
  symlinkSync(root, link, "junction");
  t.after(() => rmSync(link));
  for (const from of [link, ""]) {
    const made = await buildWeb({ project: link, out: join(root, ".threert/web"), entry: join(from, "src/main.ts"), assets: join(from, "assets") });
    assert.deepEqual([made.renderer, list(made.out)], ["webgpu", [".threert-web", "assets/a.bin", "game.js", "index.html"]]);
  }
  // What lies beside the link is not beside the folder it leads to.
  const beside = project(t, { "shared/main.js": `document.title = "shared";`, "shared/play.html": page("<p>shared</p>") });
  symlinkSync(root, join(beside, "game"), "junction");
  const { out } = await buildWeb({ project: join(beside, "game"), out: join(beside, "out"), entry: "../shared/main.js", html: "../shared/play.html" });
  assert.match(read(out, "game.js") + read(out, "play.html"), /title = "shared"[^]*<p>shared/);
});

const NEEDED = !VITE.length && "Set THREERT_TEST_VITE to installed Vite projects";
const manifest = JSON.stringify({ name: "tiny", type: "module", scripts: { build: "tsc && vite build --mode special" }, devDependencies: { vite: "*" } });
for (const home of VITE.length ? VITE : [""]) {
  const packages = join(resolve(home), "node_modules"), version = home && JSON.parse(readFileSync(join(packages, "vite/package.json"), "utf8")).version;
  const files = {
    "package.json": manifest, ".env.special": "VITE_WORD=special\n", "public/models/a.bin": "public file", "src/tree.bin": "x".repeat(5000), "src/small.bin": "small",
    "index.html": page(`<script type="module" src="/src/main.ts"></script>`), "dist/keep.txt": "mine",
    "src/main.ts": `import * as THREE from "three"; import RAPIER from "@dimforge/rapier3d-compat"; import tree from "./tree.bin?url"; import small from "./small.bin?url"; import { speed } from "./speed.ts"; ${part("main").replace("globalThis", "(globalThis as any)")}
(globalThis as any).more = { tree, small, speed, word: import.meta.env.VITE_WORD, same: (globalThis as any).physics === RAPIER.World }; ${DRAW.replaceAll("globalThis", "(globalThis as any)")}`,
    "src/speed.ts": `export const speed: number = Math.random();`,
  };
  const config = (body: string, imports = "") => `${imports}\nexport default { build: { outDir: "dist", ${body} }, plugins: [${imports ? "viteSingleFile()" : ""}] };`;
  const outside = "";

  test(`Vite ${version}: the project's own build, with ours in front only when there is one`, { skip: NEEDED }, async t => {
    const root = project(t, { ...files, "vite.config.js": config("") }, packages), ours = join(root, "ours.ts");
    const own = join(root, ".own");
    execFileSync(process.execPath, [join(packages, "vite/bin/vite.js"), "build", "--mode", "special", "--base", "./", "--outDir", own, "--logLevel", "error"], { cwd: root, env: { ...process.env, NODE_ENV: "production" } });
    const plain = await buildWeb({ project: root, out: join(root, ".threert/web") });
    assert.deepEqual(list(plain.out).filter(f => f !== ".threert-web"), list(own));
    for (const f of list(own)) assert.ok(readFileSync(join(own, f)).equals(readFileSync(join(plain.out, f))), f);
    const made = Object.keys(plain.files).find(f => f.startsWith("assets/"))!;
    assert.deepEqual(plain.files, { [made]: "src/tree.bin", "models/a.bin": "public/models/a.bin" });
    assert.deepEqual([plain.renderer, plain.physics, plain.root, plain.three], ["webgl", ["@dimforge/rapier3d-compat"], "public", JSON.parse(readFileSync(join(packages, "three/package.json"), "utf8")).version]);

    const calls: GameFacts[] = [];
    const { more } = await played(root, ["main"], { before: game => { calls.push(game); writeFileSync(ours, `${BEFORE}import RAPIER from ${JSON.stringify(game.physics[0])}; g.physics = RAPIER.World;`); return ours; } });
    assert.equal(calls.length, 1, "one build is enough");
    if (CHROME) { const m = more as Record<string, unknown>; assert.deepEqual([m.speed, m.word, m.same], [0.5, "special", true]); }
    assert.deepEqual(list(join(root, "dist")), ["keep.txt"]);
  });

  test(`Vite ${version}: files beside the page that the game loads by their path, and the physics of a package`, { skip: NEEDED }, async t => {
    const root = project(t, {
      "package.json": JSON.stringify({ name: "game", type: "module", scripts: { build: "vite build" }, dependencies: { three: "*", kit: "*" }, devDependencies: { vite: "*" } }), "index.html": files["index.html"], "vite.config.js": "export default {};",
      "assets/models/car.bin": "car", "assets/list.json": `["car"]`, "account.json": "mine", "notes/plan.txt": "mine", "public/logo.txt": "logo", "src/pic.bin": "p".repeat(5000),
      "node_modules/kit/package.json": `{"name": "kit", "type": "module", "main": "index.js"}`, "node_modules/kit/index.js": `export { default } from "@dimforge/rapier3d-compat";`,
      "src/main.ts": `import * as THREE from "three"; import RAPIER from "kit"; import pic from "./pic.bin?url"; ${part("main").replace("globalThis", "(globalThis as any)")}
void Promise.all(["./assets/list.json", "./assets/models/" + "car.bin"].map(async f => (await fetch(f)).text())).then(all => { (globalThis as any).more = { all, pic: typeof pic, same: (globalThis as any).physics === RAPIER.World }; ${DRAW.replaceAll("globalThis", "(globalThis as any)")} });`,
    });
    for (const name of readdirSync(packages)) if (!name.startsWith(".") && name !== "@dimforge") symlinkSync(join(packages, name), join(root, "node_modules", name), "junction");
    mkdirSync(join(root, "node_modules/kit/node_modules/@dimforge"), { recursive: true });
    symlinkSync(join(packages, "@dimforge/rapier3d-compat"), join(root, "node_modules/kit/node_modules/@dimforge/rapier3d-compat"), "junction");
    const { made, more } = await played(root, ["main"], { before: ({ physics }) => { writeFileSync(join(root, "ours.ts"), `${BEFORE}${physics.map(p => `import RAPIER from ${JSON.stringify(p)}; g.physics = RAPIER.World;`)}`); return join(root, "ours.ts"); } });
    assert.deepEqual(list(made.out).filter(f => !/^assets\/[^/]*-[^/]*$/.test(f)), [".threert-web", "assets/list.json", "assets/models/car.bin", "index.html", "logo.txt"]);
    assert.equal(made.files["assets/models/car.bin"], "assets/models/car.bin", "not the public folder's");
    if (CHROME) assert.deepEqual(more, { all: [`["car"]`, "car"], pic: "string", same: true });
  });

  test(`Vite ${version}: a single file, and pages that share chunks of the project's choice`, { skip: NEEDED }, async t => {
    const single = project(t, { ...files, "vite.config.js": config("", `import { viteSingleFile } from "vite-plugin-singlefile";`) }, packages);
    assert.deepEqual(list((await played(single, ["main"])).made.out).filter(f => f.endsWith(".js")), []);

    const chunks = (id: string) => `manualChunks(id) { return id.includes("node_modules") ? "vendor" : ${id}; }`;
    // Vite 8 has another way to say it, and in the older ones a list says it too.
    const groups = Number(version!.split(".")[0]) >= 8 ? `codeSplitting: { groups: [{ name: "everything", test: /\\/src\\// }] }` : `manualChunks: { everything: ["src/speed.ts", "src/main.ts", "src/other.ts"] }`;
    for (const manual of [outside, groups, chunks(`id.includes("speed") ? "shared" : undefined`), chunks(`id.includes("/src/") ? "everything" : undefined`)]) {
      const root = project(t, { ...files, "other.html": page(`<script type="module" src="/src/other.ts"></script>`), "src/other.ts": `import * as THREE from "three"; import "./speed.ts"; ${part("other").replace("globalThis", "(globalThis as any)")}${DRAW.replaceAll("globalThis", "(globalThis as any)")}`,
        "src/speed.ts": `${part("speed").replace("globalThis", "(globalThis as any)")}export const speed: number = Math.random();`,
        "vite.config.js": config(`rollupOptions: { input: { main: "index.html", other: "other.html" }, output: { ${manual} } }`) }, packages);
      const everything = manual.includes("everything");
      await played(root, everything ? ["speed", "main", "other"] : ["speed", "main"]);
      await played(root, everything ? ["speed", "main", "other"] : ["speed", "other"], {}, "other.html");
    }
  });

  test(`Vite ${version}: what the files seem to say is corrected by what the build finds`, { skip: NEEDED }, async t => {
    const root = project(t, { ...files, "src/unused.ts": `import { WebGPURenderer } from "three/webgpu"; import R from "@dimforge/rapier2d-compat"; new WebGPURenderer(R);` }, packages), calls: GameFacts[] = [];
    writeFileSync(join(root, "ours.ts"), BEFORE);
    await played(root, ["main"], { before: game => { calls.push(game); return join(root, "ours.ts"); } });
    assert.deepEqual(calls.map(c => [c.renderer, c.physics.length]), [["webgpu", 2], ["webgl", 1]]);
    writeFileSync(join(root, "src/main.ts"), "import './gone.ts'");
    await assert.rejects(buildWeb({ project: root, out: join(root, ".threert/web") }), /Vite build of .* failed: .*gone/s);
  });
}
