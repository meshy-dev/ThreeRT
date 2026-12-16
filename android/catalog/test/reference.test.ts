import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const code = (await build({
  entryPoints: [fileURLToPath(new URL("../../bench/reference.ts", import.meta.url))],
  bundle: true, write: false, format: "iife", target: "es2019",
})).outputFiles[0].text;

function setup(options: object = {}, start = true) {
  class Canvas extends EventTarget {
    isConnected = true; width = 1280; height = 720;
    options: any;
    getContext(_type: string, attributes?: object) { this.options = attributes; return gl; }
  }
  const canvas = new Canvas();
  class GL {
    canvas = canvas;
    bindFramebuffer(_target: number, _object: any) {}
    drawArrays() { return 13; }
    blitFramebuffer(..._args: number[]) {}
    lost = false;
    isContextLost() { return this.lost; }
  }
  const gl = new GL();
  class Context {
    canvas = canvas;
    getCurrentTexture() { return {}; }
  }
  class Pass { draw() {} }
  class Queue { submit() {} }
  const original = GL.prototype.drawArrays;
  const document = Object.assign(new EventTarget(), { hidden: false });
  const messages: any[] = [];
  const callbacks: any[] = [];
  let time = 0;
  const host = {
    __boot: { game: { slug: "showcase" }, benchmark: true, resolution: 720, seed: 1, warmup: 10, duration: 50, ...options },
    __trial: { phase: "active", rounds: 1 },
    HTMLCanvasElement: Canvas, WebGL2RenderingContext: GL,
    GPUCanvasContext: Context, GPUQueue: Queue, GPURenderPassEncoder: Pass,
    navigator: { maxTouchPoints: 0, getGamepads: () => [{}] },
    matchMedia: (media: string) => ({ media, matches: /fine|hover: hover|min-width/.test(media) }),
    document, innerWidth: 960, innerHeight: 540,
    performance: { now: () => time },
    console: { log(line: string) { assert.match(line, /^TRT:/); messages.push(JSON.parse(line.slice(4))); } },
    requestAnimationFrame(fn: any) { callbacks.push(fn); },
  };
  runInNewContext(code, Object.assign(host, { window: host }));
  if (start) document.dispatchEvent(new Event("DOMContentLoaded"));
  function tick(dt: number) {
    time += dt;
    for (const fn of callbacks.splice(0)) fn(time);
  }
  return {
    gl, original, context: new Context(), pass: new Pass(), queue: new Queue(),
    messages, canvas, tick, document, host: host as any,
  };
}

test("GL records only connected visible surface draws and only after warmup", () => {
  const { gl, tick, messages, original, canvas } = setup();
  tick(10);
  gl.bindFramebuffer(0x8d40, {});
  gl.drawArrays();
  tick(10);
  assert.equal(messages.some(m => m.type === "drew"), false);
  gl.bindFramebuffer(0x8d40, null);
  gl.bindFramebuffer(0x8ca8, {}); // A separate read framebuffer does not redirect writes.
  assert.equal(gl.drawArrays(), 13);
  tick(10);
  tick(8);
  gl.drawArrays(); gl.drawArrays();
  tick(12);
  canvas.width = 960;
  gl.drawArrays();
  tick(30);
  const result = messages.at(-1);
  assert.equal(result.type, "result");
  assert.equal(result.startup, 30);
  assert.equal(result.width, 1280);
  assert.equal(result.height, 720);
  assert.equal(result.changedSize, true);
  assert.equal(result.dpr, 720 / 540);
  assert.equal(result.backend, "WebGL2");
  assert.deepEqual(result.rows.map((r: number[]) => [r[0], r[5], r.length]), [[20000000, 2, 10], [30000000, 1, 10]]);
  assert.equal(gl.drawArrays, original);
});

test("WebGPU counts submissions with an acquired texture and chunks long messages", () => {
  const { context, pass, queue, tick, messages } = setup({ duration: 230 });
  queue.submit();
  tick(10);
  context.getCurrentTexture();
  tick(10);
  assert.equal(messages.some(m => m.type === "drew"), false);
  for (let i = 0; i <= 23; i++) {
    context.getCurrentTexture();
    pass.draw(); pass.draw(); queue.submit();
    tick(10);
  }
  const result = messages.at(-1);
  assert.equal(result.type, "result");
  assert.equal(result.backend, "WebGPU");
  assert.equal(result.intervals, 23);
  assert.equal(result.duration, 230);
  assert.equal(messages.find(m => m.type === "frames").rows.length, 12);
  assert.equal(result.rows.length, 11);
  assert.equal(result.rows[0][5], 2);
  assert.equal(result.rows[0][8], 1);
});

test("hidden or multiplayer sessions stop before reporting any score", () => {
  const { messages, document, tick } = setup();
  tick(20);
  document.hidden = true;
  document.dispatchEvent(new Event("visibilitychange"));
  assert.equal(messages.at(-1).type, "error");
  const room = setup({ game: { slug: "room", roomRequired: true } });
  assert.equal(room.messages.at(-1).type, "error");
  assert.match(room.messages.at(-1).message, /two-player room/);
});

test("only visible color blits count as presentation, and a context loss aborts scoring", () => {
  const { canvas, gl, tick, messages } = setup();
  assert.equal(canvas.getContext("webgl2"), gl);
  gl.blitFramebuffer(0, 0, 1, 1, 0, 0, 1, 1, 0x0100, 0x2600);
  tick(10);
  assert.equal(messages.some(m => m.type === "drew"), false);
  gl.blitFramebuffer(0, 0, 1, 1, 0, 0, 1, 1, 0x4000, 0x2600);
  tick(10);
  assert.equal(messages.find(m => m.type === "drew").startup, 20);
  canvas.dispatchEvent(new Event("webglcontextlost"));
  assert.equal(messages.at(-1).type, "error");
  assert.match(messages.at(-1).message, /context lost/);
});

test("early GL loss is fatal even before connection or DOMContentLoaded, and no options are replaced", () => {
  for (const initiallyLost of [true, false]) {
    const {canvas, gl, host, tick, document, messages} = setup({
      game: {slug:"early"}, preset:"rapid",
    },false);
    let starts = 0;
    host.__startTrial = () => starts++;
    const attributes = {antialias:true, alpha:false};
    canvas.isConnected = false;
    gl.lost = initiallyLost;
    assert.equal(canvas.getContext("webgl2",attributes),gl);
    assert.equal(canvas.options,attributes);
    canvas.dispatchEvent(new Event("webglcontextlost"));
    canvas.dispatchEvent(new Event("webglcontextrestored"));
    document.dispatchEvent(new Event("DOMContentLoaded"));
    tick(15000);
    assert.equal(starts,0);
    assert.equal(messages.filter(m => m.type === "error").length,1);
    assert.match(messages.at(-1).message,/context lost during startup/);
    assert.ok(!messages.some(m => m.type === "result"));
  }
});

test("loss on the scoring frame aborts before a queued WebGL event arrives", () => {
  const {canvas, gl, tick, messages} = setup();
  canvas.getContext("webgl2");
  tick(10);
  gl.drawArrays(); tick(10);
  gl.lost = true;
  gl.drawArrays(); tick(60);
  assert.equal(messages.at(-1).type,"error");
  assert.ok(!messages.some(m => m.type === "result"));
});

test("handheld games select coarse touch controls, retaining unrelated media queries", () => {
  for (const [pointer, expectedTouch] of [["coarse", true], ["fine", false]] as const) {
    const {host} = setup({
      input: { scheme: "gamepad", mode: "gamepad" },
      game: {
        slug: "showcase",
        input: {
          gamepad: { needs: ["input.buttons"], pointer },
          touch: { needs: ["input.touch"], controls: "page" },
        },
      },
    });
    assert.equal(host.matchMedia("(hover: none) and (pointer: coarse)").matches, expectedTouch);
    assert.equal(host.matchMedia("(pointer: coarse)").matches, expectedTouch);
    assert.equal(host.matchMedia("(any-pointer: fine)").matches, !expectedTouch);
    assert.equal(host.matchMedia("(hover: hover)").matches, !expectedTouch);
    assert.equal(host.matchMedia("(min-width: 600px)").matches, true);
    assert.equal(host.matchMedia("(orientation: portrait)").matches, false);
    assert.equal(host.navigator.maxTouchPoints, expectedTouch ? 5 : 0);
    assert.equal(host.navigator.getGamepads().length, expectedTouch ? 0 : 1);
  }
});

test("stalled framebuffer-only sessions report the cause and never generate a score", () => {
  const { gl, tick, canvas, messages } = setup();
  canvas.getContext("webgl2");
  tick(20);
  gl.bindFramebuffer(0x8d40, {});
  gl.drawArrays();
  tick(3000);
  assert.equal(messages.at(-1).type, "status");
  assert.equal(messages.at(-1).fbo, true);
  assert.equal(messages.at(-1).glDraws, 1);
  tick(13000);
  assert.equal(messages.at(-1).type, "error");
});

test("fixed benchmarks lock the pixel ratio while adaptive profiles retain publisher control", () => {
  for (const fixed of [false, true]) {
    const { host } = setup({ resolution: 1080, fixed });
    const seen: number[] = [];
    const renderer = {
      setPixelRatio: (ratio: number) => seen.push(ratio),
      setDrawingBufferSize: (_w: number, _h: number, ratio: number) => seen.push(ratio),
    };
    host.__referenceViewport(renderer);
    renderer.setPixelRatio(1.5);
    renderer.setDrawingBufferSize(960, 540, 1.5);
    assert.deepEqual(seen, fixed ? [2, 2, 2] : [1.5, 1.5]);
  }
});
