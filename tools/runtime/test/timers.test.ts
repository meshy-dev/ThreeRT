// Animation frames: pendingFrames() counts what a frame would run, so hosts can skip empty frames.
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { join } from "node:path";
import { build } from "esbuild";

let requested = 0;
(globalThis as any).__native = { sys: { now: () => 0, wakeAt() {}, requestFrame() { requested++; } } };
// bundled first: its imports use TypeScript that node's type stripping doesn't take
const out = await build({ entryPoints: [join(import.meta.dirname, "../../../runtime/js/core/timers.ts")], bundle: true, format: "esm", platform: "neutral", write: false, logLevel: "silent" });
const timers = await import("data:text/javascript," + encodeURIComponent(out.outputFiles[0].text));

describe("animation frames", () => {
  it("counts pending callbacks, including after a cancel", () => {
    assert.equal(timers.pendingFrames(), 0);
    const a = timers.requestAnimationFrame(() => {});
    const b = timers.requestAnimationFrame(() => {});
    assert.equal(timers.pendingFrames(), 2);
    assert.equal(requested, 2);
    timers.cancelAnimationFrame(a);
    timers.cancelAnimationFrame(b);
    // the host was asked for a frame, but nothing would draw in it
    assert.equal(timers.pendingFrames(), 0);
  });
  it("is empty after a frame runs, unless a callback asks again", () => {
    let runs = 0;
    timers.requestAnimationFrame(() => { runs++; timers.requestAnimationFrame(() => { runs++; }); });
    timers.runFrame(16);
    assert.equal(runs, 1);
    assert.equal(timers.pendingFrames(), 1);
    timers.runFrame(32);
    assert.equal(runs, 2);
    assert.equal(timers.pendingFrames(), 0);
  });
});
