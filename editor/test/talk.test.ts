// A player and the model take turns: the game's whole side on a stand-in page, with real events, joined to the real tool.
// Only the renderer and the model are stand-ins, and time goes on when a test says so.
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { parseHTML } from "linkedom";
import type { Ask, Reply, Round } from "../asset/asks.ts";
import { describe } from "../asset/describe.ts";
import type { Vec3 } from "../asset/model.ts";
import type { Place, Plan } from "../asset/plan.ts";
import type { Clicked } from "../game/messages.ts";
import { Session, type Answer, type NoteWriter } from "../tool/play.ts";
import { bytesOf } from "./samples.ts";

// ------------------------------------------------------------------------------------------------ the page

const { window: page } = parseHTML("<!doctype html><html><head></head><body></body></html>") as any, doc = page.document, events = new EventTarget();
let time = 1000, focused: any = null;
const frames: ((t: number) => void)[] = [];
Object.defineProperty(performance, "now", { value: () => time, configurable: true });
Object.defineProperty(doc, "activeElement", { configurable: true, get: () => focused ?? doc.body });
Object.assign(doc, { pointerLockElement: null, exitPointerLock() {} });
Object.assign(page.HTMLElement.prototype, { focus(this: any) { focused = this; }, blur(this: any) { if (focused === this) focused = null; } });
class Told extends Event { constructor(type: string, init: object = {}) { super(type, init); for (const [k, value] of Object.entries(init)) if (!(k in Event.prototype)) Object.defineProperty(this, k, { value }); } }
const g = Object.assign(globalThis as any, { self: globalThis, window: globalThis, document: doc, Element: page.Element, KeyboardEvent: Told, PointerEvent: Told, MouseEvent: Told, innerWidth: 1000, innerHeight: 500, devicePixelRatio: 1,
  location: { href: "http://game/index.html" }, addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events), dispatchEvent: events.dispatchEvent.bind(events),
  requestAnimationFrame: (f: (t: number) => void) => frames.push(f), cancelAnimationFrame() {}, createImageBitmap: async () => ({ width: 8, height: 8, close() {} }) });
const load = (name: string): Promise<any> => import(name), THREE = await load("three/webgpu"), { GLTFLoader } = await load("three/addons/loaders/GLTFLoader.js");
const canvas = doc.createElement("canvas"), whole = (v: any) => v.set(0, 0, 1000, 500);
canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1000, height: 500 });
Object.assign(THREE.WebGPURenderer.prototype, {
  render(scene: any, camera: any) { scene.updateMatrixWorld(); camera.updateMatrixWorld(); },
  getViewport: whole, getScissor: whole, setViewport() {}, setScissor() {}, getScissorTest: () => false, setScissorTest() {}, getSize: (v: any) => v.set(1000, 500),
  getRenderTarget: () => null, setRenderTarget() {}, getActiveCubeFace: () => 0, getActiveMipmapLevel: () => 0,
});
const renderer = Object.defineProperties(Object.create(THREE.WebGPURenderer.prototype), { autoClear: { value: true, writable: true }, toneMapping: { value: 0, writable: true }, domElement: { value: canvas },
  _clearColor: { value: Object.assign(new THREE.Color(0), { a: 1 }), writable: true }, _mrt: { value: null, writable: true } });

// ------------------------------------------------------------------------------------------------ the tool and the model

const dir = mkdtempSync(join(tmpdir(), "edit-talk-"));
after(() => rmSync(dir, { recursive: true, force: true }));
cpSync(join(import.meta.dirname, "../sample/rock-yard/assets"), join(dir, "assets"), { recursive: true });
mkdirSync(join(dir, "out/_assets"), { recursive: true });
interface Call { key: string; note: string; place: Place; clicked?: Clicked; rounds: Round[]; say(a: Partial<Answer>): Promise<void> }
/** What the model was asked. It answers when a test has it `say` something. */
const calls: Call[] = [], last = () => calls.at(-1)!;
const writer: NoteWriter = {
  plan: ({ key, note, place, clicked, rounds }) => new Promise(done => calls.push({ key, note, place, clicked, rounds: structuredClone(rounds!), say: async a => { done({ plan: {}, said: "Done.", check() {}, repaired: false, ms: {}, ...a }); await tick(5); } })),
  close() {},
};
const session = new Session({ project: dir, out: join(dir, "out"), binary: process.execPath, runtime: "-", script: "-", name: "Test" }, writer), { store } = session;
g.__native = { sys: {
  log: (_: string, line: string) => { if (line.startsWith("@live ")) (session as any).receive(JSON.parse(line.slice(6))); },
  readAsset: (name: string) => { const file = join(dir, "out/_assets", name); return existsSync(file) ? readFileSync(file, "utf8") : undefined; },
} };
const { live } = await load("../game/main.ts");
live.start();

// ------------------------------------------------------------------------------------------------ the game and its player

const heard: string[] = [];
for (const type of ["keydown", "keyup", "pointerdown", "pointermove", "pointerup", "click"]) g.addEventListener(type, (e: any) => heard.push(e.code ? `${type} ${e.code}` : type));
let scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(55, 2, 0.1, 400), loop = () => { g.__live.requestAnimationFrame(loop); renderer.render(scene, camera); };
g.__live.requestAnimationFrame(loop);
async function tick(n = 3) { for (let i = 0; i < n; i++) { time += 16; for (const f of frames.splice(0)) f(time); for (let k = 0; k < 3; k++) await new Promise(done => setImmediate(done)); } }
/** The player reads, or thinks. */
const wait = async (ms: number) => { time += ms; await tick(1); };

const fire = (type: string, target: unknown, more: object = {}) => { const e = new Event(type, { bubbles: true, cancelable: true }); for (const [k, value] of Object.entries({ target, ...more })) Object.defineProperty(e, k, { value, configurable: true }); events.dispatchEvent(e); return e; };
type At = [x: number, y: number];
const mouse = (type: string, [clientX, clientY]: At, buttons = 0, target: unknown = canvas) => fire(type, target, { button: 0, buttons, shiftKey: false, pointerId: 1, clientX, clientY });
const down = (p: At) => mouse("pointerdown", p, 1), up = (p: At) => { mouse("pointerup", p); mouse("click", p); };
const click = async (o: any) => { const p = seen(o); down(p); up(p); await tick(2); };
const key = async (code: string, more: object = {}) => { const at = focused ?? canvas; fire("keydown", at, { code, key: code, repeat: false, isComposing: false, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...more }); fire("keyup", at, { code, key: code }); await tick(2); };
/** Presses a button of the panel, once they have found it. */
const tap = async (act: string, more = "") => { const target = live.panel.root.querySelector(`[data-act="${act}"]${more}`); assert.ok(target, `the panel has no ${act}`); for (const type of ["pointerdown", "pointerup", "click"]) mouse(type, [900, 40], 0, target); await tick(2); };
const press = async (act: string, more = "") => { time += 400; await tap(act, more); };
const field = () => live.panel.root.querySelector('[data-act="note"]');
const write = (text: string) => { assert.equal(focused, field(), "the keys go to the text field"); field().value += text; };
const say = async (text: string) => { write(text); await key("Enter"); };
/** Where the player sees the middle of an object, or a place. */
const seen = (o: any): At => { const p = (o.isObject3D ? new THREE.Box3().setFromObject(o, true).getCenter(new THREE.Vector3()) : new THREE.Vector3(...o)).project(live.stage.free ? live.stage.views()[0].camera : camera); return [(p.x + 1) * 500, (1 - p.y) * 250]; };
const shown = (name: string) => live.panel.areas.get(name).textContent.replace(/\s+/g, " ").trim(), rows = () => live.rows.map((r: any) => `${r.text}: ${r.status}`);
const at = (o: any) => { o.updateWorldMatrix(true, true); return o.position.toArray().map((v: number) => Math.round(v * 100) / 100 || 0); };

const paint = (color: string, more = {}) => new THREE.MeshStandardMaterial({ color, ...more });
let sizes = 1;
/** A box like no other. */
function box(name: string, x = 0, z = 0, parent: any = scene, size = 1): any {
  const s = size + sizes++ / 1000, m = new THREE.Mesh(new THREE.BoxGeometry(s, s, s), paint("#997744"));
  m.name = name; m.position.set(x, s / 2, z); parent.add(m);
  return m;
}
const model = (name: string): Promise<any> => new Promise((done, fail) => Object.assign(new GLTFLoader(), { liveEditURL: `http://game/assets/${name}.glb` }).parse(bytesOf(name).slice().buffer, "", (f: any) => done(f.scene), fail));
/** A new level: flat ground and what `fill` puts on it, paused. */
async function level<T>(fill: () => T | Promise<T>): Promise<T> {
  // Whatever the test before it has left open.
  while (live.answers.open.length) { live.answers.open[0].later = false; live.answer(); await tick(5); }
  if (live.clock.paused) await key("Backquote");
  scene = new THREE.Scene(); calls.length = 0; live.rows.length = 0;
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(80, 80).rotateX(-Math.PI / 2), paint("#446644"));
  ground.name = "Ground"; scene.add(ground);
  const made = await fill();
  camera.position.set(0, 7, 13); camera.lookAt(0, 0, 0);
  await tick(4); await key("Backquote"); await wait(1000);
  return made;
}
const PLACE: Ask = { for: "place", say: "Click the spot where it should stand." }, CHOICE: Ask = { for: "choice", say: "Mossy or snowy?", options: ["mossy", "snowy"] };
const MOVE: Plan = { add: [{ op: "move", to: "spot1" }] }, BLUE: Plan = { add: [{ op: "recolor", color: "#2244cc" }] };
/** The player writes a note about an object, and the model asks back. They read it. */
const ask = async (o: any, note: string, question: Ask) => { await click(o); await say(note); await last().say({ ask: question }); await wait(1000); };
const spots = (c: Call) => c.rounds.map(r => (r.reply as Reply).spot?.on);

test("asked for a place, the player looks around, plays on, comes back and clicks it, and it is one edit", async () => {
  const [rock] = await level(() => [box("Rock", -4), box("Crate", 4)]), was = at(rock);
  await ask(rock, "put it over there", PLACE);
  assert.match(shown("ask"), /Rock: “put it over there” ?Click the spot where it should stand\./);
  assert.notEqual(focused, field(), "the keys are for flying there");
  heard.length = 0;
  down([500, 300]); mouse("pointermove", [560, 310], 1); mouse("pointermove", [620, 320], 1); up([620, 320]);
  await key("KeyW");
  assert.ok(live.stage.free, "the player looks from elsewhere");
  assert.deepEqual([calls.length, live.answers.open.length, heard], [1, 1, []], "a drag is no answer, and the game knows nothing of all this");
  await key("Backquote");
  await key("KeyD");
  assert.deepEqual(heard, ["keydown KeyD", "keyup KeyD"], "the game goes on");
  await wait(20000);
  assert.deepEqual([live.panel.badge.style.opacity === "0", live.panel.badge.textContent.includes("Answer: Click the spot")], [false, true], "it stays on screen that somebody waits");
  await key("Backquote");
  await click([1, 0, 4]);
  assert.deepEqual([calls.length, spots(last())], [2, ["Ground"]]);
  await last().say({ plan: MOVE });
  assert.deepEqual([at(rock), store.get(last().key).version], [[1, was[1], 4], 1]);
  await click(rock);
  await key("KeyZ", { metaKey: true });
  await tick();
  assert.deepEqual([at(rock), store.get(last().key).version], [was, 0]);
  await key("Backquote");
  await wait(20000);
  assert.equal(live.panel.badge.style.opacity, "0", "with nothing to answer, the button gets out of the way");
});

test("a text goes to the object that it was written about, also when a question comes in between", async () => {
  const [rock, crate] = await level(() => [box("Rock", -4), box("Crate", 4)]);
  await click(rock); await say("put it over there");
  await click(crate); write("make it bl");
  await last().say({ ask: PLACE });
  await wait(1000);
  await say("ue");
  assert.deepEqual([calls.length, last().note, live.answers.open.length], [2, "make it blue", 1]);
  assert.notEqual(last().key, calls[0].key);
  await last().say({ plan: BLUE });
  // The question can still be answered in words.
  live.panel.focusNote();
  await say("two metres to the left");
  assert.deepEqual([calls.length, last().note, last().rounds.map(r => r.reply)], [3, "put it over there", [{ words: "two metres to the left" }]]);
  await last().say({ plan: { add: [{ op: "move", right: -2 }] } });
  assert.deepEqual(at(rock), [-6, at(rock)[1], 0]);

  // A choice leaves the clicks alone, so another object can be chosen meanwhile.
  await ask(rock, "make it nicer", CHOICE);
  assert.equal(field().placeholder, "Or say it in your own words");
  await click(crate);
  assert.equal(field().placeholder, "What should change?");
  await say("make it red");
  assert.deepEqual([last().note, last().rounds.length], ["make it red", 0]);
  await last().say({ plan: BLUE });
  await press("choose", '[data-choice="snowy"]');
  assert.deepEqual([last().note, last().rounds[0].reply], ["make it nicer", { choice: "snowy" }]);
  await last().say({});
});

test("a text that is begun just when a question about something else comes is still the note that was meant", async () => {
  const [rock, crate] = await level(() => [box("Rock", -4), box("Crate", 4)]);
  for (const question of [CHOICE, PLACE]) {
    await click(rock); await say("make it nicer");
    const first = last();
    await click(crate); await wait(2000);
    await first.say({ ask: question });
    await wait(100);
    assert.equal(field().placeholder, "What should change?");
    write("make it bl");
    await wait(5000);
    // Rubbed out and written anew, it is still about the crate.
    field().value = "";
    await wait(5000);
    await say("make it red");
    assert.deepEqual([last().note, last().rounds.length, live.answers.open.length], ["make it red", 0, 1]);
    await last().say({ plan: BLUE });
    await press("never"); await tick(4);
  }
  // Somebody who has not begun to write reads the question.
  await click(rock); await say("make it nicer");
  await click(crate); await last().say({ ask: CHOICE });
  await wait(1500); await tick(2);
  assert.equal(field().placeholder, "Or say it in your own words");
  await say("snowy, but only the top");
  assert.deepEqual([last().note, last().rounds.map(r => r.reply)], ["make it nicer", [{ words: "snowy, but only the top" }]]);
  await last().say({});
});

test("a text about the question's own object that is rubbed out or dropped leaves the field to the question", async () => {
  const [rock, crate] = await level(() => [box("Rock", -4), box("Crate", 4)]);
  await click(rock); await say("make it nicer"); write("and al");
  await last().say({ ask: CHOICE });
  assert.equal(field().placeholder, "What should change?");
  field().value = "";
  await tick(2);
  await say("snowy");
  assert.deepEqual([calls.length, last().rounds.map(r => r.reply)], [2, [{ words: "snowy" }]]);
  await last().say({});
  await click(rock); await say("make it nicer");
  await click(crate); write("make it bl");
  await last().say({ ask: CHOICE });
  await key("KeyA"); field().value = ""; focused = null;
  await key("Backquote"); await key("Backquote"); await wait(1000);
  await click(rock);
  await say("mossy");
  assert.deepEqual([last().note, last().rounds.map(r => r.reply)], ["make it nicer", [{ words: "mossy" }]]);
  await last().say({});
});

test("whenever a question wants a click, the keys are for going there, and the text field gives them back", async () => {
  const [rock, crate] = await level(() => [box("Rock", -4), box("Crate", 4)]), flies = async (when: string) => {
    assert.notEqual(focused, field(), when);
    await key("KeyW");
    assert.ok(live.stage.free, when);
    live.home();
  };
  await click(rock); await say("put it over there"); const first = last();
  await click(crate); write("this one");
  await first.say({ ask: PLACE });
  await say(" too");
  await flies("a note is sent");
  await last().say({ ask: PLACE });
  live.panel.focusNote();
  await wait(1000);
  await say("two metres to the left");
  await flies("the question before it is answered in words");
  await press("later"); await click(rock);
  await press("take");
  await flies("it is taken up again");
});

test("a key that is let go of over the panel flies no further", async () => {
  await level(() => [box("Rock")]);
  const code = "KeyW", where = () => live.stage.free.at.toArray();
  fire("keydown", canvas, { code }); await tick(3);
  fire("keyup", field(), { code });
  const then = where();
  await tick(10);
  assert.deepEqual(where(), then);
});

test("the undo key takes back the edit or the text, never both", async () => {
  const [rock] = await level(() => [box("Rock")]), undo = () => fire("keydown", field(), { code: "KeyZ", metaKey: true }).defaultPrevented;
  await click(rock); await say("paint it"); await last().say({ plan: BLUE });
  write("and");
  assert.equal(undo(), false, "the text field's own undo");
  field().value = "";
  assert.equal(undo(), true, "that would bring the text back");
  await tick();
  assert.equal(store.get(last().key).version, 0);
});

test("one of many trees that are drawn as one is another object than the one that a question is about", async () => {
  const trees = await level(() => { const m = new THREE.InstancedMesh(new THREE.ConeGeometry(0.6, 2.013), paint("#337733"), 3); m.name = "Trees"; for (let i = 0; i < 3; i++) m.setMatrixAt(i, new THREE.Matrix4().setPosition(i * 3 - 3, 1, 0)); scene.add(m); return m; });
  await click([-3, 1, 0]);
  assert.equal(live.selected.nth, 0);
  await say("turn it"); await last().say({ ask: CHOICE });
  await wait(1000);
  await click([3, 1, 0]);
  assert.deepEqual([live.selected.nth, field().placeholder], [2, "What should change?"]);
  await say("move this one");
  assert.deepEqual([live.answers.open.length, calls.length, rows().at(-1), trees.count], [1, 1, "move this one: Waiting for the note before it…", 3]);
  await press("choose", '[data-choice="mossy"]'); await last().say({}); await last().say({});
});

test("a double click on a question's button is not for the question after it", async () => {
  const [rock, crate] = await level(() => [box("Rock", -4), box("Crate", 4)]);
  for (const [question, act, more] of [[PLACE, "never", ""], [PLACE, "later", ""], [CHOICE, "choose", '[data-choice="mossy"]']] as const) {
    await click(rock); await say("make it nicer"); const first = last();
    await click(crate); await say("this one too"); const second = last();
    await first.say({ ask: question }); await second.say({ ask: question });
    await wait(1000);
    await press(act, more);
    assert.equal(live.asking.about.asset.name, "Crate");
    await tap(act, more);
    assert.equal(live.asking?.about.asset.name, "Crate", act);
    while (live.answers.open.length) { live.answers.open[0].later = false; await press("never"); }
    await last().say({}); await tick(4);
  }
});

test("a question that is set aside for long can still be answered, and the next one is asked", async () => {
  const [rock, crate] = await level(() => [box("Rock", -4), box("Crate", 4)]);
  await ask(rock, "put it over there", PLACE);
  await press("later");
  for (let i = 0; i < 21; i++) { await click(crate); await say("make it blue"); await last().say({}); }
  await press("take"); await wait(1000);
  await click([1, 0, 4]);
  assert.deepEqual([last().note, spots(last())], ["put it over there", ["Ground"]]);
  await last().say({ ask: CHOICE });
  assert.match(shown("ask"), /Mossy or snowy/);
  await press("never");
});

test("an object that is chosen again when its note is done is chosen alone", async () => {
  const twins = (name: string, z: number) => { const a = box(name, -3, z), b = a.clone(); b.position.x = 3; scene.add(b); return a; };
  const [tree, stone] = await level(() => [twins("Tree", 3), twins("Stone", -3)]);
  await click(tree); await say("put it over there");
  const first = last(), { on } = first.place;
  assert.equal(on!.length, 1);
  await click(stone); await press("all"); await say("make them blue"); await last().say({ plan: BLUE });
  await key("Backquote"); await key("Backquote");
  await first.say({ ask: PLACE }); await wait(1000);
  await click([1, 0, 4]); await last().say({ plan: MOVE });
  assert.deepEqual([live.selected.asset.name, live.all], ["Tree", false]);
  live.panel.focusNote();
  await say("and make it red");
  assert.deepEqual(last().place.on, on);
  await last().say({});
});

test("what the player still does while the game gets its locked pointer back is not for the free camera", async () => {
  await level(() => [box("Rock")]);
  let give!: () => void;
  Object.assign(canvas, { requestPointerLock: () => new Promise<void>(done => { give = () => { doc.pointerLockElement = canvas; done(); }; }) });
  doc.exitPointerLock = () => { doc.pointerLockElement = null; };
  await key("Backquote"); doc.pointerLockElement = canvas;
  await key("Backquote"); await tick(2);
  await key("Backquote");
  assert.ok(live.clock.paused, "the browser has not said yes yet");
  fire("wheel", canvas, { deltaY: -40, deltaMode: 0, clientX: 500, clientY: 250 }); await key("KeyW");
  give(); await tick(4);
  assert.deepEqual([live.clock.paused, live.stage.free], [false, undefined]);
  doc.exitPointerLock = () => {}; doc.pointerLockElement = null;
});

test("a question can be set aside, and comes back when the player wants it or plays on", async () => {
  const [rock, crate] = await level(() => [box("Rock", -4), box("Crate", 4)]);
  await ask(rock, "put it over there", PLACE);
  await press("later");
  assert.deepEqual([shown("ask"), shown("later")], ["", "Rock: “put it over there”Answer"]);
  await click(crate);
  assert.match(shown("target"), /^Crate/);
  await say("make it blue");
  await last().say({ plan: BLUE });
  assert.deepEqual([live.answers.open.length, store.get(last().key).steps.map(s => s.op)], [1, ["recolor"]]);
  await press("take");
  await wait(1000);
  await click([1, 0, 4]);
  assert.deepEqual([last().note, spots(last())], ["put it over there", ["Ground"]]);
  await last().say({ ask: PLACE });
  await press("later");
  assert.equal(shown("ask"), "");
  await key("Backquote"); await key("Backquote");
  assert.match(shown("ask"), /Click the spot/);
  await key("Escape");
  await tick(4);
  assert.deepEqual([live.answers.open.length, rows().at(-1)], [0, "make it blue: Done."]);
  assert.match(rows()[0], /^put it over there: Given up/);
});

test("a click that was meant for something else is no answer", async () => {
  const [rock, crate, barrel] = await level(() => [box("Rock", -4), box("Crate", 4), box("Barrel", 0, -4)]);
  await click(rock); await say("put it over there");
  // The hand is on its way to the next object, and the question comes.
  down(seen(crate));
  await last().say({ ask: PLACE });
  up(seen(crate));
  await tick(2);
  assert.deepEqual([calls.length, live.answers.open.length, live.selected.asset.name], [1, 1, "Crate"]);
  await press("later"); await press("take");
  await click(barrel);
  assert.deepEqual([calls.length, live.selected.asset.name], [1, "Barrel"], "nobody reads that fast");
  await wait(1000);
  // Two clicks in one place are one answer, also when another question follows at once.
  const p = seen([1, 0, 4]);
  down(p); up(p); down(p); up(p);
  await tick(2);
  assert.deepEqual([calls.length, live.selected.asset.name], [2, "Barrel"]);
  await last().say({ plan: MOVE });
  assert.deepEqual(at(rock), [1, at(rock)[1], 4]);
});

test("Escape gives up one question, and none while it means something else", async () => {
  const [rock, crate] = await level(() => [box("Rock", -4), box("Crate", 4)]);
  await click(rock); await say("put it over there");
  const first = last();
  await click(crate); await say("this one too");
  await first.say({ ask: PLACE }); await last().say({ ask: PLACE });
  await wait(1000);
  await key("Escape", { isComposing: true });
  assert.equal(live.answers.open.length, 2, "it ends the composing of a word");
  await key("Escape");
  await key("Escape", { repeat: true });
  assert.equal(live.answers.open.length, 1, "the key is held down");
  // A note about something else is begun.
  await press("later"); await click(rock); write("make it"); await press("take");
  await key("Escape");
  assert.equal(live.answers.open.length, 1);
  live.panel.freshInput();
  await press("never");
  await tick(4);
  assert.deepEqual([live.answers.open.length, calls.length, rows().map((r: string) => /Given up/.test(r))], [0, 2, [true, true]]);
});

test("a part that the player has pointed out is the piece from then on", async () => {
  const crate = await level(async () => { const c = await model("crate"); scene.add(c); return c; }), part = (name: string) => { crate.updateWorldMatrix(true, true); return crate.getObjectByName(name); };
  const names: string[] = [];
  crate.traverse((o: any) => { if (o.isMesh) names.push(o.name); });
  await click(crate); await say("lift that bit up a little");
  const before = last().clicked!.part;
  await last().say({ ask: { for: "part", say: "Click the bit that you mean." } });
  await wait(1000);
  const top = new THREE.Box3().setFromObject(crate, true).max.y;
  await click([0, top, 0]);
  const { clicked, place } = last(), other = clicked!.part!;
  assert.notEqual(other, before);
  assert.match(describe({ name: "crate", source: store.source(last().key).model, steps: [], place, clicked }), new RegExp(`piece = ${other}`));
  const was = names.map(n => part(n).getWorldPosition(new THREE.Vector3()).y);
  await last().say({ plan: { add: [{ op: "move", what: "piece", up: 0.3 }] } });
  assert.deepEqual(names.filter((n, i) => Math.abs(part(n).getWorldPosition(new THREE.Vector3()).y - was[i] - 0.3) < 0.01), [other]);
});

test("a group goes onto the ground with the bed that its things stand on", async () => {
  const garden = await level(() => {
    const garden = new THREE.Group(), soil = new THREE.Mesh(new THREE.BoxGeometry(7, 0.4, 7), paint("#553311"));
    garden.name = "Garden"; garden.position.x = -5; soil.name = "Soil"; soil.position.y = 0.2; garden.add(soil); scene.add(garden);
    for (const [x, z] of [[-2, -2], [2, -2], [2, 2], [-2, 2]]) box("Plant", x, z, garden, 0.5).position.y += 0.4;
    return garden;
  });
  await ask(garden.children[3], "move the whole garden over there", PLACE);
  assert.ok(calls[0].place.things?.group, "it is something that can move");
  await click([6, 0, 3]);
  const { moves } = last().rounds[0].reply.spot!;
  assert.deepEqual([moves.group[1], moves.object[1] < -0.3], [0, true], "a plant alone comes down from the bed");
  await last().say({ plan: { add: [{ op: "move", what: "group", to: "spot1" }] } });
  assert.equal(at(garden)[1], 0);
});

test("a clicked place stays that place when an earlier move is taken back meanwhile", async () => {
  const [rock, crate] = await level(() => [box("Rock", -4), box("Crate", 4)]);
  await click(rock); await say("a metre to the right"); await last().say({ plan: { add: [{ op: "move", right: 1 }] } });
  await click(rock); await say("no, over there"); await last().say({ ask: PLACE }); await wait(1000); await click([1, 0, 4]);
  await press("undo");
  await tick();
  assert.equal(at(rock)[0], -4);
  await last().say({ plan: MOVE });
  assert.deepEqual(at(rock), [1, at(rock)[1], 4]);
  assert.match(rows().at(-1), /Done/);

  // The same about a move that is replaced by the new one.
  await click(rock); await say("no, back there"); await last().say({ ask: PLACE }); await wait(1000); await click([-2, 0, 3]);
  await last().say({ plan: { remove: [store.get(last().key).steps[0].id], ...MOVE } });
  assert.deepEqual([at(rock), store.get(last().key).steps.length], [[-2, at(rock)[1], 3], 1]);
  assert.deepEqual(at(crate), [4, at(crate)[1], 0]);
});

test("a move is known at every part of what it has moved, and one tree's sliders are not another's", async () => {
  const { tree, wood } = await level(() => {
    const tree = new THREE.Group(), wood = new THREE.InstancedMesh(new THREE.ConeGeometry(0.6, 1.7, 7), paint("#338833"), 3);
    tree.name = "Tree"; tree.position.x = -4; box("Trunk", 0, 0, tree); box("Crown", 0, 0, tree, 1.2).position.y = 1.6; scene.add(tree);
    wood.name = "Pine"; for (let i = 0; i < 3; i++) wood.setMatrixAt(i, new THREE.Matrix4().setPosition(2 + 2 * i, 0.85, 0)); scene.add(wood);
    return { tree, wood };
  });
  await click(tree.children[0]); await say("a bit back"); await last().say({ plan: { add: [{ op: "move", away: 2 }] } });
  assert.equal(at(tree)[2], -2);
  await click(tree.children[1]); await say("put it back where it was");
  const { clicked, place, key: crown } = last();
  assert.notEqual(crown, calls[0].key, "a mesh made in code is an asset of its own");
  const things = clicked!.things!.filter(t => t.also).map(t => [t.name, t.also!.map(a => a.way)]);
  assert.deepEqual(things, [["object", [[0, 0, -2] as Vec3]]]);
  assert.match(describe({ name: "Crown", source: store.source(crown).model, steps: [], place, clicked }), /An edit of Trunk has moved object already/);
  await last().say({ plan: { add: [{ op: "move", away: -2 }] } });
  assert.equal(at(tree)[2], 0);

  const pine = (i: number) => { const m = new THREE.Matrix4(); wood.getMatrixAt(i, m); return new THREE.Vector3().setFromMatrixPosition(m).toArray().map((v: number) => Math.round(v * 100) / 100); };
  await click(pine(0)); await say("a bit closer"); await last().say({ plan: { add: [{ op: "move", away: -1 }] } });
  assert.deepEqual([pine(0)[2], pine(1)[2]], [1, 0]);
  const sliders = () => live.panel.root.querySelectorAll('[data-act="slide"]').length;
  assert.ok(sliders() > 0);
  await click(pine(1));
  assert.equal(sliders(), 0);
});

test("only this one also limits a slider on an edit the copies share", async () => {
  const [one, two] = await level(() => {
    const a = box("Tower", -3), b = a.clone(); b.position.x = 3; scene.add(b);
    return [a, b];
  });
  const height = (m: any) => new THREE.Box3().setFromObject(m, true).getSize(new THREE.Vector3()).y;
  const h = height(one), sizes = () => [one, two].map(o => Math.round(height(o) / h * 10));
  await click(one); await press("all"); await say("twice as tall");
  await last().say({ plan: { add: [{ op: "scale", height: 2 }], sliders: [{ step: "1", param: "height", label: "Height" }] } });
  assert.deepEqual(sizes(), [20, 20]);
  await press("one");
  const field = live.panel.root.querySelector('[data-act="slide"][data-param="height"]');
  for (const [type, value] of [["input", 1.5], ["input", 1.4], ["change", 1.4]] as const) {
    field.value = String(value); fire(type, field); await tick();
    assert.deepEqual(sizes(), [value * 10, 20], type);
    assert.equal(field.isConnected || type === "change", true);
  }
  const { steps, sliders } = store.get(last().key);
  assert.deepEqual(steps.map(s => s.values.height), [2, 1.4]);
  assert.ok(sliders.some(s => s.step === steps[1].id && s.label === "Height"));
  await press("undo"); await tick();
  assert.deepEqual(sizes(), [20, 20]);
});

test("a step's name and value from an edits file are text in the panel", () => {
  const bad = `"><img src=x>`, draw = (value: unknown) => live.panel.draw({ paused: true, copies: 1, all: false, editable: true, rows: [], undo: false, redo: false, sliders: [{ step: bad, param: "height", label: "Height", min: 1, max: 3, by: 0.1, value, unit: "" }] });
  draw(bad); draw(2);
  const area = live.panel.areas.get("sliders"), field = area.querySelector("input");
  assert.equal(area.querySelector("img"), null);
  assert.deepEqual([field.getAttribute("data-step"), field.value, shown("sliders")], [bad, "2", "Height2"]);
});
