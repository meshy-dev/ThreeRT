// Keep GPU timestamp readback out of offscreen queue and window timing runs.
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { frameBudget, pacing, queuedFrames, stages, windowOptions, windowSample, type WindowSample } from "./presentation.ts";

interface Sample {
  frame: number;
  ns: number | null;
  passes: { kind: string; ns: number | null; labels: string[] }[];
}

function times(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  assert.ok(sorted.length && sorted.every(Number.isFinite));
  const mean = sorted.reduce((a, b) => a + b, 0) / sorted.length;
  const percentile = (q: number) => sorted[Math.ceil(sorted.length * q) - 1];
  return { mean, p50: percentile(.5), p95: percentile(.95), p99: percentile(.99), max: sorted.at(-1)! };
}

function milliseconds({ us, partsUs, first, ...sample }: WindowSample) {
  return {
    ...sample, firstMs: first / 1000, present: us.map(t => t / 1000),
    parts: partsUs.map(row => row.map(t => t / 1000)),
  };
}

export function summarizeWindow(runs: WindowSample[], warmup: number) {
  const series = runs.map(milliseconds);
  const present = series.flatMap(r => r.present);
  const parts = series.flatMap(r => r.parts);
  const intervals = times(present);
  const complete = parts.length === present.length;
  // Use the stages of the actual peak interval. Stage maxima can occur in different frames.
  const peak = present.indexOf(intervals.max);
  const measured = runs[0].us.length;
  const trial = Math.floor(peak / measured);
  const frame = peak % measured;
  const worstFrame = {
    trial, frame: warmup + frame, ms: present[peak],
    focused: runs[trial].window?.focused[frame],
    stages: complete ? Object.fromEntries(stages.map((name, i) => [name, parts[peak][i]])) : undefined,
  };
  const windowStages = complete
    ? Object.fromEntries(stages.map((name, i) => [name, times(parts.map(p => p[i]))])) : undefined;
  return {
    present: intervals, fps: 1000 / intervals.mean,
    windowStages, worstFrame, pacing: pacing(runs),
  };
}

export function applicationTimings() {
  function option(key: string) {
    const i = process.argv.indexOf(key);
    if (i < 0) return;
    const value = process.argv[i + 1];
    if (!value || value.startsWith("--")) throw new Error("Expected a value for " + key);
    return value;
  }
  const dir = resolve(option("--app")!);
  const exe = join(dir, process.platform === "win32" ? "threert-hybrid.exe" : "threert-hybrid");
  if (!existsSync(exe)) throw new Error("Build the native hybrid app first");
  if (process.argv.includes("--paths")) throw new Error("--paths is for built-in scenes");
  const warmup = Number(option("--warmup") ?? 40);
  const measured = Number(option("--frames") ?? 120);
  assert.ok(Number.isSafeInteger(warmup) && warmup >= 0 && Number.isSafeInteger(measured) && measured > 0);
  const frames = warmup + measured + 1;
  const depth = Number(option("--frames-in-flight") ?? 0);
  if (process.argv.includes("--frames-in-flight") && (!Number.isInteger(depth) || depth < 1 || depth > 255)) {
    throw new Error("Expected --frames-in-flight 1..255");
  }
  const size = option("--size") ?? "1280x720";
  const options = windowOptions(process.argv);
  const runs: {
    trial: number; mode: string; device: Sample[]; presentation?: WindowSample;
    queue?: ReturnType<typeof queuedFrames>;
  }[] = [];
  let adapter = "";
  const modes = ["raster", "hybrid"];
  for (const trial of [0, 1]) for (const mode of trial ? modes.toReversed() : modes) {
    const run = (flag: "--gpu-profile" | "--window-bench" | "--bench") => {
      const result = spawnSync(exe, [
        flag, "--size", size, "--frames", String(frames), "--duration", String(frames / 60),
        "--timeout", "240", "--fps", "1000", "--mode", mode,
        ...(flag === "--bench" ? ["--frames-in-flight", String(depth)] : []),
        ...(flag === "--window-bench" ? options.flags : []),
      ], {
        encoding: "utf8", cwd: dir, windowsHide: true, maxBuffer: 256 * 1024 * 1024, timeout: 255000,
      });
      if (result.error) throw result.error;
      const log = result.stdout + result.stderr;
      assert.equal(result.status, 0, log.slice(-1600));
      assert.doesNotMatch(log, /uncaptured|validation error|device lost|\[error\]/i);
      const device = log.match(/\[hybrid\] (.+), hardware ray queries: (true|false)/);
      assert.ok(device);
      adapter ||= device[1];
      assert.equal(adapter, device[1]);
      if (mode === "hybrid" && process.argv.includes("--require-rt")) {
        assert.equal(device[2], "true");
        assert.match(log, /\[log\] entry .*"active":true/);
      }
      return log;
    };
    const gpu = run("--gpu-profile");
    const points = Array.from(gpu.matchAll(/^\[gpu-profile\] (\{[^\n]+\})/gm), m => JSON.parse(m[1]) as Sample);
    assert.equal(points.length, frames, "incomplete GPU timestamp coverage");
    const device = points.slice(warmup, -1);
    device.forEach((s, i) => assert.ok(s.frame === warmup + i && s.ns && s.ns > 0, "invalid GPU sample"));
    console.log("[timing]", mode, trial + 1, "GPU p50", times(device.map(d => d.ns! / 1e6)).p50, "ms");
    const queue = depth ? queuedFrames(run("--bench"), warmup, measured, depth) : undefined;
    const presentation = options.windowed ? windowSample(run("--window-bench"), warmup, measured, options) : undefined;
    runs.push({ trial, mode, device, presentation, queue });
  }
  const results = modes.map(mode => {
    const group = runs.filter(s => s.mode === mode);
    const device = group.flatMap(r => r.device);
    const passes = device.map(sample => {
      const costs = new Map<string, number>();
      for (const p of sample.passes) {
        if (p.ns === null) continue;
        const name = p.labels.find(l => l.startsWith("ThreeRT") || l.startsWith("tslv_")) ?? p.kind;
        const bucket = name.startsWith("tslv_") ? "vertex deformation" : name;
        costs.set(bucket, (costs.get(bucket) ?? 0) + p.ns / 1e6);
      }
      return costs;
    });
    const keys = new Set(passes.flatMap(p => [...p.keys()]));
    const intervals = Object.fromEntries([...keys].map(k => [k, times(passes.map(p => p.get(k) ?? 0))]));
    const gpu = times(device.map(d => d.ns! / 1e6));
    const queues = group.flatMap(r => r.queue ?? []);
    const us = queues.flatMap(q => q.us);
    const queue = queues.length ? {
      depth, intervals: times(us.map(t => t / 1000)),
      waits: times(queues.flatMap(q => q.waitUs).map(t => t / 1000)),
      drainMs: queues.map(q => q.drainMs), pacing: frameBudget(us),
    } : undefined;
    const windows = group.flatMap(r => r.presentation ?? []);
    const window = windows.length ? summarizeWindow(windows, warmup) : undefined;
    console.log("[timing]", mode, "GPU", gpu);
    if (queue) console.log("[timing]", mode, "offscreen queue", queue);
    if (window) console.log("[timing]", mode, "window", window.present, window.fps, window.pacing, window.worstFrame);
    return { mode, gpu, intervals, queue, ...window };
  });
  const samples = runs.map(({ presentation, queue, ...r }) => ({
    ...r, ...(presentation ? milliseconds(presentation) : { present: [], parts: [] }),
    queue: queue && {
      depth, drainMs: queue.drainMs, intervals: queue.us.map(t => t / 1000), waits: queue.waitUs.map(t => t / 1000),
    },
  }));
  writeFileSync(join(dir, "app-timings.json"), JSON.stringify({
    adapter, size, warmup, measured, trials: 2, presentMode: options.presentMode, visible: options.visible, stages,
    unit: "Milliseconds except raw GPU ns. Intervals can overlap. Queue, present and GPU timings use separate runs.",
    results, samples,
  }));
}
