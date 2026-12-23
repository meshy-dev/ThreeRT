// Plays the whole loop in a real window with the clock running: keys, clicks, typing and dragging happen in the page
// that lies over the game, as a person's do. Answers are written by hand unless --model asks the real one.
//   node cli/live-edit/bench/window.ts [--model] [--picture out.png]
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { buildLive } from "../../src/edit-build.ts";
import { Recorded } from "../../src/edit-claude.ts";
import { noteWriter } from "../../src/edit-llm.ts";
import { Session } from "../../src/edit-play.ts";

const { values: o } = parseArgs({ options: { model: { type: "boolean" }, picture: { type: "string" } } });
const repo = resolve(import.meta.dirname, "../../.."), dir = mkdtempSync(join(tmpdir(), "window-")), project = join(dir, "yard");
cpSync(join(repo, "cli/live-edit/sample/rock-yard"), project, { recursive: true, filter: f => !/[\\/](\.threert|edits)([\\/]|$)/.test(f) });
symlinkSync(join(repo, "node_modules"), join(project, "node_modules"));
const built = await buildLive({ project, out: join(dir, "out"), binary: process.env.THREERT_HYBRID_HOST ?? join(repo, "out/host/threert-hybrid") });

// Runs in the overlay's page. The real keyboard and mouse would need the window in front and a person's permission.
appendFileSync(join(built.out, "live", "hud.js"), `;(() => {
  let done = 0, next = Promise.resolve();
  const wait = ms => new Promise(r => setTimeout(r, ms)), see = e => e && e.offsetParent !== null;
  const mouse = (e, type, x, y, buttons) => e.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, composed: true, pointerId: 1, pointerType: "mouse", isPrimary: true, clientX: x, clientY: y, buttons }));
  const press = async (e, x, y) => { mouse(e, "pointermove", x, y, 0); mouse(e, "pointerdown", x, y, 1); await wait(30); mouse(e, "pointerup", x, y, 0); mouse(e, "click", x, y, 0); };
  const key = (e, type, code, k) => e.dispatchEvent(new KeyboardEvent(type, { bubbles: true, cancelable: true, code, key: k ?? code }));
  const acts = {
    async key({ code, key: k, up = true, down = true }) { const e = document.activeElement ?? document.body; if (down) key(e, "keydown", code, k); await wait(30); if (up) key(e, "keyup", code, k); },
    async at({ x, y }) { await press(document.elementFromPoint(x, y) ?? document.querySelector("canvas"), x, y); },
    async click({ button }) { const e = [...document.querySelectorAll("[data-act=" + button + "]")].find(see), b = e.getBoundingClientRect(); await press(e, b.x + b.width / 2, b.y + b.height / 2); },
    async type({ text }) { const f = document.querySelector("[data-act=note]"); f.focus(); for (const c of text) { document.execCommand("insertText", false, c); await wait(8); } },
    async drag({ from, to, steps }) {
      const f = [...document.querySelectorAll("input[type=range]")].find(see);
      for (let i = 0; i <= steps; i++) { f.value = String(from + (to - from) * i / steps); f.dispatchEvent(new Event("input", { bubbles: true })); await wait(25); }
      f.dispatchEvent(new Event("change", { bubbles: true }));
    },
  };
  setInterval(() => { for (const m of JSON.parse(document.getElementById("live-edit-test")?.getAttribute("data-do") ?? "[]")) if (m.n > done) { done = m.n; next = next.then(() => acts[m.act](m)).catch(e => console.error("page: " + e)); } }, 15);
})();`);

const flat = { op: "flatten", where: "top", amount: 1, depth: 0.45 }, notes = { rock: "make the top flat", sprout: "make it taller and blue", crate: "make it glow green", broken: "break it", song: "make it sing" };
const writer = () => o.model ? noteWriter() : noteWriter({ use: new Recorded({
  [notes.rock]: [{ add: [flat], sliders: [{ step: "1", param: "depth", label: "How flat" }, { step: "1", param: "amount", label: "Evenness" }] }],
  [notes.sprout]: [{ add: [{ op: "scale", height: 1.5 }, { op: "recolor", color: "#3050d0" }], sliders: [{ step: "1", param: "height", label: "Height" }] }],
  [notes.crate]: [{ add: [{ op: "glow", color: "#40ff80", strength: 5 }], sliders: [{ step: "1", param: "strength", label: "Glow" }] }],
  [notes.broken]: [{ add: [{ ...flat, depth: 9 }] }, { add: [{ ...flat, depth: 9 }] }],
  [notes.song]: [{ add: [], cannot: "I can't add sound, only change how it looks." }],
}, 400) });
let s = new Session(built, writer()), sent = 0, orders: object[] = [];
process.on("exit", () => { s.stop(); rmSync(dir, { recursive: true, force: true }); });
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => process.exit(1));
setTimeout(() => { console.error(`Stuck after: ${checks.at(-1) ?? "the start"}\n${s.log.filter(l => !/rasterReason/.test(l)).slice(-8).join("\n")}`); process.exit(1); }, 120000).unref();
const wait = (ms: number) => new Promise(r => setTimeout(r, ms)), page = (act: string, more: object = {}) => { orders = [...orders.slice(-9), { n: ++sent, act, ...more }]; return s.do("page", { do: orders }); };
const until = async (what: string, ready: () => Promise<unknown>, ms = 20000) => { for (const end = Date.now() + ms; Date.now() < end; await wait(25)) if (await ready()) return; throw new Error(`Never happened: ${what}\n${s.log.slice(-5).join("\n")}`); };
const text = async () => (await s.do("panel")).text as string, median = (v: number[]) => [...v].sort((a, b) => a - b)[v.length >> 1] ?? NaN;
type Copy = { id: string; meshes: Record<string, unknown>[] };
/** What every copy shows, without the names that differ from run to run. */
const looks = async () => Object.fromEntries(((await s.do("scene")) as { copies: Copy[] }[]).flatMap(a => a.copies).map(c => [c.id, JSON.stringify(c.meshes.map(({ uuid, geometry, material, ...rest }) => rest))]));
const changed = (a: Record<string, string>, b: Record<string, string>) => Object.keys(a).filter(k => a[k] !== b[k]).sort();
const checks: string[] = [], ok = (what: string) => { checks.push(what); console.log("ok   " + what); };
const start = async () => { s.on("exit", code => { if (code !== 0) console.error(`The game ended with code ${code} after: ${checks.at(-1) ?? "the start"}\n${s.log.filter(l => !/rasterReason/.test(l)).slice(-12).join("\n")}`); }); await s.start(["--window"]); await until("the first finished frame", async () => { const st = await s.do("stats"); return st?.active && !st.rasterReason && !st.pendingPrograms; }); await wait(400); };
/** Clicks an object in the page and waits until the panel names it. */
const click = async (object: string, lift: number, title: RegExp) => { const { at } = await s.do("pick", { object, lift }); await page("at", at); await until("a click on " + object, async () => title.test(await text())); };
/** Types a note and waits for the end of it. Returns the milliseconds from Enter to the edit on screen. */
const write = async (note: string) => {
  const noted = new Promise<any>(r => s.once("noted", r));
  let shown: { frame: number } | undefined, from = 0;
  const heard = (m: any) => { shown = m; }, note1 = (m: { at: number }) => { from = m.at; };
  s.once("shown", heard); s.once("note", note1);
  await page("type", { text: note });
  await page("key", { code: "Enter" });
  const n = await noted;
  if (n.done?.changed) await until("the edit on screen", async () => shown);
  s.off("shown", heard);
  return { ...n, visible: shown ? shown.frame - from : undefined };
};

await start();
const fps = await s.do<number>("frames");
await page("key", { code: "KeyD", key: "d", up: false });
await wait(500);
await page("key", { code: "Space", key: " " });
await wait(120);
await page("key", { code: "Backquote", key: "`" });
await until("the pause", async () => (await s.do("clock")).paused);
const at = await s.do("clock"), world = await s.do("game"), first = await looks();
assert.ok(world.bodies[0].speed.x > 1 && !world.grounded, "paused in the middle of a jump");
await wait(1200);
assert.deepEqual([await s.do("clock").then(c => c.now), await s.do("game")], [at.now, world]);
ok("pausing in the middle of a jump with the key freezes the game's clock and state, and the picture goes on");

await click("rock-b", 0.35, /rock/i);
const rock = await write(notes.rock);
assert.ok(rock.done?.changed, rock.error ?? "the rock has changed");
const one = await looks();
assert.deepEqual(changed(first, one), ["rock#2"]);
ok(`a typed note changes the clicked rock and nothing else, ${Math.round(rock.visible)} ms after Enter`);
await until("the sliders", async () => (await s.do("boxes"))["slide:" + s.store.get(rock.done.key).sliders[0].param]);
const saves = s.store.get(rock.done.key).history.length;
await page("drag", { from: 0.25, to: 0.55, steps: 24 });
await until("the slider's value in the file", async () => s.store.get(rock.done.key).history.length > saves);
await wait(300);
const slides = await s.do<number[]>("slides");
assert.equal(s.store.get(rock.done.key).history.length, saves + 1, "a drag is one change");
assert.ok(slides.length > 10);
ok(`dragging a slider shows a change after ${Math.round(median(slides))} ms (median of ${slides.length}, worst ${Math.round(Math.max(...slides))})`);
const drag = await looks();
if (o.picture) picture(o.picture);
await page("click", { button: "undo" });
await until("undo of the drag", async () => (await looks())["rock#2"] === one["rock#2"]);
await page("click", { button: "undo" });
await until("undo of the note", async () => !changed(first, await looks()).length);
await page("click", { button: "redo" });
await until("redo", async () => (await looks())["rock#2"] === one["rock#2"]);
await page("click", { button: "redo" });
await until("redo of the drag", async () => (await looks())["rock#2"] === drag["rock#2"]);
ok("undo and redo bring back exactly what was there");

await click("sprout", 0.3, /sprout/i);
const sprout = await write(notes.sprout);
assert.ok(sprout.done?.changed);
await click("crate-c", 0.2, /crate/i);
await page("click", { button: "all" });
await wait(150);
const before = await looks(), crate = await write(notes.crate);
assert.ok(crate.done?.changed);
assert.deepEqual(changed(before, await looks()), Object.keys(before).filter(id => id.startsWith("crate")), "every crate and nothing else");
ok("a skinned object in the middle of its clip, and all copies of a crate");

const still = await looks();
const broken = o.model ? undefined : await write(notes.broken), song = await write(notes.song);
if (broken) assert.match(broken.error, /does not work, even after a second try/);
assert.ok(song.answer?.plan.cannot && !song.done.changed, "says that it can't");
assert.deepEqual(await looks(), still);
ok("a plan that does not work and a note that can't be done change nothing and say why");

const cli = spawnSync(process.execPath, [join(repo, "cli/threert.ts"), "edit", "apply", "lantern", "--project", project, "--step", '{"op":"scale","part":"Lamp","size":1.6}'], { encoding: "utf8" });
assert.equal(cli.status, 0, cli.stderr);
await until("the edit from the command line", async () => (await looks())["lantern#1"] !== still["lantern#1"]);
ok("an edit from the command line shows in the paused game");

assert.deepEqual([await s.do("clock").then(c => c.now), await s.do("game")], [at.now, world]);
await page("click", { button: "toggle" });
await until("the resume", async () => !(await s.do("clock")).paused);
await wait(900);
// The pause is the longest time between two game frames. The first frame of all, with its shaders, can take long too.
const times = await s.do<[number, number][]>("times"), gaps = times.slice(1).map((t, i) => t[1] - times[i][1]), gap = gaps.indexOf(Math.max(...gaps)) + 1, jump = times[gap][0] - at.now;
assert.ok(at.now >= times[gap - 1][0] && at.now - times[gap - 1][0] < 100, "the longest gap is the pause");
assert.ok(jump >= 0 && jump < 40, `the game's time went on by ${jump} ms`);
ok(`after ${((times[gap][1] - times[gap - 1][1]) / 1000).toFixed(1)} s of pause the game's time goes on ${jump.toFixed(1)} ms from where it stopped`);
await page("key", { code: "KeyD", key: "d", down: false });
await until("the player standing still", async () => { const { speed } = (await s.do("game")).bodies[0]; return Math.hypot(speed.x, speed.z) < 0.02; });
// The middle of the part that is flat now.
const spots: number[][] = [];
for (let x = 1.7; x <= 3.7; x += 0.1) for (let z = -2.4; z <= -0.4; z += 0.2) { const y = await s.do<number | undefined>("below", { object: "rock-b", x, z }); if (y !== undefined) spots.push([x, y, z]); }
const high = Math.max(...spots.map(q => q[1])), level = spots.filter(q => q[1] > high - 0.06), middle = (i: number) => level.reduce((n, q) => n + q[i], 0) / level.length;
console.log(`     ${level.length} of ${spots.length} points level at ${high.toFixed(2)} m, middle ${middle(0).toFixed(2)}, ${middle(2).toFixed(2)}`);
await s.do("call", { name: "teleport", args: [middle(0), high + 2, middle(2)] });
let last = 9;
await until("landing", async () => { const { y } = (await s.do("game")).bodies[0].at, stands = Math.abs(y - last) < 1e-3 && y < 5; last = y; await wait(80); return stands; });
const p = (await s.do("game")).bodies[0].at, top = await s.do<number>("below", { object: "rock-b", x: p.x, z: p.z });
assert.ok(Math.abs(p.y - 0.53 - top) < 0.08, `stands at ${p.y - 0.53} on ${top}`);
ok("the player lands on the new surface");
const kept = await looks();
await s.do("exit").catch(() => {});
await s.exit;
s = new Session(built, writer());
await start();
assert.deepEqual(changed(kept, await looks()), []);
ok("after a restart every edit is there");
await s.do("exit").catch(() => {});
await s.exit;
console.log(`\n${checks.length} checks passed in a real window at ${fps.toFixed(0)} frames a second.`);
process.exit(0);

/** Only the game's own window. Needs macOS's permission to record the screen. */
function picture(file: string) {
  const find = `import CoreGraphics; import Foundation
for w in CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as! [[String: Any]] where w["kCGWindowOwnerPID"] as! Int == ${s.pid} { let b = w["kCGWindowBounds"] as! [String: Any]; if (b["Width"] as! Double) > (b["Height"] as! Double) { print(w["kCGWindowNumber"]!); break } }`;
  try {
    const id = execFileSync("swift", ["-e", find], { encoding: "utf8" }).trim();
    execFileSync("screencapture", ["-x", "-o", "-l" + id, resolve(file)]);
  } catch (e) { console.log("no picture: " + (e as Error).message.split("\n")[0]); }
  if (!existsSync(file)) console.log("no picture was made");
}
