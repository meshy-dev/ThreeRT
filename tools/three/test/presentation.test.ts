import assert from "node:assert/strict";
import { test } from "node:test";
import { summarizeWindow } from "../app-timings.ts";
import { frameBudget, pacing, queuedFrames, readPresentation, windowOptions, windowSample } from "../presentation.ts";

const visible = windowOptions(["--window", "--visible"]);
const hidden = windowOptions(["--window"]);
const window = {
  requestedVisible: true, visibleAtEnd: true, focused: [false, false, true, true, false],
  desiredMaximumFrameLatency: 2,
};
const intervals = "[present-us] [900000,101000,100000,99999,700000]";
const parts = "[present-parts-us] [[0,900000,0,0,0,0],[0,100000,0,1000,0,0]," +
  "[0,0,0,100000,0,0],[0,99999,0,0,0,0],[0,700000,0,0,0,0]]";

function log(info: Partial<typeof window> = {}) {
  return [
    "[swapchain] 960x540 Fifo drain_us=123", intervals, parts,
    "[present-window] " + JSON.stringify({ ...window, ...info }),
  ].join("\r\n");
}

test("trim warmup and shutdown at the same indices for focus, stages and present", () => {
  const s = windowSample(log(), 1, 3, visible);
  assert.equal(s.swapchain, "960x540 Fifo drain_us=123");
  assert.equal(s.first, 900000);
  assert.deepEqual(s.us, [101000, 100000, 99999]);
  assert.deepEqual(s.partsUs.map(r => r[1]), [100000, 0, 99999]);
  assert.deepEqual(s.window?.focused, [false, true, true]);
  assert.deepEqual(pacing([s]), {
    frames: 3, over60: 3, over30: 3, focusedFrames: 2, framesAtLeast100ms: 2, acquiresAtLeast100ms: 1, longAcquireMs: 100,
  });
});

test("the worst frame uses the matching trial, focus and stages after warmup", () => {
  const first = windowSample(log(), 1, 3, visible);
  const second = windowSample(log().replaceAll("100000,", "120000,").replace("101000,", "121000,"), 1, 3, visible);
  const summary = summarizeWindow([first, second], 1);
  assert.deepEqual(summary.worstFrame, {
    trial: 1, frame: 1, ms: 121, focused: false,
    stages: { events: 0, acquire: 120, setup: 0, callback: 1, endFrame: 0, present: 0 },
  });
  assert.equal(summary.windowStages?.callback.max, 120);
  assert.equal(summary.pacing.longAcquireMs, 220);
});

test("a visible window can remain unfocused", () => {
  const sample = windowSample(log({ focused: Array(5).fill(false) }), 1, 3, visible);
  assert.equal(pacing([sample, sample]).focusedFrames, 0);
  assert.equal(pacing([sample, sample]).longAcquireMs, 200);
  assert.throws(() => windowSample(log(), 1, 3, hidden), /visibility/);
  assert.throws(() => windowSample(log({ focused: [true] }), 1, 3, visible), /focus/);
});

test("count over-budget intervals at 60 and 30 Hz separately from severe stalls", () => {
  assert.deepEqual(frameBudget([16_666, 16_667, 33_333, 33_334, 99_999, 100_000]), {
    frames: 6, over60: 5, over30: 3, framesAtLeast100ms: 1,
  });
});

test("older hidden runs preserve unknown focus and acquire counts", () => {
  const old = windowSample(intervals, 1, 3, hidden);
  assert.deepEqual(pacing([old]), {
    frames: 3, over60: 3, over30: 3, focusedFrames: null, framesAtLeast100ms: 2, acquiresAtLeast100ms: null, longAcquireMs: null,
  });
  assert.equal(pacing([old, windowSample(log(), 1, 3, visible)]).acquiresAtLeast100ms, null);
  assert.throws(() => windowSample(intervals, 1, 3, visible), /rebuild/);
  const legacy = windowSample(intervals + "\n" + parts, 1, 3, hidden);
  assert.equal(pacing([legacy]).focusedFrames, null);
  assert.equal(pacing([legacy]).acquiresAtLeast100ms, 1);
  assert.throws(() => windowSample(intervals + "\n" + parts, 1, 3, visible), /rebuild/);
});

test("malformed stages cannot silently change the critical path", () => {
  assert.throws(() => readPresentation(log(), 6, true), /intervals/);
  assert.throws(() => readPresentation(log().replace("101000,", "101001,"), 5, true), /match/);
  assert.throws(() => readPresentation(log().replace("0,1000,0,0", "-1,1001,0,0"), 5, true), /stages/);
  assert.throws(() => readPresentation(log().replace("0,1000,0,0", "0,1000,0"), 5, true), /stages/);
});

test("queued intervals include their waits and keep the final drain separate", () => {
  const raw = [
    "[queue] frames_in_flight=2 drain_us=700",
    "[queue-us] [999,3200,4800,111]",
    "[queue-wait-us] [0,25,310,0]",
  ].join("\r\n");
  assert.deepEqual(queuedFrames(raw, 1, 2, 2), {
    depth: 2, drainMs: .7, us: [3200, 4800], waitUs: [25, 310],
  });
  assert.throws(() => queuedFrames(raw, 1, 2, 1), /depth/);
  assert.throws(() => queuedFrames(raw.replace("310,", "4900,"), 1, 2, 2), /waits/);
  assert.throws(() => queuedFrames(intervals, 1, 3, 2), /missing/);
});

test("use the default window mode unless the caller explicitly selects one", () => {
  assert.deepEqual(hidden.flags, []);
  assert.deepEqual(visible.flags, ["--visible"]);
  const opts = windowOptions(["--window", "--visible", "--present-mode", "fifo"]);
  assert.deepEqual(opts.flags, ["--visible", "--present-mode", "fifo"]);
  windowSample(log(), 1, 3, opts);
  assert.throws(() => windowSample(log().replace("Fifo", "Mailbox"), 1, 3, opts), /present mode/);
});

test("reject conflicting window options before launching a benchmark", () => {
  assert.throws(() => windowOptions(["--visible"]), /--window/);
  assert.throws(() => windowOptions(["--present-mode", "fifo"]), /--window/);
  assert.throws(() => windowOptions(["--window", "--present-mode"]), /Expected/);
  assert.throws(() => windowOptions(["--window", "--present-mode", "unknown"]), /Expected/);
});
