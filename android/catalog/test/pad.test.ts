import assert from "node:assert/strict";
import test from "node:test";
import { Controller } from "../controls.ts";
import { installPad } from "../pad.ts";
import { Trial } from "../trial.ts";
import type { ControlsSpec, TrialSpec } from "../manifest.ts";

const NativeEvent = Event;

function installMockDom() {
  const g = globalThis as any;
  const dispatched: any[] = [];
  const elements = new Map<string, any>();
  let rafQueue: Array<(t: number) => void> = [];
  let now = 100;

  class MockEvent {
    type: string;
    constructor(type: string, init: Record<string, unknown> = {}) {
      this.type = type;
      Object.assign(this, init);
    }
  }

  const makeEl = (selector: string, opts: Record<string, any> = {}) => {
    const el: any = {
      selector,
      localName: opts.localName ?? "button",
      hidden: opts.hidden ?? false,
      offsetWidth: opts.width ?? 100,
      offsetHeight: opts.height ?? 40,
      textContent: opts.text ?? "",
      style: { display: "block", visibility: "visible", width: opts.styleWidth ?? "100%", ...(opts.style ?? {}) },
      parentElement: null,
      isConnected: true,
      clicks: 0,
      events: [] as any[],
      matches: () => false,
      closest: () => null,
      click() { this.clicks++; dispatched.push({ kind: "click", selector }); },
      getBoundingClientRect: () => ({ left: 800, top: 400, width: 80, height: 60 }),
      dispatchEvent(ev: any) { this.events.push(ev); dispatched.push({ kind: ev.type, selector, ev }); return true; },
      hasPointerCapture: () => false,
      releasePointerCapture: () => {},
      setAttribute: () => {},
      remove: () => {},
    };
    elements.set(selector, el);
    return el;
  };

  makeEl("canvas", { localName: "canvas", width: 960, height: 540 });

  g.innerWidth = 960;
  g.innerHeight = 540;
  g.window = g;
  g.KeyboardEvent = MockEvent;
  g.PointerEvent = MockEvent;
  g.MouseEvent = MockEvent;
  g.WheelEvent = MockEvent;
  g.Event = MockEvent;
  g.performance = { now: () => now };
  g.requestAnimationFrame = (fn: (t: number) => void) => { rafQueue.push(fn); return rafQueue.length; };
  g.cancelAnimationFrame = () => { rafQueue = []; };
  g.document = {
    body: { textContent: "", appendChild: () => {} },
    querySelector: (sel: string) => elements.get(sel) ?? null,
    getElementById: (id: string) => elements.get("#" + id) ?? null,
    elementFromPoint: () => elements.get("canvas"),
    createElement: () => makeEl("__cursor"),
    dispatchEvent: (ev: any) => { dispatched.push({ kind: ev.type, ev }); return true; },
  };

  const stepFrame = (dtMs: number) => {
    now += dtMs;
    const batch = rafQueue.splice(0);
    for (const fn of batch) fn(now);
  };

  return { elements, makeEl, dispatched, stepFrame };
}

test("Controller synthesizes keys, DOM clicks, menuConfirm, virtual touch buttons and touch-zone aim generically", () => {
  const { makeEl, dispatched, stepFrame } = installMockDom();
  const nextBtn = makeEl("#next-item");
  const resumeBtn = makeEl("#resume", { hidden: false });
  const throwZone = makeEl("#touch-throw");
  const aimZone = makeEl("#touch-aim");

  const controlSpec: ControlsSpec = {
    stick: "wasd",
    aim: { mode: "touch-zone", selector: "#touch-aim", origin: [0.75, 0.5], bounds: [0.45, 0.05, 0.95, 0.95] },
    menuConfirm: ["#resume", "#start"],
    bindings: {
      a: "Space",
      r1: { click: "#next-item" },
      r2: { touch: "#touch-throw" },
    },
  };

  const pad = new Controller({ controlSpec });

  // Pressing A while #resume is visible triggers menuConfirm instead of Space
  pad.input({ type: "button", code: "a", down: true });
  pad.input({ type: "button", code: "a", down: false });
  assert.equal(resumeBtn.clicks, 1);
  assert.equal(dispatched.some(d => d.kind === "keydown" && d.ev.code === "Space"), false);

  // Once #resume is hidden, pressing A synthesizes Space keydown/keyup
  resumeBtn.hidden = true;
  pad.input({ type: "button", code: "a", down: true });
  pad.input({ type: "button", code: "a", down: false });
  assert.equal(dispatched.filter(d => d.kind === "keydown" && d.ev.code === "Space").length, 1);
  assert.equal(dispatched.filter(d => d.kind === "keyup" && d.ev.code === "Space").length, 1);

  // { click } target clicks the selector on button down
  pad.input({ type: "button", code: "r1", down: true });
  pad.input({ type: "button", code: "r1", down: false });
  assert.equal(nextBtn.clicks, 1);

  // { touch } target dispatches pointerdown and pointerup with pointerType="touch"
  pad.input({ type: "button", code: "r2", down: true });
  pad.input({ type: "button", code: "r2", down: false });
  assert.deepEqual(throwZone.events.map((e: any) => [e.type, e.pointerType]), [
    ["pointerdown", "touch"],
    ["pointerup", "touch"],
  ]);

  // Right stick drives touch-zone aim contact
  pad.input({ type: "axis", lx: 0, ly: 0, rx: 0.8, ry: 0 });
  stepFrame(20);
  assert.ok(aimZone.events.some((e: any) => e.type === "pointerdown" && e.pointerType === "touch"));
  assert.ok(aimZone.events.some((e: any) => e.type === "pointermove" && e.movementX > 0));
  pad.reset();
});

test("Declarative Trial boots through DOM gates, drives loop tracks and fires retry rules with zero game code", () => {
  const { makeEl, dispatched, stepFrame } = installMockDom();
  const playBtn = makeEl("#play");
  const clock = makeEl("#clock", { text: "0:00" });
  const retryBtn = makeEl("#retry", { hidden: true });

  const trialSpec: TrialSpec = {
    boot: [
      { label: "Start match", click: "#play", waitMs: 100 },
      {
        label: "Clock advancing",
        press: "KeyW",
        activeWhen: { selector: "#clock", pattern: "^0:0[1-9]$" },
        timeoutMs: 3000,
      },
    ],
    retry: [
      { whenVisible: "#retry", click: "#retry", delayMs: 0, cooldownMs: 500, countRound: true },
    ],
    loop: [
      { kind: "key", target: "KeyW" },
      { kind: "key", target: "Space", periodSec: 2, startSec: 0, endSec: 0.5 },
    ],
  };

  const pad = new Controller({ controlSpec: { stick: "wasd", bindings: { a: "Space" } }, trialSpec });
  const trial = new Trial(pad);
  const status = trial.start();
  assert.equal(status.phase, "waiting");

  stepFrame(50);
  assert.equal(playBtn.clicks, 1);

  stepFrame(150);
  assert.equal(status.phase, "waiting");
  clock.textContent = "0:03";
  stepFrame(120);
  assert.equal(status.phase, "active");
  assert.equal(status.rounds, 1);
  assert.ok(dispatched.some(d => d.kind === "keydown" && d.ev.code === "KeyW"));

  // Trigger retry rule when round ends
  retryBtn.hidden = false;
  stepFrame(200);
  assert.equal(retryBtn.clicks, 1);
  assert.equal(status.rounds, 2);

  trial.stop();
  assert.equal(status.phase, "stopped");
});

test("menuBindings drive a pointer-lock game's menus and hand over cleanly to play", () => {
  const { dispatched } = installMockDom();
  const doc = (globalThis as any).document;
  doc.pointerLockElement = null;
  const keys = () => dispatched.filter(d => d.kind === "keydown" || d.kind === "keyup").map(d => `${d.kind === "keydown" ? "+" : "-"}${d.ev.code}`);
  const pad = new Controller({
    controlSpec: {
      stick: "wasd",
      aim: "relative",
      bindings: { up: "KeyW", a: "Space", b: "Escape" },
      menuBindings: { up: "ArrowUp", a: "Enter" },
    },
  });
  const press = (code: "a" | "b" | "up", down: boolean) => pad.input({ type: "button", code, down });

  // Menus: A confirms with Enter, D-pad and stick step with arrows, B keeps its binding.
  press("a", true); press("a", false);
  press("up", true); press("up", false);
  press("b", true); press("b", false);
  pad.input({ type: "axis", lx: 0, ly: -1, rx: 0, ry: 0 });
  pad.input({ type: "axis", lx: 0, ly: 0, rx: 0, ry: 0 });
  assert.deepEqual(keys(), ["+Enter", "-Enter", "+ArrowUp", "-ArrowUp", "+Escape", "-Escape", "+ArrowUp", "-ArrowUp"]);

  // The confirm that starts play takes the lock while A is down; its release still ends Enter.
  dispatched.length = 0;
  press("a", true);
  doc.pointerLockElement = doc.querySelector("canvas");
  press("a", false);
  press("a", true); press("a", false);
  pad.input({ type: "axis", lx: 0, ly: -1, rx: 0, ry: 0 });
  pad.input({ type: "axis", lx: 0, ly: 0, rx: 0, ry: 0 });
  assert.deepEqual(keys(), ["+Enter", "-Enter", "+Space", "-Space", "+KeyW", "-KeyW"]);
  pad.reset();
  doc.pointerLockElement = null;
});

test("Right stick turns a pointer-lock camera at a usable rate and ramps at the rim", () => {
  const { dispatched, stepFrame } = installMockDom();
  const doc = (globalThis as any).document;
  doc.pointerLockElement = doc.querySelector("canvas");
  const pad = new Controller({ controlSpec: { aim: "relative" } });
  const turn = (rx: number, ms: number, frames: number) => {
    pad.input({ type: "axis", lx: 0, ly: 0, rx, ry: 0 });
    dispatched.length = 0;
    for (let i = 0; i < frames; i++) stepFrame(ms);
    const moved = dispatched.filter(d => d.kind === "mousemove").reduce((sum, d) => sum + d.ev.movementX, 0);
    pad.input({ type: "axis", lx: 0, ly: 0, rx: 0, ry: 0 });
    stepFrame(ms);
    return moved / (ms * frames / 1000);
  };

  // Full tilt: 1200 px/s before the rim ramp starts.
  assert.ok(Math.abs(turn(1, 16, 8) - 1200) < 1);
  // Pad.java already removed its dead zone, so half tilt still turns.
  assert.ok(Math.abs(turn(.5, 16, 8) - 1200 * .5 ** 1.5) < 1);
  // A 15 fps device turns as fast per second as a 60 fps one.
  assert.ok(Math.abs(turn(.5, 66, 2) - 1200 * .5 ** 1.5) < 1);
  // Held at the rim, the turn ramps up to 1.7x after half a second.
  pad.input({ type: "axis", lx: 0, ly: 0, rx: 1, ry: 0 });
  for (let i = 0; i < 30; i++) stepFrame(20);
  dispatched.length = 0;
  stepFrame(20);
  const last = dispatched.find(d => d.kind === "mousemove").ev.movementX;
  assert.ok(Math.abs(last - 1200 * 1.7 * .02) < .01, String(last));
  pad.reset();
  doc.pointerLockElement = null;
});

test("A ramped key nudges on a tap and holds steady after its ramp", () => {
  const { dispatched, stepFrame } = installMockDom();
  const pad = new Controller({
    controlSpec: { stick: "wasd", bindings: { left: { key: "KeyA", ramp: .4 } } },
  });
  const events = () => dispatched.filter(d => d.ev?.code === "KeyA");
  const heldFrames = (frames: number, ms: number) => {
    let held = 0;
    for (let i = 0; i < frames; i++) {
      stepFrame(ms);
      if (events().at(-1)?.kind === "keydown") held++;
    }
    return held;
  };

  // A tap of three 30 fps frames holds the key for one of them; the first
  // press is fresh and later pulses are repeats, so a menu moves only once.
  pad.input({ type: "button", code: "left", down: true });
  const tap = heldFrames(3, 33);
  pad.input({ type: "button", code: "left", down: false });
  assert.equal(tap, 1);
  assert.equal(events().at(-1)?.kind, "keyup");

  dispatched.length = 0;
  pad.input({ type: "button", code: "left", down: true });
  const ramp = heldFrames(12, 33);
  const steady = heldFrames(10, 33);
  assert.ok(ramp > 3 && ramp < 12, String(ramp));
  assert.equal(steady, 10);
  const downs = events().filter(d => d.kind === "keydown");
  assert.equal(downs[0].ev.repeat, false);
  assert.ok(downs.length > 1 && downs.slice(1).every(d => d.ev.repeat === true));
  pad.input({ type: "button", code: "left", down: false });
  assert.equal(events().at(-1)?.kind, "keyup");

  // The stick sends the same key plainly; whichever is let go last ends it.
  dispatched.length = 0;
  pad.input({ type: "button", code: "left", down: true });
  pad.input({ type: "axis", lx: -1, ly: 0, rx: 0, ry: 0 });
  pad.input({ type: "button", code: "left", down: false });
  stepFrame(33);
  pad.input({ type: "axis", lx: 0, ly: 0, rx: 0, ry: 0 });
  const before = events().length;
  heldFrames(5, 33);
  assert.equal(events().at(-1)?.kind, "keyup");
  assert.equal(events().length, before, "no pulses after both are released");
  pad.reset();
});

test("standard polling preserves taps, steering and trigger travel without double binding", () => {
  const { dispatched, stepFrame } = installMockDom();
  const pad = new Controller({
    controlSpec: { gamepad: "standard", bindings: { r3: "KeyH" } },
    companion: { deck: [{ label: "HUD", action: "KeyH" }] },
  });
  const poll = pad.standard!.poll;
  assert.deepEqual(poll(), []);
  pad.input({ type: "button", code: "a", down: true });
  pad.input({ type: "button", code: "a", down: false });
  const first = poll()[0]!;
  assert.equal(first.mapping, "standard");
  assert.equal(first.buttons[0].pressed, true);
  assert.equal(poll()[0]!.buttons[0].pressed, false);
  assert.equal(first.buttons[0].pressed, true, "snapshots do not mutate");
  pad.input({ type: "button", code: "r2", down: true });
  pad.input({ type: "axis", lx: -.22, ly: .35, rx: -2, ry: NaN, lt: .125, rt: .625 });
  const sample = poll()[0]!;
  assert.deepEqual(sample.axes, [-.22, .35, -1, 0]);
  assert.equal(sample.buttons[6].value, .125);
  assert.equal(sample.buttons[7].value, .625);
  assert.equal(sample.buttons[7].pressed, true);
  pad.input({ type: "button", code: "r2", down: false });
  pad.input({ type: "axis", lx: 0, ly: 0, rx: 0, ry: 0, lt: 0, rt: 0 });
  assert.equal(poll()[0]!.buttons[7].value, 0);
  pad.input({ type: "button", code: "start", down: true });
  pad.input({ type: "button", code: "start", down: false });
  stepFrame(500);
  assert.equal(poll()[0]!.buttons[9].pressed, false, "old load-screen taps expire");
  assert.equal(dispatched.length, 0);
  pad.input({ type: "button", code: "r3", down: true });
  pad.input({ type: "deck", index: 0, down: true });
  pad.input({ type: "deck", index: 77, down: true });
  assert.equal(poll()[0]!.buttons[11].pressed, false);
  pad.input({ type: "button", code: "r3", down: false });
  assert.deepEqual(dispatched.map(d => d.kind), ["keydown"]);
  pad.input({ type: "cancel" });
  assert.deepEqual(dispatched.map(d => d.kind), ["keydown", "keyup"]);
  assert.deepEqual(poll(), []);
});

test("the polled controller is scoped to its game and restored after pagehide", () => {
  installMockDom();
  const host: any = new EventTarget();
  const original = () => ["native"];
  host.navigator = { getGamepads: original };
  installPad(host, { controlSpec: { gamepad: "standard" } });
  host.__pad({ type: "button", code: "down", down: true });
  assert.equal(host.navigator.getGamepads()[0].buttons[13].pressed, true);
  host.dispatchEvent(new NativeEvent("blur"));
  assert.deepEqual(host.navigator.getGamepads(), []);
  host.dispatchEvent(new NativeEvent("pagehide"));
  assert.equal(host.navigator.getGamepads, original);
  assert.equal(host.__pad, undefined);
});
