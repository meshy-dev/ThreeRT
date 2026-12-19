// A present interval measures host pacing. Even a focused window can
// have its frames delayed or skipped by the system compositor.
import { strict as assert } from "node:assert";

export const stages = ["events", "acquire", "setup", "callback", "endFrame", "present"] as const;

export function windowOptions(args: string[]) {
  const windowed = args.includes("--window");
  const visible = args.includes("--visible");
  const i = args.indexOf("--present-mode");
  const presentMode = i < 0 ? undefined : args[i + 1];
  if (i >= 0 && !["fifo", "mailbox", "immediate"].includes(presentMode ?? "")) {
    throw new Error("Expected --present-mode fifo|mailbox|immediate");
  }
  if ((visible || presentMode) && !windowed) throw new Error("Window timing options need --window");
  const flags = [
    ...(visible ? ["--visible"] : []),
    ...(presentMode ? ["--present-mode", presentMode] : []),
  ];
  return { windowed, visible, presentMode, flags };
}

interface WindowInfo {
  requestedVisible: boolean;
  visibleAtEnd: boolean | null;
  focused: boolean[];
  desiredMaximumFrameLatency: number;
}

const valid = (n: number) => Number.isSafeInteger(n) && n >= 0;

export function readPresentation(log: string, frames: number, visible: boolean) {
  const intervals = log.match(/^\[present-us\] (\[[^\n]+\])/m);
  assert.ok(intervals, "missing present intervals");
  const us: number[] = JSON.parse(intervals[1]);
  assert.ok(Array.isArray(us) && us.length === frames && us.every(valid), "invalid present intervals");
  const detail = log.match(/^\[present-parts-us\] (\[[^\n]+\])/m);
  const partsUs: number[][] = detail ? JSON.parse(detail[1]) : [];
  if (detail) {
    assert.equal(partsUs.length, frames, "incomplete present stages");
    partsUs.forEach((row, i) => {
      assert.ok(Array.isArray(row) && row.length === stages.length && row.every(valid), "invalid present stages");
      assert.equal(row.reduce((a, b) => a + b, 0), us[i], "present stages do not match interval");
    });
  }
  const metadata = log.match(/^\[present-window\] (\{[^\n]+\})/m);
  const info: WindowInfo | undefined = metadata ? JSON.parse(metadata[1]) : undefined;
  // Older packages can still run the original hidden benchmark.
  if (visible) assert.ok(info, "rebuild the app with visible window timing support");
  if (metadata) {
    assert.ok(info && detail, "incomplete window timing");
    assert.equal(info.requestedVisible, visible, "unexpected window visibility request");
    assert.ok(info.visibleAtEnd === null || typeof info.visibleAtEnd === "boolean");
    assert.ok(Array.isArray(info.focused) && info.focused.length === frames &&
      info.focused.every(v => typeof v === "boolean"), "incomplete window focus samples");
    assert.ok(Number.isSafeInteger(info.desiredMaximumFrameLatency) && info.desiredMaximumFrameLatency > 0);
  }
  return { us, partsUs, info };
}

export function windowSample(log: string, warmup: number, measured: number, opts: ReturnType<typeof windowOptions>) {
  const { us, partsUs, info } = readPresentation(log, warmup + measured + 1, opts.visible);
  const swapchain = log.match(/^\[swapchain\] (.+)/m)?.[1];
  if (opts.presentMode) {
    assert.equal(swapchain?.split(" ")[1]?.toLowerCase(), opts.presentMode, "unexpected present mode");
  }
  // Keep focus and stage indices aligned when dropping startup and shutdown.
  return {
    first: us[0], swapchain, window: info && { ...info, focused: info.focused.slice(warmup, -1) },
    us: us.slice(warmup, -1), partsUs: partsUs.slice(warmup, -1),
  };
}

export type WindowSample = ReturnType<typeof windowSample>;

export function frameBudget(us: number[]) {
  return {
    frames: us.length,
    over60: us.filter(t => t > 1e6 / 60).length,
    over30: us.filter(t => t > 1e6 / 30).length,
    framesAtLeast100ms: us.filter(t => t >= 100_000).length,
  };
}

export function pacing(samples: { us: number[]; partsUs?: number[][]; window?: WindowInfo }[]) {
  const intervals = samples.flatMap(s => s.us);
  const parts = samples.flatMap(s => s.partsUs ?? []);
  const focused = samples.flatMap(s => s.window?.focused ?? []);
  const waits = parts.map(row => row[1]).filter(t => t >= 100_000);
  return {
    ...frameBudget(intervals),
    focusedFrames: focused.length === intervals.length ? focused.filter(Boolean).length : null,
    acquiresAtLeast100ms: parts.length === intervals.length ? waits.length : null,
    longAcquireMs: parts.length === intervals.length ? waits.reduce((a, b) => a + b, 0) / 1000 : null,
  };
}

// Offscreen queue timings have neither window presentation nor GPU timestamp readback.
export function readQueue(log: string, frames: number, depth: number) {
  const config = log.match(/^\[queue\] frames_in_flight=(\d+) drain_us=(\d+)/m);
  const intervals = log.match(/^\[queue-us\] (\[[^\n]+\])/m);
  const waits = log.match(/^\[queue-wait-us\] (\[[^\n]+\])/m);
  assert.ok(config && intervals && waits, "missing offscreen frame queue data");
  assert.equal(Number(config[1]), depth, "unexpected queue depth");
  const drainUs = Number(config[2]);
  const us: number[] = JSON.parse(intervals[1]);
  const waitUs: number[] = JSON.parse(waits[1]);
  assert.ok(valid(drainUs) && Array.isArray(us) && us.length === frames && us.every(valid), "invalid queue intervals");
  assert.ok(Array.isArray(waitUs) && waitUs.length === us.length &&
    waitUs.every((n, i) => valid(n) && n <= us[i]), "invalid queue waits");
  return { depth, drainUs, us, waitUs };
}

export function queuedFrames(log: string, warmup: number, measured: number, depth: number) {
  const { us, waitUs, drainUs } = readQueue(log, warmup + measured + 1, depth);
  return {
    depth, drainMs: drainUs / 1000,
    us: us.slice(warmup, -1), waitUs: waitUs.slice(warmup, -1),
  };
}
