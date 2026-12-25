// What a paused game hears of the player and of its window. On a stand-in window whose events have another target than
// `window`, as on the desktop host.
import assert from "node:assert/strict";
import { test } from "node:test";

class Key extends Event { code: string; constructor(type: string, init: { code: string; bubbles?: boolean }) { super(type, init); this.code = init.code; } }
/** An element that hears first what the window does not stop. */
class Element extends EventTarget {
  nodeType = 1; parentElement: Element | null; setPointerCapture() {} getAttribute() { return null; } hasPointerCapture() { return false; }
  constructor(parent: Element | null = null) { super(); this.parentElement = parent; }
  // As in a browser, when the finger is not there any more.
  releasePointerCapture() { throw new Error("No active pointer with the given id is found."); }
}
const events = new EventTarget(), g = Object.assign(globalThis as any, { removeEventListener: (...a: [string, () => void]) => events.removeEventListener(...a), innerWidth: 800, innerHeight: 600, devicePixelRatio: 1, Element, KeyboardEvent: Key,
  addEventListener: events.addEventListener.bind(events), document: { body: new Element(), activeElement: null, pointerLockElement: null, dispatchEvent: (e: Event) => heard.push(`${e.type} ${(e as Key).code ?? ""}`.trim()) } });
g.window = g;
const heard: string[] = [], { InputGate } = await import("../game/input.ts" as string);
const badge = new Element(), gate = new InputGate(() => ({ contains: (t: unknown) => t === badge }) as any, { toggle() {}, now: () => 0, moved() {}, handle() {} });
for (const type of ["resize", "visibilitychange", "blur", "keydown", "keyup", "click"]) g.addEventListener(type, (e: Event) => heard.push(`${type} ${(e as Key).code ?? ""}`.trim()));
/** What the game hears of an event. */
const hears = (e: Event) => { heard.length = 0; events.dispatchEvent(e); return heard.join(); }, seen = () => hears(new Event("visibilitychange"));
const on = (target: EventTarget, e: Event) => Object.defineProperty(e, "target", { value: target });
class Pointer extends Event { constructor(type: string, init: object = {}) { super(type, init); for (const [k, value] of Object.entries(init)) if (!(k in Event.prototype)) Object.defineProperty(this, k, { value }); } }
Object.assign(g, { PointerEvent: Pointer, MouseEvent: Pointer });
/** What a pointer does, and whether the game hears of it. */
const does = (type: string, target: EventTarget, more: object = {}) => {
  let heard = false;
  const hear = () => { heard = true; }, e = on(target, new Pointer(type, { bubbles: true, cancelable: true, pointerId: 1, pointerType: "mouse", button: 0, buttons: 0, clientX: 0, clientY: 0, ...more }));
  events.addEventListener(type, hear); events.dispatchEvent(e); events.removeEventListener(type, hear);
  return heard;
};
/** What the gate itself tells the elements of the game. */
const told: string[] = [];
const listens = (el: Element, name: string, types: string[]) => { for (const type of types) el.addEventListener(type, (e: any) => told.push(`${name} ${type}` + (/up$/.test(type) ? ` ${type === "pointerup" ? `${e.pointerId}/` : ""}${e.button} at ${e.clientX},${e.clientY}` : ""))); };

test("a window that is covered during a pause does not open the game's own pause menu", () => {
  assert.equal(seen(), "visibilitychange");
  gate.pause();
  assert.equal(seen(), "");
  // A game that is closed saves its progress.
  hears(new Event("pagehide"));
  assert.equal(seen(), "visibilitychange");
  hears(new Event("pageshow"));
  assert.equal(seen(), "");
  gate.resume();
});

test("a paused game hears of a real change of size to its end, and not of the panel's", () => {
  const resize = () => hears(new Event("resize"));
  gate.pause();
  assert.equal(resize(), "", "the panel");
  g.innerWidth = 1000;
  // The second one comes when the boxes in the page have their new sizes.
  assert.deepEqual([resize(), resize()], ["resize", "resize"]);
  gate.resume();
  gate.pause();
  assert.equal(resize(), "", "the panel, in the next pause");
  gate.resume();
});

test("a paused game hears of nothing that the player does with keys, mouse, wheel or fingers", async () => {
  const types = ["keydown", "keyup", "keypress", "pointerdown", "pointermove", "pointerup", "pointercancel", "pointerover", "pointerout", "pointerenter", "pointerleave", "mousedown", "mousemove", "mouseup", "mouseover", "mouseout", "mouseenter", "mouseleave",
    "click", "dblclick", "auxclick", "contextmenu", "wheel", "touchstart", "touchmove", "touchend", "touchcancel", "input", "change", "focusin", "focusout", "compositionstart", "compositionend"];
  let got: string[] = [];
  const hear = (e: Event) => got.push(e.type), canvas = new Element();
  for (const type of types) g.addEventListener(type, hear);
  const all = () => { got = []; for (const type of types) events.dispatchEvent(on(canvas, Object.assign(new Event(type, { cancelable: true }), { code: "KeyX", button: 0, touches: [], changedTouches: [] }))); return got; };
  assert.deepEqual(all(), types);
  gate.pause();
  assert.deepEqual(all(), []);
  await gate.resume();
  await new Promise(done => setTimeout(done, 120));
  assert.deepEqual(all(), types);
  for (const type of types) g.removeEventListener(type, hear);
});

test("a finger that is lifted during the pause is up after it, and one that stays is not", async () => {
  const ended: number[] = [], finger = (identifier: number) => ({ identifier, target: Object.assign(new Element(), { dispatchEvent: (e: any) => ended.push(...e.changedTouches.map((t: any) => t.identifier)) }) });
  const [stick, fire] = [finger(3), finger(4)], touch = (type: string, touches: object[], changedTouches: object[]) => hears(on(stick.target, Object.assign(new Event(type), { touches, changedTouches })));
  g.TouchEvent = class extends Event { changedTouches: object[]; constructor(type: string, init: any) { super(type, init); this.changedTouches = init.changedTouches; } };
  touch("touchstart", [stick, fire], [stick, fire]);
  gate.pause();
  touch("touchend", [stick], [fire]);
  await gate.resume();
  assert.deepEqual(ended, [4]);
});

test("a key that is let go of in another window is up after the pause", async () => {
  hears(new Key("keydown", { code: "KeyW" }));
  gate.pause();
  assert.equal(hears(new Event("blur")), "");
  await gate.resume();
  assert.deepEqual(heard, ["keyup KeyW"]);
});

test("a link of the paused game is not followed", async () => {
  const click = () => { const e = on(new Element(), new Event("click", { cancelable: true })); return [hears(e), e.defaultPrevented]; };
  assert.deepEqual(click(), ["click", false]);
  gate.pause();
  assert.deepEqual(click(), ["", true]);
  await gate.resume();
});

test("what the player lets go of in the pause, the game lets go of where it last saw it, button by button and finger by finger", async () => {
  const canvas = new Element(), rest = async (...ups: [object, object?][]) => { gate.pause(); for (const [p, m] of ups) { does("pointermove", canvas, { ...p, clientX: 900 }); does((p as any).buttons ? "pointermove" : "pointerup", canvas, p); if (m) does("mouseup", canvas, m); } told.length = 0; await gate.resume(); return told.splice(0); };
  listens(canvas, "canvas", ["pointerup", "mouseup"]);
  // A drag that ended where it began would be a click.
  does("pointerdown", canvas, { buttons: 1, clientX: 300, clientY: 200 }); does("mousedown", canvas, { buttons: 1, clientX: 300, clientY: 200 });
  does("pointermove", canvas, { button: -1, buttons: 1, clientX: 520, clientY: 240 }); does("mousemove", canvas, { buttons: 1, clientX: 520, clientY: 240 });
  assert.deepEqual(await rest([{}, {}]), ["canvas pointerup 1/0 at 520,240", "canvas mouseup 0 at 520,240"]);
  // Two buttons in a browser, which says so with a move.
  does("pointerdown", canvas, { button: 2, buttons: 2 }); does("mousedown", canvas, { button: 2, buttons: 2 });
  does("pointermove", canvas, { button: 0, buttons: 3 }); does("mousedown", canvas, { button: 0, buttons: 3 });
  assert.deepEqual(await rest([{ button: 2, buttons: 1 }, { button: 2, buttons: 1 }], [{}, {}]), ["canvas pointerup 1/2 at 0,0", "canvas mouseup 2 at 0,0", "canvas mouseup 0 at 0,0"]);
  // On the desktop host each button has events of its own.
  does("pointerdown", canvas, { button: 0, buttons: 1 }); does("pointerdown", canvas, { button: 2, buttons: 3 });
  gate.pause();
  does("pointerup", canvas, { button: 2, buttons: 1 });
  await gate.resume();
  assert.deepEqual(told.splice(0), ["canvas pointerup 1/2 at 0,0"]);
  assert.ok(does("pointerup", canvas, { button: 0 }), "the other one is still down, and the game's");
  // Two fingers: one leaves the stick, one goes on.
  const finger = { pointerType: "touch", buttons: 1 };
  does("pointerdown", canvas, { ...finger, pointerId: 5, clientX: 10 }); does("pointerdown", canvas, { ...finger, pointerId: 6 });
  does("pointermove", canvas, { ...finger, pointerId: 5, clientX: 70 });
  // A game lets go of the finger when it hears of it.
  const free = () => canvas.releasePointerCapture();
  canvas.addEventListener("pointerup", free);
  assert.deepEqual(await rest([{ pointerType: "touch", pointerId: 5 }]), ["canvas pointerup 5/0 at 70,0"]);
  canvas.removeEventListener("pointerup", free);
  assert.ok(does("pointermove", canvas, { ...finger, pointerId: 6 }) && does("pointerup", canvas, { pointerType: "touch", pointerId: 6 }));
});

test("a press ends where it began: in the game, also over the panel, or in the pause, also after it", async () => {
  const canvas = new Element();
  does("pointerdown", canvas, { buttons: 1 }); does("mousedown", canvas, { buttons: 1 });
  assert.deepEqual(["pointermove", "pointerup", "mouseup", "click"].map(type => does(type, badge, { buttons: type === "pointermove" ? 1 : 0 })), [true, true, true, false]);
  assert.deepEqual(["pointerdown", "pointermove", "pointerup"].map(type => does(type, badge)), [false, false, false]);
  gate.pause();
  does("pointerdown", canvas, { buttons: 1 }); does("mousedown", canvas, { buttons: 1 });
  await gate.resume();
  assert.deepEqual([["pointermove", 1], ["pointerup", 0], ["mouseup", 0], ["click", 0]].map(([type, buttons]) => does(type as string, canvas, { buttons })), [false, false, false, false], "it would be a shot");
  assert.deepEqual([["pointermove", 0], ["pointerdown", 1], ["pointerup", 0], ["click", 0]].map(([type, buttons]) => does(type as string, canvas, { buttons })), [true, true, true, true]);
});

test("the wheel that still rolls when the game goes on is not for the game, the next turn of it is", async () => {
  const canvas = new Element();
  gate.pause();
  assert.ok(!does("wheel", canvas));
  await gate.resume();
  assert.deepEqual([does("wheel", canvas), does("wheel", canvas)], [false, false]);
  await new Promise(done => setTimeout(done, 120));
  assert.deepEqual([does("wheel", canvas), does("wheel", canvas)], [true, true]);
});

test("after a pause the game knows what the mouse is over", async () => {
  const body = new Element(), canvas = new Element(body), shop = new Element(body), types = ["pointerout", "pointerleave", "pointerover", "pointerenter", "mouseleave", "mouseenter"];
  for (const [el, name] of [[body, "body"], [canvas, "canvas"], [shop, "shop"]] as const) listens(el, name, types);
  told.length = 0;
  does("pointerover", shop);
  gate.pause();
  does("pointerout", shop); does("pointerover", canvas);
  await gate.resume();
  assert.deepEqual(told.splice(0), ["shop pointerout", "shop pointerleave", "canvas pointerover", "canvas pointerenter", "shop mouseleave", "canvas mouseenter"]);
  // It is where it was.
  gate.pause();
  does("pointerout", canvas); does("pointerover", badge); does("pointerout", badge); does("pointerover", canvas);
  await gate.resume();
  assert.deepEqual(told.splice(0), []);
  // It has left the window before, and nothing is under it.
  does("pointerout", canvas);
  gate.pause();
  await gate.resume();
  assert.deepEqual(told.splice(0), []);
});

test("a press on the pause button leaves the focus with the game, and a finger can still press it", () => {
  const taken = (type: string, more: object = {}) => { const e = on(badge, new Pointer(type, { cancelable: true, button: 0, buttons: 1, ...more })); events.dispatchEvent(e); return e.defaultPrevented; };
  const finger = { touches: [], changedTouches: [{ identifier: 9 }] };
  assert.deepEqual([taken("mousedown"), taken("touchstart", finger), taken("touchend", finger), taken("click")], [true, false, false, false]);
});

test("a free-camera key held through resume stays with the editor until released", async () => {
  const key = (type: string, code: string, repeat = false) => hears(Object.assign(new Key(type, { code }), { repeat }));
  assert.equal(key("keydown", "KeyA"), "keydown KeyA");
  gate.pause();
  assert.equal(key("keydown", "KeyW"), "");
  await gate.resume();
  assert.deepEqual([key("keydown", "KeyW", true), key("keyup", "KeyW")], ["", ""]);
  assert.equal(key("keyup", "KeyA"), "keyup KeyA");
  assert.deepEqual([key("keydown", "KeyW"), key("keyup", "KeyW")], ["keydown KeyW", "keyup KeyW"]);
});
