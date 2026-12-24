// What a paused game hears of the player and of its window. On a stand-in window whose events have another target than
// `window`, as on the desktop host.
import assert from "node:assert/strict";
import { test } from "node:test";

class Key extends Event { code: string; constructor(type: string, init: { code: string; bubbles?: boolean }) { super(type, init); this.code = init.code; } }
/** An element that hears first what the window does not stop. */
class Element extends EventTarget { nodeType = 1; setPointerCapture() {} }
const events = new EventTarget(), g = Object.assign(globalThis as any, { removeEventListener: (...a: [string, () => void]) => events.removeEventListener(...a), innerWidth: 800, innerHeight: 600, devicePixelRatio: 1, Element, KeyboardEvent: Key,
  addEventListener: events.addEventListener.bind(events), document: { body: new Element(), activeElement: null, pointerLockElement: null, dispatchEvent: (e: Event) => heard.push(`${e.type} ${(e as Key).code ?? ""}`.trim()) } });
g.window = g;
const heard: string[] = [], { InputGate } = await import("../game/input.ts" as string);
const gate = new InputGate(() => undefined, { toggle() {}, now: () => 0, moved() {}, handle() {} });
for (const type of ["resize", "visibilitychange", "blur", "keydown", "keyup", "click"]) g.addEventListener(type, (e: Event) => heard.push(`${type} ${(e as Key).code ?? ""}`.trim()));
/** What the game hears of an event. */
const hears = (e: Event) => { heard.length = 0; events.dispatchEvent(e); return heard.join(); }, seen = () => hears(new Event("visibilitychange"));
const on = (target: EventTarget, e: Event) => Object.defineProperty(e, "target", { value: target });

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
