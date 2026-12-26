// The live editor in a game that runs in a browser's page, and the web build of what was edited there. The game needs a
// real browser: set THREERT_TEST_CHROME to any value to use this computer's Chrome. The line to the page is tested without.
import assert from "node:assert/strict";
import { buildSync } from "esbuild";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, afterEach, test, type TestContext } from "node:test";
import type { Browser, Page } from "playwright-core";
import { buildLivePage, gameNames, needsPage } from "../tool/build.ts";
import { PageLine } from "../tool/page.ts";
import { Session, type NoteWriter } from "../tool/play.ts";
import type { Plan } from "../asset/plan.ts";
import { serveFolder } from "../../cli/src/web.ts";
import { LINE } from "../game/messages.ts";
import { checks, dressed, elsewhere, partsOf } from "./samples.ts";
import { loadModel } from "../asset/model.ts";

const REPO = resolve(import.meta.dirname, "../.."), skip = process.env.THREERT_TEST_CHROME ? false : "THREERT_TEST_CHROME is not set";

// ---------------------------------------------------------------------------------------------- what plays where

function folder(t: TestContext, files: Record<string, string>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "threert-kind-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) { mkdirSync(join(root, path, ".."), { recursive: true }); writeFileSync(join(root, path), text); }
  return root;
}

test("a game with a threert.json plays in a page if Vite builds it or it draws with WebGL", async t => {
  const manifest = JSON.stringify({ name: "Game", id: "com.example.game", version: "0.1.0", build: 1, entry: "src/main.ts", input: { keyboard: { needs: ["input.text", "input.pointer"] } }, renderer: "hybrid" });
  const game = (code: string, more: Record<string, string> = {}) => folder(t, { "threert.json": manifest, "src/main.ts": code, ...more }), gpu = `import * as THREE from "three/webgpu"; new THREE.WebGPURenderer();`;
  assert.equal(await needsPage(game(`import * as THREE from "three"; new THREE.WebGLRenderer();`)), true);
  assert.equal(await needsPage(game(gpu)), false);
  assert.equal(await needsPage(game(`import "elsewhere";`)), false, "nobody knows");
  assert.equal(await needsPage(game(gpu, { "package.json": `{"devDependencies":{"vite":"^6.0.0"},"scripts":{"build":"vite build"}}` })), true);
  assert.equal(await needsPage(join(REPO, "editor/sample/rock-yard")), false);
});

test("three.js as one file has the game's clock too", t => {
  const root = folder(t, { "node_modules/three/build/three.module.js": "", "other/node_modules/three/build/three.module.js": "", "other/node_modules/three/build/three.core.js": "" });
  const at = (path: string) => gameNames(join(root, path));
  assert.deepEqual(Object.keys(at("node_modules/three/build/three.module.js") ?? {}), ["performance", "window.performance", "globalThis.performance", "self.performance"]);
  assert.equal(at("other/node_modules/three/build/three.module.js"), undefined);
  assert.ok(at("other/node_modules/three/build/three.core.js"));
});

// ---------------------------------------------------------------------------------------------- the line

/** Asks the server as a page of some site would. */
const ask = (url: string, { method = "GET", body, headers = {} }: { method?: string; body?: string; headers?: Record<string, string> } = {}) => new Promise<{ status: number; text: string }>((done, fail) => {
  const q = request(url, { method, headers }, r => { let text = ""; r.setEncoding("utf8").on("data", (d: string) => { text += d; }).on("end", () => done({ status: r.statusCode!, text })); });
  q.on("error", fail).end(body);
});
/** Listens to the stream until it has said `n` things or the server ends it. */
const listen = (url: string, n: number, headers: Record<string, string> = {}) => new Promise<{ status: number; said: string[]; last?: string }>((done, fail) => {
  const q = request(url, { headers }, r => {
    let text = "";
    const all = () => [...text.matchAll(/^id: (\d+)\ndata: (.*)$/gm)], end = () => { const found = all(); done({ status: r.statusCode!, said: found.map(m => m[2]), last: found.at(-1)?.[1] }); q.destroy(); };
    r.setEncoding("utf8").on("data", (d: string) => { text += d; if (all().length >= n) end(); }).on("end", end).on("error", () => {});
  });
  q.on("error", e => { if (!q.destroyed) fail(e); }).end();
});
async function lined(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "threert-line-")), heard: string[] = [];
  let hellos = 0;
  const line = new PageLine({ hello: () => [`{"hello":${++hellos}}`], receive: l => heard.push(l) }), site = await serveFolder(dir, { on: line.on });
  t.after(async () => { line.close(); await site.close(); rmSync(dir, { recursive: true, force: true }); });
  return { line, heard, at: site.url.slice(0, -1) + LINE };
}

test("a page hears everything in order, also what was said while it was not listening", async t => {
  const { line, heard, at } = await lined(t), hello = JSON.parse((await ask(at + "hello")).text) as { page: string; messages: string[] };
  assert.deepEqual(hello.messages, [`{"hello":1}`]);
  const me = "?page=" + hello.page;
  line.send("one"); line.send("two");
  const first = await listen(at + "events" + me, 2);
  assert.deepEqual(first, { status: 200, said: ["one", "two"], last: "2" });
  line.send("three");
  assert.deepEqual((await listen(at + "events" + me, 1, { "last-event-id": first.last! })).said, ["three"]);
  assert.equal((await ask(at + "send" + me, { method: "POST", body: "a\nb" })).status, 204);
  assert.deepEqual(heard, ["a", "b"]);
});

test("only the page that was opened last is heard, and no other site", async t => {
  const { heard, at } = await lined(t), open = async () => "?page=" + (JSON.parse((await ask(at + "hello")).text) as { page: string }).page;
  const old = await open(), now = await open(), post = (to: string, headers = {}) => ask(at + "send" + to, { method: "POST", body: "x", headers });
  assert.equal((await post(old)).status, 410);
  assert.equal((await ask(at + "events" + old)).status, 204, "an old page stops asking");
  assert.equal((await post("")).status, 410);
  for (const site of ["cross-site", "same-site"]) {
    assert.equal((await ask(at + "hello", { headers: { "sec-fetch-site": site } })).status, 403);
    assert.equal((await post(now, { "sec-fetch-site": site })).status, 403);
  }
  assert.equal((await ask(at + "hello", { headers: { host: "elsewhere.example" } })).status, 403);
  assert.deepEqual(heard, []);
  assert.equal((await post(now, { "sec-fetch-site": "same-origin" })).status, 204);
  assert.deepEqual(heard, ["x"]);
});

// ---------------------------------------------------------------------------------------------- a game in a page

let chrome: Promise<Browser> | undefined;
const running = new Set<Session>(), folders: string[] = [];
afterEach(() => { for (const s of running) s.stop(); running.clear(); });
after(async () => { await (await chrome)?.close(); for (const f of folders) rmSync(f, { recursive: true, force: true }); });

/** Three posts that share one shape and one look, a ball that rolls by the game's clock, and text of its own on the page.
 *  Nothing in it knows of the editor. */
const GAME = `import * as THREE from "three";
const renderer = new THREE.WebGLRenderer({ preserveDrawingBuffer: true });
renderer.setSize(innerWidth, innerHeight); document.body.append(renderer.domElement);
const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(50, innerWidth / innerHeight, 0.1, 100);
scene.background = new THREE.Color(0, 0, 0); camera.position.set(0, 3, 12); camera.lookAt(0, 1, 0);
scene.add(new THREE.AmbientLight(0xffffff, 3));
const post = new THREE.CylinderGeometry(0.6, 0.6, 2, 24), grey = new THREE.MeshStandardMaterial({ color: "#808080" });
for (const [i, x] of [-4, 0, 4].entries()) { const m = new THREE.Mesh(post, grey); m.name = "post " + (i + 1); m.position.set(x, 1, 0); scene.add(m); }
const ball = new THREE.Mesh(new THREE.SphereGeometry(0.3), new THREE.MeshStandardMaterial({ color: "#2040ff" })); ball.position.set(-5, 0.3, 3); scene.add(ball);
const clock = new THREE.Clock(), held = new Set(), log = [];
addEventListener("keydown", e => held.add(e.code)); addEventListener("keyup", e => held.delete(e.code));
let clicks = 0, late = 0; renderer.domElement.addEventListener("click", () => clicks++); setInterval(() => late++, 50);
function frame() {
  requestAnimationFrame(frame);
  const dt = clock.getDelta();
  if (held.has("KeyD")) ball.position.x += dt;
  log.push([dt, ball.position.x, performance.now()]);
  renderer.render(scene, camera);
}
globalThis.look = () => ({ frames: log.length, longest: Math.max(...log.slice(3).map(l => l[0])), x: ball.position.x, clicks, late, now: log.at(-1)?.[2] ?? 0 });
frame();
`;
function game(more = "") {
  const project = realpathSync(mkdtempSync(join(tmpdir(), "threert-page-")));
  folders.push(project);
  mkdirSync(join(project, "lib"));
  for (const f of ["three.module.js", "three.core.js"]) cpSync(join(REPO, "node_modules/three/build", f), join(project, "lib", f));
  writeFileSync(join(project, "index.html"), `<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,"><style>body{margin:0;overflow:hidden}</style>
<script type="importmap">{"imports": {"three": "./lib/three.module.js"}}</script><script type="module" src="game.js"></script>`);
  writeFileSync(join(project, "game.js"), GAME.replace("const clock", more + "const clock"));
  return project;
}
const RED: Plan = { add: [{ op: "recolor", color: "#ff0000" }], sliders: [{ step: "1", param: "amount", label: "Red" }] }, TALL: Plan = { add: [{ op: "scale", height: 2 }] };
const hand: NoteWriter = { async plan({ note }) { return { plan: ({ red: RED, tall: TALL } as Record<string, Plan>)[note], check() {}, repaired: false, ms: {} }; }, close() {} };

async function tab(url: string) {
  const { chromium } = await import("playwright-core"), browser = await (chrome ??= chromium.launch({ channel: "chrome", headless: true, args: ["--use-angle=metal"] }));
  const page = await browser.newPage({ viewport: { width: 800, height: 500 } }), errors: string[] = [];
  page.on("pageerror", e => errors.push(e.message));
  page.on("console", m => { if (m.type() === "error") errors.push(m.text()); });
  await page.goto(url);
  return { page, errors, look: () => page.evaluate(() => (globalThis as any).look()) as Promise<{ frames: number; longest: number; x: number; clicks: number; late: number; now: number }> };
}
/** The colours of the canvas at some places in the scene, seen with the game's camera: "red", "green", "grey" or "black". */
const colours = (page: Page, at: [number, number][]) => page.evaluate(at => {
  const { document, innerWidth, innerHeight } = globalThis as any;
  const from = document.querySelector("canvas"), to = Object.assign(document.createElement("canvas"), { width: from.width, height: from.height }).getContext("2d");
  to.drawImage(from, 0, 0);
  return at.map(([x, y]) => { const [r, g, b] = to.getImageData(Math.round(x * from.width / innerWidth), Math.round(y * from.height / innerHeight), 1, 1).data; return r > 60 && r > 3 * g ? "red" : g > 60 && g > 3 * r ? "green" : r > 40 && Math.abs(r - g) < 12 && Math.abs(r - b) < 12 ? "grey" : r + g + b < 30 ? "black" : [r, g, b].join(); });
}, at);

test("a page's game is paused, looked at from another side, edited and played on", { skip, timeout: 90000 }, async () => {
  const project = game(), build = await buildLivePage({ project }), s = new Session(build, hand);
  running.add(s);
  assert.equal(build.renderer, "webgl");
  const url = await s.serve(), ready = s.next("ready"), { page, errors, look } = await tab(url);
  await ready;
  const settled = async (what: () => Promise<boolean>, name: string) => { for (const end = Date.now() + 15000; Date.now() < end; await new Promise(r => setTimeout(r, 25))) if (await what()) return; throw new Error("Never happened: " + name); };
  await settled(async () => (await look()).frames > 20, "twenty frames");

  await page.keyboard.down("KeyD");
  await settled(async () => (await look()).x > -4.7, "the ball rolls");
  await s.do("pause");
  const then = await look();
  await page.keyboard.up("KeyD");
  // Where the three posts are, and a place above each that only a taller one reaches.
  const posts = [] as { x: number; y: number }[];
  for (const n of [1, 2, 3]) { const p = await s.do("pick", { object: "post " + n }); assert.ok(p.key, p.error); assert.equal(p.clicked.copies, 3); posts.push(p.at); }
  const body = posts.map(p => [p.x, p.y] as [number, number]), above = body.map(([x, y]) => [x, y - 75] as [number, number]);
  assert.deepEqual(await colours(page, [...body, ...above]), ["grey", "grey", "grey", "black", "black", "black"]);

  // From behind, the third post is on the left. A real click on it selects it.
  await s.do("look", { at: [0, 1, 0], side: 180 });
  await settled(async () => (await s.do("camera")).at[2] < -11, "the camera is behind them");
  const third = await s.do("pick", { object: "post 3" }), first = await s.do("pick", { object: "post 1" });
  assert.ok(third.at.x < first.at.x);
  await page.mouse.click(third.at.x, third.at.y);
  const shown = async (text: string, all: boolean) => { const seen = s.next("shown", m => m.note !== undefined, 15000); await s.do("note", { text, all }); await seen; };
  await shown("tall", false);
  await s.do("home");
  await settled(async () => !(await s.do("camera")).free, "the game's own view again");
  await settled(async () => (await colours(page, above)).join() === "black,black,grey", "only the third post is taller");
  await page.mouse.click(body[0][0], body[0][1]);
  await shown("red", true);
  await settled(async () => (await colours(page, [...body, ...above])).join() === "red,red,red,black,black,red", "all three are red");

  // In a low window the wheel brings the end of the panel.
  await page.setViewportSize({ width: 800, height: 200 });
  const undo = page.locator('[data-act="undo"]'), below = async () => { const b = (await undo.boundingBox())!; return b.y + b.height > 200; };
  assert.ok(await below());
  await page.mouse.move(700, 100); await page.mouse.wheel(0, 1000);
  await settled(async () => !await below(), "undo can be reached");
  await page.setViewportSize({ width: 800, height: 500 });

  // A slider's knob, then back and forth.
  await s.do("undo"); await settled(async () => (await colours(page, body)).join() === "grey,grey,grey", "undone");
  await s.do("redo"); await settled(async () => (await colours(page, body)).join() === "red,red,red", "done again");

  // The first one comes back from another program with a picture on it.
  const { key } = first, [{ path }] = s.store.export(key!, join(project, "work")).filter(f => f.copies === "all" || f.copies.includes(first.copy!)), out1 = elsewhere(new Uint8Array(readFileSync(path)), p => ({ look: { ...p.look, color: [1, 1, 1] } })), green = checks([20, 220, 20], [20, 200, 20]);
  s.store.replace(key!, dressed(out1, { [partsOf(loadModel(out1))[0]]: { color: green } }), s.store.place(key!, [first.copy!]));
  await settled(async () => (await colours(page, body)).join() === "green,red,red", "the picture is on the first post");

  await new Promise(r => setTimeout(r, 600));
  const still = await look();
  assert.deepEqual([still.frames, still.x, still.clicks, still.late], [then.frames, then.x, then.clicks, then.late], "the game has seen nothing of the pause");
  await s.do("resume");
  await settled(async () => (await look()).frames > then.frames + 20, "it plays on");
  const on = await look();
  assert.ok(on.longest < 0.5, `no jump in the game's time: ${on.longest} s`);
  assert.ok(on.x - then.x < 0.2, "the key that was let go in the pause is not held any more");
  assert.deepEqual(await colours(page, [...body, ...above]), ["green", "red", "red", "black", "black", "red"]);

  // Opened again, the game has its edits from the first picture on.
  const again = s.next("ready");
  await page.reload();
  await again;
  await settled(async () => (await look()).frames > 1, "a picture");
  assert.deepEqual((await colours(page, [...body, ...above])).slice(1), ["red", "red", "black", "black", "red"]);
  await settled(async () => (await colours(page, body))[0] === "green", "the first post's picture has been read");
  assert.deepEqual(errors, []);
  await page.close();
  s.stop();

  // The web build has them too, and nothing of the editor.
  const out = join(project, "published");
  execFileSync(process.execPath, [join(REPO, "cli/threert.ts"), "build", "web", "--project", project, "--out", out], { stdio: "pipe" });
  const files = readdirSync(out, { recursive: true }).map(String);
  assert.ok(!files.some(f => /^edits/.test(f)), files.join());
  const site = await serveFolder(out), web = await tab(site.url);
  try {
    await settled(async () => (await web.look()).frames > 1, "the published game");
    assert.deepEqual((await colours(web.page, [...body, ...above])).slice(1), ["red", "red", "black", "black", "red"]);
    await settled(async () => (await colours(web.page, body))[0] === "green", "the picture there");
    assert.equal(await web.page.evaluate(() => { const { document } = globalThis as any; return document.body.innerText.trim() + document.querySelectorAll("body > :not(canvas, script)").length; }), "0");
    assert.deepEqual(web.errors, []);
  } finally { await web.page.close(); await site.close(); }
});

test("in a page the game is the player's again until they click the place, and the game never hears that click", { skip, timeout: 60000 }, async () => {
  const project = game(`const floor = new THREE.Mesh(new THREE.BoxGeometry(14, 0.2, 12), new THREE.MeshStandardMaterial({ color: "#00c000" })); floor.position.y = -0.1; scene.add(floor);\n`);
  const writer: NoteWriter = { ...hand, async plan({ rounds }) { return { ...(rounds!.length ? { plan: { add: [{ op: "move", to: "spot1" }] } } : { plan: {}, ask: { for: "place", say: "Click the spot where it should stand." } }), check() {}, repaired: false, ms: {} }; } };
  const s = new Session(await buildLivePage({ project }), writer);
  running.add(s);
  const ready = s.next("ready"), { page, errors, look } = await tab(await s.serve());
  await ready;
  const settled = async (what: () => Promise<boolean>, name: string) => { for (const end = Date.now() + 15000; Date.now() < end; await new Promise(r => setTimeout(r, 25))) if (await what()) return; throw new Error("Never happened: " + name); };
  await settled(async () => (await look()).frames > 20, "twenty frames");
  /** Where the game's camera shows a place. */
  const screen = ([x, y, z]: [number, number, number]): [number, number] => {
    const long = Math.hypot(2, 12), [fy, fz] = [-2 / long, -12 / long], deep = ((y - 3) * fy + (z - 12) * fz) * Math.tan(25 * Math.PI / 180);
    return [400 + x / deep * 250, 250 - ((y - 3) * -fz + (z - 12) * fy) / deep * 250];
  };
  const [old, there] = [screen([4, 1.5, 0]), screen([-2, 1, 3])];
  await page.keyboard.press("Backquote");
  await settled(async () => (await s.do("clock")).paused, "the pause");
  const { clicks } = await look();
  await page.mouse.click(...old);
  await page.keyboard.type("over there");
  await page.keyboard.press("Enter");
  await settled(async () => !!(await s.do("asking")).ask, "the question");
  assert.match(await page.evaluate(() => (globalThis as any).document.body.innerText), /Click the spot where it should stand/);
  // A click that comes right with the question was meant for something else.
  await new Promise(r => setTimeout(r, 600));
  // They play on first. The question waits.
  const { frames } = await look();
  await page.keyboard.press("Backquote");
  await settled(async () => (await look()).frames > frames + 10, "the game goes on");
  await page.keyboard.press("Backquote");
  await settled(async () => (await s.do("clock")).paused, "the second pause");
  assert.deepEqual(await colours(page, [old, there]), ["grey", "green"]);
  const shown = s.next("shown", m => m.note !== undefined, 15000);
  await page.mouse.click(...screen([-2, 0, 3]));
  await shown;
  await settled(async () => (await colours(page, [old, there])).join() === "black,grey", "the post stands where the player has clicked");
  const { key } = (await s.do("pick", { object: "post 1" }));
  assert.equal(s.store.get(key).history.length, 1);
  assert.equal((await look()).clicks, clicks, "the game has heard no click");
  const again = s.next("ready");
  await page.reload();
  await again;
  await settled(async () => (await look()).frames > 1 && (await colours(page, [old, there])).join() === "black,grey", "it stands there after a new start");
  assert.deepEqual(errors, []);
  await page.close();
});

/** As many games are written: one page with a global THREE in its head, a meter that reads the browser's memory figures,
 *  keys told apart by their old numbers, and a worker made from a function. */
const OLD = `const held = {}, seen = { memory: performance.memory.usedJSHeapSize > 0, frames: 0, x: 0 };
performance.mark("start");
document.addEventListener("keydown", e => { held[e.keyCode] = true; }); document.addEventListener("keyup", e => { held[e.which] = false; });
function work() { const at = performance.now(); postMessage([typeof at, Math.random() < 1, Date.now() > 0]); }
const worker = new Worker(URL.createObjectURL(new Blob(["(" + work + ")()"])));
worker.onmessage = e => { seen.worker = e.data; }; worker.onerror = e => { seen.worker = e.message; };
globalThis.look = () => ({ ...seen, held: Object.values(held).filter(Boolean).length });
addEventListener("DOMContentLoaded", () => {
  const renderer = new THREE.WebGLRenderer(), scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(50, 1.6, 0.1, 100), clock = new THREE.Clock();
  renderer.setSize(innerWidth, innerHeight); document.body.append(renderer.domElement); camera.position.z = 5;
  scene.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial({ color: "#808080" })));
  (function frame() { requestAnimationFrame(frame); seen.frames++; if (held[68]) seen.x += clock.getDelta(); renderer.render(scene, camera); })();
});
`;
test("a page with its scripts in the head, a memory meter, a worker of its own text and keys by number", { skip, timeout: 60000 }, async () => {
  const project = realpathSync(mkdtempSync(join(tmpdir(), "threert-page-")));
  folders.push(project);
  buildSync({ stdin: { contents: `import * as THREE from "three"; globalThis.THREE = { ...THREE };`, resolveDir: REPO }, bundle: true, minify: true, outfile: join(project, "three.min.js") });
  writeFileSync(join(project, "index.html"), `<!doctype html><html><head><meta charset="utf-8"><link rel="icon" href="data:,"><script src="three.min.js"></script><script src="game.js"></script></head><body style="margin:0"></body></html>`);
  writeFileSync(join(project, "game.js"), OLD);
  const s = new Session(await buildLivePage({ project }), hand);
  running.add(s);
  const url = await s.serve(), ready = s.next("ready"), { page, errors } = await tab(url), look = () => page.evaluate(() => (globalThis as any).look()) as Promise<{ memory: boolean; frames: number; x: number; worker?: unknown; held: number }>;
  await ready;
  const until = async (what: () => Promise<boolean>, name: string) => { for (const end = Date.now() + 15000; Date.now() < end; await new Promise(r => setTimeout(r, 25))) if (await what()) return; throw new Error("Never happened: " + name); };
  await until(async () => (await look()).frames > 10 && !!(await look()).worker, "ten frames and the worker's answer");
  assert.deepEqual({ ...await look(), frames: 0, x: 0 }, { memory: true, frames: 0, x: 0, worker: ["number", true, true], held: 0 });
  assert.equal(await page.locator("[data-act=toggle]").first().isVisible(), true, "the button is on the page");

  // The key is let go while the game stands still.
  await page.keyboard.down("KeyD");
  await until(async () => (await look()).x > 0, "it moves");
  await page.keyboard.press("Backquote");
  await until(async () => page.locator("text=Paused").isVisible(), "the panel");
  const then = await look();
  await page.keyboard.up("KeyD");
  await new Promise(r => setTimeout(r, 300));
  assert.deepEqual(await look(), then);
  await page.keyboard.press("Backquote");
  await until(async () => (await look()).frames > then.frames + 10, "it plays on");
  assert.equal((await look()).held, 0, "no key is down any more");
  assert.deepEqual(errors, []);
  await page.close();
});

test("new paint on a picture has its colour in WebGL, also where a game shows its numbers as they are", { skip, timeout: 60000 }, async () => {
  const project = game(`
renderer.outputColorSpace = location.hash ? THREE.LinearSRGBColorSpace : THREE.SRGBColorSpace;
const map = new THREE.DataTexture(Uint8Array.from({ length: 64 }, (_, i) => [60, 100, 45, 255][i % 4]), 4, 4); map.colorSpace = THREE.SRGBColorSpace; map.needsUpdate = true;
scene.children[1].material = new THREE.MeshBasicMaterial({ map }); scene.children[3].material = new THREE.MeshBasicMaterial({ color: "#808080" });
`), plans: Record<string, Plan> = { half: { add: [{ op: "recolor", color: "#ff0000", amount: 0.5 }] }, brown: { add: [{ op: "recolor", color: "#804020" }] } };
  const s = new Session(await buildLivePage({ project }), { ...hand, async plan({ note }) { return { plan: plans[note], check() {}, repaired: false, ms: {} }; } });
  running.add(s);
  const url = await s.serve(), seen: Record<string, number[]> = {}, left: [number, number] = [0.28, 0.5], right: [number, number] = [0.72, 0.5];
  for (const kind of ["", "#plain"]) {
    const ready = s.next("ready"), { page, errors } = await tab(url + kind);
    await ready;
    const at = ([x, y]: [number, number]) => page.evaluate(([x, y]) => {
      const { document } = globalThis as any, from = document.querySelector("canvas"), to = Object.assign(document.createElement("canvas"), { width: from.width, height: from.height }).getContext("2d");
      to.drawImage(from, 0, 0);
      return [...to.getImageData(Math.round(x * from.width), Math.round(y * from.height), 1, 1).data].slice(0, 3) as number[];
    }, [x, y]);
    await s.do("pause");
    for (const [text, spot] of [["half", left], ["brown", right]] as const) {
      await s.do("pick", { x: spot[0], y: spot[1] });
      const shown = s.next("shown", m => m.note !== undefined);
      await s.do("note", { text, all: false });
      await shown;
      await page.evaluate(() => new Promise(r => (globalThis as any).setTimeout(r, 200)));
      seen[text + kind] = await at(spot);
      await s.do("undo");
    }
    assert.deepEqual(errors, []);
    await page.close();
  }
  // Half of the red, and half of the picture. Worked out by hand: 0.5 and 0.5 times its (60, 100, 45), added as light.
  const want: Record<string, number[]> = { half: [191, 71, 30], brown: [128, 64, 32], "brown#plain": [128, 64, 32] };
  for (const [name, colour] of Object.entries(want)) assert.ok(colour.every((v, i) => Math.abs(v - seen[name][i]) <= 2), `${name}: ${seen[name]} and not ${colour}`);
});

test("an explicit entry still goes to the browser builder in a Vite project", async t => {
  const project = folder(t, {
    "package.json": '{"devDependencies":{"vite":"^6.0.0"},"scripts":{"build":"vite build"}}',
    "src/main.ts": 'import * as THREE from "three"; new THREE.WebGLRenderer();',
    "out/keep.txt": "mine",
  });
  // A nonempty output folder stops the web build before it can serve the page.
  const { playGame } = await import("../tool/run.ts");
  await assert.rejects(playGame({ _: ["edit", "play"], flags: new Map([["entry", "src/main.ts"], ["out", join(project, "out")]]) }, project), /no web build made it/);
});
