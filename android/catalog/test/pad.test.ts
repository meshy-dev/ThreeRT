import assert from "node:assert/strict";
import test from "node:test";
import { parseHTML } from "linkedom";
import { Controller } from "../controls.ts";
import { profiles, type Profile } from "../profiles.ts";
import { Trial } from "../trial.ts";

function setup(trial: Profile["trial"] | Pick<Profile, "trial" | "controls">, body = "<canvas></canvas>") {
  const { document, window } = parseHTML("<!doctype html><html><body>" + body + "</body></html>");
  const frames = new Map<number, FrameRequestCallback>();
  const keys: string[] = [];
  let time = 0, id = 0;
  const tick = (ms: number) => {
    time += ms;
    const queued = [...frames.values()];
    frames.clear();
    for (const cb of queued) cb(time);
  };
  class Input extends window.Event {
    constructor(type: string, init: any) {
      super(type, init);
      Object.assign(this, { code: init.code, key: init.key, buttons: init.buttons, clientX: init.clientX,
        clientY: init.clientY, pointerType: init.pointerType, pointerId: init.pointerId });
    }
  }
  Object.assign(globalThis, {
    window, document, KeyboardEvent: Input, MouseEvent: Input, PointerEvent: Input,
    innerWidth: 960, innerHeight: 540, performance: { now: () => time },
    requestAnimationFrame: (callback: FrameRequestCallback) => { frames.set(++id, callback); return id; },
    cancelAnimationFrame: (n: number) => frames.delete(n),
  });
  for (const type of ["keydown", "keyup"]) document.addEventListener(type, (e: any) => keys.push(type + " " + e.code));
  const game = typeof trial === "string"
    ? Object.values(profiles).find(profile => profile.trial === trial)!
    : trial;
  const pad = new Controller(game);
  return { pad, frames, document, keys, tick, trial: new Trial(pad) };
}

test("stick hysteresis, repeated keydowns and overlapping trigger bindings release exactly once", () => {
  const { pad, keys, frames } = setup("derby");
  const steer = (y: number) => pad.input({ type: "axis", lx: 0, ly: y, rx: 0, ry: 0 });
  steer(-.3);
  assert.equal(keys.length, 0);
  steer(-.5);
  steer(-.3);
  pad.input({ type: "button", code: "r2", down: true });
  pad.input({ type: "button", code: "r2", down: true });
  steer(-.22);
  assert.deepEqual(keys, ["keydown KeyW"]);
  pad.input({ type: "cancel" });
  assert.deepEqual(keys, ["keydown KeyW", "keyup KeyW"]);
  assert.equal(frames.size, 0);
});

test("menu buttons consume the original action and honor hidden/disabled states", () => {
  const { pad, document, keys } = setup("derby", '<button hidden id="retry"></button><button disabled id="resume"></button><button id="play"></button>');
  let starts = 0;
  const play = document.getElementById("play")!;
  play.addEventListener("click", () => { starts++; play.hidden = true; });
  for (const down of [true, true, false]) pad.input({ type: "button", code: "a", down });
  assert.equal(starts, 1);
  assert.deepEqual(keys, []);
  for (const down of [true, false]) pad.input({ type: "button", code: "a", down });
  assert.deepEqual(keys, ["keydown Space", "keyup Space"]);
});

test("pointer drag stays captured until cancelled, without leaving a frame or button held", () => {
  const { pad, document, frames, tick } = setup({
    trial: "derby",
    controls: { stick: "pointer", aim: "pointer", a: "Mouse0" },
  });
  const events: number[] = [];
  const canvas = document.querySelector("canvas")!;
  for (const type of ["pointerdown", "pointermove", "pointercancel"]) canvas.addEventListener(type, (e: any) => events.push(e.buttons));
  pad.input({ type: "button", code: "a", down: true });
  pad.input({ type: "axis", lx: 1, ly: 0, rx: 0, ry: 0 });
  tick(16);
  pad.reset();
  assert.deepEqual(events, [1, 1, 0]);
  assert.equal(frames.size, 0);
});

test("a room-only title never schedules simulated input or contributes a benchmark result", () => {
  const { trial, frames, keys } = setup("room");
  assert.equal(trial.start().phase, "unavailable");
  assert.equal(frames.size, 0);
  assert.deepEqual(keys, []);
});

test("Derby verifies that gas and boost were accepted before timing and releases all inputs on stop", () => {
  const { trial, document, tick, frames, keys } = setup("derby",
    '<canvas></canvas><button id="play"></button><button id="start"></button><span id="clock">2:00</span>' +
    '<div id="touch"><button class="gas-b"></button></div><div id="boost-fill" style="width:100%"></div>');
  const state = trial.start();
  tick(20);
  tick(200);
  tick(200);
  assert.equal(state.phase, "waiting");
  document.getElementById("clock")!.textContent = "1:59";
  tick(120);
  assert.equal(state.phase, "waiting");
  assert.ok(keys.includes("keydown KeyW"));
  assert.ok(keys.includes("keydown Space"));
  document.getElementById("boost-fill")!.style.width = "93%";
  tick(100);
  assert.equal(state.phase, "active");
  tick(20);
  assert.ok(keys.includes("keydown KeyW"));
  trial.stop("Stopped");
  assert.ok(keys.includes("keyup KeyW"));
  assert.equal(frames.size, 0);
});

const snow = '<canvas></canvas><button id="sb-go"></button><span id="sb-timer">2:59</span>' +
  '<div id="sb-touch" class="on"><div class="zone r"></div><div class="btn throw"></div></div>' +
  '<div id="sb-charge" style="opacity:0"><div style="width:0%"></div></div>';

test("snowball uses distinct touch contacts for aiming and charging, including overlapping triggers", () => {
  const {pad,document,keys,tick} = setup("snowball",snow);
  const events: Array<[string,string,number,string]> = [];
  for (const type of ["pointerdown","pointermove","pointerup","pointercancel"]) {
    document.addEventListener(type,(e:any) => events.push([e.target.className,type,e.pointerId,e.pointerType]));
  }
  pad.input({type:"axis",lx:0,ly:-1,rx:.7,ry:0});
  tick(17);
  pad.input({type:"button",code:"r2",down:true});
  pad.input({type:"button",code:"r1",down:true});
  tick(17);
  pad.input({type:"button",code:"r2",down:false});
  assert.equal(events.filter(e => e[1] === "pointerup").length,0);
  pad.input({type:"button",code:"r1",down:false});
  pad.input({type:"axis",lx:0,ly:0,rx:0,ry:0});
  tick(17);
  assert.deepEqual(keys,["keydown KeyW","keyup KeyW"]);
  assert.deepEqual(events.map(e => e[0]+" "+e[1]),[
    "zone r pointerdown","zone r pointermove","btn throw pointerdown","zone r pointermove",
    "btn throw pointerup","zone r pointerup",
  ]);
  assert.ok(events.every(e => e[3] === "touch"));
  assert.notEqual(events[0][2],events[2][2]);
  assert.equal(events[0][2],events[5][2]);
  assert.equal(events[2][2],events[4][2]);
  pad.input({type:"button",code:"r2",down:true});
  pad.reset();
  assert.equal(events.at(-1)?.[1],"pointercancel");
});

test("snowball requires an actual charge and release before scoring", () => {
  const {trial,document,tick,keys} = setup("snowball",snow);
  const state = trial.start();
  tick(10);
  tick(160);
  assert.equal(state.phase,"waiting");
  assert.ok(keys.includes("keydown KeyW"));
  const charge = document.getElementById("sb-charge")!;
  const fill = charge.firstElementChild as HTMLElement;
  charge.style.opacity = "1";
  fill.style.width = "46%";
  tick(420);
  assert.equal(state.phase,"waiting");
  tick(140);
  assert.equal(state.phase,"waiting");
  charge.style.opacity = "0";
  fill.style.width = "0%";
  tick(120);
  assert.equal(state.phase,"active");
  trial.stop("Stopped");
  assert.ok(keys.includes("keyup KeyW"));
});

test("desktop pointer lock prompts and unresponsive touch controllers never produce a trial", () => {
  for (const blocked of [true,false]) {
    const {trial,tick} = setup("snowball",blocked ? snow.replace('class="on"','') : snow);
    const state = trial.start();
    tick(10); tick(160); tick(4600);
    assert.equal(state.phase,"unavailable");
    assert.equal(state.rounds,0);
  }
});

test("ENT ignores a live timeline under the loading overlay", () => {
  const {trial,tick,document} = setup("anatomy",'<canvas></canvas><div id="loading-card">Preparing the procedure</div>' +
    '<div class="ent"><div class="tl"><div class="top"><button></button><button></button></div>' +
    '<div class="row2">0:12 / 1:20</div></div></div>');
  const state = trial.start();
  tick(10); tick(2200);
  assert.equal(state.phase,"waiting");
  assert.equal(state.reason,"Waiting for anatomy model");
  document.getElementById("loading-card")!.remove();
  tick(350); tick(550);
  assert.equal(state.phase,"active");
  const play = document.querySelector<HTMLElement>(".top button:nth-child(2)")!;
  let pressed = 0;
  play.addEventListener("click",()=>{pressed++;play.textContent="Pause";});
  play.textContent="▶ Play";
  tick(440); tick(440);
  assert.equal(pressed,1);
  assert.equal(state.rounds,2);
});

test("8 Seconds times real starts and pulses both the result and gate without counting attempts", () => {
  const { trial, tick, document, keys } = setup("bull", '<canvas></canvas><div class="hud"><button class="lb-btn"></button><div class="result" hidden></div><div class="count" hidden></div></div>');
  const menu = document.querySelector<HTMLElement>(".lb-btn")!;
  const card = document.querySelector<HTMLElement>(".result")!;
  const state = trial.start();
  tick(10);
  menu.hidden = true;
  tick(450);
  assert.equal(state.phase, "active");
  assert.equal(state.rounds, 1);
  menu.hidden = false;
  card.hidden = false;
  tick(8000);
  tick(900);
  tick(350);
  assert.equal(state.rounds, 1);
  card.hidden = true;
  tick(200);
  tick(550);
  tick(350);
  assert.equal(keys.filter(k => k === "keydown Space").length, 3);
  assert.equal(state.rounds, 1);
  menu.hidden = true;
  tick(160);
  assert.equal(state.rounds, 2);
  trial.stop("Stopped");
});

test("Neon Coast measures a moving car, excluding the menu, countdown and idle race", () => {
  const { trial, document, tick, frames, keys } = setup("coast",
    '<canvas></canvas><div class="nc"><div class="race"><div class="total">0:00.00</div></div>' +
    '<div class="speed"><b>0</b></div></div>');
  const state = trial.start();
  tick(16);
  tick(300);
  assert.deepEqual(keys, ["keydown Enter", "keyup Enter", "keydown KeyW"]);
  assert.equal(state.phase, "waiting");
  document.querySelector(".total")!.textContent = "0:00.42";
  tick(150);
  assert.equal(state.phase, "waiting");
  document.querySelector(".speed b")!.textContent = "17";
  tick(150);
  assert.equal(state.phase, "active");
  tick(30);
  assert.deepEqual(state.activity, {clockMs:420, speed:17});
  document.querySelector(".total")!.textContent = "1:12.49";
  document.querySelector(".speed b")!.textContent = "0";
  tick(600);
  assert.deepEqual(state.activity, {clockMs:72490, speed:0});
  assert.equal(state.phase, "active");
  tick(5400);
  assert.equal(keys.at(-1), "keydown KeyD");
  tick(800);
  assert.equal(keys.at(-1), "keyup KeyD");
  trial.stop("Done");
  assert.ok(keys.includes("keyup KeyW"));
  assert.equal(frames.size, 0);
});
