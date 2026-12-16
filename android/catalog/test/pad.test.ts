import assert from "node:assert/strict";
import test from "node:test";
import { Controller } from "../controls.ts";
import { Trial } from "../trial.ts";
import type { ControlsSpec, TrialSpec } from "../manifest.ts";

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
